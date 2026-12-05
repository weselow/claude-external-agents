// agent-task submit (docs/spec.md, section 4.2).
// Validation of inputs — agent module, unsupported options, model and effort, statement file — runs before
// anything is created, so a bad request exits with code 2 and leaves no traces (check 20). Then the task
// record, the synchronous part (base SHA, branch and worktree, statement.md, round 1, the worker) and the answer;
// a failure in the synchronous part rolls back what submit itself created and leaves the task failed/prepare.
import fs from 'node:fs';
import path from 'node:path';
import { assertSupported, loadAdapter, resolveModel } from '../agents.mjs';
import { RunnerError } from '../errors.mjs';
import { prepareWorktree, repoLock, repoRoot, resolveBase, rollbackPrepare, samePath } from '../git.mjs';
import { journal, taskDir } from '../journal.mjs';
import { checkLogin } from '../login-check.mjs';
import { normalizeText } from '../prompt.mjs';
import { spawnWorker, testHold } from '../worker.mjs';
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

// A slow submit may find its task failed by reconciliation and the task_id taken by a new submit (section 12):
// the rollback then must not touch the new record nor what it made. Warns about what it leaves.
function skipped(ctx, task, log, what, detail) {
  log({ level: 'warn', event: 'submit.rollback_skipped', what, ...detail });
  ctx.stderr?.(`agent-task: submit rollback (${what}) of ${task.task_id}: the task now belongs to another submit, left as it is\n`);
}

// Runs under the repository lock, so no new submit makes its worktree meanwhile. While the record is this
// submit's, all it made goes. Once it is another submit's, a name that record has not recorded yet or shares
// with this submit may be its own: left, with a warning; only names the new record does not use go.
function rollbackWorktree(ctx, task, prep, log) {
  const now = ctx.store().getTask(task.task_id);
  const theirs = Boolean(now) && now.request_id !== task.request_id;
  const keepBranch = theirs && (!now.branch || now.branch === prep.branch);
  const keepWorktree = theirs && (!now.worktree || samePath(now.worktree, prep.worktree));
  const created = { branch: prep.created.branch && !keepBranch, worktree: prep.created.worktree && !keepWorktree };
  if (keepBranch || keepWorktree) skipped(ctx, task, log, 'worktree', { owner: now.request_id, branch: keepBranch ? prep.branch : null, worktree: keepWorktree ? prep.worktree : null });
  const { errors } = rollbackPrepare({ repo: task.repo, branch: prep.branch, worktree: prep.worktree, created, log });
  if (errors.length) throw new Error(errors.join('; '));
}

// Undoes what prepare created and leaves the task and its round 1 failed/prepare — only on the record this
// submit created (request_id). Never throws: the error that caused the rollback is what the caller must see;
// problems of the rollback itself go to the journal and stderr.
function rollback(ctx, task, prep, lock, log) {
  const store = ctx.store();
  const steps = [
    ['worktree', () => { if (prep) lock(() => rollbackWorktree(ctx, task, prep, log)); }],
    ['task', () => { if (!store.failOwnPrepare(task.task_id, task.request_id)) skipped(ctx, task, log, 'task', {}); }],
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
  const log = journal(path.join(dir, 'runner.log'), { task_id: task.task_id, round: 1, command: 'submit', request_id: task.request_id });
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
    // Tests stop a slow submit here, lock released, to fail or replace its task meanwhile (section 13).
    testHold(ctx.env, 'submit.prepared');
    // Only on this submit's own record (owner): a reconciliation may have failed it and a new submit replaced it.
    const owner = task.request_id;
    store.updateTask(task.task_id, { base_sha, branch: prep.branch, worktree: prep.worktree,
      options: { ...task.options, worktree_owner: prep.worktree_owner } }, { owner });
    store.openRound(task.task_id, { request_id: opts.request_id, kind: 'first', after_round: 0, owner });
    const worker_pid = spawnWorker(ctx, task.task_id, 1, log);
    log({ event: 'submitted', worker_pid, branch: prep.branch, worktree: prep.worktree, worktree_owner: prep.worktree_owner, duration_ms: Date.now() - t0 });
    return store.getTask(task.task_id);
  } catch (e) {
    log({ level: 'error', event: 'submit.failed', code: e.code ?? null, message: e.message, duration_ms: Date.now() - t0 });
    rollback(ctx, task, prep, lock, log);
    throw e;
  }
}

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
// A dead login fails every round; told before anything is made, the round is not spent. So does another model of the
// same provider (CEA-24 R16): the round would stop at once with model_mismatch. Other failures of the check are left
// to the round itself: it reports them with its log.
async function assertLogin(opts, ctx, { adapter, model, effort }) {
  const login = await checkLogin({ agent: opts.agent, adapter, ctx, model, effort, remember: true });
  if (login?.reason === 'login_required') throw new RunnerError('login_required', login.detail);
  if (login?.reason === 'model_mismatch') {
    throw new RunnerError('model_mismatch', `the CLI runs another model than the task asks (${login.detail}): `
      + 'a round would stop at once with model_mismatch, the task is not made; pick a model the CLI runs (--model) or fix its provider config');
  }
}

export async function run(opts, ctx) {
  const valid = await validate(opts, ctx);
  const { model, effort } = valid;
  const statement = fs.readFileSync(opts.statement);
  const store = ctx.store();
  const reply = (task, extra) => answer(ctx, task, store.getRound(task.task_id, 1), extra, opts);
  // A repeated request answers before anything else is looked at: the repository or the base may have moved since.
  const known = store.findTaskByRequest(opts.request_id);
  if (known) return reply(known, { duplicate: true, replaced_failed: false });
  const repo = repoRoot(opts.repo ?? ctx.cwd);
  await assertLogin(opts, ctx, valid);
  const created = newTask(opts, ctx, { repo, model, effort, statement });
  if (created.duplicate) return reply(created.task, { duplicate: true, replaced_failed: false });
  return reply(prepare(ctx, created.task, opts, statement), { duplicate: false, replaced_failed: created.replaced_failed });
}
