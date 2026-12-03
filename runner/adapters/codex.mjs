// Agent module "codex" (docs/spec.md, section 13 and appendix А). The command lines follow the help of
// codex-cli 0.160.0; the fields of --json events, the exit codes and the reported model are open until the
// live run (section 15, questions 1-5), so outcomes follow the preliminary table of appendix А.
// Types: runner/adapters/interface.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// The strict report schema of section 6, passed to --output-schema.
const SCHEMA = fileURLToPath(new URL('../../templates/report.schema.json', import.meta.url));
const LAST_MESSAGE = 'last-message.txt';
const SANDBOXES = Object.freeze(['workspace-write', 'read-only']);
const DEFAULT_SANDBOX = 'workspace-write';
// Never on a codex command line (appendix А, "Запрещено" and "Песочница").
const FORBIDDEN = Object.freeze(['--last', '--ephemeral', '--worktree', '--skip-git-repo-check',
  '--dangerously-bypass-approvals-and-sandbox', '--approve-for-me', '--dangerously-bypass-hook-trust', 'danger-full-access']);
const NPM_SCRIPT = Object.freeze(['node_modules', '@openai', 'codex', 'bin', 'codex.js']);
// A cold start on Windows takes seconds; a hung one must not hold doctor or a round. spawnSync's timeout kills only
// node running codex.js, not what it started (codex.exe on Windows); the call ends, a stray process may stay.
// CODEX_PROBE_TIMEOUT_MS in the agent environment overrides the limit (the tests use it).
const PROBE_TIMEOUT_MS = 30_000;
const STDERR_TAIL = 2000;

/** @type {{disallow: boolean}} */
export const supports = Object.freeze({ disallow: false });

export const reportInstructions = 'Итоговое сообщение — один JSON-объект по схеме, без текста вокруг.';

// ---- the CLI script (appendix А, "Скрипт CLI") ----

// Windows names variables case-insensitively ("Path"); a plain object from cfg.env does not.
function envValue(env, name) {
  const key = Object.keys(env).find(k => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };

// npm's codex.cmd ends with a line that runs node "%dp0%\node_modules\@openai\codex\bin\codex.js" %*.
function scriptOfCmd(cmd) {
  const lines = fs.readFileSync(cmd, 'utf8').split(/\r?\n/).filter(l => l.trim());
  const m = lines.at(-1)?.match(/"([^"]*codex\.js)"/i);
  if (!m) return null;
  const rel = m[1].replace(/^%~?dp0%?/i, '').split(/[\\/]/).filter(Boolean);
  return path.join(path.dirname(cmd), ...rel);
}

function fromPath(env) {
  for (const dir of (envValue(env, 'PATH') ?? '').split(path.delimiter).filter(Boolean)) {
    const cmd = path.join(dir, 'codex.cmd');
    const script = isFile(cmd) ? scriptOfCmd(cmd) : null;
    if (script && isFile(script)) return script;
    // Elsewhere npm links bin/codex to codex.js.
    const bin = path.join(dir, 'codex');
    const real = process.platform !== 'win32' && isFile(bin) ? fs.realpathSync(bin) : '';
    if (real.endsWith('.js')) return real;
  }
  return null;
}

/** CODEX_CLI_PATH; then codex.cmd in PATH; then %APPDATA%\npm\…\codex.js. Throws when none is there. */
function locate(env) {
  const explicit = envValue(env, 'CODEX_CLI_PATH');
  if (explicit) {
    if (!isFile(explicit)) throw new Error(`CODEX_CLI_PATH names no file: ${explicit}`);
    return path.resolve(explicit);
  }
  const found = fromPath(env);
  if (found) return found;
  const appdata = envValue(env, 'APPDATA');
  const npm = appdata ? path.join(appdata, 'npm', ...NPM_SCRIPT) : null;
  if (npm && isFile(npm)) return npm;
  throw new Error('codex CLI not found: no codex.cmd in PATH and no %APPDATA%\\npm\\node_modules\\@openai\\codex; '
    + 'install it (npm i -g @openai/codex) or set CODEX_CLI_PATH to its bin\\codex.js');
}

