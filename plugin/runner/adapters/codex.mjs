// Agent module "codex" (docs/spec.md, section 13 and appendix А). The command lines follow the help of
// codex-cli 0.160.0; the fields of --json events, the exit codes and the reported model are open until the
// live run (section 15, questions 1-5), so outcomes follow the preliminary table of appendix А.
// Types: runner/adapters/interface.mjs.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envValue, isFile, probeCli } from './common.mjs';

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
// "codex sandbox" tries the Windows sandbox without a model: a command that cannot start fails it.
const SANDBOX_PROBE = Object.freeze(['sandbox', '--', 'cmd', '/c', 'exit', '0']);
// CEA-20: that probe has no write root, so it never touches the folder of a task. "-P :workspace -C <dir>" makes <dir> a write
// root as a round does: the setup puts a write ACE on it and deny ACEs on its .git (for a work tree also on
// .git/worktrees/<name>), then the command writes and removes a file there.
const PROBE_FILE = '.agent-task-sandbox-probe';
const repoProbe = dir => ['sandbox', '-P', ':workspace', '-C', dir, '--', 'cmd', '/c', `echo ok> ${PROBE_FILE} && del ${PROBE_FILE}`];
// "write ACE grant failed on M:\repos\x: open ACL target for update", "deny ACE failed on M:\repos\x\.git: ..."
const ACE_FAILED = /(?:write|deny) ACE (?:grant )?failed on (.+?): /;
// Live run 2026-12-04: ~/.codex/.sandbox-bin was created by an elevated install; the CLI of a normal user cannot change
// its permissions (helper_sandbox_lock_failed, SetNamedSecurityInfoW error 5), and no command of the model starts.
const SANDBOX_HINT = 'the directory ~/.codex/.sandbox-bin belongs to Administrators, so the CLI cannot change its permissions: '
  + 'rename it (say to .sandbox-bin.admin-owned-backup) and let the CLI create its own';
// The model of the config is not in the catalog of the account (model_not_found, model_not_in_accessible_catalog).
const MODEL_UNAVAILABLE = /model_not_found|model_not_in_accessible_catalog/;
// CEA-19: how the sandbox of the CLI says commands of the model cannot start or write (live runs 2026-12-04): a helper_*
// error code, "setup refresh had errors", or the failed write of its probe file .codex-tool-probe. Other output that only
// mentions these words (a model reading this module, a test log) must not fail the round, so the output of a command
// counts only when the command did not run and the line starts with the marker, bare or after the prefix the live CLI writes
// ("Failed to create unified exec process: helper_…", CEA-19 R4). In stderr Codex also quotes lines of a file a failed
// apply_patch tried to change (R5), so there a line counts only when it starts with the marker (the probe write after
// "Output:") or is the router's own line about a refused command.
const SANDBOX_MARKER = String.raw`(?:helper_[a-z_]*(?:error|failed)\b|setup refresh had errors|Failed to write file .*\.codex-tool-probe)`;
const UNIFIED_EXEC = 'Failed to create unified exec process:\\s*';
const SANDBOX_COMMAND_LINE = new RegExp(`^(?:${UNIFIED_EXEC}|[\\w -]*sandbox[\\w -]*:\\s*)?${SANDBOX_MARKER}`, 'i');
const SANDBOX_STDERR_LINE = new RegExp(
  `^(?:\\S+\\s+ERROR codex_core::tools::router: error=exec_command failed: .*?${UNIFIED_EXEC})?${SANDBOX_MARKER}`);
const SANDBOX_LINE_MAX = 300;
// R6: the router line quotes the cause after a time stamp and the refused command, closed by `\")" }`: kept from the marker on.
const MARKER_AT = new RegExp(SANDBOX_MARKER);
const ROUTER_TAIL = /\\?"\)"?\s*\}?$/;
// A failure reason that names the cause is not overwritten by the plainer turn.failed that follows it.
const STICKY = new Set(['model_unavailable', 'sandbox_setup']);
const MODEL_HINT = 'The model is not available for this account: choose another with --model (agent-task models list --agent codex), '
  + 'or change "default" in config/models.json';

/** @type {{disallow: boolean}} */
export const supports = Object.freeze({ disallow: false });

export const reportInstructions = 'Итоговое сообщение — один JSON-объект по схеме, без текста вокруг.';

