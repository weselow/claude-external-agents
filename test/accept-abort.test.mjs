// Checks 16, 17 and the accept/abort part of 18 (docs/spec.md, section 14). submit and the worker are other
// tasks, so a test builds the state they would leave: a task in the store, a round, a snapshot in its ref.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { prepareWorktree, resetWorktree, snapshot, snapshotRef } from '../plugin/runner/lib/git.mjs';
import { openStore } from '../plugin/runner/lib/store.mjs';
import { git, pluginCopy, repoRoot, runCli, tmpDir } from './helpers.mjs';

const ID = 'CEA-99';

function makeRepo(repo) {
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@localhost');
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return git(repo, 'rev-parse', 'HEAD');
}

// owner: 'runner' (own branch and worktree) or 'caller' (a ready .worktrees/<ID> on branch <ID>).
// round: 'completed' (snapshot in refs/agent-task/<ID>/r1), 'running' or 'queued'.
// commit: the round snapshot is a commit on the task branch, as the worker makes it (CEA-23).
// empty: the round changes nothing, its snapshot is the base.
function setupTask(t, { owner = 'runner', round = 'completed', commit = false, empty = false } = {}) {
  const dir = tmpDir(t, 'agent-task-cmd-');
  const repo = path.join(dir, 'repo');
  const base_sha = makeRepo(repo);
  const state = path.join(dir, 'state');
  let worktree;
  if (owner === 'caller') {
    worktree = path.join(repo, '.worktrees', ID);
    git(repo, 'worktree', 'add', '-q', '-b', ID, worktree, 'master');
  }
  const prep = prepareWorktree({ repo, task_id: ID, agent: 'glm', base_sha, worktree });
  const store = openStore(state);
  try {
    store.createTask({ task_id: ID, request_id: 'req-1', agent: 'glm', repo, base_ref: 'master', base_sha,
      branch: prep.branch, worktree: prep.worktree, model: 'm', effort: null, title: 'T', timeout_sec: 60,
      max_rounds: 5, setup: null, verify: [], options: { worktree_owner: prep.worktree_owner } });
    store.openRound(ID, { request_id: 'r1', kind: 'first', after_round: 0 });
    if (!empty) fs.writeFileSync(path.join(prep.worktree, 'work.txt'), 'done\n');
    let snap = null;
    if (round !== 'queued') store.startRound(ID, 1, { worker_pid: null });
    if (round === 'completed') {
      const round1 = commit ? { message: 'Сделал work.txt\n\nagent-task: CEA-99 r1, completed', author: { name: 'glm/m', email: 'glm@agent-task' } } : undefined;
      snap = snapshot({ worktree: prep.worktree, task_id: ID, name: 'r1', base_sha, branch: prep.branch, commit: round1 });
      store.finishRound(ID, 1, { status: 'completed', snapshot_sha: snap.sha });
    }
    return { dir, repo, state, base_sha, ...prep, snap };
  } finally {
    store.close();
  }
}

const cli = (s, ...args) => runCli(args, { env: { AGENT_TASK_STATE_DIR: s.state } });

function readStore(s, fn) {
  const store = openStore(s.state);
  try { return fn(store); } finally { store.close(); }
}

const branchSha = (s, b = s.branch) => git(s.repo, 'rev-parse', 'refs/heads/' + b);
const hasBranch = (s, b = s.branch) => git(s.repo, 'branch', '--list', b) !== '';

// A process whose cwd is inside the worktree, as a dev server left by the model would be.
async function holder(cwd) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  return async () => { child.kill(); await new Promise(r => child.once('exit', r)); };
}

const WIN = { skip: process.platform !== 'win32' && 'Windows refuses to rename a held directory; other OSes do not' };

test('accept after an abort that cancelled the last round and stopped on worktree_busy: task_closed, nothing moves (R5 of CEA-9)', t => {
  const s = setupTask(t, { round: 'running' });
  const before = branchSha(s);
  readStore(s, st => st.finishRound(ID, 1, { status: 'cancelled', reason: 'abort' }));
  const r = cli(s, 'accept', ID);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.error.code, 'task_closed');
  assert.match(r.json.error.message, /abort/);
  assert.equal(branchSha(s), before);
  assert.equal(fs.existsSync(s.worktree), true);
  assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
  assert.equal(cli(s, 'accept', ID, '--round', '1').json.error.code, 'task_closed', 'an explicit --round changes nothing');
});

