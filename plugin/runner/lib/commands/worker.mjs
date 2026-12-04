// agent-task worker — internal: runs one round (section 5). Started detached by submit and revise
// (worker.spawnWorker); the orchestrator never calls it.
import { runRound } from '../worker.mjs';

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  return runRound(ctx, opts.task, opts.round);
}
