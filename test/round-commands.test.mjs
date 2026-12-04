// Checks 4-11 of docs/spec.md, section 14 (and the submit side of 18 and 19): submit, status, result,
// revise and --wait end to end over the fake agent. Every round runs in a real detached worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mergeConfig, readJsonFile } from '../plugin/runner/lib/config.mjs';
import { repoLock } from '../plugin/runner/lib/git.mjs';
import { isAlive, killTree } from '../plugin/runner/lib/proc.mjs';
import { openStore } from '../plugin/runner/lib/store.mjs';
import { NASTY, NASTY_NORMALIZED, REPORT } from './fixtures.mjs';
import { cleanEnv, git, pluginCopy, pluginRoot, repoRoot, runCli, tmpDir, tmpRepo } from './helpers.mjs';

const FAKE_CLI = path.join(repoRoot, 'test', 'fake-cli.mjs');
const DEFAULTS = readJsonFile(path.join(pluginRoot, 'config', 'config.json'));
const ID = 'CEA-77';
const MODEL_A = 'fake/model-a';
const MODEL_B = 'fake/model-b';
const MODELS = {
  fake: {
    default: MODEL_A,
    models: [
      { id: MODEL_A, aliases: ['a'], reasoning_levels: ['low', 'high'], default_level: 'high', enabled: true },
      { id: MODEL_B, aliases: ['b'], reasoning_levels: [], enabled: true },
    ],
  },
};
const REVISED = Object.freeze({ ...REPORT, remarks_addressed: [{ item: 'замечание', resolution: 'исправлено' }] });

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await cond()) return true;
  return Boolean(await cond());
}

const session = id => ({ print: { type: 'session', id } });
const model = id => ({ print: { type: 'model', id } });
const reportText = (report = REPORT) => 'Готово.\n\x60\x60\x60json\n' + JSON.stringify(report, null, 2) + '\n\x60\x60\x60\n';
const result = (report = REPORT) => ({ print: { type: 'result', text: reportText(report), usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 } } });
const write = file => ({ write: { path: file, content: file + '\n' } });
/** A round that ends well: session, model, one new file, the report. */
const done = (sess, file, { report = REPORT, mdl = MODEL_A, wait = 0 } = {}) =>
  [session(sess), model(mdl), ...(wait ? [{ sleep: wait }] : []), write(file), result(report)];

function withStore(state, fn) {
  const store = openStore(state);
  try { return fn(store); } finally { store.close(); }
}

// Workers live in the state root (their cwd): stop them and wait for them before the temp dirs go.
async function stopWorkers(state) {
  if (!state || !fs.existsSync(path.join(state, 'agent-task.db'))) return;
  const procs = withStore(state, st => st.listTasks().flatMap(task => st.listRounds(task.task_id)).flatMap(r =>
    [[r.worker_pid, r.started_at ?? null], [r.cli_pid, r.cli_started_at]]).filter(([pid]) => pid));
  // Only processes still ours are waited for: a pid Windows has given to another process meanwhile is not.
  const ours = procs.filter(([pid, at]) => isAlive(pid, at));
  for (const [pid, at] of ours) killTree(pid, at);
  await until(() => ours.every(([pid]) => !isAlive(pid)), 10_000);
}

/**
 * A plugin copy with the fake agent, a repository, a statement and a state dir. Commands run with cwd in the
 * repository, so --repo is left to its default. Worktrees go under the temp dir (worktrees_root).
 */
