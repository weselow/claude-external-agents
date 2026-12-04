import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertWorktreeFree, deleteBranch, leftoverPrepare, messageCommit, moveBranch, prepareWorktree, removeWorktree, repoLock, repoRoot, resolveBase,
  rollbackPrepare, snapshot, snapshotRef, worktreeBusy, writeDiffs, assertRemote, baseBranch, pushBranch,
} from '../plugin/runner/lib/git.mjs';
import { openStore } from '../plugin/runner/lib/store.mjs';
import { git, tmpDir } from './helpers.mjs';

// A repository in <tmp>/repo, so the default worktree root <tmp>/.agent-worktrees stays inside the temp dir.
function repoIn(t) {
  const dir = tmpDir(t, 'agent-task-git-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@localhost');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'bee\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  return { dir, repo, base: git(repo, 'rev-parse', 'HEAD') };
}

const write = (dir, name, text) => fs.writeFileSync(path.join(dir, name), text);
const read = (dir, name) => fs.readFileSync(path.join(dir, name));
const show = (cwd, rev) => git(cwd, 'show', '--no-patch', '--format=%P|%an|%s', rev).split('|');
const lsTree = (cwd, rev) => git(cwd, 'ls-tree', '-r', '--name-only', rev).split('\n');
const indexFile = cwd => path.resolve(cwd, git(cwd, 'rev-parse', '--git-path', 'index'));
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const worktreePaths = repo => git(repo, 'worktree', 'list', '--porcelain').split('\n')
  .filter(l => l.startsWith('worktree ')).map(l => path.resolve(l.slice(9)));

// What a snapshot must leave as it was: the index file, the status and every file with its mtime.
function fingerprint(wt) {
  const files = fs.readdirSync(wt).filter(f => f !== '.git').sort()
    .map(f => [f, read(wt, f).toString('hex'), fs.statSync(path.join(wt, f)).mtimeMs]);
  return { index: fs.readFileSync(indexFile(wt)).toString('hex'), status: git(wt, 'status', '--porcelain'), files };
}

test('check 15: snapshot leaves index and files alone; untracked files go in, ignored do not', t => {
  const { repo, base } = repoIn(t);
  write(repo, 'a.txt', 'staged\n');
  git(repo, 'add', 'a.txt');
  write(repo, 'a.txt', 'working\n');          // index differs from both HEAD and the working tree
  write(repo, 'new.txt', 'untracked\n');
  write(repo, 'debug.log', 'ignored\n');
  fs.rmSync(path.join(repo, 'b.txt'));
  const before = fingerprint(repo);

  const snap = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base, branch: 'master' });

  assert.deepEqual(fingerprint(repo), before);
  assert.equal(snap.ref, 'refs/agent-task/T1/r1');
  assert.equal(git(repo, 'rev-parse', snap.ref), snap.sha);
  assert.deepEqual(snap.warnings, []);
  assert.deepEqual(lsTree(repo, snap.sha), ['.gitignore', 'a.txt', 'new.txt']);
  assert.equal(git(repo, 'show', snap.sha + ':a.txt'), 'working');
  assert.deepEqual(show(repo, snap.sha), [base, 'test', 'agent-task T1 r1']);
});

test('check 15: snapshot from a moved HEAD warns head_moved and keeps the new HEAD as parent', t => {
  const { repo, base } = repoIn(t);
  write(repo, 'a.txt', 'committed by the model\n');
  git(repo, 'commit', '-q', '-am', 'model commit');
  const head = git(repo, 'rev-parse', 'HEAD');
  const snap = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base, branch: 'master' });
  assert.equal(show(repo, snap.sha)[0], head);
  assert.deepEqual(snap.warnings.map(w => w.code), ['head_moved']);

  git(repo, 'checkout', '-q', '-b', 'other', base);
  const moved = snapshot({ worktree: repo, task_id: 'T1', name: 'r2', base_sha: base, branch: 'master' });
  assert.deepEqual(moved.warnings.map(w => w.code), ['head_moved'], 'another branch is head_moved too');
});

