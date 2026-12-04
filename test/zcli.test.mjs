// The zcli wrapper (plugin/tools/zcli/zcli.mjs) against test/fake-zcode.mjs: the CLI login must not touch the desktop
// app's ~/.zcode/v2/provider_config.json (the real CLI writes defaultModelSelection there on login, CEA-21).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv, pluginRoot, repoRoot, tmpDir } from './helpers.mjs';

const ZCLI = path.join(pluginRoot, 'tools', 'zcli', 'zcli.mjs');
const FAKE_ZCODE = path.join(repoRoot, 'test', 'fake-zcode.mjs');
const APP_CONFIG = JSON.stringify({ version: 3, config: { defaultModelSelection: { providerId: 'deepseek', modelId: 'deepseek-flash' },
  providers: [{ id: 'zai-api', apiKey: 'sk-not-a-real-key' }] } });

function home(t, { secret = null } = {}) {
  const dir = tmpDir(t);
  const v2 = path.join(dir, '.zcode', 'v2');
  const builtin = path.join(v2, 'runtime', 'provider', 'win32', '0.18.3', 'endpoint-b', 'zcode-builtin.json');
  fs.mkdirSync(path.dirname(builtin), { recursive: true });
  fs.writeFileSync(builtin, JSON.stringify({ revision: 50, providers: [] }));
  fs.writeFileSync(path.join(v2, 'provider_config.json'), APP_CONFIG);
  const cli = path.join(dir, '.zcode', 'cli');
  if (secret !== null) { fs.mkdirSync(cli, { recursive: true }); fs.writeFileSync(path.join(cli, 'credential.secret'), secret); }
  const scenario = path.join(dir, 'scenario.json');
  const record = path.join(dir, 'login.jsonl');
  fs.writeFileSync(scenario, JSON.stringify({ login_record: record }));
  return { dir, v2, cli, builtin, record, env: { USERPROFILE: dir, HOME: dir, ZCODE_CLI_PATH: FAKE_ZCODE, AGENT_FAKE_SCENARIO: scenario } };
}

const zcli = (h, args) => spawnSync(process.execPath, [ZCLI, ...args], { encoding: 'utf8', env: cleanEnv(h.env), windowsHide: true });
const records = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l));

test('zcli login-key: the TUI runs with the CLI store and a temp copy of the config; the app config stays as it was', t => {
  const h = home(t);
  const r = zcli(h, ['login-key']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(h.v2, 'provider_config.json'), 'utf8'), APP_CONFIG, 'the app config is untouched');
  const [rec] = records(h.record);
  assert.deepEqual(rec.argv, [], 'the TUI: the key is typed there, never passed in the command line');
  assert.equal(rec.credentials, path.join(h.cli, 'credentials.json'));
  assert.equal(rec.secret, path.join(h.cli, 'credential.secret'));
  assert.ok(!rec.personal.startsWith(h.v2), rec.personal);
  assert.equal(fs.existsSync(rec.personal), false, 'the temp copy is removed');
  assert.match(r.stderr, /\/login zai-coding-plan-api-key/);
});

test('zcli login-key: creates the CLI secret file once (32-4096 bytes), keeps an existing one', t => {
  const fresh = home(t);
  assert.equal(zcli(fresh, ['login-key']).status, 0);
  const made = fs.readFileSync(path.join(fresh.cli, 'credential.secret'), 'utf8');
  assert.ok(Buffer.byteLength(made) >= 32 && Buffer.byteLength(made) <= 4096, String(made.length));
  const kept = home(t, { secret: 's'.repeat(40) });
  assert.equal(zcli(kept, ['login-key']).status, 0);
  assert.equal(fs.readFileSync(path.join(kept.cli, 'credential.secret'), 'utf8'), 's'.repeat(40));
  assert.notEqual(zcli(kept, ['login-key', 'sk-123']).status, 0, 'a key in the command line is refused');
});

test('zcli login zai (browser) does not touch the app config either', t => {
  const h = home(t);
  const r = zcli(h, ['login', 'zai']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(h.v2, 'provider_config.json'), 'utf8'), APP_CONFIG);
  assert.deepEqual(records(h.record)[0].argv, ['login', 'zai']);
});
