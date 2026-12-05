// Worker: one round (docs/spec.md, sections 5, 10, 12), and reconciliation of rounds whose worker is gone.
// A round always runs in its own detached worker process; --wait only polls the store, so the round
// outlives the orchestrator's command and session.
// cancel/abort stop the CLI tree and finish the round as cancelled themselves; the worker then sees a
// terminal status in the store and records that status, event_id and snapshot in result.json instead of its own.
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { loadAdapter } from './agents.mjs';
import { RunnerError } from './errors.mjs';
import * as git from './git.mjs';
import { isAlive, killTree, LaunchUnconfirmed, launchMethod, spawnDetached } from './proc.mjs';
import { buildPrompt, loadReportSchema, parseReport } from './prompt.mjs';
import { journal } from './journal.mjs';
import { forgetLogin } from './login-check.mjs';
import { TERMINAL_STATUSES } from './store.mjs';

const HEARTBEAT_MS = 15_000;
const LOST_AFTER_MS = 120_000;
// Tests shorten the liveness timings (AGENT_TASK_TEST_HEARTBEAT_MS, AGENT_TASK_TEST_LOST_AFTER_MS);
// without them a round gets the values of section 12.
const ms = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
function timings(env = {}) {
  return { heartbeat: ms(env.AGENT_TASK_TEST_HEARTBEAT_MS, HEARTBEAT_MS), lostAfter: ms(env.AGENT_TASK_TEST_LOST_AFTER_MS, LOST_AFTER_MS) };
}

// Section 4.3, 12: an open task with no round after this long is a submit that died before round 1.
// Tests shorten it with AGENT_TASK_TEST_PREPARE_LIMIT_MS.
const PREPARE_LIMIT_MS = 120_000;
export function prepareLost(task, last, env = {}, now = Date.now()) {
  return task.state === 'open' && !last && now - Date.parse(task.created_at) > ms(env.AGENT_TASK_TEST_PREPARE_LIMIT_MS, PREPARE_LIMIT_MS);
}
// After the CLI exits, a grandchild may still hold its stdout open; do not wait for it longer than this.
const EXIT_GRACE_MS = 5_000;
const EVENT_SAVE_MS = 1_000;
const CONTEXT_HIGH = 0.7;
const SUMMARY_CHARS = 600;
const VERIFY_TIMEOUT_DEFAULT = 900;
const POSIX = process.platform !== 'win32';
// The files of the module's prepareLaunch (glm: a copy of the provider config with keys) are listed here before the
// CLI starts: a worker killed before its finally leaves them, reconciliation of the lost round or the next round of
// the task removes them.
const CLEANUP_LIST = 'cleanup.json';
// Statuses the runner itself decides over what the module said (section 12).
const FORCED = {
  timeout: { status: 'timeout', reason: null },
  stalled: { status: 'stalled', reason: null },
  model_mismatch: { status: 'failed', reason: 'model_mismatch' },
};

// A round that ended so forgets the remembered login check of its provider (CEA-21 R7): with a dead Z.ai login ZCode
// either fails or runs another provider (model_mismatch).
const DEAD_LOGIN = new Set(['login_required', 'model_mismatch']);

export const taskDir = (stateRoot, task_id) => path.join(stateRoot, 'tasks', task_id);
export const roundDir = (stateRoot, task_id, round) => path.join(taskDir(stateRoot, task_id), `r${round}`);
const norm = s => String(s).trim().toLowerCase();

/** Writes through a temporary file and a rename, so a reader never sees half a file. */
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** runner.log of a round: JSON lines {ts, level, event, task_id, round, ...}. Never prompts, configs or secrets. */
function roundLog(dir, task_id, round) {
  const file = path.join(dir, 'runner.log');
  return (level, event, fields = {}) => {
    const line = JSON.stringify({ ts: new Date().toISOString(), level, event, task_id, round, ...fields });
    // A detached worker has no other place to report to; a log it cannot write must not stop the round.
    try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(file, line + '\n'); } catch { /* see above */ }
  };
}

/**
 * Starts the worker by the configured method; {method, pid}. auto: a refused wmi launch falls back to spawn. A launch
 * that got no answer (LaunchUnconfirmed) may have created the process: no second worker then, pid null. The round
 * stays queued; the worker that exists confirms its own pid at start, and reconciliation (section 12) judges a
 * round whose worker never came by created_at.
 */
function launchWorker(ctx, script, args, log) {
  const opts = { env: ctx.env, cwd: ctx.stateRoot() };
  const setting = ctx.config().worker_launch ?? 'auto';
  const method = launchMethod(setting);
  const t0 = Date.now();
  try {
    // Tests make the launch fail here to reach the fallback below (section 5).
    if (ctx.env.AGENT_TASK_TEST_LAUNCH_FAIL === method) throw new RunnerError('internal', `test: ${method} launch fails`);
    return { method, pid: spawnDetached(script, args, { ...opts, method }) };
  } catch (e) {
    if (e instanceof LaunchUnconfirmed) {
      log({ level: 'warn', event: 'worker.launch_unconfirmed', method, message: e.message, duration_ms: Date.now() - t0 });
      ctx.stderr?.(`agent-task: worker launch via ${method} got no answer; it may be running, the round stays queued until it confirms: ${e.message}\n`);
      return { method, pid: null };
    }
    if (setting !== 'auto' || method === 'spawn') throw e;
    // auto: a worker that may end with the calling command is still better than no round at all.
    log({ level: 'warn', event: 'worker.launch_fallback', method, message: e.message, duration_ms: Date.now() - t0 });
    ctx.stderr?.(`agent-task: worker launch via ${method} failed, started as a child process; it may end with the calling command: ${e.message}\n`);
    return { method: 'spawn', pid: spawnDetached(script, args, { ...opts, method: 'spawn' }) };
  }
}

