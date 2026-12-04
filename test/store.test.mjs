import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, TERMINAL_STATUSES } from '../plugin/runner/lib/store.mjs';
import { tmpDir } from './helpers.mjs';

// A clock the test moves by hand.
function clock(start = '2026-12-03T10:00:00.000Z') {
  let t = Date.parse(start);
  const now = () => new Date(t);
  now.advance = sec => { t += sec * 1000; };
  return now;
}

// Hooks run in registration order: databases must close before tmpDir removes their files.
function setup(t, now = clock()) {
  const handles = [];
  t.after(() => handles.forEach(h => h.close()));
  const root = path.join(tmpDir(t), 'state');
  const store = openStore(root, { now });
  handles.push(store);
  return { root, store, now, keep: h => (handles.push(h), h) };
}

const TASK = { request_id: 'req-1', agent: 'codex', repo: 'C:\\r', base_ref: 'master', model: 'm', effort: 'high',
  title: 'Title', timeout_sec: 3600, max_rounds: 3, setup: null, verify: ['node --test'], options: { worktree_owner: 'runner' } };

test('store: creates the state root, WAL, busy_timeout, schema version', t => {
  const { root, store } = setup(t);
  assert.ok(fs.existsSync(path.join(root, 'agent-task.db')));
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  assert.equal(store.schemaVersion(), 1);
});

test('store: refuses a database from a newer runner', t => {
  const { root, store } = setup(t);
  store.db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema_version'").run();
  store.close();
  assert.throws(() => openStore(root), e => e.code === 'internal' && /schema version 99/.test(e.message));
});

test('store: createTask stores the task open, JSON columns round-trip, data survives reopen', t => {
  const { root, store, keep } = setup(t);
  const r = store.createTask({ ...TASK, task_id: 'CEA-12' });
  assert.equal(r.duplicate, false);
  assert.equal(r.replaced_failed, false);
  assert.equal(r.task.state, 'open');
  assert.deepEqual(r.task.verify, ['node --test']);
  assert.deepEqual(r.task.options, { worktree_owner: 'runner' });
  assert.equal(r.task.created_at, '2026-12-03T10:00:00.000Z');
  store.close();
  const again = keep(openStore(root));
  assert.equal(again.getTask('CEA-12').title, 'Title');
});

test('store: runner-made task_id is T-<YYYYMMDD>-<6 hex>', t => {
  const { store } = setup(t);
  assert.match(store.createTask(TASK).task.task_id, /^T-20261203-[0-9a-f]{6}$/);
});

test('check 8 (store): same request_id returns the existing task with duplicate=true', t => {
  const { store } = setup(t);
  const first = store.createTask({ ...TASK, task_id: 'A-1' });
  const dup = store.createTask({ ...TASK, task_id: 'A-2', title: 'other' });
  assert.equal(dup.duplicate, true);
  assert.deepEqual(dup.task, first.task);
  assert.equal(store.getTask('A-2'), null);
});

test('check 8 (store): same round request_id returns the existing round with duplicate=true', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  const r1 = store.openRound('A-1', { request_id: 'req-1', kind: 'first', after_round: 0 });
  assert.equal(r1.duplicate, false);
  assert.equal(r1.round.round, 1);
  assert.equal(r1.round.status, 'queued');
  const dup = store.openRound('A-1', { request_id: 'req-1', kind: 'first', after_round: 0 });
  assert.equal(dup.duplicate, true);
  assert.deepEqual(dup.round, r1.round);
  assert.equal(store.listRounds('A-1').length, 1);
});

test('check 19 (store): a task_id of an open, accepted or aborted task is task_exists', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  assert.throws(() => store.createTask({ ...TASK, task_id: 'A-1', request_id: 'req-2' }), e => e.code === 'task_exists');
  store.createTask({ ...TASK, task_id: 'A-2', request_id: 'req-3' });
  store.closeTask('A-2', 'accepted');
  assert.throws(() => store.createTask({ ...TASK, task_id: 'A-2', request_id: 'req-4' }), e => e.code === 'task_exists');
});

test('check 19 (store): failTask marks prepare failure; same request_id still returns it', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  const failed = store.failTask('A-1', 'prepare');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.reason, 'prepare');
  assert.ok(failed.closed_at);
  const dup = store.createTask({ ...TASK, task_id: 'A-1' });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.task.state, 'failed');
});

