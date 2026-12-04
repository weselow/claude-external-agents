// agent-task list (docs/spec.md, section 4.8; check 25): the tasks of one repository and their states, over the
// fake agent. Every round runs in a real detached worker, as in skill.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mergeConfig, readJsonFile } from '../plugin/runner/lib/config.mjs';
import { samePath } from '../plugin/runner/lib/git.mjs';
import { REPORT } from './fixtures.mjs';
import { git, pluginCopy, pluginRoot, repoRoot, runCli, tmpDir, tmpRepo, workersGone } from './helpers.mjs';

const FAKE_CLI = path.join(repoRoot, 'test', 'fake-cli.mjs');
const DEFAULTS = readJsonFile(path.join(pluginRoot, 'config', 'config.json'));
const MODELS = { fake: { default: 'fake/model-a', models: [
  { id: 'fake/model-a', aliases: ['a'], reasoning_levels: ['low', 'high'], default_level: 'high', enabled: true }] } };
const reportText = 'Done.\n\x60\x60\x60json\n' + JSON.stringify(REPORT) + '\n\x60\x60\x60\n';

/** A plugin copy with the fake agent, a state dir and a way to run commands and tasks in any repository. */
function setup(t) {
  let state = null;
  t.after(() => state && workersGone(state)); // registered first: hooks run in order, the temp dirs go after it
  const dir = tmpDir(t, 'agent-task-list-');
  state = path.join(dir, 'state');
  const plugin = pluginCopy(t, { models: MODELS, config: mergeConfig(DEFAULTS,
    { worktrees_root: path.join(dir, 'wt'), agents: { fake: { script: FAKE_CLI } } }) });
  const statement = path.join(dir, 'statement.md');
  fs.writeFileSync(statement, 'Statement.\n');
  const scenario = path.join(dir, 'scenario.json');
  const env = { AGENT_TASK_STATE_DIR: state, AGENT_TASK_TEST_ADAPTERS: '1', AGENT_FAKE_SCENARIO: scenario, AGENT_TASK_TEST_POLL_MS: '200' };
  const cli = (args, cwd) => runCli(args, { entry: plugin.entry, env, cwd });
  /** One finished round (submit --wait) of task_id in repo. */
  const submit = (repo, task_id) => {
    fs.writeFileSync(scenario, JSON.stringify({ steps: [{ print: { type: 'session', id: 'sess-' + task_id } },
      { write: { path: task_id + '.txt', content: task_id + '\n' } }, { print: { type: 'result', text: reportText } }] }));
    const r = cli(['submit', '--agent', 'fake', '--base', 'master', '--statement', statement, '--request-id', 'req-' + task_id,
      '--task-id', task_id, '--wait'], repo);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  };
  return { dir, state, cli, submit };
}

const ids = r => r.json.tasks.map(x => x.task_id);

test('check 25: list with no state yet is an empty list and creates nothing', t => {
  const s = setup(t);
  const repo = tmpRepo(t);
  const r = s.cli(['list'], repo);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(samePath(r.json.repo, repo), r.json.repo);
  assert.deepEqual([r.json.ok, r.json.filter, r.json.tasks], [true, 'active', []]);
  assert.equal(fs.existsSync(s.state), false, 'the state root must not be created');
});

test('check 25: list shows open tasks by default, --all the closed ones too; each with its state, last round and next_action', t => {
  const s = setup(t);
  const repo = tmpRepo(t);
  s.submit(repo, 'CEA-L1');
  s.submit(repo, 'CEA-L2');
  assert.equal(s.cli(['accept', 'CEA-L1'], repo).code, 0);

  const active = s.cli(['list'], repo);
  assert.equal(active.code, 0, active.stdout + active.stderr);
  assert.equal(active.json.filter, 'active');
  assert.deepEqual(ids(active), ['CEA-L2']);
  const [open] = active.json.tasks;
  assert.deepEqual([open.agent, open.state, open.rounds, open.next_action], ['fake', 'open', 1, 'review']);
  assert.deepEqual([open.last_round.round, open.last_round.status, open.last_round.reason], [1, 'completed', null]);
  assert.equal(open.model, 'fake/model-a');
  assert.equal(open.effort, 'high');
  assert.ok(open.title && open.branch && open.worktree && open.created_at && Number.isInteger(open.max_rounds), JSON.stringify(open));
  assert.equal(s.cli(['list', '--active'], repo).json.filter, 'active');

  const all = s.cli(['list', '--all'], repo);
  assert.equal(all.json.filter, 'all');
  assert.deepEqual(ids(all), ['CEA-L1', 'CEA-L2'], 'in the order of creation');
  const [accepted] = all.json.tasks;
  assert.deepEqual([accepted.state, accepted.next_action, accepted.rounds], ['accepted', 'none', 1]);
});

test('check 25: list shows only the tasks of the repository — the current one or --repo', t => {
  const s = setup(t);
  const one = tmpRepo(t);
  const two = tmpRepo(t);
  s.submit(one, 'CEA-L3');
  s.submit(two, 'CEA-L4');
  assert.deepEqual(ids(s.cli(['list'], one)), ['CEA-L3']);
  assert.deepEqual(ids(s.cli(['list'], two)), ['CEA-L4']);
  const away = tmpDir(t);
  const by = s.cli(['list', '--repo', two], away);
  assert.equal(by.code, 0, by.stdout + by.stderr);
  assert.deepEqual(ids(by), ['CEA-L4']);
  const sub = path.join(one, 'sub');
  fs.mkdirSync(sub);
  assert.deepEqual(ids(s.cli(['list'], sub)), ['CEA-L3'], 'a subfolder is the same repository');
});

test('check 25: a linked worktree of the repository lists the tasks of its main repository', t => {
  const s = setup(t);
  const repo = tmpRepo(t);
  s.submit(repo, 'CEA-L5');
  const linked = path.join(tmpDir(t), 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', linked);
  assert.deepEqual(ids(s.cli(['list'], linked)), ['CEA-L5']);
});

test('check 25: list outside a repository without --repo is bad_args (exit 2)', t => {
  const s = setup(t);
  const r = s.cli(['list'], tmpDir(t));
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(r.json.error.code, 'bad_args');
  assert.equal(fs.existsSync(s.state), false);
});
