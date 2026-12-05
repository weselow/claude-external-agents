// Agent module codex (docs/spec.md, section 13 and appendix А) against a stand-in CLI: test/fake-codex.mjs.
// The real model never runs here: the live run is CEA-7.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as codex from '../plugin/runner/adapters/codex.mjs';
import { loadModels, resolveModel } from '../plugin/runner/lib/agents.mjs';
import { mergeConfig, readJsonFile } from '../plugin/runner/lib/config.mjs';
import { openStore } from '../plugin/runner/lib/store.mjs';
import { NASTY, NASTY_NORMALIZED, REPORT } from './fixtures.mjs';
import { git, pluginCopy, pluginRoot, repoRoot, runCli, tmpDir, tmpRepo } from './helpers.mjs';

const FAKE_CODEX = path.join(repoRoot, 'test', 'fake-codex.mjs');
const SCHEMA = path.join(pluginRoot, 'templates', 'report.schema.json');
const DEFAULTS = readJsonFile(path.join(pluginRoot, 'config', 'config.json'));
const SHIPPED_MODELS = loadModels(path.join(pluginRoot, 'config', 'models.json'));
const THREAD = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const MODEL = 'gpt-6-sol';
const FORBIDDEN = ['--last', '--ephemeral', '--worktree', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
  'danger-full-access', '--approve-for-me', '--dangerously-bypass-hook-trust', '-a', '--ask-for-approval', '-C', '--cd'];

// Events as codex exec --json prints them (appendix А; field sets are preliminary, question 2).
const ev = {
  thread: (id = THREAD) => ({ print: { type: 'thread.started', thread_id: id } }),
  turnStarted: () => ({ print: { type: 'turn.started' } }),
  message: text => ({ print: { type: 'item.completed', item: { id: 'item_9', type: 'agent_message', text } } }),
  completed: (usage = { input_tokens: 120, cached_input_tokens: 100, output_tokens: 30 }) => ({ print: { type: 'turn.completed', usage } }),
  failed: message => ({ print: { type: 'turn.failed', error: { message } } }),
};
const reportJson = (report = REPORT) => JSON.stringify(report);

function withScenario(t, scenario) {
  const file = path.join(tmpDir(t), 'scenario.json');
  fs.writeFileSync(file, JSON.stringify(scenario));
  return file;
}

function launchCtx(t, extra = {}) {
  const round_dir = tmpDir(t);
  const prompt_path = path.join(round_dir, 'prompt.md');
  fs.writeFileSync(prompt_path, 'задача');
  return { kind: 'first', round: 1, task_id: 'CEA-T', prompt_path, prompt_chars: 6, session_id: null, model: MODEL, effort: 'high',
    worktree: round_dir, round_dir, options: {}, settings: { sandbox: 'workspace-write', ignore_user_config: false },
    cli: { script: FAKE_CODEX, version: 'codex-cli 0.160.0' }, env: {}, ...extra };
}

// ---- resolveCli (appendix А, "Скрипт CLI") ----

test('codex resolveCli: CODEX_CLI_PATH first; the version comes from --version', () => {
  const cli = codex.resolveCli({ settings: {}, env: { CODEX_CLI_PATH: FAKE_CODEX, PATH: '' } });
  assert.deepEqual(cli, { script: FAKE_CODEX, version: 'codex-cli 0.160.0' });
});

test('codex resolveCli: a CODEX_CLI_PATH that does not exist is an error naming it, no fallback', t => {
  const missing = path.join(tmpDir(t), 'nope.js');
  assert.throws(() => codex.resolveCli({ settings: {}, env: { CODEX_CLI_PATH: missing } }), e => e.message.includes(missing) && /CODEX_CLI_PATH/.test(e.message));
});

// An npm install: <dir>/codex.cmd whose last line runs node "%dp0%\node_modules\@openai\codex\bin\codex.js".
function npmInstall(t) {
  const dir = tmpDir(t);
  const js = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(js), { recursive: true });
  fs.writeFileSync(js, "console.log('codex-cli 9.9.9');\n");
  const shim = ['@ECHO off', 'GOTO start', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*', ''];
  fs.writeFileSync(path.join(dir, 'codex.cmd'), shim.join('\r\n'));
  return { dir, js };
}

test('codex resolveCli: then codex.cmd in PATH — the codex.js its last line runs', t => {
  const { dir, js } = npmInstall(t);
  const empty = tmpDir(t);
  const cli = codex.resolveCli({ settings: {}, env: { Path: [empty, dir].join(path.delimiter), APPDATA: empty } });
  assert.equal(path.resolve(cli.script), path.resolve(js));
  assert.equal(cli.version, 'codex-cli 9.9.9');
});

test('codex resolveCli: then %APPDATA%\\npm\\node_modules\\@openai\\codex\\bin\\codex.js; nothing found is a clear error', t => {
  const appdata = tmpDir(t);
  const js = path.join(appdata, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(js), { recursive: true });
  fs.writeFileSync(js, "console.log('codex-cli 1.0.0');\n");
  const cli = codex.resolveCli({ settings: {}, env: { PATH: tmpDir(t), APPDATA: appdata } });
  assert.equal(cli.script, js);
  fs.rmSync(js);
  assert.throws(() => codex.resolveCli({ settings: {}, env: { PATH: tmpDir(t), APPDATA: appdata } }), /codex CLI not found.*CODEX_CLI_PATH/s);
});

// ---- doctor, envRules ----

test('codex doctor: version, login status, sandbox setting and report schema', t => {
  const env = { CODEX_CLI_PATH: FAKE_CODEX, AGENT_FAKE_SCENARIO: withScenario(t, {}) };
  const checks = codex.doctor({ settings: { sandbox: 'workspace-write' }, env });
  assert.deepEqual(checks.map(c => [c.name, c.ok]), [['cli', true], ['login', true], ['sandbox', true], ['sandbox_run', true], ['report_schema', true]]);
  assert.match(checks[0].detail, /codex-cli 0\.160\.0/);
  assert.equal(checks[1].detail, 'Logged in using ChatGPT');
});

test('codex doctor: not logged in, a forbidden sandbox, a missing CLI — failed checks, never a throw', t => {
  const env = { CODEX_CLI_PATH: FAKE_CODEX, AGENT_FAKE_SCENARIO: withScenario(t, { login: { text: 'Not logged in', exit: 1 } }) };
  const byName = list => Object.fromEntries(list.map(c => [c.name, c]));
  const bad = byName(codex.doctor({ settings: { sandbox: 'danger-full-access' }, env }));
  assert.equal(bad.login.ok, false);
  assert.match(bad.login.detail, /Not logged in/);
  assert.equal(bad.sandbox.ok, false);
  assert.match(bad.sandbox.detail, /danger-full-access/);
  const none = byName(codex.doctor({ settings: {}, env: { CODEX_CLI_PATH: path.join(tmpDir(t), 'nope.js') } }));
  assert.equal(none.cli.ok, false);
  assert.equal(none.login.ok, false);
  assert.equal(none.sandbox_run.ok, false);
  assert.match(none.sandbox_run.detail, /skipped: no codex CLI/);
});

