// Agent module glm (docs/spec.md, section 13 and appendix Б) against a stand-in CLI: test/fake-zcode.mjs.
// The real model never runs here: the live run is CEA-7. Checks of section 14 for glm: 1, 2, 9, 11, 20, 22.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as glm from '../plugin/runner/adapters/glm.mjs';
import { windowsCommandLineLength, WINDOWS_COMMAND_LINE_MAX } from '../plugin/runner/adapters/common.mjs';
import { loadModels, resolveModel } from '../plugin/runner/lib/agents.mjs';
import { mergeConfig, readJsonFile } from '../plugin/runner/lib/config.mjs';
import { checkLogin, forgetLogin } from '../plugin/runner/lib/login-check.mjs';
import { isAlive, killTree } from '../plugin/runner/lib/proc.mjs';
import { openStore } from '../plugin/runner/lib/store.mjs';
import { NASTY, NASTY_NORMALIZED, REPORT } from './fixtures.mjs';
import { cleanEnv, git, pluginCopy, pluginRoot, repoRoot, runCli, tmpDir, tmpRepo, workersGone } from './helpers.mjs';

const FAKE_ZCODE = path.join(repoRoot, 'test', 'fake-zcode.mjs');
const ZCLI = path.join(pluginRoot, 'tools', 'zcli', 'zcli.cmd');
// The install path may hold spaces (C:\Users\Ivan Petrov\...): the hint quotes it so it can be pasted into a shell.
const ZCLI_LOGIN = `"${ZCLI}" login-key`;
// PowerShell runs a quoted path only after the call operator "&" (CEA-22); cmd and Git Bash take it as it is.
const ZCLI_LOGIN_PS = `PowerShell: & "${ZCLI}" login-key`;
const ZCLI_LOGIN_CMD = `cmd or Git Bash: "${ZCLI}" login-key`;
// A line per shell, so each can be copied whole (CEA-24 R3).
const hasHintLines = text => { const lines = text.split('\n').map(l => l.trim()); return lines.includes(ZCLI_LOGIN_PS) && lines.includes(ZCLI_LOGIN_CMD); };
const DEFAULTS = readJsonFile(path.join(pluginRoot, 'config', 'config.json'));
const SHIPPED_MODELS = loadModels(path.join(pluginRoot, 'config', 'models.json'));
const PROVIDER = 'account:zai-individual-coding-plan';
const MODEL = `${PROVIDER}/GLM-5.4`;
const FLASH = `${PROVIDER}/GLM-5.3-Flash`;
const SESSION = 'sess_5f1c0e2a9b7d4c11';
const COMMON = ['--output-format', 'stream-json', '--mode', 'yolo', '--agent-always-background', 'off'];
// The shared personal provider config; the copy keeps all of it but the selection (it holds provider keys).
const PERSONAL = Object.freeze({ version: 3, config: { defaultModelSelection: { providerId: 'deepseek', modelId: 'deepseek-flash', options: { reasoningLevel: 'high' } },
  providers: [{ id: 'zai-api', apiKey: 'sk-not-a-real-key' }] } });

// ---- events as zcode --output-format stream-json prints them (appendix Б; the bundle schemas of zcode 0.18.3) ----

let seq = 0;
const envelope = (type, payload) => ({ eventId: `ev_${++seq}`, sessionId: '{{session}}', seq, timestamp: 1764790000000 + seq, type, payload });
const USAGE = { inputTokens: 19600, outputTokens: 420, cacheReadTokens: 18000, modelRequestCount: 2 };
const ev = {
  title: () => ({ print: envelope('session.titleUpdated', { previousTitle: '', source: 'first_input', title: 'Задача' }) }),
  // The type of the event with providerId/modelId is not fixed until the live run (CEA-7); the module reads any payload.
  model: (provider = '{{provider}}', model = '{{model}}') => ({ print: envelope('model.request', { messageCount: 2, providerId: provider, modelId: model }) }),
  turnStarted: () => ({ print: envelope('turn.started', { turnNumber: 1, input: 'задача' }) }),
  completed: (resultType = 'success') => ({ print: envelope('turn.completed', { response: 'ответ', tokenCount: 420, toolCallCount: 1, duration: 1200, resultType }) }),
  failed: message => ({ print: envelope('turn.failed', { error: { type: 'provider_error', message }, turnPhase: 'model' }) }),
  result: (response, extra = {}) => ({ print: { type: 'result', sessionId: '{{session}}', traceId: 'tr_1', turnId: 'turn_1', response, usage: USAGE, eventCount: 9,
    projection: { status: 'idle', turnCount: 1, totalTokenCount: 20020, contextUsed: 40000, contextWindow: 200000 }, ...extra } }),
  denied: (toolName = 'AskUserQuestion', reason = 'headless run') => ({ print: envelope('permission.resolved', { toolCallId: 'call_1', toolName, decision: 'deny', reason }) }),
  allowed: () => ({ print: envelope('permission.resolved', { toolCallId: 'call_3', toolName: 'Bash', decision: 'allow' }) }),
  tool: (toolName, input) => ({ print: envelope('tool.updated', { toolCallId: `call_${seq}`, toolName, kind: 'scheduled', input }) }),
};
const reportBlock = (report = REPORT) => 'Сделано.\n\n```json\n' + JSON.stringify(report) + '\n```\n';

// A stdout line as the fake prints it: placeholders filled as fake-zcode.mjs fills them.
const fill = (value, vars) => JSON.parse(JSON.stringify(value).replace(/\{\{(session|provider|model)\}\}/g, (_, k) => vars[k]));
const VARS = { session: SESSION, provider: PROVIDER, model: 'GLM-5.4' };
const line = (step, vars = VARS) => JSON.stringify(fill(step.print, vars));

// ---- a fake home with ~/.zcode: personal config, built-in configs by version, CLI login files ----

