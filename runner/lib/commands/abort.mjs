// agent-task abort — stop the task, keep a snapshot (section 4.7).
// Steps: stop the round in progress (process tree, round cancelled with its event), snapshot the worktree
// into refs/agent-task/<task_id>/aborted, remove the own worktree (held -> worktree_busy, the task stays
// open and a second abort finishes the job), --delete-branch, task aborted. Round snapshots stay.
import fs from 'node:fs';
import path from 'node:path';
import { RunnerError } from '../errors.mjs';
import { deleteBranch, pinSnapshot, removeWorktree, repoLock, restoreBusyCheck, snapshot, snapshotRef, writeDiffs } from '../git.mjs';
import { journal, roundDir, taskDir } from '../journal.mjs';
import { killTree } from '../proc.mjs';
import { TERMINAL_STATUSES } from '../store.mjs';

function openTask(store, task_id) {
  const task = store.getTask(task_id);
  if (!task) throw new RunnerError('not_found', `task ${task_id} not found`);
  if (task.state !== 'open') throw new RunnerError('task_closed', `task ${task_id} is ${task.state}`);
  return task;
}

// Worker first, so it cannot record an outcome after its CLI dies; then the CLI tree, which may have
// outlived a dead worker. proc.killTree checks the creation time before it kills a pid.
function stopProcesses(round, log) {
  if (round.worker_pid) killTree(round.worker_pid, round.started_at ?? round.created_at);
  if (round.cli_pid) killTree(round.cli_pid, round.cli_started_at);
  log({ event: 'round_stopped', worker_pid: round.worker_pid, cli_pid: round.cli_pid });
}

// The stopped round ends cancelled with the abort snapshot and its diffs, as the worker would leave it.
// The snapshot also goes to the round's own ref r<N>: a second abort (after worktree_busy) rewrites
// .../aborted, and the round snapshot must not be left without a ref for gc. A worker that finished
// the round first keeps its own outcome, ref and diff files.
function cancelRound(ctx, task, round, snap, log) {
  const fields = snap ? { snapshot_sha: snap.sha } : {};
  const { changed } = ctx.store().finishRound(task.task_id, round.round, { status: 'cancelled', reason: 'abort', ...fields });
  if (changed && snap) pinSnapshot({ cwd: task.repo, ref: snapshotRef(task.task_id, `r${round.round}`), sha: snap.sha, log });
  return changed;
}

function writeRoundDiffs(ctx, task, round, snap, log) {
  const prev = round.round > 1 ? ctx.store().getRound(task.task_id, round.round - 1)?.snapshot_sha : null;
  writeDiffs({ cwd: task.repo, base_sha: task.base_sha, from_sha: prev ?? task.base_sha, to_sha: snap.sha,
    dir: roundDir(ctx.stateRoot(), task.task_id, round.round), log });
}

function takeSnapshot(ctx, task, log, warnings) {
  if (!fs.existsSync(task.worktree)) {
    warnings.push({ code: 'worktree_missing', message: `${task.worktree} is gone: no aborted snapshot` });
    return null;
  }
  const snap = snapshot({ worktree: task.worktree, task_id: task.task_id, name: 'aborted', base_sha: task.base_sha,
    branch: task.branch, identity: ctx.config().git_identity, log });
  warnings.push(...snap.warnings);
  return snap;
}

function dropBranch(task, opts, lock, log, warnings) {
  if (!opts.delete_branch) return false;
  if (task.options.worktree_owner === 'caller') {
    warnings.push({ code: 'branch_kept', message: `${task.branch} belongs to the caller's worktree: not deleted` });
    return false;
  }
  return deleteBranch({ repo: task.repo, branch: task.branch, lock, log });
}

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  const store = ctx.store();
  const task = openTask(store, opts.task_id);
  const last = store.lastRound(task.task_id);
  const active = last && !TERMINAL_STATUSES.has(last.status) ? last : null;
  const log = journal(path.join(taskDir(ctx.stateRoot(), task.task_id), 'runner.log'), { task_id: task.task_id, round: last?.round ?? null, command: 'abort' });
  const warnings = [restoreBusyCheck(task.worktree, log)].filter(Boolean);
  if (active) stopProcesses(active, log);
  const snap = takeSnapshot(ctx, task, log, warnings);
  const round_cancelled = active ? cancelRound(ctx, task, active, snap, log) : false;
  if (round_cancelled && snap) writeRoundDiffs(ctx, task, active, snap, log);
  const lock = repoLock(store, task.repo);
  const remove = Boolean(snap) && task.options.worktree_owner !== 'caller';
  if (remove) removeWorktree({ repo: task.repo, worktree: task.worktree, ref: snap.ref, snapshot_sha: snap.sha, lock, log });
  const branch_deleted = dropBranch(task, opts, lock, log, warnings);
  store.closeTask(task.task_id, 'aborted');
  log({ event: 'aborted', round_cancelled, worktree_removed: remove, branch_deleted });
  return { task_id: task.task_id, state: 'aborted', round: last?.round ?? null, round_cancelled,
    snapshot_sha: snap?.sha ?? null, snapshot_ref: snap?.ref ?? null, branch: task.branch, branch_deleted,
    worktree: task.worktree, worktree_removed: remove, warnings };
}