function setup(t, { config = {} } = {}) {
  let state = null;
  t.after(() => stopWorkers(state)); // registered first: hooks run in order, the temp dirs go after it
  const dir = tmpDir(t, 'agent-task-round-');
  state = path.join(dir, 'state');
  const plugin = pluginCopy(t, { models: MODELS, config: mergeConfig(DEFAULTS,
    mergeConfig({ worktrees_root: path.join(dir, 'wt'), agents: { fake: { script: FAKE_CLI } } }, config)) });
  const repo = tmpRepo(t);
  const files = { statement: path.join(dir, 'statement.md'), remarks: path.join(dir, 'remarks.md'),
    scenario: path.join(dir, 'scenario.json'), record: path.join(dir, 'record.jsonl') };
  fs.writeFileSync(files.statement, 'Сделай файл.\n');
  fs.writeFileSync(files.remarks, 'Поправь файл.\n');
  const env = { AGENT_TASK_STATE_DIR: state, AGENT_TASK_TEST_ADAPTERS: '1', AGENT_FAKE_SCENARIO: files.scenario, AGENT_TASK_TEST_POLL_MS: '200' };
  const s = {
    dir, repo, state, files, env, plugin, base: git(repo, 'rev-parse', 'HEAD'),
    scenario: (steps, file = files.scenario) => fs.writeFileSync(file, JSON.stringify({ record: files.record, steps })),
    cli: (args, extraEnv = {}) => runCli(args, { entry: plugin.entry, env: { ...env, ...extraEnv }, cwd: repo }),
    submit: (extra = [], extraEnv) => s.cli(['submit', '--agent', 'fake', '--base', 'master', '--statement', files.statement,
      '--request-id', 'req-1', '--task-id', ID, ...extra], extraEnv),
    revise: (round, request_id, extra = []) => s.cli(['revise', ID, '--round', String(round), '--request-id', request_id,
      '--remarks', files.remarks, ...extra]),
    records: () => (fs.existsSync(files.record) ? fs.readFileSync(files.record, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []),
    row: (n, id = ID) => withStore(state, st => st.getRound(id, n)),
    task: (id = ID) => withStore(state, st => st.getTask(id)),
    /** Starts a command without waiting for it; done resolves {code, stdout} when it ends. */
    start(args, extraEnv = {}) {
      const child = spawn(process.execPath, [plugin.entry, ...args], { env: cleanEnv({ ...env, ...extraEnv }), cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', c => { stdout += c; });
      child.stderr.resume();
      const done = new Promise(resolve => child.on('close', code => resolve({ code, stdout })));
      return { child, done };
    },
  };
  return s;
}

const roundDone = (s, n = 1, id = ID) => until(() => {
  const st = s.row(n, id)?.status;
  return st && !['queued', 'running'].includes(st);
});

test('check 4: submit without --wait answers at once, the round goes on in a detached worker; status right after it does not lose the round', async t => {
  const s = setup(t);
  s.scenario(done('s1', 'a.txt', { wait: 2500 }));
  const r = s.submit([], { AGENT_TASK_TEST_LOST_AFTER_MS: '3000' });
  assert.equal(r.code, 0, r.stderr);
  const wt = path.join(s.dir, 'wt', path.basename(s.repo), ID);
  const { status, ...rest } = r.json;
  assert.ok(['queued', 'running'].includes(status), status);
  assert.deepEqual(rest, { ok: true, duplicate: false, replaced_failed: false, task_id: ID, agent: 'fake', round: 1, repo: s.repo,
    worktree: wt, branch: 'fake/' + ID, base_ref: 'master', base_sha: s.base, model: MODEL_A, effort: 'high', session_id: null });
  assert.ok(fs.existsSync(path.join(wt, 'README.md')), 'the worktree is checked out');
  assert.equal(git(s.repo, 'rev-parse', 'refs/heads/fake/' + ID), s.base);
  assert.equal(fs.readFileSync(path.join(s.state, 'tasks', ID, 'statement.md'), 'utf8'), 'Сделай файл.\n');
  assert.equal(s.task().title, 'Сделай файл.');

  const st = s.cli(['status', ID], { AGENT_TASK_TEST_LOST_AFTER_MS: '3000' });
  assert.equal(st.code, 0, st.stderr);
  assert.equal(st.json.next_action, 'wait');
  assert.ok(['queued', 'running'].includes(st.json.rounds[0].status), 'not lost: ' + JSON.stringify(st.json.rounds[0]));
  assert.ok(st.json.rounds[0].worker_pid > 0, 'submit wrote the worker pid');

  const w = s.cli(['result', ID, '--wait']);
  assert.equal(w.code, 0, w.stderr);
  assert.equal(w.json.round.status, 'completed', 'the worker outlived the submit command');
  assert.equal(s.records().length, 1);
  assert.equal(s.cli(['status', ID]).json.next_action, 'review');
});

test('check 5: submit --wait ends with the round and prints result', t => {
  const s = setup(t);
  s.scenario(done('s1', 'a.txt'));
  const r = s.submit(['--wait']);
  assert.equal(r.code, 0, r.stderr);
  const j = r.json;
  assert.equal(j.ok, true);
  assert.deepEqual(j.task, { task_id: ID, agent: 'fake', state: 'open', repo: s.repo, branch: 'fake/' + ID,
    worktree: path.join(s.dir, 'wt', path.basename(s.repo), ID), base_ref: 'master', base_sha: s.base, model: MODEL_A,
    effort: 'high', title: 'Сделай файл.', rounds: 1, max_rounds: 5 });
  assert.equal(j.round.round, 1);
  assert.equal(j.round.request_id, 'req-1');
  assert.equal(j.round.kind, 'first');
  assert.equal(j.round.status, 'completed');
  assert.equal(j.round.reason, null);
  assert.equal(j.round.session_id, 's1');
  assert.equal(j.round.exit_code, 0);
  assert.equal(j.round.actual_model, MODEL_A);
  assert.ok(j.round.started_at && j.round.finished_at && Number.isInteger(j.round.duration_sec));
  assert.equal(j.round.snapshot_sha, git(s.repo, 'rev-parse', 'refs/agent-task/' + ID + '/r1'));
  assert.deepEqual(j.report.json, REPORT);
  assert.equal(j.report.text, reportText());
  assert.ok(fs.existsSync(j.report.md_path) && fs.existsSync(j.report.json_path));
  assert.deepEqual(j.diff.files, [{ status: 'A', path: 'a.txt', added: 1, deleted: 0 }]);
  assert.match(j.diff.stat, /a\.txt/);
  assert.equal(j.diff.check_ok, true);
  assert.equal(j.diff.patch, null, 'the patch is embedded only with --include patch');
  assert.ok(fs.existsSync(j.diff.full_patch_path) && fs.existsSync(j.diff.round_patch_path));
  assert.deepEqual(j.checks, { setup: null, verify: [] });
  assert.deepEqual(j.usage, { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0, context_used: null, context_window: null });
  assert.ok(Array.isArray(j.warnings));
  for (const key of ['round_dir', 'events', 'stderr', 'result']) assert.ok(path.isAbsolute(j.paths[key]), key);
  assert.ok(fs.existsSync(j.paths.result));
  assert.equal(j.next_action, 'review');
});

const ENDINGS = [
  ['an agent error', [session('s1'), { stderr: 'boom' }, { exit: 1 }], [], 'failed', 'cli_error'],
  ['a timeout', [session('s1'), { sleep: 30_000 }], ['--timeout', '1'], 'timeout', null],
  ['a stop', [session('s1'), { exit: 143 }], [], 'terminated', 'exit 143'],
];
for (const [name, steps, args, status, reason] of ENDINGS) {
  test('check 5: ' + name + ' also ends submit --wait, with exit code 5 and the result', t => {
    const s = setup(t);
    s.scenario(steps);
    const r = s.submit(['--wait', ...args]);
    assert.equal(r.code, 5, r.stderr);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.round.status, status);
    assert.equal(r.json.round.reason, reason);
    assert.equal(r.json.round.session_id, 's1');
    assert.equal(r.json.next_action, 'revise_or_abort');
    assert.equal(s.cli(['result', ID, '--wait']).code, 5, 'result --wait of such a round is 5 too');
    assert.equal(s.cli(['result', ID]).code, 0, 'without --wait it is 0: the command worked');
  });
}

// CEA-19: a round that ended well but did nothing is no review: the executor gave up, or the worktree stayed as it was.
const UNFINISHED = [
  ['a blocked report', done('s1', 'a.txt', { report: { ...REPORT, status: 'blocked' } }), 'executor_blocked'],
  ['an empty diff', [session('s1'), model(MODEL_A), result()], 'no_changes'],
];
for (const [name, steps, code] of UNFINISHED) {
  test('CEA-19: ' + name + ' in a completed round is revise_or_abort with the warning ' + code, t => {
    const s = setup(t);
    s.scenario(steps);
    const r = s.submit(['--wait']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.round.status, 'completed');
    assert.deepEqual(r.json.warnings.filter(w => w.code === code).length, 1, JSON.stringify(r.json.warnings));
    assert.equal(r.json.next_action, 'revise_or_abort');
    assert.equal(s.cli(['status', ID]).json.next_action, 'revise_or_abort');
    assert.equal(s.cli(['list', '--repo', s.repo]).json.tasks[0].next_action, 'revise_or_abort');
  });
}

test('CEA-19: a completed round with a done report and changes stays review, without those warnings', t => {
  const s = setup(t);
  s.scenario(done('s1', 'a.txt'));
  const r = s.submit(['--wait']);
  assert.equal(r.json.next_action, 'review');
  assert.equal(r.json.warnings.some(w => ['executor_blocked', 'no_changes'].includes(w.code)), false);
});

test('check 6: after a restart result gives the outcome; a round in progress is not_finished, result --wait waits for it', t => {
  const s = setup(t);
  s.scenario(done('s1', 'a.txt', { wait: 2000 }));
  assert.equal(s.submit().code, 0);
  const early = s.cli(['result', ID]);
  assert.equal(early.code, 3);
  assert.equal(early.json.error.code, 'not_finished');
  const waited = s.cli(['result', ID, '--wait']);
  assert.equal(waited.code, 0, waited.stderr);
  assert.equal(waited.json.round.status, 'completed');
  const again = s.cli(['result', ID]);
  assert.equal(again.code, 0);
  assert.deepEqual(again.json, waited.json);
  assert.deepEqual(s.cli(['result', ID, '--round', '1']).json, waited.json);
  for (const args of [['result', ID, '--round', '2'], ['result', 'NOPE'], ['status', 'NOPE'], ['status', ID, '--round', '2']]) {
    const r = s.cli(args);
    assert.equal(r.code, 4, args.join(' '));
    assert.equal(r.json.error.code, 'not_found');
  }
  assert.equal(s.records().length, 1);
});

test('check 7: the waiting command killed mid-round — the round finishes, result --wait gives it, the agent ran once', async t => {
  const s = setup(t);
  s.scenario(done('s1', 'a.txt', { wait: 2500 }));
  const waiting = s.start(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement,
    '--request-id', 'req-1', '--task-id', ID, '--wait']);
  assert.ok(await until(() => fs.existsSync(path.join(s.state, 'agent-task.db')) && s.row(1)?.status === 'running'), 'the round started');
  waiting.child.kill();
  const ended = await waiting.done;
  assert.notEqual(ended.code, 0);
  assert.equal(s.row(1).status, 'running', 'the round outlives the waiting command');
  const r = s.cli(['result', ID, '--wait']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.round.status, 'completed');
  assert.equal(s.records().length, 1, 'the agent was not started a second time');
});

test('check 8: submit and revise repeated with the same request_id return the same record, duplicate: true, nothing new runs', async t => {
  const s = setup(t);
  s.scenario(done('s1', 'a.txt', { wait: 1000 }));
  const first = s.submit();
  const second = s.submit();
  assert.equal(first.code, 0, first.stderr);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(first.json.duplicate, false);
  assert.equal(second.json.duplicate, true);
  for (const k of ['task_id', 'round', 'worktree', 'branch', 'base_sha']) assert.equal(second.json[k], first.json[k], k);
  const waited = s.submit(['--wait']);
  assert.equal(waited.code, 0, waited.stderr);
  assert.equal(waited.json.round.round, 1, 'a repeated submit --wait waits for the same round');
  assert.equal(s.records().length, 1);

  s.scenario(done('s1', 'b.txt', { report: REVISED, wait: 1000 }));
  const rv = s.revise(1, 'rv-1');
  const rvAgain = s.revise(1, 'rv-1');
  assert.equal(rv.code, 0, rv.stderr);
  assert.equal(rv.json.duplicate, false);
  assert.equal(rv.json.round, 2);
  assert.equal(rvAgain.code, 0, rvAgain.stderr);
  assert.equal(rvAgain.json.duplicate, true);
  assert.equal(rvAgain.json.round, 2);
  assert.equal(s.cli(['result', ID, '--wait']).json.round.round, 2);
  assert.equal(s.records().length, 2);
  assert.deepEqual(withStore(s.state, st => st.listRounds(ID).map(r => r.request_id)), ['req-1', 'rv-1']);
});

test('check 9: revise continues in the same worktree and session, updates the report and both patches', t => {
  const s = setup(t);
  fs.writeFileSync(s.files.remarks, NASTY);
  s.scenario(done('s1', 'a.txt'));
  const r1 = s.submit(['--wait']);
  assert.equal(r1.code, 0, r1.stderr);
  s.scenario(done('s1', 'b.txt', { report: REVISED }));
  const r2 = s.revise(1, 'rv-1', ['--wait']);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(r2.json.round.round, 2);
  assert.equal(r2.json.round.kind, 'revise');
  assert.equal(r2.json.round.session_id, 's1');
  assert.equal(r2.json.task.rounds, 2);
  assert.deepEqual(r2.json.report.json, REVISED);
  assert.notEqual(r2.json.report.md_path, r1.json.report.md_path);

  const rec = s.records()[1];
  assert.deepEqual(rec.argv.slice(rec.argv.indexOf('--resume'), rec.argv.indexOf('--resume') + 2), ['--resume', 's1']);
  assert.equal(path.resolve(rec.cwd), path.resolve(r1.json.task.worktree), 'the same worktree');
  assert.ok(rec.stdin.includes(NASTY_NORMALIZED), 'check 1: remarks reach the CLI untouched');
  assert.equal(fs.readFileSync(path.join(r2.json.paths.round_dir, 'remarks.md'), 'utf8'), NASTY, 'remarks.md is a copy of the file');

  const roundPatch = fs.readFileSync(r2.json.diff.round_patch_path, 'utf8');
  const fullPatch = fs.readFileSync(r2.json.diff.full_patch_path, 'utf8');
  assert.match(roundPatch, /b\.txt/);
  assert.doesNotMatch(roundPatch, /a\.txt/);
  assert.match(fullPatch, /a\.txt/);
  assert.match(fullPatch, /b\.txt/);
  assert.deepEqual(r2.json.diff.files.map(f => f.path), ['a.txt', 'b.txt']);
  assert.deepEqual(s.cli(['result', ID, '--round', '1']).json.report.json, REPORT, 'round 1 keeps its own report');
});

test('revise: a round without a session continues only with --new-session; --reset brings the worktree back to the base', t => {
  const s = setup(t);
  s.scenario([{ stderr: 'no session' }, { exit: 1 }]);
  assert.equal(s.submit(['--wait']).code, 5);
  const refused = s.revise(1, 'rv-1');
  assert.equal(refused.code, 2);
  assert.equal(refused.json.error.code, 'bad_args');
  assert.match(refused.json.error.message, /--new-session/);
  assert.equal(s.row(2), null, 'no round opened');

  s.scenario(done('s2', 'b.txt', { report: REVISED }));
  const fresh = s.revise(1, 'rv-2', ['--new-session', '--wait']);
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.equal(fresh.json.round.kind, 'new_session');
  assert.equal(fresh.json.round.session_id, 's2');
  assert.equal(s.records()[1].argv.includes('--resume'), false, 'a new session is not a resume');

  s.scenario(done('s3', 'c.txt', { report: REVISED }));
  const reset = s.revise(2, 'rv-3', ['--reset', '--wait']);
  assert.equal(reset.code, 0, reset.stderr);
  assert.equal(reset.json.round.kind, 'new_session');
  assert.equal(s.records()[2].argv.includes('--resume'), false);
  assert.deepEqual(reset.json.diff.files.map(f => f.path), ['c.txt'], 'b.txt went with the reset');
  assert.equal(fs.existsSync(path.join(reset.json.task.worktree, 'b.txt')), false);
});

test('check 10: revise with a stale --round is stale_round, during a round busy, over max_rounds max_rounds, closed task task_closed — all exit 3', async t => {
  const s = setup(t);
  s.scenario(done('s1', 'a.txt', { wait: 2000 }));
  assert.equal(s.submit(['--max-rounds', '2']).code, 0);
  const expect3 = (r, code) => { assert.equal(r.code, 3, r.stderr); assert.equal(r.json.error.code, code); };
  expect3(s.revise(1, 'rv-1'), 'busy');
  assert.equal(s.cli(['result', ID, '--wait']).code, 0);
  expect3(s.revise(2, 'rv-2'), 'stale_round');
  s.scenario(done('s1', 'b.txt', { report: REVISED }));
  assert.equal(s.revise(1, 'rv-3', ['--wait']).code, 0);
  expect3(s.revise(2, 'rv-4'), 'max_rounds');
  assert.equal(s.cli(['abort', ID]).code, 0);
  expect3(s.revise(2, 'rv-5'), 'task_closed');
  assert.deepEqual(withStore(s.state, st => st.listRounds(ID).map(r => r.request_id)), ['req-1', 'rv-3'], 'refused revises open nothing');
});

test('check 11: two parallel tasks in one repository get their own worktrees and sessions; each runs its requested model', async t => {
  const s = setup(t);
  const scenarioB = path.join(s.dir, 'scenario-b.json');
  s.scenario(done('sa', 'x.txt', { wait: 800 }));
  s.scenario(done('sb', 'y.txt', { mdl: MODEL_B, wait: 800 }), scenarioB);
  const a = s.submit(['--model', 'a']);
  const b = s.cli(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement, '--request-id', 'req-b',
    '--model', 'b'], { AGENT_FAKE_SCENARIO: scenarioB });
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  const idB = b.json.task_id;
  assert.match(idB, /^T-\d{8}-[0-9a-f]{6}$/);
  assert.equal(b.json.branch, 'fake/' + idB);
  assert.equal(b.json.effort, null, 'a model without reasoning levels gets none');
  assert.notEqual(a.json.worktree, b.json.worktree);
  const ra = s.cli(['result', ID, '--wait']);
  const rb = s.cli(['result', idB, '--wait']);
  assert.equal(ra.code, 0, ra.stderr);
  assert.equal(rb.code, 0, rb.stderr);
  assert.deepEqual([ra.json.round.session_id, rb.json.round.session_id], ['sa', 'sb']);
  assert.deepEqual([ra.json.round.actual_model, rb.json.round.actual_model], [MODEL_A, MODEL_B]);
  assert.deepEqual(ra.json.diff.files.map(f => f.path), ['x.txt']);
  assert.deepEqual(rb.json.diff.files.map(f => f.path), ['y.txt']);
});