function zcodeHome(t, { personal = PERSONAL, builtins = [['win32/0.17.0/endpoint-a', 30], ['win32/0.18.3/endpoint-b', 50], ['win32/0.18.3/endpoint-c', 41]], login = true } = {}) {
  const home = tmpDir(t);
  const v2 = path.join(home, '.zcode', 'v2');
  fs.mkdirSync(v2, { recursive: true });
  if (personal) fs.writeFileSync(path.join(v2, 'provider_config.json'), typeof personal === 'string' ? personal : JSON.stringify(personal));
  const files = builtins.map(([dir, revision]) => {
    const file = path.join(v2, 'runtime', 'provider', ...dir.split('/'), 'zcode-builtin.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ revision, providers: [] }));
    return { file, revision };
  });
  const cli = path.join(home, '.zcode', 'cli');
  fs.mkdirSync(cli, { recursive: true });
  const credentials = path.join(cli, 'credentials.json');
  const secret = path.join(cli, 'credential.secret');
  if (login) { fs.writeFileSync(credentials, '{}'); fs.writeFileSync(secret, 'x'.repeat(32)); }
  const newest = files.length ? files.reduce((a, b) => (b.revision > a.revision ? b : a)).file : null;
  return { home, env: { USERPROFILE: home, HOME: home }, personal: path.join(v2, 'provider_config.json'), builtin: newest, credentials, secret };
}

function launchCtx(t, extra = {}) {
  const z = extra.zhome ?? zcodeHome(t);
  delete extra.zhome;
  const round_dir = tmpDir(t);
  const prompt_path = path.join(round_dir, 'prompt.md');
  const text = extra.text ?? '[agent-task:CEA-T r1] Задача\n\nсделай';
  delete extra.text;
  fs.writeFileSync(prompt_path, text);
  return { kind: 'first', round: 1, task_id: 'CEA-T', prompt_path, prompt_chars: text.length, session_id: null, model: MODEL, effort: 'high',
    worktree: tmpDir(t), round_dir, options: {}, settings: { max_inline_prompt_chars: 30000 }, cli: { script: FAKE_ZCODE, version: '0.18.3' },
    env: { ...z.env }, ...extra };
}

// ---- resolveCli (appendix Б, "Скрипт CLI") ----

test('glm resolveCli: ZCODE_CLI_PATH first; the version comes from --version', () => {
  assert.deepEqual(glm.resolveCli({ settings: {}, env: { ZCODE_CLI_PATH: FAKE_ZCODE, PATH: '' } }), { script: FAKE_ZCODE, version: '0.18.3' });
});

test('glm resolveCli: a ZCODE_CLI_PATH that does not exist is an error naming it, no fallback', t => {
  const missing = path.join(tmpDir(t), 'nope.cjs');
  assert.throws(() => glm.resolveCli({ settings: {}, env: { ZCODE_CLI_PATH: missing } }), e => e.message.includes(missing) && /ZCODE_CLI_PATH/.test(e.message));
});

// A zcode.cjs somewhere and a shim in a PATH directory that runs it, as on this machine.
function shimInstall(t, shimLines, name = 'zcode.cmd') {
  const home = tmpDir(t);
  const cjs = path.join(home, 'AppData', 'Local', 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs');
  fs.mkdirSync(path.dirname(cjs), { recursive: true });
  fs.writeFileSync(cjs, "console.log('9.9.9');\n");
  const bin = tmpDir(t);
  fs.writeFileSync(path.join(bin, name), shimLines.join(name.endsWith('.cmd') ? '\r\n' : '\n'));
  return { home, cjs, bin };
}

test('glm resolveCli: then the zcode shim in PATH — the zcode.cjs it runs, with %VAR% expanded', t => {
  const { home, cjs, bin } = shimInstall(t, ['@echo off', 'node "%USERPROFILE%\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs" %*', '']);
  const cli = glm.resolveCli({ settings: {}, env: { Path: [tmpDir(t), bin].join(path.delimiter), USERPROFILE: home, LOCALAPPDATA: tmpDir(t) } });
  assert.equal(path.resolve(cli.script), path.resolve(cjs));
  assert.equal(cli.version, '9.9.9');
});

test('glm resolveCli: a POSIX shim with $HOME and an npm-style shim relative to its own directory', t => {
  const posix = shimInstall(t, ['#!/bin/sh', 'exec node "$HOME/AppData/Local/Programs/ZCode/resources/glm/zcode.cjs" "$@"'], 'zcode');
  const cli = glm.resolveCli({ settings: {}, env: { PATH: posix.bin, HOME: posix.home, LOCALAPPDATA: tmpDir(t) } });
  assert.equal(path.resolve(cli.script), path.resolve(posix.cjs));
  const bin = tmpDir(t);
  const cjs = path.join(bin, 'node_modules', 'zcode', 'zcode.cjs');
  fs.mkdirSync(path.dirname(cjs), { recursive: true });
  fs.writeFileSync(cjs, "console.log('1.2.3');\n");
  fs.writeFileSync(path.join(bin, 'zcode.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\zcode\\zcode.cjs" %*\r\n');
  assert.equal(path.resolve(glm.resolveCli({ settings: {}, env: { PATH: bin, LOCALAPPDATA: tmpDir(t) } }).script), path.resolve(cjs));
});

test('glm resolveCli: then %LOCALAPPDATA%\\Programs\\ZCode\\resources\\glm\\zcode.cjs; nothing found is a clear error', t => {
  const local = tmpDir(t);
  const cjs = path.join(local, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs');
  fs.mkdirSync(path.dirname(cjs), { recursive: true });
  fs.writeFileSync(cjs, "console.log('0.18.3');\n");
  assert.equal(glm.resolveCli({ settings: {}, env: { PATH: tmpDir(t), LOCALAPPDATA: local } }).script, cjs);
  fs.rmSync(cjs);
  assert.throws(() => glm.resolveCli({ settings: {}, env: { PATH: tmpDir(t), LOCALAPPDATA: local } }), /zcode CLI not found.*ZCODE_CLI_PATH/s);
});

test('glm resolveCli: a hung --version ends at the limit; the version is unknown', t => {
  const scenario = path.join(tmpDir(t), 'scenario.json');
  fs.writeFileSync(scenario, JSON.stringify({ hang: { on: 'version' } }));
  const started = Date.now();
  const cli = glm.resolveCli({ env: { ZCODE_CLI_PATH: FAKE_ZCODE, ZCODE_PROBE_TIMEOUT_MS: '1500', AGENT_FAKE_SCENARIO: scenario } });
  assert.ok(Date.now() - started < 15_000, 'the limit ends the call');
  assert.equal(cli.version, null);
});

// ---- doctor, envRules ----

const byName = list => Object.fromEntries(list.map(c => [c.name, c]));

test('glm doctor: version, CLI login files, personal and newest built-in provider config', t => {
  const z = zcodeHome(t);
  const checks = glm.doctor({ settings: {}, env: { ...z.env, ZCODE_CLI_PATH: FAKE_ZCODE } });
  assert.deepEqual(checks.map(c => [c.name, c.ok]), [['cli', true], ['login', true], ['personal_config', true], ['builtin_config', true]]);
  const c = byName(checks);
  assert.match(c.cli.detail, /0\.18\.3/);
  assert.ok(c.personal_config.detail.includes(z.personal));
  assert.ok(c.builtin_config.detail.includes(z.builtin), 'the highest revision');
  assert.doesNotMatch(JSON.stringify(checks), /sk-not-a-real-key/, 'no secrets');
});

test('glm doctor: no login files, no configs, no CLI — failed checks naming the fix, never a throw', t => {
  const z = zcodeHome(t, { personal: null, builtins: [], login: false });
  const c = byName(glm.doctor({ settings: {}, env: { ...z.env, ZCODE_CLI_PATH: path.join(tmpDir(t), 'nope.cjs') } }));
  assert.equal(c.cli.ok, false);
  assert.equal(c.login.ok, false);
  assert.ok(c.login.detail.includes(z.credentials));
  assert.ok(hasHintLines(c.login.detail), c.login.detail);
  assert.equal(c.personal_config.ok, false);
  assert.equal(c.builtin_config.ok, false);
  const broken = zcodeHome(t, { personal: '{ nope' });
  assert.equal(byName(glm.doctor({ settings: {}, env: { ...broken.env, ZCODE_CLI_PATH: FAKE_ZCODE } })).personal_config.ok, false);
});

test('glm envRules: strip ZCODE_* and ZAI_*, then the CLI login files of ~/.zcode/cli; settings may move them', t => {
  const z = zcodeHome(t);
  assert.deepEqual(glm.envRules({ settings: {}, env: z.env }), { strip: ['ZCODE_', 'ZAI_'],
    set: { ZCODE_CREDENTIALS_FILE: z.credentials, ZCODE_CREDENTIAL_SECRET_FILE: z.secret } });
  const own = glm.envRules({ settings: { credentials_file: 'C:\\c.json', credential_secret_file: 'C:\\c.secret' }, env: z.env }).set;
  assert.deepEqual(own, { ZCODE_CREDENTIALS_FILE: 'C:\\c.json', ZCODE_CREDENTIAL_SECRET_FILE: 'C:\\c.secret' });
});

// ---- prepareLaunch (appendix Б, "Передача задачи", "Раунд 1", "Доработка", "Модель и усилие") ----

test('glm prepareLaunch: round 1 — prompt as --prompt, --cwd, stream-json, yolo, no background subagents; stdin closed', t => {
  const ctx = launchCtx(t);
  const plan = glm.prepareLaunch(ctx);
  assert.deepEqual(plan.args, ['-p', fs.readFileSync(ctx.prompt_path, 'utf8'), '--cwd', ctx.worktree, ...COMMON]);
  assert.equal(plan.stdin, 'closed');
});

test('glm prepareLaunch: a new session gets the model through a 0o600 copy of the personal config in the round directory', t => {
  const z = zcodeHome(t);
  for (const kind of ['first', 'new_session']) {
    const ctx = launchCtx(t, { zhome: z, kind, effort: 'max' });
    const plan = glm.prepareLaunch(ctx);
    const copy = plan.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
    assert.equal(path.dirname(copy), ctx.round_dir, kind);
    assert.deepEqual(plan.cleanup, [copy], 'the runner removes the copy in finally');
    assert.equal(plan.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, z.builtin, 'both variables, the newest built-in config');
    const written = JSON.parse(fs.readFileSync(copy, 'utf8'));
    assert.deepEqual(written.config.defaultModelSelection, { providerId: PROVIDER, modelId: 'GLM-5.4', options: { reasoningLevel: 'max' } });
    assert.deepEqual(written.config.providers, PERSONAL.config.providers, 'the rest of the personal config is kept');
    if (process.platform !== 'win32') assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
    assert.equal(plan.args.includes('--resume'), false);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(z.personal, 'utf8')), PERSONAL, 'the shared personal config is never changed');
});

test('glm prepareLaunch: ZCODE_BUILTIN_PROVIDER_CONFIG_FILE kept in the environment wins over the search', t => {
  const own = path.join(tmpDir(t), 'builtin.json');
  fs.writeFileSync(own, '{"revision": 1}');
  const ctx = launchCtx(t);
  ctx.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = own;
  assert.equal(glm.prepareLaunch(ctx).env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, own);
});

test('glm prepareLaunch: revise — --resume <session_id>, no model selection: the session keeps its model', t => {
  const ctx = launchCtx(t, { kind: 'revise', round: 2, session_id: SESSION });
  const plan = glm.prepareLaunch(ctx);
  assert.deepEqual(plan.args, ['-p', fs.readFileSync(ctx.prompt_path, 'utf8'), '--resume', SESSION, '--cwd', ctx.worktree, ...COMMON]);
  assert.deepEqual(plan.env, {});
  assert.deepEqual(plan.cleanup, []);
  assert.equal(plan.args.includes('-c') || plan.args.includes('--continue'), false, 'never the latest session of the directory');
  assert.deepEqual(fs.readdirSync(ctx.round_dir), ['prompt.md'], 'no config copy');
});

test('glm prepareLaunch: check 2 — a prompt over max_inline_prompt_chars goes as --attach with a short --prompt', t => {
  const first = '[agent-task:CEA-T r1] Длинная задача';
  const long = first + '\n' + 'ж'.repeat(30000);
  const ctx = launchCtx(t, { text: long });
  const plan = glm.prepareLaunch(ctx);
  assert.deepEqual(plan.args.slice(2, 4), ['--attach', ctx.prompt_path]);
  const inline = plan.args[1];
  assert.ok(inline.startsWith(first + '\n'), 'the first line finds the session');
  assert.match(inline, /вложенн/);
  assert.ok(inline.length < 1000);
  const exact = launchCtx(t, { text: 'я'.repeat(30000) });
  assert.equal(glm.prepareLaunch(exact).args.includes('--attach'), false, 'exactly the limit still goes inline');
  const small = launchCtx(t, { text: 'я'.repeat(101), settings: { max_inline_prompt_chars: 100 } });
  assert.equal(glm.prepareLaunch(small).args[2], '--attach', 'the limit comes from settings');
});

test('glm prepareLaunch: R1 — a prompt under max_inline_prompt_chars whose quoted command line would not fit goes as --attach', t => {
  const text = '[agent-task:CEA-T r1] Задача\n' + 'a'.repeat(26000) + '"'.repeat(3900);
  assert.ok(text.length < 30000, 'under the limit by length');
  if (process.platform === 'win32') {
    assert.equal(spawnSync(process.execPath, ['-e', '0', '--', text]).error?.code, 'ENAMETOOLONG', 'inline it would not start');
  }
  const ctx = launchCtx(t, { text });
  const plan = glm.prepareLaunch(ctx);
  assert.deepEqual(plan.args.slice(2, 4), ['--attach', ctx.prompt_path]);
  assert.ok(windowsCommandLineLength([process.execPath, ctx.cli.script, ...plan.args]) <= WINDOWS_COMMAND_LINE_MAX);
  const plain = launchCtx(t, { text: '[agent-task:CEA-T r1] Задача\n' + 'a'.repeat(29000) });
  assert.equal(glm.prepareLaunch(plain).args.includes('--attach'), false, 'a plain prompt of the same size still goes inline');
});

test('glm prepareLaunch: --disallow becomes --disallowed-tools; a value read as a key is refused', t => {
  const plan = glm.prepareLaunch(launchCtx(t, { options: { disallow: 'WebSearch WebFetch' } }));
  assert.deepEqual(plan.args.slice(-2), ['--disallowed-tools', 'WebSearch WebFetch']);
  assert.throws(() => glm.prepareLaunch(launchCtx(t, { options: { disallow: '--mode' } })), /disallow/);
});

test('glm prepareLaunch: refused — a session id read as a key, a prompt the CLI would take as a slash command, no level, no configs', t => {
  for (const session_id of ['--continue', '-c', '', null]) {
    assert.throws(() => glm.prepareLaunch(launchCtx(t, { kind: 'revise', session_id })), /session/);
  }
  assert.throws(() => glm.prepareLaunch(launchCtx(t, { text: '/login zai' })), /slash command/);
  assert.throws(() => glm.prepareLaunch(launchCtx(t, { effort: null })), /reasoning level/);
  assert.throws(() => glm.prepareLaunch(launchCtx(t, { model: 'GLM-5.4' })), /providerId\/modelId/);
  assert.throws(() => glm.prepareLaunch(launchCtx(t, { zhome: zcodeHome(t, { personal: null }) })), /personal provider config/);
  assert.throws(() => glm.prepareLaunch(launchCtx(t, { zhome: zcodeHome(t, { builtins: [] }) })), /built-in provider config/);
  for (const max of [0, -1, 'many']) {
    assert.throws(() => glm.prepareLaunch(launchCtx(t, { settings: { max_inline_prompt_chars: max } })), /max_inline_prompt_chars/);
  }
});

// ---- parseLine (appendix Б, "Номер сессии", "Фактическая модель", "Надзор") ----

test('glm parseLine: the session from the first event, the model from providerId/modelId, usage and text from result', () => {
  const state = {};
  assert.deepEqual(glm.parseLine(line(ev.title()), state), { session_id: SESSION });
  assert.deepEqual(glm.parseLine(line(ev.model()), state), { actual_model: MODEL });
  assert.equal(glm.parseLine(line(ev.model(PROVIDER, 'GLM-5.3-Flash')), state), null, 'the first model report stands');
  assert.equal(glm.parseLine(line(ev.turnStarted()), state), null);
  assert.equal(glm.parseLine(line(ev.completed()), state), null);
  assert.deepEqual(glm.parseLine(line(ev.result('итог')), state), { final_text: 'итог', usage: { input_tokens: 19600, output_tokens: 420, cached_input_tokens: 18000 } });
  assert.equal(state.session_id, SESSION);
  assert.equal(state.result_type, 'success');
});

test('glm parseLine: events of another (child) session are skipped; non-JSON and unknown events too', () => {
  const state = {};
  glm.parseLine(line(ev.title()), state);
  const child = { ...VARS, session: 'sess_child', model: 'GLM-5.3-Flash' };
  assert.equal(glm.parseLine(line(ev.model(), child), state), null);
  assert.equal(glm.parseLine(line(ev.completed('error_max_turns'), child), state), null);
  assert.equal(state.result_type, undefined);
  for (const l of ['not json', '[]', 'null', '42', JSON.stringify({ type: 'checkpoint.created', sessionId: SESSION, payload: {} })]) {
    assert.equal(glm.parseLine(l, state), null, l);
  }
});

test('glm parseLine: a denied permission is the warning permission_denied; an allowed one is nothing', () => {
  const state = { session_id: SESSION };
  assert.deepEqual(glm.parseLine(line(ev.denied('AskUserQuestion', 'no user in headless')), state),
    { warnings: [{ code: 'permission_denied', message: 'AskUserQuestion: no user in headless' }] });
  assert.equal(glm.parseLine(line(ev.allowed()), state), null);
});

test('glm parseLine: a write tool with a path outside the worktree is write_outside_worktree, once per path', t => {
  const worktree = tmpDir(t);
  const outside = path.join(path.dirname(worktree), 'elsewhere', 'x.txt');
  const state = { worktree, session_id: SESSION };
  assert.deepEqual(glm.parseLine(line(ev.tool('Write', { path: outside, content: 'x' })), state),
    { warnings: [{ code: 'write_outside_worktree', message: `Write: ${outside}` }] });
  assert.equal(glm.parseLine(line(ev.tool('Edit', { file_path: outside, old_string: 'a', new_string: 'b' })), state), null, 'once per path');
  assert.ok(glm.parseLine(line(ev.tool('Edit', { file_path: '../up.txt' })), state).warnings[0].message.endsWith('up.txt'), 'relative to the worktree');
  assert.equal(glm.parseLine(line(ev.tool('Write', { path: path.join(worktree, 'src', 'a.txt') })), state), null);
  assert.equal(glm.parseLine(line(ev.tool('Write', { path: 'src/b.txt' })), state), null);
  assert.equal(glm.parseLine(line(ev.tool('Read', { path: outside })), state), null, 'reads are not writes');
});

// ---- finish (appendix Б, "Исходы", "Расход", "Отчёт") ----

function finishWith(t, { lines = [], exit_code = 0, signal = null, stderr = '' } = {}) {
  const round_dir = tmpDir(t);
  const stderr_path = path.join(round_dir, 'stderr.log');
  fs.writeFileSync(stderr_path, stderr);
  const state = {};
  for (const step of lines) glm.parseLine(line(step), state);
  return glm.finish({ exit_code, signal, state, stderr_path, round_dir, worktree: round_dir });
}

test('glm finish: exit 0, result and resultType success — completed; report, usage and context share from result', t => {
  const o = finishWith(t, { lines: [ev.title(), ev.model(), ev.completed(), ev.result(reportBlock())], stderr: 'ZCode Built-in updated 50 source=CDN' });
  assert.deepEqual(o, { status: 'completed', reason: null, message: null, report_text: reportBlock(), session_id: SESSION,
    usage: { input_tokens: 19600, output_tokens: 420, cached_input_tokens: 18000 }, context: { used: 40000, window: 200000 } });
});

test('glm finish: exit 0 with another resultType — failed with it; without result — no_result', t => {
  for (const resultType of ['cancelled', 'error_max_turns', 'error_max_budget', 'error_during_execution', 'error_max_tool_calls']) {
    const o = finishWith(t, { lines: [ev.title(), ev.completed(resultType), ev.result('частично')] });
    assert.deepEqual([o.status, o.reason, o.report_text], ['failed', resultType, 'частично']);
  }
  const none = finishWith(t, { lines: [ev.title(), ev.failed('provider overloaded')] });
  assert.deepEqual([none.status, none.reason, none.message, none.session_id], ['failed', 'no_result', 'provider overloaded', SESSION]);
  const noType = finishWith(t, { lines: [ev.title(), ev.result('x')] });
  assert.deepEqual([noType.status, noType.reason], ['failed', 'no_result']);
});

test('glm finish: exit 1 — cli_error with the Error: lines of stderr, info lines are not errors', t => {
  const stderr = 'ZCode Built-in updated 50 source=CDN\n' + 'x'.repeat(3000) + '\nError: provider rejected the request (traceId: tr_9)\n';
  const o = finishWith(t, { lines: [ev.title()], exit_code: 1, stderr });
  assert.deepEqual([o.status, o.reason, o.message, o.session_id], ['failed', 'cli_error', 'Error: provider rejected the request (traceId: tr_9)', SESSION]);
  const bare = finishWith(t, { exit_code: 1, stderr: 'ZCode Built-in updated 50 source=CDN\n' });
  assert.match(bare.message, /exited with code 1/);
});

test('glm finish: codes 129, 130, 143 and a signal are terminated', t => {
  for (const exit_code of [129, 130, 143]) assert.equal(finishWith(t, { exit_code }).status, 'terminated', String(exit_code));
  assert.deepEqual([finishWith(t, { exit_code: null, signal: 'SIGTERM' }).status, finishWith(t, { exit_code: null, signal: 'SIGTERM' }).reason], ['terminated', 'SIGTERM']);
});

// CEA-13, check 27 (live run 2026-12-04): the login files are there, the login itself has expired.
const LOGIN_ERROR = 'Error: project_token_login_failed (traceId: tr_9)';

test('check 27, glm finish: project_token_login_failed in stderr is failed/login_required, with the way to sign in', t => {
  const o = finishWith(t, { lines: [ev.title()], exit_code: 1, stderr: 'ZCode Built-in updated 50 source=CDN\n' + LOGIN_ERROR + '\n' });
  assert.deepEqual([o.status, o.reason, o.session_id], ['failed', 'login_required', SESSION]);
  assert.ok(o.message.includes(LOGIN_ERROR), 'the CLI text stays: ' + o.message);
  assert.ok(o.message.includes(ZCLI_LOGIN), 'the quoted absolute path of the shipped zcli: ' + o.message);
  assert.ok(hasHintLines(o.message), 'a line for each shell: ' + o.message);
});

test('check 27, glm finish: the same code in a turn.failed event is login_required, with any exit code', t => {
  const failed = ev.failed('project_token_login_failed: sign in again');
  for (const exit_code of [0, 1]) {
    const o = finishWith(t, { lines: [ev.title(), failed], exit_code });
    assert.deepEqual([o.status, o.reason], ['failed', 'login_required'], 'exit ' + exit_code);
    assert.match(o.message, /project_token_login_failed: sign in again/);
    assert.match(o.message, /zcli\.cmd" login-key/);
  }
});

test('check 27, glm finish: the words in the output of a tool or in a finished round are not a login failure', t => {
  const mention = ev.tool('Bash', { command: 'rg project_token_login_failed runner' });
  assert.equal(finishWith(t, { lines: [ev.title(), mention, ev.completed(), ev.result('Нашёл project_token_login_failed в коде')] }).status, 'completed');
  const other = finishWith(t, { lines: [ev.title()], exit_code: 1, stderr: 'Error: provider rejected the request\n' });
  assert.equal(other.reason, 'cli_error');
  assert.equal(other.message, 'Error: provider rejected the request');
});

// R4 (CEA-21): zcode 0.18.3 maps HTTP 401/403 of a model request (a wrong or revoked Coding Plan key) and the z.ai
// codes 1006/3007 to reason auth_failed, message "Provider authentication failed." (turn.failed, attribution.reason).
const KEY_REJECTED = { print: envelope('turn.failed', { error: { type: 'provider_not_configured', message: 'Provider authentication failed.',
  attribution: { reason: 'auth_failed', providerId: PROVIDER, modelId: 'GLM-5.4' }, retryable: false }, turnPhase: 'model' }) };

test('check 27, glm finish: a rejected Coding Plan key (HTTP 401, auth_failed) is login_required too', t => {
  const ev1 = finishWith(t, { lines: [ev.title(), KEY_REJECTED], exit_code: 0 });
  assert.deepEqual([ev1.status, ev1.reason], ['failed', 'login_required']);
  assert.match(ev1.message, /Provider authentication failed/);
  assert.ok(ev1.message.includes(ZCLI_LOGIN), ev1.message);
  const err = finishWith(t, { lines: [ev.title()], exit_code: 1, stderr: 'Error: Provider authentication failed. (traceId: tr_9)\n' });
  assert.deepEqual([err.status, err.reason], ['failed', 'login_required']);
});

// ---- through the worker ----

/** A store with glm tasks; the CLI is fake-zcode.mjs, the home with ~/.zcode is a temp one. */
function setup(t, { config = DEFAULTS } = {}) {
  const handles = [];
  t.after(() => handles.forEach(h => h.close()));
  const plugin = pluginCopy(t, { config });
  const repo = tmpRepo(t);
  const dir = tmpDir(t);
  const z = zcodeHome(t);
  const state = path.join(dir, 'state');
  const store = openStore(state);
  handles.push(store);
  const env = { AGENT_TASK_STATE_DIR: state, ZCODE_CLI_PATH: FAKE_ZCODE, ...z.env, ZCODE_STRAY: 'from the parent', ZAI_API_KEY: 'parent-key' };
  const taskDir = id => path.join(state, 'tasks', id);
  const files = id => ({ scenario: path.join(dir, `${id}-scenario.json`), record: path.join(dir, `${id}-record.jsonl`), sessions: path.join(dir, 'sessions.json') });
  return {
    repo, store, z, taskDir,
    /** The worker of round n as a separate process that the test may kill; output ignored. */
    workerProcess: (id, n) => spawn(process.execPath, [plugin.entry, 'worker', '--task', id, '--round', String(n)],
      { env: cleanEnv({ ...env, AGENT_FAKE_SCENARIO: files(id).scenario }), windowsHide: true, stdio: 'ignore' }),
    statusOf: id => runCli(['status', id], { entry: plugin.entry, env }),
    addTask(id, { model = MODEL, effort = 'high', worktree = repo, statement = NASTY, options = {} } = {}) {
      store.createTask({ task_id: id, request_id: `req-${id}`, agent: 'glm', repo, base_ref: 'master', base_sha: git(repo, 'rev-parse', 'HEAD'),
        branch: git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), worktree, model, effort, title: 'Задача для GLM', timeout_sec: 60, max_rounds: 5,
        setup: null, verify: [], options });
      fs.mkdirSync(taskDir(id), { recursive: true });
      fs.writeFileSync(path.join(taskDir(id), 'statement.md'), statement);
    },
    scenario: (id, steps) => fs.writeFileSync(files(id).scenario, JSON.stringify({ record: files(id).record, sessions: files(id).sessions, steps })),
    open(id, kind = 'first', remarks) {
      const last = store.lastRound(id)?.round ?? 0;
      const { round } = store.openRound(id, { request_id: `req-${id}-r${last + 1}`, kind, after_round: last });
      if (remarks !== undefined) {
        fs.mkdirSync(path.join(taskDir(id), `r${round.round}`), { recursive: true });
        fs.writeFileSync(path.join(taskDir(id), `r${round.round}`, 'remarks.md'), remarks);
      }
      return round.round;
    },
    worker: (id, n) => runCli(['worker', '--task', id, '--round', String(n)], { entry: plugin.entry, env: { ...env, AGENT_FAKE_SCENARIO: files(id).scenario } }),
    workerAsync: (id, n) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [plugin.entry, 'worker', '--task', id, '--round', String(n)],
        { env: cleanEnv({ ...env, AGENT_FAKE_SCENARIO: files(id).scenario }), windowsHide: true });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.resume();
      child.on('error', reject);
      child.on('close', code => resolve({ code, out }));
    }),
    records: id => fs.readFileSync(files(id).record, 'utf8').trim().split('\n').map(l => JSON.parse(l)),
    result: (id, n) => JSON.parse(fs.readFileSync(path.join(taskDir(id), `r${n}`, 'result.json'), 'utf8')),
    prompt: (id, n) => fs.readFileSync(path.join(taskDir(id), `r${n}`, 'prompt.md'), 'utf8'),
    roundDir: (id, n) => path.join(taskDir(id), `r${n}`),
  };
}

