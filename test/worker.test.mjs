import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeConfig, readJsonFile } from '../plugin/runner/lib/config.mjs';
import { isAlive, killTree, processStartTime, spawnDetached } from '../plugin/runner/lib/proc.mjs';
import { openStore } from '../plugin/runner/lib/store.mjs';
import { NASTY, NASTY_NORMALIZED, REPORT } from './fixtures.mjs';
import { cleanEnv, git, pluginCopy, pluginRoot, repoRoot, runCli, tmpDir, tmpRepo } from './helpers.mjs';

const FAKE_CLI = path.join(repoRoot, 'test', 'fake-cli.mjs');
const DEFAULTS = readJsonFile(path.join(pluginRoot, 'config', 'config.json'));
const ID = 'CEA-T';
const MODEL = 'fake/model-a';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(cond, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await cond()) return true;
  return Boolean(await cond());
}

const session = id => ({ print: { type: 'session', id } });
const model = id => ({ print: { type: 'model', id } });
const result = (text, extra = {}) => ({ print: { type: 'result', text, usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 }, ...extra } });
const reportText = (report = REPORT) => 'Готово.\n\`\`\`json\n' + JSON.stringify(report, null, 2) + '\n\`\`\`\n';

/**
 * A task of agent "fake" in the store, its worktree (a temp repository) and statement; the worker runs
 * from a private plugin copy. Store handles close before the temp dirs go (hooks run in order).
 */
function setup(t, { config = {}, task = {}, statement = 'Сделай файл.\n' } = {}) {
  const handles = [];
  t.after(() => handles.forEach(h => h.close()));
  const plugin = pluginCopy(t, { config: mergeConfig(DEFAULTS, mergeConfig({ agents: { fake: { script: FAKE_CLI } } }, config)) });
  const repo = tmpRepo(t);
  const dir = tmpDir(t);
  const state = path.join(dir, 'state');
  const files = { scenario: path.join(dir, 'scenario.json'), record: path.join(dir, 'record.jsonl') };
  const store = openStore(state);
  handles.push(store);
  store.createTask({ task_id: ID, request_id: 'req-1', agent: 'fake', repo, base_ref: 'master', base_sha: git(repo, 'rev-parse', 'HEAD'),
    branch: 'master', worktree: repo, model: MODEL, effort: 'high', title: 'Тестовая задача', timeout_sec: 60, max_rounds: 5,
    setup: null, verify: [], options: {}, ...task });
  const taskDir = path.join(state, 'tasks', ID);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, 'statement.md'), statement);
  const env = { AGENT_TASK_STATE_DIR: state, AGENT_FAKE_SCENARIO: files.scenario, AGENT_TASK_TEST_ADAPTERS: '1' };
  const roundDir = n => path.join(taskDir, `r${n}`);
  return {
    plugin, repo, dir, state, store, env, roundDir, files,
    scenario: steps => fs.writeFileSync(files.scenario, JSON.stringify({ record: files.record, steps })),
    open(kind = 'first', { remarks } = {}) {
      const last = store.lastRound(ID)?.round ?? 0;
      const { round } = store.openRound(ID, { request_id: `req-r${last + 1}`, kind, after_round: last });
      if (remarks !== undefined) {
        fs.mkdirSync(roundDir(round.round), { recursive: true });
        fs.writeFileSync(path.join(roundDir(round.round), 'remarks.md'), remarks);
      }
      return round.round;
    },
    worker: (n, extraEnv = {}) => runCli(['worker', '--task', ID, '--round', String(n)], { entry: plugin.entry, env: { ...env, ...extraEnv } }),
    records: () => (fs.existsSync(files.record) ? fs.readFileSync(files.record, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []),
    result: n => JSON.parse(fs.readFileSync(path.join(roundDir(n), 'result.json'), 'utf8')),
    round: n => store.getRound(ID, n),
  };
}

/** Starts the worker of round n detached, as submit does; it is stopped after the test. Returns its pid. */
async function startWorker(t, s, n, extraEnv = {}) {
  const { createContext } = await import(pathToFileURL(path.join(s.plugin.root, 'runner', 'lib', 'cli.mjs')));
  const { spawnWorker } = await import(pathToFileURL(path.join(s.plugin.root, 'runner', 'lib', 'worker.mjs')));
  const ctx = createContext({ env: cleanEnv({ ...s.env, ...extraEnv }), cwd: s.dir, pluginRoot: s.plugin.root, stderr: () => {} }, 'submit');
  let pid;
  try { pid = spawnWorker(ctx, ID, n); } finally { ctx.close(); } // the temp dirs go before later hooks run
  t.after(() => killTree(pid));
  return pid;
}