test('check 16: accept puts the branch on the snapshot and removes the worktree; the snapshot ref stays', t => {
  const s = setupTask(t);
  const r = cli(s, 'accept', ID);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.state, 'accepted');
  assert.equal(r.json.commit, s.snap.sha);
  assert.equal(r.json.worktree_removed, true);
  assert.equal(branchSha(s), s.snap.sha);
  assert.equal(fs.existsSync(s.worktree), false);
  assert.equal(git(s.repo, 'rev-parse', snapshotRef(ID, 'r1')), s.snap.sha);
  assert.equal(readStore(s, st => st.getTask(ID).state), 'accepted');
  const journal = fs.readFileSync(path.join(s.state, 'tasks', ID, 'runner.log'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(journal.some(e => e.event === 'git' && e.task_id === ID && typeof e.duration_ms === 'number'));
});

test('check 16: accept --message makes a new commit with that message on the snapshot tree', t => {
  const s = setupTask(t);
  const r = cli(s, 'accept', ID, '--message', 'CEA-99: сделано');
  assert.equal(r.code, 0, r.stderr);
  const head = branchSha(s);
  assert.notEqual(head, s.snap.sha);
  assert.equal(r.json.commit, head);
  assert.equal(git(s.repo, 'log', '-1', '--format=%s|%P', head), 'CEA-99: сделано|' + s.base_sha);
  assert.equal(git(s.repo, 'rev-parse', head + '^{tree}'), git(s.repo, 'rev-parse', s.snap.sha + '^{tree}'));
  assert.equal(git(s.repo, 'rev-parse', snapshotRef(ID, 'r1')), s.snap.sha, 'snapshot ref unchanged');
});

test('check 16: accept --keep-worktree leaves the worktree with a clean status', t => {
  const s = setupTask(t);
  const r = cli(s, 'accept', ID, '--keep-worktree');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.worktree_removed, false);
  assert.ok(fs.existsSync(path.join(s.worktree, 'work.txt')));
  assert.equal(git(s.worktree, 'status', '--porcelain'), '');
  assert.equal(git(s.worktree, 'rev-parse', 'HEAD'), s.snap.sha);
});

test('check 16: a closed task is task_closed, a running round busy, an unknown task not_found', t => {
  const s = setupTask(t);
  assert.equal(cli(s, 'accept', ID).code, 0);
  const again = cli(s, 'accept', ID);
  assert.equal(again.code, 3);
  assert.equal(again.json.error.code, 'task_closed');
  assert.equal(cli(s, 'abort', ID).json.error.code, 'task_closed');
  const missing = cli(s, 'accept', 'NOPE-1');
  assert.equal(missing.code, 4);
  assert.equal(missing.json.error.code, 'not_found');

  const running = setupTask(t, { round: 'running' });
  const busy = cli(running, 'accept', ID);
  assert.equal(busy.code, 3);
  assert.equal(busy.json.error.code, 'busy');
  assert.equal(cli(running, 'accept', ID, '--round', '1').json.error.code, 'not_finished');
  assert.equal(cli(running, 'accept', ID, '--round', '7').json.error.code, 'not_found');
  assert.equal(branchSha(running), running.base_sha);
  assert.ok(fs.existsSync(running.worktree));
});

test('check 16: a held worktree is worktree_busy and nothing changes; once free, accept goes through', WIN, async t => {
  const s = setupTask(t);
  const release = await holder(s.worktree);
  try {
    const r = cli(s, 'accept', ID);
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'worktree_busy');
    assert.equal(branchSha(s), s.base_sha, 'branch not moved');
    assert.ok(fs.existsSync(path.join(s.worktree, 'work.txt')));
    assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
  } finally {
    await release();
  }
  assert.equal(cli(s, 'accept', ID).code, 0);
  assert.equal(fs.existsSync(s.worktree), false);
});

test('check 16: HEAD moved to another branch: update-ref and head_moved', t => {
  const s = setupTask(t);
  git(s.worktree, 'checkout', '-q', '-b', 'side');
  const r = cli(s, 'accept', ID, '--keep-worktree');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(branchSha(s), s.snap.sha);
  assert.deepEqual(r.json.warnings.map(w => w.code), ['head_moved']);
});

