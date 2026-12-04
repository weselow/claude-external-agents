// agent-task revise — round N+1 in the same worktree and session (section 4.5).
// The store opens the round with every precondition in one transaction (stale_round, busy, max_rounds,
// task_closed, a session to continue); then the remarks go to r<N>/remarks.md, --reset brings the worktree
// back to the base, and a detached worker runs the round. A failure before the worker starts leaves the
// round failed/prepare, so the task stays open for another revise.
import fs from 'node:fs';
import path from 'node:path';
import { resetWorktree } from '../git.mjs';
import { journal, roundDir } from '../journal.mjs';
import { spawnWorker } from '../worker.mjs';
import { answer, assertReadableFile } from './submit.mjs';
import { openTask } from './status.mjs';

function startRound(ctx, task, round, opts) {
  const store = ctx.store();
  const dir = roundDir(ctx.stateRoot(), task.task_id, round.round);
  const log = journal(path.join(dir, 'runner.log'), { task_id: task.task_id, round: round.round, command: 'revise' });
  const t0 = Date.now();
  try {
    fs.copyFileSync(opts.remarks, path.join(dir, 'remarks.md'));
    if (opts.reset) resetWorktree({ worktree: task.worktree, base_sha: task.base_sha, log });
    if (opts.timeout !== undefined) store.updateTask(task.task_id, { timeout_sec: opts.timeout });
    const worker_pid = spawnWorker(ctx, task.task_id, round.round, log);
    log({ event: 'revised', kind: round.kind, reset: Boolean(opts.reset), worker_pid, duration_ms: Date.now() - t0 });
  } catch (e) {
    log({ level: 'error', event: 'revise.failed', code: e.code ?? null, message: e.message, duration_ms: Date.now() - t0 });
    store.finishRound(task.task_id, round.round, { status: 'failed', reason: 'prepare' });
    throw e;
  }
}

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  assertReadableFile(opts.remarks, 'remarks');
  const { store, task } = openTask(ctx, opts.task_id);
  const kind = opts.new_session || opts.reset ? 'new_session' : 'revise';
  const { round, duplicate } = store.openRound(task.task_id, { request_id: opts.request_id, kind, after_round: opts.round });
  if (!duplicate) startRound(ctx, task, round, opts);
  return answer(ctx, store.getTask(task.task_id), store.getRound(task.task_id, round.round), { duplicate }, opts);
}
