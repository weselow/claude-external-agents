// Registry of agent modules by --agent and model/effort selection by config/models.json (section 8).
// Everything here runs before submit creates anything, so a bad choice exits with code 2 and no traces.
import { ADAPTER_EXPORTS, ADAPTER_OPTIONS } from '../adapters/interface.mjs';
import { readJsonFile } from './config.mjs';
import { RunnerError } from './errors.mjs';

// Adding an agent = one line here + runner/adapters/<agent>.mjs + a section in config/models.json.
const ADAPTERS = Object.freeze({
  codex: '../adapters/codex.mjs',
  glm: '../adapters/glm.mjs',
});

export const agentNames = () => Object.keys(ADAPTERS);

export function assertAgent(name) {
  if (!Object.hasOwn(ADAPTERS, name)) throw new RunnerError('bad_args', `unknown agent "${name}"; choose one of: ${agentNames().join(', ')}`);
}

/** Imports the module and checks it implements the interface (runner/adapters/interface.mjs). */
export async function loadAdapter(name) {
  assertAgent(name);
  const mod = await import(new URL(ADAPTERS[name], import.meta.url));
  const missing = Object.entries(ADAPTER_EXPORTS).filter(([key, type]) => typeof mod[key] !== type).map(([key]) => key);
  if (missing.length) throw new RunnerError('internal', `agent module ${name} lacks: ${missing.join(', ')}`);
  return mod;
}

/** A set option the module does not support is unsupported_option, never a silent skip (section 4.1). */
export function assertSupported(name, adapter, opts) {
  for (const key of ADAPTER_OPTIONS) {
    if (opts[key] !== undefined && adapter.supports[key] !== true) {
      throw new RunnerError('unsupported_option', `agent ${name} does not support --${key.replace(/_/g, '-')}`);
    }
  }
}

export const loadModels = file => readJsonFile(file);

const norm = s => String(s).trim().toLowerCase();

// Order of section 8: id, then aliases, then the part of id after the last "/".
function findModel(list, wanted) {
  const w = norm(wanted);
  return list.find(m => norm(m.id) === w)
    ?? list.find(m => (m.aliases ?? []).some(a => norm(a) === w))
    ?? list.find(m => norm(m.id.split('/').pop()) === w);
}

function pickEffort(model, effort) {
  const levels = model.reasoning_levels ?? [];
  if (effort === undefined) return levels.length ? (model.default_level ?? levels.at(-1)) : null;
  if (!levels.includes(effort)) {
    const allowed = levels.length ? `choose one of: ${levels.join(', ')}` : 'the model has no reasoning levels';
    throw new RunnerError('bad_args', `reasoning level "${effort}" is not supported by ${model.id}; ${allowed}`);
  }
  return effort;
}

/**
 * Resolves --model and --effort for an agent: {model: <id>, effort: <level>|null}.
 * Unknown model (or no models for the agent) is unknown_model; disabled model and bad effort are bad_args.
 */
export function resolveModel(models, agent, { model, effort } = {}) {
  const section = models[agent];
  const list = section?.models ?? [];
  const wanted = model ?? section?.default;
  if (!wanted) throw new RunnerError('unknown_model', `no default model for ${agent}: pass --model or set "default" in config/models.json`);
  const found = findModel(list, wanted);
  if (!found) throw new RunnerError('unknown_model', `unknown model "${wanted}" for ${agent}; add it to config/models.json (see: agent-task models list --agent ${agent})`);
  if (found.enabled === false) throw new RunnerError('bad_args', `model ${found.id} is disabled in config/models.json`);
  return { model: found.id, effort: pickEffort(found, effort) };
}