const roundSteps = (report, write) => [ev.title(), ev.model(), ev.turnStarted(), ...(write ? [{ write }] : []), ev.completed(), ev.result(reportBlock(report))];

test('glm check 1 and check 9: statement and remarks reach zcode as --prompt untouched; revise resumes the same session', t => {
  const s = setup(t);
  s.addTask('CEA-G');
  const revised = { ...REPORT, summary: 'доработано', remarks_addressed: [{ item: 'замечание', resolution: 'исправлено' }] };
  s.scenario('CEA-G', roundSteps(REPORT, { path: 'one.txt', content: '1' }));
  const r1 = s.worker('CEA-G', s.open('CEA-G'));
  assert.equal(r1.json.status, 'completed', r1.stdout + r1.stderr);
  s.scenario('CEA-G', roundSteps(revised, { path: 'two.txt', content: '2' }));
  const r2 = s.worker('CEA-G', s.open('CEA-G', 'revise', NASTY));
  assert.equal(r2.json.status, 'completed', r2.stdout + r2.stderr);

  const [first, second] = s.records('CEA-G');
  for (const [rec, n] of [[first, 1], [second, 2]]) {
    assert.equal(rec.argv[0], '-p');
    assert.equal(rec.argv[1], s.prompt('CEA-G', n), `round ${n}: prompt.md character for character as the --prompt value`);
    assert.ok(s.prompt('CEA-G', n).includes(NASTY_NORMALIZED), `check 1, round ${n}: only BOM and CRLF changed`);
    assert.equal(path.resolve(rec.cwd), path.resolve(s.repo));
    assert.equal(path.resolve(rec.argv[rec.argv.indexOf('--cwd') + 1]), path.resolve(s.repo));
    assert.equal(rec.env.ZCODE_CREDENTIALS_FILE, s.z.credentials, 'the CLI login of ~/.zcode/cli, for the child only');
    assert.equal(rec.env.ZCODE_CREDENTIAL_SECRET_FILE, s.z.secret);
    assert.equal(rec.env.ZCODE_STRAY, undefined, 'ZCODE_* of the parent are removed');
    assert.equal(rec.env.ZAI_API_KEY, undefined, 'ZAI_* of the parent are removed');
    assert.equal(Object.keys(rec.env).some(k => /^claude/i.test(k)), false);
  }
  assert.ok(s.prompt('CEA-G', 1).includes('ровно один блок кода `json`'), 'report instructions of the module are in the prompt');
  assert.deepEqual(first.selection, { providerId: PROVIDER, modelId: 'GLM-5.4', options: { reasoningLevel: 'high' } }, 'round 1 selects the model');
  assert.equal(first.builtin, s.z.builtin);
  assert.equal(fs.existsSync(first.personal), false, 'the config copy is removed after the round');
  assert.equal(second.personal, null, 'revise: no model selection, the session keeps its model');
  const session = s.result('CEA-G', 1).session_id;
  assert.match(session, /^sess_/);
  assert.deepEqual(second.argv.slice(second.argv.indexOf('--resume'), second.argv.indexOf('--resume') + 2), ['--resume', session], 'check 9: the key to continue');

  const [res1, res2] = [s.result('CEA-G', 1), s.result('CEA-G', 2)];
  assert.equal(res2.session_id, session, 'check 9: same session');
  assert.equal(s.store.getRound('CEA-G', 2).session_id, session);
  assert.equal(res1.actual_model, MODEL);
  assert.equal(res2.actual_model, MODEL);
  assert.deepEqual(res1.report.json, REPORT);
  assert.deepEqual(res2.report.json, revised, 'check 9: the report is updated');
  assert.deepEqual(res2.usage, { input_tokens: 19600, output_tokens: 420, cached_input_tokens: 18000 });
  assert.deepEqual(res2.context, { used: 40000, window: 200000 });
  assert.deepEqual(res2.env_removed.filter(n => !/^claude/i.test(n)).sort(), ['ZAI_API_KEY', 'ZCODE_CLI_PATH', 'ZCODE_STRAY'], 'names only, never values');
  assert.deepEqual(res2.warnings, []);
  const roundPatch = fs.readFileSync(path.join(s.roundDir('CEA-G', 2), 'diff.round.patch'), 'utf8');
  const fullPatch = fs.readFileSync(path.join(s.roundDir('CEA-G', 2), 'diff.full.patch'), 'utf8');
  assert.match(roundPatch, /two\.txt/, 'check 9: diff.round.patch is updated');
  assert.doesNotMatch(roundPatch, /one\.txt/);
  assert.match(fullPatch, /one\.txt/);
  assert.match(fullPatch, /two\.txt/, 'check 9: diff.full.patch is updated');
});