const readLog = (s, n) => fs.readFileSync(path.join(s.roundDir(n), 'runner.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

test('worker: a round end to end — prompt on stdin, events, report, result.json, event, cleanup', t => {
  const s = setup(t, { statement: NASTY });
  s.scenario([session('sess-1'), model(MODEL), { write: { path: 'new.txt', content: 'x' } }, result(reportText())]);
  const n = s.open();
  const r = s.worker(n);
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json, { ok: true, task_id: ID, round: 1, status: 'completed' });

  const row = s.round(1);
  assert.equal(row.status, 'completed');
  assert.equal(row.session_id, 'sess-1');
  assert.equal(row.actual_model, MODEL);
  assert.equal(row.exit_code, 0);
  assert.ok(row.worker_pid > 0 && row.cli_pid > 0 && row.cli_started_at && row.heartbeat_at && row.finished_at);

  const [rec] = s.records();
  const prompt = fs.readFileSync(path.join(s.roundDir(1), 'prompt.md'), 'utf8');
  assert.equal(rec.stdin, prompt, 'the CLI got prompt.md byte for byte');
  assert.ok(prompt.startsWith('[agent-task:CEA-T r1] Тестовая задача\n'));
  assert.ok(prompt.includes(NASTY_NORMALIZED), 'check 1: statement reached the CLI untouched');
  assert.equal(path.resolve(rec.cwd), path.resolve(s.repo), 'cwd is the worktree');
  assert.deepEqual(rec.argv, ['--model', MODEL, '--effort', 'high']);
  assert.equal(fs.existsSync(rec.env.FAKE_LAUNCH), false, 'module temp files are removed');

  const res = s.result(1);
  assert.equal(res.status, 'completed');
  assert.equal(res.session_id, 'sess-1');
  assert.deepEqual(res.report.json, REPORT);
  assert.equal(fs.readFileSync(res.report.md_path, 'utf8'), reportText());
  assert.deepEqual(JSON.parse(fs.readFileSync(res.report.json_path, 'utf8')), REPORT);
  assert.deepEqual(res.usage, { input_tokens: 10, output_tokens: 5, cached_input_tokens: 0 });
  assert.equal(res.warnings.some(w => w.code === 'report_format'), false);
  assert.equal(fs.readFileSync(res.paths.events, 'utf8').trim().split('\n').length, 3, 'every stdout line is in events.jsonl');

  const events = s.store.listEvents(ID);
  assert.equal(events.length, 1);
  assert.equal(events[0].event_id, res.event_id);
  const ev = JSON.parse(fs.readFileSync(path.join(s.state, 'events', `${res.event_id}.json`), 'utf8'));
  assert.equal(ev.type, 'round.finished');
  assert.equal(ev.status, 'completed');
  assert.equal(ev.result_path, path.join(s.roundDir(1), 'result.json'));
  assert.ok(ev.summary.startsWith('Готово.'));

  const log = fs.readFileSync(path.join(s.roundDir(1), 'runner.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(log.every(l => l.task_id === ID && l.round === 1 && l.ts && l.level && l.event));
  assert.ok(log.some(l => l.event === 'cli.exit' && Number.isInteger(l.duration_ms)));
  assert.ok(!JSON.stringify(log).includes('кавычки'), 'prompts never go to the runner log');

  const again = s.worker(n);
  assert.equal(again.json.skipped, true, 'a second worker for a finished round does nothing');
  assert.equal(s.records().length, 1);
});

test('check 1: remarks reach the CLI untouched in a revise round, as an argument; the session continues', t => {
  const s = setup(t, { config: { agents: { fake: { prompt: 'arg' } } }, statement: NASTY });
  s.scenario([session('sess-1'), result(reportText())]);
  s.worker(s.open());
  s.scenario([session('sess-1'), result(reportText({ ...REPORT, remarks_addressed: [{ item: 'a', resolution: 'b' }] }))]);
  const n = s.open('revise', { remarks: NASTY });
  const r = s.worker(n);
  assert.equal(r.json.status, 'completed', r.stdout);
  const [first, second] = s.records();
  for (const [rec, round] of [[first, 1], [second, 2]]) {
    const prompt = fs.readFileSync(path.join(s.roundDir(round), 'prompt.md'), 'utf8');
    assert.equal(rec.argv.at(-1), prompt, `round ${round}: the prompt argument arrived byte for byte`);
    assert.equal(rec.stdin, '');
    assert.ok(prompt.includes(NASTY_NORMALIZED));
  }
  assert.deepEqual(second.argv.slice(0, 6), ['--model', MODEL, '--effort', 'high', '--resume', 'sess-1']);
  assert.equal(s.round(2).session_id, 'sess-1');
  assert.equal(s.result(2).warnings.some(w => w.code === 'report_format'), false);
});

test('check 14: the CLI gets no CLAUDE* or module variables, except env_keep; same as from a clean console', t => {
  const s = setup(t, { config: { env_keep: ['FAKE_KEEP'] } });
  s.scenario([session('s'), result(reportText())]);
  const claudeless = Object.fromEntries(Object.keys(process.env).filter(k => /^claude/i.test(k)).map(k => [k, undefined]));
  const fromSession = { CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', Claude_Mixed: 'x', FAKE_SECRET: 'secret-value', FAKE_KEEP: 'kept' };
  s.worker(s.open(), fromSession);
  s.worker(s.open('new_session', { remarks: 'r' }), { ...claudeless, FAKE_KEEP: 'kept' });
  const [inSession, clean] = s.records();
  assert.equal(Object.keys(inSession.env).some(k => /^claude/i.test(k)), false);
  assert.equal(inSession.env.FAKE_SECRET, undefined);
  assert.equal(inSession.env.FAKE_KEEP, 'kept');
  assert.equal(inSession.env.FAKE_MODULE, 'set-by-module');
  assert.deepEqual(Object.keys(inSession.env).sort(), Object.keys(clean.env).sort(), 'same environment as from a clean console');
  const res = s.result(1);
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'Claude_Mixed', 'FAKE_SECRET']) assert.ok(res.env_removed.includes(name), name);
  assert.equal(res.env_removed.includes('FAKE_KEEP'), false);
  assert.ok(!fs.readFileSync(path.join(s.roundDir(1), 'result.json'), 'utf8').includes('secret-value'), 'values never stored');
  assert.ok(!fs.readFileSync(path.join(s.roundDir(1), 'runner.log'), 'utf8').includes('secret-value'));
});

test('new_session: the prompt holds the statement, the stat of changes in the worktree and the remarks', t => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.repo, 'README.md'), 'changed\n');
  fs.writeFileSync(path.join(s.repo, 'untracked.txt'), 'new\n');
  s.scenario([session('s2'), result(reportText({ ...REPORT, remarks_addressed: [{ item: 'a', resolution: 'b' }] }))]);
  s.store.openRound(ID, { request_id: 'x', kind: 'first', after_round: 0 });
  s.store.finishRound(ID, 1, { status: 'failed', reason: 'cli_error' });
  const r = s.worker(s.open('new_session', { remarks: 'ЗАМЕЧАНИЯ' }));
  assert.equal(r.json.status, 'completed', r.stdout);
  const prompt = fs.readFileSync(path.join(s.roundDir(2), 'prompt.md'), 'utf8');
  for (const part of ['Сделай файл.', 'README.md', 'untracked.txt', 'ЗАМЕЧАНИЯ']) assert.ok(prompt.includes(part), part);
  assert.equal(s.records()[0].argv.includes('--resume'), false, 'a new session does not resume');
});