function probeLimit(env) {
  const ms = Number(envValue(env, 'CODEX_PROBE_TIMEOUT_MS'));
  return Number.isFinite(ms) && ms > 0 ? ms : PROBE_TIMEOUT_MS;
}

/** Runs the CLI with arguments; {ok, text}: exit 0 and the first output line, or why not. A hung call ends at the limit. */
function probe(script, args, env) {
  const limit_ms = probeLimit(env);
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, windowsHide: true, timeout: limit_ms });
  if (r.error?.code === 'ETIMEDOUT') return { ok: false, text: `no answer within ${limit_ms} ms, stopped` };
  if (r.error) return { ok: false, text: r.error.message };
  r.stdout ??= ''; r.stderr ??= '';
  const text = `${r.stdout}\n${r.stderr}`.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
  return { ok: r.status === 0, text: r.status === 0 ? text : `${text || 'no output'} (exit ${r.status ?? r.signal})` };
}

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').CliInfo} */
export function resolveCli({ env = {} }) {
  const script = locate(env);
  const v = probe(script, ['--version'], env);
  return { script, version: v.ok ? v.text : null };
}

// ---- doctor and environment ----

function sandboxOf(settings = {}) {
  const sandbox = settings.sandbox ?? DEFAULT_SANDBOX;
  if (!SANDBOXES.includes(sandbox)) {
    throw new Error(`agents.codex.sandbox must be one of ${SANDBOXES.join(', ')}, got ${JSON.stringify(sandbox)}; danger-full-access is never passed`);
  }
  return sandbox;
}

function cliChecks(env) {
  let script;
  try { script = locate(env); } catch (e) {
    return [{ name: 'cli', ok: false, detail: e.message }, { name: 'login', ok: false, detail: 'skipped: no codex CLI' }];
  }
  const version = probe(script, ['--version'], env);
  const login = probe(script, ['login', 'status'], env);
  // "Logged in using an API key - sk-…***": the part after " - " is a key fragment, it never goes out.
  return [
    { name: 'cli', ok: version.ok, detail: version.ok ? `${version.text} (${script})` : `${script}: --version failed: ${version.text}` },
    { name: 'login', ok: login.ok, detail: login.text.replace(/\s+-\s+.*$/, '') },
  ];
}

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').Check[]} */
export function doctor({ settings = {}, env = {} }) {
  let sandbox;
  try { sandbox = { name: 'sandbox', ok: true, detail: sandboxOf(settings) }; } catch (e) { sandbox = { name: 'sandbox', ok: false, detail: e.message }; }
  return [...cliChecks(env), sandbox, { name: 'report_schema', ok: isFile(SCHEMA), detail: SCHEMA }];
}

/** Common rules only: CODEX_HOME (login, sessions) is inherited. @returns {import('./interface.mjs').EnvRules} */
export const envRules = () => ({ strip: [], set: {} });

// ---- launch (appendix А, "Раунд 1" and "Доработка") ----

// A session id that starts with "-" would be read as a key (say --last: someone else's session).
function sessionOf({ session_id }) {
  if (typeof session_id !== 'string' || !session_id || session_id.startsWith('-')) {
    throw new Error(`codex resume needs the session id of the previous round, got ${JSON.stringify(session_id)}`);
  }
  return session_id;
}

/** Throws when the command line holds a key that is never allowed. */
export function checkArgs(args) {
  const bad = args.filter(a => FORBIDDEN.includes(a));
  if (bad.length) throw new Error(`codex: forbidden key on the command line: ${bad.join(', ')}`);
}

