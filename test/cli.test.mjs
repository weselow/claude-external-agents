import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, main } from '../plugin/runner/lib/cli.mjs';
import { EXIT_CODES } from '../plugin/runner/lib/errors.mjs';
import { tmpDir, runCli } from './helpers.mjs';

const cwd = path.resolve('/work');
const io = (extra = {}) => ({ cwd, readStdin: () => { throw new Error('no stdin'); }, ...extra });
const code = c => e => e.code === c;

test('parse: submit flags become underscore keys; paths absolute; repeatable key is an array', () => {
  const { command, opts } = parseArgs(['submit', '--agent', 'codex', '--base', 'origin/master', '--statement', 'st.md',
    '--request-id', 'r1', '--task-id', 'CEA-12', '--verify', 'node --test', '--verify=npm run lint', '--timeout', '60',
    '--max-rounds', '3', '--wait'], io());
  assert.equal(command, 'submit');
  assert.deepEqual(opts, { agent: 'codex', base: 'origin/master', statement: path.join(cwd, 'st.md'), request_id: 'r1',
    task_id: 'CEA-12', verify: ['node --test', 'npm run lint'], timeout: 60, max_rounds: 3, wait: true });
});

test('parse: positional <task_id> and <id> of models probe', () => {
  assert.deepEqual(parseArgs(['status', 'CEA-12', '--round', '2'], io()), { command: 'status', opts: { task_id: 'CEA-12', round: 2 } });
  assert.deepEqual(parseArgs(['models', 'probe', '--agent', 'glm', 'glm-5.4'], io()), { command: 'models probe', opts: { agent: 'glm', model: 'glm-5.4' } });
});

test('parse: --input file with BOM and CRLF gives the same opts as flags', t => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'in.json');
  fs.writeFileSync(file, '\uFEFF{"agent": "glm",\r\n "base": "master", "statement": "st.md", "request_id": "r1",\r\n "verify": ["a", "b"], "wait": true, "timeout": 60}');
  const fromJson = parseArgs(['submit', '--input', file], io({ cwd: dir }));
  const fromFlags = parseArgs(['submit', '--agent', 'glm', '--base', 'master', '--statement', 'st.md', '--request-id', 'r1',
    '--verify', 'a', '--verify', 'b', '--wait', '--timeout', '60'], io({ cwd: dir }));
  assert.deepEqual(fromJson, fromFlags);
});

test('parse: --input - reads stdin; positional fields come as task_id and model', () => {
  const stdin = io({ readStdin: () => '{"task_id": "CEA-1", "round": "2", "include": ["patch"], "wait": true}' });
  assert.deepEqual(parseArgs(['result', '--input', '-'], stdin).opts, { task_id: 'CEA-1', round: 2, include: ['patch'], wait: true });
  assert.deepEqual(parseArgs(['models', 'probe', '--input=-'], io({ readStdin: () => '{"agent": "glm", "model": "x"}' })).opts, { agent: 'glm', model: 'x' });
});

test('parse: bad_args cases', () => {
  const bad = [
    [],
    ['nope'],
    ['models'],
    ['models', 'nope'],
    ['submit', '--input'],
    ['status', '--bogus', 'x'],
    ['status'],
    ['status', 'A', 'B'],
    ['status', 'bad id'],
    ['status', '-x-'],
    ['status', 'A'.repeat(65)],
    ['submit', '--agent', 'glm', '--base', 'm', '--statement', 's'],
    ['submit', '--agent', '--base', 'm', '--statement', 's', '--request-id', 'r'],
    ['status', 'A', '--round', '0'],
    ['status', 'A', '--round', '1.5'],
    ['result', 'A', '--include', 'everything'],
    ['list', '--active', '--all'],
    ['revise', 'A', '--round', '1', '--request-id', 'r', '--remarks', 'f', '--new-session=yes'],
  ];
  for (const argv of bad) assert.throws(() => parseArgs(argv, io()), code('bad_args'), JSON.stringify(argv));
});