test('check 15: without a repository identity the snapshot takes git_identity', t => {
  const { repo, base, dir } = repoIn(t);
  git(repo, 'config', '--unset', 'user.name');
  git(repo, 'config', '--unset', 'user.email');
  const saved = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM };
  t.after(() => {
    for (const [k, v] of [['GIT_CONFIG_GLOBAL', saved.g], ['GIT_CONFIG_NOSYSTEM', saved.s]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  write(dir, 'empty.gitconfig', '');
  process.env.GIT_CONFIG_GLOBAL = path.join(dir, 'empty.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const snap = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base,
    identity: { name: 'agent-task', email: 'agent-task@localhost' } });
  assert.equal(show(repo, snap.sha)[1], 'agent-task');
});

test('diffs: full patch from the base, round patch from the previous snapshot, stat, check, changed files', t => {
  const { repo, base, dir } = repoIn(t);
  write(repo, 'a.txt', 'one\r\ntwo\r\n');                       // CRLF must survive into the patch
  write(repo, 'bin.dat', Buffer.from([0, 1, 2, 255]));
  const s1 = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base });
  write(repo, 'new.txt', 'trailing space \n');
  fs.rmSync(path.join(repo, 'b.txt'));
  const s2 = snapshot({ worktree: repo, task_id: 'T1', name: 'r2', base_sha: base });

  const out = path.join(dir, 'r2');
  const d = writeDiffs({ cwd: repo, base_sha: base, from_sha: s1.sha, to_sha: s2.sha, dir: out });

  const full = read(out, 'diff.full.patch').toString('latin1');
  const round = read(out, 'diff.round.patch').toString('latin1');
  assert.ok(full.includes('+two\r\n'), 'CRLF kept');
  assert.ok(full.includes('GIT binary patch'), 'binary patch');
  assert.ok(full.includes('new.txt') && full.includes('b.txt'));
  assert.ok(!round.includes('a.txt') && !round.includes('bin.dat'), 'round patch holds only round 2');
  assert.ok(round.includes('new.txt') && round.includes('b.txt'));
  assert.equal(d.full_patch_path, path.join(out, 'diff.full.patch'));
  assert.equal(d.round_patch_path, path.join(out, 'diff.round.patch'));
  assert.match(read(out, 'diff.stat.txt').toString(), /4 files changed/);
  assert.equal(d.stat, read(out, 'diff.stat.txt').toString());
  assert.equal(d.check_ok, false);
  assert.match(read(out, 'diff.check.txt').toString(), /new\.txt:1: trailing whitespace/);
  const files = JSON.parse(read(out, 'changed-files.json'));
  assert.deepEqual(files, d.files);
  assert.deepEqual(files, [
    { status: 'M', path: 'a.txt', added: 2, deleted: 1 },
    { status: 'D', path: 'b.txt', added: 0, deleted: 1 },
    { status: 'A', path: 'bin.dat', added: null, deleted: null },
    { status: 'A', path: 'new.txt', added: 1, deleted: 0 },
  ]);

  // The full patch rebuilds the snapshot from the base.
  git(repo, 'checkout', '-q', '-f', base);
  git(repo, 'clean', '-qfd');
  git(repo, 'apply', '--binary', path.join(out, 'diff.full.patch'));
  git(repo, 'add', '-A');
  assert.equal(git(repo, 'write-tree'), git(repo, 'rev-parse', s2.sha + '^{tree}'));
});

test('diffs: a clean round has empty patches and check_ok', t => {
  const { repo, base, dir } = repoIn(t);
  const s1 = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base });
  const d = writeDiffs({ cwd: repo, base_sha: base, from_sha: base, to_sha: s1.sha, dir: path.join(dir, 'r1') });
  assert.equal(read(d.dir, 'diff.full.patch').length, 0);
  assert.equal(d.check_ok, true);
  assert.deepEqual(d.files, []);
});

test('git runs in its cwd even when the runner inherits GIT_DIR, GIT_WORK_TREE or GIT_INDEX_FILE', t => {
  const { repo, base } = repoIn(t);
  const other = repoIn(t);
  const keys = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  process.env.GIT_DIR = path.join(other.repo, '.git');
  process.env.GIT_WORK_TREE = other.repo;
  process.env.GIT_INDEX_FILE = path.join(other.repo, '.git', 'index');
  assert.equal(resolveBase(repo, 'HEAD'), base);
  write(repo, 'a.txt', 'mine\n');
  const snap = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base });
  for (const k of keys) delete process.env[k];
  assert.equal(git(repo, 'rev-parse', snap.ref), snap.sha);
  assert.equal(git(other.repo, 'for-each-ref', 'refs/agent-task'), '');
});