test('glm check 2: a statement longer than max_inline_prompt_chars reaches zcode whole through --attach', t => {
  const s = setup(t);
  const statement = 'Длинная постановка\n' + 'строка с $HOME, %PATH% и "кавычками"\n'.repeat(900);
  assert.ok(statement.length > DEFAULTS.agents.glm.max_inline_prompt_chars);
  s.addTask('CEA-L', { statement });
  s.scenario('CEA-L', roundSteps(REPORT));
  const r = s.worker('CEA-L', s.open('CEA-L'));
  assert.equal(r.json.status, 'completed', r.stdout + r.stderr);
  const [rec] = s.records('CEA-L');
  const prompt = s.prompt('CEA-L', 1);
  assert.equal(rec.attachments.length, 1);
  assert.equal(path.resolve(rec.attachments[0].path), path.resolve(s.roundDir('CEA-L', 1), 'prompt.md'));
  assert.equal(rec.attachments[0].content, prompt, 'the attached file is the whole prompt');
  assert.ok(rec.argv[1].startsWith(prompt.split('\n')[0]), 'the short --prompt starts with the first line of the prompt');
  assert.ok(rec.argv[1].length < 1000);
});

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await cond()) return true;
  return Boolean(await cond());
}

test('glm R2: the provider config copy does not outlive a killed worker — reconciliation removes it', async t => {
  const s = setup(t);
  s.addTask('CEA-K');
  s.scenario('CEA-K', [ev.title(), ev.model(), { sleep: 60_000 }]);
  const n = s.open('CEA-K');
  const worker = s.workerProcess('CEA-K', n);
  t.after(() => killTree(worker.pid));
  assert.ok(await until(() => Boolean(s.store.getRound('CEA-K', n).session_id)), 'zcode runs');
  const { cli_pid, cli_started_at } = s.store.getRound('CEA-K', n);
  t.after(() => killTree(cli_pid, cli_started_at));
  const copy = path.join(s.roundDir('CEA-K', n), 'zcode-provider-config.json');
  assert.ok(fs.existsSync(copy), 'the copy with the provider keys is there while zcode runs');
  worker.kill();
  assert.ok(await until(() => !isAlive(worker.pid), 5000));

  s.statusOf('CEA-K');
  assert.equal(s.store.getRound('CEA-K', n).reason, 'lost_process');
  assert.equal(fs.existsSync(copy), false, 'the copy is removed by reconciliation');
});