test('check 18: accept keeps the caller worktree and branch; the branch moves with the index', t => {
  const s = setupTask(t, { owner: 'caller' });
  assert.equal(s.worktree_owner, 'caller');
  const r = cli(s, 'accept', ID);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.worktree_removed, false);
  assert.ok(fs.existsSync(s.worktree));
  assert.equal(branchSha(s, ID), s.snap.sha);
  assert.equal(git(s.worktree, 'status', '--porcelain'), '');
});

test('check 17: abort cancels the round, keeps a snapshot in .../aborted, removes the worktree, keeps the branch', t => {
  const s = setupTask(t, { round: 'running' });
  fs.writeFileSync(path.join(s.worktree, 'late.txt'), 'half\n');
  const r = cli(s, 'abort', ID);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.state, 'aborted');
  assert.equal(r.json.round_cancelled, true);
  const aborted = git(s.repo, 'rev-parse', snapshotRef(ID, 'aborted'));
  assert.equal(r.json.snapshot_sha, aborted);
  assert.deepEqual(git(s.repo, 'ls-tree', '--name-only', aborted).split('\n'), ['README.md', 'late.txt', 'work.txt']);
  assert.equal(fs.existsSync(s.worktree), false);
  assert.equal(branchSha(s), s.base_sha, 'branch stays where it was');
  const { task, round, events } = readStore(s, st => ({ task: st.getTask(ID), round: st.getRound(ID, 1), events: st.listEvents(ID) }));
  assert.equal(task.state, 'aborted');
  assert.equal(round.status, 'cancelled');
  assert.equal(round.snapshot_sha, aborted);
  assert.equal(events.length, 1);
  const files = JSON.parse(fs.readFileSync(path.join(s.state, 'tasks', ID, 'r1', 'changed-files.json'), 'utf8'));
  assert.deepEqual(files.map(f => f.path), ['late.txt', 'work.txt']);
});

test('check 17: abort after a finished round keeps the round snapshots; --delete-branch deletes the branch', t => {
  const s = setupTask(t);
  const r = cli(s, 'abort', ID, '--delete-branch');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.round_cancelled, false);
  assert.equal(r.json.branch_deleted, true);
  assert.equal(hasBranch(s), false);
  assert.equal(git(s.repo, 'rev-parse', snapshotRef(ID, 'r1')), s.snap.sha);
  assert.equal(readStore(s, st => st.getRound(ID, 1).status), 'completed');
  assert.equal(cli(s, 'abort', ID).json.error.code, 'task_closed');
});

test('check 17: a held worktree is worktree_busy, the task stays open; a second abort finishes it', WIN, async t => {
  const s = setupTask(t, { round: 'queued' });
  const release = await holder(s.worktree);
  try {
    const r = cli(s, 'abort', ID, '--delete-branch');
    assert.equal(r.code, 3);
    assert.equal(r.json.error.code, 'worktree_busy');
    assert.ok(fs.existsSync(path.join(s.worktree, 'work.txt')));
    assert.ok(hasBranch(s));
    assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
  } finally {
    await release();
  }
  const r = cli(s, 'abort', ID, '--delete-branch');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.existsSync(s.worktree), false);
  assert.equal(hasBranch(s), false);
  assert.equal(readStore(s, st => st.getRound(ID, 1).status), 'cancelled');
});

test('check 18: abort keeps the caller worktree and branch; --delete-branch warns branch_kept', t => {
  const s = setupTask(t, { owner: 'caller' });
  const r = cli(s, 'abort', ID, '--delete-branch');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.worktree_removed, false);
  assert.equal(r.json.branch_deleted, false);
  assert.deepEqual(r.json.warnings.map(w => w.code), ['branch_kept']);
  assert.ok(fs.existsSync(path.join(s.worktree, 'work.txt')));
  assert.equal(branchSha(s, ID), s.base_sha);
});

test('check 16: accept is not_found when the snapshot ref is gone or moved; nothing changes', t => {
  for (const spoil of ['delete', 'move']) {
    const s = setupTask(t);
    const ref = snapshotRef(ID, 'r1');
    if (spoil === 'delete') git(s.repo, 'update-ref', '-d', ref);
    else git(s.repo, 'update-ref', ref, s.base_sha);
    const r = cli(s, 'accept', ID);
    assert.equal(r.code, 4, spoil);
    assert.equal(r.json.error.code, 'not_found', spoil);
    assert.equal(branchSha(s), s.base_sha, spoil + ': branch not moved');
    assert.ok(fs.existsSync(path.join(s.worktree, 'work.txt')), spoil + ': worktree kept');
    assert.equal(readStore(s, st => st.getTask(ID).state), 'open', spoil);
  }
});