test('resolveBase: a ref becomes a commit SHA; an unknown ref is bad_args', t => {
  const { repo, base } = repoIn(t);
  assert.equal(resolveBase(repo, 'master'), base);
  assert.throws(() => resolveBase(repo, 'no-such-ref'), { code: 'bad_args' });
  assert.throws(() => resolveBase(repo, '--output=x'), { code: 'bad_args' });
});

test('check 18: without keys the runner names branch <agent>/<task_id> and the worktree under .agent-worktrees', t => {
  const { repo, base, dir } = repoIn(t);
  const p = prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base });
  assert.equal(p.branch, 'glm/T1');
  assert.ok(same(p.worktree, path.join(dir, '.agent-worktrees', 'repo', 'T1')));
  assert.equal(p.worktree_owner, 'runner');
  assert.deepEqual(p.created, { branch: true, worktree: true });
  assert.equal(git(p.worktree, 'rev-parse', 'HEAD'), base);
  assert.equal(git(p.worktree, 'symbolic-ref', 'HEAD'), 'refs/heads/glm/T1');

  const custom = prepareWorktree({ repo, task_id: 'T2', agent: 'glm', base_sha: base, worktrees_root: path.join(dir, 'wt') });
  assert.ok(same(custom.worktree, path.join(dir, 'wt', 'repo', 'T2')));
});

test('check 18: caller branch and worktree are taken as is', t => {
  const { repo, base, dir } = repoIn(t);
  const wt = path.join(dir, 'mine');
  const p = prepareWorktree({ repo, task_id: 'T1', agent: 'codex', base_sha: base, branch: 'feature/x', worktree: wt });
  assert.equal(p.branch, 'feature/x');
  assert.ok(same(p.worktree, wt));
  assert.equal(p.worktree_owner, 'runner', 'the runner created it, so the runner removes it');
  assert.equal(git(wt, 'symbolic-ref', 'HEAD'), 'refs/heads/feature/x');
});

test('check 18: a taken branch is branch_exists, a non-empty path is worktree_exists; nothing is created', t => {
  const { repo, base, dir } = repoIn(t);
  git(repo, 'branch', 'busy');
  const branches = git(repo, 'branch', '--list');
  assert.throws(() => prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base, branch: 'busy' }), { code: 'branch_exists' });
  const full = path.join(dir, 'full');
  fs.mkdirSync(full);
  write(full, 'x.txt', 'x');
  assert.throws(() => prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base, worktree: full }), { code: 'worktree_exists' });
  assert.throws(() => prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base, branch: 'bad..name' }), { code: 'bad_args' });
  assert.equal(git(repo, 'branch', '--list'), branches);
  assert.equal(worktreePaths(repo).length, 1);
  assert.equal(fs.existsSync(path.join(dir, '.agent-worktrees')), false);
});

test('check 18: an empty existing directory is taken as the worktree path', t => {
  const { repo, base, dir } = repoIn(t);
  const wt = path.join(dir, 'empty');
  fs.mkdirSync(wt);
  const p = prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base, worktree: wt });
  assert.equal(git(p.worktree, 'rev-parse', 'HEAD'), base);
});

// claude-protocol style: .worktrees/<ID> on branch <ID>, made by the caller.
function readyWorktree(repo, id = 'CEA-1', at = 'master') {
  const wt = path.join(repo, '.worktrees', id);
  git(repo, 'worktree', 'add', '-q', '-b', id, wt, at);
  return wt;
}

test('check 18: a ready clean worktree on the task branch and base SHA belongs to the caller', t => {
  const { repo, base } = repoIn(t);
  const wt = readyWorktree(repo);
  const p = prepareWorktree({ repo, task_id: 'CEA-1', agent: 'glm', base_sha: base, worktree: wt });
  assert.equal(p.branch, 'CEA-1', 'branch is taken from the worktree');
  assert.equal(p.worktree_owner, 'caller');
  assert.deepEqual(p.created, { branch: false, worktree: false });
  const named = prepareWorktree({ repo, task_id: 'CEA-1', agent: 'glm', base_sha: base, worktree: wt, branch: 'CEA-1' });
  assert.equal(named.worktree_owner, 'caller');
});