/**
 * Starts `agent-task worker` detached (section 5) and writes its pid into the round at once, so
 * reconciliation does not take a fresh queued round for a lost one. log: the caller's journal.
 * Returns the pid, or null when the launch got no answer (see launchWorker).
 */
export function spawnWorker(ctx, task_id, round, log = () => {}) {
  const store = ctx.store(); // also makes sure the state root, the worker's cwd, exists
  const entry = path.join(ctx.pluginRoot, 'runner', 'agent-task.mjs');
  const t0 = Date.now();
  // cwd is the state root, not the caller's directory: a long-lived process must not hold that one.
  const { method, pid } = launchWorker(ctx, entry, ['worker', '--task', task_id, '--round', String(round)], log);
  if (pid === null) return null;
  log({ event: 'worker.launched', method, worker_pid: pid, duration_ms: Date.now() - t0 });
  store.updateRound(task_id, round, { worker_pid: pid });
  return pid;
}

// ---- environment (section 5, step 3) ----

/** Removes CLAUDE* and the module's prefixes (case-insensitive, as Windows names are), except env_keep. */
export function stripEnv(env, prefixes, keep = []) {
  const up = s => s.toUpperCase();
  const strip = ['CLAUDE', ...prefixes].map(up);
  const kept = new Set(keep.map(up));
  const out = {};
  const removed = [];
  for (const [name, value] of Object.entries(env)) {
    if (strip.some(p => up(name).startsWith(p)) && !kept.has(up(name))) removed.push(name);
    else out[name] = value;
  }
  return { env: out, removed };
}

// ---- one round ----

/**
 * Body of `agent-task worker`: setup, prompt, CLI, snapshot, verify, result.json, final status and event.
 * A round that already left queued (a second or late worker) is left alone: {skipped: true}.
 */
export async function runRound(ctx, task_id, n) {
  const store = ctx.store();
  const task = store.getTask(task_id);
  if (!task || !store.getRound(task_id, n)) throw new RunnerError('not_found', `round ${n} of task ${task_id} not found`);
  const dir = roundDir(ctx.stateRoot(), task_id, n);
  fs.mkdirSync(dir, { recursive: true });
  const log = roundLog(dir, task_id, n);
  const start = store.startRound(task_id, n, { worker_pid: process.pid });
  if (!start.changed) {
    log('warn', 'worker.skipped', { status: start.round.status });
    return { task_id, round: n, status: start.round.status, skipped: true };
  }
  log('info', 'worker.start', { pid: process.pid });
  for (let i = 1; i < n; i++) sweepCleanup(roundDir(ctx.stateRoot(), task_id, i), log);
  const r = newRun(ctx, task, start.round, dir, log);
  // The heartbeat goes on until the final status is written: snapshot and verify may take minutes,
  // and reconciliation must not take a live round for a lost one meanwhile.
  const beat = setInterval(() => heartbeat(r), timings(ctx.env).heartbeat);
  let status;
  try { status = await executeAndConclude(r); } finally { clearInterval(beat); }
  log('info', 'worker.end', { status, duration_ms: Date.now() - Date.parse(start.round.started_at) });
  return { task_id, round: n, status };
}

async function executeAndConclude(r) {
  try { await execute(r); } catch (e) {
    r.outcome = { status: 'failed', reason: 'internal', message: e.message };
    r.log('error', 'worker.error', { message: e.message, stack: e.stack });
  } finally {
    cleanup(r);
  }
  return conclude(r, { verify: true });
}

function newRun(ctx, task, round, dir, log) {
  return { ctx, store: ctx.store(), task, round, dir, log, cfg: null, adapter: null, outcome: null, exit: null, stop: null,
    warnings: [], checks: { setup: null, verify: [] }, env_removed: [], cleanupFiles: [], shellEnv: null,
    live: { state: {}, session_id: round.session_id ?? null, actual_model: null, usage: null, final_text: null, savedEventAt: 0 } };
}

function heartbeat(r) {
  try { r.store.updateRound(r.task.task_id, r.round.round, { heartbeat_at: r.store.now() }); }
  catch (e) { r.log('warn', 'heartbeat.failed', { message: e.message }); }
}

/**
 * True when the file lies strictly inside dir. path.relative compares without case on Windows and resolves "..",
 * so a list written by hand (or damaged) cannot reach a file outside the round directory.
 */