// ---- the CLI script (appendix А, "Скрипт CLI") ----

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

/** Runs the CLI with arguments; {ok, text}: exit 0 and the first output line, or why not. A hung call ends at the limit. */
const probe = (script, args, env) => probeCli(script, args, env, { timeoutVar: 'CODEX_PROBE_TIMEOUT_MS', defaultMs: PROBE_TIMEOUT_MS });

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

/** {script, checks}: script is null when the CLI is not found. */
function cliChecks(env) {
  let script;
  try { script = locate(env); } catch (e) {
    return { script: null, checks: [{ name: 'cli', ok: false, detail: e.message }, { name: 'login', ok: false, detail: 'skipped: no codex CLI' }] };
  }
  const version = probe(script, ['--version'], env);
  const login = probe(script, ['login', 'status'], env);
  // "Logged in using an API key - sk-…***": the part after " - " is a key fragment, it never goes out.
  return { script, checks: [
    { name: 'cli', ok: version.ok, detail: version.ok ? `${version.text} (${script})` : `${script}: --version failed: ${version.text}` },
    { name: 'login', ok: login.ok, detail: login.text.replace(/\s+-\s+.*$/, '') },
  ] };
}

// CEA-20, R3: this probe has no write root, so it passes on drive M: where a round fails; only --repo tries the folder of a task.
const NO_REPO = 'the folder of a task is not checked: add --repo <work tree of the task>';

/** Whether a command can start in the sandbox of the CLI (no model, no tokens). Windows only: elsewhere there is nothing to probe. */
function sandboxRun(script, env, repo) {
  if (!script) return { name: 'sandbox_run', ok: false, detail: 'skipped: no codex CLI' };
  if (process.platform !== 'win32') return { name: 'sandbox_run', ok: true, detail: 'skipped: the sandbox probe runs on Windows only' };
  const r = probe(script, SANDBOX_PROBE, env);
  return r.ok ? { name: 'sandbox_run', ok: true, detail: `a command starts in the sandbox${repo === undefined ? `; ${NO_REPO}` : ''}` }
    : { name: 'sandbox_run', ok: false, detail: `${r.text}; ${SANDBOX_HINT}` };
}

// ---- the sandbox on the folder of a task (CEA-20) ----

const sandboxLogDir = env => path.join(envValue(env, 'CODEX_HOME')
  ?? path.join(envValue(env, 'USERPROFILE') ?? envValue(env, 'HOME') ?? '', '.codex'), '.sandbox');

/** The newest sandbox*.log of the CLI: {file, size}, or null. */
function newestLog(dir) {
  let newest = null;
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => /^sandbox.*\.log$/.test(n)); } catch { return null; }
  for (const name of names) {
    const file = path.join(dir, name);
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (st && (!newest || st.mtimeMs >= newest.mtimeMs)) newest = { file, size: st.size, mtimeMs: st.mtimeMs };
  }
  return newest;
}

/** Folders the setup of the probe could not set permissions on: from the lines the log got after mark. */
function failedFolders(dir, mark) {
  const now = newestLog(dir);
  if (!now) return [];
  let text;
  try { text = fs.readFileSync(now.file).subarray(mark?.file === now.file ? mark.size : 0).toString('utf8'); } catch { return []; }
  // The summary line ("errors=[...]") repeats the paths JSON-escaped: unescaped, they fold into the same folders.
  return [...new Set(text.split(/\r?\n/).map(l => l.match(ACE_FAILED)?.[1]?.replace(/\\\\/g, '\\')).filter(Boolean))];
}

const within = (child, parent) => {
  const rel = path.relative(parent, child);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * The folders the setup touches for repo — the folder, its work tree and git dir (.git/worktrees/<name> for a work tree) —
 * and the root of the repository, the folder of the common .git. Not a git repository: the folder alone.
 */
function repoFolders(repo) {
  const own = path.resolve(repo);
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true });
  // R4: no --path-format (git 2.31+; an older git echoes the unknown key and shifts the lines): the common dir may come
  // relative to repo ("../.git"), so it is resolved from there; any other answer is read as no repository.
  const r = git('rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir');
  const lines = r.status === 0 ? r.stdout.trim().split(/\r?\n/) : [];
  if (lines.length !== 3 || lines.some(l => !l || l.startsWith('-'))) return { inside: [own], root: own, foreign: [] };
  const [top, gitDir, common] = lines.map(p => path.resolve(own, p));
  return { inside: [own, top, gitDir], root: path.basename(common).toLowerCase() === '.git' ? path.dirname(common) : top,
    foreign: otherWorktrees(git, top, gitDir, common) };
}

