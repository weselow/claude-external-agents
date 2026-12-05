// Command line of agent-task (docs/spec.md, section 4.1): keys or one JSON object via --input,
// exactly one JSON object on stdout, diagnostics on stderr, exit codes by error code.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs as parseFlags } from 'node:util';
import { loadModels } from './agents.mjs';
import { loadConfig, resolveStateRoot } from './config.mjs';
import { CommandResult, RunnerError } from './errors.mjs';
import { openStore } from './store.mjs';
import { reconcile } from './worker.mjs';

export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// task_id goes into branch, ref and directory names, so it must also be a valid git ref name part
// (git check-ref-format): the pattern already excludes "/", "@{", "//" and a leading ".";
// what is left to refuse is "..", an ending ".lock" (any case: the file system may ignore case) and an ending ".".
export const isTaskId = id => TASK_ID_RE.test(id) && !id.includes('..') && !/\.lock$/i.test(id) && !id.endsWith('.');

// Per command: flags (JSON key -> type), the positional field, required keys, allowed values, exclusive keys.
// Types: string, bool, int (positive), path (resolved against cwd), list (repeatable string), task_id.
export const COMMANDS = {
  submit: {
    flags: { agent: 'string', base: 'string', statement: 'path', request_id: 'string', repo: 'path', task_id: 'task_id',
      branch: 'string', worktree: 'path', title: 'string', model: 'string', effort: 'string', timeout: 'int',
      max_rounds: 'int', setup: 'string', verify: 'list', disallow: 'string', wait: 'bool' },
    required: ['agent', 'base', 'statement', 'request_id'],
  },
  status: { positional: 'task_id', flags: { round: 'int' } },
  result: { positional: 'task_id', flags: { round: 'int', include: 'list', wait: 'bool' }, values: { include: ['patch'] } },
  revise: {
    positional: 'task_id',
    flags: { round: 'int', request_id: 'string', remarks: 'path', new_session: 'bool', reset: 'bool', timeout: 'int', wait: 'bool' },
    required: ['round', 'request_id', 'remarks'],
  },
  accept: { positional: 'task_id', flags: { round: 'int', message: 'string', keep_worktree: 'bool', push: 'bool', pr: 'bool' } },
  abort: { positional: 'task_id', flags: { delete_branch: 'bool' } },
  worker: { flags: { task: 'task_id', round: 'int' }, required: ['task', 'round'] },
  cancel: { positional: 'task_id', flags: {} },
  verify: { positional: 'task_id', flags: { round: 'int', cmd: 'list' } },
  'models list': { flags: { agent: 'string' } },
  'models probe': { positional: 'model', flags: { agent: 'string' }, required: ['agent'] },
  'models refresh': { flags: { agent: 'string' }, required: ['agent'] },
  doctor: { flags: { agent: 'string', repo: 'path' } },
  list: { flags: { active: 'bool', all: 'bool', repo: 'path' }, exclusive: [['active', 'all']] },
};

const POSITIONAL_TYPES = { task_id: 'task_id', model: 'string' };
const flagName = key => '--' + key.replace(/_/g, '-');
const bad = msg => new RunnerError('bad_args', msg);

const COERCE = {
  string(v, key) {
    if (typeof v !== 'string' || v === '') throw bad(`${key} must be a non-empty string`);
    return v;
  },
  bool(v, key) {
    if (typeof v !== 'boolean') throw bad(`${key} must be true or false`);
    return v;
  },
  int(v, key) {
    const s = typeof v === 'number' ? String(v) : v;
    if (typeof s !== 'string' || !/^[1-9]\d{0,14}$/.test(s)) throw bad(`${key} must be a positive integer`);
    return Number(s);
  },
  path: (v, key, cwd) => path.resolve(cwd, COERCE.string(v, key)),
  list(v, key) {
    if (!Array.isArray(v) || v.length === 0) throw bad(`${key} must be a non-empty array of strings`);
    return v.map(x => COERCE.string(x, key));
  },
  task_id(v, key) {
    if (!isTaskId(COERCE.string(v, key))) throw bad(`${key} "${v}" must match ${TASK_ID_RE.source} and must not contain ".." or end with ".lock" or "."`);
    return v;
  },
};

function commandOf(argv) {
  const names = Object.keys(COMMANDS).join(', ');
  if (argv.length === 0) throw bad(`usage: agent-task <command> [keys] | agent-task <command> --input <file|->; commands: ${names}`);
  const name = argv[0] === 'models' ? `models ${argv[1] ?? ''}`.trim() : argv[0];
  if (!Object.hasOwn(COMMANDS, name)) throw bad(`unknown command "${name}"; commands: ${names}`);
  return { name, rest: argv.slice(name.split(' ').length) };
}

// --input takes the whole request: mixing it with other keys is bad_args (section 4.1).
function inputSource(rest) {
  const i = rest.findIndex(a => a === '--input' || a.startsWith('--input='));
  if (i < 0) return null;
  const src = rest[i].startsWith('--input=') ? rest[i].slice('--input='.length) : rest[i + 1];
  const used = rest[i].startsWith('--input=') ? 1 : 2;
  if (!src) throw bad('--input requires a file path or -');
  if (rest.length !== used) throw bad('--input cannot be mixed with other keys or arguments');
  return src;
}

