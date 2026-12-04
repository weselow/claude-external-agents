import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveStateRoot, userConfigPath, loadConfig } from '../lib/config.mjs';
import { tmpDir, repoRoot } from './helpers.mjs';

test('state root: AGENT_TASK_STATE_DIR wins and is made absolute', () => {
  const root = resolveStateRoot({ AGENT_TASK_STATE_DIR: 'rel/state', LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\H');
  assert.equal(root, path.resolve('rel/state'));
});

test('state root: Windows default is %LOCALAPPDATA%\\agent-task', () => {
  assert.equal(resolveStateRoot({ LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\H'), path.join('C:\\L', 'agent-task'));
});

test('state root: Windows without LOCALAPPDATA fails with a hint', () => {
  assert.throws(() => resolveStateRoot({}, 'win32', 'C:\\H'), e => e.code === 'internal' && /AGENT_TASK_STATE_DIR/.test(e.message));
});

test('state root: other OS use XDG_STATE_HOME, then ~/.local/state', () => {
  assert.equal(resolveStateRoot({ XDG_STATE_HOME: '/x' }, 'linux', '/home/u'), path.join('/x', 'agent-task'));
  assert.equal(resolveStateRoot({}, 'linux', '/home/u'), path.join('/home/u', '.local', 'state', 'agent-task'));
});

test('user config path: AGENT_TASK_CONFIG, else <state_root>/config.json', () => {
  assert.equal(userConfigPath({ AGENT_TASK_CONFIG: 'my.json' }, '/s'), path.resolve('my.json'));
  assert.equal(userConfigPath({}, '/s'), path.join('/s', 'config.json'));
});

test('config: shipped defaults match spec section 11', () => {
  const { values } = loadConfig({ pluginRoot: repoRoot, env: {}, stateRoot: '/nonexistent-state' });
  assert.equal(values.timeout_sec, 3600);
  assert.equal(values.stall_timeout_sec, 0);
  assert.equal(values.verify_timeout_sec, 900);
  assert.equal(values.max_rounds, 5);
  assert.deepEqual(values.env_keep, []);
  assert.deepEqual(values.git_identity, { name: 'agent-task', email: 'agent-task@localhost' });
  assert.equal(values.worktrees_root, null);
  assert.equal(values.notify, null);
  assert.equal(values.worker_launch, 'auto');
  assert.equal(values.agents.codex.sandbox, 'workspace-write');
  assert.equal(values.agents.codex.ignore_user_config, false);
  assert.equal(values.agents.glm.max_inline_prompt_chars, 30000);
});

test('config: user layer goes over defaults, nested objects merge, arrays replace', t => {
  const state = tmpDir(t);
  fs.writeFileSync(path.join(state, 'config.json'), '\uFEFF' + JSON.stringify({
    max_rounds: 7, env_keep: ['HTTP_PROXY'], agents: { codex: { sandbox: 'read-only' } },
  }).replace(/,/g, ',\r\n'));
  const { values, userPath, userLoaded } = loadConfig({ pluginRoot: repoRoot, env: {}, stateRoot: state });
  assert.equal(values.max_rounds, 7);
  assert.equal(values.timeout_sec, 3600);
  assert.deepEqual(values.env_keep, ['HTTP_PROXY']);
  assert.equal(values.agents.codex.sandbox, 'read-only');
  assert.equal(values.agents.codex.ignore_user_config, false);
  assert.equal(values.agents.glm.max_inline_prompt_chars, 30000);
  assert.equal(userPath, path.join(state, 'config.json'));
  assert.equal(userLoaded, true);
});

test('config: AGENT_TASK_CONFIG points to the user file; a missing explicit file is an error', t => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'u.json');
  fs.writeFileSync(file, JSON.stringify({ timeout_sec: 60 }));
  assert.equal(loadConfig({ pluginRoot: repoRoot, env: { AGENT_TASK_CONFIG: file }, stateRoot: dir }).values.timeout_sec, 60);
  assert.throws(() => loadConfig({ pluginRoot: repoRoot, env: { AGENT_TASK_CONFIG: path.join(dir, 'none.json') }, stateRoot: dir }),
    e => e.code === 'internal' && e.message.includes('none.json'));
});

test('config: missing default user file means defaults only', t => {
  const { userLoaded } = loadConfig({ pluginRoot: repoRoot, env: {}, stateRoot: tmpDir(t) });
  assert.equal(userLoaded, false);
});

test('config: invalid JSON and wrong types fail with the file path', t => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{ nope');
  assert.throws(() => loadConfig({ pluginRoot: repoRoot, env: {}, stateRoot: dir }), e => e.code === 'internal' && e.message.includes(file));
  for (const bad of [{ timeout_sec: 0 }, { stall_timeout_sec: -1 }, { max_rounds: '5' }, { env_keep: 'X' },
    { git_identity: { name: 'a' } }, { worktrees_root: 5 }, { agents: [] }, { worker_launch: 'schtasks' }, []]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    assert.throws(() => loadConfig({ pluginRoot: repoRoot, env: {}, stateRoot: dir }), e => e.code === 'internal' && e.message.includes(file), JSON.stringify(bad));
  }
});