// What an interrupted busy check leaves: the worktree renamed to a sibling <worktree>.busy-check-<hex>.
const leaveBusyCheck = (s, hex = 'deadbeef') => {
  const left = `${s.worktree}.busy-check-${hex}`;
  fs.renameSync(s.worktree, left);
  return left;
};

test('accept moves a worktree left by an interrupted busy check back and goes on', t => {
  const s = setupTask(t);
  const left = leaveBusyCheck(s);
  const r = cli(s, 'accept', ID, '--keep-worktree');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.warnings.map(w => w.code), ['worktree_restored']);
  assert.equal(fs.existsSync(left), false);
  assert.equal(git(s.worktree, 'status', '--porcelain'), '', 'branch moved with the index by reset');
  assert.equal(branchSha(s), s.snap.sha);
});

test('abort moves a worktree left by an interrupted busy check back, snapshots and removes it', t => {
  const s = setupTask(t, { round: 'queued' });
  const left = leaveBusyCheck(s);
  const r = cli(s, 'abort', ID);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.warnings.map(w => w.code), ['worktree_restored']);
  assert.ok(r.json.snapshot_sha);
  assert.equal(r.json.worktree_removed, true);
  assert.equal(fs.existsSync(left), false);
  assert.equal(fs.existsSync(s.worktree), false);
});

test('accept and abort refuse two busy-check leftovers, naming them; nothing changes', t => {
  const s = setupTask(t);
  const a = leaveBusyCheck(s, 'aaaaaaaa');
  fs.mkdirSync(s.worktree);
  const b = leaveBusyCheck(s, 'bbbbbbbb');
  for (const cmd of ['accept', 'abort']) {
    const r = cli(s, cmd, ID);
    assert.equal(r.json.error.code, 'internal', cmd);
    assert.ok(r.json.error.message.includes(a) && r.json.error.message.includes(b), r.json.error.message);
    assert.equal(readStore(s, st => st.getTask(ID).state), 'open', cmd);
  }
  assert.equal(branchSha(s), s.base_sha);
});

test('accept with the worktree gone warns worktree_missing', t => {
  const s = setupTask(t);
  fs.rmSync(s.worktree, { recursive: true, force: true });
  const r = cli(s, 'accept', ID);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.worktree_removed, false);
  assert.deepEqual(r.json.warnings.map(w => w.code), ['worktree_missing']);
  assert.equal(branchSha(s), s.snap.sha);
});

test('check 17: a second abort after worktree_busy keeps a ref on the cancelled round snapshot', WIN, async t => {
  const s = setupTask(t, { round: 'running' });
  const release = await holder(s.worktree);
  try {
    assert.equal(cli(s, 'abort', ID).json.error.code, 'worktree_busy');
  } finally {
    await release();
  }
  const first = readStore(s, st => st.getRound(ID, 1).snapshot_sha);
  fs.writeFileSync(path.join(s.worktree, 'later.txt'), 'after the first abort\n');
  const r = cli(s, 'abort', ID);
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.json.snapshot_sha, first, 'the second abort snapshots the later state');
  assert.equal(readStore(s, st => st.getRound(ID, 1).snapshot_sha), first);
  assert.equal(git(s.repo, 'rev-parse', snapshotRef(ID, 'r1')), first, 'the cancelled round snapshot keeps a ref');
});

test('accept and abort on an empty state directory are not_found and do not create the database (R2)', t => {
  const { entry } = pluginCopy(t);
  const state = path.join(tmpDir(t), 'none');
  for (const args of [['accept', 'X-1'], ['abort', 'X-1'], ['abort', 'X-1', '--delete-branch'], ['accept', 'X-1', '--round', '1']]) {
    const r = runCli(args, { entry, env: { AGENT_TASK_STATE_DIR: state } });
    assert.equal(r.code, 4, args.join(' ') + ': ' + r.stderr);
    assert.equal(r.json.error.code, 'not_found', args.join(' '));
    assert.equal(fs.existsSync(state), false, args.join(' ') + ': state root must not be created');
  }
});

// ---- CEA-23: round commits on the branch, accept --push --pr ----