function readInput(src, io) {
  let text;
  try { text = src === '-' ? io.readStdin() : fs.readFileSync(path.resolve(io.cwd, src), 'utf8'); }
  catch (e) { throw bad(`cannot read --input ${src}: ${e.message}`); }
  let obj;
  try { obj = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw bad(`--input ${src}: invalid JSON: ${e.message}`); }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw bad(`--input ${src}: must be one JSON object`);
  return { raw: obj, label: k => k };
}

function readFlags(spec, rest) {
  const options = Object.fromEntries(Object.entries(spec.flags).map(([k, type]) => [k.replace(/_/g, '-'),
    { type: type === 'bool' ? 'boolean' : 'string', multiple: type === 'list' }]));
  let parsed;
  try { parsed = parseFlags({ args: rest, options, strict: true, allowPositionals: Boolean(spec.positional) }); }
  catch (e) { throw bad(e.message); }
  const raw = Object.fromEntries(Object.entries(parsed.values).map(([k, v]) => [k.replace(/-/g, '_'), v]));
  if (parsed.positionals.length > 1) throw bad(`expected one <${spec.positional}>, got: ${parsed.positionals.join(' ')}`);
  if (parsed.positionals.length) raw[spec.positional] = parsed.positionals[0];
  return { raw, label: k => (k === spec.positional ? `<${k}>` : flagName(k)) };
}

function normalize(spec, { raw, label }, cwd) {
  const types = { ...spec.flags, ...(spec.positional ? { [spec.positional]: POSITIONAL_TYPES[spec.positional] } : {}) };
  const opts = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(types, key)) throw bad(`unknown key "${key}"`);
    opts[key] = COERCE[types[key]](value, label(key), cwd);
    const allowed = spec.values?.[key];
    if (allowed && [].concat(opts[key]).some(v => !allowed.includes(v))) throw bad(`${label(key)} accepts only: ${allowed.join(', ')}`);
  }
  const required = [...(spec.required ?? []), ...(spec.positional ? [spec.positional] : [])];
  const missing = required.filter(k => opts[k] === undefined);
  if (missing.length) throw bad(`missing: ${missing.map(label).join(', ')}`);
  for (const group of spec.exclusive ?? []) {
    if (group.filter(k => opts[k]).length > 1) throw bad(`${group.map(label).join(' and ')} cannot be used together`);
  }
  return opts;
}

/** argv (without node and script) -> {command, opts}; every input error is bad_args. */
export function parseArgs(argv, io) {
  const { name, rest } = commandOf(argv);
  const spec = COMMANDS[name];
  const src = inputSource(rest);
  const input = src === null ? readFlags(spec, rest) : readInput(src, io);
  return { command: name, opts: normalize(spec, input, io.cwd) };
}

/**
 * What a command gets besides its opts. Config, models and store load lazily: submit validates
 * its inputs before anything is created, and the state root appears only when the store opens.
 */
export function createContext(io, command) {
  const env = io.env;
  const memo = {};
  const once = (key, make) => (memo[key] ??= make());
  const ctx = {
    command, env, cwd: io.cwd, pluginRoot: io.pluginRoot, stderr: io.stderr,
    stateRoot: () => once('stateRoot', () => resolveStateRoot(env)),
    config: () => once('config', () => loadConfig({ pluginRoot: io.pluginRoot, env, stateRoot: ctx.stateRoot() })).values,
    modelsPath: path.join(io.pluginRoot, 'config', 'models.json'),
    models: () => once('models', () => loadModels(ctx.modelsPath)),
    store: () => once('store', () => openStore(ctx.stateRoot())),
    close: () => memo.store?.close(),
  };
  return ctx;
}

// Commands that do not read round states. worker runs its own round and leaves the others alone.
const NO_RECONCILE = new Set(['worker', 'models list', 'models probe', 'models refresh', 'doctor']);

// Section 12: before each command, rounds whose worker is gone are finished. Only when the store
// exists: submit must not create the state root before its checks, and there is nothing to reconcile.
async function reconcileFirst(ctx) {
  let db;
  try { db = path.join(ctx.stateRoot(), 'agent-task.db'); } catch { return; } // the command reports a bad state root itself
  if (fs.existsSync(db)) await reconcile(ctx);
}

async function dispatch(argv, io) {
  const { command, opts } = parseArgs(argv, io);
  const [file, fn] = command.startsWith('models ') ? ['models', command.slice(7)] : [command, 'run'];
  const mod = await import(new URL(`./commands/${file}.mjs`, import.meta.url));
  const ctx = createContext(io, command);
  try {
    if (!NO_RECONCILE.has(command)) await reconcileFirst(ctx);
    return await mod[fn](opts, ctx);
  } finally { ctx.close(); }
}

/**
 * Runs one command. io: {stdout(s), stderr(s), readStdin(), env, cwd, pluginRoot}. Returns the exit code;
 * the caller sets process.exitCode so stdout is flushed before the process ends.
 */
export async function main(argv, io) {
  let exitCode = 0;
  let body;
  try {
    const out = await dispatch(argv, io);
    if (out instanceof CommandResult) ({ exitCode, body } = out); else body = out;
    body = { ok: true, ...body };
  } catch (e) {
    const known = e instanceof RunnerError;
    exitCode = known ? e.exitCode : 1;
    body = { ok: false, error: { code: known ? e.code : 'internal', message: e.message } };
    io.stderr(`agent-task: ${e.message}\n`);
    if (!known) io.stderr((e.stack ?? String(e)) + '\n');
  }
  io.stdout(JSON.stringify(body) + '\n');
  return exitCode;
}
