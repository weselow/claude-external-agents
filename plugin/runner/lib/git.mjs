// git for the runner (docs/spec.md, sections 4.2, 4.6, 4.7, 7): task branch and worktree, snapshots
// through a temporary index, diffs, and the branch and worktree steps of accept and abort.
// Every git call is an argument array without a shell. Main-repository actions (worktree add/remove,
// update-ref of a branch, branch -D) run inside a lock function (repoLock, section 11) when one is given.
// Optional log(entry) gets one JSON-able entry per git call: {level, event: 'git', args, exit_code, duration_ms}.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunnerError } from './errors.mjs';

const MAX_BUFFER = 1024 ** 3;
// Set by git hooks and some shells; inherited, they would point every call at another repository or index.
const REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX'];

function gitEnv(extra) {
  const env = { ...process.env };
  for (const k of REPO_ENV) delete env[k];
  return { ...env, ...extra };
}
const LOG_ARG_CHARS = 200;

/** Ref of a snapshot: refs/agent-task/<task_id>/r<N> or .../aborted. */
export const snapshotRef = (task_id, name) => `refs/agent-task/${task_id}/${name}`;

function stdioFor(o) {
  return [o.input === undefined ? 'ignore' : 'pipe', o.stdout ?? 'pipe', 'pipe'];
}

/**
 * Runs git. o: {env (added to process.env without REPO_ENV), input, stdout (fd), allow (exit codes that are not errors), log}.
 * Anything else is an internal error carrying the tail of git's stderr.
 */
function run(cwd, args, o = {}) {
  const started = Date.now();
  const r = spawnSync('git', args, {
    cwd, env: gitEnv(o.env), input: o.input, stdio: stdioFor(o),
    encoding: 'utf8', maxBuffer: MAX_BUFFER, windowsHide: true,
  });
  const ok = !r.error && (o.allow ?? [0]).includes(r.status);
  o.log?.({ level: ok ? 'info' : 'error', event: 'git', cwd, args: args.map(a => a.slice(0, LOG_ARG_CHARS)),
    exit_code: r.status, duration_ms: Date.now() - started });
  if (r.error) throw new RunnerError('internal', `git ${args[0]}: ${r.error.message}`);
  if (!ok) {
    const why = (r.stderr || '').trim().slice(-500);
    throw new RunnerError('internal', `git ${args.join(' ')} failed with exit ${r.status} in ${cwd}: ${why}`);
  }
  return r;
}

const out = (cwd, args, o) => run(cwd, args, o).stdout.trim();

function runToFile(cwd, args, file, o = {}) {
  const fd = fs.openSync(file, 'w');
  try { return run(cwd, args, { ...o, stdout: fd }); } finally { fs.closeSync(fd); }
}

// Paths from git and from the caller differ in slashes, case (Windows) and short names: compare real paths.
function canon(p) {
  let real = path.resolve(p);
  try { real = fs.realpathSync.native(real); } catch { /* a missing path compares as given */ }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}
export const samePath = (a, b) => canon(a) === canon(b);

// A lock function from repoLock(); without one the action runs unlocked (tests, a single process).
const locked = (lock, fn) => (lock ? lock(fn) : fn());
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Lock function for the main repository (section 11): fn runs while this process holds
 * store.tryAcquireRepoLock(repo). Waits up to waitMs (a lock older than 60 s counts as abandoned), then busy.
 */
export function repoLock(store, repo, { waitMs = 70_000, pollMs = 200 } = {}) {
  const key = canon(repo);
  const lock = fn => {
    const deadline = Date.now() + waitMs;
    while (!store.tryAcquireRepoLock(key, process.pid)) {
      if (Date.now() >= deadline) throw new RunnerError('busy', `repository ${repo} is locked by another agent-task process`);
      sleepSync(pollMs);
    }
    try { return fn(); } finally { store.releaseRepoLock(key, process.pid); }
  };
  lock.key = key;
  return lock;
}