test('check 21: a report without JSON or not by the schema — report.md kept, report.json null, report_format', t => {
  const s = setup(t);
  for (const [i, text] of ['Сделал, но без JSON.', reportText({ ...REPORT, status: 'finished' })].entries()) {
    s.scenario([session('s'), result(text)]);
    const n = s.open(i === 0 ? 'first' : 'new_session', { remarks: 'r' });
    assert.equal(s.worker(n).json.status, 'completed');
    const res = s.result(n);
    assert.equal(fs.readFileSync(path.join(s.roundDir(n), 'report.md'), 'utf8'), text);
    assert.equal(fs.existsSync(path.join(s.roundDir(n), 'report.json')), false);
    assert.equal(res.report.json, null);
    assert.equal(res.report.json_path, null);
    assert.ok(res.warnings.some(w => w.code === 'report_format' && w.message), JSON.stringify(res.warnings));
  }
});

test('check 12: timeout stops the whole process tree; round timeout, event written, session kept', async t => {
  const s = setup(t, { task: { timeout_sec: 2 } });
  const childPid = path.join(s.dir, 'grandchild.pid');
  // The grandchild is started outside the CLI's job object: only taskkill /T reaches it then. A CLI that slept to the end
  // writes finished; no bound on the elapsed time — a loaded machine (the full parallel run) only makes the worker slower.
  const finished = path.join(s.dir, 'cli-finished.txt');
  s.scenario([session('sess-t'), { write: { path: 'partial.txt', content: 'half done' } }, { child: childPid, outside_job: true }, { sleep: 120_000 },
    { write: { path: finished, content: 'done' } }]);
  const r = s.worker(s.open());
  assert.equal(fs.existsSync(finished), false, 'the worker does not wait for the CLI to finish');
  assert.equal(r.json.status, 'timeout', r.stdout);
  const row = s.round(1);
  assert.equal(row.status, 'timeout');
  assert.equal(row.session_id, 'sess-t');
  const grandchild = Number(fs.readFileSync(childPid, 'utf8'));
  t.after(() => killTree(grandchild));
  assert.ok(await until(() => !isAlive(row.cli_pid) && !isAlive(grandchild), 5000), 'CLI and its child are stopped');
  assert.equal(s.store.listEvents(ID).length, 1);
  assert.equal(s.result(1).status, 'timeout');
  await t.test('partial diff is saved', () => {
    const res = s.result(1);
    assert.ok(res.snapshot_sha, JSON.stringify(res.warnings));
    assert.equal(row.snapshot_sha, res.snapshot_sha);
    assert.equal(git(s.repo, 'rev-parse', `refs/agent-task/${ID}/r1`), res.snapshot_sha, 'the snapshot is in its ref r<N>');
    assert.match(fs.readFileSync(path.join(s.roundDir(1), 'diff.full.patch'), 'utf8'), /partial\.txt/);
    assert.match(fs.readFileSync(path.join(s.roundDir(1), 'diff.round.patch'), 'utf8'), /partial\.txt/);
    assert.deepEqual(res.diff.files.map(f => f.path), ['partial.txt']);
    assert.ok(readLog(s, 1).some(l => l.event === 'git' && l.args?.[0] === 'read-tree' && l.level === 'info'), 'git commands of the snapshot are in runner.log');
  });
});