test('glm check 11: two parallel tasks in one repository with different models — own worktrees, sessions, actual models', async t => {
  const s = setup(t);
  const wt = id => {
    const dir = path.join(tmpDir(t), id);
    git(s.repo, 'worktree', 'add', '-q', '-b', id, dir);
    return dir;
  };
  const tasks = [['CEA-P1', MODEL, 'high', wt('CEA-P1')], ['CEA-P2', FLASH, 'low', wt('CEA-P2')]];
  for (const [id, model, effort, worktree] of tasks) {
    s.addTask(id, { model, effort, worktree, statement: 'Задача ' + id });
    s.scenario(id, [ev.title(), ev.model(), { sleep: 1500 }, { write: { path: id + '.txt', content: id } }, ev.completed(), ev.result(reportBlock())]);
  }
  const started = Date.now();
  const runs = await Promise.all(tasks.map(([id]) => s.workerAsync(id, s.open(id))));
  assert.ok(Date.now() - started < 60_000);
  for (const run of runs) assert.equal(run.code, 0, run.out);
  const results = tasks.map(([id]) => s.result(id, 1));
  for (const [i, [id, model, effort, worktree]] of tasks.entries()) {
    const res = results[i];
    assert.equal(res.status, 'completed', JSON.stringify(res));
    assert.equal(res.actual_model, model, `${id}: the actual model is the requested one`);
    const [rec] = s.records(id);
    assert.equal(rec.selection.modelId, model.split('/').pop());
    assert.equal(rec.selection.options.reasoningLevel, effort);
    assert.equal(path.resolve(rec.cwd), path.resolve(worktree));
    assert.deepEqual(res.diff.files.map(f => f.path), [id + '.txt'], 'each worktree has only its own change');
  }
  assert.notEqual(results[0].session_id, results[1].session_id, 'different sessions');
  assert.notEqual(s.records('CEA-P1')[0].personal, s.records('CEA-P2')[0].personal, 'each round its own config copy');
});