function insideDir(dir, file) {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Removes the files inside dir; others stay and are reported. True when all that may be removed are gone. */
function removeFiles(files, dir, log) {
  let all = true;
  for (const file of files) {
    if (!insideDir(dir, file)) { log('warn', 'cleanup.outside_round', { file, dir }); continue; }
    try { fs.rmSync(file, { force: true, recursive: true }); } catch (e) { all = false; log('warn', 'cleanup.failed', { file, message: e.message }); }
  }
  return all;
}

// A list whose files could not all be removed stays for the next sweep.
function dropList(dir, log) {
  try { fs.rmSync(path.join(dir, CLEANUP_LIST), { force: true }); } catch (e) { log('warn', 'cleanup.failed', { file: CLEANUP_LIST, message: e.message }); }
}

function cleanup(r) {
  if (removeFiles(r.cleanupFiles, r.dir, r.log)) dropList(r.dir, r.log);
}

/** Written before the CLI starts; a failed write fails the round before the launch (finally still cleans up). */
function recordCleanup(r) {
  if (r.cleanupFiles.length) writeAtomic(path.join(r.dir, CLEANUP_LIST), JSON.stringify(r.cleanupFiles));
}

/** Removes what the list of a round names, left by a worker that never reached its finally. */
function sweepCleanup(dir, log) {
  let files;
  try { files = JSON.parse(fs.readFileSync(path.join(dir, CLEANUP_LIST), 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') log('warn', 'cleanup.list_unreadable', { dir, message: e.message });
    return;
  }
  const valid = Array.isArray(files) ? files.filter(f => typeof f === 'string' && path.isAbsolute(f)) : [];
  const all = removeFiles(valid, dir, log);
  log(all ? 'info' : 'warn', 'cleanup.swept', { dir, removed: valid.length, complete: all });
  if (all) dropList(dir, log);
}

async function execute(r) {
  r.cfg = r.ctx.config();
  r.adapter = await loadAdapter(r.task.agent, r.ctx.env);
  const cfg = { settings: r.cfg.agents?.[r.task.agent] ?? {}, env: r.ctx.env };
  const rules = await r.adapter.envRules(cfg);
  r.shellEnv = stripEnv(r.ctx.env, [], r.cfg.env_keep).env;
  if (r.round.kind === 'first' && r.task.setup) {
    r.checks.setup = await runShell(r, r.task.setup, 'setup.log');
    if (!r.checks.setup.passed) {
      r.outcome = { status: 'failed', reason: 'setup', message: `setup exited with ${r.checks.setup.exit_code}` };
      return;
    }
  }
  let cli;
  try { cli = await r.adapter.resolveCli(cfg); } catch (e) {
    r.outcome = { status: 'failed', reason: 'spawn', message: e.message };
    r.log('error', 'cli.resolve_failed', { message: e.message });
    return;
  }
  const stripped = stripEnv(r.ctx.env, rules.strip ?? [], r.cfg.env_keep);
  r.env_removed = stripped.removed;
  const env = { ...stripped.env, ...rules.set };
  const prompt = writePrompt(r);
  const plan = await r.adapter.prepareLaunch(launchContext(r, cfg, cli, env, prompt));
  r.cleanupFiles = plan.cleanup ?? [];
  r.readOnly = plan.read_only === true;
  recordCleanup(r);
  await launch(r, cli, plan, { ...env, ...plan.env }, prompt);
}

function launchContext(r, cfg, cli, env, prompt) {
  const { task, round } = r;
  let session_id = null;
  if (round.kind === 'revise') {
    session_id = r.store.getRound(task.task_id, round.round - 1)?.session_id ?? null;
    if (!session_id) throw new RunnerError('internal', `round ${round.round} continues a session, but round ${round.round - 1} has none`);
  }
  return { kind: round.kind, round: round.round, task_id: task.task_id, prompt_path: prompt.path, prompt_chars: prompt.chars,
    session_id, model: task.model, effort: task.effort, worktree: task.worktree, round_dir: r.dir, options: task.options,
    settings: cfg.settings, cli, env };
}

// ---- prompt (section 6) ----

function writePrompt(r) {
  const { task, round } = r;
  const read = file => fs.readFileSync(file, 'utf8');
  const text = buildPrompt({
    templatesDir: path.join(r.ctx.pluginRoot, 'templates'), kind: round.kind, task_id: task.task_id, round: round.round,
    title: task.title ?? '', report_instructions: r.adapter.reportInstructions,
    statement: round.kind === 'revise' ? undefined : read(path.join(taskDir(r.ctx.stateRoot(), task.task_id), 'statement.md')),
    remarks: round.kind === 'first' ? undefined : read(path.join(r.dir, 'remarks.md')),
    diff_stat: round.kind === 'new_session' ? worktreeStat(r) : undefined,
  });
  const file = path.join(r.dir, 'prompt.md');
  fs.writeFileSync(file, text);
  return { path: file, chars: text.length };
}

function gitText(r, args) {
  const t0 = Date.now();
  const res = spawnSync('git', ['-C', r.task.worktree, ...args], { encoding: 'utf8', windowsHide: true });
  r.log(res.status === 0 ? 'info' : 'error', 'git', { args: args.slice(0, 2), exit_code: res.status, duration_ms: Date.now() - t0 });
  if (res.status !== 0) throw new RunnerError('internal', `git ${args.join(' ')}: ${res.error?.message ?? res.stderr.trim()}`);
  return res.stdout;
}

/** Stat of everything in the worktree against the base: tracked changes and untracked files (new_session). */
function worktreeStat(r) {
  const tracked = gitText(r, ['diff', '--stat', '--no-color', r.task.base_sha]).trimEnd();
  const untracked = gitText(r, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean).map(f => ` ${f} (новый файл)`);
  return [tracked, ...untracked].filter(Boolean).join('\n') || '(изменений нет)';
}

// ---- the CLI process (sections 5 and 9) ----

async function launch(r, cli, plan, env, prompt) {
  const fds = { err: fs.openSync(path.join(r.dir, 'stderr.log'), 'w'), events: fs.openSync(path.join(r.dir, 'events.jsonl'), 'a') };
  const t0 = Date.now();
  try {
    const child = startCli(r, cli, plan, env, fds);
    if (!child) return;
    if (plan.stdin === 'prompt') {
      child.stdin.on('error', e => r.log('warn', 'cli.stdin_failed', { message: e.message }));
      child.stdin.end(fs.readFileSync(prompt.path));
    }
    r.exit = await watch(r, child, fds);
    r.log(r.exit.error ? 'error' : 'info', 'cli.exit', { exit_code: r.exit.code ?? null, signal: r.exit.signal ?? null,
      stop: r.stop, error: r.exit.error?.code ?? null, duration_ms: Date.now() - t0 });
    r.outcome = await moduleOutcome(r);
  } finally {
    fs.closeSync(fds.err);
    fs.closeSync(fds.events);
  }
}

function startCli(r, cli, plan, env, fds) {
  let child;
  try {
    child = spawn(process.execPath, [cli.script, ...plan.args], { cwd: r.task.worktree, env, windowsHide: true, detached: POSIX,
      stdio: [plan.stdin === 'prompt' ? 'pipe' : 'ignore', 'pipe', fds.err] });
  } catch (e) {
    r.outcome = spawnFailure(e);
    r.log('error', 'cli.spawn_failed', { code: e.code ?? null, message: e.message });
    return null;
  }
  if (child.pid) {
    // spawn() returns once CreateProcess is done, so this time is the creation time within milliseconds;
    // proc.isAlive allows a few seconds of difference. On Windows libuv puts the child into the worker's
    // job object: if the worker dies, the CLI and its non-detached children go with it; reconcile stops
    // a CLI that is still alive.
    const fields = { cli_pid: child.pid, cli_started_at: new Date().toISOString() };
    r.store.updateRound(r.task.task_id, r.round.round, fields);
    r.log('info', 'cli.start', { pid: child.pid, script: cli.script, version: cli.version ?? null, args_count: plan.args.length });
  }
  return child;
}

const spawnFailure = e => ({ status: 'failed', reason: 'spawn', message: `${e.code ? e.code + ': ' : ''}${e.message}` });

/** Splits a byte stream into UTF-8 lines; a multi-byte character cut between chunks stays whole. */
function lineSplitter(onLine) {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  return {
    push(chunk) {
      buf += decoder.write(chunk);
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    },
    end() {
      buf += decoder.end();
      if (buf) onLine(buf);
      buf = '';
    },
  };
}

/** Feeds stdout lines to the module, keeps the time limits; resolves {code, signal} or {error} for a failed spawn. */
function watch(r, child, fds) {
  return new Promise(resolve => {
    const timers = startTimers(r, child);
    const lines = lineSplitter(line => onLine(r, child, line));
    let exited = null;
    let grace = null;
    let settled = false;
    const done = extra => {
      if (settled) return;
      settled = true;
      clearTimeout(grace);
      timers.stop();
      lines.end();
      resolve({ ...exited, ...extra });
    };
    child.stdout.on('data', chunk => {
      fs.writeSync(fds.events, chunk);
      lines.push(chunk);
      timers.touch();
    });
    child.on('error', error => done({ error }));
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      grace = setTimeout(() => { child.stdout.destroy(); done(); }, EXIT_GRACE_MS);
    });
    child.on('close', (code, signal) => { exited ??= { code, signal }; done(); });
  });
}

function startTimers(r, child) {
  const timeoutSec = r.task.timeout_sec ?? r.cfg.timeout_sec;
  const stallSec = r.cfg.stall_timeout_sec ?? 0;
  const limit = setTimeout(() => stopCli(r, child, 'timeout'), timeoutSec * 1000);
  let stall = null;
  const arm = () => {
    if (stallSec <= 0) return;
    clearTimeout(stall);
    stall = setTimeout(() => stopCli(r, child, 'stalled'), stallSec * 1000);
  };
  arm();
  return { touch: arm, stop: () => { clearTimeout(limit); clearTimeout(stall); } };
}

/** Stops the CLI tree once; the reason decides the round status (FORCED). */
function stopCli(r, child, reason, message = null) {
  if (r.stop) return;
  r.stop = { reason, message };
  const killed = child.exitCode === null && child.signalCode === null && killTree(child.pid);
  r.log('warn', 'cli.stop', { reason, pid: child.pid, killed });
}

// The module may tell what the other model means (glm: another provider is a dead Z.ai login, CEA-24 R12).
function mismatchMessage(r, actual) {
  let said = null;
  try { said = r.adapter.loginFallback?.({ requested: r.task.model, actual }) ?? null; } catch (e) {
    r.log('warn', 'login_fallback.failed', { message: e.message });
  }
  return said ?? `requested ${r.task.model}, the CLI runs ${actual}`;
}

function onLine(r, child, rawLine) {
  const line = rawLine.replace(/\r$/, '');
  if (!line.trim()) return;
  const now = Date.now();
  let u;
  try { u = r.adapter.parseLine(line, r.live.state); } catch (e) {
    r.log('warn', 'parse_line.failed', { message: e.message });
    return;
  }
  const fields = {};
  if (now - r.live.savedEventAt >= EVENT_SAVE_MS) { fields.last_event_at = new Date(now).toISOString(); r.live.savedEventAt = now; }
  if (u?.session_id && !r.live.session_id) fields.session_id = r.live.session_id = u.session_id;
  if (u?.actual_model) {
    if (u.actual_model !== r.live.actual_model) fields.actual_model = r.live.actual_model = u.actual_model;
    if (norm(u.actual_model) !== norm(r.task.model)) stopCli(r, child, 'model_mismatch', mismatchMessage(r, u.actual_model));
  }
  if (u?.usage) r.live.usage = u.usage;
  if (u?.final_text != null) r.live.final_text = u.final_text;
  if (u?.warnings?.length) r.warnings.push(...u.warnings);
  // Not in FORCED: the module's finish keeps the outcome it saw (state), the stop only saves the rest of the turn.
  if (u?.stop) stopCli(r, child, u.outcome?.reason ?? 'module', u.outcome?.message ?? null);
  if (Object.keys(fields).length) r.store.updateRound(r.task.task_id, r.round.round, fields);
}

async function moduleOutcome(r) {
  if (r.exit.error) return spawnFailure(r.exit.error);
  let out;
  try {
    out = await r.adapter.finish({ exit_code: r.exit.code, signal: r.exit.signal, state: r.live.state,
      stderr_path: path.join(r.dir, 'stderr.log'), round_dir: r.dir, worktree: r.task.worktree });
  } catch (e) {
    r.log('error', 'module.finish_failed', { message: e.message });
    out = { status: 'failed', reason: 'internal', message: `module finish: ${e.message}` };
  }
  const forced = r.stop && FORCED[r.stop.reason];
  return forced ? { ...out, ...forced, message: r.stop.message ?? out.message ?? null } : out;
}

// ---- setup and verify: shell commands of the caller ----

/** Runs a shell command in the worktree with verify_timeout_sec; output to <round>/<logName>. */
function runShell(r, command, logName) {
  const log_path = path.join(r.dir, logName);
  const limitSec = r.cfg?.verify_timeout_sec ?? VERIFY_TIMEOUT_DEFAULT;
  const fd = fs.openSync(log_path, 'w');
  const t0 = Date.now();
  return new Promise(resolve => {
    let timedOut = false;
    let ended = false;
    const child = spawn(command, { shell: true, cwd: r.task.worktree, env: r.shellEnv ?? r.ctx.env, windowsHide: true,
      detached: POSIX, stdio: ['ignore', fd, fd] });
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, limitSec * 1000);
    const end = (code, error) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (timedOut || error) fs.writeSync(fd, `\nagent-task: ${error ? error.message : `stopped after ${limitSec} s`}\n`);
      fs.closeSync(fd);
      const res = { command, exit_code: timedOut || error ? null : code, passed: !timedOut && !error && code === 0, duration_ms: Date.now() - t0, log_path };
      r.log(res.passed ? 'info' : 'warn', 'shell', { log: logName, exit_code: res.exit_code, timed_out: timedOut, duration_ms: res.duration_ms });
      resolve(res);
    };
    child.on('error', e => end(null, e));
    child.on('close', code => end(code));
  });
}

