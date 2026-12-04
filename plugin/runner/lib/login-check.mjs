// Live login check (CEA-21, docs/spec.md, sections 4.2 and 4.8): one short round of the agent's CLI in a temp dir,
// through the module's own prepareLaunch, parseLine and finish, so the request is the one a real round makes.
// Login files may be there while the login itself is dead (an expired token); only a request shows it.
// For modules with supports.login_check; the others are not checked (null).
// The CLI may answer with another model than the one asked for (ZCode with a dead Z.ai login silently runs another
// provider of the user's config, CEA-21 R6): the check compares the reported model and stops the CLI at once; the
// module's loginFallback tells what that means, else it is model_mismatch.
// A passed check may be remembered (submit, CEA-21 R5): a check costs a model request (~20k tokens) and up to 2 min,
// while a key login does not expire. The memory is per agent and provider, lives TTL_MS and is forgotten when the
// module's loginStamp (the CLI login files) changes. doctor always checks.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killTree } from './proc.mjs';
import { stripEnv } from './worker.mjs';

// The fake CLI of the tests recognises the check by this prefix (test/fake-zcode.mjs).
export const PROBE_PROMPT = '[agent-task:login-check] Ответь одним словом: OK. Ничего не делай, инструменты не вызывай.';
// A cold start of the CLI and one model request; AGENT_TASK_LOGIN_CHECK_TIMEOUT_MS overrides it.
const DEFAULT_TIMEOUT_MS = 120_000;
// How long a passed check is remembered; AGENT_TASK_LOGIN_CHECK_TTL_MS overrides it, 0 turns the memory off.
const DEFAULT_TTL_MS = 45 * 60_000;
const MEMORY_FILE = 'login-check.json';
// A stopped CLI gets this long to close its output: a process it left may hold it open (CEA-24 R10).
const STOP_GRACE_MS = 5_000;
// stderr is kept up to this many characters, its end, where the CLI writes its error (CEA-24 R11).
const STDERR_MAX = 16 * 1024 * 1024;

function msOf(value, fallback) {
  const ms = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(ms) && ms >= 0 ? ms : fallback;
}
const limitOf = env => msOf(env.AGENT_TASK_LOGIN_CHECK_TIMEOUT_MS, 0) || DEFAULT_TIMEOUT_MS;

function launchCtx({ dir, worktree, model, effort, settings, cli, env }) {
  const prompt_path = path.join(dir, 'prompt.md');
  fs.writeFileSync(prompt_path, PROBE_PROMPT);
  return { kind: 'first', round: 0, task_id: 'login-check', prompt_path, prompt_chars: PROBE_PROMPT.length, session_id: null,
    model, effort, worktree, round_dir: dir, options: {}, settings, cli, env };
}

const norm = s => String(s).trim().toLowerCase();

/**
 * Runs the CLI, its stdout parsed line by line by the module. Stops it at the time limit, and at once when it reports
 * a model other than the requested one: that request runs on a key the task did not ask for.
 * Resolves {code, signal, stderr, state, actual, stopped: null|'timeout'|'switched'}.
 */
/** Keeps the last max characters of what is pushed. */
function tailBuffer(max) {
  const chunks = [];
  let size = 0;
  return {
    push(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      while (chunks.length > 1 && size - chunks[0].length >= max) size -= chunks.shift().length;
    },
    text: () => chunks.join('').slice(-max),
  };
}

function runCli(adapter, { script, args, cwd, env, limit, model }) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const run = { state: {}, actual: null, stopped: null };
    const stderr = tailBuffer(STDERR_MAX);
    let rest = '', grace = null, done = false;
    const end = (code, signal) => {
      if (done) return;
      done = true; clearTimeout(timer); clearTimeout(grace);
      if (rest) onLine(rest);
      resolve({ ...run, stderr: stderr.text(), code, signal });
    };
    // A CLI that does not close its output after the stop is no longer waited for: the check must answer.
    const stop = why => {
      if (run.stopped) return;
      run.stopped = why;
      killTree(child.pid) || child.kill();
      grace = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); end(child.exitCode, child.signalCode); }, STOP_GRACE_MS);
    };
    const timer = setTimeout(() => stop('timeout'), limit);
    const onLine = line => {
      const u = line.trim() ? adapter.parseLine(line, run.state) : null;
      if (u?.actual_model && !run.actual) run.actual = u.actual_model;
      if (run.actual && norm(run.actual) !== norm(model)) stop('switched');
    };
    child.stdout.setEncoding('utf8').on('data', chunk => { const lines = (rest + chunk).split(/\r?\n/); rest = lines.pop(); lines.forEach(onLine); });
    child.stderr.setEncoding('utf8').on('data', chunk => stderr.push(chunk));
    child.on('error', e => { done = true; clearTimeout(timer); clearTimeout(grace); reject(e); });
    child.on('close', end);
  });
}

/** The check's answer when the CLI ran another model than the requested one. */
function switched(adapter, model, actual) {
  const message = typeof adapter.loginFallback === 'function' ? adapter.loginFallback({ requested: model, actual }) : null;
  return message ? { ok: false, reason: 'login_required', detail: message }
    : { ok: false, reason: 'model_mismatch', detail: `requested ${model}, the CLI runs ${actual}` };
}