test('stall_timeout_sec: no events for that long — stalled', t => {
  const s = setup(t, { config: { stall_timeout_sec: 2 } });
  s.scenario([session('s'), { sleep: 60_000 }]);
  const r = s.worker(s.open());
  assert.equal(r.json.status, 'stalled', r.stdout);
  assert.equal(s.round(1).status, 'stalled');
});

test('model_mismatch: another actual model stops the round at once', t => {
  const s = setup(t);
  // The CLI would sleep past the round timeout (60 s). No bound on the elapsed time — a loaded machine (the full parallel
  // run) only makes the round slower: the reason model_mismatch (not timeout) and the CLI gone show it was stopped.
  s.scenario([session('s'), model('fake/other'), { sleep: 120_000 }]);
  const r = s.worker(s.open());
  assert.equal(r.json.status, 'failed', r.stdout);
  const row = s.round(1);
  assert.equal(row.reason, 'model_mismatch');
  assert.ok(row.cli_pid && !isAlive(row.cli_pid), 'the CLI process is gone');
  assert.equal(row.actual_model, 'fake/other');
  assert.match(s.result(1).message, /fake\/other/);
});

test('outcomes from the module: cli_error with the stderr tail, no_result; model_unverified without a model', t => {
  const s = setup(t);
  s.scenario([session('s'), { stderr: 'Error: boom' }, { exit: 1 }]);
  s.worker(s.open());
  assert.equal(s.round(1).reason, 'cli_error');
  assert.equal(s.round(1).exit_code, 1);
  assert.match(s.result(1).message, /boom/);
  s.scenario([session('s')]);
  s.worker(s.open('new_session', { remarks: 'r' }));
  assert.equal(s.round(2).reason, 'no_result');
  assert.ok(s.result(2).warnings.some(w => w.code === 'model_unverified'));
});

test('spawn errors: a CLI that cannot start and a command line over the limit — failed, spawn', t => {
  const missing = setup(t, { config: { agents: { fake: { script: path.join(tmpDir(t), 'nope.mjs') } } } });
  missing.worker(missing.open());
  assert.equal(missing.round(1).status, 'failed');
  assert.equal(missing.round(1).reason, 'spawn');
  const long = setup(t, { config: { agents: { fake: { prompt: 'arg' } } }, statement: 'я'.repeat(40_000) });
  long.scenario([result('x')]);
  long.worker(long.open());
  assert.equal(long.round(1).reason, 'spawn');
  assert.match(long.result(1).message, /ENAMETOOLONG|too long/i);
  assert.equal(long.records().length, 0);
});

test('setup: runs once before the CLI in round 1; a failure is failed/setup and the CLI never starts', t => {
  const bad = setup(t, { task: { setup: 'echo setting up && exit 3' } });
  bad.scenario([session('s'), result(reportText())]);
  bad.worker(bad.open());
  assert.equal(bad.round(1).status, 'failed');
  assert.equal(bad.round(1).reason, 'setup');
  assert.equal(bad.records().length, 0);
  const res = bad.result(1);
  assert.equal(res.checks.setup.exit_code, 3);
  assert.equal(res.checks.setup.passed, false);
  assert.match(fs.readFileSync(res.checks.setup.log_path, 'utf8'), /setting up/);

  const good = setup(t, { task: { setup: 'echo ok> setup-ran.txt' } });
  good.scenario([session('s'), result(reportText())]);
  good.worker(good.open());
  assert.equal(good.round(1).status, 'completed');
  assert.ok(fs.existsSync(path.join(good.repo, 'setup-ran.txt')), 'setup runs in the worktree');
  assert.equal(good.result(1).checks.setup.passed, true);
  fs.rmSync(path.join(good.repo, 'setup-ran.txt'));
  good.worker(good.open('new_session', { remarks: 'r' }));
  assert.equal(good.result(2).checks.setup, null, 'setup only in round 1');
  assert.equal(fs.existsSync(path.join(good.repo, 'setup-ran.txt')), false);
});