test('status: rounds with pids, times, event delivery and paths; --round narrows; after abort next_action none and result still works', t => {
  const s = setup(t);
  s.scenario(done('s1', 'a.txt'));
  assert.equal(s.submit(['--wait']).code, 0);
  const st = s.cli(['status', ID]);
  assert.equal(st.code, 0, st.stderr);
  assert.equal(st.json.task.state, 'open');
  assert.equal(st.json.task.rounds, 1);
  assert.equal(st.json.next_action, 'review');
  const [r] = st.json.rounds;
  assert.equal(r.round, 1);
  assert.equal(r.status, 'completed');
  assert.equal(r.reason, null);
  assert.ok(r.worker_pid > 0 && r.cli_pid > 0);
  for (const k of ['created_at', 'started_at', 'heartbeat_at', 'last_event_at', 'finished_at']) assert.ok(r[k], k);
  assert.equal(r.event.delivery, 'none');
  assert.equal(r.event.attempts, 0);
  assert.ok(r.event.event_id);
  for (const k of ['round_dir', 'prompt', 'events', 'stderr', 'runner_log', 'result', 'report_md', 'report_json', 'diff_full', 'diff_round']) {
    assert.ok(r.paths[k] && fs.existsSync(r.paths[k]), k);
  }
  assert.deepEqual(s.cli(['status', ID, '--round', '1']).json.rounds, st.json.rounds);

  const patched = s.cli(['result', ID, '--include', 'patch']);
  assert.equal(patched.code, 0);
  assert.equal(patched.json.diff.patch, fs.readFileSync(patched.json.diff.full_patch_path, 'utf8'));
  assert.match(patched.json.diff.patch, /a\.txt/);

  assert.equal(s.cli(['abort', ID]).code, 0);
  const after = s.cli(['status', ID]);
  assert.equal(after.json.task.state, 'aborted');
  assert.equal(after.json.next_action, 'none');
  const res = s.cli(['result', ID]);
  assert.equal(res.code, 0);
  assert.equal(res.json.next_action, 'none');
  assert.deepEqual(res.json.report.json, REPORT, 'artifacts stay after abort');
});