// CEA-13, check 29: the Windows sandbox of codex is tried without a model: `codex sandbox -- cmd /c exit 0`.
const WINDOWS = { skip: process.platform !== 'win32' && 'the sandbox probe runs on Windows only' };
const LOCK_FAILED = 'windows sandbox failed: helper_sandbox_lock_failed: SetNamedSecurityInfoW failed: 5';
const sandboxCheck = (t, scenario, extraEnv = {}) => codex.doctor({ settings: {}, env: { CODEX_CLI_PATH: FAKE_CODEX, ...extraEnv,
  AGENT_FAKE_SCENARIO: withScenario(t, scenario) } }).find(c => c.name === 'sandbox_run');

test('check 29, codex doctor: sandbox_run runs `sandbox -- cmd /c exit 0` and passes when the command runs', WINDOWS, t => {
  const service_record = path.join(tmpDir(t), 'service.jsonl');
  const check = sandboxCheck(t, { service_record });
  assert.equal(check.ok, true, check.detail);
  const calls = fs.readFileSync(service_record, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(calls.find(a => a[0] === 'sandbox'), ['sandbox', '--', 'cmd', '/c', 'exit', '0']);
});

// R3: without --repo the probe has no write root, so it passes where a round fails (drive M:); it says so.
test('CEA-20, codex doctor: without --repo sandbox_run says the folder of a task is not checked and names --repo', WINDOWS, t => {
  const check = sandboxCheck(t, {});
  assert.equal(check.ok, true, check.detail);
  assert.match(check.detail, /not checked/);
  assert.match(check.detail, /--repo/);
});

test('check 29, codex doctor: a sandbox that cannot start commands fails the check, with the way to repair it', WINDOWS, t => {
  const check = sandboxCheck(t, { sandbox: { text: LOCK_FAILED, exit: 1 } });
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(LOCK_FAILED), check.detail);
  assert.match(check.detail, /\.sandbox-bin/);
  assert.match(check.detail, /Administrators/);
  assert.match(check.detail, /rename/);
});

test('check 29, codex doctor: a hung sandbox probe ends at the limit; the check fails', WINDOWS, t => {
  const check = sandboxCheck(t, { hang: { on: 'sandbox' } }, { CODEX_PROBE_TIMEOUT_MS: '1500' });
  assert.equal(check.ok, false);
  assert.match(check.detail, /no answer within 1500 ms/);
});

test('check 29, codex doctor: elsewhere than on Windows the probe is skipped, and passes', { skip: process.platform === 'win32' && 'checked on the other systems' }, t => {
  const check = sandboxCheck(t, { sandbox: { text: LOCK_FAILED, exit: 1 } });
  assert.equal(check.ok, true);
  assert.match(check.detail, /skipped/);
});

// CEA-20: doctor --repo tries the sandbox on the folder of the task: codex sets a write ACE on it and deny ACEs on its .git
// (for a work tree also on .git/worktrees/<name>). On drive M: the user may not change permissions there (live run 2026-12-04).
const SETUP_FAILED = 'windows sandbox failed: helper_unknown_error: setup refresh had errors';
const repoCheck = (t, scenario, repo, extraEnv = {}) => codex.doctor({ settings: {}, repo, env: { CODEX_CLI_PATH: FAKE_CODEX, ...extraEnv,
  AGENT_FAKE_SCENARIO: withScenario(t, scenario) } }).find(c => c.name === 'sandbox_repo');

test('CEA-20, codex doctor: no repo — no sandbox_repo check', t => {
  const checks = codex.doctor({ settings: {}, env: { CODEX_CLI_PATH: FAKE_CODEX, AGENT_FAKE_SCENARIO: withScenario(t, {}) } });
  assert.equal(checks.some(c => c.name === 'sandbox_repo'), false);
});

test('CEA-20, codex doctor --repo: sandbox_repo writes a file in the sandbox of that folder (workspace profile) and passes', WINDOWS, t => {
  const repo = tmpDir(t);
  const service_record = path.join(tmpDir(t), 'service.jsonl');
  const check = repoCheck(t, { service_record }, repo);
  assert.equal(check.ok, true, check.detail);
  assert.ok(check.detail.includes(repo), check.detail);
  const calls = fs.readFileSync(service_record, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(a => a[0] === 'sandbox');
  const probe = calls.find(a => a.includes('-P'));
  assert.deepEqual(probe.slice(0, 8), ['sandbox', '-P', ':workspace', '-C', repo, '--', 'cmd', '/c']);
  assert.match(probe[8], /^echo ok> \S+ && del \S+$/);
});

// A repository with a work tree of a task in .worktrees/CEA-X, as the orchestrator makes them.
function worktreeRepo(t) {
  const main = tmpRepo(t);
  const repo = path.join(main, '.worktrees', 'CEA-X');
  git(main, 'worktree', 'add', '-q', '-b', 'CEA-X', repo);
  return { main, repo };
}

test('CEA-20, codex doctor --repo: a refused setup names the folders from the sandbox log and the icacls command for the repository root', WINDOWS, t => {
  const { main, repo } = worktreeRepo(t);
  const home = tmpDir(t);
  const gitdir = path.join(main, '.git', 'worktrees', 'CEA-X');
  const log = [`[2026-12-04T19:56:12Z] write ACE grant failed on ${repo}: open ACL target for update`,
    `[2026-12-04T19:56:12Z] deny ACE failed on ${path.join(repo, '.git')}: open deny ACL target for update`,
    `[2026-12-04T19:56:12Z] deny ACE failed on ${gitdir}: open deny ACL target for update (READ_CONTROL | WRITE_DAC): access denied (os error 5)`,
    // The summary line repeats the paths JSON-escaped: they are the same folders, named once.
    `[2026-12-04T19:56:12Z] setup refresh completed with errors: ${JSON.stringify([`write ACE failed on ${repo}: open ACL target for update`])}`];
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1, log } }, repo, { CODEX_HOME: home, USERDOMAIN: 'BOX', USERNAME: 'me' });
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(SETUP_FAILED), check.detail);
  for (const p of [repo, path.join(repo, '.git'), gitdir]) assert.ok(check.detail.includes(p), `${p} in ${check.detail}`);
  assert.equal(check.detail.includes(JSON.stringify(repo).slice(1, -1)), false, 'each folder once, not JSON-escaped again');
  // R2: modify and WRITE_DAC — the right the user lacks — on the root of the repository, not full control.
  assert.ok(check.detail.includes(`icacls "${main}" /grant "BOX\\me:(OI)(CI)(M,WDAC)"`), check.detail);
  assert.match(check.detail, /elevated/);
});