test('verify: every command runs in the worktree after the round, its result and log are kept', t => {
  const s = setup(t, { task: { verify: ['exit 0', 'echo checking && exit 4'] } });
  s.scenario([session('s'), result(reportText())]);
  s.worker(s.open());
  const { verify } = s.result(1).checks;
  assert.deepEqual(verify.map(v => [v.command, v.exit_code, v.passed]), [['exit 0', 0, true], ['echo checking && exit 4', 4, false]]);
  assert.ok(verify.every(v => Number.isInteger(v.duration_ms) && fs.existsSync(v.log_path)));
  assert.match(fs.readFileSync(verify[1].log_path, 'utf8'), /checking/);
  const ev = JSON.parse(fs.readFileSync(path.join(s.state, 'events', `${s.result(1).event_id}.json`), 'utf8'));
  assert.deepEqual(ev.verify, { passed: 1, failed: 1 });
});

test('check 13: worker killed mid-round — the next runner call marks lost_process, stops the CLI, keeps the session; revise continues it', async t => {
  const s = setup(t);
  const childPid = path.join(s.dir, 'grandchild.pid');
  s.scenario([session('sess-lost'), { child: childPid }, { sleep: 60_000 }]);
  const n = s.open();
  const workerPid = await startWorker(t, s, n);
  assert.equal(s.round(1).worker_pid, workerPid, 'the pid is in the round right after spawn');

  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  assert.ok(['queued', 'running'].includes(s.round(1).status), 'check 4: a fresh round is not taken for lost');

  assert.ok(await until(() => s.round(1).session_id === 'sess-lost' && fs.existsSync(childPid)), 'the CLI runs');
  const { cli_pid, cli_started_at } = s.round(1);
  const grandchild = Number(fs.readFileSync(childPid, 'utf8'));
  t.after(() => { killTree(cli_pid); killTree(grandchild); });
  process.kill(workerPid);
  assert.ok(await until(() => !isAlive(workerPid), 5000));
  // On Windows the CLI usually dies with the worker: libuv puts children into a job object that ends
  // with its owner. Whatever is left, the next call stops (the test below covers a surviving CLI).

  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  const row = s.round(1);
  assert.equal(row.status, 'failed');
  assert.equal(row.reason, 'lost_process');
  assert.equal(row.session_id, 'sess-lost');
  assert.ok(await until(() => !isAlive(cli_pid) && !isAlive(grandchild), 5000), 'the CLI tree is stopped');
  const res = s.result(1);
  assert.equal(res.reason, 'lost_process');
  assert.equal(res.session_id, 'sess-lost');
  assert.equal(s.store.listEvents(ID).length, 1);
  assert.ok(fs.existsSync(path.join(s.state, 'events', `${res.event_id}.json`)));

  s.scenario([session('sess-lost'), result(reportText({ ...REPORT, remarks_addressed: [{ item: 'a', resolution: 'b' }] }))]);
  s.worker(s.open('revise', { remarks: 'продолжай' }));
  assert.deepEqual(s.records().at(-1).argv.slice(4, 6), ['--resume', 'sess-lost']);
  assert.equal(s.round(2).status, 'completed');
});

test('R2: worker killed mid-round — the module files listed in cleanup.json before the CLI started are removed by reconciliation', async t => {
  const s = setup(t);
  s.scenario([session('sess-c'), { sleep: 60_000 }]);
  const n = s.open();
  const workerPid = await startWorker(t, s, n);
  assert.ok(await until(() => s.round(n).session_id === 'sess-c'), 'the CLI runs');
  const { cli_pid, cli_started_at } = s.round(n);
  t.after(() => killTree(cli_pid, cli_started_at));
  const temp = path.join(s.roundDir(n), 'fake-launch.tmp');
  const list = path.join(s.roundDir(n), 'cleanup.json');
  assert.ok(fs.existsSync(temp), 'the module made its temporary file');
  assert.deepEqual(JSON.parse(fs.readFileSync(list, 'utf8')).map(f => path.resolve(f)), [path.resolve(temp)], 'listed before the CLI started');
  process.kill(workerPid);
  assert.ok(await until(() => !isAlive(workerPid), 5000));

  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  assert.equal(s.round(n).reason, 'lost_process');
  assert.equal(fs.existsSync(temp), false, 'the file of the killed worker is removed');
  assert.equal(fs.existsSync(list), false, 'and its list');
  assert.ok(readLog(s, n).some(e => e.event === 'cleanup.swept' && e.removed === 1));
});

test('R2: files left in cleanup.json of an earlier round are removed when the next round of the task starts; a finished round leaves no list', t => {
  const s = setup(t);
  s.scenario([session('s1'), result(reportText())]);
  s.worker(s.open());
  const left = path.join(s.roundDir(1), 'left.tmp');
  fs.writeFileSync(left, 'a provider key');
  fs.writeFileSync(path.join(s.roundDir(1), 'cleanup.json'), JSON.stringify([left]));
  s.scenario([session('s1'), result(reportText())]);
  const r = s.worker(s.open('revise', { remarks: 'r' }));
  assert.equal(r.json.status, 'completed', r.stdout + r.stderr);
  assert.equal(fs.existsSync(left), false, 'the leftover of round 1 is removed');
  assert.equal(fs.existsSync(path.join(s.roundDir(1), 'cleanup.json')), false);
  assert.equal(fs.existsSync(path.join(s.roundDir(2), 'cleanup.json')), false, 'a round that ran to its end removes its list');
  assert.equal(fs.existsSync(path.join(s.roundDir(2), 'fake-launch.tmp')), false);
});

