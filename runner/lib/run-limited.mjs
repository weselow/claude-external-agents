// Runs a node script with a time limit and, at the limit, stops its whole process tree (docs/spec.md, section 9):
// spawnSync's own timeout kills only the direct child, and codex.js leaves codex.exe running.
// Usage: node run-limited.mjs <limit_ms> <script> [args...], the environment of the script in RUN_LIMITED_ENV (JSON;
// not in argv, where any process could read it). The helper itself keeps this process's environment: killTree needs PATH. Answers one JSON line on stdout:
// {status, signal, stdout, stderr, error, timed_out}. Meant to be run by spawnSync from limitedSpawn().
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { killTree } from './proc.mjs';

// The helper outlives the limit by this long at most: killing the tree and answering takes moments.
const GRACE_MS = 10_000;
const ENV_VAR = 'RUN_LIMITED_ENV';

/**
 * Like spawnSync(process.execPath, [script, ...args]) with a limit that stops the whole tree.
 * @returns {{status: number|null, signal: string|null, stdout: string, stderr: string, error: string|null, timed_out: boolean}}
 */
export function limitedSpawn(script, args, { env, limit_ms }) {
  const helper = fileURLToPath(import.meta.url);
  const r = spawnSync(process.execPath, [helper, String(limit_ms), script, ...args],
    { encoding: 'utf8', env: { ...process.env, [ENV_VAR]: JSON.stringify(env ?? process.env) }, windowsHide: true, timeout: limit_ms + GRACE_MS });
  const answer = r.status === 0 ? r.stdout.trim().split(/\r?\n/).at(-1) : '';
  try { return JSON.parse(answer); } catch {
    return { status: null, signal: r.signal, stdout: '', stderr: r.stderr ?? '', error: r.error?.message ?? 'run-limited gave no answer', timed_out: true };
  }
}

function runHelper([limit, script, ...args]) {
  // Its own process group on POSIX, so killTree can stop the group; harmless on Windows.
  const child = spawn(process.execPath, [script, ...args], { env: JSON.parse(process.env[ENV_VAR] ?? '{}'), detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { status: null, signal: null, stdout: '', stderr: '', error: null, timed_out: false };
  const chunks = { stdout: [], stderr: [] };
  child.stdout.on('data', c => chunks.stdout.push(c));
  child.stderr.on('data', c => chunks.stderr.push(c));
  const answer = () => {
    out.stdout = Buffer.concat(chunks.stdout).toString('utf8');
    out.stderr = Buffer.concat(chunks.stderr).toString('utf8');
    fs.writeSync(1, JSON.stringify(out) + '\n');
    process.exit(0);
  };
  const timer = setTimeout(() => {
    out.timed_out = true;
    out.error = `stopped after ${limit} ms`;
    try { killTree(child.pid); } catch (e) { out.error += `; killing the tree failed: ${e.message}`; }
    answer();
  }, Number(limit));
  child.on('error', e => { out.error = e.message; });
  child.on('close', (status, signal) => { clearTimeout(timer); out.status = status; out.signal = signal; answer(); });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) runHelper(process.argv.slice(2));