// R1: a round running beside the probe writes its own "ACE failed on" lines to the same log.
test('CEA-20, codex doctor --repo: folders outside the repository (a parallel round) are left out of the list and the command', WINDOWS, t => {
  const { main, repo } = worktreeRepo(t);
  const home = tmpDir(t);
  const drive = path.parse(main).root;
  const foreign = ['Q:\\other\\round', path.join(drive, 'elsewhere', 'b')];
  const log = [`write ACE grant failed on ${foreign[0]}: open ACL target for update`,
    `write ACE grant failed on ${repo}: open ACL target for update`,
    `deny ACE failed on ${foreign[1]}\\.git: open deny ACL target for update`];
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1, log } }, repo, { CODEX_HOME: home, USERDOMAIN: 'BOX', USERNAME: 'me' });
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(repo), check.detail);
  for (const f of foreign) assert.equal(check.detail.includes(f), false, `${f} is not in ${check.detail}`);
  assert.ok(check.detail.includes(`icacls "${main}" /grant "BOX\\me:(OI)(CI)(M,WDAC)"`), check.detail);
});

test('CEA-20, codex doctor --repo: only folders of other rounds in the log — no command with a folder, never "null" or a drive', WINDOWS, t => {
  const { repo } = worktreeRepo(t);
  const home = tmpDir(t);
  const log = ['write ACE grant failed on Q:\\other\\round: open ACL target for update',
    `write ACE grant failed on ${path.join(path.parse(repo).root, 'x')}: open ACL target for update`];
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1, log } }, repo, { CODEX_HOME: home });
  assert.equal(check.ok, false);
  assert.doesNotMatch(check.detail, /other.round/);
  assert.doesNotMatch(check.detail, /icacls "(?:null|[A-Za-z]:\\?)"/);
  assert.match(check.detail, /\.sandbox/, 'points to the log of the sandbox');
});

// R5: the main copy holds its work trees (.worktrees/<name>) and their git dirs (.git/worktrees/<name>): those are not its folders.
test('CEA-20 R5, codex doctor --repo on the main copy: folders of its work trees are left out', WINDOWS, t => {
  const { main, repo } = worktreeRepo(t);
  const home = tmpDir(t);
  const gitdir = path.join(main, '.git', 'worktrees', 'CEA-X');
  const log = [`write ACE grant failed on ${main}: open ACL target for update`,
    `deny ACE failed on ${path.join(main, '.git')}: open deny ACL target for update`,
    `write ACE grant failed on ${repo}: open ACL target for update`,
    `deny ACE failed on ${gitdir}: open deny ACL target for update`];
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1, log } }, main, { CODEX_HOME: home, USERDOMAIN: 'BOX', USERNAME: 'me' });
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(path.join(main, '.git')), check.detail);
  for (const p of [repo, gitdir]) assert.equal(check.detail.includes(p), false, `${p} is not in ${check.detail}`);
  assert.ok(check.detail.includes(`icacls "${main}" /grant "BOX\\me:(OI)(CI)(M,WDAC)"`), check.detail);
});

// R1 (round 2): git names the folder that holds the git dir of a submodule (.git/modules/<name>) or of a work tree of a bare
// repository (<name>.git) in "worktree list": that folder is not foreign, failures on the git dir stay in the list.
test('CEA-26 R1, codex doctor --repo on a work tree of a bare repository: failures on its git dir are named', WINDOWS, t => {
  const bare = path.join(tmpDir(t), 'b.git');
  git(tmpRepo(t), 'clone', '-q', '--bare', '.', bare);
  const repo = path.join(path.dirname(bare), 'bw');
  git(bare, 'worktree', 'add', '-q', repo);
  const gitdir = path.join(bare, 'worktrees', 'bw');
  const log = [`deny ACE failed on ${gitdir}: open deny ACL target for update`];
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1, log } }, repo, { CODEX_HOME: tmpDir(t) });
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(gitdir), check.detail);
});

test('CEA-26 R1, codex doctor --repo on a submodule: failures on its git dir are named', WINDOWS, t => {
  const main = tmpRepo(t);
  git(main, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', tmpRepo(t), 's');
  const repo = path.join(main, 's');
  const gitdir = path.join(main, '.git', 'modules', 's');
  const log = [`deny ACE failed on ${gitdir}: open deny ACL target for update`];
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1, log } }, repo, { CODEX_HOME: tmpDir(t) });
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(gitdir), check.detail);
});

// R4: a folder inside the repository — git gives the common dir relative to it ("../.git"); the root is still found.
test('CEA-20 R4, codex doctor --repo on a subfolder: the root of the repository is the folder of its .git', WINDOWS, t => {
  const { main, repo } = worktreeRepo(t);
  const sub = path.join(main, 'sub');
  fs.mkdirSync(sub);
  const home = tmpDir(t);
  const log = [`write ACE grant failed on ${sub}: open ACL target for update`];
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1, log } }, sub, { CODEX_HOME: home, USERDOMAIN: 'BOX', USERNAME: 'me' });
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(`icacls "${main}" /grant "BOX\\me:(OI)(CI)(M,WDAC)"`), check.detail);
  assert.equal(check.detail.includes(repo), false);
});

test('CEA-20, codex doctor --repo: lines written to the log before the probe are not its failure', WINDOWS, t => {
  const repo = tmpDir(t);
  const home = tmpDir(t);
  const old = path.join(home, '.sandbox', 'sandbox.2026-12-01.log');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, 'write ACE grant failed on Q:\\old\\place: open ACL target for update\n');
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1 } }, repo, { CODEX_HOME: home });
  assert.equal(check.ok, false);
  assert.doesNotMatch(check.detail, /old.place/);
  assert.match(check.detail, /\.sandbox/, 'points to the log of the sandbox');
});

test('CEA-20, codex doctor --repo: a folder that does not exist fails the check without a probe', t => {
  const repo = path.join(tmpDir(t), 'nope');
  const service_record = path.join(tmpDir(t), 'service.jsonl');
  const check = repoCheck(t, { service_record }, repo);
  assert.equal(check.ok, false);
  assert.ok(check.detail.includes(repo), check.detail);
  const calls = fs.existsSync(service_record) ? fs.readFileSync(service_record, 'utf8') : '';
  assert.doesNotMatch(calls, /":workspace"/);
});

test('CEA-20, codex doctor --repo: elsewhere than on Windows the probe is skipped, and passes', { skip: process.platform === 'win32' && 'checked on the other systems' }, t => {
  const check = repoCheck(t, { sandbox: { text: SETUP_FAILED, exit: 1 } }, tmpDir(t));
  assert.equal(check.ok, true);
  assert.match(check.detail, /skipped/);
});

// A hung service call (--version, login status) ends at the limit instead of holding doctor or a round.
function hangs(t, on) {
  const env = { CODEX_CLI_PATH: FAKE_CODEX, CODEX_PROBE_TIMEOUT_MS: '1500', AGENT_FAKE_SCENARIO: withScenario(t, { hang: { on } }) };
  const started = Date.now();
  const result = on === 'version' ? codex.resolveCli({ env }) : codex.doctor({ env });
  assert.ok(Date.now() - started < 15_000, 'the limit ends the call');
  return result;
}