test('R2: cleanup.json removes only paths inside the round directory; others stay and are reported in runner.log', t => {
  const s = setup(t);
  s.scenario([session('s1'), result(reportText())]);
  s.worker(s.open());
  const outside = path.join(s.dir, 'outside.tmp');
  const sibling = path.join(s.roundDir(1), '..', 'r1-neighbour.tmp'); // leaves the round directory through ..
  const inside = path.join(s.roundDir(1), 'inside.tmp');
  for (const f of [outside, sibling, inside]) fs.writeFileSync(f, 'x');
  fs.writeFileSync(path.join(s.roundDir(1), 'cleanup.json'), JSON.stringify([outside, sibling, s.roundDir(1), inside]));
  s.scenario([session('s1'), result(reportText())]);
  const r = s.worker(s.open('revise', { remarks: 'r' }));
  assert.equal(r.json.status, 'completed', r.stdout + r.stderr);
  assert.equal(fs.existsSync(inside), false, 'a path inside the round directory is removed');
  assert.equal(fs.existsSync(outside), true, 'a path outside stays');
  assert.equal(fs.existsSync(sibling), true, 'a path that leaves through .. stays');
  assert.equal(fs.existsSync(s.roundDir(1)), true, 'the round directory itself stays');
  const skipped = readLog(s, 2).filter(e => e.event === 'cleanup.outside_round');
  assert.deepEqual(skipped.map(e => path.resolve(e.file)).sort(), [outside, sibling, s.roundDir(1)].map(f => path.resolve(f)).sort());
  assert.equal(skipped[0].level, 'warn');
});

test('R2: a path outside the round directory is not removed on the way in from a lost round either', async t => {
  const s = setup(t);
  s.scenario([session('sess-o'), { sleep: 60_000 }]);
  const n = s.open();
  const workerPid = await startWorker(t, s, n);
  assert.ok(await until(() => s.round(n).session_id === 'sess-o'), 'the CLI runs');
  const { cli_pid, cli_started_at } = s.round(n);
  t.after(() => killTree(cli_pid, cli_started_at));
  const outside = path.join(s.dir, 'outside-lost.tmp');
  fs.writeFileSync(outside, 'x');
  fs.writeFileSync(path.join(s.roundDir(n), 'cleanup.json'), JSON.stringify([outside]));
  process.kill(workerPid);
  assert.ok(await until(() => !isAlive(workerPid), 5000));
  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  assert.equal(s.round(n).reason, 'lost_process');
  assert.equal(fs.existsSync(outside), true);
  assert.ok(readLog(s, n).some(e => e.event === 'cleanup.outside_round'));
});

test('reconcile: a CLI that outlived its worker is stopped only if its creation time matches', async t => {
  const s = setup(t);
  const sleeper = path.join(s.dir, 'sleeper.mjs');
  fs.writeFileSync(sleeper, 'setTimeout(() => {}, 60000);');
  const cli = spawnDetached(sleeper, []);
  t.after(() => killTree(cli));
  const started = processStartTime(cli).toISOString();
  const n = s.open();
  s.store.startRound(ID, n, { worker_pid: 999_999_999 });
  s.store.updateRound(ID, n, { cli_pid: cli, cli_started_at: new Date(Date.parse(started) - 3_600_000).toISOString(), session_id: 'sess-x' });
  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  assert.equal(s.round(n).reason, 'lost_process');
  assert.equal(isAlive(cli), true, 'another creation time: a reused pid is never stopped');

  const n2 = s.open('revise', { remarks: 'r' });
  s.store.startRound(ID, n2, { worker_pid: 999_999_999 });
  s.store.updateRound(ID, n2, { cli_pid: cli, cli_started_at: started });
  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  assert.equal(s.round(n2).reason, 'lost_process');
  assert.ok(await until(() => !isAlive(cli), 5000), 'the surviving CLI is stopped');
});

test('reconcile: result.json without a final status is finished from the file, with its event_id', t => {
  const s = setup(t);
  const n = s.open();
  s.store.startRound(ID, n, { worker_pid: 999_999_999 });
  fs.mkdirSync(s.roundDir(n), { recursive: true });
  fs.writeFileSync(path.join(s.roundDir(n), 'result.json'), JSON.stringify({ event_id: '11111111-2222-3333-4444-555555555555',
    task_id: ID, round: n, status: 'completed', reason: null, session_id: 'from-file', exit_code: 0, snapshot_sha: null, actual_model: MODEL,
    report: { text: 'hello' }, diff: null, checks: { setup: null, verify: [] }, duration_sec: 1 }));
  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  const row = s.round(n);
  assert.equal(row.status, 'completed');
  assert.equal(row.session_id, 'from-file');
  assert.deepEqual(s.store.listEvents(ID).map(e => e.event_id), ['11111111-2222-3333-4444-555555555555']);
  assert.ok(fs.existsSync(path.join(s.state, 'events', '11111111-2222-3333-4444-555555555555.json')));
});

