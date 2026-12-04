// Helpers shared by the agent modules: runner/adapters/common.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { envValue, isFile, probeCli, windowsCommandLineLength, WINDOWS_COMMAND_LINE_MAX } from '../plugin/runner/adapters/common.mjs';
import { tmpDir } from './helpers.mjs';

test('common windowsCommandLineLength: arguments quoted as libuv quotes them for CreateProcessW', () => {
  const len = a => windowsCommandLineLength([a]);
  assert.equal(len('plain'), 5, 'no space, tab or quote: as is');
  assert.equal(len(''), 2, 'an empty argument is ""');
  assert.equal(len('a b'), 5, 'a space: in quotes');
  assert.equal(len('a\\b c'), 7, 'backslashes without a quote stay single');
  assert.equal(len('"'), 4, 'a quote becomes \\"');
  assert.equal(len('a\\"'), 7, 'backslashes before a quote are doubled');
  assert.equal(len('a b\\'), 7, 'trailing backslashes are doubled before the closing quote');
  assert.equal(windowsCommandLineLength(['ab', 'c d']), 2 + 1 + 5, 'one space between arguments');
});

test('common windowsCommandLineLength: the computed length is the one CreateProcessW gets (the limit is exact)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const fixed = [process.execPath, '-e', '0', '--'];
  const fill = target => {
    const base = windowsCommandLineLength([...fixed, '"'.repeat(1000)]);
    return '"'.repeat(1000) + 'a'.repeat(target - base);
  };
  const fits = fill(WINDOWS_COMMAND_LINE_MAX);
  assert.equal(windowsCommandLineLength([...fixed, fits]), WINDOWS_COMMAND_LINE_MAX);
  assert.equal(spawnSync(process.execPath, ['-e', '0', '--', fits]).error, undefined, 'exactly the limit starts');
  assert.equal(spawnSync(process.execPath, ['-e', '0', '--', fits + 'a']).error?.code, 'ENAMETOOLONG', 'one more does not');
});

test('common envValue: names are case-insensitive, as on Windows; no env is no value', () => {
  assert.equal(envValue({ Path: 'x' }, 'PATH'), 'x');
  assert.equal(envValue(undefined, 'PATH'), undefined);
});

test('common isFile: a file yes, a directory or nothing no', t => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'f.txt');
  fs.writeFileSync(f, '');
  assert.deepEqual([isFile(f), isFile(dir), isFile(path.join(dir, 'none'))], [true, false, false]);
});

test('common probeCli: first output line on exit 0, the exit code otherwise, a hung CLI stopped at the limit from the environment', t => {
  const dir = tmpDir(t);
  const script = path.join(dir, 'cli.mjs');
  fs.writeFileSync(script, "if (process.argv[2] === 'hang') setTimeout(() => {}, 60000); else { console.log('\\n  v1.2  \\n'); process.exitCode = Number(process.argv[2] ?? 0); }");
  const opts = { timeoutVar: 'X_PROBE_TIMEOUT_MS', defaultMs: 30_000 };
  assert.deepEqual(probeCli(script, ['0'], {}, opts), { ok: true, text: 'v1.2' });
  assert.deepEqual(probeCli(script, ['3'], {}, opts), { ok: false, text: 'v1.2 (exit 3)' });
  const hung = probeCli(script, ['hang'], { X_PROBE_TIMEOUT_MS: '300' }, opts);
  assert.deepEqual(hung, { ok: false, text: 'no answer within 300 ms, stopped' });
});