test('check 18: a ready worktree that is dirty, on another SHA, branch or detached is worktree_exists', t => {
  const { repo, base } = repoIn(t);
  const wt = readyWorktree(repo);
  const prep = extra => () => prepareWorktree({ repo, task_id: 'CEA-1', agent: 'glm', base_sha: base, worktree: wt, ...extra });
  assert.throws(prep({ branch: 'other' }), { code: 'worktree_exists' });
  write(wt, 'untracked.txt', 'x');
  assert.throws(prep(), { code: 'worktree_exists' }, 'untracked file makes it dirty');
  fs.rmSync(path.join(wt, 'untracked.txt'));
  write(wt, 'a.txt', 'moved\n');
  git(wt, 'commit', '-q', '-am', 'move');
  assert.throws(prep(), { code: 'worktree_exists' }, 'HEAD is not the base');
  git(wt, 'checkout', '-q', '--detach', base);
  assert.throws(prep(), { code: 'worktree_exists' }, 'detached HEAD');
});

test('check 19: rollback removes the own branch and worktree and never the caller ones', t => {
  const { repo, base } = repoIn(t);
  const own = prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base });
  assert.deepEqual(rollbackPrepare({ repo, ...own }), { errors: [] });
  assert.equal(fs.existsSync(own.worktree), false);
  assert.equal(git(repo, 'branch', '--list', own.branch), '');
  assert.equal(worktreePaths(repo).length, 1);

  const wt = readyWorktree(repo);
  const ready = prepareWorktree({ repo, task_id: 'CEA-1', agent: 'glm', base_sha: base, worktree: wt });
  rollbackPrepare({ repo, ...ready });
  assert.ok(fs.existsSync(wt));
  assert.equal(git(repo, 'rev-parse', 'refs/heads/CEA-1'), base, 'caller branch kept');
  assert.equal(worktreePaths(repo).length, 2);
});

test('leftoverPrepare (R4): a --worktree from the caller is never the runner\'s, even at the default path on the task branch', t => {
  const { repo, base } = repoIn(t);
  const own = prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base });
  const left = leftoverPrepare({ repo, task_id: 'T1', agent: 'glm' });
  assert.ok(left && same(left.worktree, own.worktree), 'without --worktree the default pair is the runner\'s');
  assert.equal(leftoverPrepare({ repo, task_id: 'T1', agent: 'glm', worktree: own.worktree }), null);
});

test('check 19: a failed worktree add leaves no branch behind', t => {
  const { repo, base, dir } = repoIn(t);
  write(dir, 'file', 'not a directory');
  assert.throws(() => prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base, worktree: path.join(dir, 'file', 'wt') }));
  assert.equal(git(repo, 'branch', '--list', 'glm/T1'), '');
  assert.equal(worktreePaths(repo).length, 1);
});

test('accept helpers: message commit squashes the round commits onto the given parent, keeping the tree and author', t => {
  const { repo, base } = repoIn(t);
  write(repo, 'a.txt', 'changed\n');
  const round = { message: 'r', author: { name: 'glm/glm-5', email: 'glm@agent-task' } };
  const s1 = snapshot({ worktree: repo, task_id: 'T1', name: 'r0', base_sha: base, branch: 'master', commit: round });
  write(repo, 'b.txt', 'changed too\n');
  const snap = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base, branch: 'master', heads: [s1.sha], commit: round });
  const sha = messageCommit({ cwd: repo, snapshot_sha: snap.sha, parent: base, message: 'CEA-1: готово' });
  assert.deepEqual(show(repo, sha), [base, 'glm/glm-5', 'CEA-1: готово']);
  assert.equal(git(repo, 'rev-parse', sha + '^{tree}'), git(repo, 'rev-parse', snap.sha + '^{tree}'));
  assert.equal(git(repo, 'rev-parse', snapshotRef('T1', 'r1')), snap.sha, 'snapshot ref unchanged');
});

test('accept helpers: moveBranch resets a worktree on the branch, else update-ref; deleteBranch', t => {
  const { repo, base } = repoIn(t);
  const p = prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base });
  write(p.worktree, 'w.txt', 'work\n');
  const snap = snapshot({ worktree: p.worktree, task_id: 'T1', name: 'r1', base_sha: base, branch: p.branch });
  assert.equal(moveBranch({ repo, worktree: p.worktree, branch: p.branch, commit: snap.sha }).method, 'reset');
  assert.equal(git(repo, 'rev-parse', p.branch), snap.sha);
  assert.equal(git(p.worktree, 'status', '--porcelain'), '', 'index moved with the branch');
  git(p.worktree, 'checkout', '-q', '--detach');
  assert.equal(moveBranch({ repo, worktree: p.worktree, branch: p.branch, commit: base }).method, 'update-ref');
  assert.equal(git(repo, 'rev-parse', p.branch), base);
  git(repo, 'worktree', 'remove', '--force', p.worktree);
  assert.equal(deleteBranch({ repo, branch: p.branch }), true);
  assert.equal(deleteBranch({ repo, branch: p.branch }), false, 'a missing branch is not an error');
});

