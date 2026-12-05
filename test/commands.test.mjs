import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, tmpRepo, pluginCopy, pluginRoot, repoRoot, runCli, git } from './helpers.mjs';

const MODELS = {
  codex: { default: 'gpt-test', models: [{ id: 'gpt-test', aliases: [], reasoning_levels: ['low', 'high'], default_level: 'high', enabled: true }] },
  glm: {
    default: 'acc/GLM-5.4',
    models: [
      { id: 'acc/GLM-5.4', aliases: ['glm-5.4'], reasoning_levels: ['low', 'high', 'max'], default_level: 'high', enabled: true },
      { id: 'acc/GLM-Old', aliases: ['old'], reasoning_levels: ['high'], default_level: 'high', enabled: false },
    ],
  },
};

// A repo, a statement and a state dir that does not exist yet: nothing may appear in either.
function submitSetup(t) {
  const plugin = pluginCopy(t, { models: MODELS });
  const repo = tmpRepo(t);
  const dir = tmpDir(t);
  const statement = path.join(dir, 'statement.md');
  fs.writeFileSync(statement, 'Задача\n');
  const state = path.join(dir, 'state');
  const snapshot = () => [git(repo, 'branch', '--list'), git(repo, 'worktree', 'list'), git(repo, 'status', '--porcelain')];
  const submit = (...extra) => runCli(['submit', '--repo', repo, '--base', 'master', '--statement', statement,
    '--request-id', 'r1', '--task-id', 'CEA-99', ...extra], { entry: plugin.entry, env: { AGENT_TASK_STATE_DIR: state } });
  return { repo, state, statement, snapshot, submit, before: snapshot() };
}

const CHECK_20 = [
  ['unknown agent', ['--agent', 'nope'], 'bad_args'],
  ['unknown model', ['--agent', 'glm', '--model', 'no-such-model'], 'unknown_model'],
  ['disabled model', ['--agent', 'glm', '--model', 'old'], 'bad_args'],
  ['wrong effort', ['--agent', 'glm', '--model', 'glm-5.4', '--effort', 'turbo'], 'bad_args'],
  ['wrong effort for the default model', ['--agent', 'codex', '--effort', 'max'], 'bad_args'],
  ['option the module does not support', ['--agent', 'codex', '--disallow', 'Bash'], 'unsupported_option'],
];

for (const [name, args, errorCode] of CHECK_20) {
  test(`check 20: ${name} — ${errorCode}, exit 2, nothing created`, t => {
    const s = submitSetup(t);
    const r = s.submit(...args);
    assert.equal(r.code, 2, r.stderr);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error.code, errorCode);
    assert.equal(fs.existsSync(s.state), false, 'state root must not be created');
    assert.deepEqual(s.snapshot(), s.before, 'repository must not change');
  });
}

test('check 20: the same via --input', t => {
  const s = submitSetup(t);
  const input = JSON.stringify({ agent: 'codex', base: 'master', statement: s.statement, request_id: 'r1', disallow: 'Bash' });
  const r = runCli(['submit', '--input', '-'], { entry: pluginCopy(t, { models: MODELS }).entry, env: { AGENT_TASK_STATE_DIR: s.state }, input });
  assert.equal(r.code, 2);
  assert.equal(r.json.error.code, 'unsupported_option');
  assert.equal(fs.existsSync(s.state), false);
});

test('submit: a missing statement file is bad_args before anything is created', t => {
  const s = submitSetup(t);
  fs.rmSync(s.statement);
  const r = s.submit('--agent', 'glm');
  assert.equal(r.code, 2);
  assert.match(r.json.error.message, /statement/);
  assert.equal(fs.existsSync(s.state), false);
});

test('submit: valid inputs pass validation — model and effort resolved, --disallow allowed for glm', async t => {
  const { validate } = await import('../plugin/runner/lib/commands/submit.mjs');
  const s = submitSetup(t);
  const out = await validate({ agent: 'glm', disallow: 'Bash', effort: 'max', statement: s.statement }, { models: () => MODELS, env: {} });
  assert.deepEqual({ model: out.model, effort: out.effort }, { model: 'acc/GLM-5.4', effort: 'max' });
});

test('models list: every agent with its default and models; --agent filters', t => {
  const { entry } = pluginCopy(t, { models: MODELS });
  const env = { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's') };
  const all = runCli(['models', 'list'], { entry, env });
  assert.equal(all.code, 0);
  assert.deepEqual(all.json, { ok: true, agents: MODELS }, 'the test stand-in fake is not shown to users');
  assert.equal(runCli(['models', 'list', '--agent', 'fake'], { entry, env }).json.error.code, 'bad_args');
  const tests = runCli(['models', 'list', '--agent', 'fake'], { entry, env: { ...env, AGENT_TASK_TEST_ADAPTERS: '1' } });
  assert.deepEqual(tests.json, { ok: true, agents: { fake: { default: null, models: [] } } });
  const glm = runCli(['models', 'list', '--agent', 'glm'], { entry, env });
  assert.deepEqual(glm.json, { ok: true, agents: { glm: MODELS.glm } });
  const bad = runCli(['models', 'list', '--agent', 'nope'], { entry, env });
  assert.equal(bad.code, 2);
  assert.equal(bad.json.error.code, 'bad_args');
});

