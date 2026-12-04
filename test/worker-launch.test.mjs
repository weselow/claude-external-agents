// Check 23 of docs/spec.md, section 14 (question 12, CEA-14): the worker outlives the command that started it
// even when the host ends that command's whole process tree or closes the job object it runs in, as Claude Code
// does on Windows when a background command ends or is stopped. Section 5: worker_launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mergeConfig, readJsonFile } from '../plugin/runner/lib/config.mjs';
import { isAlive, killTree, launchMethod, LaunchUnconfirmed, spawnDetached } from '../plugin/runner/lib/proc.mjs';
import { openStore } from '../plugin/runner/lib/store.mjs';
import { REPORT } from './fixtures.mjs';
import { cleanEnv, pluginCopy, pluginRoot, repoRoot, runCli, tmpDir, tmpRepo, until } from './helpers.mjs';

const WINDOWS = process.platform === 'win32';
const onlyWindows = { skip: !WINDOWS && 'Windows only' };
const FAKE_CLI = path.join(repoRoot, 'test', 'fake-cli.mjs');
const KILL_JOB = path.join(repoRoot, 'test', 'kill-job.ps1');
const DEFAULTS = readJsonFile(path.join(pluginRoot, 'config', 'config.json'));
const ID = 'CEA-23';
const MODEL = 'fake/model-a';
const MODELS = { fake: { default: MODEL, models: [{ id: MODEL, aliases: [], reasoning_levels: ['high'], default_level: 'high', enabled: true }] } };
const reportText = '\x60\x60\x60json\n' + JSON.stringify(REPORT) + '\n\x60\x60\x60\n';

const taskkill = (...args) => spawnSync('taskkill', args, { encoding: 'utf8', windowsHide: true });
const withStore = (state, fn) => { const st = openStore(state); try { return fn(st); } finally { st.close(); } };