test('reconcile: stale heartbeat or a worker that never started is lost; a fresh queued round is not', t => {
  const s = setup(t);
  const old = new Date(Date.now() - 200_000).toISOString();
  const n = s.open();
  s.store.updateRound(ID, n, { heartbeat_at: old });
  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  assert.equal(s.round(n).reason, 'lost_process', 'heartbeat older than 120 s');

  const fresh = s.open('new_session', { remarks: 'r' });
  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  assert.equal(s.round(fresh).status, 'queued', 'a fresh queued round without a worker yet is not lost');

  s.store.db.prepare('UPDATE rounds SET created_at = ? WHERE task_id = ? AND round = ?').run(old, ID, fresh);
  runCli(['status', ID], { entry: s.plugin.entry, env: s.env });
  assert.equal(s.round(fresh).reason, 'lost_process', 'no heartbeat and created over 120 s ago');
});

test('reconcile: commands that must not create the state root do not', t => {
  const { entry } = pluginCopy(t);
  const state = path.join(tmpDir(t), 'none');
  runCli(['status', 'X-1'], { entry, env: { AGENT_TASK_STATE_DIR: state } });
  assert.equal(fs.existsSync(state), false);
});

test('snapshot: a worktree HEAD off the task branch is head_moved in the round warnings; round 2 diff starts at round 1', t => {
  const s = setup(t, { task: { branch: 'feature' } });
  s.scenario([session('s'), { write: { path: 'one.txt', content: '1' } }, result(reportText())]);
  s.worker(s.open());
  const first = s.result(1);
  assert.ok(first.warnings.some(w => w.code === 'head_moved'), JSON.stringify(first.warnings));
  s.scenario([session('s'), { write: { path: 'two.txt', content: '2' } }, result(reportText({ ...REPORT, remarks_addressed: [{ item: 'a', resolution: 'b' }] }))]);
  s.worker(s.open('new_session', { remarks: 'r' }));
  const second = s.result(2);
  assert.equal(git(s.repo, 'rev-parse', `refs/agent-task/${ID}/r2`), second.snapshot_sha);
  const roundPatch = fs.readFileSync(path.join(s.roundDir(2), 'diff.round.patch'), 'utf8');
  assert.match(roundPatch, /two\.txt/);
  assert.doesNotMatch(roundPatch, /one\.txt/, 'the round diff starts at the previous snapshot');
  assert.deepEqual(second.diff.files.map(f => f.path).sort(), ['one.txt', 'two.txt']);
});

test('heartbeat goes on through snapshot and verify: a verify longer than the lost threshold is not lost_process', async t => {
  // Tests shorten the liveness timings; the defaults are 15 s and 120 s. Every wait below is for a condition
  // with a wide ceiling, not a fixed interval: a loaded machine (the full parallel run) only makes it slower.
  const lostAfter = 3000;
  const timing = { AGENT_TASK_TEST_HEARTBEAT_MS: '200', AGENT_TASK_TEST_LOST_AFTER_MS: String(lostAfter) };
  const [marker, release] = ['verify-started.txt', 'verify-release.txt'];
  // The verify lasts until the test releases it (at most 2 min), so it cannot end before the status check.
  const verify = `node -e "const fs = require('fs'); fs.writeFileSync('${marker}', ''); const end = Date.now() + 120000; `
    + `const t = setInterval(() => { if (fs.existsSync('${release}') || Date.now() > end) clearInterval(t); }, 50)"`;
  const s = setup(t, { task: { verify: [verify] } });
  s.scenario([session('s'), result(reportText())]);
  const n = s.open();
  await startWorker(t, s, n, timing);
  assert.ok(await until(() => fs.existsSync(path.join(s.repo, marker)), 60_000), 'verify runs');
  const verifyAt = Date.now();
  const beatAfter = ms => () => Date.parse(s.round(n).heartbeat_at) > verifyAt + ms;
  assert.ok(await until(beatAfter(lostAfter), 60_000), 'the heartbeat goes on past the lost threshold during verify');
  runCli(['status', ID], { entry: s.plugin.entry, env: { ...s.env, ...timing } });
  assert.equal(s.round(n).status, 'running', 'a worker in verify keeps its heartbeat');
  fs.writeFileSync(path.join(s.repo, release), '');
  assert.ok(await until(() => s.round(n).status === 'completed', 60_000), s.round(n).status);
  assert.equal(s.result(n).checks.verify[0].passed, true);

  // The shortened threshold is in effect: a heartbeat twice as old as it (far below the default) is lost.
  const stale = s.open('new_session', { remarks: 'r' });
  s.store.updateRound(ID, stale, { heartbeat_at: new Date(Date.now() - 2 * lostAfter).toISOString() });
  runCli(['status', ID], { entry: s.plugin.entry, env: { ...s.env, ...timing } });
  assert.equal(s.round(stale).reason, 'lost_process');
});