test('codex resolveCli: a hung --version ends at the limit; the version is unknown', t => {
  assert.equal(hangs(t, 'version').version, null);
});

test('codex doctor: a hung login status ends at the limit; the check fails', t => {
  const login = hangs(t, 'login').find(c => c.name === 'login');
  assert.equal(login.ok, false);
  assert.match(login.detail, /no answer within 1500 ms/);
});

test('codex doctor: an API-key login shows no part of the key', t => {
  const env = { CODEX_CLI_PATH: FAKE_CODEX, AGENT_FAKE_SCENARIO: withScenario(t, { login: { text: 'Logged in using an API key - sk-proj-***ABCDE', exit: 0 } }) };
  const login = codex.doctor({ settings: {}, env }).find(c => c.name === 'login');
  assert.equal(login.ok, true);
  assert.equal(login.detail, 'Logged in using an API key');
});

test('codex envRules: common rules only; CODEX_HOME is inherited', () => {
  assert.deepEqual(codex.envRules({ settings: {}, env: {} }), { strip: [], set: {} });
});

// ---- prepareLaunch (appendix А, "Раунд 1", "Доработка", "Запрещено") ----

test('codex prepareLaunch: round 1 — exec --json, sandbox, model, effort, schema, -o, prompt on stdin', t => {
  const ctx = launchCtx(t);
  const plan = codex.prepareLaunch(ctx);
  const last = path.join(ctx.round_dir, 'last-message.txt');
  assert.deepEqual(plan.args, ['exec', '--json', '--sandbox', 'workspace-write', '-m', MODEL, '-c', 'model_reasoning_effort="high"',
    '--output-schema', SCHEMA, '-o', last, '-']);
  assert.equal(plan.stdin, 'prompt');
  assert.deepEqual(plan.env, {});
  assert.deepEqual(plan.cleanup, []);
  assert.ok(fs.existsSync(SCHEMA), 'the schema the CLI gets exists');
});

test('codex prepareLaunch: revise — exec --sandbox … resume … <session_id> -, model and effort again, sandbox_mode too', t => {
  const ctx = launchCtx(t, { kind: 'revise', round: 2, session_id: THREAD, effort: 'xhigh', settings: { sandbox: 'read-only' } });
  const plan = codex.prepareLaunch(ctx);
  assert.deepEqual(plan.args, ['exec', '--sandbox', 'read-only', 'resume', '--json', '-m', MODEL, '-c', 'model_reasoning_effort="xhigh"',
    '-c', 'sandbox_mode="read-only"', '--output-schema', SCHEMA, '-o', path.join(ctx.round_dir, 'last-message.txt'), THREAD, '-']);
  assert.equal(plan.stdin, 'prompt');
});

test('codex prepareLaunch: R2 — the files the module makes or lists stay in the round directory', t => {
  const ctx = launchCtx(t);
  const plan = codex.prepareLaunch(ctx);
  const files = [...plan.cleanup, plan.args[plan.args.indexOf('-o') + 1]];
  for (const f of files) assert.equal(path.relative(ctx.round_dir, f).startsWith('..'), false, f);
});

test('codex prepareLaunch: new_session starts a new session, as round 1', t => {
  const plan = codex.prepareLaunch(launchCtx(t, { kind: 'new_session', round: 3 }));
  assert.equal(plan.args[1], '--json');
  assert.equal(plan.args.includes('resume'), false);
});

test('codex prepareLaunch: ignore_user_config adds --ignore-user-config in both forms; no effort, no -c for it', t => {
  const settings = { sandbox: 'workspace-write', ignore_user_config: true };
  const first = codex.prepareLaunch(launchCtx(t, { settings, effort: null })).args;
  assert.ok(first.includes('--ignore-user-config'));
  assert.equal(first.some(a => a.startsWith('model_reasoning_effort')), false);
  const revise = codex.prepareLaunch(launchCtx(t, { settings, kind: 'revise', session_id: THREAD })).args;
  assert.ok(revise.indexOf('--ignore-user-config') > revise.indexOf('resume'));
  assert.deepEqual(revise.slice(-2), [THREAD, '-']);
  const plain = codex.prepareLaunch(launchCtx(t, { settings: {} })).args;
  assert.equal(plain.includes('--ignore-user-config'), false, 'default false');
  assert.deepEqual(plain.slice(2, 4), ['--sandbox', 'workspace-write'], 'default sandbox');
});

test('codex prepareLaunch: danger-full-access and unknown sandboxes are refused; forbidden keys never appear', t => {
  for (const sandbox of ['danger-full-access', 'full', '']) {
    assert.throws(() => codex.prepareLaunch(launchCtx(t, { settings: { sandbox } })), /sandbox/);
  }
  for (const kind of ['first', 'revise', 'new_session']) {
    for (const settings of [{}, { sandbox: 'read-only', ignore_user_config: true }]) {
      const args = codex.prepareLaunch(launchCtx(t, { kind, settings, session_id: kind === 'revise' ? THREAD : null })).args;
      for (const key of FORBIDDEN) assert.equal(args.includes(key), false, `${kind}: ${key}`);
    }
  }
});

test('codex checkArgs: every forbidden key is refused, including the approval and hook-trust bypasses of codex 0.160.0', () => {
  const refused = ['--last', '--ephemeral', '--worktree', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox',
    'danger-full-access', '--approve-for-me', '--dangerously-bypass-hook-trust'];
  for (const key of refused) {
    assert.throws(() => codex.checkArgs(['exec', key, '-']), e => e.message.includes(key), key);
  }
  assert.doesNotThrow(() => codex.checkArgs(['exec', '--json', '--sandbox', 'workspace-write', '-']));
});

test('codex prepareLaunch: a session id that would read as a key, or none at all, is refused', t => {
  for (const session_id of ['--last', '-', '', null]) {
    assert.throws(() => codex.prepareLaunch(launchCtx(t, { kind: 'revise', session_id })), /session/);
  }
});

test('codex prepareLaunch: a stale last-message.txt in the round directory is removed', t => {
  const ctx = launchCtx(t);
  fs.writeFileSync(path.join(ctx.round_dir, 'last-message.txt'), 'old');
  codex.prepareLaunch(ctx);
  assert.equal(fs.existsSync(path.join(ctx.round_dir, 'last-message.txt')), false);
});

// ---- parseLine and finish (appendix А, "Номер сессии", "Исходы", "Расход") ----

const line = step => JSON.stringify(step.print);

test('codex parseLine: thread.started gives the session, turn.completed the usage, agent_message the final text', () => {
  const state = {};
  assert.deepEqual(codex.parseLine(line(ev.thread()), state), { session_id: THREAD });
  assert.equal(codex.parseLine(line(ev.turnStarted()), state), null);
  assert.deepEqual(codex.parseLine(line(ev.message('итог')), state), { final_text: 'итог' });
  assert.deepEqual(codex.parseLine(line(ev.completed()), state), { usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 100 } });
  assert.equal(state.session_id, THREAD);
  assert.equal(state.turn_completed, true);
  assert.deepEqual(codex.parseLine(line(ev.thread('another')), state), { session_id: 'another' }, 'reported as seen; the worker keeps the first');
  assert.equal(state.session_id, THREAD, 'the first thread.started is the session');
});