test('removeWorktree: only after the snapshot ref is checked', t => {
  const { repo, base } = repoIn(t);
  const p = prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base });
  write(p.worktree, 'w.txt', 'work\n');
  assert.throws(() => removeWorktree({ repo, worktree: p.worktree, ref: snapshotRef('T1', 'r1'), snapshot_sha: base }), { code: 'internal' });
  assert.ok(fs.existsSync(p.worktree));
  const snap = snapshot({ worktree: p.worktree, task_id: 'T1', name: 'r1', base_sha: base });
  removeWorktree({ repo, worktree: p.worktree, ref: snap.ref, snapshot_sha: snap.sha });
  assert.equal(fs.existsSync(p.worktree), false);
  assert.equal(worktreePaths(repo).length, 1);
});

test('worktreeBusy: a process with its cwd inside holds the worktree', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const { repo, base } = repoIn(t);
  const p = prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base });
  assert.equal(worktreeBusy(p.worktree), false);
  const { spawn } = await import('node:child_process');
  // 'spawn' fires before the child has opened its current directory; wait until its own code runs.
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("up"); setInterval(() => {}, 1000)'],
    { cwd: p.worktree, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise(r => child.stdout.once('data', r));
    assert.equal(worktreeBusy(p.worktree), true);
    assert.equal(worktreeBusy(p.worktree, { platform: 'linux' }), false, 'outside Windows there is no rename check');
    assert.ok(fs.existsSync(p.worktree), 'the check leaves the worktree in place');
  } finally {
    child.kill();
    await new Promise(r => child.once('exit', r));
  }
  assert.equal(worktreeBusy(p.worktree), false);
});

test('repoRoot: a linked worktree leads to its main repository; a plain directory is bad_args', t => {
  const { repo, base, dir } = repoIn(t);
  const p = prepareWorktree({ repo, task_id: 'T1', agent: 'glm', base_sha: base });
  assert.ok(same(repoRoot(p.worktree), repo));
  assert.ok(same(repoRoot(repo), repo));
  fs.mkdirSync(path.join(dir, 'plain'));
  assert.throws(() => repoRoot(path.join(dir, 'plain')), { code: 'bad_args' });
});

test('repoLock: waits for the lock of another process, then busy; runs and releases when free', t => {
  const { repo, dir } = repoIn(t);
  const store = openStore(path.join(dir, 'state'));
  try {
    const lock = repoLock(store, repo, { waitMs: 300, pollMs: 50 });
    assert.equal(lock(() => 'ran'), 'ran');
    const locks = () => store.db.prepare('SELECT * FROM repo_locks').all();
    assert.deepEqual(locks(), [], 'released');
    assert.equal(store.tryAcquireRepoLock(lock.key, 1), true, 'another process takes it');
    let ran = false;
    assert.throws(() => lock(() => { ran = true; }), { code: 'busy' });
    assert.equal(ran, false);
    assert.equal(locks()[0].owner_pid, 1, 'the other lock is left alone');
  } finally {
    store.close();
  }
});

test('worktreeBusy: outside Windows the worktree is not renamed', t => {
  const dir = tmpDir(t, 'agent-task-busy-');
  let renamed = false;
  assert.equal(worktreeBusy(dir, { platform: 'linux', rename: () => { renamed = true; } }), false);
  assert.equal(renamed, false);
});

test('assertWorktreeFree: EBUSY and EPERM are worktree_busy with the OS code; EACCES is not', t => {
  const dir = tmpDir(t, 'agent-task-busy-');
  const refuse = code => () => { throw Object.assign(new Error(code + ': refused'), { code }); };
  for (const code of ['EBUSY', 'EPERM']) {
    assert.throws(() => assertWorktreeFree(dir, { platform: 'win32', rename: refuse(code) }),
      e => e.code === 'worktree_busy' && e.message.includes(code));
  }
  assert.throws(() => assertWorktreeFree(dir, { platform: 'win32', rename: refuse('EACCES') }),
    e => e.code === 'internal' && e.message.includes('EACCES') && !/processes hold/.test(e.message));
});

