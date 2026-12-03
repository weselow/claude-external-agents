// git for the runner (docs/spec.md, sections 4.2, 4.6, 4.7, 7). Layout stub from CEA-8; CEA-9 fills it
// (names below are a proposal, CEA-9 may change them). Main-repository actions (worktree add/remove,
// update-ref, branch -D) go under store.tryAcquireRepoLock / releaseRepoLock (section 11).
const TASK = 'CEA-9';
import { notImplemented } from './errors.mjs';

/** Base ref -> SHA. */
export function resolveBase(repo, ref) { throw notImplemented('git.resolveBase', TASK); }

/** Own or caller branch and worktree, ready worktree of the caller (section 4.2); returns what was created for rollback. */
export function prepareWorktree(opts) { throw notImplemented('git.prepareWorktree', TASK); }

/** Undo what prepareWorktree created (never the caller's branch or worktree). */
export function rollbackPrepare(created) { throw notImplemented('git.rollbackPrepare', TASK); }

/** Snapshot through GIT_INDEX_FILE into refs/agent-task/<task_id>/r<N>; worktree index and files untouched (section 7). */
export function snapshot(opts) { throw notImplemented('git.snapshot', TASK); }

/** diff.full.patch, diff.round.patch, diff.stat.txt, diff.check.txt, changed-files.json (section 7). */
export function writeDiffs(opts) { throw notImplemented('git.writeDiffs', TASK); }

/** git worktree remove --force after the snapshot ref is checked; worktree_busy if held. */
export function removeWorktree(opts) { throw notImplemented('git.removeWorktree', TASK); }