// ---- after the round: snapshot, verify, report, result.json, status and event ----

/** Final outcome merged with what was seen on the way (module, stdout, runner). */
function finalOutcome(r) {
  const o = r.outcome ?? { status: 'failed', reason: 'internal', message: 'the round ended without an outcome' };
  return { status: o.status, reason: o.reason ?? null, message: o.message ?? null,
    session_id: o.session_id ?? r.live.session_id, report_text: o.report_text ?? r.live.final_text ?? null,
    usage: o.usage ?? r.live.usage ?? null, context: o.context ?? null };
}

// Message of the round commit (decision 18): the report summary, then a trailer naming task, round and outcome.
// A report that does not parse leaves the trailer alone; saveReport warns report_format about it.
function roundMessage(r, o) {
  let summary = null;
  try { summary = parseReport(o.report_text, loadReportSchema(path.join(r.ctx.pluginRoot, 'templates'))).json?.summary?.trim() || null; }
  catch { /* no usable report: the trailer is the message */ }
  const trailer = `agent-task: ${r.task.task_id} r${r.round.round}, ${o.status}${o.reason ? '/' + o.reason : ''}`;
  return summary ? `${summary}\n\n${trailer}` : trailer;
}

/**
 * Snapshot into refs/agent-task/<task_id>/r<N> and the round diffs (git.mjs, section 7). On the task branch the
 * snapshot is a commit there, authored by the executor <agent>/<model> (decision 18). A failure is the
 * warning snapshot_failed, never the end of the round; a snapshot whose diffs failed keeps its sha.
 */