/** Root of the main worktree of the repository that holds dir (a linked worktree gives its main repository). */
export function repoRoot(dir, { log } = {}) {
  const r = run(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allow: [0, 128], log });
  const common = r.stdout.trim();
  if (r.status !== 0 || path.basename(common) !== '.git') throw new RunnerError('bad_args', `not a git repository with a working tree: ${dir}`);
  return path.dirname(path.resolve(common));
}

/** Base ref -> commit SHA; a ref that is not a commit is bad_args. */
export function resolveBase(repo, ref, { log } = {}) {
  const r = run(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { allow: [0, 1, 128], log });
  if (r.status !== 0) throw new RunnerError('bad_args', `--base "${ref}" is not a commit in ${repo}`);
  return r.stdout.trim();
}

/** SHA a ref points to, or null. */
export function refSha(cwd, ref, { log } = {}) {
  const r = run(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allow: [0, 1], log });
  return r.status === 0 ? r.stdout.trim() : null;
}

const branchExists = (repo, branch, log) =>
  run(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { allow: [0, 1], log }).status === 0;

/** Branch checked out in a worktree, or null when HEAD is detached. */
function currentBranch(worktree, log) {
  const ref = run(worktree, ['symbolic-ref', '-q', 'HEAD'], { allow: [0, 1], log }).stdout.trim();
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
}

/** git worktree list --porcelain -z -> [{path, head, branch}] (branch without refs/heads/, null when detached). */
function listWorktrees(repo, log) {
  const list = [];
  for (const line of run(repo, ['worktree', 'list', '--porcelain', '-z'], { log }).stdout.split('\0')) {
    if (line.startsWith('worktree ')) list.push({ path: line.slice(9), head: null, branch: null });
    else if (line.startsWith('HEAD ')) list.at(-1).head = line.slice(5);
    else if (line.startsWith('branch refs/heads/')) list.at(-1).branch = line.slice('branch refs/heads/'.length);
  }
  return list;
}

function assertBranchName(repo, branch, log) {
  const ok = !branch.startsWith('-') && run(repo, ['check-ref-format', '--branch', branch], { allow: [0, 1, 128], log }).status === 0;
  if (!ok) throw new RunnerError('bad_args', `--branch "${branch}" is not a valid branch name`);
}

const isEmptyOrMissing = p => !fs.existsSync(p) || (fs.statSync(p).isDirectory() && fs.readdirSync(p).length === 0);

function defaultWorktree({ repo, task_id, worktrees_root }) {
  return path.join(worktrees_root ?? path.join(path.dirname(repo), '.agent-worktrees'), path.basename(repo), task_id);
}

/**
 * Branch and worktree of a task (section 4.2, decisions 6, 10). Names from the caller are taken as is;
 * without them: branch <agent>/<task_id>, worktree <worktrees_root>/<repo name>/<task_id>.
 * A non-empty --worktree path is accepted only as the caller's ready worktree (acceptReady).
 * Returns {branch, worktree, worktree_owner: 'runner' | 'caller', created: {branch, worktree}} for rollbackPrepare.
 */
export function prepareWorktree(o) {
  const worktree = path.resolve(o.worktree ?? defaultWorktree(o));
  if (!isEmptyOrMissing(worktree)) return acceptReady(o, worktree);
  const branch = o.branch ?? `${o.agent}/${o.task_id}`;
  assertBranchName(o.repo, branch, o.log);
  locked(o.lock, () => {
    if (branchExists(o.repo, branch, o.log)) throw new RunnerError('branch_exists', `branch ${branch} already exists in ${o.repo}`);
    try {
      run(o.repo, ['worktree', 'add', '-q', '-b', branch, worktree, o.base_sha], { log: o.log });
    } catch (e) {
      // worktree add may fail after creating the branch: the branch did not exist a moment ago, so it is ours.
      undo(o.repo, { branch, worktree }, o.log);
      throw e;
    }
  });
  return { branch, worktree, worktree_owner: 'runner', created: { branch: true, worktree: true } };
}

