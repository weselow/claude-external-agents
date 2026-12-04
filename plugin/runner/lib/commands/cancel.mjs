// agent-task cancel — stop the active round (section 4.8).
// Layout stub from CEA-8; a later task: optional in version 1 fills it.
import { notImplemented } from '../errors.mjs';

/** @param {Record<string, any>} opts  parsed keys (runner/lib/cli.mjs) @param {object} ctx  createContext() */
export async function run(opts, ctx) {
  throw notImplemented('cancel', 'a later task: optional in version 1');
}
