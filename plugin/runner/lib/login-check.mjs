// Live login check (CEA-21, docs/spec.md, sections 4.2 and 4.8): one short round of the agent's CLI in a temp dir,
// through the module's own prepareLaunch, parseLine and finish, so the request is the one a real round makes.
// Login files may be there while the login itself is dead (an expired token); only a request shows it.
// For modules with supports.login_check; the others are not checked (null).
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

function limitOf(env) {
  const ms = Number(env.AGENT_TASK_LOGIN_CHECK_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_TIMEOUT_MS;
}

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

/**
 * {ok, reason, detail} of one probe round with the given model, or null when the module has no live check.
 * Never throws: a check that could not run is {ok: false} with the reason. Removes its temp dir in any case.
 */
export async function checkLogin({ agent, adapter, ctx, model, effort }) {
  if (adapter.supports?.login_check !== true) return null;
  const t0 = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-task-login-'));
  let result;
  try {
    const cfg = ctx.config();
    result = await probe(adapter, { dir, settings: cfg.agents?.[agent] ?? {}, env: ctx.env, model, effort, cfg });
  } catch (e) {
    result = { ok: false, reason: 'error', detail: e.message };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  ctx.stderr?.(`agent-task: login check of ${agent} (${model}): ${result.ok ? 'ok' : result.reason}, ${Date.now() - t0} ms\n`);
  return result;
}
