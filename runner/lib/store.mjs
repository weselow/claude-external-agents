// SQLite store (docs/spec.md, section 11): the single source of truth about task and round statuses.
// Lifecycle (section 3): task open -> accepted | aborted, failed only when submit could not prepare it;
// round queued -> running -> completed | failed | timeout | stalled | terminated | cancelled.
// Every check-then-write runs in BEGIN IMMEDIATE, so parallel runner processes cannot race on it.
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RunnerError } from './errors.mjs';

export const SCHEMA_VERSION = 1;
export const TASK_STATES = Object.freeze(['open', 'accepted', 'aborted', 'failed']);
export const ROUND_STATUSES = Object.freeze(['queued', 'running', 'completed', 'failed', 'timeout', 'stalled', 'terminated', 'cancelled']);
export const TERMINAL_STATUSES = new Set(ROUND_STATUSES.slice(2));
const LOCK_STALE_MS = 60_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, agent TEXT NOT NULL,
  repo TEXT, base_ref TEXT, base_sha TEXT, branch TEXT, worktree TEXT, model TEXT, effort TEXT, title TEXT,
  timeout_sec INTEGER, max_rounds INTEGER NOT NULL, setup TEXT,
  verify TEXT NOT NULL DEFAULT '[]', options TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL CHECK (state IN (${TASK_STATES.map(s => `'${s}'`).join(', ')})),
  reason TEXT, created_at TEXT NOT NULL, closed_at TEXT);