test('codex parseLine: turn.failed and an error event are a failed outcome; unknown events and non-JSON are skipped', () => {
  const state = {};
  assert.deepEqual(codex.parseLine(line(ev.failed('quota exceeded')), state), { outcome: { status: 'failed', reason: 'turn_failed', message: 'quota exceeded' } });
  assert.deepEqual(codex.parseLine(JSON.stringify({ type: 'error', message: 'stream lost' }), {}), { outcome: { status: 'failed', reason: 'turn_failed', message: 'stream lost' } });
  for (const l of ['not json', '[]', 'null', JSON.stringify({ type: 'item.started', item: { type: 'command_execution' } }), JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'x' } })]) {
    assert.equal(codex.parseLine(l, {}), null, l);
  }
});

// CEA-13, check 26 (live run 2026-12-04): the model of the config was not available for the account.
const NOT_FOUND = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', code: 'model_not_found',
  message: 'The model \x60gpt-6.2-sol\x60 does not exist or you do not have access to it.' } });
const NOT_IN_CATALOG = 'unexpected status 400 Bad Request: {"detail":"The \'gpt-6.2-sol\' model is not supported when using Codex with a ChatGPT account.",'
  + '"code":"model_not_in_accessible_catalog"}';

test('check 26, codex parseLine: model_not_found and model_not_in_accessible_catalog are model_unavailable, with a hint', () => {
  for (const [type, body] of [['error', { message: NOT_FOUND }], ['error', { message: NOT_IN_CATALOG }], ['turn.failed', { error: { message: NOT_FOUND } }]]) {
    const { outcome } = codex.parseLine(JSON.stringify({ type, ...body }), {});
    assert.deepEqual([outcome.status, outcome.reason], ['failed', 'model_unavailable'], type);
    assert.ok(outcome.message.includes('model_'), 'the CLI text stays: ' + outcome.message);
    assert.match(outcome.message, /models list --agent codex/);
    assert.match(outcome.message, /--model/);
  }
});

test('check 26, codex finish: model_unavailable whatever the exit code; any other error stays turn_failed', t => {
  for (const exit_code of [0, 1]) {
    const o = finishWith(t, { lines: [ev.thread(), { print: { type: 'error', message: NOT_FOUND } }, { print: { type: 'turn.failed', error: { message: NOT_FOUND } } }], exit_code });
    assert.deepEqual([o.status, o.reason, o.session_id], ['failed', 'model_unavailable', THREAD]);
    assert.ok(o.message.includes('does not exist or you do not have access'));
    assert.equal(o.message.split('models list').length, 2, 'the hint once, not once per event');
  }
  const other = finishWith(t, { lines: [ev.thread(), ev.failed('model overloaded, try later')] });
  assert.equal(other.reason, 'turn_failed');
  assert.equal(other.message, 'model overloaded, try later');
});

// CEA-13, check 28: ~/.codex/.sandbox-bin owned by Administrators, no command of the model starts (live run 2026-12-04).
// CEA-19 R4: aggregated_output as the live CLI wrote it (LIVE-CODEX-2/r1, the user name replaced).
const LIVE_LOCK = 'Failed to create unified exec process: helper_sandbox_lock_failed: lock sandbox bin dir C:\\Users\\u\\.codex\\.sandbox-bin failed: '
  + 'SetNamedSecurityInfoW sandbox dir failed: 5';
// zap-13/r1 and zap-13c/r1.
const LIVE_REFRESH = 'Failed to create unified exec process: helper_unknown_error: setup refresh had errors';
const lockFailed = (item = {}) => ({ print: { type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'pwsh -c ls', exit_code: -1,
  aggregated_output: LIVE_LOCK, status: 'failed', ...item } } });

// CEA-19: the lines by which the sandbox of the CLI says it cannot start or write (live run of docs-rentgen 2026-12-04).
// CEA-19 R1: only the form the CLI writes them in, at the start of a line of a command the sandbox did not run.
const SANDBOX_LINES = [LIVE_LOCK, LIVE_REFRESH, 'helper_sandbox_lock_failed: SetNamedSecurityInfoW failed: 5', 'helper_unknown_error: setup refresh had errors',
  'setup refresh had errors', 'Failed to write file M:\\repos\\x\\.worktrees\\bd-1\\.codex-tool-probe'];

test('check 28, codex parseLine: each sandbox failure line in the output of a command fails the round as sandbox_setup, with the doctor hint', () => {
  for (const text of SANDBOX_LINES) {
    const state = {};
    const first = codex.parseLine(line(lockFailed({ aggregated_output: text })), state);
    assert.deepEqual([first.outcome.status, first.outcome.reason], ['failed', 'sandbox_setup'], text);
    assert.ok(first.outcome.message.includes(text), text);
    assert.match(first.outcome.message, /doctor --agent codex/);
    codex.parseLine(line(ev.failed('turn ended')), state);
    assert.equal(state.failure_reason, 'sandbox_setup', 'a plainer error after it does not overwrite it');
  }
  const state = {};
  codex.parseLine(line(lockFailed()), state);
  assert.match(codex.parseLine(line(lockFailed()), state)?.outcome?.message ?? '', /\.sandbox-bin/, 'the lock failure keeps the hint about the directory');
});

test('CEA-19 R3, codex parseLine: a sandbox failure asks the worker to stop the CLI; other failures do not', () => {
  assert.equal(codex.parseLine(line(lockFailed()), {}).stop, true);
  assert.equal(codex.parseLine(line(ev.failed('model overloaded')), {}).stop, undefined);
});

// CEA-19 R1: real output that holds the same words — reading the module or its tests, a test log — is no sandbox failure.
const OWN_SOURCES = [fs.readFileSync(path.join(pluginRoot, 'runner', 'adapters', 'codex.mjs'), 'utf8'),
  fs.readFileSync(path.join(repoRoot, 'test', 'codex.test.mjs'), 'utf8')];
const LOOKALIKES = [...OWN_SOURCES,
  'plugin/runner/adapters/codex.mjs:34:const SANDBOX_FAILURES = [\'helper_sandbox_lock_failed\', \'setup refresh had errors\']',
  '# logger: Failed to write file cache.json (EACCES), retrying\nok 12 - cache',
  'Failed to write file cache.json (EACCES)'];

test('CEA-19 R1, codex parseLine: the words of a sandbox failure in real output of a command are no failure', () => {
  for (const aggregated_output of LOOKALIKES) {
    for (const item of [{ exit_code: 0, status: 'completed' }, { exit_code: 1, status: 'failed' }]) {
      const state = {};
      assert.equal(codex.parseLine(line(lockFailed({ command: 'cat plugin/runner/adapters/codex.mjs', aggregated_output, ...item })), state), null,
        `${item.status}: ${aggregated_output.slice(0, 80)}`);
      assert.equal(state.failure, undefined);
    }
  }
  const ran = lockFailed({ exit_code: 0, status: 'completed' });
  assert.equal(codex.parseLine(line(ran), {}), null, 'a command that ran is not refused by the sandbox, whatever it printed');
});

