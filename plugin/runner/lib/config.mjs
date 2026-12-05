// Two-layer config and the state root (docs/spec.md, section 11; decisions 11 and 16).
// config/config.json of the plugin holds the defaults; <state_root>/config.json (or AGENT_TASK_CONFIG)
// holds the user's keys on top of them, so a plugin update never wipes user settings.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunnerError } from './errors.mjs';

/** State root: AGENT_TASK_STATE_DIR, else the OS default. Never read from config: config lives inside it. */
export function resolveStateRoot(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.AGENT_TASK_STATE_DIR) return path.resolve(env.AGENT_TASK_STATE_DIR);
  if (platform === 'win32') {
    if (!env.LOCALAPPDATA) throw new RunnerError('internal', 'LOCALAPPDATA is not set; set AGENT_TASK_STATE_DIR to choose the state directory');
    return path.join(env.LOCALAPPDATA, 'agent-task');
  }
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, 'agent-task');
  return path.join(home, '.local', 'state', 'agent-task');
}

export function userConfigPath(env, stateRoot) {
  return env.AGENT_TASK_CONFIG ? path.resolve(env.AGENT_TASK_CONFIG) : path.join(stateRoot, 'config.json');
}

/** Reads a UTF-8 JSON file (BOM allowed); any failure names the file. */
export function readJsonFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw new RunnerError('internal', `cannot read ${file}: ${e.message}`); }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw new RunnerError('internal', `${file}: invalid JSON: ${e.message}`); }
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min) => Number.isSafeInteger(v) && v >= min;
const isStr = v => typeof v === 'string' && v !== '';

// Known keys and their checks; unknown keys pass through for the modules that own them.
const CHECKS = {
  worktrees_root: [v => v === null || isStr(v), 'null or a path'],
  timeout_sec: [v => isInt(v, 1), 'a positive integer'],
  stall_timeout_sec: [v => isInt(v, 0), 'an integer >= 0 (0 disables it)'],
  verify_timeout_sec: [v => isInt(v, 1), 'a positive integer'],
  max_rounds: [v => isInt(v, 1), 'a positive integer'],
  env_keep: [v => Array.isArray(v) && v.every(isStr), 'an array of variable names'],
  git_identity: [v => isObject(v) && isStr(v.name) && isStr(v.email), '{"name": "...", "email": "..."}'],
  agents: [isObject, 'an object keyed by agent'],
  notify: [v => v === null || isObject(v), 'null or an object'],
  worker_launch: [v => ['auto', 'spawn', 'wmi'].includes(v), '"auto", "spawn" or "wmi"'],
  gh_command: [v => Array.isArray(v) && v.length > 0 && v.every(isStr), 'a non-empty array: the program and its leading arguments'],
};

function validate(values, file) {
  if (!isObject(values)) throw new RunnerError('internal', `${file}: config must be a JSON object`);
  for (const [key, [ok, expected]] of Object.entries(CHECKS)) {
    if (Object.hasOwn(values, key) && !ok(values[key])) {
      throw new RunnerError('internal', `${file}: "${key}" must be ${expected}`);
    }
  }
  return values;
}

/** Objects merge key by key; everything else (arrays, scalars, null) replaces. */
export function mergeConfig(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isObject(v) && isObject(base[k]) ? mergeConfig(base[k], v) : v;
  return out;
}

/**
 * Loads defaults and the user layer. A missing default user file means defaults only;
 * a missing file named by AGENT_TASK_CONFIG is an error (the user asked for it explicitly).
 */
export function loadConfig({ pluginRoot, env = process.env, stateRoot }) {
  const defaultsPath = path.join(pluginRoot, 'config', 'config.json');
  const defaults = validate(readJsonFile(defaultsPath), defaultsPath);
  const userPath = userConfigPath(env, stateRoot);
  const userLoaded = Boolean(env.AGENT_TASK_CONFIG) || fs.existsSync(userPath);
  const user = userLoaded ? validate(readJsonFile(userPath), userPath) : {};
  return { values: mergeConfig(defaults, user), defaultsPath, userPath, userLoaded };
}