// The caller's ready worktree (claude-protocol: .worktrees/<ID> on branch <ID>): registered, on a branch
// (the given one, if any), HEAD at the base, clean including untracked files. Otherwise worktree_exists.
function acceptReady(o, worktree) {
  const refuse = why => new RunnerError('worktree_exists', `${worktree} exists and is not a ready worktree: ${why}`);
  if (!o.worktree) throw refuse('the default worktree path is taken');
  const entry = listWorktrees(o.repo, o.log).find(w => samePath(w.path, worktree));
  if (!entry) throw refuse(`not a registered worktree of ${o.repo} (git worktree list)`);
  if (!entry.branch) throw refuse('HEAD is detached');
  if (o.branch && o.branch !== entry.branch) throw refuse(`branch ${entry.branch} is checked out, not ${o.branch}`);
  if (entry.head !== o.base_sha) throw refuse(`HEAD ${entry.head} is not the base ${o.base_sha}`);
  if (out(worktree, ['status', '--porcelain', '--untracked-files=all'], { log: o.log })) throw refuse('not clean (git status --porcelain)');
  return { branch: entry.branch, worktree, worktree_owner: 'caller', created: { branch: false, worktree: false } };
}

// Removes what is passed (unlocked: the caller holds the lock). Collects failures instead of throwing,
// so a rollback never hides the error that caused it.
function undo(repo, { branch, worktree }, log) {
  const errors = [];
  const attempt = (what, fn) => {
    try { fn(); } catch (e) {
      errors.push(`${what}: ${e.message}`);
      log?.({ level: 'error', event: 'rollback_failed', what, message: e.message });
    }
  };
  if (worktree) {
    attempt('worktree', () => {
      if (listWorktrees(repo, log).some(w => samePath(w.path, worktree))) run(repo, ['worktree', 'remove', '--force', worktree], { log });
    });
  }
  if (branch) attempt('branch', () => { if (branchExists(repo, branch, log)) run(repo, ['branch', '-D', branch], { log }); });
  return { errors };
}

/**
 * What an interrupted submit may have left under the runner's own names (section 12): the default worktree,
 * registered and on the task branch (<agent>/<task_id>, or the caller's --branch, which stays). A --worktree
 * from the caller is never the runner's: then nothing. Returns rollbackPrepare input, or null when nothing is left.
 */
export function leftoverPrepare({ repo, task_id, agent, branch, worktree, worktrees_root, log }) {
  if (worktree) return null;
  const own = path.resolve(defaultWorktree({ repo, task_id, worktrees_root }));
  const taskBranch = branch ?? `${agent}/${task_id}`;
  // Both names must match: a pair the runner did not make (another branch in that path) is not touched.
  const entry = listWorktrees(repo, log).find(w => samePath(w.path, own));
  if (!entry || entry.branch !== taskBranch) return null;
  return { branch: taskBranch, worktree: own, created: { branch: !branch, worktree: true } };
}

/** Undoes what prepareWorktree created (never the caller's branch or worktree). Returns {errors: [text]}. */
export function rollbackPrepare({ repo, branch, worktree, created, lock, log }) {
  return locked(lock, () => undo(repo, { branch: created.branch && branch, worktree: created.worktree && worktree }, log));
}

