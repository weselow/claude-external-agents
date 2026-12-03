// Worker: one round (docs/spec.md, sections 5, 12). Layout stub from CEA-8; CEA-10 fills it
// (names below are a proposal). reconcile() runs before each command that reads round states (section 12).
const TASK = 'CEA-10';
import { notImplemented } from './errors.mjs';

/** Detached worker process; returns its pid for rounds.worker_pid. */
export function spawnWorker(ctx, task_id, round) { throw notImplemented('worker.spawnWorker', TASK); }

/** Body of `agent-task worker`: setup, prompt, CLI, snapshot, verify, result.json, finishRound. */
export function runRound(ctx, task_id, round) { throw notImplemented('worker.runRound', TASK); }

/** Finishes rounds whose worker is gone (lost_process) or whose result.json exists (section 12). */
export function reconcile(ctx) { throw notImplemented('worker.reconcile', TASK); }
