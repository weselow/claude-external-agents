// Agent module "glm" (docs/spec.md, section 13 and appendix Б): GLM models through the zcode CLI, checked on
// zcode 0.18.3. The CLI has no --model key: a new session takes its model from a copy of the personal provider config
// (the approach of tools/zcli/zcli.mjs); a resumed session keeps the model it was created with. stream-json events and
// the config variables are undocumented, so the event of the actual model is read from any payload (CEA-7 pins it).
// Types: runner/adapters/interface.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envValue, isFile, probeCli, windowsCommandLineLength, WINDOWS_COMMAND_LINE_MAX } from './common.mjs';

const CHECKED_VERSION = '0.18.3';
const DEFAULT_MAX_INLINE = 30_000;
// Cold start of zcode takes seconds; a hung --version must not hold doctor or a round. ZCODE_PROBE_TIMEOUT_MS in the
// runner environment overrides the limit (the tests use it).
const PROBE_TIMEOUT_MS = 30_000;
const STDERR_TAIL = 2000;
// Exit codes of a stop by SIGHUP, SIGINT, SIGTERM.
const SIGNAL_CODES = new Set([129, 130, 143]);
const WRITE_TOOLS = new Set(['Write', 'Edit']);
const CONFIG_COPY = 'zcode-provider-config.json';
// Informational stderr lines of a healthy run (appendix Б, "Исходы").
const INFO_LINE = /^ZCode Built-in updated\b/;
// Texts of a dead login, in stderr or in a failure event. The files check of doctor cannot see it; the live check
// (runner/lib/login-check.mjs, supports.login_check) can.
// - project_token_login_failed: the browser login, its Z.ai token expired (live run 2026-12-04);
// - auth_failed / "Provider authentication failed.": a model request answered 401/403, or the z.ai codes 1006/3007 —
//   a wrong or revoked Coding Plan key (zcode.cjs 0.18.3 classifies them so; reason in error.attribution).
const LOGIN_FAILED = ['project_token_login_failed', 'auth_failed', 'Provider authentication failed'];
const saysLoginFailed = text => LOGIN_FAILED.some(m => text.includes(m));
// The zcli wrapper ships with the plugin; its absolute path works wherever the plugin is installed.
// Quoted: the install path may hold spaces, and the hint is meant to be pasted into a shell.
// The browser login keeps no refresh token and dies with its token (CEA-21); a Coding Plan API key does not expire.
// PowerShell runs a quoted path only after the call operator "&"; cmd and Git Bash take it as it is (CEA-22).
// A line per shell: "; " between them read as one command line (CEA-24 R3).
const ZCLI = `"${fileURLToPath(new URL('../../tools/zcli/zcli.cmd', import.meta.url))}" login-key`;
const ZCLI_LOGIN = `\n  PowerShell: & ${ZCLI}\n  cmd or Git Bash: ${ZCLI}`;
const LOGIN_HINT = 'the CLI login is not valid: sign in with a Coding Plan API key and paste the key from the "Personal Coding Plan" page '
  + `of the z.ai account (the input is hidden); run in a terminal:${ZCLI_LOGIN}`;

/**
 * What the CLI answering with another model means (runner/lib/login-check.mjs): with its Z.ai login dead, ZCode
 * silently runs another provider of the personal config (live run 2026-12-04: deepseek, on the user's paid key).
 * A wrong key probably ends the same way rather than with auth_failed (CEA-21 R4). Another model of the same provider
 * is not a login matter: null (CEA-24 R12; the round and the check say model_mismatch then, and submit refuses, R16).
 */
export function loginFallback({ requested, actual }) {
  // Trimmed and case-blind, as the runner compares the models themselves (login-check.mjs, worker.mjs; CEA-27 R19).
  const providerOf = id => { const s = String(id).trim(); return s.slice(0, Math.max(s.indexOf('/'), 0)) || s; };
  const provider = providerOf(actual);
  if (provider.toLowerCase() === providerOf(requested).toLowerCase()) return null;
  return `ZCode switched to ${provider} (${actual}) instead of ${requested}: the Z.ai login does not work\n${LOGIN_HINT}`;
}

/** @type {{disallow: boolean, login_check: boolean}} */
export const supports = Object.freeze({ disallow: true, login_check: true });

export const reportInstructions = "В конце ответа — ровно один блок кода `json` с отчётом по схеме.";

// ---- paths of ~/.zcode (appendix Б) ----