CREATE TABLE IF NOT EXISTS rounds (
  task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE, round INTEGER NOT NULL,
  request_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('first', 'revise', 'new_session')),
  status TEXT NOT NULL CHECK (status IN (${ROUND_STATUSES.map(s => `'${s}'`).join(', ')})),
  reason TEXT, session_id TEXT, created_at TEXT NOT NULL, worker_pid INTEGER, cli_pid INTEGER,
  cli_started_at TEXT, heartbeat_at TEXT, last_event_at TEXT, started_at TEXT, finished_at TEXT,
  exit_code INTEGER, snapshot_sha TEXT, actual_model TEXT,
  PRIMARY KEY (task_id, round), UNIQUE (task_id, request_id));
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
  round INTEGER NOT NULL,
  delivery TEXT NOT NULL DEFAULT 'none' CHECK (delivery IN ('none', 'pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT);
CREATE TABLE IF NOT EXISTS repo_locks (repo TEXT PRIMARY KEY, owner_pid INTEGER NOT NULL, acquired_at TEXT NOT NULL);
`;

const TASK_INSERT = ['task_id', 'request_id', 'agent', 'repo', 'base_ref', 'base_sha', 'branch', 'worktree', 'model',
  'effort', 'title', 'timeout_sec', 'max_rounds', 'setup', 'verify', 'options'];
// timeout_sec: revise --timeout sets the limit for its round and the rounds after it (section 4.5).
const TASK_UPDATE = new Set(['base_sha', 'branch', 'worktree', 'title', 'timeout_sec', 'options']);
const ROUND_UPDATE = new Set(['worker_pid', 'cli_pid', 'cli_started_at', 'heartbeat_at', 'last_event_at', 'session_id',
  'actual_model', 'exit_code', 'snapshot_sha']);
const JSON_COLUMNS = { verify: '[]', options: '{}' };

const plain = row => (row ? { ...row } : null);
const taskRow = row => (row ? { ...row, verify: JSON.parse(row.verify), options: JSON.parse(row.options) } : null);
const toSql = (k, v) => (Object.hasOwn(JSON_COLUMNS, k) ? JSON.stringify(v ?? JSON.parse(JSON_COLUMNS[k])) : v ?? null);
const stamp = d => d.toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDHHMMSS, UTC

/** Builds "a = :a, b = :b" from whitelisted keys only; column names never come from input. */
function assignments(fields, allowed, what) {
  const keys = Object.keys(fields);
  const bad = keys.filter(k => !allowed.has(k));
  if (bad.length) throw new RunnerError('internal', `${what}: not updatable: ${bad.join(', ')}`);
  return { sql: keys.map(k => `${k} = :${k}`).join(', '), params: Object.fromEntries(keys.map(k => [k, toSql(k, fields[k])])) };
}

export function openStore(stateRoot, { now = () => new Date() } = {}) {
  return new Store(stateRoot, now);
}

export class Store {
  constructor(stateRoot, now) {
    // mode 0o700 is the POSIX "user only"; on Windows %LOCALAPPDATA% ACLs already give the same.
    fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
    this.root = stateRoot;
    this.nowDate = now;
    this.db = new DatabaseSync(path.join(stateRoot, 'agent-task.db'));
    try { this.#init(); } catch (e) { this.db.close(); throw e; }
  }

  #init() {
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.tx(() => {
      this.db.exec(SCHEMA);
      this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
    });
    const version = this.schemaVersion();
    if (version > SCHEMA_VERSION) {
      throw new RunnerError('internal', `state database has schema version ${version}, this runner knows ${SCHEMA_VERSION}: update the plugin`);
    }
  }

  now() { return this.nowDate().toISOString(); }
  close() { if (this.db.isOpen) this.db.close(); }
  schemaVersion() { return Number(this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value); }

  /** Runs fn in BEGIN IMMEDIATE (the write lock is taken up front); rolls back on any error. Not reentrant. */
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    let out;
    try { out = fn(); } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.db.exec('COMMIT');
    return out;
  }

  getTask(task_id) { return taskRow(this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(task_id)); }
  findTaskByRequest(request_id) { return taskRow(this.db.prepare('SELECT * FROM tasks WHERE request_id = ?').get(request_id)); }
  /** Open tasks with no round yet: a submit still preparing round 1, or one that died before it (section 12). */
  openTasksWithoutRounds() {
    return this.db.prepare(`SELECT * FROM tasks WHERE state = 'open'
      AND NOT EXISTS (SELECT 1 FROM rounds r WHERE r.task_id = tasks.task_id) ORDER BY created_at, task_id`).all().map(taskRow);
  }

  listTasks() { return this.db.prepare('SELECT * FROM tasks ORDER BY created_at, task_id').all().map(taskRow); }

  #requireTask(task_id) {
    const task = this.getTask(task_id);
    if (!task) throw new RunnerError('not_found', `task ${task_id} not found`);
    return task;
  }

  /**
   * Creates a task in state open (section 4.2). A known request_id returns its task with duplicate=true.
   * A task_id held by a failed task replaces it: rows go, its directory becomes tasks/<id>.failed-<stamp>.
   * Any other existing task_id is task_exists. Without task_id the runner makes T-<YYYYMMDD>-<6 hex>.
   */
  createTask(fields) {
    return this.tx(() => {
      const existing = this.findTaskByRequest(fields.request_id);
      if (existing) return { task: existing, duplicate: true, replaced_failed: false };
      const task_id = fields.task_id ?? this.#freeTaskId();
      const old = this.getTask(task_id);
      if (old && old.state !== 'failed') throw new RunnerError('task_exists', `task ${task_id} already exists (${old.state})`);
      if (old) this.#dropFailed(task_id);
      const row = { ...fields, task_id };
      const params = Object.fromEntries(TASK_INSERT.map(k => [k, toSql(k, row[k])]));
      this.db.prepare(`INSERT INTO tasks (${TASK_INSERT.join(', ')}, state, created_at)
        VALUES (${TASK_INSERT.map(k => ':' + k).join(', ')}, 'open', :created_at)`).run({ ...params, created_at: this.now() });
      return { task: this.getTask(task_id), duplicate: false, replaced_failed: Boolean(old) };
    });
  }

  #freeTaskId() {
    const day = stamp(this.nowDate()).slice(0, 8);
    let id;
    do id = `T-${day}-${randomBytes(3).toString('hex')}`; while (this.getTask(id));
    return id;
  }

  // The directory moves first: if it cannot (a process holds it), the transaction rolls back
  // and the failed task stays as it was, instead of a new task inheriting stale artifacts.
  #dropFailed(task_id) {
    const dir = path.join(this.root, 'tasks', task_id);
    if (fs.existsSync(dir)) fs.renameSync(dir, `${dir}.failed-${stamp(this.nowDate())}`);
    this.db.prepare('DELETE FROM tasks WHERE task_id = ?').run(task_id);
  }

  /** With owner (the request_id of the submit that created the record), only that record while it is open. */
  updateTask(task_id, fields, { owner } = {}) {
    const { sql, params } = assignments(fields, TASK_UPDATE, 'updateTask');
    return this.tx(() => {
      if (owner === undefined) this.#requireTask(task_id); else this.#requireOwnOpen(task_id, owner);
      this.db.prepare(`UPDATE tasks SET ${sql} WHERE task_id = :task_id`).run({ ...params, task_id });
      return this.getTask(task_id);
    });
  }

  // A slow submit works only on the record it created (section 12): after a reconciliation failed its task,
  // a new submit may hold the same task_id. request_id is unique per record; failed or replaced is task_closed.
  #requireOwnOpen(task_id, owner) {
    const task = this.#requireTask(task_id);
    if (task.request_id !== owner) throw new RunnerError('task_closed', `task ${task_id} was replaced by another submit (request ${task.request_id})`);
    if (task.state !== 'open') throw new RunnerError('task_closed', `task ${task_id} is ${task.state}`);
    return task;
  }

  /** open -> accepted | aborted. A task not open is task_closed. */
  closeTask(task_id, state) {
    if (state !== 'accepted' && state !== 'aborted') throw new RunnerError('internal', `closeTask: bad state ${state}`);
    return this.#leaveOpen(task_id, state, null);
  }

  /** open -> failed (only the synchronous part of submit uses it, reason=prepare). */
  failTask(task_id, reason) { return this.#leaveOpen(task_id, 'failed', reason); }

  #leaveOpen(task_id, state, reason) {
    return this.tx(() => {
      const task = this.#requireTask(task_id);
      if (task.state !== 'open') throw new RunnerError('task_closed', `task ${task_id} is ${task.state}`);
      return this.#setState(task_id, state, reason);
    });
  }

  #setState(task_id, state, reason) {
    this.db.prepare('UPDATE tasks SET state = ?, reason = ?, closed_at = ? WHERE task_id = ?').run(state, reason, this.now(), task_id);
    return this.getTask(task_id);
  }

  /**
   * failed/prepare for a submit lost before round 1 (section 12), decided on fresh data in one transaction:
   * only while the task is still open, has no rounds and is the same record (created_at). Else null.
   */
  /**
   * Rollback of submit (section 4.2): failed/prepare for the task and its round 1, in one transaction and only
   * on the record that submit created (owner = its request_id); round 1 only if that submit opened it.
   * Returns the task, or null when the record is another submit's (or gone). A task already failed stays as it is.
   */
  failOwnPrepare(task_id, owner) {
    return this.tx(() => {
      const task = this.getTask(task_id);
      if (task?.request_id !== owner) return null;
      const round = this.getRound(task_id, 1);
      if (round?.request_id === owner) this.#finishRow(round, { status: 'failed', reason: 'prepare' });
      return task.state === 'open' ? this.#setState(task_id, 'failed', 'prepare') : task;
    });
  }

  failLostPrepare(task_id, created_at) {
    return this.tx(() => {
      const task = this.getTask(task_id);
      if (task?.state !== 'open' || task.created_at !== created_at || this.lastRound(task_id)) return null;
      return this.#setState(task_id, 'failed', 'prepare');
    });
  }

  getRound(task_id, round) { return plain(this.db.prepare('SELECT * FROM rounds WHERE task_id = ? AND round = ?').get(task_id, round)); }
  listRounds(task_id) { return this.db.prepare('SELECT * FROM rounds WHERE task_id = ? ORDER BY round').all(task_id).map(plain); }
  lastRound(task_id) { return plain(this.db.prepare('SELECT * FROM rounds WHERE task_id = ? ORDER BY round DESC LIMIT 1').get(task_id)); }

  #requireRound(task_id, round) {
    const row = this.getRound(task_id, round);
    if (!row) throw new RunnerError('not_found', `round ${round} of task ${task_id} not found`);
    return row;
  }

  /**
   * Opens round N+1 in queued. after_round is the caller's view of the last round (0 before the first).
   * A known request_id returns its round with duplicate=true; otherwise the checks are, in order:
   * not_found, task_closed, busy (a round is active), stale_round, max_rounds, and for kind revise a session
   * to continue: a last round without session_id is bad_args (section 4.5: only --new-session goes on from it).
   * With owner (submit) the record must be the one that submit created and still open, else task_closed.
   */
  openRound(task_id, { request_id, kind, after_round, owner }) {
    return this.tx(() => {
      if (owner !== undefined) this.#requireOwnOpen(task_id, owner);
      const dup = this.db.prepare('SELECT * FROM rounds WHERE task_id = ? AND request_id = ?').get(task_id, request_id);
      if (dup) return { round: plain(dup), duplicate: true };
      const task = this.#requireTask(task_id);
      if (task.state !== 'open') throw new RunnerError('task_closed', `task ${task_id} is ${task.state}`);
      const last = this.lastRound(task_id);
      if (last && !TERMINAL_STATUSES.has(last.status)) throw new RunnerError('busy', `round ${last.round} of ${task_id} is ${last.status}`);
      const n = last?.round ?? 0;
      if (after_round !== n) throw new RunnerError('stale_round', `last finished round of ${task_id} is ${n}, not ${after_round}`);
      if (n >= task.max_rounds) throw new RunnerError('max_rounds', `task ${task_id} already has ${n} of ${task.max_rounds} rounds`);
      if (kind === 'revise' && !last?.session_id) {
        throw new RunnerError('bad_args', `round ${n} of ${task_id} has no session_id (the agent session did not start): continue with --new-session`);
      }
      this.db.prepare(`INSERT INTO rounds (task_id, round, request_id, kind, status, created_at)
        VALUES (?, ?, ?, ?, 'queued', ?)`).run(task_id, n + 1, request_id, kind, this.now());
      return { round: this.getRound(task_id, n + 1), duplicate: false };
    });
  }

  updateRound(task_id, round, fields) {
    const { sql, params } = assignments(fields, ROUND_UPDATE, 'updateRound');
    this.#requireRound(task_id, round);
    this.db.prepare(`UPDATE rounds SET ${sql} WHERE task_id = :task_id AND round = :round`).run({ ...params, task_id, round });
    return this.getRound(task_id, round);
  }

  /** queued -> running. changed=false when the round already left queued (a late or second worker). */
  startRound(task_id, round, { worker_pid }) {
    return this.tx(() => {
      const row = this.#requireRound(task_id, round);
      if (row.status !== 'queued') return { changed: false, round: row };
      const now = this.now();
      this.db.prepare(`UPDATE rounds SET status = 'running', worker_pid = ?, started_at = ?, heartbeat_at = ?
        WHERE task_id = ? AND round = ?`).run(worker_pid, now, now, task_id, round);
      return { changed: true, round: this.getRound(task_id, round) };
    });
  }

  /**
   * queued | running -> a terminal status, together with the notification event (section 10), in one
   * transaction. A round already terminal stays as it is: changed=false, event_id=null (worker and
   * reconciliation may race to finish the same round).
   */
  finishRound(task_id, round, { status, reason = null, ...fields }, { event_id = randomUUID() } = {}) {
    if (!TERMINAL_STATUSES.has(status)) throw new RunnerError('internal', `finishRound: ${status} is not a terminal status`);
    const set = assignments(fields, ROUND_UPDATE, 'finishRound');
    return this.tx(() => this.#finishRow(this.#requireRound(task_id, round), { status, reason, set, event_id }));
  }

  // Inside a transaction: the terminal status and its event; a row already terminal stays as it is.
  #finishRow(row, { status, reason, set = { sql: '', params: {} }, event_id = randomUUID() }) {
    const { task_id, round } = row;
    if (TERMINAL_STATUSES.has(row.status)) return { changed: false, round: row, event_id: null };
    this.db.prepare(`UPDATE rounds SET status = :status, reason = :reason, finished_at = :finished_at${set.sql ? ', ' + set.sql : ''}
      WHERE task_id = :task_id AND round = :round`).run({ ...set.params, status, reason, finished_at: this.now(), task_id, round });
    this.db.prepare('INSERT INTO events (event_id, task_id, round) VALUES (?, ?, ?)').run(event_id, task_id, round);
    return { changed: true, round: this.getRound(task_id, round), event_id };
  }

  /** Rounds in queued or running, with the task fields reconciliation needs (section 12). */
  activeRounds() {
    return this.db.prepare(`SELECT r.*, t.agent, t.repo, t.worktree FROM rounds r JOIN tasks t USING (task_id)
      WHERE r.status IN ('queued', 'running') ORDER BY r.created_at, r.task_id`).all().map(plain);
  }

  listEvents(task_id) { return this.db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY round, rowid').all(task_id).map(plain); }

  /**
   * Repository lock (section 11) for worktree add/remove, branch update-ref and delete. Not reentrant:
   * the owner gets false on a second call. A lock older than 60 s counts as abandoned.
   */
  tryAcquireRepoLock(repo, owner_pid) {
    return this.tx(() => {
      const row = this.db.prepare('SELECT acquired_at FROM repo_locks WHERE repo = ?').get(repo);
      if (row && this.nowDate().getTime() - Date.parse(row.acquired_at) < LOCK_STALE_MS) return false;
      this.db.prepare('INSERT OR REPLACE INTO repo_locks (repo, owner_pid, acquired_at) VALUES (?, ?, ?)').run(repo, owner_pid, this.now());
      return true;
    });
  }

  releaseRepoLock(repo, owner_pid) {
    return this.db.prepare('DELETE FROM repo_locks WHERE repo = ? AND owner_pid = ?').run(repo, owner_pid).changes > 0;
  }
}