test('result: a round abort cancelled without the worker has no result.json; result builds it from the store and the diff files', async t => {
  const s = setup(t);
  s.scenario([session('s1'), write('a.txt'), { sleep: 30_000 }]);
  assert.equal(s.submit().code, 0);
  assert.ok(await until(() => s.row(1)?.session_id === 's1'), 'the round started');
  assert.ok(await until(() => fs.existsSync(path.join(s.dir, 'wt', path.basename(s.repo), ID, 'a.txt'))));
  const ab = s.cli(['abort', ID]);
  assert.equal(ab.code, 0, ab.stderr);
  const r = s.cli(['result', ID]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.round.status, 'cancelled');
  assert.equal(r.json.round.reason, 'abort');
  assert.equal(r.json.round.session_id, 's1');
  assert.equal(r.json.report.json, null);
  assert.deepEqual(r.json.diff.files.map(f => f.path), ['a.txt']);
  assert.deepEqual(r.json.checks, { setup: null, verify: [] });
  assert.equal(r.json.next_action, 'none');
});

test('check 18 (submit): a ready worktree of the caller is taken as is, with its branch', t => {
  const s = setup(t);
  const wt = path.join(s.repo, '.worktrees', ID);
  git(s.repo, 'worktree', 'add', '-q', '-b', ID, wt, 'master');
  s.scenario(done('s1', 'a.txt'));
  const r = s.submit(['--worktree', wt]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.worktree, wt);
  assert.equal(r.json.branch, ID);
  assert.equal(s.task().options.worktree_owner, 'caller');
  assert.equal(s.cli(['result', ID, '--wait']).code, 0);
});

