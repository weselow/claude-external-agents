// agent-task result — everything to decide on a round, --wait (section 4.4). The waiting lives here too:
// submit --wait and revise --wait print what result --wait prints.
import fs from 'node:fs';
import path from 'node:path';
import { EXIT_WAIT_NOT_COMPLETED, exitWith, RunnerError } from '../errors.mjs';
import { roundDir } from '../journal.mjs';
import { TERMINAL_STATUSES } from '../store.mjs';
import { reconcile } from '../worker.mjs';
import { nextAction, openTask, pickRound, roundWarnings, taskInfo } from './status.mjs';

const POLL_MS = 2_000;
// Tests shorten the poll with AGENT_TASK_TEST_POLL_MS (section 13); without it, 2 s (section 4.2).
const pollMs = env => (Number(env.AGENT_TASK_TEST_POLL_MS) > 0 ? Number(env.AGENT_TASK_TEST_POLL_MS) : POLL_MS);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Waits for round n to end by polling the store (section 4.2: code polls, not the model). Each poll
 * reconciles first, so a worker that dies meanwhile ends the wait with lost_process instead of hanging it.
 */
export async function waitRound(ctx, task_id, n) {
  const store = ctx.store();
  for (;;) {
    await reconcile(ctx, store);
    const row = store.getRound(task_id, n);
    // A failed task replaced by a new submit loses its rows: nothing left to wait for.
    if (!row) throw new RunnerError('not_found', `round ${n} of task ${task_id} not found`);
    if (TERMINAL_STATUSES.has(row.status)) return row;
    await sleep(pollMs(ctx.env));
  }
}

/** --wait of submit, revise and result: the result of round n once it ended; exit 5 unless completed. */
export async function waitedResult(ctx, task_id, n, { includePatch = false } = {}) {
  const row = await waitRound(ctx, task_id, n);
  const body = resultBody(ctx, ctx.store().getTask(task_id), row, { includePatch });
  return row.status === 'completed' ? body : exitWith(EXIT_WAIT_NOT_COMPLETED, body);
}

function readResult(dir) {
  const file = path.join(dir, 'result.json');
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new RunnerError('internal', `${file}: ${e.message}`); }
}

// The store holds the round's status and fields (section 11: the single source of truth); result.json the rest.
function roundInfo(row, res) {
  const { round, request_id, kind, status, reason, session_id, exit_code, actual_model, started_at, finished_at, snapshot_sha } = row;
  const duration_sec = started_at && finished_at ? Math.round((Date.parse(finished_at) - Date.parse(started_at)) / 1000) : null;
  return { round, request_id, kind, status, reason, message: res?.message ?? null, session_id, exit_code, actual_model,
    started_at, finished_at, duration_sec, snapshot_sha };
}

// A round that abort or reconciliation closed without its worker has no result.json; abort still leaves the diff files.
function diffFromDir(dir) {
  const p = name => path.join(dir, name);
  if (!fs.existsSync(p('changed-files.json'))) return null;
  const read = name => (fs.existsSync(p(name)) ? fs.readFileSync(p(name), 'utf8') : '');
  return { stat: read('diff.stat.txt'), files: JSON.parse(read('changed-files.json')), full_patch_path: p('diff.full.patch'),
    round_patch_path: p('diff.round.patch'), check_ok: read('diff.check.txt') === '' };
}

// --include patch embeds the full patch (base -> snapshot): what accept would put on the branch.
function diffInfo(d, includePatch) {
  if (!d) return null;
  const patch = includePatch && fs.existsSync(d.full_patch_path) ? fs.readFileSync(d.full_patch_path, 'utf8') : null;
  return { stat: d.stat, files: d.files, full_patch_path: d.full_patch_path, round_patch_path: d.round_patch_path, check_ok: d.check_ok, patch };
}

function usageInfo(res) {
  const u = res?.usage ?? {};
  const c = res?.context ?? {};
  return { input_tokens: u.input_tokens ?? null, output_tokens: u.output_tokens ?? null, cached_input_tokens: u.cached_input_tokens ?? null,
    context_used: c.used ?? null, context_window: c.window ?? null };
}

function defaultPaths(dir) {
  const p = name => path.join(dir, name);
  return { round_dir: dir, prompt: p('prompt.md'), events: p('events.jsonl'), stderr: p('stderr.log'), runner_log: p('runner.log'), result: p('result.json') };
}

/** The answer of result (section 4.4) for a finished round. */
export function resultBody(ctx, task, row, { includePatch = false } = {}) {
  const dir = roundDir(ctx.stateRoot(), task.task_id, row.round);
  const res = readResult(dir);
  const rounds = ctx.store().listRounds(task.task_id);
  return {
    task: taskInfo(task, rounds.length),
    round: roundInfo(row, res),
    report: res?.report ?? { text: null, json: null, md_path: null, json_path: null },
    diff: diffInfo(res ? res.diff : diffFromDir(dir), includePatch),
    checks: res?.checks ?? { setup: null, verify: [] },
    usage: usageInfo(res),
    warnings: res?.warnings ?? [],
    paths: res?.paths ?? defaultPaths(dir),
    next_action: nextAction(task, rounds.at(-1), ctx.env, roundWarnings(ctx, task.task_id, rounds.at(-1))),
  };
}

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  const { store, task } = openTask(ctx, opts.task_id);
  const row = pickRound(store, task.task_id, opts.round);
  const includePatch = opts.include?.includes('patch') ?? false;
  if (opts.wait) return waitedResult(ctx, task.task_id, row.round, { includePatch });
  if (!TERMINAL_STATUSES.has(row.status)) {
    throw new RunnerError('not_finished', `round ${row.round} of ${task.task_id} is ${row.status}; wait for it with result --wait`);
  }
  return resultBody(ctx, task, row, { includePatch });
}