test('check 19 (store): new request_id replaces a failed task, its rows and its directory', t => {
  const { root, store, now } = setup(t);
  store.createTask({ ...TASK, task_id: 'CEA-12' });
  store.openRound('CEA-12', { request_id: 'req-1', kind: 'first', after_round: 0 });
  const dir = path.join(root, 'tasks', 'CEA-12');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'statement.md'), 'old');
  store.failTask('CEA-12', 'prepare');
  now.advance(65);
  const r = store.createTask({ ...TASK, task_id: 'CEA-12', request_id: 'req-2' });
  assert.equal(r.replaced_failed, true);
  assert.equal(r.duplicate, false);
  assert.equal(r.task.state, 'open');
  assert.equal(r.task.request_id, 'req-2');
  assert.deepEqual(store.listRounds('CEA-12'), []);
  assert.equal(store.findTaskByRequest('req-1'), null);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(path.join(root, 'tasks', 'CEA-12.failed-20261203100105', 'statement.md'), 'utf8'), 'old');
});

test('store: replacing a failed task without a directory works', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  store.failTask('A-1', 'prepare');
  assert.equal(store.createTask({ ...TASK, task_id: 'A-1', request_id: 'req-2' }).replaced_failed, true);
});

test('store: task transitions only from open; closed tasks are task_closed', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  assert.equal(store.closeTask('A-1', 'aborted').state, 'aborted');
  assert.throws(() => store.closeTask('A-1', 'accepted'), e => e.code === 'task_closed');
  assert.throws(() => store.failTask('A-1', 'prepare'), e => e.code === 'task_closed');
  assert.throws(() => store.closeTask('none', 'accepted'), e => e.code === 'not_found');
  assert.throws(() => store.closeTask('A-1', 'open'), e => e.code === 'internal');
});

test('store (R3): failLostPrepare fails only a task still open, without rounds and with the same created_at', t => {
  const { store, now } = setup(t);
  const a = store.createTask({ ...TASK, task_id: 'A-1' }).task;
  const b = store.createTask({ ...TASK, task_id: 'A-2', request_id: 'req-2' }).task;
  store.openRound('A-2', { request_id: 'r-1', kind: 'first', after_round: 0 });
  assert.equal(store.failLostPrepare('A-2', b.created_at), null, 'round 1 opened meanwhile');
  assert.equal(store.getTask('A-2').state, 'open');
  store.failTask('A-1', 'prepare');
  now.advance(5);
  const c = store.createTask({ ...TASK, task_id: 'A-1', request_id: 'req-3' }).task;
  assert.equal(store.failLostPrepare('A-1', a.created_at), null, 'replaced by a new submit');
  assert.equal(store.getTask('A-1').state, 'open');
  assert.equal(store.failLostPrepare('none', a.created_at), null);
  const failed = store.failLostPrepare('A-1', c.created_at);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.reason, 'prepare');
  assert.equal(store.failLostPrepare('A-1', c.created_at), null, 'already closed');
});

test('store (R6): updateTask and openRound with owner act only on the record of that submit, still open', t => {
  const { store, now } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  assert.equal(store.updateTask('A-1', { branch: 'b1' }, { owner: 'req-1' }).branch, 'b1');
  store.failTask('A-1', 'prepare');
  assert.throws(() => store.updateTask('A-1', { branch: 'b2' }, { owner: 'req-1' }), e => e.code === 'task_closed', 'failed by reconciliation');
  assert.throws(() => store.openRound('A-1', { request_id: 'req-1', kind: 'first', after_round: 0, owner: 'req-1' }), e => e.code === 'task_closed');
  now.advance(5);
  store.createTask({ ...TASK, task_id: 'A-1', request_id: 'req-2', options: {} });
  assert.throws(() => store.updateTask('A-1', { branch: 'b2' }, { owner: 'req-1' }), e => e.code === 'task_closed', 'replaced by a new submit');
  assert.throws(() => store.openRound('A-1', { request_id: 'req-1', kind: 'first', after_round: 0, owner: 'req-1' }), e => e.code === 'task_closed');
  assert.equal(store.getTask('A-1').branch, null);
  assert.equal(store.lastRound('A-1'), null);
  assert.equal(store.openRound('A-1', { request_id: 'req-2', kind: 'first', after_round: 0, owner: 'req-2' }).round.round, 1);
});