function homeOf(env) {
  const order = process.platform === 'win32' ? ['USERPROFILE', 'HOME'] : ['HOME', 'USERPROFILE'];
  return order.map(n => envValue(env, n)).find(Boolean) ?? os.homedir();
}

function zcodePaths(env, settings = {}) {
  const home = homeOf(env);
  const v2 = path.join(home, '.zcode', 'v2');
  return {
    personal: path.join(v2, 'provider_config.json'),
    builtinRoot: path.join(v2, 'runtime', 'provider'),
    credentials: settings.credentials_file ?? path.join(home, '.zcode', 'cli', 'credentials.json'),
    secret: settings.credential_secret_file ?? path.join(home, '.zcode', 'cli', 'credential.secret'),
  };
}

function readRevision(file) {
  try { return Number(JSON.parse(fs.readFileSync(file, 'utf8')).revision ?? -1); } catch { return -1; }
}

/** The zcode-builtin.json with the highest revision under runtime/provider (the one next to the CLI is stale). */
function newestBuiltin(root) {
  let best = null;
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (e.name !== 'zcode-builtin.json') continue;
      const cand = { path: p, revision: readRevision(p), mtime: fs.statSync(p).mtimeMs };
      if (!best || cand.revision > best.revision || (cand.revision === best.revision && cand.mtime > best.mtime)) best = cand;
    }
  };
  walk(root);
  return best;
}

/** ZCODE_BUILTIN_PROVIDER_CONFIG_FILE when it names a file (kept by env_keep), else the newest one. */
function builtinConfig(env) {
  const own = envValue(env, 'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE');
  if (own && isFile(own)) return { path: own, revision: readRevision(own) };
  const root = zcodePaths(env).builtinRoot;
  const found = newestBuiltin(root);
  if (!found) throw new Error(`zcode built-in provider config not found under ${root}; start the ZCode app once or set ZCODE_BUILTIN_PROVIDER_CONFIG_FILE (env_keep)`);
  return found;
}

function personalConfig(env) {
  const file = zcodePaths(env).personal;
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    throw new Error(`zcode personal provider config ${file} is unreadable: ${e.code ?? e.message}`);
  }
  if (!cfg || typeof cfg.config !== 'object' || cfg.config === null) throw new Error(`zcode personal provider config ${file} has no "config" object`);
  return { file, cfg };
}

// ---- the CLI script (appendix Б, "Скрипт CLI") ----

// A shim runs node "<...>\zcode.cjs": %~dp0 / %dp0% / $basedir are its own directory, %NAME% / $NAME / ${NAME} variables.
function scriptOfShim(shim, env) {
  const m = [...fs.readFileSync(shim, 'utf8').matchAll(/"([^"]*zcode\.cjs)"/gi)].at(-1);
  if (!m) return null;
  const dir = path.dirname(shim);
  const expanded = m[1]
    .replace(/%~dp0\\?|%dp0%\\?/gi, dir + path.sep)
    .replace(/\$\{?basedir\}?/g, dir)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (all, n) => envValue(env, n.toUpperCase()) ?? all)
    .replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, n) => envValue(env, n.toUpperCase()) ?? all);
  return path.resolve(expanded);
}

function fromPath(env) {
  for (const dir of (envValue(env, 'PATH') ?? '').split(path.delimiter).filter(Boolean)) {
    for (const name of ['zcode.cmd', 'zcode']) {
      const shim = path.join(dir, name);
      const script = isFile(shim) ? scriptOfShim(shim, env) : null;
      if (script && isFile(script)) return script;
    }
  }
  return null;
}