/** Pids of the node.exe children of a process (Windows); PowerShell also has a conhost.exe child. */
function nodeChildrenOf(pid) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(pid)} AND Name=''node.exe''').ProcessId`], { encoding: 'utf8', windowsHide: true });
  return r.stdout.split(/\s+/).filter(Boolean).map(Number);
}

/** A plugin copy with the fake agent, a repository, a statement, a state dir; the fake CLI sleeps waitMs. */
function setup(t, { config = {}, waitMs }) {
  let state = null;
  t.after(async () => { // registered first: the worker holds the state root, the temp dirs go after it
    if (!state || !fs.existsSync(path.join(state, 'agent-task.db'))) return;
    const pids = withStore(state, st => st.listRounds(ID).map(r => r.worker_pid).filter(Boolean));
    pids.forEach(pid => killTree(pid));
    await until(() => pids.every(pid => !isAlive(pid)), 10_000);
  });
  const dir = tmpDir(t, 'agent-task-launch-');
  state = path.join(dir, 'state');
  const plugin = pluginCopy(t, { models: MODELS, config: mergeConfig(DEFAULTS,
    mergeConfig({ worktrees_root: path.join(dir, 'wt'), agents: { fake: { script: FAKE_CLI } } }, config)) });
  const repo = tmpRepo(t);
  const files = { statement: path.join(dir, 'statement.md'), remarks: path.join(dir, 'remarks.md'), scenario: path.join(dir, 'scenario.json'), record: path.join(dir, 'record.jsonl') };
  fs.writeFileSync(files.statement, 'Сделай файл.\n');
  fs.writeFileSync(files.remarks, 'Поправь.\n');
  fs.writeFileSync(files.scenario, JSON.stringify({ record: files.record, steps: [
    { print: { type: 'session', id: 'sess-23' } }, { print: { type: 'model', id: MODEL } }, { sleep: waitMs },
    { write: { path: 'a.txt', content: 'a\n' } }, { print: { type: 'result', text: reportText, usage: { input_tokens: 1, output_tokens: 1, cached_input_tokens: 0 } } },
  ] }));
  const env = { AGENT_TASK_STATE_DIR: state, AGENT_TASK_TEST_ADAPTERS: '1', AGENT_FAKE_SCENARIO: files.scenario, AGENT_TASK_TEST_POLL_MS: '200' };
  const submitArgs = ['submit', '--agent', 'fake', '--base', 'master', '--statement', files.statement, '--request-id', 'req-1', '--task-id', ID, '--wait'];
  return {
    state, repo, files, env, plugin, submitArgs,
    row: () => withStore(state, st => st.getRound(ID, 1)),
    row2: () => withStore(state, st => st.getRound(ID, 2)),
    cli: args => runCli(args, { entry: plugin.entry, env, cwd: repo }),
    records: () => (fs.existsSync(files.record) ? fs.readFileSync(files.record, 'utf8').trim().split('\n') : []),
  };
}

/** Runs submit --wait in a kill-on-close job (kill-job.ps1); resolves once the worker has marked the round running. */
async function submitInJob(t, s) {
  const host = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', KILL_JOB,
    process.execPath, s.plugin.entry, ...s.submitArgs], { cwd: s.repo, env: cleanEnv(s.env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  t.after(() => taskkill('/PID', String(host.pid), '/T', '/F')); // a failed check must not leave the host waiting
  let out = '';
  host.stdout.on('data', c => { out += c; });
  host.stderr.on('data', c => { out += c; });
  const closed = new Promise(resolve => host.on('close', resolve));
  const running = await until(() => s.row()?.status === 'running', 30_000);
  assert.ok(running, 'the worker started the round; host output: ' + out + ' round: ' + JSON.stringify(s.row()));
  assert.match(out, /in-job/, 'the command runs inside the job');
  const submit = nodeChildrenOf(host.pid);
  assert.equal(submit.length, 1, 'the job host runs exactly the submit command: ' + submit);
  return { host, closed, submitPid: submit[0], output: () => out };
}

for (const [how, args] of [['the job object closes', []], ['the process tree is stopped', ['/T']]]) {
  test(`check 23: worker_launch auto on Windows — ${how}, the worker lives on and finishes the round`, onlyWindows, async t => {
    const s = setup(t, { waitMs: 6000 });
    const job = await submitInJob(t, s);
    const worker = s.row().worker_pid;
    assert.ok(isAlive(worker), 'worker alive before the stop');
    const k = taskkill('/PID', String(job.host.pid), ...args, '/F');
    assert.equal(k.status, 0, k.stdout + k.stderr);
    await job.closed;
    assert.ok(await until(() => !isAlive(job.submitPid), 10_000), 'the waiting submit went down with the job');
    assert.ok(isAlive(worker), 'the worker outlived the job and the tree');

    const w = s.cli(['result', ID, '--wait']);
    assert.equal(w.code, 0, w.stderr + w.stdout);
    assert.equal(w.json.round.status, 'completed', JSON.stringify(w.json.round));
    assert.equal(s.records().length, 1, 'the CLI ran once');
  });
}

test('check 23 (control): worker_launch spawn — a detached child dies with the job, as in the live run', onlyWindows, async t => {
  const s = setup(t, { waitMs: 60_000, config: { worker_launch: 'spawn' } });
  const job = await submitInJob(t, s);
  const worker = s.row().worker_pid;
  assert.equal(taskkill('/PID', String(job.host.pid), '/F').status, 0);
  await job.closed;
  assert.ok(await until(() => !isAlive(worker), 10_000), 'a detached worker is still in the job and dies with it');
});

test('worker_launch auto: a failed WMI launch falls back to spawn with a warning; the round still runs', onlyWindows, async t => {
  const s = setup(t, { waitMs: 0 });
  const r = runCli(s.submitArgs.filter(a => a !== '--wait'), { entry: s.plugin.entry, env: { ...s.env, AGENT_TASK_TEST_LAUNCH_FAIL: 'wmi' }, cwd: s.repo });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stderr, /worker launch via wmi failed, started as a child process/);
  const log = fs.readFileSync(path.join(s.state, 'tasks', ID, 'runner.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(log.find(e => e.event === 'worker.launch_fallback')?.level, 'warn');
  assert.equal(log.find(e => e.event === 'worker.launched')?.method, 'spawn');
  const w = s.cli(['result', ID, '--wait']);
  assert.equal(w.json.round.status, 'completed', JSON.stringify(w.json.round));
});

test('worker_launch wmi, set explicitly: a failed launch fails the submit, the task is failed/prepare', onlyWindows, t => {
  const s = setup(t, { waitMs: 0, config: { worker_launch: 'wmi' } });
  const r = runCli(s.submitArgs.filter(a => a !== '--wait'), { entry: s.plugin.entry, env: { ...s.env, AGENT_TASK_TEST_LAUNCH_FAIL: 'wmi' }, cwd: s.repo });
  assert.notEqual(r.code, 0, r.stdout);
  assert.equal(r.json.ok, false);
  assert.match(r.json.error.message, /wmi launch fails/);
  const task = withStore(s.state, st => st.getTask(ID));
  assert.deepEqual([task.state, task.reason], ['failed', 'prepare']);
});

test('worker_launch wmi, set explicitly: a failed launch of revise leaves the round failed/prepare and the task open', onlyWindows, t => {
  const s = setup(t, { waitMs: 0, config: { worker_launch: 'wmi' } });
  const first = s.cli(s.submitArgs);
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const r = runCli(['revise', ID, '--round', '1', '--request-id', 'rv-1', '--remarks', s.files.remarks],
    { entry: s.plugin.entry, env: { ...s.env, AGENT_TASK_TEST_LAUNCH_FAIL: 'wmi' }, cwd: s.repo });
  assert.notEqual(r.code, 0, r.stdout);
  assert.match(r.json.error.message, /wmi launch fails/);
  assert.deepEqual([s.row2().status, s.row2().reason], ['failed', 'prepare']);
  assert.equal(withStore(s.state, st => st.getTask(ID)).state, 'open', 'the task stays open for another revise');
  assert.equal(s.records().length, 1, 'no second CLI run');
});

test('worker_launch auto: no answer from WMI in time — no fallback, the round stays with the worker WMI may have started', onlyWindows, async t => {
  // The PowerShell side creates the process, then answers late: the call times out although the worker exists.
  const s = setup(t, { waitMs: 12_000 });
  const r = runCli(s.submitArgs.filter(a => a !== '--wait'), { entry: s.plugin.entry, cwd: s.repo,
    env: { ...s.env, AGENT_TASK_TEST_WMI_TIMEOUT_MS: '8000', AGENT_TASK_TEST_WMI_DELAY_MS: '60000' } });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.doesNotMatch(r.stderr, /started as a child process/);
  const log = fs.readFileSync(path.join(s.state, 'tasks', ID, 'runner.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(log.find(e => e.event === 'worker.launch_unconfirmed')?.level, 'warn');
  assert.equal(log.find(e => e.event === 'worker.launch_fallback'), undefined, 'a second worker must not be started');
  const w = s.cli(['result', ID, '--wait']);
  assert.equal(w.json.round.status, 'completed', JSON.stringify(w.json.round));
  assert.equal(s.records().length, 1, 'the CLI ran once');
});

test('worker_launch wmi: an error of the PowerShell side comes back readable when the console is OEM, not UTF-8', onlyWindows, t => {
  const text = 'сбой запуска: проверка кодировки';
  // The hook makes the PowerShell console start in cp866, as a new console does on a Russian Windows without UTF-8 mode.
  const was = process.env.AGENT_TASK_TEST_WMI_CODEPAGE;
  process.env.AGENT_TASK_TEST_WMI_CODEPAGE = '866';
  t.after(() => { if (was === undefined) delete process.env.AGENT_TASK_TEST_WMI_CODEPAGE; else process.env.AGENT_TASK_TEST_WMI_CODEPAGE = was; });
  assert.throws(() => spawnDetached('x.mjs', [], { env: { AGENT_TASK_TEST_WMI_FAIL_TEXT: text }, method: 'wmi' }),
    e => e.message.includes(text) && !(e instanceof LaunchUnconfirmed));
});

test('worker_launch: auto is wmi on Windows and spawn elsewhere; explicit values stay', () => {
  assert.equal(launchMethod('auto', 'win32'), 'wmi');
  assert.equal(launchMethod('auto', 'linux'), 'spawn');
  assert.equal(launchMethod('spawn', 'win32'), 'spawn');
  assert.equal(launchMethod('wmi', 'win32'), 'wmi');
  assert.equal(launchMethod(undefined, 'win32'), 'wmi', 'a missing key means auto');
  assert.throws(() => launchMethod('wmi', 'linux'), { code: 'internal' });
});

test('worker_launch wmi: the process gets exactly the given arguments, environment and cwd, and is not our child', onlyWindows, async t => {
  let pid = null;
  t.after(async () => { // before tmpDir: the process holds the dir as its cwd
    if (pid) killTree(pid);
    await until(() => !pid || !isAlive(pid), 10_000);
  });
  const dir = tmpDir(t, 'agent-task-wmi-кир ');
  const out = path.join(dir, 'out.json');
  const script = path.join(dir, 'probe.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
fs.writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), env: process.env, cwd: process.cwd(), ppid: process.ppid }));
setTimeout(() => {}, 60000);
`);
  const args = [out, 'plain', 'with space', 'quote"inside', 'trail\\', 'back\\\\"slash', '', 'кириллица & | ^ % $'];
  const env = { SystemRoot: process.env.SystemRoot, AGENT_TASK_PROBE: 'значение с "кавычками" и =', PATH: process.env.PATH };
  pid = spawnDetached(script, args, { env, cwd: dir, method: 'wmi' });
  assert.ok(await until(() => fs.existsSync(out) && fs.readFileSync(out, 'utf8') !== '', 15_000), 'the process ran');
  const got = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(got.argv, args.slice(1));
  assert.equal(got.env.AGENT_TASK_PROBE, env.AGENT_TASK_PROBE);
  assert.equal(got.env.AGENT_TASK_STATE_DIR, undefined, 'nothing beyond the given environment');
  assert.equal(path.resolve(got.cwd), path.resolve(dir));
  assert.notEqual(got.ppid, process.pid, 'started by the system, not as our child');
  assert.ok(isAlive(pid), 'the returned pid is the process');
});