test('parse: --input cannot be mixed with other keys or arguments (an existing file, so only the mixing check can refuse)', t => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'in.json');
  fs.writeFileSync(file, '{"agent": "glm", "base": "m", "statement": "s", "request_id": "r"}');
  const mixed = e => e.code === 'bad_args' && /cannot be mixed/.test(e.message);
  for (const argv of [['submit', '--input', file, '--wait'], ['submit', '--wait', '--input', file], ['submit', `--input=${file}`, '--wait'],
    ['status', 'CEA-1', '--input', file], ['status', '--input', file, 'CEA-1']]) {
    assert.throws(() => parseArgs(argv, io({ cwd: dir })), mixed, JSON.stringify(argv));
  }
  assert.throws(() => parseArgs(['status', '--input', '-', '--round', '2'], io()), mixed);
});

test('parse: task_id that git cannot take as a part of a ref name is bad_args (one rule per case)', () => {
  const refused = [
    ['A..B', 'two dots in a row'], ['..', 'only dots'], ['x.lock', 'ends with .lock'], ['X.LOCK', '.lock in any case'],
    ['x.', 'ends with a dot'], ['.x', 'starts with a dot'], ['a@{b', 'has @{'], ['a//b', 'has //'], ['a/', 'ends with /'], ['a/b', 'has /'],
  ];
  for (const [id, why] of refused) assert.throws(() => parseArgs(['status', id], io()), code('bad_args'), `${id}: ${why}`);
  assert.throws(() => parseArgs(['status', '--input', '-'], io({ readStdin: () => '{"task_id": "x.lock"}' })), code('bad_args'));
  for (const id of ['CEA-12', 'T-20261203-1a2b3c', 'a.b', 'a.lockx', 'lock', 'v1.2-x_y']) {
    assert.equal(parseArgs(['status', id], io()).opts.task_id, id);
  }
});

test('parse: JSON input bad_args — not an object, unknown key, wrong types, invalid JSON', () => {
  for (const text of ['[]', '{"bogus": 1}', '{"task_id": "A", "round": 0}', '{"task_id": "A", "wait": "yes"}',
    '{"agent": "glm", "base": "m", "statement": "s", "request_id": "r", "verify": "one"}', '{"task_id": 5}', '{nope']) {
    const cmd = text.includes('agent') ? 'submit' : 'result';
    assert.throws(() => parseArgs([cmd, '--input', '-'], io({ readStdin: () => text })), code('bad_args'), text);
  }
});

test('parse: a missing --input file is bad_args naming the file', () => {
  assert.throws(() => parseArgs(['status', '--input', 'nofile.json'], io()), e => e.code === 'bad_args' && e.message.includes('nofile.json'));
});

test('exit codes follow section 4.1', () => {
  assert.equal(EXIT_CODES.internal, 1);
  for (const c of ['bad_args', 'unsupported_option', 'unknown_model']) assert.equal(EXIT_CODES[c], 2, c);
  for (const c of ['busy', 'stale_round', 'max_rounds', 'task_exists', 'branch_exists', 'worktree_exists', 'worktree_busy', 'not_finished', 'task_closed']) assert.equal(EXIT_CODES[c], 3, c);
  assert.equal(EXIT_CODES.not_found, 4);
});

test('main: an error is one JSON object on stdout, a hint on stderr, and its exit code', async () => {
  let out = '';
  let err = '';
  const exit = await main(['status'], { ...io(), stdout: s => { out += s; }, stderr: s => { err += s; }, env: {}, pluginRoot: cwd });
  assert.equal(exit, 2);
  const json = JSON.parse(out);
  assert.equal(json.ok, false);
  assert.equal(json.error.code, 'bad_args');
  assert.equal(typeof json.error.message, 'string');
  assert.match(err, /agent-task: /);
});

test('e2e: agent-task with no command exits 2 with a JSON error on stdout', () => {
  const r = runCli([]);
  assert.equal(r.code, 2);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error.code, 'bad_args');
  assert.equal(r.stdout.trim().split('\n').length, 1);
});

test('e2e: a stub command is internal (exit 1) and says it is not implemented yet', t => {
  const r = runCli(['cancel', 'CEA-1'], { env: { AGENT_TASK_STATE_DIR: path.join(tmpDir(t), 's') } });
  assert.equal(r.code, 1);
  assert.equal(r.json.error.code, 'internal');
  assert.match(r.json.error.message, /not implemented yet/);
});