const FAKE_GH = path.join(repoRoot, 'test', 'fake-gh.mjs');

function addOrigin(s) {
  const bare = path.join(s.dir, 'origin.git');
  git(s.dir, 'init', '-q', '--bare', bare);
  git(s.repo, 'remote', 'add', 'origin', bare);
  git(s.repo, 'push', '-q', 'origin', 'master');
  return bare;
}

// The user config layer points gh_command at the fake gh (or at a missing program).
function useGh(s, command = [process.execPath, FAKE_GH]) {
  fs.writeFileSync(path.join(s.state, 'config.json'), JSON.stringify({ gh_command: command }));
  return path.join(s.dir, 'gh-record.jsonl');
}
const ghCalls = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
const cliEnv = (s, env, ...args) => runCli(args, { env: { AGENT_TASK_STATE_DIR: s.state, ...env } });

test('CEA-23: abort after a round commit keeps it on the branch and does not warn head_moved', t => {
  const s = setupTask(t, { commit: true });
  assert.equal(branchSha(s), s.snap.sha, 'the round commit is on the branch');
  const r = cli(s, 'abort', ID);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.warnings, []);
  assert.equal(branchSha(s), s.snap.sha);
});

test('CEA-23: accept --push sends the branch to origin; no PR', t => {
  const s = setupTask(t, { commit: true });
  const bare = addOrigin(s);
  const r = cli(s, 'accept', ID, '--push');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.pushed, true);
  assert.equal(r.json.pr_url, null);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + s.branch), s.snap.sha);
  assert.equal(git(bare, 'log', '-1', '--format=%an|%s', s.snap.sha), 'glm/m|Сделал work.txt');
});

test('CEA-23: accept --pr pushes and opens a PR through gh, never merges; an open PR is reused', t => {
  const s = setupTask(t, { commit: true });
  const bare = addOrigin(s);
  const record = useGh(s);
  fs.mkdirSync(path.join(s.state, 'tasks', ID, 'r1'), { recursive: true });
  fs.writeFileSync(path.join(s.state, 'tasks', ID, 'r1', 'report.json'), JSON.stringify({ summary: 'Сделал work.txt' }));
  const r = cliEnv(s, { FAKE_GH_RECORD: record }, 'accept', ID, '--pr');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.pushed, true, '--pr includes --push');
  assert.equal(r.json.pr_url, 'https://github.example/o/r/pull/7');
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + s.branch), s.snap.sha);
  const calls = ghCalls(record);
  const create = calls.find(c => c.argv[0] === 'pr' && c.argv[1] === 'create');
  assert.ok(create, JSON.stringify(calls));
  const arg = k => create.argv[create.argv.indexOf(k) + 1];
  assert.equal(arg('--head'), s.branch);
  assert.equal(arg('--base'), 'master');
  assert.equal(arg('--title'), 'T');
  assert.match(create.stdin, /Сделал work\.txt/);
  assert.ok(calls.every(c => !c.argv.includes('merge')), 'the runner never merges');

  const again = setupTask(t, { commit: true });
  addOrigin(again);
  const rec2 = useGh(again);
  const r2 = cliEnv(again, { FAKE_GH_RECORD: rec2, FAKE_GH_EXISTING: 'https://github.example/o/r/pull/3' }, 'accept', ID, '--pr', '--message', 'CEA-99: итог');
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(r2.json.pr_url, 'https://github.example/o/r/pull/3');
  assert.ok(!ghCalls(rec2).some(c => c.argv[1] === 'create'), 'an open PR of the branch is not created again');
});

test('CEA-23: accept --pr without gh is gh_missing and changes nothing', t => {
  const s = setupTask(t);
  const bare = addOrigin(s);
  useGh(s, [path.join(s.dir, 'no-such-gh.exe')]);
  const r = cli(s, 'accept', ID, '--pr');
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.json.error.code, 'gh_missing');
  assert.match(r.json.error.message, /gh/);
  assert.equal(branchSha(s), s.base_sha, 'branch not moved');
  assert.ok(fs.existsSync(s.worktree));
  assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
  assert.equal(git(bare, 'branch', '--list', s.branch), '', 'nothing pushed');
});