test('a round finished meanwhile (cancel, abort, reconcile): result.json takes status and event_id from the store', async t => {
  const s = setup(t);
  s.scenario([session('s'), { sleep: 3000 }, result(reportText())]);
  const n = s.open();
  await startWorker(t, s, n);
  assert.ok(await until(() => s.round(n).session_id === 's'), 'the CLI runs');
  const fin = s.store.finishRound(ID, n, { status: 'cancelled', reason: 'abort' });
  const resultFile = path.join(s.roundDir(n), 'result.json');
  assert.ok(await until(() => fs.existsSync(resultFile), 20_000), 'the worker writes result.json');
  const res = s.result(n);
  assert.equal(res.status, 'cancelled');
  assert.equal(res.reason, 'abort');
  assert.equal(res.event_id, fin.event_id, 'event_id of the event in the store');
  assert.deepEqual(s.store.listEvents(ID).map(e => e.event_id), [fin.event_id]);
  assert.equal(git(s.repo, 'for-each-ref', `refs/agent-task/${ID}/r1`), '', 'no snapshot of the worker over a closed round');
});

test('abort of a running round: worker, CLI and its child are stopped; the round is cancelled with one event', async t => {
  const s = setup(t, { task: { options: { worktree_owner: 'caller' } } });
  const childPid = path.join(s.dir, 'grandchild.pid');
  s.scenario([session('sess-a'), { child: childPid }, { sleep: 60_000 }]);
  const n = s.open();
  const workerPid = await startWorker(t, s, n);
  assert.ok(await until(() => s.round(n).cli_pid && fs.existsSync(childPid)), 'the CLI runs');
  const { cli_pid } = s.round(n);
  const grandchild = Number(fs.readFileSync(childPid, 'utf8'));
  t.after(() => { killTree(cli_pid); killTree(grandchild); });
  const r = runCli(['abort', ID], { entry: s.plugin.entry, env: s.env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.round_cancelled, true);
  assert.ok(await until(() => !isAlive(workerPid) && !isAlive(cli_pid) && !isAlive(grandchild), 5000), 'worker, CLI and child stopped');
  const row = s.round(n);
  assert.equal(row.status, 'cancelled');
  assert.equal(row.reason, 'abort');
  assert.equal(row.snapshot_sha, r.json.snapshot_sha);
  assert.equal(s.store.listEvents(ID).length, 1);
});

test('the tests leave the repository they run from alone: no refs/agent-task/undefined there', () => {
  assert.equal(git(repoRoot, 'for-each-ref', 'refs/agent-task/undefined'), '');
});

test('CEA-23: each round is a commit on the task branch — message from the report summary, author the executor', t => {
  const s = setup(t);
  const base = git(s.repo, 'rev-parse', 'HEAD');
  s.scenario([session('s'), model(MODEL), { write: { path: 'one.txt', content: '1' } }, result(reportText({ ...REPORT, summary: 'Первый раунд' }))]);
  s.worker(s.open());
  const first = s.result(1);
  assert.equal(git(s.repo, 'rev-parse', 'refs/heads/master'), first.snapshot_sha, 'the branch is on the round 1 commit');
  assert.equal(git(s.repo, 'show', '--no-patch', '--format=%P|%an|%ae|%s', first.snapshot_sha), `${base}|fake/${MODEL}|fake@agent-task|Первый раунд`);
  assert.match(git(s.repo, 'show', '--no-patch', '--format=%b', first.snapshot_sha), new RegExp(`agent-task: ${ID} r1, completed`));
  assert.equal(git(s.repo, 'status', '--porcelain'), '', 'the worktree is clean after the round commit');
  assert.ok(!first.warnings.some(w => w.code === 'head_moved'), JSON.stringify(first.warnings));

  s.scenario([session('s'), { write: { path: 'two.txt', content: '2' } }, result('no json here')]);
  s.worker(s.open('revise', { remarks: 'r' }));
  const second = s.result(2);
  assert.equal(git(s.repo, 'rev-parse', 'refs/heads/master'), second.snapshot_sha);
  assert.equal(git(s.repo, 'show', '--no-patch', '--format=%P|%s', second.snapshot_sha), `${first.snapshot_sha}|agent-task: ${ID} r2, completed`, 'no report: the trailer is the message');
  assert.ok(!second.warnings.some(w => w.code === 'head_moved'), 'the round 1 commit is a known HEAD: ' + JSON.stringify(second.warnings));

  s.scenario([session('s'), result(reportText({ ...REPORT, remarks_addressed: [{ item: 'a', resolution: 'b' }] }))]);
  s.worker(s.open('revise', { remarks: 'r' }));
  assert.equal(s.result(3).snapshot_sha, second.snapshot_sha, 'a round without changes adds no empty commit');
  assert.equal(git(s.repo, 'rev-parse', 'refs/heads/master'), second.snapshot_sha);
  assert.ok(s.result(3).warnings.some(w => w.code === 'no_changes'));
});