test('glm check 22: the CLI runs another model — the round stops at once, failed with model_mismatch', t => {
  const s = setup(t);
  s.addTask('CEA-M', { statement: 'x' });
  // The CLI would sleep past the round timeout (60 s). No bound on the elapsed time — a loaded machine (the full parallel
  // run) only makes the round slower: the reason model_mismatch (not timeout) and the CLI gone show it was stopped.
  s.scenario('CEA-M', [ev.title(), ev.model(PROVIDER, 'GLM-5.3-Flash'), { sleep: 120_000 }, ev.completed(), ev.result(reportBlock())]);
  s.worker('CEA-M', s.open('CEA-M'));
  const res = s.result('CEA-M', 1);
  assert.deepEqual([res.status, res.reason], ['failed', 'model_mismatch']);
  assert.equal(res.actual_model, FLASH);
  assert.match(res.message, /GLM-5\.3-Flash/);
  assert.doesNotMatch(res.message, /login-key/, 'the same provider: not a login matter');
  const { cli_pid } = s.store.lastRound('CEA-M');
  assert.ok(cli_pid && !isAlive(cli_pid), 'the CLI process is gone');
});

// CEA-24 R12: with a dead Z.ai login ZCode runs another provider; the round says how to sign in.
test('glm check 22: the CLI runs another provider — model_mismatch with the way to sign in', t => {
  const s = setup(t);
  s.addTask('CEA-D', { statement: 'x' });
  s.scenario('CEA-D', [ev.title(), ev.model('deepseek', 'deepseek-flash'), { sleep: 30000 }]);
  s.worker('CEA-D', s.open('CEA-D'));
  const res = s.result('CEA-D', 1);
  assert.deepEqual([res.status, res.reason], ['failed', 'model_mismatch']);
  assert.match(res.message, /ZCode switched to deepseek \(deepseek\/deepseek-flash\)/);
  assert.match(res.message, /^\s*PowerShell: & ".*zcli\.cmd" login-key$/m, 'the plugin copy of setup: its own path');
  assert.match(res.message, /^\s*cmd or Git Bash: ".*zcli\.cmd" login-key$/m);
});

test('glm through the worker: a failing CLI is failed/cli_error with its Error: line, info lines left out', t => {
  const s = setup(t);
  s.addTask('CEA-F', { statement: 'x' });
  s.scenario('CEA-F', [{ stderr: 'ZCode Built-in updated 50 source=CDN' }, { stderr: 'Error: provider rejected the request (traceId: tr_9)' }, { exit: 1 }]);
  s.worker('CEA-F', s.open('CEA-F'));
  const res = s.result('CEA-F', 1);
  assert.deepEqual([res.status, res.reason, res.exit_code], ['failed', 'cli_error', 1]);
  assert.equal(res.message, 'Error: provider rejected the request (traceId: tr_9)');
});

test('check 27 through the worker: an expired CLI login ends the round as failed/login_required', t => {
  const s = setup(t);
  s.addTask('CEA-G', { statement: 'x' });
  s.scenario('CEA-G', [{ stderr: LOGIN_ERROR }, { exit: 1 }]);
  s.worker('CEA-G', s.open('CEA-G'));
  const res = s.result('CEA-G', 1);
  assert.deepEqual([res.status, res.reason, res.exit_code], ['failed', 'login_required', 1]);
  assert.match(res.message, /zcli\.cmd" login-key/);
});

// ---- check 20 with the shipped config/models.json ----

test('glm models: the shipped section resolves; levels low/high/max, default high', () => {
  assert.deepEqual(resolveModel(SHIPPED_MODELS, 'glm', {}), { model: MODEL, effort: 'high' });
  assert.deepEqual(resolveModel(SHIPPED_MODELS, 'glm', { model: 'flash', effort: 'max' }), { model: FLASH, effort: 'max' });
  assert.deepEqual(resolveModel(SHIPPED_MODELS, 'glm', { model: 'GLM-5.3-flash' }), { model: FLASH, effort: 'high' }, 'the part after the last /');
  for (const m of SHIPPED_MODELS.glm.models) {
    assert.ok(m.id.includes('/'), `${m.id}: providerId/modelId`);
    assert.deepEqual(m.reasoning_levels, ['low', 'high', 'max'], m.id);
    assert.ok(m.reasoning_levels.includes(m.default_level), m.id);
  }
});

function submitGlm(t, args, models, env = {}) {
  const plugin = pluginCopy(t, models ? { models } : {});
  const repo = tmpRepo(t);
  const dir = tmpDir(t);
  const statement = path.join(dir, 'statement.md');
  fs.writeFileSync(statement, 'Задача\n');
  const state = path.join(dir, 'state');
  const before = git(repo, 'branch', '--list') + git(repo, 'worktree', 'list');
  const r = runCli(['submit', '--agent', 'glm', '--repo', repo, '--base', 'master', '--statement', statement, '--request-id', 'r1', ...args],
    { entry: plugin.entry, env: { AGENT_TASK_STATE_DIR: state, ...env } });
  const tasks = () => { if (!fs.existsSync(path.join(state, 'agent-task.db'))) return []; const s = openStore(state); try { return s.listTasks(); } finally { s.close(); } };
  return { r, state, tasks, created: fs.existsSync(state), changed: before !== git(repo, 'branch', '--list') + git(repo, 'worktree', 'list') };
}

const disabled = mergeConfig(SHIPPED_MODELS, {});
disabled.glm = { ...SHIPPED_MODELS.glm, models: [...SHIPPED_MODELS.glm.models,
  { id: `${PROVIDER}/GLM-4.6`, aliases: ['glm-4.6'], reasoning_levels: ['high'], default_level: 'high', enabled: false, verified: null }] };

for (const [name, args, code, models] of [
  ['unknown model', ['--model', 'glm-9'], 'unknown_model'],
  ['disabled model', ['--model', 'glm-4.6'], 'bad_args', disabled],
  ['wrong effort', ['--model', 'flash', '--effort', 'medium'], 'bad_args'],
]) {
  test(`glm check 20: ${name} — ${code}, exit 2, nothing created`, t => {
    const { r, created, changed } = submitGlm(t, args, models);
    assert.equal(r.code, 2, r.stdout + r.stderr);
    assert.equal(r.json.error.code, code);
    assert.equal(created, false, 'no state root');
    assert.equal(changed, false, 'no branch, no worktree');
  });
}

test('glm doctor through the runner: every glm check passes with a CLI and a home that has the files', t => {
  const z = zcodeHome(t);
  const r = runCli(['doctor', '--agent', 'glm'], { env: { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's'), ZCODE_CLI_PATH: FAKE_ZCODE, ...z.env } });
  const glmChecks = r.json.checks.filter(c => c.name.startsWith('glm: '));
  assert.deepEqual(glmChecks.map(c => [c.name, c.ok]), [['glm: cli', true], ['glm: login', true], ['glm: personal_config', true], ['glm: builtin_config', true],
    ['glm: login_live', true]]);
});

