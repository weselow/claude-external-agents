// Processes (docs/spec.md, section 9): detached start, liveness with a creation-time check, tree stop.
// A saved pid may belong to another process by now (Windows reuses pids), so nothing is stopped
// before its creation time is compared with the one recorded at start.
import { spawn, spawnSync } from 'node:child_process';
import { RunnerError } from './errors.mjs';

// Recorded and actual creation times of one process differ by clock rounding and by the time between
// spawn() and the moment the caller takes its own timestamp; a reused pid differs by far more.
const SAME_PROCESS_MS = 5000;
const PROBE_TIMEOUT_MS = 15_000;

const validPid = pid => Number.isSafeInteger(pid) && pid > 0;

/**
 * process.execPath + argument array, no shell, detached, no console window, unref'ed: the process
 * outlives the caller and its console (section 5). Returns the pid.
 */
export function spawnDetached(script, args, { env = process.env, cwd } = {}) {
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