/** ZCODE_CLI_PATH; then the zcode shim in PATH; then %LOCALAPPDATA%\Programs\ZCode\resources\glm\zcode.cjs. */
function locate(env) {
  const explicit = envValue(env, 'ZCODE_CLI_PATH');
  if (explicit) {
    if (!isFile(explicit)) throw new Error(`ZCODE_CLI_PATH names no file: ${explicit}`);
    return path.resolve(explicit);
  }
  const found = fromPath(env);
  if (found) return found;
  const local = envValue(env, 'LOCALAPPDATA');
  const app = local ? path.join(local, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs') : null;
  if (app && isFile(app)) return app;
  throw new Error('zcode CLI not found: no zcode shim in PATH and no %LOCALAPPDATA%\\Programs\\ZCode\\resources\\glm\\zcode.cjs; '
    + 'install the ZCode app or set ZCODE_CLI_PATH to its zcode.cjs');
}

/** node <script> --version with a time limit: {ok, text}. */
const probeVersion = (script, env) => probeCli(script, ['--version'], env, { timeoutVar: 'ZCODE_PROBE_TIMEOUT_MS', defaultMs: PROBE_TIMEOUT_MS });

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').CliInfo} */
export function resolveCli({ env = {} }) {
  const script = locate(env);
  const v = probeVersion(script, env);
  return { script, version: v.ok ? v.text : null };
}

// ---- doctor and environment ----

function cliCheck(env) {
  let script;
  try { script = locate(env); } catch (e) { return { name: 'cli', ok: false, detail: e.message }; }
  const v = probeVersion(script, env);
  if (!v.ok) return { name: 'cli', ok: false, detail: `${script}: --version failed: ${v.text}` };
  const note = v.text === CHECKED_VERSION ? '' : `; runner checked with ${CHECKED_VERSION}`;
  return { name: 'cli', ok: true, detail: `${v.text} (${script})${note}` };
}

function loginCheck(settings, env) {
  const { credentials, secret } = zcodePaths(env, settings);
  const missing = [credentials, secret].filter(f => !isFile(f));
  return missing.length
    ? { name: 'login', ok: false, detail: `missing ${missing.join(', ')}; sign in once, run in a terminal:${ZCLI_LOGIN}` }
    : { name: 'login', ok: true, detail: `${credentials}, ${secret}` };
}

const checkOf = (name, fn) => { try { return { name, ok: true, detail: fn() }; } catch (e) { return { name, ok: false, detail: e.message }; } };

/** Paths and versions only: the files hold provider keys and the login, their contents never go out. */
export function doctor({ settings = {}, env = {} }) {
  return [
    cliCheck(env),
    loginCheck(settings, env),
    checkOf('personal_config', () => personalConfig(env).file),
    checkOf('builtin_config', () => { const b = builtinConfig(env); return `${b.path} (revision ${b.revision})`; }),
  ];
}

/** What tells one CLI login from another: time and size of credentials.json; null without it (login-check.mjs). */
export function loginStamp({ settings = {}, env = {} }) {
  try { const s = fs.statSync(zcodePaths(env, settings).credentials); return `${s.mtimeMs}:${s.size}`; } catch { return null; }
}

/** ZCODE_* and ZAI_* of the parent go; the CLI login files are set for the child only, on every launch. */
export function envRules({ settings = {}, env = {} }) {
  const { credentials, secret } = zcodePaths(env, settings);
  return { strip: ['ZCODE_', 'ZAI_'], set: { ZCODE_CREDENTIALS_FILE: credentials, ZCODE_CREDENTIAL_SECRET_FILE: secret } };
}

// ---- launch (appendix Б, "Передача задачи", "Раунд 1", "Доработка", "Модель и усилие") ----

// parseLine gets only (line, state), but write_outside_worktree needs the worktree. A worker runs one round, and the
// worker calls prepareLaunch before the first line; state.worktree, when set, wins (tests, a reader of old events).
let launchedWorktree = null;

function inlineLimit(settings = {}) {
  const max = settings.max_inline_prompt_chars ?? DEFAULT_MAX_INLINE;
  if (!Number.isInteger(max) || max <= 0) throw new Error(`agents.glm.max_inline_prompt_chars must be a positive integer, got ${JSON.stringify(max)}`);
  return max;
}

// zcode reads no stdin: the text goes as the --prompt value, or, past the limit, as an attached file (check 2). The
// limit is also the command line itself: on Windows Node quotes every argument and a quote in the text becomes \",
// so a text under max_inline_prompt_chars may still not fit CreateProcessW (ENAMETOOLONG). The Windows rule is applied
// everywhere: it is stricter than the POSIX limits, and the choice stays the same on every machine.
function promptArgs(ctx, rest) {
  const text = fs.readFileSync(ctx.prompt_path, 'utf8');
  if (text.startsWith('/')) throw new Error('glm: the prompt starts with "/": zcode would take it as a slash command');
  const inline = ['-p', text];
  const line = windowsCommandLineLength([process.execPath, ctx.cli?.script ?? '', ...inline, ...rest]);
  if (text.length <= inlineLimit(ctx.settings) && line <= WINDOWS_COMMAND_LINE_MAX) return inline;
  const note = `${text.split('\n')[0]}\n\nЗадача целиком — во вложенном файле ${path.basename(ctx.prompt_path)}: прочитай его полностью и выполни.`;
  return ['-p', note, '--attach', ctx.prompt_path];
}

// A value that starts with "-" would be read as a key (say --continue: the latest session of the directory).
function valueArg(value, what) {
  if (typeof value !== 'string' || !value || value.startsWith('-')) throw new Error(`glm: ${what} must be a value, not a key; got ${JSON.stringify(value)}`);
  return value;
}

/** Copy of the personal config with defaultModelSelection = the task's model, 0o600, in the round directory. */
function selectModel(ctx) {
  if (!ctx.effort) throw new Error(`glm: zcode applies a model selection only with a reasoning level; ${ctx.model} has none in config/models.json`);
  const slash = ctx.model.indexOf('/');
  if (slash <= 0 || slash === ctx.model.length - 1) throw new Error(`glm: model id must be providerId/modelId, got ${JSON.stringify(ctx.model)}`);
  const builtin = builtinConfig(ctx.env);
  const { cfg } = personalConfig(ctx.env);
  cfg.config.defaultModelSelection = { providerId: ctx.model.slice(0, slash), modelId: ctx.model.slice(slash + 1), options: { reasoningLevel: ctx.effort } };
  const copy = path.join(ctx.round_dir, CONFIG_COPY);
  fs.rmSync(copy, { force: true }); // writeFileSync keeps the mode of an existing file
  fs.writeFileSync(copy, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  return { env: { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: copy, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin.path }, cleanup: [copy] };
}

/** @param {import('./interface.mjs').LaunchContext} ctx @returns {import('./interface.mjs').LaunchPlan} */
export function prepareLaunch(ctx) {
  const resume = ctx.kind === 'revise' ? ['--resume', valueArg(ctx.session_id, 'the session id to resume')] : [];
  const disallow = ctx.options?.disallow !== undefined ? ['--disallowed-tools', valueArg(ctx.options.disallow, '--disallow')] : [];
  const rest = [...resume, '--cwd', ctx.worktree, '--output-format', 'stream-json', '--mode', 'yolo', '--agent-always-background', 'off', ...disallow];
  const args = [...promptArgs(ctx, rest), ...rest];
  // Only a new session takes a model; a resumed one keeps its own.
  const selection = ctx.kind === 'revise' ? { env: {}, cleanup: [] } : selectModel(ctx);
  launchedWorktree = ctx.worktree;
  return { args, env: selection.env, stdin: 'closed', cleanup: selection.cleanup };
}

// ---- events (appendix Б, "Номер сессии", "Фактическая модель", "Надзор", "Расход") ----

const count = v => (Number.isFinite(v) ? v : null);

function usageOf(u) {
  if (!u || typeof u !== 'object') return null;
  return { input_tokens: count(u.inputTokens), output_tokens: count(u.outputTokens), cached_input_tokens: count(u.cacheReadTokens) };
}

function contextOf(p) {
  return Number.isFinite(p?.contextUsed) && Number.isFinite(p?.contextWindow) && p.contextWindow > 0
    ? { used: p.contextUsed, window: p.contextWindow } : null;
}

// providerId/modelId of a model request of this session; a subagent's (childSessionId) is not the task model.
function modelOf(ev) {
  for (const c of [ev.payload, ev]) {
    if (c && typeof c === 'object' && !c.childSessionId && typeof c.providerId === 'string' && typeof c.modelId === 'string') {
      return `${c.providerId}/${c.modelId}`;
    }
  }
  return null;
}

function deniedWarning(p) {
  if (p?.decision !== 'deny') return null;
  return { code: 'permission_denied', message: `${p.toolName ?? 'tool'}${p.reason ? `: ${p.reason}` : ''}` };
}

// A write tool aimed outside the worktree. Supervision, not protection: a shell command that writes is not seen.
function outsideWarning(p, state) {
  const worktree = state.worktree ?? launchedWorktree;
  const target = p?.input?.path ?? p?.input?.file_path ?? p?.input?.filePath;
  if (!worktree || !WRITE_TOOLS.has(p?.toolName) || typeof target !== 'string' || !target) return null;
  const abs = path.resolve(worktree, target);
  const rel = path.relative(worktree, abs);
  if (!(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))) return null;
  state.outside ??= [];
  if (state.outside.includes(abs)) return null;
  state.outside.push(abs);
  return { code: 'write_outside_worktree', message: `${p.toolName}: ${abs}` };
}

// Only the failure events of the CLI count: a tool output or the model's own text may mention the code.
function noteLogin(ev, state) {
  if (saysLoginFailed(JSON.stringify(ev))) state.login_failed = true;
}

function onEvent(ev, state) {
  const p = ev.payload;
  switch (ev.type) {
    case 'turn.completed': if (typeof p?.resultType === 'string') state.result_type = p.resultType; return {};
    case 'turn.failed': state.failure = p?.error?.message ?? state.failure ?? null; noteLogin(ev, state); return {};
    case 'error': noteLogin(ev, state); return {};
    case 'result':
      state.result = ev;
      return { final_text: typeof ev.response === 'string' ? ev.response : null, usage: usageOf(ev.usage) };
    case 'permission.resolved': { const w = deniedWarning(p); return w ? { warnings: [w] } : {}; }
    case 'tool.updated': { const w = outsideWarning(p, state); return w ? { warnings: [w] } : {}; }
    default: return {};
  }
}

/** @returns {import('./interface.mjs').LineUpdate|null} */
export function parseLine(line, state) {
  let ev;
  try { ev = JSON.parse(line); } catch { return null; }
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
  const sid = typeof ev.sessionId === 'string' && ev.sessionId ? ev.sessionId : null;
  if (sid && state.session_id && sid !== state.session_id) return null; // a child session (subagent)
  const u = {};
  if (sid && !state.session_id) u.session_id = state.session_id = sid;
  const model = state.actual_model ? null : modelOf(ev);
  if (model) u.actual_model = state.actual_model = model; // the first report stands: "в первых событиях"
  Object.assign(u, onEvent(ev, state));
  for (const k of Object.keys(u)) if (u[k] == null) delete u[k];
  return Object.keys(u).length ? u : null;
}

// ---- outcome (appendix Б, "Исходы") ----

/** The Error: lines of stderr; else its tail without informational lines; else the exit code. */
function errorText(stderr_path, exit_code) {
  let text = '';
  try { text = fs.readFileSync(stderr_path, 'utf8'); } catch { /* no stderr.log: the exit code says enough */ }
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !INFO_LINE.test(l));
  const errors = lines.filter(l => l.startsWith('Error:'));
  const picked = (errors.length ? errors : lines).join('\n').slice(-STDERR_TAIL);
  return picked || `zcode exited with code ${exit_code}`;
}