// CEA-19 R4, R5: stderr.log as the live CLI wrote it — the router line of a refused command (LIVE-CODEX-2/r1, zap-13/r1), and the
// output of the probe write after "Output:" (zap-13/r1).
const routerLine = text => `2026-12-04T19:04:25.556833Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: `
  + `"Rejected(\\"${text}\\")" }`;
const STDERR_SANDBOX = [routerLine(LIVE_LOCK), routerLine(LIVE_REFRESH),
  '2026-12-04T19:04:46.512839Z ERROR codex_core::tools::router: error=Exit code: 1\nWall time: 1.8 seconds\nOutput:\n'
  + 'Failed to write file M:\\repos\\x\\.worktrees\\bd-1\\.codex-tool-probe\n'];

test('check 28, codex finish: a sandbox failure line in stderr is failed/sandbox_setup even at exit 0', t => {
  for (const text of STDERR_SANDBOX) {
    const o = finishWith(t, { lines: [ev.thread(), ev.message(reportJson()), ev.completed()], stderr: `${text}\n` });
    assert.deepEqual([o.status, o.reason], ['failed', 'sandbox_setup'], text);
    assert.match(o.message, /doctor --agent codex/);
  }
  const plain = finishWith(t, { lines: [ev.thread(), ev.message(reportJson()), ev.completed()], stderr: 'warn: Failed to write file cache.json\n' });
  assert.equal(plain.status, 'completed', 'a write failure of another file is no sandbox failure');
});

// CEA-19 R6: the router line starts with a time stamp and the refused command; cut to 300 characters it lost the cause,
// so the message quotes the line from the marker on.
test('CEA-19 R6, codex finish: a router line in stderr is quoted from the sandbox marker, its tail kept', t => {
  const o = finishWith(t, { lines: [ev.thread(), ev.message(reportJson()), ev.completed()], stderr: `${routerLine(LIVE_LOCK)}\n` });
  assert.equal(o.reason, 'sandbox_setup');
  assert.ok(o.message.includes(`(${LIVE_LOCK.slice(LIVE_LOCK.indexOf('helper_'))})`), o.message);
  assert.doesNotMatch(o.message, /codex_core|2026-12-04T|Rejected/);
});

// CEA-19 R5: a failed apply_patch quotes the lines of the patched file in stderr (zap-13d/r1, the text of codex.exe).
test('CEA-19 R5, codex finish: stderr quoting the lines of a patched file with the same words is no sandbox failure', t => {
  const quote = '2026-12-04T19:15:06.775913Z ERROR codex_core::tools::router: error=apply_patch verification failed: Failed to find expected lines in '
    + 'M:\\repos\\x\\plugin\\runner\\adapters\\codex.mjs:\n';
  const quoted = [...OWN_SOURCES, '// error code, "setup refresh had errors", or the failed write',
    `  '${LIVE_REFRESH}',`, `const x = '${routerLine(LIVE_LOCK)}';`];
  for (const lines of quoted) {
    const o = finishWith(t, { lines: [ev.thread(), ev.message(reportJson()), ev.completed()], stderr: quote + lines + '\n' });
    assert.equal(o.status, 'completed', lines.slice(0, 80));
  }
});

test('check 28, codex parseLine: the same words in a command line or in the model\'s own text are no warning', () => {
  assert.equal(codex.parseLine(line(lockFailed({ command: 'rg helper_sandbox_lock_failed src', aggregated_output: 'ok' })), {}), null);
  const said = codex.parseLine(line(ev.message('Нашёл helper_sandbox_lock_failed в журнале')), {});
  assert.deepEqual(said, { final_text: 'Нашёл helper_sandbox_lock_failed в журнале' });
});

function finishWith(t, { lines = [], exit_code = 0, signal = null, stderr = '', lastMessage } = {}) {
  const round_dir = tmpDir(t);
  const stderr_path = path.join(round_dir, 'stderr.log');
  fs.writeFileSync(stderr_path, stderr);
  if (lastMessage !== undefined) fs.writeFileSync(path.join(round_dir, 'last-message.txt'), lastMessage);
  const state = {};
  for (const step of lines) codex.parseLine(line(step), state);
  return codex.finish({ exit_code, signal, state, stderr_path, round_dir, worktree: round_dir });
}

test('codex finish: exit 0 with turn.completed is completed; the report is the -o file, usage from turn.completed', t => {
  const o = finishWith(t, { lines: [ev.thread(), ev.message('ignored'), ev.completed()], lastMessage: '\uFEFF' + reportJson() });
  assert.deepEqual(o, { status: 'completed', reason: null, message: null, report_text: reportJson(), session_id: THREAD,
    usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 100 }, context: null });
});

test('codex finish: without the -o file the last agent_message is the report', t => {
  const o = finishWith(t, { lines: [ev.thread(), ev.message('из события'), ev.completed()] });
  assert.equal(o.status, 'completed');
  assert.equal(o.report_text, 'из события');
});

test('codex finish: turn.failed is failed/turn_failed with its text, whatever the exit code', t => {
  for (const exit_code of [0, 1]) {
    const o = finishWith(t, { lines: [ev.thread(), ev.failed('model overloaded')], exit_code, stderr: 'boom' });
    assert.deepEqual([o.status, o.reason, o.message, o.session_id], ['failed', 'turn_failed', 'model overloaded', THREAD]);
  }
});

test('codex finish: a non-zero exit is failed/cli_error with the stderr tail; a signal too, never terminated', t => {
  const o = finishWith(t, { lines: [ev.thread()], exit_code: 1, stderr: 'x'.repeat(5000) + 'Error: sandbox setup failed' });
  assert.deepEqual([o.status, o.reason], ['failed', 'cli_error']);
  assert.ok(o.message.endsWith('Error: sandbox setup failed'));
  assert.ok(o.message.length <= 2000);
  assert.equal(o.session_id, THREAD);
  const killed = finishWith(t, { exit_code: null, signal: 'SIGTERM' });
  assert.deepEqual([killed.status, killed.reason], ['failed', 'cli_error']);
  assert.match(killed.message, /SIGTERM/);
  const quiet = finishWith(t, { exit_code: 143 });
  assert.equal(quiet.status, 'failed', 'codes of a signal stop are not known: no terminated');
  assert.match(quiet.message, /143/);
});

test('codex finish: exit 0 without turn.completed is failed/no_result', t => {
  const o = finishWith(t, { lines: [ev.thread(), ev.turnStarted()], lastMessage: reportJson() });
  assert.deepEqual([o.status, o.reason], ['failed', 'no_result']);
  assert.equal(o.report_text, reportJson(), 'what the CLI left is still kept');
});

// ---- through the worker: checks 1 and 9 ----