test('CEA-23: accept --push without a remote origin is bad_args and changes nothing', t => {
  const s = setupTask(t);
  const r = cli(s, 'accept', ID, '--push');
  assert.equal(r.code, 2, r.stderr);
  assert.equal(r.json.error.code, 'bad_args');
  assert.equal(branchSha(s), s.base_sha);
  assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
});

test('CEA-23: accept --message squashes the round commits into one commit on the base', t => {
  const s = setupTask(t, { commit: true });
  const r = cli(s, 'accept', ID, '--message', 'CEA-99: итог');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(git(s.repo, 'log', '-1', '--format=%P|%an|%s', branchSha(s)), s.base_sha + '|glm/m|CEA-99: итог');
});

// One more finished round n as the worker makes it: a commit on the task branch; reset: revise --reset before it.
function addRound(s, n, { file: name, reset = false }) {
  const store = openStore(s.state);
  try {
    store.openRound(ID, { request_id: 'r' + n, kind: 'new_session', after_round: n - 1 });
    if (reset) resetWorktree({ worktree: s.worktree, base_sha: s.base_sha });
    store.startRound(ID, n, { worker_pid: null });
    fs.writeFileSync(path.join(s.worktree, name), `round ${n}\n`);
    const snap = snapshot({ worktree: s.worktree, task_id: ID, name: 'r' + n, base_sha: s.base_sha, branch: s.branch,
      commit: { message: `Раунд ${n}`, author: { name: 'glm/m', email: 'glm@agent-task' } } });
    store.finishRound(ID, n, { status: 'completed', snapshot_sha: snap.sha });
    return snap;
  } finally {
    store.close();
  }
}

const treeFiles = (s, sha) => git(s.repo, 'ls-tree', '--name-only', sha).split('\n').sort();
const waitSec = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);

test('CEA-23 R1: accept --message --pr repeated after a gh failure reuses the pushed commit and opens the PR', t => {
  const s = setupTask(t, { commit: true });
  const bare = addOrigin(s);
  const record = useGh(s);
  const r1 = cliEnv(s, { FAKE_GH_RECORD: record, FAKE_GH_FAIL_CREATE: '1' }, 'accept', ID, '--pr', '--message', 'CEA-99: итог');
  assert.equal(r1.code, 1, r1.stdout);
  assert.equal(r1.json.error.code, 'internal');
  const pushed = git(bare, 'rev-parse', 'refs/heads/' + s.branch);
  assert.equal(pushed, branchSha(s), 'push went through before gh failed');
  assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
  waitSec(); // a new commit-tree a second later would get another SHA
  const r2 = cliEnv(s, { FAKE_GH_RECORD: record }, 'accept', ID, '--pr', '--message', 'CEA-99: итог');
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json.commit, pushed, 'the squash commit of the first try is reused');
  assert.equal(r2.json.pr_url, 'https://github.example/o/r/pull/7');
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + s.branch), pushed);
  assert.equal(readStore(s, st => st.getTask(ID).state), 'accepted');
});

// accept --pr --message M whose gh pr create fails: the squash commit is on origin and on the branch.
function failedPr(t) {
  const s = setupTask(t, { commit: true });
  const bare = addOrigin(s);
  const record = useGh(s);
  const r = cliEnv(s, { FAKE_GH_RECORD: record, FAKE_GH_FAIL_CREATE: '1' }, 'accept', ID, '--pr', '--message', 'CEA-99: итог');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error.message, /repeat accept --pr/);
  waitSec(); // a new commit-tree a second later would get another SHA
  return { s, bare, record, pushed: git(bare, 'rev-parse', 'refs/heads/' + s.branch) };
}

test('CEA-23 R4: after a gh failure accept --pr without --message, as the hint says, reuses the pushed commit', t => {
  const { s, bare, record, pushed } = failedPr(t);
  const r = cliEnv(s, { FAKE_GH_RECORD: record }, 'accept', ID, '--pr');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.commit, pushed);
  assert.equal(r.json.pr_url, 'https://github.example/o/r/pull/7');
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + s.branch), pushed);
  assert.equal(branchSha(s), pushed);
  assert.equal(readStore(s, st => st.getTask(ID).state), 'accepted');
});

