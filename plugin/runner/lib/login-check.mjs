// Live login check (CEA-21, docs/spec.md, sections 4.2 and 4.8): one short round of the agent's CLI in a temp dir,
// through the module's own prepareLaunch, parseLine and finish, so the request is the one a real round makes.
// Login files may be there while the login itself is dead (an expired token); only a request shows it.
// For modules with supports.login_check; the others are not checked (null).
// A passed check may be remembered (submit, CEA-21 R5): a check costs a model request (~20k tokens) and up to 2 min,
// while a key login does not expire. The memory is per agent and provider, lives TTL_MS and is forgotten when the
// module's loginStamp (the CLI login files) changes. doctor always checks.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripEnv } from './worker.mjs';

// The fake CLI of the tests recognises the check by this prefix (test/fake-zcode.mjs).
export const PROBE_PROMPT = '[agent-task:login-check] Ответь одним словом: OK. Ничего не делай, инструменты не вызывай.';
// A cold start of the CLI and one model request; AGENT_TASK_LOGIN_CHECK_TIMEOUT_MS overrides it.
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT = 16 * 1024 * 1024;
// How long a passed check is remembered; AGENT_TASK_LOGIN_CHECK_TTL_MS overrides it, 0 turns the memory off.
const DEFAULT_TTL_MS = 45 * 60_000;
const MEMORY_FILE = 'login-check.json';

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

async function probe(adapter, { dir, settings, env, model, effort, cfg }) {
  const worktree = path.join(dir, 'work');
  fs.mkdirSync(worktree);
  const cli = await adapter.resolveCli({ settings, env });
  const rules = await adapter.envRules({ settings, env });
  const childEnv = { ...stripEnv(env, rules.strip ?? [], cfg.env_keep).env, ...rules.set };
  const plan = await adapter.prepareLaunch(launchCtx({ dir, worktree, model, effort, settings, cli, env: childEnv }));
  const limit = limitOf(env);
  const r = spawnSync(process.execPath, [cli.script, ...plan.args], { cwd: worktree, env: { ...childEnv, ...plan.env },
    encoding: 'utf8', timeout: limit, maxBuffer: MAX_OUTPUT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error?.code === 'ETIMEDOUT') return { ok: false, reason: 'timeout', detail: `no answer within ${limit} ms, stopped` };
  if (r.error) return { ok: false, reason: 'spawn', detail: r.error.message };
  const stderr_path = path.join(dir, 'stderr.log');
  fs.writeFileSync(stderr_path, r.stderr ?? '');
  const state = {};
  for (const line of (r.stdout ?? '').split(/\r?\n/)) if (line.trim()) adapter.parseLine(line, state);
  const out = await adapter.finish({ exit_code: r.status, signal: r.signal, state, stderr_path, round_dir: dir, worktree });
  if (out.status === 'completed') return { ok: true, reason: null, detail: `${model}: the CLI answered` };
  return { ok: false, reason: out.reason ?? out.status, detail: out.message ?? out.status };
}

// ---- the memory of passed checks: <state root>/login-check.json, {"<agent> <provider>": {at, stamp}} ----

function readMemory(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { return {}; } // none yet or broken: check again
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

async function memoryOf({ agent, adapter, ctx, model }) {
  const ttl = msOf(ctx.env.AGENT_TASK_LOGIN_CHECK_TTL_MS, DEFAULT_TTL_MS);
  if (!ttl || typeof adapter.loginStamp !== 'function') return null;
  const stamp = await adapter.loginStamp({ settings: ctx.config().agents?.[agent] ?? {}, env: ctx.env });
  if (!stamp) return null;
  const slash = model.indexOf('/');
  return { file: path.join(ctx.stateRoot(), MEMORY_FILE), key: `${agent} ${slash > 0 ? model.slice(0, slash) : model}`, stamp, ttl };
}

/** The remembered check, when it passed within ttl with the same login. */
function recall(mem) {
  const entry = readMemory(mem.file)[mem.key];
  const age = Date.now() - (entry?.at ?? 0);
  return entry?.stamp === mem.stamp && age >= 0 && age < mem.ttl ? age : null;
}

// ---- the check ----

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
  ctx.stderr?.(`agent-task: login check of ${agent} (${model}): ${result.ok ? 'ok' : result.reason}, ${Date.now() - t0} ms\n`);
  return result;
}