// commit-tree needs a name and an email: the repository's own, else git_identity from the config (section 7).
function identityArgs(cwd, identity, log) {
  if (!identity) return [];
  const has = key => run(cwd, ['config', '--get', key], { allow: [0, 1], log }).status === 0;
  return has('user.name') && has('user.email') ? [] : ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`];
}

// A round commit is authored by the executor (decision 18); the committer stays the repository identity.
// git refuses "<", ">" and line breaks in a name or an email.
function authorEnv(author) {
  if (!author) return {};
  const clean = s => String(s).replace(/[<>\r\n]/g, '').trim();
  return { GIT_AUTHOR_NAME: clean(author.name), GIT_AUTHOR_EMAIL: clean(author.email) };
}

function commitTree(cwd, { tree, parent, message, author, identity, log }) {
  const text = message.endsWith('\n') ? message : message + '\n';
  return out(cwd, [...identityArgs(cwd, identity, log), 'commit-tree', tree, '-p', parent], { input: text, env: authorEnv(author), log });
}

// Known HEADs of the worktree: the base and the earlier round commits (heads). Any other HEAD, or another branch, is head_moved.
function headWarnings(worktree, { head, base_sha, heads = [], branch, log }) {
  const current = currentBranch(worktree, log);
  const known = [base_sha, ...heads].filter(Boolean);
  const moved = (known.length && !known.includes(head)) || (branch && current !== branch);
  if (!moved) return [];
  return [{ code: 'head_moved', message: `worktree HEAD is ${head} on ${current ?? 'a detached HEAD'}; task branch ${branch ?? '?'}, base ${base_sha ?? '?'}` }];
}

/**
 * Snapshot of the worktree (section 7) into refs/agent-task/<task_id>/<name>: a temporary index
 * (GIT_INDEX_FILE) gets HEAD and then add -A, so untracked files go in, ignored ones do not, and the
 * worktree's own files stay untouched. Parent is the current HEAD; a HEAD other than the base or heads
 * (earlier round commits), or off the task branch, adds the warning head_moved.
 * commit ({message, author}, a worker round, decision 18): with the worktree on the task branch the snapshot
 * is a commit on that branch (reset --mixed: branch and index move, files stay); a tree equal to HEAD's
 * makes no empty commit, the snapshot is HEAD. Without commit (abort), or off the branch, only the ref
 * is written and the worktree index stays untouched. Returns {sha, ref, head, on_branch, warnings}.
 */
export function snapshot({ worktree, task_id, name, base_sha, heads, branch, commit, identity, log }) {
  const index = path.join(os.tmpdir(), `agent-task-index-${process.pid}-${randomBytes(6).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    run(worktree, ['read-tree', 'HEAD'], { env, log });
    run(worktree, ['add', '-A'], { env, log });
    const tree = out(worktree, ['write-tree'], { env, log });
    const head = out(worktree, ['rev-parse', 'HEAD'], { log });
    const on_branch = Boolean(commit && branch) && currentBranch(worktree, log) === branch;
    const unchanged = on_branch && out(worktree, ['rev-parse', 'HEAD^{tree}'], { log }) === tree;
    const sha = unchanged ? head : commitTree(worktree, { tree, parent: head, message: commit?.message ?? `agent-task ${task_id} ${name}`,
      author: commit?.author, identity, log });
    const ref = snapshotRef(task_id, name);
    run(worktree, ['update-ref', ref, sha], { log }); // the ref first: a failed reset leaves the snapshot kept
    if (on_branch && !unchanged) run(worktree, ['reset', '-q', '--mixed', sha], { log });
    return { sha, ref, head, on_branch, warnings: headWarnings(worktree, { head, base_sha, heads, branch, log }) };
  } finally {
    fs.rmSync(index, { force: true });
  }
}

const count = s => (s === '-' ? null : Number(s));

// Status, path and line counts base -> snapshot; binary files have null counts.
function changedFiles(cwd, from, to, log) {
  const z = args => run(cwd, ['diff', '--no-renames', '-z', ...args, from, to], { log }).stdout.split('\0');
  const counts = new Map();
  for (const rec of z(['--numstat'])) {
    const [added, deleted, ...rest] = rec.split('\t');
    if (rest.length) counts.set(rest.join('\t'), [count(added), count(deleted)]);
  }
  const names = z(['--name-status']);
  const files = [];
  for (let i = 0; i + 1 < names.length && names[i]; i += 2) {
    const [added, deleted] = counts.get(names[i + 1]) ?? [null, null];
    files.push({ status: names[i], path: names[i + 1], added, deleted });
  }
  return files;
}