test('check 19 (submit): a failed preparation leaves a failed task with reason prepare; the same request_id returns it; a new one replaces it', t => {
  const s = setup(t);
  git(s.repo, 'branch', 'fake/' + ID);
  const r = s.submit();
  assert.equal(r.code, 3);
  assert.equal(r.json.error.code, 'branch_exists');
  assert.equal(s.task().state, 'failed');
  assert.equal(s.task().reason, 'prepare');
  assert.equal(fs.existsSync(path.join(s.dir, 'wt', path.basename(s.repo), ID)), false);
  const dup = s.submit();
  assert.equal(dup.code, 0, dup.stderr);
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.status, 'failed');
  assert.equal(dup.json.round, null);

  const badBase = s.cli(['submit', '--agent', 'fake', '--base', 'no-such-ref', '--statement', s.files.statement,
    '--request-id', 'req-2', '--task-id', 'CEA-78']);
  assert.equal(badBase.code, 2);
  assert.equal(badBase.json.error.code, 'bad_args');
  assert.equal(s.task('CEA-78').state, 'failed');

  git(s.repo, 'branch', '-D', 'fake/' + ID);
  s.scenario(done('s1', 'a.txt'));
  const again = s.cli(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement,
    '--request-id', 'req-3', '--task-id', ID, '--wait']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(s.task().state, 'open');
  assert.equal(again.json.round.status, 'completed');
});

