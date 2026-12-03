// agent-task submit (docs/spec.md, section 4.2).
// Validation of inputs — agent module, unsupported options, model and effort, statement file — runs before
// anything is created, so a bad request exits with code 2 and leaves no traces (check 20). Then the task
// record, the synchronous part (base SHA, branch and worktree, statement.md, round 1, the worker) and the answer;
// a failure in the synchronous part rolls back what submit itself created and leaves the task failed/prepare.
import fs from 'node:fs';
import path from 'node:path';
import { assertSupported, loadAdapter, resolveModel } from '../agents.mjs';
import { RunnerError } from '../errors.mjs';
import { prepareWorktree, repoLock, repoRoot, resolveBase, rollbackPrepare } from '../git.mjs';
import { journal, taskDir } from '../journal.mjs';
import { normalizeText } from '../prompt.mjs';
import { spawnWorker } from '../worker.mjs';
import { waitedResult } from './result.mjs';

const TITLE_CHARS = 80;

export function assertReadableFile(file, key) {
  let stat;
  try { stat = fs.statSync(file); } catch { throw new RunnerError('bad_args', `--${key} file not found: ${file}`); }
  if (!stat.isFile()) throw new RunnerError('bad_args', `--${key} is not a file: ${file}`);
  try { fs.accessSync(file, fs.constants.R_OK); } catch { throw new RunnerError('bad_args', `--${key} file is not readable: ${file}`); }
}

/**
 * Checks everything submit can check without side effects. Returns what the rest of submit needs.
 * @returns {Promise<{adapter: object, model: string, effort: string|null}>}
 */
export async function validate(opts, ctx) {
  const adapter = await loadAdapter(opts.agent, ctx.env);
  assertSupported(opts.agent, adapter, opts);
  const { model, effort } = resolveModel(ctx.models(), opts.agent, opts);
  assertReadableFile(opts.statement, 'statement');
  return { adapter, model, effort };
}

/**
 * Answer of submit and revise (section 4.2). With --wait: the result of the round once it ended (exit 5
 * unless completed). A task that failed in preparation has no round to wait for: the answer as it is.
 */
export async function answer(ctx, task, round, extra, opts) {
  if (opts.wait && round) return waitedResult(ctx, task.task_id, round.round);
  return { ...extra, task_id: task.task_id, agent: task.agent, round: round?.round ?? null, status: round?.status ?? task.state,
    repo: task.repo, worktree: task.worktree, branch: task.branch, base_ref: task.base_ref, base_sha: task.base_sha,
    model: task.model, effort: task.effort, session_id: round?.session_id ?? null };
}

// Section 4.2: the first non-empty line of the statement, up to 80 characters (whole code points).
function titleOf(statement) {
  const line = normalizeText(statement.toString('utf8')).split('\n').map(l => l.trim()).find(Boolean);
  return line ? [...line].slice(0, TITLE_CHARS).join('') : null;
}

// Options of the task. requested keeps the names the caller gave: reconcile must tell the runner's own
// branch and worktree from the caller's if submit dies before it records them (section 12).
function taskOptions(opts) {
  const options = opts.disallow === undefined ? {} : { disallow: opts.disallow };
  if (opts.branch || opts.worktree) options.requested = { branch: opts.branch ?? null, worktree: opts.worktree ?? null };
  return options;
}

function newTask(opts, ctx, { repo, model, effort, statement }) {
  const cfg = ctx.config();
  return ctx.store().createTask({ task_id: opts.task_id, request_id: opts.request_id, agent: opts.agent, repo, base_ref: opts.base,
    model, effort, title: opts.title ?? titleOf(statement), timeout_sec: opts.timeout ?? cfg.timeout_sec,
    max_rounds: opts.max_rounds ?? cfg.max_rounds, setup: opts.setup ?? null, verify: opts.verify ?? [],
    options: taskOptions(opts) });
}

// Undoes what prepare created and leaves the task failed/prepare. Never throws: the error that caused the
// rollback is what the caller must see; problems of the rollback itself go to the journal and stderr.
function rollback(ctx, task, prep, lock, log) {
  const store = ctx.store();
  const steps = [
    ['worktree', () => {
      if (!prep) return;
      const { errors } = rollbackPrepare({ repo: task.repo, branch: prep.branch, worktree: prep.worktree, created: prep.created, lock, log });
      if (errors.length) throw new Error(errors.join('; '));
    }],
    ['round', () => { if (store.getRound(task.task_id, 1)) store.finishRound(task.task_id, 1, { status: 'failed', reason: 'prepare' }); }],
    ['task', () => store.failTask(task.task_id, 'prepare')],
  ];
  for (const [what, step] of steps) {
    try { step(); } catch (e) {
      log({ level: 'error', event: 'submit.rollback_failed', what, message: e.message });
      ctx.stderr?.(`agent-task: submit rollback (${what}) of ${task.task_id}: ${e.message}\n`);
    }
  }
}

/** The synchronous part of section 4.2 after the task record exists; returns the task as it now is. */
function prepare(ctx, task, opts, statement) {
  const store = ctx.store();
  const dir = taskDir(ctx.stateRoot(), task.task_id);
  const log = journal(path.join(dir, 'runner.log'), { task_id: task.task_id, round: 1, command: 'submit' });
  const lock = repoLock(store, task.repo);
  const t0 = Date.now();
  let prep = null;
  try {
    fs.writeFileSync(path.join(dir, 'statement.md'), statement);
    const base_sha = resolveBase(task.repo, opts.base, { log });
    prep = prepareWorktree({ repo: task.repo, task_id: task.task_id, agent: task.agent, base_sha, branch: opts.branch,
      worktree: opts.worktree, worktrees_root: ctx.config().worktrees_root, lock, log });
    // Tests kill submit here to leave an interrupted one: worktree made, nothing recorded (section 13).
    if (ctx.env.AGENT_TASK_TEST_KILL_AT === 'prepare.worktree') process.kill(process.pid, 'SIGKILL');
    store.updateTask(task.task_id, { base_sha, branch: prep.branch, worktree: prep.worktree,
      options: { ...task.options, worktree_owner: prep.worktree_owner } });
    store.openRound(task.task_id, { request_id: opts.request_id, kind: 'first', after_round: 0 });
    const worker_pid = spawnWorker(ctx, task.task_id, 1);
    log({ event: 'submitted', worker_pid, branch: prep.branch, worktree: prep.worktree, worktree_owner: prep.worktree_owner, duration_ms: Date.now() - t0 });
    return store.getTask(task.task_id);
  } catch (e) {
    log({ level: 'error', event: 'submit.failed', code: e.code ?? null, message: e.message, duration_ms: Date.now() - t0 });
    rollback(ctx, task, prep, lock, log);
    throw e;
  }
}

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  const { model, effort } = await validate(opts, ctx);
  const statement = fs.readFileSync(opts.statement);
  const store = ctx.store();
  const reply = (task, extra) => answer(ctx, task, store.getRound(task.task_id, 1), extra, opts);
  // A repeated request answers before anything else is looked at: the repository or the base may have moved since.
  const known = store.findTaskByRequest(opts.request_id);
  if (known) return reply(known, { duplicate: true, replaced_failed: false });
  const repo = repoRoot(opts.repo ?? ctx.cwd);
  const created = newTask(opts, ctx, { repo, model, effort, statement });
  if (created.duplicate) return reply(created.task, { duplicate: true, replaced_failed: false });
  return reply(prepare(ctx, created.task, opts, statement), { duplicate: false, replaced_failed: created.replaced_failed });
}
