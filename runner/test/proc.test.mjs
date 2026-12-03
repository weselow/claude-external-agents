import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnDetached, processStartTime, isAlive, killTree } from '../lib/proc.mjs';
import { tmpDir } from './helpers.mjs';

/** Polls cond() until it is true or ms pass. */
export async function until(cond, ms = 10_000, step = 100) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise(r => setTimeout(r, step));
  }
  return Boolean(await cond());
}

// A script that starts a sleeping child (same process tree), writes its pid, then sleeps itself.
function treeScript(dir) {
  const file = path.join(dir, 'tree.mjs');
  fs.writeFileSync(file, `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
fs.writeFileSync(process.argv[2], String(child.pid));
setTimeout(() => {}, 60000);
`);
  return file;
}

test('proc: spawnDetached starts a process; processStartTime and isAlive tell it from a reused pid', async t => {
  const dir = tmpDir(t);
  const pidFile = path.join(dir, 'child.pid');
  const before = Date.now();
  const pid = spawnDetached(treeScript(dir), [pidFile]);
  t.after(() => killTree(pid));
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.ok(await until(() => fs.existsSync(pidFile)), 'the detached process runs');
  const started = processStartTime(pid);
  assert.ok(started instanceof Date);
  assert.ok(Math.abs(started.getTime() - before) < 10_000, `start time ${started.toISOString()} is near the spawn`);
  assert.equal(isAlive(pid), true);
  assert.equal(isAlive(pid, started.toISOString()), true);
  const otherTime = new Date(started.getTime() - 3_600_000).toISOString();
  assert.equal(isAlive(pid, otherTime), false, 'another creation time means another process');
  assert.equal(killTree(pid, otherTime), false, 'never kill a process whose creation time does not match');
  assert.equal(isAlive(pid), true);
});

test('proc: killTree stops the whole tree; a dead pid is not alive and has no start time', async t => {
  const dir = tmpDir(t);
  const pidFile = path.join(dir, 'child.pid');
  const pid = spawnDetached(treeScript(dir), [pidFile]);
  t.after(() => killTree(pid));
  assert.ok(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== ''));
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  t.after(() => killTree(grandchild));
  assert.equal(isAlive(grandchild), true);
  assert.equal(killTree(pid, processStartTime(pid).toISOString()), true);
  assert.ok(await until(() => !isAlive(pid) && !isAlive(grandchild), 5000), 'parent and its child are gone');
  assert.equal(processStartTime(pid), null);
  assert.equal(killTree(pid), false);
});

test('proc: bad pids are refused, not passed to a command line', () => {
  for (const pid of [0, -1, 1.5, '1; calc', null]) {
    assert.equal(isAlive(pid), false, String(pid));
    assert.equal(processStartTime(pid), null, String(pid));
  }
});