test('submit: a replaced failed task says replaced_failed: true', t => {
  const s = setup(t);
  git(s.repo, 'branch', 'fake/' + ID);
  assert.equal(s.submit().code, 3);
  git(s.repo, 'branch', '-D', 'fake/' + ID);
  s.scenario(done('s1', 'a.txt'));
  const r = s.cli(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement, '--request-id', 'req-2', '--task-id', ID]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.replaced_failed, true);
  assert.equal(s.cli(['result', ID, '--wait']).code, 0);
});

// An interrupted submit: the task record exists, round 1 never opened (section 4.3, 12).
function interruptedSubmit(s, id = ID) {
  withStore(s.state, st => st.createTask({ task_id: id, request_id: 'lost-' + id, agent: 'fake', repo: s.repo, base_ref: 'master',
    model: MODEL_A, effort: null, title: 'T', timeout_sec: 60, max_rounds: 5, setup: null, verify: [], options: {} }));
}

test('prepare_lost (R1): a submit that died before round 1 — wait within the limit, then the task is failed/prepare and a new submit replaces it', async t => {
  const s = setup(t);
  const env = { AGENT_TASK_TEST_PREPARE_LIMIT_MS: '1500' };
  interruptedSubmit(s);
  const fresh = s.cli(['status', ID], env);
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.equal(fresh.json.task.state, 'open');
  assert.equal(fresh.json.next_action, 'wait', 'submit may still be preparing round 1');
  assert.deepEqual(fresh.json.warnings, []);
  await sleep(2000);
  const late = s.cli(['status', ID], env);
  assert.equal(late.code, 0, late.stderr);
  assert.equal(late.json.task.state, 'failed');
  assert.equal(late.json.next_action, 'none');
  assert.equal(s.task().reason, 'prepare');
  s.scenario(done('s1', 'a.txt'));
  const again = s.cli(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement,
    '--request-id', 'req-new', '--task-id', ID, '--wait'], env);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.json.task.state, 'open');
  assert.equal(s.task().reason, null);
});

// A submit killed by the test hook right after it created the worktree, before the task record names it
// and before round 1 (AGENT_TASK_TEST_KILL_AT, section 13).
const KILL_AFTER_WORKTREE = { AGENT_TASK_TEST_KILL_AT: 'prepare.worktree' };
const PREPARE_LIMIT = { AGENT_TASK_TEST_PREPARE_LIMIT_MS: '1500' };
async function killedSubmit(s, extra = []) {
  const { done: ended } = s.start(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement,
    '--request-id', 'req-1', '--task-id', ID, ...extra], KILL_AFTER_WORKTREE);
  const r = await ended;
  assert.notEqual(r.code, 0, 'the submit was killed');
  assert.equal(r.stdout, '');
  assert.equal(s.task().state, 'open');
  assert.equal(s.row(1), null);
}
const ownWorktree = s => path.join(s.dir, 'wt', path.basename(s.repo), ID);
const hasBranch = (s, b) => git(s.repo, 'branch', '--list', b) !== '';
const rollbackEntry = s => fs.readFileSync(path.join(s.state, 'tasks', ID, 'runner.log'), 'utf8').trim().split('\n')
  .map(l => JSON.parse(l)).find(e => e.event === 'reconcile.prepare_rollback');
async function reconcileLate(s) {
  await sleep(2000);
  const st = s.cli(['status', ID], PREPARE_LIMIT);
  assert.equal(st.code, 0, st.stderr);
  assert.equal(st.json.task.state, 'failed');
  assert.equal(s.task().reason, 'prepare');
}

