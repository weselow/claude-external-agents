// agent-task accept — move the task branch to the round snapshot, remove the worktree (section 4.6).
// Order matters: every check (state, round, snapshot ref, processes in the worktree) runs before the branch
// moves, so a refused accept changes nothing; the task becomes accepted last.
import fs from 'node:fs';
import path from 'node:path';
import { RunnerError } from '../errors.mjs';
import { assertWorktreeFree, messageCommit, moveBranch, refSha, removeWorktree, repoLock, restoreBusyCheck, snapshotRef } from '../git.mjs';
import { journal, taskDir } from '../journal.mjs';
import { TERMINAL_STATUSES } from '../store.mjs';

function openTask(store, task_id) {
  const task = store.getTask(task_id);
  if (!task) throw new RunnerError('not_found', `task ${task_id} not found`);
  if (task.state !== 'open') throw new RunnerError('task_closed', `task ${task_id} is ${task.state}`);
  return task;
}

// abort cancelled the last round, then stopped on worktree_busy: the task is still open, and the round ref holds
// the abort snapshot ("agent-task <id> aborted"). Nothing to accept: the abort has to be finished.
function assertNotAborting(task_id, last) {
  if (last.status !== 'cancelled' || last.reason !== 'abort') return;
  throw new RunnerError('task_closed', `task ${task_id} is being aborted: abort cancelled round ${last.round} and stopped before the end (worktree_busy?); nothing to accept, repeat abort`);
}

// The round to accept: --round or the last one. While a round is in progress accept is busy;
// --round naming that very round is not_finished.
function pickRound(store, task_id, wanted) {
  const last = store.lastRound(task_id);
  if (!last) throw new RunnerError('not_found', `task ${task_id} has no rounds`);
  assertNotAborting(task_id, last);
  const round = wanted === undefined ? last : store.getRound(task_id, wanted);
  if (!round) throw new RunnerError('not_found', `round ${wanted} of task ${task_id} not found`);
  if (TERMINAL_STATUSES.has(last.status)) return round;
  if (wanted === last.round) throw new RunnerError('not_finished', `round ${wanted} of ${task_id} is ${last.status}`);
  throw new RunnerError('busy', `round ${last.round} of ${task_id} is ${last.status}`);
}

function checkedSnapshot(task, round, log) {
  const ref = snapshotRef(task.task_id, `r${round.round}`);
  const at = refSha(task.repo, ref, { log });
  if (!round.snapshot_sha || at !== round.snapshot_sha) {
    throw new RunnerError('not_found', `round ${round.round} of ${task.task_id} has no snapshot in ${ref} (ref: ${at ?? 'missing'}, round: ${round.snapshot_sha ?? 'none'})`);
  }
  return { ref, sha: at };
}

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  const store = ctx.store();
  const task = openTask(store, opts.task_id);
  const round = pickRound(store, task.task_id, opts.round);
  const log = journal(path.join(taskDir(ctx.stateRoot(), task.task_id), 'runner.log'), { task_id: task.task_id, round: round.round, command: 'accept' });
  const warnings = [restoreBusyCheck(task.worktree, log)].filter(Boolean);
  const snap = checkedSnapshot(task, round, log);
  const exists = fs.existsSync(task.worktree);
  if (!exists) warnings.push({ code: 'worktree_missing', message: `${task.worktree} is gone: the branch moved by update-ref, nothing removed` });
  const remove = exists && task.options.worktree_owner !== 'caller' && !opts.keep_worktree;
  if (remove) assertWorktreeFree(task.worktree);
  const commit = opts.message === undefined ? snap.sha
    : messageCommit({ cwd: task.repo, snapshot_sha: snap.sha, message: opts.message, identity: ctx.config().git_identity, log });
  const lock = repoLock(store, task.repo);
  const moved = moveBranch({ repo: task.repo, worktree: task.worktree, branch: task.branch, commit, lock, log });
  if (remove) removeWorktree({ repo: task.repo, worktree: task.worktree, ref: snap.ref, snapshot_sha: snap.sha, lock, log });
  store.closeTask(task.task_id, 'accepted');
  log({ event: 'accepted', commit, method: moved.method, worktree_removed: remove });
  if (exists && moved.method === 'update-ref') {
    warnings.push({ code: 'head_moved', message: `${task.worktree} is not on ${task.branch}: the branch moved by update-ref, the worktree index did not` });
  }
  return { task_id: task.task_id, state: 'accepted', round: round.round, branch: task.branch, commit,
    snapshot_sha: snap.sha, worktree: task.worktree, worktree_removed: remove, warnings };
}