function takeSnapshot(r, o) {
  const { task, round } = r;
  const prev = round.round > 1 ? r.store.getRound(task.task_id, round.round - 1)?.snapshot_sha : null;
  // git.mjs logs one object per git command; runner.log takes (level, event, fields).
  const log = ({ level, event, ...fields }) => r.log(level, event, fields);
  const failed = (step, e, sha = null) => {
    r.log('error', 'snapshot.failed', { step, message: e.message });
    r.warnings.push({ code: 'snapshot_failed', message: `${step}: ${e.message}` });
    return { sha, diff: null };
  };
  let snap;
  try {
    const heads = r.store.listRounds(task.task_id).map(x => x.snapshot_sha).filter(Boolean);
    const author = { name: `${task.agent}/${r.live.actual_model ?? task.model}`, email: `${task.agent}@agent-task` };
    snap = git.snapshot({ worktree: task.worktree, task_id: task.task_id, name: `r${round.round}`, base_sha: task.base_sha, heads,
      branch: task.branch, commit: { message: roundMessage(r, o), author }, identity: r.cfg?.git_identity, log });
  } catch (e) { return failed('snapshot', e); }
  r.warnings.push(...snap.warnings);
  r.log('info', 'snapshot', { sha: snap.sha, ref: snap.ref, on_branch: snap.on_branch });
  try {
    const diff = git.writeDiffs({ cwd: task.worktree, base_sha: task.base_sha, from_sha: prev ?? task.base_sha, to_sha: snap.sha, dir: r.dir, log });
    return { sha: snap.sha, diff };
  } catch (e) { return failed('diff', e, snap.sha); }
}