/**
 * Diff files of a round (section 7) into dir: diff.full.patch (base -> snapshot), diff.round.patch
 * (previous snapshot or base -> snapshot), and for the full diff diff.stat.txt, diff.check.txt
 * (git diff --check) and changed-files.json. Patches are --binary, line endings as they are.
 */
export function writeDiffs({ cwd, base_sha, from_sha, to_sha, dir, log }) {
  fs.mkdirSync(dir, { recursive: true });
  const p = name => path.join(dir, name);
  const diff = ['-c', 'core.quotepath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames'];
  runToFile(cwd, [...diff, '--binary', base_sha, to_sha], p('diff.full.patch'), { log });
  runToFile(cwd, [...diff, '--binary', from_sha, to_sha], p('diff.round.patch'), { log });
  runToFile(cwd, [...diff, '--stat', base_sha, to_sha], p('diff.stat.txt'), { log });
  const check = runToFile(cwd, [...diff, '--check', base_sha, to_sha], p('diff.check.txt'), { allow: [0, 2], log });
  const files = changedFiles(cwd, base_sha, to_sha, log);
  fs.writeFileSync(p('changed-files.json'), JSON.stringify(files, null, 2) + '\n');
  return {
    dir, stat: fs.readFileSync(p('diff.stat.txt'), 'utf8'), files, check_ok: check.status === 0,
    full_patch_path: p('diff.full.patch'), round_patch_path: p('diff.round.patch'), stat_path: p('diff.stat.txt'),
    check_path: p('diff.check.txt'), files_path: p('changed-files.json'),
  };
}

/** revise --reset (section 4.5): the worktree back to the base; git clean without -x, so ignored files stay. */
export function resetWorktree({ worktree, base_sha, log }) {
  run(worktree, ['reset', '-q', '--hard', base_sha], { log });
  run(worktree, ['clean', '-q', '-f', '-d'], { log });
}

/** Whether two commits have the same tree: a round snapshot equal to the base changed nothing. */
export const sameTree = (cwd, a, b, { log } = {}) =>
  out(cwd, ['rev-parse', `${a}^{tree}`], { log }) === out(cwd, ['rev-parse', `${b}^{tree}`], { log });

const withNewline = text => (text.endsWith('\n') ? text : text + '\n');

/** The tree and the author (`name <email>`) of a commit. */
function treeAndAuthor(cwd, sha, log) {
  const [tree, name, email] = out(cwd, ['show', '--no-patch', '--format=%T%x00%an%x00%ae', sha], { log }).split('\0');
  return { tree, name, email };
}

/**
 * The squash commit of this round an earlier accept made and stopped after (on push or gh): the snapshot
 * tree, the base as its only parent, the snapshot author; any message. Looked for first at what the remote
 * got (refs/remotes/<remote>/<branch>, pushed: true), then at the local branch. The round commit itself
 * does not count. Returns {sha, text, pushed} or null.
 */
export function priorSquash(cwd, { snapshot_sha, parent, branch, remote, log }) {
  const { tree, name, email } = treeAndAuthor(cwd, snapshot_sha, log);
  const pushedTip = refSha(cwd, `refs/remotes/${remote}/${branch}`, { log });
  for (const tip of [pushedTip, refSha(cwd, `refs/heads/${branch}`, { log })]) {
    if (!tip || tip === snapshot_sha) continue;
    const raw = run(cwd, ['cat-file', 'commit', tip], { log }).stdout; // untrimmed: the message ends with a line break
    const cut = raw.indexOf('\n\n');
    const head = raw.slice(0, cut).split('\n');
    if (head.includes(`tree ${tree}`) && head.filter(l => l.startsWith('parent ')).join() === `parent ${parent}`
      && head.some(l => l.startsWith(`author ${name} <${email}> `))) return { sha: tip, text: raw.slice(cut + 2), pushed: tip === pushedTip };
  }
  return null;
}

/** Whether text, as messageCommit writes it, is the message of a prior squash commit. */
export const sameMessage = (prior, message) => prior.text === withNewline(message);

