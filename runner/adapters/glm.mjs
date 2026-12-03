// Agent module "glm" (docs/spec.md, section 13 and appendix Б).
// Layout stub from CEA-8: the interface is in place, the functions are filled by the GLM module task, outside CEA-3.
// Types: runner/adapters/interface.mjs.
import { notImplemented } from '../lib/errors.mjs';

const TASK = 'the GLM module task, outside CEA-3';

/** @type {{disallow: boolean}} */
export const supports = Object.freeze({ disallow: true });

export const reportInstructions = "В конце ответа — ровно один блок кода `json` с отчётом по схеме.";

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').CliInfo} */
export function resolveCli(cfg) { throw notImplemented('glm: resolveCli', TASK); }

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').Check[]} */
export function doctor(cfg) { throw notImplemented('glm: doctor', TASK); }

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').EnvRules} */
export function envRules(cfg) { throw notImplemented('glm: envRules', TASK); }

/** @param {import('./interface.mjs').LaunchContext} ctx @returns {import('./interface.mjs').LaunchPlan} */
export function prepareLaunch(ctx) { throw notImplemented('glm: prepareLaunch', TASK); }

/** @returns {import('./interface.mjs').LineUpdate|null} */
export function parseLine(line, state) { throw notImplemented('glm: parseLine', TASK); }

/** @param {import('./interface.mjs').FinishContext} ctx @returns {import('./interface.mjs').Outcome} */
export function finish(ctx) { throw notImplemented('glm: finish', TASK); }
