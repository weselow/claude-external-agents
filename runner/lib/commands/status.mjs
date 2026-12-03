// agent-task status — task and rounds state, next_action (section 4.3). Also the task lookups and the
// task fields that result, submit and revise share.
import fs from 'node:fs';
import path from 'node:path';
import { RunnerError } from '../errors.mjs';
import { roundDir } from '../journal.mjs';
import { TERMINAL_STATUSES } from '../store.mjs';
import { prepareLost } from '../worker.mjs';

const notFound = task_id => new RunnerError('not_found', `task ${task_id} not found`);

export function requireTask(store, task_id) {
  const task = store.getTask(task_id);
  if (!task) throw notFound(task_id);
  return task;
}

/** Store and task for a command on an existing task. No database yet means no tasks: not_found, nothing created. */
export function openTask(ctx, task_id) {
  if (!fs.existsSync(path.join(ctx.stateRoot(), 'agent-task.db'))) throw notFound(task_id);
  const store = ctx.store();
  return { store, task: requireTask(store, task_id) };
}

/** The round --round names, or the last one; not_found when there is none. */
export function pickRound(store, task_id, n) {
  const row = n === undefined ? store.lastRound(task_id) : store.getRound(task_id, n);
  if (!row) throw new RunnerError('not_found', n === undefined ? `task ${task_id} has no rounds` : `round ${n} of task ${task_id} not found`);
  return row;
}

/** Commands that change a task need it open; anything else is task_closed. */
export function assertOpen(task) {
  if (task.state !== 'open') throw new RunnerError('task_closed', `task ${task.task_id} is ${task.state}`);
}

/** Section 4.3: what the orchestrator does next, by the task state and its last round. */
export function nextAction(task, last, env = {}) {
  if (task.state !== 'open') return 'none';
  if (prepareLost(task, last, env)) return 'abort'; // submit died before round 1: nothing will ever run
  if (!last || !TERMINAL_STATUSES.has(last.status)) return 'wait'; // no round yet: submit is still preparing it
  return last.status === 'completed' ? 'review' : 'revise_or_abort';
}

/** Warnings of status: prepare_lost for a submit that died before round 1. */
export function prepareLostWarnings(task, last, env = {}) {
  return prepareLost(task, last, env)
    ? [{ code: 'prepare_lost', message: `submit of ${task.task_id} died before round 1: abort the task, or submit again with the same task_id` }] : [];
}

/** Task fields of status and result (section 4.4); rounds is the number of rounds. */
export function taskInfo(task, rounds) {
  const { task_id, agent, state, repo, branch, worktree, base_ref, base_sha, model, effort, title, max_rounds } = task;
  return { task_id, agent, state, repo, branch, worktree, base_ref, base_sha, model, effort, title, rounds, max_rounds };
}

// Artifacts of a round directory (section 11); a file the round has not written (yet) is null.
const ROUND_FILES = Object.freeze({ prompt: 'prompt.md', events: 'events.jsonl', stderr: 'stderr.log', runner_log: 'runner.log',
  result: 'result.json', report_md: 'report.md', report_json: 'report.json', diff_full: 'diff.full.patch', diff_round: 'diff.round.patch' });

function roundPaths(dir) {
  const paths = { round_dir: fs.existsSync(dir) ? dir : null };
  for (const [key, name] of Object.entries(ROUND_FILES)) paths[key] = fs.existsSync(path.join(dir, name)) ? path.join(dir, name) : null;
  return paths;
}

function roundState(row, event, dir) {
  const { task_id, ...fields } = row;
  const delivery = event ? { event_id: event.event_id, delivery: event.delivery, attempts: event.attempts,
    next_attempt_at: event.next_attempt_at, last_error: event.last_error } : null;
  return { ...fields, event: delivery, paths: roundPaths(dir) };
}

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  const { store, task } = openTask(ctx, opts.task_id);
  const all = store.listRounds(task.task_id);
  const rows = opts.round === undefined ? all : [pickRound(store, task.task_id, opts.round)];
  const events = store.listEvents(task.task_id);
  const rounds = rows.map(row => roundState(row, events.find(e => e.round === row.round), roundDir(ctx.stateRoot(), task.task_id, row.round)));
  return { task: taskInfo(task, all.length), rounds, warnings: prepareLostWarnings(task, all.at(-1), ctx.env),
    next_action: nextAction(task, all.at(-1), ctx.env) };
}
