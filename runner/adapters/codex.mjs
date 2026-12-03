// Agent module "codex" (docs/spec.md, section 13 and appendix А).
// Layout stub from CEA-8: the interface is in place, the functions are filled by CEA-12.
// Types: runner/adapters/interface.mjs.
import { notImplemented } from '../lib/errors.mjs';

const TASK = 'CEA-12';

/** @type {{disallow: boolean}} */
export const supports = Object.freeze({ disallow: false });

export const reportInstructions = "Итоговое сообщение — один JSON-объект по схеме, без текста вокруг.";

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').CliInfo} */
export function resolveCli(cfg) { throw notImplemented('codex: resolveCli', TASK); }

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').Check[]} */
export function doctor(cfg) { throw notImplemented('codex: doctor', TASK); }

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').EnvRules} */
export function envRules(cfg) { throw notImplemented('codex: envRules', TASK); }

/** @param {import('./interface.mjs').LaunchContext} ctx @returns {import('./interface.mjs').LaunchPlan} */
export function prepareLaunch(ctx) { throw notImplemented('codex: prepareLaunch', TASK); }

/** @returns {import('./interface.mjs').LineUpdate|null} */
export function parseLine(line, state) { throw notImplemented('codex: parseLine', TASK); }

/** @param {import('./interface.mjs').FinishContext} ctx @returns {import('./interface.mjs').Outcome} */
export function finish(ctx) { throw notImplemented('codex: finish', TASK); }
