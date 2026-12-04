// Processes (docs/spec.md, sections 5 and 9): detached start, liveness with a creation-time check, tree stop.
// A saved pid may belong to another process by now (Windows reuses pids), so nothing is stopped
// before its creation time is compared with the one recorded at start.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { RunnerError } from './errors.mjs';

// Recorded and actual creation times of one process differ by clock rounding and by the time between
// spawn() and the moment the caller takes its own timestamp; a reused pid differs by far more.
const SAME_PROCESS_MS = 5000;
const PROBE_TIMEOUT_MS = 15_000;
// The first WMI call after a while starts the provider host, which takes a few seconds.
const WMI_TIMEOUT_MS = 30_000;
const METHODS = ['spawn', 'wmi'];

/**
 * A launch that ended without an answer: the process may exist (the WMI call timed out after Win32_Process.Create).
 * Nothing may be started in its place: two workers would run the agent twice (section 5).
 */
export class LaunchUnconfirmed extends RunnerError {
  constructor(message) { super('internal', message); this.name = 'LaunchUnconfirmed'; }
}

const validPid = pid => Number.isSafeInteger(pid) && pid > 0;

/**
 * worker_launch (section 5) -> the method to use: auto is wmi on Windows, where the host of a background command
 * (Claude Code) ends the command's whole tree and job object, and a detached child with it; spawn elsewhere.
 */
export function launchMethod(setting = 'auto', platform = process.platform) {
  const method = setting === 'auto' ? (platform === 'win32' ? 'wmi' : 'spawn') : setting;
  if (!METHODS.includes(method)) throw new RunnerError('internal', `worker_launch "${setting}" must be auto, ${METHODS.join(' or ')}`);
  if (method === 'wmi' && platform !== 'win32') throw new RunnerError('internal', 'worker_launch "wmi" works only on Windows');
  return method;
}

/** One argument as CommandLineToArgvW and the C runtime read it back: quotes, and backslashes before a quote. */
export function quoteWindowsArg(arg) {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let slashes = 0;
  for (const ch of arg) {
    if (ch === '\\') { slashes++; continue; }
    out += '\\'.repeat(ch === '"' ? slashes * 2 + 1 : slashes) + ch;
    slashes = 0;
  }
  return out + '\\'.repeat(slashes * 2) + '"';
}