// ---- the live login check (CEA-21): a short model request before work, a dead login is login_required ----

const LOGIN_FAILED = [{ stderr: 'Error: project_token_login_failed (traceId: tr_9)' }, { exit: 1 }];

function probeScenario(t, probe) {
  const dir = tmpDir(t);
  const file = path.join(dir, 'scenario.json');
  const probe_record = path.join(dir, 'probe.jsonl');
  fs.writeFileSync(file, JSON.stringify({ probe_record, ...(probe ? { probe } : {}) }));
  return { file, probes: () => (fs.existsSync(probe_record) ? fs.readFileSync(probe_record, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []) };
}

test('glm doctor --agent glm: the live check fails on a dead login and names zcli login-key; files alone are not enough', t => {
  const z = zcodeHome(t);
  const s = probeScenario(t, LOGIN_FAILED);
  const r = runCli(['doctor', '--agent', 'glm'], { env: { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's'), ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env } });
  assert.equal(r.code, 0);
  const c = byName(r.json.checks);
  assert.equal(c['glm: login'].ok, true, 'the files are there');
  assert.equal(c['glm: login_live'].ok, false);
  assert.match(c['glm: login_live'].detail, /login_required/);
  assert.ok(c['glm: login_live'].detail.includes(ZCLI_LOGIN), c['glm: login_live'].detail);
  assert.equal(r.json.healthy, false);
  const [probe] = s.probes();
  const def = resolveModel(SHIPPED_MODELS, 'glm', {});
  assert.equal(`${probe.selection.providerId}/${probe.selection.modelId}`, def.model, 'the default model of models.json');
  assert.equal(probe.selection.options.reasoningLevel, def.effort);
  assert.equal(probe.env.ZCODE_CREDENTIALS_FILE, z.credentials, 'the CLI login files, as in a round');
});

test('glm submit: a dead login is login_required (exit 3) before the worktree; no task, no round', t => {
  const z = zcodeHome(t);
  const s = probeScenario(t, LOGIN_FAILED);
  const out = submitGlm(t, ['--model', 'flash', '--effort', 'low'], undefined, { ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env });
  assert.equal(out.r.code, 3, out.r.stdout + out.r.stderr);
  assert.equal(out.r.json.error.code, 'login_required');
  assert.match(out.r.json.error.message, /zcli\.cmd" login-key/);
  assert.equal(out.changed, false, 'no branch, no worktree');
  assert.deepEqual(out.tasks(), [], 'no task record: the round is not spent');
  const [probe] = s.probes();
  assert.deepEqual(probe.selection, { providerId: PROVIDER, modelId: 'GLM-5.3-Flash', options: { reasoningLevel: 'low' } }, 'the model of the task');
  assert.ok(!probe.cwd.startsWith(out.state), 'the probe runs in a temp dir');
  assert.equal(fs.existsSync(probe.cwd), false, 'the temp dir is removed');
});

test('glm submit: a live login passes the check; the task is made as before', async t => {
  let out = null;
  t.after(() => out && workersGone(out.state)); // before the temp dirs: hooks run in order
  const z = zcodeHome(t);
  const s = probeScenario(t);
  out = submitGlm(t, ['--model', 'flash'], undefined, { ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env });
  assert.equal(out.r.code, 0, out.r.stdout + out.r.stderr);
  assert.equal(out.r.json.ok, true);
  assert.equal(out.tasks().length, 1);
  assert.equal(s.probes().length, 1);
});

// R5: a passed check is remembered for a while per agent and provider; a change of credentials.json forgets it.
test('glm submit: a passed login check is remembered; a new login (credentials.json changed) or a failed check is checked again', async t => {
  let state = null;
  t.after(() => state && workersGone(state)); // before the temp dirs: hooks run in order
  const plugin = pluginCopy(t);
  const dir = tmpDir(t);
  state = path.join(dir, 'state');
  const repo = tmpRepo(t);
  const z = zcodeHome(t);
  const statement = path.join(dir, 'statement.md');
  fs.writeFileSync(statement, 'Задача\n');
  let s = probeScenario(t);
  let n = 0;
  const submit = () => runCli(['submit', '--agent', 'glm', '--repo', repo, '--base', 'master', '--statement', statement, '--request-id', `r${++n}`, '--model', 'flash'],
    { entry: plugin.entry, env: { AGENT_TASK_STATE_DIR: state, ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env } });
  const first = submit();
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.equal(submit().code, 0);
  assert.equal(s.probes().length, 1, 'the second submit uses the remembered check');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(z.credentials, later, later);
  assert.equal(submit().code, 0);
  assert.equal(s.probes().length, 2, 'a new login is checked');
  s = probeScenario(t, LOGIN_FAILED);
  fs.utimesSync(z.credentials, new Date(Date.now() + 9000), new Date(Date.now() + 9000));
  assert.equal(submit().code, 3);
  assert.equal(submit().code, 3, 'a failed check is not remembered');
  assert.equal(s.probes().length, 2);
});

// R6: with the Z.ai login dead, ZCode silently runs another provider of the personal config (a paid key of the user)
// and answers; the check compares the model the CLI reports with the requested one and stops it at once.
const SWITCHED = [
  { print: { type: 'model.request', sessionId: '{{session}}', payload: { providerId: 'deepseek', modelId: 'deepseek-flash' } } },
  { sleep: 30000 },
  { print: { type: 'turn.completed', sessionId: '{{session}}', payload: { resultType: 'success' } } },
  { print: { type: 'result', sessionId: '{{session}}', response: 'OK', usage: { inputTokens: 1, outputTokens: 1 } } },
];

test('glm submit: the CLI answering with another provider is login_required, the CLI stopped at once', t => {
  const z = zcodeHome(t);
  const s = probeScenario(t, SWITCHED);
  const started = Date.now();
  const out = submitGlm(t, ['--model', 'flash'], undefined, { ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env });
  assert.equal(out.r.code, 3, out.r.stdout + out.r.stderr);
  assert.equal(out.r.json.error.code, 'login_required');
  assert.match(out.r.json.error.message, /ZCode switched to deepseek \(deepseek\/deepseek-flash\)/);
  assert.match(out.r.json.error.message, /Z\.ai login does not work/);
  assert.match(out.r.json.error.message, /zcli\.cmd" login-key/);
  assert.deepEqual(out.tasks(), [], 'no task record');
  assert.ok(Date.now() - started < 25_000, 'the CLI is stopped, not waited for');
});

test('glm doctor --agent glm: login_live fails when the CLI answers with another provider', t => {
  const z = zcodeHome(t);
  const s = probeScenario(t, SWITCHED);
  const r = runCli(['doctor', '--agent', 'glm'], { env: { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's'), ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env } });
  const c = byName(r.json.checks)['glm: login_live'];
  assert.equal(c.ok, false);
  assert.match(c.detail, /^login_required: ZCode switched to deepseek/);
});

// CEA-24 R15, R16: another model of the same provider is no login matter, but the round would stop at once on it:
// submit refuses with model_mismatch and makes nothing — the plan request is not spent on a doomed round.
const SAME_PROVIDER = [{ print: { type: 'model.request', sessionId: '{{session}}', payload: { providerId: PROVIDER, modelId: 'GLM-5.3' } } }, ...SWITCHED.slice(1)];

test('glm submit: the CLI answering with another model of the same provider is model_mismatch (exit 3); no task, no login hint', t => {
  const z = zcodeHome(t);
  const s = probeScenario(t, SAME_PROVIDER);
  const out = submitGlm(t, ['--model', 'flash'], undefined, { ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env });
  assert.equal(out.r.code, 3, out.r.stdout + out.r.stderr);
  assert.equal(out.r.json.error.code, 'model_mismatch');
  assert.ok(out.r.json.error.message.includes(`requested ${FLASH}, the CLI runs ${PROVIDER}/GLM-5.3`), out.r.json.error.message);
  assert.doesNotMatch(out.r.json.error.message, /login-key/, 'not a login matter');
  assert.equal(out.changed, false, 'no branch, no worktree');
  assert.deepEqual(out.tasks(), [], 'no task record: the round is not spent');
});

test('glm doctor --agent glm: login_live is model_mismatch when the CLI answers with another model of the same provider', t => {
  const z = zcodeHome(t);
  const s = probeScenario(t, SAME_PROVIDER);
  const r = runCli(['doctor', '--agent', 'glm'], { env: { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's'), ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env } });
  const c = byName(r.json.checks)['glm: login_live'];
  assert.equal(c.ok, false);
  assert.match(c.detail, /^model_mismatch: requested /);
  assert.doesNotMatch(c.detail, /login-key/);
});