/**
 * accept --message (section 4.6): one commit with the snapshot tree on parent (the base), so the round
 * commits are squashed into it; the author stays the snapshot's (the executor). Only the object: no ref moves.
 */
export function messageCommit({ cwd, snapshot_sha, parent, message, identity, log }) {
  const { tree, name, email } = treeAndAuthor(cwd, snapshot_sha, log);
  return commitTree(cwd, { tree, parent, message: withNewline(message), author: { name, email }, identity, log });
}

/** Whether commit is a descendant of (or is) the remote branch: a push without force goes through. null: no remote branch yet. */
export function fastForwards({ repo, remote, branch, commit, log }) {
  const pushed = refSha(repo, `refs/remotes/${remote}/${branch}`, { log });
  if (!pushed) return { pushed: null, ok: true };
  return { pushed, ok: run(repo, ['merge-base', '--is-ancestor', pushed, commit], { allow: [0, 1], log }).status === 0 };
}

/** accept --push: the remote must exist before anything moves; a missing one is bad_args. */
export function assertRemote({ repo, remote, log }) {
  const r = run(repo, ['remote', 'get-url', remote], { allow: [0, 2, 128], log });
  if (r.status !== 0) throw new RunnerError('bad_args', `--push: repository ${repo} has no remote "${remote}"; add it or accept without --push; nothing was changed`);
}

/**
 * git push <remote> <commit>:refs/heads/<branch> (accept --push): accept pushes the commit before it moves the
 * local branch, so a refused push leaves the branch where it was. No force: a branch the remote has moved on
 * is refused by git and reported with its stderr. GIT_TERMINAL_PROMPT=0: a missing credential fails instead
 * of hanging. The remote-tracking ref follows the push; the upstream is set (setUpstream) after the move.
 */
export function pushBranch({ repo, remote, branch, commit = `refs/heads/${branch}`, log }) {
  run(repo, ['push', '-q', remote, `${commit}:refs/heads/${branch}`], { env: { GIT_TERMINAL_PROMPT: '0' }, log });
}

/** What push -u would set: the branch tracks <remote>/<branch>. */
export function setUpstream({ repo, remote, branch, log }) {
  run(repo, ['config', `branch.${branch}.remote`, remote], { log });
  run(repo, ['config', `branch.${branch}.merge`, `refs/heads/${branch}`], { log });
}

/** Branch name on the remote that the base ref stands for (origin/master or master -> master); null for a bare SHA or a tag. */
export function baseBranch({ repo, remote, ref, log }) {
  if (ref.startsWith('-')) return null; // rev-parse --symbolic-full-name echoes --end-of-options, so refuse an option-like ref here
  const r = run(repo, ['rev-parse', '--symbolic-full-name', ref], { allow: [0, 128], log });
  const full = r.status === 0 ? r.stdout.trim() : '';
  for (const prefix of [`refs/remotes/${remote}/`, 'refs/heads/']) if (full.startsWith(prefix)) return full.slice(prefix.length);
  return null;
}

/**
 * Puts the task branch on commit (section 4.6): a worktree on that branch gets reset --mixed (branch and
 * index move, files stay); otherwise (head_moved to another branch, worktree gone) update-ref.
 */
export function moveBranch({ repo, worktree, branch, commit, lock, log }) {
  return locked(lock, () => {
    if (worktree && fs.existsSync(worktree) && currentBranch(worktree, log) === branch) {
      run(worktree, ['reset', '-q', '--mixed', commit], { log });
      return { method: 'reset' };
    }
    run(repo, ['update-ref', `refs/heads/${branch}`, commit], { log });
    return { method: 'update-ref' };
  });
}

/** git branch -D; false when the branch is already gone. */
export function deleteBranch({ repo, branch, lock, log }) {
  return locked(lock, () => {
    if (!branchExists(repo, branch, log)) return false;
    run(repo, ['branch', '-D', branch], { log });
    return true;
  });
}

const BUSY_CHECK = '.busy-check-';