/** The round as cancel, abort or reconciliation closed it, with the event_id they recorded; null while it is ours. */
function closedRound(r) {
  const row = r.store.getRound(r.task.task_id, r.round.round);
  if (!TERMINAL_STATUSES.has(row.status)) return null;
  const event = r.store.listEvents(r.task.task_id).find(e => e.round === row.round);
  return { ...row, event_id: event?.event_id ?? null };
}

function saveReport(r, o) {
  const md_path = path.join(r.dir, 'report.md');
  const json_path = path.join(r.dir, 'report.json');
  fs.writeFileSync(md_path, o.report_text ?? '');
  let parsed;
  try { parsed = parseReport(o.report_text, loadReportSchema(path.join(r.ctx.pluginRoot, 'templates'))); }
  catch (e) { parsed = { json: null, error: e.message }; }
  if (parsed.json) writeAtomic(json_path, JSON.stringify(parsed.json, null, 2) + '\n');
  // A failed round without a final message has no report to complain about.
  else if (o.report_text || o.status === 'completed') r.warnings.push({ code: 'report_format', message: parsed.error });
  if (parsed.json && r.round.kind !== 'first' && parsed.json.remarks_addressed.length === 0) {
    r.warnings.push({ code: 'report_format', message: 'remarks_addressed is empty in a revise round' });
  }
  return { text: o.report_text, json: parsed.json, md_path, json_path: parsed.json ? json_path : null };
}

function addWarnings(r, o) {
  const has = code => r.warnings.some(w => w.code === code);
  if (r.exit && !r.exit.error && !r.live.actual_model && !has('model_unverified')) {
    r.warnings.push({ code: 'model_unverified', message: `the CLI did not report its model; requested ${r.task.model}` });
  }
  const c = o.context;
  if (c?.window > 0 && c.used / c.window > CONTEXT_HIGH) {
    r.warnings.push({ code: 'context_high', message: `context ${Math.round((100 * c.used) / c.window)}% used; consider revise --new-session` });
  }
}

/** CEA-19: a completed round whose executor gave up, or that changed no file, is no work to review (nextAction). */
function workWarnings(r, o, snap, report) {
  if (o.status !== 'completed') return;
  if (report.json?.status === 'blocked') {
    r.warnings.push({ code: 'executor_blocked', message: `the executor reported blocked: ${report.json.summary ?? ''}`.trim() });
  }
  if (r.readOnly) return; // a read-only launch changes no file by design
  let size = null;
  try { size = snap.diff ? fs.statSync(snap.diff.round_patch_path).size : null; } catch { /* no round patch: diff failed, snapshot_failed says so */ }
  if (size === 0) r.warnings.push({ code: 'no_changes', message: `round ${r.round.round} changed no file in the worktree` });
}

/**
 * Snapshot and diff at any outcome, then verify, report files, result.json (atomic) and, in one
 * transaction, the final status with its event (section 5, steps 9-10). Returns the final status.
 */
async function conclude(r, { verify }) {
  const o = finalOutcome(r);
  // cancel, abort or reconciliation may finish the round meanwhile: their status, event and snapshot
  // stand. Closed before the snapshot: no snapshot of ours, it would move the ref r<N> off theirs.
  const early = closedRound(r);
  const snap = early ? { sha: null, diff: null } : takeSnapshot(r, o);
  if (verify && !early) for (const command of r.task.verify ?? []) r.checks.verify.push(await runShell(r, command, `verify-${r.checks.verify.length + 1}.log`));
  let report;
  try { report = saveReport(r, o); } catch (e) {
    r.log('error', 'report.failed', { message: e.message });
    report = { text: o.report_text, json: null, md_path: null, json_path: null };
  }
  addWarnings(r, o);
  const closed = early ?? closedRound(r);
  o.event_id = closed ? closed.event_id : randomUUID();
  if (closed) {
    Object.assign(o, { status: closed.status, reason: closed.reason });
    snap.sha = closed.snapshot_sha ?? snap.sha;
  }
  workWarnings(r, o, snap, report);
  const res = buildResult(r, o, snap, report);
  writeAtomic(res.paths.result, JSON.stringify(res, null, 2) + '\n');
  return finishFromResult(r.ctx, r.store, r.task, res, r.log);
}