// R5: the main copy holds the work trees of tasks (.worktrees/<name>) and their git dirs (.git/worktrees/<name>):
// failures there belong to those work trees, not to repo. A work tree that holds repo (the main copy, for a task) is not foreign,
// nor one that holds the git dir of repo (git lists .git/modules/<name> for a submodule, <name>.git for a bare repository).
function otherWorktrees(git, top, gitDir, common) {
  const r = git('worktree', 'list', '--porcelain');
  const tops = r.status === 0 ? r.stdout.split(/\r?\n/).filter(l => l.startsWith('worktree ')).map(l => path.resolve(l.slice(9))) : [];
  const gitDirs = path.join(common, 'worktrees');
  return [...tops.filter(p => !within(top, p) && !within(gitDir, p)), ...(within(gitDir, gitDirs) ? [] : [gitDirs])];
}

// R1: a round running beside the probe writes its own "ACE failed on" lines to the same log, and the lines carry no process
// id: only folders of this repository are its failure. R2: the user lacks only WRITE_DAC ("Authenticated Users" give M),
// so the grant is (M,WDAC) on the repository root — never on a drive root or on a folder the log could not settle.
function repoHint(folders, env, logDir, repo) {
  const { inside, root, foreign } = repoFolders(repo);
  const ours = folders.filter(f => inside.some(d => within(f, d)) && !foreign.some(d => within(f, d)));
  if (!ours.length) return `see the newest sandbox*.log in ${logDir} for "ACE failed on" lines of ${repo}`;
  const target = ours.every(f => within(f, root)) && path.parse(root).root !== root ? root : '<root of the repository>';
  const user = `${envValue(env, 'USERDOMAIN') ?? '%USERDOMAIN%'}\\${envValue(env, 'USERNAME') ?? '%USERNAME%'}`;
  return `the sandbox could not set permissions on: ${ours.join('; ')} (log: ${logDir}). Live run 2026-12-04: on drive M: `
    + 'the user, though the owner, was refused WRITE_DAC; from an elevated prompt grant it explicitly: '
    + `icacls "${target}" /grant "${user}:(OI)(CI)(M,WDAC)", then run doctor --repo again; if it still fails, keep the `
    + 'repository and its work trees on a drive where this check passes';
}

/** Whether a round could work in repo: the sandbox sets its permissions there and a command writes a file. */
function sandboxRepo(script, env, repo) {
  const name = 'sandbox_repo';
  if (!script) return { name, ok: false, detail: 'skipped: no codex CLI' };
  if (process.platform !== 'win32') return { name, ok: true, detail: 'skipped: the sandbox probe runs on Windows only' };
  if (!fs.statSync(repo, { throwIfNoEntry: false })?.isDirectory()) return { name, ok: false, detail: `not a folder: ${repo}` };
  const logDir = sandboxLogDir(env);
  const mark = newestLog(logDir);
  const r = probeCli(script, repoProbe(repo), env, { timeoutVar: 'CODEX_PROBE_TIMEOUT_MS', defaultMs: PROBE_TIMEOUT_MS, cwd: repo });
  if (r.ok) return { name, ok: true, detail: `a command writes in the sandbox of ${repo}` };
  return { name, ok: false, detail: `${repo}: ${r.text}; ${repoHint(failedFolders(logDir, mark), env, logDir, repo)}` };
}

/** @param {import('./interface.mjs').AdapterConfig & {repo?: string}} cfg @returns {import('./interface.mjs').Check[]} */
export function doctor({ settings = {}, env = {}, repo }) {
  let sandbox;
  try { sandbox = { name: 'sandbox', ok: true, detail: sandboxOf(settings) }; } catch (e) { sandbox = { name: 'sandbox', ok: false, detail: e.message }; }
  const { script, checks } = cliChecks(env);
  return [...checks, sandbox, sandboxRun(script, env, repo), ...(repo === undefined ? [] : [sandboxRepo(script, env, repo)]),
    { name: 'report_schema', ok: isFile(SCHEMA), detail: SCHEMA }];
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
  return { args, env: {}, stdin: 'prompt', cleanup: [], read_only: sandbox === 'read-only' };
}