/**
 * Exit 0, a result and resultType success — completed; exit 0 with another resultType — failed with it; exit 0
 * without result (or without turn.completed) — no_result; exit 1 and others — cli_error; 129/130/143 or a signal — terminated.
 * A failed round with a LOGIN_FAILED text in stderr or in a failure event is login_required, with the way to sign in.
 * @param {import('./interface.mjs').FinishContext} ctx @returns {import('./interface.mjs').Outcome}
 */
export function finish(ctx) {
  const out = outcomeOf(ctx);
  if (out.status !== 'failed' || !(ctx.state.login_failed || saysLoginFailed(stderrText(ctx.stderr_path)))) return out;
  // The CLI text of both places (stderr, the failure event), without repeating one text.
  const said = [out.message, ctx.state.login_failed ? ctx.state.failure : null].filter((text, i, all) => text && all.indexOf(text) === i);
  return { ...out, reason: 'login_required', message: [...(said.length ? said : [LOGIN_FAILED[0]]), LOGIN_HINT].join('\n') };
}

function stderrText(stderr_path) {
  try { return fs.readFileSync(stderr_path, 'utf8'); } catch { return ''; } // no stderr.log: nothing to find in it
}

/** Outcome of the CLI as it ended, before a login failure is told from the others. */
function outcomeOf({ exit_code, signal, state, stderr_path }) {
  const r = state.result ?? null;
  const base = { report_text: typeof r?.response === 'string' ? r.response : null, session_id: state.session_id ?? r?.sessionId ?? null,
    usage: usageOf(r?.usage), context: contextOf(r?.projection), message: null };
  if (signal || SIGNAL_CODES.has(exit_code)) return { ...base, status: 'terminated', reason: signal ?? `exit ${exit_code}` };
  if (exit_code !== 0) return { ...base, status: 'failed', reason: 'cli_error', message: errorText(stderr_path, exit_code) };
  if (!r || !state.result_type) return { ...base, status: 'failed', reason: 'no_result', message: state.failure ?? null };
  if (state.result_type !== 'success') return { ...base, status: 'failed', reason: state.result_type, message: state.failure ?? null };
  return { ...base, status: 'completed', reason: null };
}