test('store (R6): failOwnPrepare fails the task and its round 1 only on the record of that submit', t => {
  const { store, now } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  store.openRound('A-1', { request_id: 'req-1', kind: 'first', after_round: 0 });
  const own = store.failOwnPrepare('A-1', 'req-1');
  assert.equal(own.state, 'failed');
  assert.equal(own.reason, 'prepare');
  assert.equal(store.getRound('A-1', 1).status, 'failed');
  assert.equal(store.getRound('A-1', 1).reason, 'prepare');
  assert.equal(store.listEvents('A-1').length, 1, 'the round end is an event');
  assert.equal(store.failOwnPrepare('A-1', 'req-1').state, 'failed', 'already failed by reconciliation: still ours, no error');
  now.advance(5);
  store.createTask({ ...TASK, task_id: 'A-1', request_id: 'req-2', options: {} });
  store.openRound('A-1', { request_id: 'req-2', kind: 'first', after_round: 0 });
  assert.equal(store.failOwnPrepare('A-1', 'req-1'), null, 'replaced by a new submit');
  assert.equal(store.getTask('A-1').state, 'open');
  assert.equal(store.getRound('A-1', 1).status, 'queued');
  assert.equal(store.failOwnPrepare('none', 'req-1'), null);
});

test('store: openRound preconditions — not_found, task_closed, busy, stale_round, max_rounds, a session for revise', t => {
  const { store } = setup(t);
  assert.throws(() => store.openRound('none', { request_id: 'x', kind: 'first', after_round: 0 }), e => e.code === 'not_found');
  store.createTask({ ...TASK, task_id: 'A-1', max_rounds: 2 });
  store.openRound('A-1', { request_id: 'r1', kind: 'first', after_round: 0 });
  assert.throws(() => store.openRound('A-1', { request_id: 'r2', kind: 'revise', after_round: 1 }), e => e.code === 'busy');
  store.startRound('A-1', 1, { worker_pid: 10 });
  store.finishRound('A-1', 1, { status: 'completed' });
  assert.throws(() => store.openRound('A-1', { request_id: 'r2', kind: 'revise', after_round: 0 }), e => e.code === 'stale_round');
  assert.throws(() => store.openRound('A-1', { request_id: 'r2', kind: 'revise', after_round: 1 }),
    e => e.code === 'bad_args' && /--new-session/.test(e.message), 'round 1 has no session to continue');
  store.updateRound('A-1', 1, { session_id: 's-1' });
  const r2 = store.openRound('A-1', { request_id: 'r2', kind: 'revise', after_round: 1 });
  assert.equal(r2.round.round, 2);
  store.finishRound('A-1', 2, { status: 'cancelled' });
  assert.throws(() => store.openRound('A-1', { request_id: 'r3', kind: 'revise', after_round: 2 }), e => e.code === 'max_rounds');
  store.closeTask('A-1', 'aborted');
  assert.throws(() => store.openRound('A-1', { request_id: 'r4', kind: 'revise', after_round: 2 }), e => e.code === 'task_closed');
});

test('store: round transitions queued -> running -> terminal, terminal is final', t => {
  const { store, now } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  store.openRound('A-1', { request_id: 'r1', kind: 'first', after_round: 0 });
  now.advance(1);
  const started = store.startRound('A-1', 1, { worker_pid: 42 });
  assert.equal(started.changed, true);
  assert.equal(started.round.status, 'running');
  assert.equal(started.round.worker_pid, 42);
  assert.equal(started.round.started_at, '2026-12-03T10:00:01.000Z');
  assert.equal(started.round.heartbeat_at, started.round.started_at);
  assert.equal(store.startRound('A-1', 1, { worker_pid: 43 }).changed, false);
  const done = store.finishRound('A-1', 1, { status: 'failed', reason: 'cli_error', exit_code: 1, session_id: 's-1' });
  assert.equal(done.changed, true);
  assert.equal(done.round.status, 'failed');
  assert.equal(done.round.reason, 'cli_error');
  assert.equal(done.round.session_id, 's-1');
  assert.ok(done.round.finished_at);
  const again = store.finishRound('A-1', 1, { status: 'completed' });
  assert.equal(again.changed, false);
  assert.equal(again.event_id, null);
  assert.equal(store.getRound('A-1', 1).status, 'failed');
  assert.deepEqual([...TERMINAL_STATUSES].sort(), ['cancelled', 'completed', 'failed', 'stalled', 'terminated', 'timeout']);
});