/** A task of agent codex in the store; its worktree is a temp repository; the CLI is fake-codex.mjs. */
function setup(t, { statement = NASTY, config = DEFAULTS } = {}) {
  const handles = [];
  t.after(() => handles.forEach(h => h.close()));
  const plugin = pluginCopy(t, { config });
  const repo = tmpRepo(t);
  const dir = tmpDir(t);
  const state = path.join(dir, 'state');
  const files = { scenario: path.join(dir, 'scenario.json'), record: path.join(dir, 'record.jsonl') };
  const store = openStore(state);
  handles.push(store);
  store.createTask({ task_id: 'CEA-C', request_id: 'req-1', agent: 'codex', repo, base_ref: 'master', base_sha: git(repo, 'rev-parse', 'HEAD'),
    branch: 'master', worktree: repo, model: MODEL, effort: 'high', title: 'Задача для Codex', timeout_sec: 60, max_rounds: 5,
    setup: null, verify: [], options: {} });
  const taskDir = path.join(state, 'tasks', 'CEA-C');
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'statement.md'), statement);
  const env = { AGENT_TASK_STATE_DIR: state, AGENT_FAKE_SCENARIO: files.scenario, CODEX_CLI_PATH: FAKE_CODEX };
  const roundDir = n => path.join(taskDir, `r${n}`);
  return {
    repo, roundDir, store,
    scenario: steps => fs.writeFileSync(files.scenario, JSON.stringify({ record: files.record, steps })),
    open(kind = 'first', remarks) {
      const last = store.lastRound('CEA-C')?.round ?? 0;
      const { round } = store.openRound('CEA-C', { request_id: `req-r${last + 1}`, kind, after_round: last });
      if (remarks !== undefined) {
        fs.mkdirSync(roundDir(round.round), { recursive: true });
        fs.writeFileSync(path.join(roundDir(round.round), 'remarks.md'), remarks);
      }
      return round.round;
    },
    worker: n => runCli(['worker', '--task', 'CEA-C', '--round', String(n)], { entry: plugin.entry, env }),
    records: () => fs.readFileSync(files.record, 'utf8').trim().split('\n').map(l => JSON.parse(l)),
    result: n => JSON.parse(fs.readFileSync(path.join(roundDir(n), 'result.json'), 'utf8')),
    prompt: n => fs.readFileSync(path.join(roundDir(n), 'prompt.md'), 'utf8'),
  };
}

test('codex check 1 and check 9: statement and remarks reach codex on stdin untouched; revise resumes the same session', t => {
  const s = setup(t);
  const revised = { ...REPORT, summary: 'доработано', remarks_addressed: [{ item: 'замечание', resolution: 'исправлено' }] };
  s.scenario([ev.thread(), ev.turnStarted(), { write: { path: 'one.txt', content: '1' } }, ev.message(reportJson()),
    { last_message: reportJson() }, ev.completed()]);
  const r1 = s.worker(s.open());
  assert.equal(r1.json.status, 'completed', r1.stdout + r1.stderr);
  s.scenario([ev.thread(), { write: { path: 'two.txt', content: '2' } }, { last_message: reportJson(revised) }, ev.completed()]);
  const r2 = s.worker(s.open('revise', NASTY));
  assert.equal(r2.json.status, 'completed', r2.stdout + r2.stderr);

  const [first, second] = s.records();
  for (const [rec, n] of [[first, 1], [second, 2]]) {
    assert.equal(rec.stdin, s.prompt(n), `round ${n}: prompt.md byte for byte on stdin`);
    assert.ok(s.prompt(n).includes(NASTY_NORMALIZED), `check 1, round ${n}: only BOM and CRLF changed`);
    assert.equal(rec.argv.at(-1), '-', 'the prompt is never an argument as well');
    assert.equal(path.resolve(rec.cwd), path.resolve(s.repo), 'cwd is the worktree; no -C');
    assert.equal(Object.keys(rec.env).some(k => /^claude/i.test(k)), false);
  }
  assert.ok(s.prompt(2).includes('Итоговое сообщение — один JSON-объект по схеме'), 'report instructions of the module are in the prompt');
  assert.equal(first.argv[1], '--json');
  assert.deepEqual(second.argv.slice(0, 4), ['exec', '--sandbox', 'workspace-write', 'resume']);
  assert.deepEqual(second.argv.slice(-2), [THREAD, '-'], 'check 9: the CLI got the key to continue the session');

  const [res1, res2] = [s.result(1), s.result(2)];
  assert.equal(res1.session_id, THREAD);
  assert.equal(res2.session_id, THREAD, 'check 9: same session');
  assert.equal(s.store.getRound('CEA-C', 2).session_id, THREAD);
  assert.deepEqual(res1.report.json, REPORT);
  assert.deepEqual(res2.report.json, revised, 'check 9: the report is updated');
  assert.equal(fs.readFileSync(res2.report.md_path, 'utf8'), reportJson(revised));
  assert.deepEqual(res2.usage, { input_tokens: 120, output_tokens: 30, cached_input_tokens: 100 });
  assert.equal(res2.actual_model, null);
  assert.ok(res2.warnings.some(w => w.code === 'model_unverified'), 'question 3: the model is not reported');
  assert.equal(res2.warnings.some(w => w.code === 'report_format'), false);

  const roundPatch = fs.readFileSync(path.join(s.roundDir(2), 'diff.round.patch'), 'utf8');
  const fullPatch = fs.readFileSync(path.join(s.roundDir(2), 'diff.full.patch'), 'utf8');
  assert.match(roundPatch, /two\.txt/, 'check 9: diff.round.patch is updated');
  assert.doesNotMatch(roundPatch, /one\.txt/);
  assert.match(fullPatch, /one\.txt/);
  assert.match(fullPatch, /two\.txt/, 'check 9: diff.full.patch is updated');
  assert.ok(fs.existsSync(path.join(s.roundDir(2), 'last-message.txt')), 'the -o file stays in the round directory');
});

test('codex through the worker: turn.failed and a failing CLI end the round as failed with the reason', t => {
  const s = setup(t, { statement: 'x' });
  s.scenario([ev.thread(), ev.failed('usage limit reached'), { exit: 1 }]);
  s.worker(s.open());
  const res = s.result(1);
  assert.deepEqual([res.status, res.reason, res.message, res.session_id], ['failed', 'turn_failed', 'usage limit reached', THREAD]);
  s.scenario([{ stderr: 'error: unexpected argument' }, { exit: 2 }]);
  s.worker(s.open('new_session', 'r'));
  assert.deepEqual([s.result(2).reason, s.result(2).exit_code], ['cli_error', 2]);
  assert.match(s.result(2).message, /unexpected argument/);
});

test('check 26 through the worker: an unavailable model ends the round as failed/model_unavailable with the hint', t => {
  const s = setup(t, { statement: 'x' });
  s.scenario([ev.thread(), { print: { type: 'error', message: NOT_FOUND } }, ev.failed(NOT_FOUND), { exit: 1 }]);
  s.worker(s.open());
  const res = s.result(1);
  assert.deepEqual([res.status, res.reason, res.session_id], ['failed', 'model_unavailable', THREAD]);
  assert.match(res.message, /models list --agent codex/);
  assert.equal(s.store.getRound('CEA-C', 1).reason, 'model_unavailable');
});