test('CEA-23 R4: after a gh failure another --message is bad_args and moves nothing; the same one still finishes', t => {
  const { s, bare, record, pushed } = failedPr(t);
  const r = cliEnv(s, { FAKE_GH_RECORD: record }, 'accept', ID, '--pr', '--message', 'CEA-99: другое');
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(r.json.error.code, 'bad_args');
  assert.match(r.json.error.message, /same --message/);
  assert.equal(branchSha(s), pushed, 'local branch not moved');
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + s.branch), pushed, 'origin not touched');
  assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
  const again = cliEnv(s, { FAKE_GH_RECORD: record }, 'accept', ID, '--pr', '--message', 'CEA-99: итог');
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.equal(again.json.commit, pushed);
});

test('CEA-23 R4: the round commit pushed, then accept --push --message is bad_args: the push would not fast-forward', t => {
  const s = setupTask(t, { commit: true });
  const bare = addOrigin(s);
  const record = useGh(s);
  const r1 = cliEnv(s, { FAKE_GH_RECORD: record, FAKE_GH_FAIL_CREATE: '1' }, 'accept', ID, '--pr');
  assert.equal(r1.code, 1, r1.stdout);
  const r = cli(s, 'accept', ID, '--push', '--message', 'CEA-99: итог');
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.equal(r.json.error.code, 'bad_args');
  assert.equal(branchSha(s), s.snap.sha);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/' + s.branch), s.snap.sha);
});

test('CEA-23 R4: a refused push leaves the local branch where it was', t => {
  const s = setupTask(t, { commit: true });
  const bare = addOrigin(s);
  git(s.repo, 'push', '-q', bare, s.snap.sha + ':refs/heads/' + s.branch);
  git(s.repo, 'update-ref', '-d', 'refs/remotes/origin/' + s.branch); // a stale origin/<branch>: only git push sees the conflict
  const r = cli(s, 'accept', ID, '--push', '--message', 'CEA-99: итог');
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.equal(r.json.error.code, 'internal');
  assert.equal(branchSha(s), s.snap.sha, 'branch not moved to the squash commit');
  assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
});

test('CEA-23 R2, R5: accept --message, --pr or --push of a round without changes is bad_args and changes nothing', t => {
  const s = setupTask(t, { commit: true, empty: true });
  const bare = addOrigin(s);
  useGh(s);
  for (const args of [['--message', 'CEA-99: итог'], ['--pr'], ['--push']]) {
    const r = cli(s, 'accept', ID, ...args);
    assert.equal(r.code, 2, args.join(' ') + ': ' + r.stdout);
    assert.equal(r.json.error.code, 'bad_args');
    assert.match(r.json.error.message, /no changes/);
    assert.equal(branchSha(s), s.base_sha, 'branch not moved');
    assert.equal(git(bare, 'branch', '--list', s.branch), '', 'nothing pushed');
    assert.ok(fs.existsSync(s.worktree));
    assert.equal(readStore(s, st => st.getTask(ID).state), 'open');
  }
});

test('CEA-23 R3: accept --round 1 of two puts the branch on round 1; with --message the tree is round 1', t => {
  for (const message of [undefined, 'CEA-99: только первый']) {
    const s = setupTask(t, { commit: true });
    addRound(s, 2, { file: 'second.txt' });
    const r = cli(s, 'accept', ID, '--round', '1', ...(message ? ['--message', message] : []));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.round, 1);
    assert.deepEqual(treeFiles(s, branchSha(s)), ['README.md', 'work.txt']);
    if (message) assert.equal(git(s.repo, 'log', '-1', '--format=%P|%an|%s', branchSha(s)), s.base_sha + '|glm/m|' + message);
    else assert.equal(branchSha(s), s.snap.sha);
    assert.ok(git(s.repo, 'rev-parse', snapshotRef(ID, 'r2')), 'the later round stays in its ref');
  }
});

test('CEA-23 R3: revise --reset, then accept --message: one commit on the base with only the reset round changes', t => {
  const s = setupTask(t, { commit: true });
  const snap2 = addRound(s, 2, { file: 'second.txt', reset: true });
  assert.equal(git(s.repo, 'rev-parse', snap2.sha + '^'), s.base_sha, 'the reset round starts from the base');
  const r = cli(s, 'accept', ID, '--message', 'CEA-99: заново');
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.round, 2);
  assert.equal(git(s.repo, 'log', '-1', '--format=%P|%an|%s', branchSha(s)), s.base_sha + '|glm/m|CEA-99: заново');
  assert.deepEqual(treeFiles(s, branchSha(s)), ['README.md', 'second.txt']);
});
