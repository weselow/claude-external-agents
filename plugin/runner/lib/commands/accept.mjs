// agent-task accept — move the task branch to the round snapshot, push it and open a PR on request, remove the
// worktree (section 4.6, decision 18). Order matters: every check (state, round, snapshot ref, processes in the
// worktree, remote, gh, a push that would not fast-forward) runs before the branch moves, so a refused accept
// changes nothing; the push comes before the move, so a refused push leaves the branch where it was; the PR
// comes before the worktree goes, so a failed gh leaves the task open for a repeated accept; the task becomes
// accepted last. The runner never merges.
import fs from 'node:fs';
import path from 'node:path';
import { RunnerError } from '../errors.mjs';
import { assertRemote, assertWorktreeFree, baseBranch, fastForwards, messageCommit, moveBranch, priorSquash, pushBranch, refSha,
  removeWorktree, repoLock, restoreBusyCheck, sameMessage, sameTree, setUpstream, snapshotRef } from '../git.mjs';
import { assertGh, openPr } from '../github.mjs';
import { journal, roundDir, taskDir } from '../journal.mjs';
import { TERMINAL_STATUSES } from '../store.mjs';
import { assertOpen, openTask } from './status.mjs';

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

// A round that changed nothing has the base as its snapshot: --message would make an empty commit, --pr a PR
// with no commits (gh refuses it after the push), --push a branch on origin equal to the base. Refused before
// anything moves.
function assertChanges(task, round, sha, opts, log) {
  if (opts.message === undefined && !opts.pr && !opts.push) return;
  if (!sameTree(task.repo, sha, task.base_sha, { log })) return;
  throw new RunnerError('bad_args', `round ${round.round} of ${task.task_id} has no changes against the base: nothing to commit, push or open a PR for; accept without --message, --push and --pr, revise or abort; nothing was changed`);
}

const REMOTE = 'origin';

// --pr includes --push: a PR needs the branch on the remote. Both are checked before anything moves.
function checkPublish(ctx, task, opts, log) {
  const push = Boolean(opts.push || opts.pr);
  if (push) assertRemote({ repo: task.repo, remote: REMOTE, log });
  if (opts.pr) assertGh({ command: ctx.config().gh_command, cwd: task.repo, log });
  return push;
}

// PR body: the summary of the accepted round's report, then where it came from.
function prBody(ctx, task, round) {
  let summary = '';
  try { summary = JSON.parse(fs.readFileSync(path.join(roundDir(ctx.stateRoot(), task.task_id, round.round), 'report.json'), 'utf8')).summary ?? ''; }
  catch { /* no report.json (a failed round): the trailer alone */ }
  const trailer = `agent-task ${task.task_id}, раунд ${round.round}, исполнитель ${task.agent}/${task.model}. Слияние — за человеком.`;
  return summary ? `${summary}\n\n---\n${trailer}\n` : `${trailer}\n`;
}

// The commit for the branch. An earlier accept of this round that stopped on push or gh left its squash commit
// on origin or on the branch: a repeat without --message or with the same one takes it, so the push goes
// through; another --message for a pushed squash commit is refused (the runner does not rewrite what it pushed).
function pickCommit(ctx, { task, round, snap, opts, log }) {
  const prior = priorSquash(task.repo, { snapshot_sha: snap.sha, parent: task.base_sha, branch: task.branch, remote: REMOTE, log });
  if (prior && (opts.message === undefined || sameMessage(prior, opts.message))) return prior.sha;
  if (opts.message === undefined) return snap.sha;
  if (prior?.pushed) {
    throw new RunnerError('bad_args', `round ${round.round} of ${task.task_id} is already pushed to ${REMOTE}/${task.branch} as ${prior.sha} with another message ("${prior.text.split('\n')[0]}"): repeat accept with the same --message or without it; nothing was changed`);
  }
  return messageCommit({ cwd: task.repo, snapshot_sha: snap.sha, parent: task.base_sha, message: opts.message, identity: ctx.config().git_identity, log });
}

// A push without force goes through only if the commit continues what origin has of the branch: checked before
// anything moves (an accept with --message after the round commit itself was pushed, say).
function assertFastForward(task, commit, log) {
  const ff = fastForwards({ repo: task.repo, remote: REMOTE, branch: task.branch, commit, log });
  if (ff.ok) return;
  throw new RunnerError('bad_args', `${REMOTE}/${task.branch} is at ${ff.pushed}, which ${commit} does not continue: a push without force would be refused; accept as it was pushed before (the same --message, or no --message if the round commit itself was pushed); nothing was changed`);
}

function openTaskPr(ctx, { task, round, opts, log }) {
  if (!opts.pr) return { pushed: true, pr_url: null };
  const title = (opts.message ?? task.title ?? `agent-task ${task.task_id}`).split('\n')[0];
  const pr = openPr({ command: ctx.config().gh_command, cwd: task.repo, branch: task.branch,
    base: baseBranch({ repo: task.repo, remote: REMOTE, ref: task.base_ref, log }), title, body: prBody(ctx, task, round), log });
  log({ event: 'pr', url: pr.url, created: pr.created });
  return { pushed: true, pr_url: pr.url };
}

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  const { store, task } = openTask(ctx, opts.task_id); // no database yet: not_found, nothing created
  assertOpen(task);
  const round = pickRound(store, task.task_id, opts.round);
  const log = journal(path.join(taskDir(ctx.stateRoot(), task.task_id), 'runner.log'), { task_id: task.task_id, round: round.round, command: 'accept' });
  const warnings = [restoreBusyCheck(task.worktree, log)].filter(Boolean);
  const snap = checkedSnapshot(task, round, log);
  assertChanges(task, round, snap.sha, opts, log);
  const exists = fs.existsSync(task.worktree);
  if (!exists) warnings.push({ code: 'worktree_missing', message: `${task.worktree} is gone: the branch moved by update-ref, nothing removed` });
  const remove = exists && task.options.worktree_owner !== 'caller' && !opts.keep_worktree;
  if (remove) assertWorktreeFree(task.worktree);
  const push = checkPublish(ctx, task, opts, log);
  const commit = pickCommit(ctx, { task, round, snap, opts, log });
  if (push) assertFastForward(task, commit, log);
  if (push) pushBranch({ repo: task.repo, remote: REMOTE, branch: task.branch, commit, log }); // before the move: a refused push moves nothing
  const lock = repoLock(store, task.repo);
  const moved = moveBranch({ repo: task.repo, worktree: task.worktree, branch: task.branch, commit, lock, log });
  if (push) setUpstream({ repo: task.repo, remote: REMOTE, branch: task.branch, log });
  const published = push ? openTaskPr(ctx, { task, round, opts, log }) : { pushed: false, pr_url: null };
  if (remove) removeWorktree({ repo: task.repo, worktree: task.worktree, ref: snap.ref, snapshot_sha: snap.sha, lock, log });
  store.closeTask(task.task_id, 'accepted');
  log({ event: 'accepted', commit, method: moved.method, worktree_removed: remove, ...published });
  if (exists && moved.method === 'update-ref') {
    warnings.push({ code: 'head_moved', message: `${task.worktree} is not on ${task.branch}: the branch moved by update-ref, the worktree index did not` });
  }
  return { task_id: task.task_id, state: 'accepted', round: round.round, branch: task.branch, commit,
    snapshot_sha: snap.sha, worktree: task.worktree, worktree_removed: remove, ...published, warnings };
}