function renameBack(from, to) {
  for (let attempt = 1; ; attempt++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (attempt >= 10) throw new RunnerError('internal', `busy check moved ${to} to ${from} and cannot move it back: ${e.message}`);
      sleepSync(100 * attempt);
    }
  }
}

// Windows answers a rename of a held directory with EBUSY (sharing violation) or EPERM (access denied).
// EACCES is not a process holding the directory, more likely no rights on its parent: not worktree_busy.
function heldCode(worktree, e) {
  if (e.code === 'EBUSY' || e.code === 'EPERM') return e.code;
  if (e.code === 'EACCES') {
    throw new RunnerError('internal', `cannot rename ${worktree} to check it for processes (EACCES: rights on ${path.dirname(worktree)}?); nothing was changed`);
  }
  throw e;
}

// OS error code of the refused rename when processes hold the worktree, else null. Only on Windows:
// other OSes rename a directory in use, so the check would find nothing and only leave a window with the worktree renamed.
function holdCode(worktree, { platform = process.platform, rename = fs.renameSync } = {}) {
  if (platform !== 'win32') return null;
  const probe = `${worktree}${BUSY_CHECK}${randomBytes(4).toString('hex')}`;
  try { rename(worktree, probe); } catch (e) { return heldCode(worktree, e); }
  renameBack(probe, worktree);
  return null;
}

/**
 * Whether processes hold the worktree. Windows refuses to rename a directory that a process has as its
 * cwd or has open, so a rename to a sibling and back answers it without touching the files.
 * Other OSes: always false, nothing renamed. opts: {platform, rename} for tests.
 */
export const worktreeBusy = (worktree, opts) => holdCode(worktree, opts) !== null;

export function assertWorktreeFree(worktree, opts) {
  const code = holdCode(worktree, opts);
  if (code) {
    throw new RunnerError('worktree_busy', `processes hold ${worktree} (left by the model?; rename refused with ${code}): stop them and repeat; nothing was changed`);
  }
}

/**
 * Puts back a worktree that an interrupted busy check left as a sibling <worktree>.busy-check-<hex>
 * (killed runner, failed rename back). Returns a worktree_restored warning, or null when nothing is left.
 * Several leftovers, or one next to an existing worktree, are not guessed at: internal naming the paths.
 */
export function restoreBusyCheck(worktree, log) {
  const dir = path.dirname(worktree);
  const prefix = (path.basename(worktree) + BUSY_CHECK).toLowerCase();
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const left = names.filter(n => n.toLowerCase().startsWith(prefix)).map(n => path.join(dir, n));
  if (!left.length) return null;
  if (left.length > 1 || fs.existsSync(worktree)) {
    throw new RunnerError('internal', `busy checks left ${left.join(', ')} next to ${worktree}: put the right one back as ${worktree} by hand and repeat; nothing was changed`);
  }
  renameBack(left[0], worktree);
  log?.({ level: 'warn', event: 'worktree_restored', from: left[0], to: worktree });
  return { code: 'worktree_restored', message: `${left[0]} (left by an interrupted busy check) moved back to ${worktree}` };
}

/** Sets ref to sha: the cancelled round snapshot of abort gets its own ref (section 7). */
export function pinSnapshot({ cwd, ref, sha, log }) {
  run(cwd, ['update-ref', ref, sha], { log });
}

/**
 * git worktree remove --force (section 7: only after the snapshot is checked to be in its ref).
 * A worktree held by processes is worktree_busy and stays as it is.
 */
export function removeWorktree({ repo, worktree, ref, snapshot_sha, lock, log }) {
  const at = refSha(repo, ref, { log });
  if (!snapshot_sha || at !== snapshot_sha) {
    throw new RunnerError('internal', `snapshot ${ref} is ${at ?? 'missing'}, expected ${snapshot_sha}: ${worktree} is kept`);
  }
  assertWorktreeFree(worktree);
  locked(lock, () => run(repo, ['worktree', 'remove', '--force', worktree], { log }));
}
