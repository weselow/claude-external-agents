// agent-task abort — stop the task, keep a snapshot (section 4.7).
// Layout stub from CEA-8; CEA-9 fills it.
import { notImplemented } from '../errors.mjs';

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  throw notImplemented('abort', 'CEA-9');
}