test('check 28 through the worker: a broken sandbox fails the round as sandbox_setup, though the CLI completed the turn', t => {
  const s = setup(t, { statement: 'x' });
  s.scenario([ev.thread(), lockFailed(), ev.message(reportJson(REPORT)), { last_message: reportJson() }, ev.completed()]);
  s.worker(s.open());
  const res = s.result(1);
  assert.deepEqual([res.status, res.reason], ['failed', 'sandbox_setup']);
  assert.match(res.message, /doctor --agent codex/);
  assert.equal(s.store.getRound('CEA-C', 1).reason, 'sandbox_setup');
});

test('CEA-19 R3 through the worker: the CLI is stopped at the first sandbox failure, not at the end of the turn', t => {
  const s = setup(t, { statement: 'x' });
  // Not stopped, the CLI would sleep past the task limit (60 s): the round would be timeout, and late.txt would appear.
  s.scenario([ev.thread(), lockFailed(), { sleep: 90000 }, { write: { path: 'late.txt', content: '1' } }, ev.message(reportJson(REPORT)), ev.completed()]);
  s.worker(s.open());
  const res = s.result(1);
  assert.deepEqual([res.status, res.reason], ['failed', 'sandbox_setup']);
  assert.match(res.message, /doctor --agent codex/);
  assert.equal(fs.existsSync(path.join(s.repo, 'late.txt')), false, 'the rest of the turn never ran');
  assert.match(fs.readFileSync(res.paths.runner_log, 'utf8'), /cli\.stop.*sandbox_setup/);
});

// CEA-19 R2: a read-only sandbox changes no file by design; an empty diff there is no warning.
const withSandbox = sandbox => ({ ...DEFAULTS, agents: { ...DEFAULTS.agents, codex: { ...DEFAULTS.agents?.codex, sandbox } } });
for (const [sandbox, expected] of [['read-only', 0], ['workspace-write', 1]]) {
  test(`CEA-19 R2 through the worker: an empty diff in the ${sandbox} sandbox gives ${expected} no_changes`, t => {
    const s = setup(t, { statement: 'x', config: withSandbox(sandbox) });
    s.scenario([ev.thread(), ev.message(reportJson(REPORT)), { last_message: reportJson() }, ev.completed()]);
    s.worker(s.open());
    const res = s.result(1);
    assert.equal(res.status, 'completed', res.message);
    assert.equal(res.warnings.filter(w => w.code === 'no_changes').length, expected, JSON.stringify(res.warnings));
  });
}

test('CEA-19 R2, codex prepareLaunch: read_only is true only in the read-only sandbox', t => {
  assert.equal(codex.prepareLaunch(launchCtx(t, { settings: { sandbox: 'read-only' } })).read_only, true);
  assert.equal(codex.prepareLaunch(launchCtx(t, {})).read_only, false);
});

// ---- check 20 with the shipped config/models.json ----

test('codex models: the shipped section resolves; levels from codex models_cache', () => {
  const section = SHIPPED_MODELS.codex;
  assert.ok(section.models.length > 0);
  for (const m of section.models) {
    assert.ok(m.reasoning_levels.includes(m.default_level), m.id);
    assert.equal(m.reasoning_levels.includes('minimal'), false, m.id);
  }
  assert.equal(resolveModel(SHIPPED_MODELS, 'codex', { model: 'gpt-6-sol', effort: 'xhigh' }).model, 'gpt-6-sol');
});

// CEA-13: gpt-6.2-sol answered model_not_found on a ChatGPT account; the live run of 2026-12-04 verified gpt-6-sol.
test('codex models: the default is gpt-6-sol (verified live), gpt-6.1-sol is enabled unverified, gpt-6.2-sol is off with a note', () => {
  const byId = Object.fromEntries(SHIPPED_MODELS.codex.models.map(m => [m.id, m]));
  assert.equal(SHIPPED_MODELS.codex.default, 'gpt-6-sol');
  assert.deepEqual(resolveModel(SHIPPED_MODELS, 'codex', {}), { model: 'gpt-6-sol', effort: 'high' });
  assert.match(byId['gpt-6-sol'].verified, /^2026-12-04/);
  assert.deepEqual([byId['gpt-6.1-sol'].enabled, byId['gpt-6.1-sol'].verified], [true, false]);
  assert.equal(byId['gpt-6.2-sol'].enabled, false);
  assert.match(byId['gpt-6.2-sol'].note, /model_not_found/);
  assert.deepEqual(resolveModel(SHIPPED_MODELS, 'codex', { model: 'gpt-6.1-sol' }), { model: 'gpt-6.1-sol', effort: 'high' });
  assert.throws(() => resolveModel(SHIPPED_MODELS, 'codex', { model: 'gpt-6.2-sol' }), e => e.code === 'bad_args' && /disabled/.test(e.message));
  assert.equal(resolveModel(SHIPPED_MODELS, 'codex', { model: 'sol' }).model, 'gpt-6-sol', 'the short name belongs to the model that works');
});

function submitCodex(t, args, models) {
  const plugin = pluginCopy(t, models ? { models } : {});
  const repo = tmpRepo(t);
  const dir = tmpDir(t);
  const statement = path.join(dir, 'statement.md');
  fs.writeFileSync(statement, 'Задача\n');
  const state = path.join(dir, 'state');
  const before = git(repo, 'branch', '--list') + git(repo, 'worktree', 'list');
  const r = runCli(['submit', '--agent', 'codex', '--repo', repo, '--base', 'master', '--statement', statement, '--request-id', 'r1', ...args],
    { entry: plugin.entry, env: { AGENT_TASK_STATE_DIR: state } });
  return { r, created: fs.existsSync(state), changed: before !== git(repo, 'branch', '--list') + git(repo, 'worktree', 'list') };
}

const disabled = mergeConfig(SHIPPED_MODELS, {});
disabled.codex = { ...SHIPPED_MODELS.codex, models: [...SHIPPED_MODELS.codex.models, { id: 'gpt-old', aliases: [], reasoning_levels: ['low'], default_level: 'low', enabled: false, verified: false }] };

for (const [name, args, code, models] of [
  ['unknown model', ['--model', 'gpt-nope'], 'unknown_model'],
  ['disabled model', ['--model', 'gpt-old'], 'bad_args', disabled],
  ['wrong effort', ['--effort', 'minimal'], 'bad_args'],
  ['--disallow', ['--disallow', 'Bash'], 'unsupported_option'],
]) {
  test(`codex check 20: ${name} — ${code}, exit 2, nothing created`, t => {
    const { r, created, changed } = submitCodex(t, args, models);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.equal(r.json.error.code, code);
    assert.equal(created, false, 'no state root');
    assert.equal(changed, false, 'no branch, no worktree');
  });
}