/** @param {import('./interface.mjs').LaunchContext} ctx @returns {import('./interface.mjs').LaunchPlan} */
export function prepareLaunch(ctx) {
  const settings = ctx.settings ?? {};
  const sandbox = sandboxOf(settings);
  const last = path.join(ctx.round_dir, LAST_MESSAGE);
  fs.rmSync(last, { force: true }); // finish must never take a final message of another launch
  // Model and effort on every launch, revise too: otherwise ~/.codex/config.toml decides them.
  const model = ['-m', ctx.model, ...(ctx.effort ? ['-c', `model_reasoning_effort="${ctx.effort}"`] : [])];
  const output = ['--output-schema', SCHEMA, '-o', last, ...(settings.ignore_user_config === true ? ['--ignore-user-config'] : [])];
  // resume has no --sandbox: the key goes before resume, and sandbox_mode after it until question 1 is answered.
  const args = ctx.kind === 'revise'
    ? ['exec', '--sandbox', sandbox, 'resume', '--json', ...model, '-c', `sandbox_mode="${sandbox}"`, ...output, sessionOf(ctx), '-']
    : ['exec', '--json', '--sandbox', sandbox, ...model, ...output, '-'];
  checkArgs(args);
  return { args, env: {}, stdin: 'prompt', cleanup: [] };
}

// ---- events and outcome (appendix А, "Номер сессии", "Исходы", "Расход") ----

const count = v => (Number.isFinite(v) ? v : null);

function usageOf(u) {
  if (!u || typeof u !== 'object') return null;
  return { input_tokens: count(u.input_tokens), output_tokens: count(u.output_tokens), cached_input_tokens: count(u.cached_input_tokens) };
}

function failure(state, message) {
  state.failure = typeof message === 'string' && message ? message : 'codex reported an error without a message';
  return { outcome: { status: 'failed', reason: 'turn_failed', message: state.failure } };
}

/** @returns {import('./interface.mjs').LineUpdate|null} */
export function parseLine(line, state) {
  let ev;
  try { ev = JSON.parse(line); } catch { return null; }
  switch (ev?.type) {
    case 'thread.started':
      if (typeof ev.thread_id !== 'string' || !ev.thread_id) return null;
      state.session_id ??= ev.thread_id;
      return { session_id: ev.thread_id };
    case 'turn.completed':
      state.turn_completed = true;
      state.usage = usageOf(ev.usage) ?? state.usage ?? null;
      return state.usage ? { usage: state.usage } : {};
    case 'item.completed':
      if (ev.item?.type !== 'agent_message' || typeof ev.item.text !== 'string') return null;
      state.final_text = ev.item.text;
      return { final_text: ev.item.text };
    case 'turn.failed': return failure(state, ev.error?.message ?? ev.message);
    case 'error': return failure(state, ev.message);
    default: return null;
  }
}

/** The file -o wrote (with --output-schema, the JSON report); null when codex left none. */
function lastMessage(round_dir) {
  let text;
  try { text = fs.readFileSync(path.join(round_dir, LAST_MESSAGE), 'utf8'); } catch { return null; }
  return text.replace(/^\uFEFF/, '') || null;
}

function exitText(exit_code, signal, stderr_path) {
  let tail = '';
  try { tail = fs.readFileSync(stderr_path, 'utf8').slice(-STDERR_TAIL).trim(); } catch { /* no stderr.log: the exit says enough */ }
  return tail || (signal ? `codex stopped by ${signal}` : `codex exited with code ${exit_code}`);
}

/**
 * Preliminary table of appendix А: exit 0 and turn.completed — completed; turn.failed or an error event —
 * turn_failed; another exit or a signal — cli_error (exit codes of a signal stop are unknown, so never
 * terminated); exit 0 without turn.completed — no_result.
 * @param {import('./interface.mjs').FinishContext} ctx @returns {import('./interface.mjs').Outcome}
 */
export function finish({ exit_code, signal, state, stderr_path, round_dir }) {
  const base = { report_text: lastMessage(round_dir) ?? state.final_text ?? null, session_id: state.session_id ?? null,
    usage: state.usage ?? null, context: null };
  if (state.failure) return { ...base, status: 'failed', reason: 'turn_failed', message: state.failure };
  if (signal || exit_code !== 0) return { ...base, status: 'failed', reason: 'cli_error', message: exitText(exit_code, signal, stderr_path) };
  if (!state.turn_completed) return { ...base, status: 'failed', reason: 'no_result', message: null };
  return { ...base, status: 'completed', reason: null, message: null };
}
