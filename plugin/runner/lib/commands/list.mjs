// agent-task list — the tasks of one repository and their states (docs/spec.md, section 4.8).
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot, samePath } from '../git.mjs';
import { nextAction, roundWarnings } from './status.mjs';

function summary(store, task, ctx) {
  const rounds = store.listRounds(task.task_id);
  const last = rounds.at(-1) ?? null;
  const { task_id, agent, state, reason, title, branch, worktree, model, effort, max_rounds, created_at, closed_at } = task;
  return { task_id, agent, state, reason: reason ?? null, title, branch, worktree, model, effort, rounds: rounds.length, max_rounds,
    last_round: last && { round: last.round, status: last.status, reason: last.reason ?? null, finished_at: last.finished_at ?? null },
    next_action: nextAction(task, last, ctx.env, roundWarnings(ctx, task.task_id, last)), created_at, closed_at: closed_at ?? null };
}

/**
 * Open tasks (--active, the default) or all of them (--all) of the repository --repo names, or the one the current
 * folder belongs to. No state yet means no tasks: nothing is created.
 * @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext()
 */
export async function run(opts, ctx) {
  const repo = repoRoot(opts.repo ?? ctx.cwd);
  const filter = opts.all ? 'all' : 'active';
  if (!fs.existsSync(path.join(ctx.stateRoot(), 'agent-task.db'))) return { repo, filter, tasks: [] };
  const store = ctx.store();
  const tasks = store.listTasks()
    .filter(task => task.repo && samePath(task.repo, repo) && (filter === 'all' || task.state === 'open'))
    .map(task => summary(store, task, ctx));
  return { repo, filter, tasks };
}