// ---- events and outcome (appendix А, "Номер сессии", "Исходы", "Расход") ----

const count = v => (Number.isFinite(v) ? v : null);

function usageOf(u) {
  if (!u || typeof u !== 'object') return null;
  return { input_tokens: count(u.input_tokens), output_tokens: count(u.output_tokens), cached_input_tokens: count(u.cached_input_tokens) };
}

const failureText = state => (state.failure_reason === 'model_unavailable' ? `${state.failure}\n${MODEL_HINT}` : state.failure);

function setFailure(state, reason, text) {
  // An error event and the turn.failed after it come in a row: the first that names the cause stays.
  if (!STICKY.has(state.failure_reason)) {
    state.failure = text;
    state.failure_reason = reason;
  }
  return { outcome: { status: 'failed', reason: state.failure_reason, message: failureText(state) } };
}

function failure(state, message) {
  const text = typeof message === 'string' && message ? message : 'codex reported an error without a message';
  return setFailure(state, MODEL_UNAVAILABLE.test(text) ? 'model_unavailable' : 'turn_failed', text);
}

/**
 * The first line of text that matches the pattern, trimmed and cut to SANDBOX_LINE_MAX; null when none does.
 * fromMarker: the line is quoted from the sandbox marker on, without the closing quotes of the router line.
 */
function sandboxLine(text, pattern, fromMarker = false) {
  const found = text.split(/\r?\n/).map(l => l.trim()).find(l => pattern.test(l));
  if (!found) return null;
  const cause = fromMarker ? found.slice(found.search(MARKER_AT)).replace(ROUTER_TAIL, '') : found;
  return cause.slice(0, SANDBOX_LINE_MAX);
}

function sandboxMessage(found) {
  const hint = found.includes('helper_sandbox_lock_failed') ? SANDBOX_HINT : 'commands of the model cannot start or write files';
  return `the sandbox of the CLI failed (${found}): ${hint}; check with: agent-task doctor --agent codex --repo <work tree of the task>`;
}

// A command of the model the sandbox refused (live: status "failed", exit_code -1) whose output says why: the round is
// failed/sandbox_setup, and stop asks the worker to end the CLI at once — no command of the round can run.
function sandboxFailure(item, state) {
  if (item.status === 'completed' && item.exit_code === 0) return null;
  const found = typeof item.aggregated_output === 'string' ? sandboxLine(item.aggregated_output, SANDBOX_COMMAND_LINE) : null;
  return found ? { ...setFailure(state, 'sandbox_setup', sandboxMessage(found)), stop: true } : null;
}

function stderrSandbox(stderr_path) {
  try { return sandboxLine(fs.readFileSync(stderr_path, 'utf8'), SANDBOX_STDERR_LINE, true); } catch { return null; /* no stderr.log: nothing to find */ }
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
      if (ev.item?.type === 'command_execution') return sandboxFailure(ev.item, state);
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
 * turn_failed (model_unavailable when it names model_not_found or model_not_in_accessible_catalog); a sandbox failure line in the
 * output of a command or in stderr — sandbox_setup, whatever the exit; another exit or a signal — cli_error (exit codes of a signal stop are unknown, so never
 * terminated); exit 0 without turn.completed — no_result.
 * @param {import('./interface.mjs').FinishContext} ctx @returns {import('./interface.mjs').Outcome}
 */
export function finish({ exit_code, signal, state, stderr_path, round_dir }) {
  const base = { report_text: lastMessage(round_dir) ?? state.final_text ?? null, session_id: state.session_id ?? null,
    usage: state.usage ?? null, context: null };
  if (state.failure) return { ...base, status: 'failed', reason: state.failure_reason, message: failureText(state) };
  const sandbox = stderrSandbox(stderr_path);
  if (sandbox) return { ...base, status: 'failed', reason: 'sandbox_setup', message: sandboxMessage(sandbox) };
  if (signal || exit_code !== 0) return { ...base, status: 'failed', reason: 'cli_error', message: exitText(exit_code, signal, stderr_path) };
  if (!state.turn_completed) return { ...base, status: 'failed', reason: 'no_result', message: null };
  return { ...base, status: 'completed', reason: null, message: null };
}