async function probe(adapter, { dir, settings, env, model, effort, cfg }) {
  const worktree = path.join(dir, 'work');
  fs.mkdirSync(worktree);
  const cli = await adapter.resolveCli({ settings, env });
  const rules = await adapter.envRules({ settings, env });
  const childEnv = { ...stripEnv(env, rules.strip ?? [], cfg.env_keep).env, ...rules.set };
  const plan = await adapter.prepareLaunch(launchCtx({ dir, worktree, model, effort, settings, cli, env: childEnv }));
  const limit = limitOf(env);
  let r;
  try { r = await runCli(adapter, { script: cli.script, args: plan.args, cwd: worktree, env: { ...childEnv, ...plan.env }, limit, model }); }
  catch (e) { return { ok: false, reason: 'spawn', detail: e.message }; }
  if (r.stopped === 'switched') return switched(adapter, model, r.actual);
  if (r.stopped === 'timeout') return { ok: false, reason: 'timeout', detail: `no answer within ${limit} ms, stopped` };
  const stderr_path = path.join(dir, 'stderr.log');
  fs.writeFileSync(stderr_path, r.stderr);
  const out = await adapter.finish({ exit_code: r.code, signal: r.signal, state: r.state, stderr_path, round_dir: dir, worktree });
  if (out.status === 'completed') return { ok: true, reason: null, detail: `${model}: the CLI answered` };
  return { ok: false, reason: out.reason ?? out.status, detail: out.message ?? out.status };
}

// ---- the memory of passed checks: <state root>/login-check.json, {"<agent> <provider>": {at, stamp}} ----

// None yet, broken or not an object (CEA-24 R9): check again.
function readMemory(file) {
  let all;
  try { all = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
}

/** Never throws: a memory that cannot be written only costs another check. */
function writeMemory(ctx, file, update) {
  try {
    const all = update(readMemory(file));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all));
    fs.renameSync(tmp, file);
  } catch (e) {
    ctx.stderr?.(`agent-task: login check memory ${file}: ${e.message}\n`);
  }
}

// One entry per agent and provider: the part of the model id before "/".
function keyOf(agent, model) {
  const slash = model.indexOf('/');
  return `${agent} ${slash > 0 ? model.slice(0, slash) : model}`;
}

/**
 * Forgets the remembered check of the agent and the provider of the model (CEA-21 R7): a round or a check that saw a
 * dead login. Never throws; stderr(text) is told when the memory cannot be written.
 */
export function forgetLogin({ stateRoot, agent, model, stderr }) {
  try {
    const file = path.join(stateRoot, MEMORY_FILE);
    const key = keyOf(agent, model);
    if (!(key in readMemory(file))) return;
    writeMemory({ stderr }, file, all => { const { [key]: _, ...rest } = all; return rest; });
  } catch (e) {
    stderr?.(`agent-task: login check memory: ${e.message}\n`); // no state root: nothing remembered there
  }
}

async function memoryOf({ agent, adapter, ctx, model }) {
  const ttl = msOf(ctx.env.AGENT_TASK_LOGIN_CHECK_TTL_MS, DEFAULT_TTL_MS);
  if (!ttl || typeof adapter.loginStamp !== 'function') return null;
  const stamp = await adapter.loginStamp({ settings: ctx.config().agents?.[agent] ?? {}, env: ctx.env });
  if (!stamp) return null;
  return { file: path.join(ctx.stateRoot(), MEMORY_FILE), key: keyOf(agent, model), stamp, ttl };
}

/** The remembered check, when it passed within ttl with the same login. */
function recall(mem) {
  const entry = readMemory(mem.file)[mem.key];
  const age = Date.now() - (entry?.at ?? 0);
  return entry?.stamp === mem.stamp && age >= 0 && age < mem.ttl ? age : null;
}

// ---- the check ----

// ctx.stateRoot() throws when there is none; forgetLogin then reports it.
const stateRootOf = ctx => { try { return ctx.stateRoot(); } catch { return undefined; } };

function removeDir(dir, ctx) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
  catch (e) { ctx.stderr?.(`agent-task: login check: could not remove ${dir}: ${e.message}\n`); } // busy on Windows: a process the CLI left
}

async function probeOnce({ agent, adapter, ctx, model, effort }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-task-login-'));
  try {
    const cfg = ctx.config();
    return await probe(adapter, { dir, settings: cfg.agents?.[agent] ?? {}, env: ctx.env, model, effort, cfg });
  } catch (e) {
    return { ok: false, reason: 'error', detail: e.message };
  } finally {
    removeDir(dir, ctx);
  }
}

/**
 * {ok, reason, detail} of one probe round with the given model, or null when the module has no live check.
 * remember: a check passed within the TTL with the same login answers without a request (submit; doctor never).
 * Never throws: a check that could not run is {ok: false} with the reason. Removes its temp dir in any case.
 */
export async function checkLogin({ agent, adapter, ctx, model, effort, remember = false }) {
  if (adapter.supports?.login_check !== true) return null;
  const t0 = Date.now();
  let mem = null;
  try { mem = remember ? await memoryOf({ agent, adapter, ctx, model }) : null; } catch (e) { ctx.stderr?.(`agent-task: login check memory: ${e.message}\n`); }
  const age = mem ? recall(mem) : null;
  if (age !== null) {
    ctx.stderr?.(`agent-task: login check of ${agent} (${model}): ok, remembered from ${Math.round(age / 60_000)} min ago\n`);
    return { ok: true, reason: null, detail: `${model}: passed ${Math.round(age / 60_000)} min ago with the same login` };
  }
  const result = await probeOnce({ agent, adapter, ctx, model, effort });
  if (mem) writeMemory(ctx, mem.file, all => { const { [mem.key]: _, ...rest } = all; return result.ok ? { ...rest, [mem.key]: { at: Date.now(), stamp: mem.stamp } } : rest; });
  else if (result.reason === 'login_required') forgetLogin({ stateRoot: stateRootOf(ctx), agent, model, stderr: ctx.stderr });
  ctx.stderr?.(`agent-task: login check of ${agent} (${model}): ${result.ok ? 'ok' : result.reason}, ${Date.now() - t0} ms\n`);
  return result;
}