function buildResult(r, o, snap, report) {
  const { task, round, dir } = r;
  const started = r.store.getRound(task.task_id, round.round).started_at;
  const finished_at = new Date().toISOString();
  return {
    schema: 1, event_id: o.event_id, task_id: task.task_id, round: round.round, kind: round.kind,
    status: o.status, reason: o.reason, message: o.message, session_id: o.session_id,
    exit_code: r.exit?.code ?? null, signal: r.exit?.signal ?? null, actual_model: r.live.actual_model,
    started_at: started, finished_at, duration_sec: started ? Math.round((Date.parse(finished_at) - Date.parse(started)) / 1000) : null,
    snapshot_sha: snap.sha, report, diff: snap.diff, checks: r.checks, usage: o.usage, context: o.context,
    warnings: r.warnings, env_removed: r.env_removed,
    paths: { round_dir: dir, prompt: path.join(dir, 'prompt.md'), events: path.join(dir, 'events.jsonl'),
      stderr: path.join(dir, 'stderr.log'), runner_log: path.join(dir, 'runner.log'), result: path.join(dir, 'result.json') },
  };
}

/** Status and event in one transaction, then the event copy in <state_root>/events/ (section 10). */
function finishFromResult(ctx, store, task, res, log) {
  const fields = { status: res.status, reason: res.reason ?? null, session_id: res.session_id ?? null,
    exit_code: res.exit_code ?? null, snapshot_sha: res.snapshot_sha ?? null, actual_model: res.actual_model ?? null };
  const fin = store.finishRound(task.task_id, res.round, fields, { event_id: res.event_id ?? randomUUID() });
  if (fin.changed) writeAtomic(path.join(ctx.stateRoot(), 'events', `${fin.event_id}.json`), JSON.stringify(eventOf(task, res, fin.event_id), null, 2) + '\n');
  if (DEAD_LOGIN.has(res.reason)) {
    forgetLogin({ stateRoot: ctx.stateRoot(), agent: task.agent, model: task.model, stderr: text => log('warn', 'login_check.forget_failed', { message: text.trim() }) });
  }
  log(fin.changed ? 'info' : 'warn', 'round.finished', { status: fin.round.status, reason: fin.round.reason, changed: fin.changed, event_id: fin.event_id });
  return fin.round.status;
}

function eventOf(task, res, event_id) {
  const verify = res.checks?.verify ?? [];
  return {
    schema: 1, event_id, type: 'round.finished', task_id: task.task_id, agent: task.agent, round: res.round,
    status: res.status, reason: res.reason ?? null, model: task.model, session_id: res.session_id ?? null,
    snapshot_sha: res.snapshot_sha ?? null, result_path: res.paths?.result ?? null, worktree: task.worktree,
    summary: (res.report?.text ?? '').slice(0, SUMMARY_CHARS), changed_files: res.diff?.files?.length ?? null,
    verify: { passed: verify.filter(v => v.passed).length, failed: verify.filter(v => !v.passed).length },
    duration_sec: res.duration_sec ?? null, attempts: 0,
  };
}

// ---- reconciliation (section 12) ----

// Tests stop a command at a named point to change the state under it (AGENT_TASK_TEST_HOLD_AT, section 13):
// it writes <AGENT_TASK_TEST_HOLD_FILE>.reached and waits, up to 30 s, until the test creates the file itself.
export function testHold(env, at) {
  const file = env.AGENT_TASK_TEST_HOLD_FILE;
  if (env.AGENT_TASK_TEST_HOLD_AT !== at || !file) return;
  fs.writeFileSync(file + '.reached', '');
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (const end = Date.now() + 30_000; !fs.existsSync(file) && Date.now() < end;) Atomics.wait(cell, 0, 0, 50);
}

/**
 * For every queued or running round: a result.json without a final status is finished from the file;
 * a lost round (dead worker, heartbeat older than 120 s, or no heartbeat and created over 120 s ago)
 * gets its CLI tree stopped, a snapshot, failed/lost_process with the session from events.jsonl, an event.
 * Problems with one round are logged and do not stop the others or the command.
 */
export async function reconcile(ctx, store = ctx.store()) {
  for (const row of store.activeRounds()) {
    try { await reconcileRound(ctx, store, row); } catch (e) {
      ctx.stderr?.(`agent-task: reconcile ${row.task_id} r${row.round}: ${e.message}\n`);
      roundLog(roundDir(ctx.stateRoot(), row.task_id, row.round), row.task_id, row.round)('error', 'reconcile.failed', { message: e.message });
    }
  }
  for (const task of store.openTasksWithoutRounds()) failLostPrepare(ctx, store, task);
}