// R7: a dead login seen anywhere forgets the remembered check of that agent and provider.
const memoryFile = state => path.join(state, 'login-check.json');
const remembered = state => Object.keys(JSON.parse(fs.readFileSync(memoryFile(state), 'utf8')));

test('glm: login_required of doctor forgets the check remembered by submit; the next submit checks again', async t => {
  let state = null;
  t.after(() => state && workersGone(state)); // before the temp dirs: hooks run in order
  const plugin = pluginCopy(t);
  const dir = tmpDir(t);
  state = path.join(dir, 'state');
  const repo = tmpRepo(t);
  const z = zcodeHome(t);
  const statement = path.join(dir, 'statement.md');
  fs.writeFileSync(statement, 'Задача\n');
  let s = probeScenario(t);
  let n = 0;
  const env = () => ({ AGENT_TASK_STATE_DIR: state, ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: s.file, ...z.env });
  const submit = () => runCli(['submit', '--agent', 'glm', '--repo', repo, '--base', 'master', '--statement', statement, '--request-id', `r${++n}`, '--model', 'flash'],
    { entry: plugin.entry, env: env() });
  const first = submit();
  assert.equal(first.code, 0, first.stdout + first.stderr);
  assert.deepEqual(remembered(state), [`glm ${PROVIDER}`]);
  s = probeScenario(t, LOGIN_FAILED);
  runCli(['doctor', '--agent', 'glm'], { entry: plugin.entry, env: env() });
  assert.deepEqual(remembered(state), [], 'forgotten by the failed doctor check');
  assert.equal(submit().code, 3, 'checked again: the remembered pass would let it through');
  assert.equal(s.probes().length, 2, 'doctor and submit');
});

for (const [name, steps, reason] of [
  ['login_required', [{ stderr: LOGIN_ERROR }, { exit: 1 }], 'login_required'],
  ['model_mismatch (ZCode switched to another provider)', [ev.title(), { print: { type: 'model.request', sessionId: '{{session}}', payload: { providerId: 'deepseek', modelId: 'deepseek-flash' } } }, { sleep: 30000 }], 'model_mismatch'],
]) {
  test(`glm through the worker: a round ending ${name} forgets the remembered login check of its provider`, t => {
    const s = setup(t);
    const state = path.dirname(path.dirname(s.taskDir('x')));
    fs.mkdirSync(state, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(memoryFile(state), JSON.stringify({ [`glm ${PROVIDER}`]: { at: now, stamp: 'a' }, 'glm other': { at: now, stamp: 'b' } }));
    s.addTask('CEA-L', { statement: 'x' });
    s.scenario('CEA-L', steps);
    s.worker('CEA-L', s.open('CEA-L'));
    assert.equal(s.result('CEA-L', 1).reason, reason);
    assert.deepEqual(remembered(state), ['glm other'], 'only the provider of the task is forgotten');
  });
}

// R1: the temp dir of the check may stay busy on Windows (a process the CLI left); the check still answers.
test('login check: a temp dir that cannot be removed is reported, not thrown', async t => {
  const held = [];
  t.after(() => held.forEach(child => child.kill()));
  const adapter = { supports: { login_check: true },
    resolveCli: () => ({ script: '-e', version: null }),
    envRules: () => ({ strip: [], set: {} }),
    // A process left with its cwd in the check's dir: Windows will not remove the dir.
    prepareLaunch: ctx => { held.push(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { cwd: ctx.worktree, stdio: 'ignore', windowsHide: true })); return { args: ['0'], env: {} }; },
    parseLine: () => null,
    finish: () => ({ status: 'completed', reason: null }) };
  const lines = [];
  const ctx = { env: cleanEnv(), config: () => ({ agents: {}, env_keep: [] }), stderr: s => lines.push(s), stateRoot: () => tmpDir(t) };
  const r = await checkLogin({ agent: 'fake', adapter, ctx, model: 'p/m', effort: null });
  assert.equal(r.ok, true);
  if (process.platform === 'win32') assert.match(lines.join(''), /could not remove/);
});

// CEA-24 R9: "never throws" — also for a memory file that holds JSON but not an object, and without a state root.
test('forgetLogin: a memory file with JSON that is not an object, or no state root, is no throw', t => {
  for (const text of ['5', '"x"', 'null', '[1]', 'true']) {
    const state = tmpDir(t);
    fs.writeFileSync(path.join(state, 'login-check.json'), text);
    assert.doesNotThrow(() => forgetLogin({ stateRoot: state, agent: 'glm', model: 'p/m', stderr: () => {} }), text);
  }
  const lines = [];
  assert.doesNotThrow(() => forgetLogin({ stateRoot: undefined, agent: 'glm', model: 'p/m', stderr: s => lines.push(s) }));
  assert.match(lines.join(''), /login check memory/);
});

// A module of the check whose CLI runs `node -e <code>`; finish gets the stderr file.
function scriptAdapter(code, onFinish = () => {}) {
  return { supports: { login_check: true },
    resolveCli: () => ({ script: '-e', version: null }),
    envRules: () => ({ strip: [], set: {} }),
    prepareLaunch: () => ({ args: [code], env: {} }),
    parseLine: () => null,
    finish: ctx => { onFinish(ctx); return { status: 'completed', reason: null }; } };
}
const checkCtx = (t, env = {}) => ({ env: cleanEnv(env), config: () => ({ agents: {}, env_keep: [] }), stderr: () => {}, stateRoot: () => tmpDir(t) });

// CEA-24 R10: the CLI is gone but a process it left holds its output open — no 'close'; the check still answers.
test('login check: after the CLI is stopped the check answers within a second limit, even when its output stays open', async t => {
  const pidFile = path.join(tmpDir(t), 'pid');
  t.after(() => { try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* gone */ } });
  const code = `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 25000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); c.unref();`;
  const started = Date.now();
  const r = await checkLogin({ agent: 'fake', adapter: scriptAdapter(code), ctx: checkCtx(t, { AGENT_TASK_LOGIN_CHECK_TIMEOUT_MS: '1000' }), model: 'p/m', effort: null });
  assert.equal(r.reason, 'timeout');
  assert.ok(Date.now() - started < 15_000, `answered after ${Date.now() - started} ms`);
});

// CEA-24 R11: stderr of the CLI is kept up to 16 MB, its end (where the error is).
test('login check: the stderr of the CLI is kept up to 16 MB, its tail', async t => {
  let size = 0; let tail = '';
  const code = "process.stderr.write('a'.repeat(20 * 1024 * 1024)); process.stderr.write('THE END');";
  const adapter = scriptAdapter(code, ({ stderr_path }) => { size = fs.statSync(stderr_path).size; tail = fs.readFileSync(stderr_path, 'utf8').slice(-7); });
  const r = await checkLogin({ agent: 'fake', adapter, ctx: checkCtx(t), model: 'p/m', effort: null });
  assert.equal(r.ok, true);
  assert.ok(size > 0 && size <= 16 * 1024 * 1024, String(size));
  assert.equal(tail, 'THE END');
});

// CEA-27 R19: providers compare as models do (login-check.mjs, worker.mjs: case-insensitive).
test('glm loginFallback: the provider is compared without case, as the model is', () => {
  assert.equal(glm.loginFallback({ requested: 'ZAI/glm-5', actual: 'zai/glm-4.6' }), null);
  assert.equal(glm.loginFallback({ requested: 'zai/glm-5', actual: ' Zai/glm-4.6' }), null);
  assert.match(glm.loginFallback({ requested: 'zai/glm-5', actual: 'deepseek/deepseek-flash' }), /^ZCode switched to deepseek /);
});