test('prepare_lost: a submit killed after creating its worktree — reconcile removes its branch and worktree, the same task_id with a new request_id is submitted again', async t => {
  const s = setup(t);
  await killedSubmit(s);
  assert.ok(fs.existsSync(ownWorktree(s)));
  assert.ok(hasBranch(s, 'fake/' + ID));
  await reconcileLate(s);
  assert.equal(fs.existsSync(ownWorktree(s)), false);
  assert.equal(hasBranch(s, 'fake/' + ID), false);
  const entry = rollbackEntry(s);
  assert.equal(entry.branch, 'fake/' + ID);
  assert.deepEqual(entry.errors, []);
  s.scenario(done('s1', 'a.txt'));
  const again = s.cli(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement,
    '--request-id', 'req-2', '--task-id', ID], PREPARE_LIMIT);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.json.replaced_failed, true);
  assert.equal(again.json.duplicate, false);
  const r = s.cli(['result', ID, '--wait'], PREPARE_LIMIT);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.round.status, 'completed');
});

test('prepare_lost: the branch named by the caller stays, the worktree under the runner\'s own name goes', async t => {
  const s = setup(t);
  await killedSubmit(s, ['--branch', 'feature-x']);
  await reconcileLate(s);
  assert.equal(fs.existsSync(ownWorktree(s)), false);
  assert.ok(hasBranch(s, 'feature-x'));
  assert.equal(rollbackEntry(s).branch, null);
});

test('prepare_lost: the caller\'s ready worktree and its branch are not touched', async t => {
  const s = setup(t);
  const wt = path.join(s.repo, '.worktrees', ID);
  git(s.repo, 'worktree', 'add', '-q', '-b', ID, wt, 'master');
  await killedSubmit(s, ['--worktree', wt]);
  await reconcileLate(s);
  assert.ok(fs.existsSync(wt));
  assert.ok(hasBranch(s, ID));
  assert.equal(rollbackEntry(s).worktree, null);
});

test('prepare_lost: a rollback that fails is a warning in runner.log, the task is still failed/prepare', async t => {
  const s = setup(t);
  await killedSubmit(s);
  git(s.repo, 'worktree', 'lock', ownWorktree(s)); // remove --force refuses a locked worktree
  await reconcileLate(s);
  assert.ok(fs.existsSync(ownWorktree(s)));
  const entry = rollbackEntry(s);
  assert.equal(entry.level, 'warn');
  assert.ok(entry.errors.length > 0, JSON.stringify(entry));
  git(s.repo, 'worktree', 'unlock', ownWorktree(s));
});

// A reconciliation stopped by the test hook after it read the open tasks without rounds and before it takes
// the repository lock (AGENT_TASK_TEST_HOLD_AT, section 13); change() alters the task meanwhile.
async function heldReconcile(s, change) {
  const hold = path.join(s.dir, 'hold');
  const { done: ended } = s.start(['status', ID], { ...PREPARE_LIMIT, AGENT_TASK_TEST_HOLD_AT: 'reconcile.prepare_lost', AGENT_TASK_TEST_HOLD_FILE: hold });
  assert.ok(await until(() => fs.existsSync(hold + '.reached')), 'reconciliation stopped at the hold');
  change();
  fs.writeFileSync(hold, '');
  const r = await ended;
  assert.equal(r.code, 0);
}

test('prepare_lost (R3): a slow submit that opens round 1 while reconciliation waits keeps its task, worktree and branch', async t => {
  const s = setup(t);
  await killedSubmit(s);
  await sleep(2000);
  await heldReconcile(s, () => withStore(s.state, st => st.openRound(ID, { request_id: 'req-1', kind: 'first', after_round: 0 })));
  assert.equal(s.task().state, 'open');
  assert.ok(fs.existsSync(ownWorktree(s)));
  assert.ok(hasBranch(s, 'fake/' + ID));
});

test('prepare_lost (R3): a task replaced under the same task_id while reconciliation waits is not failed', async t => {
  const s = setup(t);
  interruptedSubmit(s);
  await sleep(2000);
  await heldReconcile(s, () => withStore(s.state, st => {
    st.failTask(ID, 'prepare');
    st.createTask({ task_id: ID, request_id: 'req-new', agent: 'fake', repo: s.repo, base_ref: 'master', model: MODEL_A, effort: null,
      title: 'T', timeout_sec: 60, max_rounds: 5, setup: null, verify: [], options: {} });
  }));
  assert.equal(s.task().state, 'open', 'the new submit may still be preparing round 1');
  assert.equal(s.task().reason, null);
});

test('prepare_lost (R5): reconciliation does not wait for a held repository lock; the next call fails the task', async t => {
  const s = setup(t);
  interruptedSubmit(s);
  await sleep(2000);
  const key = repoLock(null, s.repo).key;
  withStore(s.state, st => assert.equal(st.tryAcquireRepoLock(key, process.pid), true));
  const t0 = Date.now();
  const held = s.cli(['status', ID], PREPARE_LIMIT);
  const took = Date.now() - t0;
  assert.equal(held.code, 0, held.stderr);
  assert.ok(took < 15_000, `status waited ${took} ms for the lock`);
  assert.equal(held.json.task.state, 'open');
  assert.equal(held.json.next_action, 'abort');
  withStore(s.state, st => st.releaseRepoLock(key, process.pid));
  const free = s.cli(['status', ID], PREPARE_LIMIT);
  assert.equal(free.code, 0, free.stderr);
  assert.equal(free.json.task.state, 'failed');
});