// A submit that died after the task record and before round 1: failed/prepare, so the same task_id can be
// submitted again (replaced_failed). The repository lock is held from the decision to the end of the rollback,
// so a new submit of the same task_id cannot create its worktree in between and lose it to this rollback.
// The lock is tried, never awaited: a command (status --wait above all) must not hang on reconciliation;
// a held lock puts the task off to the next call.
function failLostPrepare(ctx, store, task) {
  if (!prepareLost(task, null, ctx.env)) return;
  testHold(ctx.env, 'reconcile.prepare_lost');
  const log = journal(path.join(taskDir(ctx.stateRoot(), task.task_id), 'runner.log'), { task_id: task.task_id, round: null, command: ctx.command });
  try {
    git.repoLock(store, task.repo, { waitMs: 0 })(() => {
      // The list was read before the lock: a slow submit may have opened round 1 since, or a new one replaced the task.
      if (!store.failLostPrepare(task.task_id, task.created_at)) {
        log({ level: 'info', event: 'reconcile.prepare_lost_stale', created_at: task.created_at });
        return;
      }
      log({ level: 'warn', event: 'reconcile.prepare_lost', created_at: task.created_at, branch: task.branch, worktree: task.worktree });
      rollbackLostPrepare(ctx, task, log);
    });
  } catch (e) { // another command holds the lock (busy): the next call retries
    log({ level: 'warn', event: 'reconcile.prepare_lost_skipped', message: e.message });
  }
}

// Removes the branch and worktree the lost submit made under the runner's own names (git.leftoverPrepare);
// the caller's names and ready worktree stay. Runs under the caller's lock. Never throws: a failure is a warning.
function rollbackLostPrepare(ctx, task, log) {
  const t0 = Date.now();
  try {
    const requested = task.options.requested ?? {};
    const left = git.leftoverPrepare({ repo: task.repo, task_id: task.task_id, agent: task.agent, branch: requested.branch ?? null,
      worktree: requested.worktree ?? null, worktrees_root: ctx.config().worktrees_root, log });
    const { errors } = left ? git.rollbackPrepare({ repo: task.repo, ...left, log }) : { errors: [] };
    log({ level: errors.length ? 'warn' : 'info', event: 'reconcile.prepare_rollback', worktree: left?.worktree ?? null,
      branch: left?.created.branch ? left.branch : null, errors, duration_ms: Date.now() - t0 });
    if (errors.length) ctx.stderr?.(`agent-task: rollback of the lost submit ${task.task_id}: ${errors.join('; ')}\n`);
  } catch (e) {
    log({ level: 'warn', event: 'reconcile.prepare_rollback', worktree: null, branch: null, errors: [e.message], duration_ms: Date.now() - t0 });
    ctx.stderr?.(`agent-task: rollback of the lost submit ${task.task_id}: ${e.message}\n`);
  }
}

async function reconcileRound(ctx, store, row) {
  const dir = roundDir(ctx.stateRoot(), row.task_id, row.round);
  const log = roundLog(dir, row.task_id, row.round);
  const task = store.getTask(row.task_id);
  const resultFile = path.join(dir, 'result.json');
  if (fs.existsSync(resultFile)) {
    log('warn', 'reconcile.from_result', {});
    finishFromResult(ctx, store, task, { ...JSON.parse(fs.readFileSync(resultFile, 'utf8')), round: row.round }, log);
    return;
  }
  const why = lostReason(row, Date.now(), timings(ctx.env).lostAfter);
  if (!why) return;
  fs.mkdirSync(dir, { recursive: true });
  log('warn', 'reconcile.lost', { why, worker_pid: row.worker_pid, cli_pid: row.cli_pid });
  if (row.cli_pid) log('info', 'reconcile.cli_stop', { pid: row.cli_pid, killed: killTree(row.cli_pid, row.cli_started_at) });
  sweepCleanup(dir, log);
  const r = newRun(ctx, task, row, dir, log);
  try { r.cfg = ctx.config(); } catch (e) { log('warn', 'reconcile.config_failed', { message: e.message }); }
  r.live.session_id = row.session_id ?? await sessionFromEvents(task.agent, ctx.env, dir, log);
  r.outcome = { status: 'failed', reason: 'lost_process', message: `worker lost: ${why}` };
  await conclude(r, { verify: false });
}

function lostReason(row, now, lostAfter) {
  const sec = `${Math.round(lostAfter / 1000)} s`;
  if (row.worker_pid && !isAlive(row.worker_pid)) return 'worker process is gone';
  if (row.heartbeat_at) return now - Date.parse(row.heartbeat_at) > lostAfter ? `heartbeat is older than ${sec}` : null;
  return now - Date.parse(row.created_at) > lostAfter ? `worker did not start within ${sec}` : null;
}

async function sessionFromEvents(agent, env, dir, log) {
  const file = path.join(dir, 'events.jsonl');
  if (!fs.existsSync(file)) return null;
  const adapter = await loadAdapter(agent, env);
  const state = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const u = adapter.parseLine(line.replace(/\r$/, ''), state); if (u?.session_id) return u.session_id; }
    catch (e) { log('warn', 'reconcile.parse_failed', { message: e.message }); }
  }
  return null;
}