// Win32_Process.Create: the WMI service creates the process, so it belongs neither to the caller's job object nor
// to its process tree. Its environment replaces the user's default one, so the caller's goes over whole; the
// console window is hidden (ShowWindow 0). Input: base64 of UTF-8 JSON {command, cwd, env: ["NAME=value"]} on stdin,
// so no value ever meets a command line parser. Output: the pid.
const WMI_CREATE = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:AGENT_TASK_TEST_WMI_CODEPAGE) { [Console]::OutputEncoding = [Text.Encoding]::GetEncoding([int]$env:AGENT_TASK_TEST_WMI_CODEPAGE) }
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
try {
  $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())) | ConvertFrom-Json
  if ($p.test_fail) { throw $p.test_fail }
  $si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; EnvironmentVariables = [string[]]$p.env }
  $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $p.command; CurrentDirectory = $p.cwd; ProcessStartupInformation = $si }
  if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create returned $($r.ReturnValue)" }
  if ($p.test_delay_ms) { Start-Sleep -Milliseconds $p.test_delay_ms }
  [Console]::Out.Write($r.ProcessId)
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}`;
const WMI_CREATE_ENCODED = Buffer.from(WMI_CREATE, 'utf16le').toString('base64');

// Tests make the PowerShell side fail with a given text, or answer late (after the process exists), to reach the
// error and timeout paths below.
const testHooks = env => ({ test_fail: env.AGENT_TASK_TEST_WMI_FAIL_TEXT, test_delay_ms: Number(env.AGENT_TASK_TEST_WMI_DELAY_MS) || undefined });

function createViaWmi(script, args, { env, cwd }) {
  const command = [process.execPath, script, ...args].map(quoteWindowsArg).join(' ');
  // Names starting with "=" are the per-drive current directories of cmd, not variables.
  const vars = Object.entries(env).filter(([k, v]) => v !== undefined && !k.startsWith('=')).map(([k, v]) => `${k}=${v}`);
  const input = Buffer.from(JSON.stringify({ command, cwd: path.resolve(cwd ?? '.'), env: vars, ...testHooks(env) }), 'utf8').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', WMI_CREATE_ENCODED],
    { input, encoding: 'utf8', windowsHide: true, timeout: Number(env.AGENT_TASK_TEST_WMI_TIMEOUT_MS) || WMI_TIMEOUT_MS });
  const pid = Number(r.stdout?.trim());
  if (r.status === 0 && validPid(pid)) return pid;
  const what = r.error ? r.error.message : `exit ${r.status}${r.signal ? `, signal ${r.signal}` : ''}: ${(r.stderr || r.stdout).trim().slice(-500)}`;
  // Refused for sure: PowerShell did not start, or ended with an error (ReturnValue not 0 included) without a pid.
  // Anything else (no answer in time, killed, exit 0 without a pid) may have come after the process was created.
  const refused = r.error ? r.error.code !== 'ETIMEDOUT' : r.status !== null && r.status !== 0;
  const message = `cannot start ${script} via WMI (${what})`;
  throw refused ? new RunnerError('internal', message) : new LaunchUnconfirmed(message);
}

/**
 * process.execPath + argument array, no shell, no console window: the process outlives the caller and its
 * console (section 5). method spawn: a detached, unref'ed child; wmi (Windows): created by the WMI service, so it
 * also outlives a stop of the caller's tree or job object. Returns the pid.
 */
export function spawnDetached(script, args, { env = process.env, cwd, method = 'spawn' } = {}) {
  if (method === 'wmi') return createViaWmi(script, args, { env, cwd });
  const child = spawn(process.execPath, [script, ...args], { detached: true, stdio: 'ignore', windowsHide: true, env, cwd });
  // Without a pid the start failed; the 'error' event that follows carries the same cause.
  child.on('error', () => {});
  if (!validPid(child.pid)) throw new RunnerError('internal', `cannot start ${script}`);
  child.unref();
  return child.pid;
}

/** The pid is taken by some process (EPERM: it exists but belongs to someone else). */
function pidExists(pid) {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function probe(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: PROBE_TIMEOUT_MS });
  if (r.error) throw new RunnerError('internal', `${cmd}: ${r.error.message}`);
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Creation time of a running process as a Date; null when no such process (or it is not ours to read). */
export function processStartTime(pid) {
  if (!pidExists(pid)) return null;
  if (process.platform === 'win32') {
    const out = probe('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`]);
    const t = out ? Date.parse(out) : NaN;
    return Number.isNaN(t) ? null : new Date(t);
  }
  const out = probe('ps', ['-o', 'etimes=', '-p', String(pid)]);
  return out && /^\d+$/.test(out) ? new Date(Date.now() - Number(out) * 1000) : null;
}

/**
 * Alive and, when started_at (ISO) is given, the same process: its creation time is within a few
 * seconds of started_at. Without started_at only the pid is checked.
 */
export function isAlive(pid, started_at = null) {
  if (!pidExists(pid)) return false;
  if (!started_at) return true;
  const start = processStartTime(pid);
  return start !== null && Math.abs(start.getTime() - Date.parse(started_at)) <= SAME_PROCESS_MS;
}

/**
 * Stops the process and all its descendants: Windows does not end children with their parent.
 * Returns false when the process is gone or is not the one started at started_at.
 */
export function killTree(pid, started_at = null) {
  if (!isAlive(pid, started_at)) return false;
  if (process.platform === 'win32') {
    return probe('taskkill', ['/PID', String(pid), '/T', '/F']) !== null;
  }
  // Elsewhere the CLI runs in its own process group (detached), so the group goes at once.
  try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
  return true;
}