// A submit stopped by the test hook after it made its branch and worktree and before it records them and opens
// round 1 (AGENT_TASK_TEST_HOLD_AT=submit.prepared, section 13). release() lets it go on.
async function heldSubmit(s) {
  const hold = path.join(s.dir, 'hold-submit');
  const { done: ended } = s.start(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement,
    '--request-id', 'req-1', '--task-id', ID], { AGENT_TASK_TEST_HOLD_AT: 'submit.prepared', AGENT_TASK_TEST_HOLD_FILE: hold });
  assert.ok(await until(() => fs.existsSync(hold + '.reached')), 'submit stopped at the hold');
  return { ended, release: () => fs.writeFileSync(hold, '') };
}
async function replacedSubmitEnds(held) {
  held.release();
  const r = await held.ended;
  assert.equal(r.code, 3, r.stdout);
  assert.equal(JSON.parse(r.stdout).error.code, 'task_closed');
}
const newRecord = (s, fields = {}) => withStore(s.state, st => {
  st.createTask({ task_id: ID, request_id: 'req-new', agent: 'fake', repo: s.repo, base_ref: 'master', model: MODEL_A, effort: null,
    title: 'T', timeout_sec: 60, max_rounds: 5, setup: null, verify: [], options: {} });
  if (Object.keys(fields).length) st.updateTask(ID, fields);
});
const logEvents = (s, event) => fs.readFileSync(path.join(s.state, 'tasks', ID, 'runner.log'), 'utf8').trim().split('\n')
  .map(l => JSON.parse(l)).filter(e => e.event === event);

test('submit (R6): a slow submit failed by reconciliation and replaced by a new submit with round 1 leaves the new task, its round, branch and worktree', async t => {
  const s = setup(t);
  const held = await heldSubmit(s);
  await reconcileLate(s);
  s.scenario(done('s2', 'b.txt'));
  const s2 = s.cli(['submit', '--agent', 'fake', '--base', 'master', '--statement', s.files.statement,
    '--request-id', 'req-2', '--task-id', ID, '--wait'], PREPARE_LIMIT);
  assert.equal(s2.code, 0, s2.stderr);
  await replacedSubmitEnds(held);
  const task = s.task();
  assert.equal(task.request_id, 'req-2');
  assert.equal(task.state, 'open');
  assert.equal(task.reason, null);
  assert.equal(s.row(1).request_id, 'req-2');
  assert.equal(s.row(1).status, 'completed');
  assert.ok(hasBranch(s, 'fake/' + ID), 'the branch of the new submit stays');
  assert.ok(fs.existsSync(ownWorktree(s)), 'the worktree of the new submit stays');
  assert.ok(logEvents(s, 'submit.rollback_skipped').length > 0, 'the skipped rollback is a warning in runner.log');
});

test('submit (R6): a slow submit whose task was replaced before the new submit opened round 1 opens no round on it', async t => {
  const s = setup(t);
  const held = await heldSubmit(s);
  await reconcileLate(s);
  newRecord(s);
  await replacedSubmitEnds(held);
  const task = s.task();
  assert.equal(task.request_id, 'req-new');
  assert.equal(task.state, 'open');
  assert.equal(task.branch, null, 'the slow submit did not write its names into the new record');
  assert.equal(s.row(1), null, 'no round 1 on the new record');
});

test('submit (R6): a replaced slow submit removes its own branch and worktree when the new record names other ones', async t => {
  const s = setup(t);
  const held = await heldSubmit(s);
  const other = path.join(s.dir, 'wt', 'other');
  withStore(s.state, st => st.failTask(ID, 'prepare'));
  newRecord(s, { branch: 'other', worktree: other });
  assert.ok(fs.existsSync(ownWorktree(s)));
  await replacedSubmitEnds(held);
  assert.equal(fs.existsSync(ownWorktree(s)), false);
  assert.equal(hasBranch(s, 'fake/' + ID), false);
  const task = s.task();
  assert.equal(task.request_id, 'req-new');
  assert.equal(task.state, 'open');
  assert.equal(task.branch, 'other');
  assert.equal(s.row(1), null);
});

test('prepare_lost (R1): nextAction of an open task without rounds past the limit is abort, with the prepare_lost warning', async () => {
  const { nextAction, prepareLostWarnings } = await import('../plugin/runner/lib/commands/status.mjs');
  const old = { state: 'open', created_at: new Date(Date.now() - 200_000).toISOString() };
  const young = { state: 'open', created_at: new Date().toISOString() };
  assert.equal(nextAction(old, null, {}), 'abort');
  assert.deepEqual(prepareLostWarnings(old, null, {}).map(w => w.code), ['prepare_lost']);
  assert.equal(nextAction(young, null, {}), 'wait');
  assert.deepEqual(prepareLostWarnings(young, null, {}), []);
  assert.equal(nextAction(old, null, { AGENT_TASK_TEST_PREPARE_LIMIT_MS: '300000' }), 'wait', 'the limit comes from the environment');
  assert.equal(nextAction(old, { status: 'completed' }, {}), 'review', 'a task with a round is not a lost submit');
  assert.equal(nextAction({ ...old, state: 'failed' }, null, {}), 'none');
  assert.equal(nextAction(old, { status: 'completed' }, {}, [{ code: 'executor_blocked' }]), 'revise_or_abort', 'CEA-19');
  assert.equal(nextAction(old, { status: 'completed' }, {}, [{ code: 'no_changes' }]), 'revise_or_abort', 'CEA-19');
  assert.equal(nextAction(old, { status: 'completed' }, {}, [{ code: 'model_unverified' }]), 'review', 'other warnings change nothing');
});