// CEA-23: a round snapshot is an ordinary commit on the task branch, written by the executor.
const ROUND = { message: 'Сделал файл\n\nagent-task: T1 r1, completed', author: { name: 'codex/gpt-x', email: 'codex@agent-task' } };

test('round commit: on the task branch the snapshot becomes a commit of the executor with the report message', t => {
  const { repo, base } = repoIn(t);
  write(repo, 'new.txt', 'untracked\n');
  write(repo, 'a.txt', 'changed\n');
  const snap = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base, branch: 'master', commit: ROUND });
  assert.equal(git(repo, 'rev-parse', 'refs/heads/master'), snap.sha, 'the branch is on the round commit');
  assert.equal(git(repo, 'rev-parse', snap.ref), snap.sha, 'the hidden ref stays');
  assert.equal(snap.on_branch, true);
  assert.deepEqual(show(repo, snap.sha), [base, 'codex/gpt-x', 'Сделал файл']);
  assert.equal(git(repo, 'show', '--no-patch', '--format=%ae|%cn', snap.sha), 'codex@agent-task|test', 'committer stays the repository identity');
  assert.match(git(repo, 'show', '--no-patch', '--format=%B', snap.sha), /agent-task: T1 r1, completed/);
  assert.equal(git(repo, 'status', '--porcelain'), '', 'the worktree index follows the branch, files stay');
  assert.equal(read(repo, 'new.txt').toString(), 'untracked\n');
  assert.deepEqual(snap.warnings, []);
});

test('round commit: round 2 goes on top of round 1 without head_moved; a round without changes adds no commit', t => {
  const { repo, base } = repoIn(t);
  write(repo, 'one.txt', '1\n');
  const s1 = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base, branch: 'master', commit: ROUND });
  write(repo, 'two.txt', '2\n');
  const s2 = snapshot({ worktree: repo, task_id: 'T1', name: 'r2', base_sha: base, branch: 'master', heads: [s1.sha], commit: ROUND });
  assert.equal(show(repo, s2.sha)[0], s1.sha);
  assert.deepEqual(s2.warnings, [], 'the previous round commit is a known HEAD');
  const s3 = snapshot({ worktree: repo, task_id: 'T1', name: 'r3', base_sha: base, branch: 'master', heads: [s1.sha, s2.sha], commit: ROUND });
  assert.equal(s3.sha, s2.sha, 'nothing changed: no empty commit');
  assert.equal(git(repo, 'rev-parse', s3.ref), s2.sha);
  assert.equal(git(repo, 'rev-parse', 'refs/heads/master'), s2.sha);
});

test('round commit: a worktree off the task branch keeps the snapshot in its ref only and warns head_moved', t => {
  const { repo, base } = repoIn(t);
  git(repo, 'checkout', '-q', '-b', 'side');
  write(repo, 'one.txt', '1\n');
  const snap = snapshot({ worktree: repo, task_id: 'T1', name: 'r1', base_sha: base, branch: 'master', commit: ROUND });
  assert.equal(snap.on_branch, false);
  assert.equal(git(repo, 'rev-parse', 'refs/heads/master'), base, 'the task branch is not touched');
  assert.equal(git(repo, 'rev-parse', 'refs/heads/side'), base, 'nor the branch the worktree is on');
  assert.equal(git(repo, 'rev-parse', snap.ref), snap.sha);
  assert.equal(show(repo, snap.sha)[1], 'codex/gpt-x');
  assert.deepEqual(snap.warnings.map(w => w.code), ['head_moved']);
});

test('push helpers: pushBranch sends the branch to a bare origin; baseBranch names the PR base; assertRemote refuses a missing remote', t => {
  const { repo, dir, base } = repoIn(t);
  assert.throws(() => assertRemote({ repo, remote: 'origin' }), { code: 'bad_args' });
  const bare = path.join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', bare);
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'branch', 'CEA-1');
  assertRemote({ repo, remote: 'origin' });
  pushBranch({ repo, remote: 'origin', branch: 'CEA-1' });
  assert.equal(git(bare, 'rev-parse', 'refs/heads/CEA-1'), base);
  pushBranch({ repo, remote: 'origin', branch: 'master' });
  git(repo, 'fetch', '-q', 'origin');
  assert.equal(baseBranch({ repo, remote: 'origin', ref: 'origin/master' }), 'master');
  assert.equal(baseBranch({ repo, remote: 'origin', ref: 'master' }), 'master');
  assert.equal(baseBranch({ repo, remote: 'origin', ref: base }), null);
});