// What the marketplace installs is plugin/ alone ("source": "./plugin"): the runner must not reach outside it.
test('models list from a copy of plugin/ alone: the installed plugin works by itself', t => {
  const root = tmpDir(t, 'agent-task-installed-');
  fs.cpSync(pluginRoot, path.join(root, 'plugin'), { recursive: true });
  const entry = path.join(root, 'plugin', 'runner', 'agent-task.mjs');
  const r = runCli(['models', 'list'], { entry, env: { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's') } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.deepEqual(Object.keys(r.json.agents).sort(), ['codex', 'glm']);
  assert.ok(r.json.agents.glm.models.length > 0, 'the shipped models.json is read from the copy');
});

test('models list: an agent missing from models.json shows an empty section', t => {
  const { entry } = pluginCopy(t, { models: { glm: MODELS.glm } });
  const r = runCli(['models', 'list', '--agent', 'codex'], { entry, env: { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's') } });
  assert.deepEqual(r.json.agents, { codex: { default: null, models: [] } });
});

test('doctor: common checks pass here; module checks report what is missing', t => {
  const state = path.join(tmpDir(t), 's');
  const r = runCli(['doctor'], { env: { AGENT_TASK_STATE_DIR: state } });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  const byName = Object.fromEntries(r.json.checks.map(c => [c.name, c]));
  for (const name of ['node', 'sqlite', 'git', 'state_root', 'config', 'models']) {
    assert.equal(byName[name]?.ok, true, `${name}: ${JSON.stringify(byName[name])}`);
  }
  assert.ok(byName.state_root.detail.includes(state));
  for (const c of r.json.checks) assert.deepEqual(Object.keys(c).sort(), ['detail', 'name', 'ok']);
  assert.ok(r.json.checks.some(c => c.name.startsWith('codex')));
  assert.equal(r.json.checks.some(c => c.name.startsWith('fake')), false, 'the test stand-in is not shown to users');
  assert.doesNotMatch(byName.models.detail, /fake/);
  assert.equal(r.json.healthy, r.json.checks.every(c => c.ok));
});

test('doctor --agent fake: bad_args for users; with AGENT_TASK_TEST_ADAPTERS=1 one check "fake: cli"', t => {
  const env = { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's') };
  assert.equal(runCli(['doctor', '--agent', 'fake'], { env }).json.error.code, 'bad_args');
  const r = runCli(['doctor', '--agent', 'fake'], { env: { ...env, AGENT_TASK_TEST_ADAPTERS: '1' } });
  assert.deepEqual(r.json.checks.filter(c => c.name.startsWith('fake')).map(c => c.name), ['fake: cli']);
});

// CEA-20: --repo reaches the module: codex probes its sandbox in that folder; a folder that is not there is bad_args.
test('doctor --agent codex --repo: the module gets the folder; a missing folder is bad_args', t => {
  const dir = tmpDir(t);
  const scenario = path.join(dir, 'scenario.json');
  fs.writeFileSync(scenario, '{}');
  const env = { AGENT_TASK_STATE_DIR: path.join(dir, 's'), CODEX_CLI_PATH: path.join(repoRoot, 'test', 'fake-codex.mjs'), AGENT_FAKE_SCENARIO: scenario };
  const r = runCli(['doctor', '--agent', 'codex', '--repo', dir], { env });
  assert.equal(r.code, 0, r.stderr);
  const check = r.json.checks.find(c => c.name === 'codex: sandbox_repo');
  assert.ok(check, JSON.stringify(r.json.checks));
  assert.equal(check.ok, true, check.detail);
  const missing = runCli(['doctor', '--agent', 'codex', '--repo', path.join(dir, 'nope')], { env });
  assert.equal(missing.code, 2);
  assert.equal(missing.json.error.code, 'bad_args');
});

test('doctor --agent glm: only that module; a broken user config is a failed check, not a crash', t => {
  const dir = tmpDir(t);
  const cfg = path.join(dir, 'bad.json');
  fs.writeFileSync(cfg, '{ nope');
  const r = runCli(['doctor', '--agent', 'glm'], { env: { AGENT_TASK_STATE_DIR: path.join(dir, 's'), AGENT_TASK_CONFIG: cfg } });
  assert.equal(r.code, 0);
  assert.equal(r.json.healthy, false);
  const config = r.json.checks.find(c => c.name === 'config');
  assert.equal(config.ok, false);
  assert.ok(config.detail.includes(cfg));
  assert.equal(r.json.checks.some(c => c.name.startsWith('codex')), false);
  assert.ok(r.json.checks.some(c => c.name.startsWith('glm')));
});
