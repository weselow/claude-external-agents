// agent-task models list|probe|refresh (docs/spec.md, sections 4.8 and 8).
import { agentNames, assertAgent } from '../agents.mjs';
import { notImplemented } from '../errors.mjs';

/** Models of each agent from config/models.json, with the default; --agent narrows to one agent. */
export async function list(opts, ctx) {
  if (opts.agent !== undefined) assertAgent(opts.agent, ctx.env);
  const models = ctx.models();
  const names = opts.agent !== undefined ? [opts.agent] : agentNames(ctx.env);
  const agents = Object.fromEntries(names.map(name => [name, {
    default: models[name]?.default ?? null,
    models: models[name]?.models ?? [],
  }]));
  return { agents };
}

// Optional in version 1 (section 4.8): no task yet.
export async function probe() { throw notImplemented('models probe', 'a later task: optional in version 1'); }
export async function refresh() { throw notImplemented('models refresh', 'a later task: optional in version 1, glm only'); }