test('store: finishRound rejects a non-terminal target status', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  store.openRound('A-1', { request_id: 'r1', kind: 'first', after_round: 0 });
  assert.throws(() => store.finishRound('A-1', 1, { status: 'running' }), e => e.code === 'internal');
  assert.throws(() => store.finishRound('A-1', 9, { status: 'failed' }), e => e.code === 'not_found');
});

test('store: finishRound writes status and the notification event in one transaction', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  store.openRound('A-1', { request_id: 'r1', kind: 'first', after_round: 0 });
  const r = store.finishRound('A-1', 1, { status: 'completed', snapshot_sha: 'abc', session_id: 's-1' }, { event_id: 'e-1' });
  assert.equal(r.event_id, 'e-1');
  assert.deepEqual(store.listEvents('A-1').map(e => ({ ...e })), [
    { event_id: 'e-1', task_id: 'A-1', round: 1, delivery: 'none', attempts: 0, next_attempt_at: null, last_error: null }]);
  // A failing event insert (duplicate event_id) must roll the status back too.
  store.openRound('A-1', { request_id: 'r2', kind: 'revise', after_round: 1 });
  assert.throws(() => store.finishRound('A-1', 2, { status: 'completed' }, { event_id: 'e-1' }));
  assert.equal(store.getRound('A-1', 2).status, 'queued');
});

test('store: updateRound sets only known fields; activeRounds lists queued and running', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  store.createTask({ ...TASK, task_id: 'A-2', request_id: 'req-2' });
  store.openRound('A-1', { request_id: 'r1', kind: 'first', after_round: 0 });
  store.openRound('A-2', { request_id: 'r1', kind: 'first', after_round: 0 });
  store.updateRound('A-1', 1, { worker_pid: 7, cli_pid: 8, session_id: 's' });
  assert.equal(store.getRound('A-1', 1).cli_pid, 8);
  assert.throws(() => store.updateRound('A-1', 1, { status: 'completed' }), e => e.code === 'internal');
  store.finishRound('A-2', 1, { status: 'cancelled' });
  assert.deepEqual(store.activeRounds().map(r => [r.task_id, r.round, r.status, r.agent]), [['A-1', 1, 'queued', 'codex']]);
});

test('store: updateTask sets only known fields', t => {
  const { store } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  const task = store.updateTask('A-1', { base_sha: 'abc', branch: 'codex/A-1', worktree: 'C:\\w', options: { worktree_owner: 'caller' } });
  assert.equal(task.base_sha, 'abc');
  assert.deepEqual(task.options, { worktree_owner: 'caller' });
  assert.throws(() => store.updateTask('A-1', { state: 'accepted' }), e => e.code === 'internal');
});

test('store: repo lock is exclusive and taken over after 60 s', t => {
  const { store, now } = setup(t);
  assert.equal(store.tryAcquireRepoLock('C:\\r', 1), true);
  assert.equal(store.tryAcquireRepoLock('C:\\r', 2), false);
  assert.equal(store.tryAcquireRepoLock('C:\\other', 2), true);
  now.advance(61);
  assert.equal(store.tryAcquireRepoLock('C:\\r', 2), true);
  assert.equal(store.releaseRepoLock('C:\\r', 1), false);
  assert.equal(store.releaseRepoLock('C:\\r', 2), true);
  assert.equal(store.tryAcquireRepoLock('C:\\r', 3), true);
});

test('store: a second connection sees committed state (one source of truth)', t => {
  const { root, store, keep } = setup(t);
  store.createTask({ ...TASK, task_id: 'A-1' });
  const db = keep(new DatabaseSync(path.join(root, 'agent-task.db')));
  assert.equal(db.prepare('SELECT state FROM tasks WHERE task_id = ?').get('A-1').state, 'open');
});
