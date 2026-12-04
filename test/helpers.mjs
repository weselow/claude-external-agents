// Shared helpers for runner tests: temp dirs, a private plugin copy and a CLI runner.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAlive } from '../plugin/runner/lib/proc.mjs';
import { openStore } from '../plugin/runner/lib/store.mjs';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// What the marketplace installs ("source": "./plugin"); the tests stay outside it.
export const pluginRoot = path.join(repoRoot, 'plugin');
export const entry = path.join(pluginRoot, 'runner', 'agent-task.mjs');

/** Polls cond() until it is true or ms pass. */
export async function until(cond, ms = 10_000, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise(r => setTimeout(r, step));
  }
  return Boolean(await cond());
}

// A round under load takes ~16 s and more (CEA-24 R8): the wait ends with the rounds, this is only a ceiling.
const ROUNDS_CEILING_MS = 180_000;
// A queued round is waited for this long: its worker may not have recorded its pid yet.
const QUEUED_MS = 10_000;

function roundsBusy(state, waitQueued) {
  const store = openStore(state);
  try {
    return store.listTasks().flatMap(task => store.listRounds(task.task_id)).some(r => r.status === 'running'
      || (waitQueued && r.status === 'queued') || [r.worker_pid, r.cli_pid].some(pid => pid && isAlive(pid)));
  } finally { store.close(); }
}

/**
 * A worker may still be exiting after --wait returned, or still running its round after submit; it and its CLI hold
 * the state root and the worktree, so the temp dirs wait until the rounds end and their processes are gone.
 * Register it with t.after before tmpDir: hooks run in order.
 */
export async function workersGone(state) {
  if (!fs.existsSync(path.join(state, 'agent-task.db'))) return;
  const start = Date.now();
  await until(() => !roundsBusy(state, Date.now() - start < QUEUED_MS), ROUNDS_CEILING_MS, 200);
}

/** Creates a temp dir removed after the test. */
export function tmpDir(t, prefix = 'agent-task-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Copies runner/ and config/ into a temp plugin root so a test can ship its own config/models.json
 * or config/config.json without touching the real ones. Returns the copied entry script.
 */
export function pluginCopy(t, { models, config } = {}) {
  const root = tmpDir(t, 'agent-task-plugin-');
  for (const dir of ['runner', 'config', 'templates']) {
    fs.cpSync(path.join(pluginRoot, dir), path.join(root, dir), { recursive: true });
  }
  if (models) fs.writeFileSync(path.join(root, 'config', 'models.json'), JSON.stringify(models));
  if (config) fs.writeFileSync(path.join(root, 'config', 'config.json'), JSON.stringify(config));
  return { root, entry: path.join(root, 'runner', 'agent-task.mjs') };
}

/** Clean environment for the runner: no user-level overrides leak in from the developer's shell. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.AGENT_TASK_CONFIG;
  delete env.AGENT_TASK_STATE_DIR;
  delete env.AGENT_TASK_TEST_ADAPTERS;
  return { ...env, ...extra };
}

/** Runs agent-task and parses its stdout, which must hold exactly one JSON object. */
export function runCli(args, { entry: script = entry, env = {}, input, cwd } = {}) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: cleanEnv(env), input, cwd });
  if (r.error) throw r.error;
  let json;
  try { json = JSON.parse(r.stdout); } catch { throw new Error('stdout is not one JSON object: ' + r.stdout + '\nstderr: ' + r.stderr); }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

/** git with an argument array, no shell; throws with stderr on failure. */
export function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}

/** Temp repository with one commit on master. */
export function tmpRepo(t) {
  const dir = tmpDir(t, 'agent-task-repo-');
  git(dir, 'init', '-q', '-b', 'master');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'user.email', 'test@localhost');
  fs.writeFileSync(path.join(dir, 'README.md'), 'test\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
