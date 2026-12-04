// Helpers shared by the agent modules (codex.mjs, glm.mjs): environment lookup, files, a time-limited CLI probe,
// the Windows command line length.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

// CreateProcessW takes at most 32 767 UTF-16 units of command line, the terminating null included.
export const WINDOWS_COMMAND_LINE_MAX = 32_766;

/** Windows names variables case-insensitively ("Path"); a plain object from cfg.env does not. */
export function envValue(env, name) {
  const key = Object.keys(env ?? {}).find(k => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

export const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };

/**
 * node <script> ...args with a time limit: {ok, text} — exit 0 and the first output line, or why not. The limit comes
 * from the variable timeoutVar of env (the tests shorten it), else defaultMs; cwd, when given, is where it runs. spawnSync's timeout kills only node
 * running the script, not what it started; the call ends, a stray process may stay.
 */
export function probeCli(script, args, env, { timeoutVar, defaultMs, cwd }) {
  const ms = Number(envValue(env, timeoutVar));
  const limit = Number.isFinite(ms) && ms > 0 ? ms : defaultMs;
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, cwd, windowsHide: true, timeout: limit });
  if (r.error?.code === 'ETIMEDOUT') return { ok: false, text: `no answer within ${limit} ms, stopped` };
  if (r.error) return { ok: false, text: r.error.message };
  const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
  return { ok: r.status === 0, text: r.status === 0 ? text : `${text || 'no output'} (exit ${r.status ?? r.signal})` };
}

// One argument as libuv quotes it for CreateProcessW (quote_cmd_arg): as is without space, tab or quote; else in
// quotes, where a quote becomes \" and the backslashes before a quote or before the closing quote are doubled.
function quotedLength(arg) {
  if (arg === '') return 2;
  if (!/[ \t"]/.test(arg)) return arg.length;
  if (!/["\\]/.test(arg)) return arg.length + 2;
  let n = 2;
  let slashes = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    if (ch === '\\') { slashes++; n++; continue; }
    n += ch === '"' ? slashes + 2 : 1;
    slashes = 0;
  }
  return n + slashes;
}

/** Length of the command line Node builds on Windows from argv (the program first), without the terminating null. */
export function windowsCommandLineLength(argv) {
  return argv.reduce((n, arg) => n + quotedLength(arg), 0) + Math.max(argv.length - 1, 0);
}
