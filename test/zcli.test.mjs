// The zcli wrapper (plugin/tools/zcli/zcli.mjs) against test/fake-zcode.mjs and test/fake-zcode-bundle.cjs: the CLI
// login must not touch the desktop app's ~/.zcode/v2/provider_config.json (the real CLI writes defaultModelSelection
// there on login, CEA-21); "login-key" reads the key itself and signs in through the API of the ZCode bundle.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv, pluginRoot, repoRoot, tmpDir } from './helpers.mjs';

const ZCLI = path.join(pluginRoot, 'tools', 'zcli', 'zcli.mjs');
const FAKE_ZCODE = path.join(repoRoot, 'test', 'fake-zcode.mjs');
const FAKE_BUNDLE = path.join(repoRoot, 'test', 'fake-zcode-bundle.cjs');
const KEY = 'zk-test.0123456789abcdef';
const APP_CONFIG = JSON.stringify({ version: 3, config: { defaultModelSelection: { providerId: 'deepseek', modelId: 'deepseek-flash' },
  providers: [{ id: 'zai-api', apiKey: 'sk-not-a-real-key' }] } });

function home(t, { secret = null, builtin = true, cli = FAKE_ZCODE } = {}) {
  const dir = tmpDir(t);
  const v2 = path.join(dir, '.zcode', 'v2');
  fs.mkdirSync(v2, { recursive: true });
  const builtinFile = path.join(v2, 'runtime', 'provider', 'win32', '0.18.3', 'endpoint-b', 'zcode-builtin.json');
  if (builtin) {
    fs.mkdirSync(path.dirname(builtinFile), { recursive: true });
    fs.writeFileSync(builtinFile, JSON.stringify({ revision: 50, providers: [] }));
  }
  fs.writeFileSync(path.join(v2, 'provider_config.json'), APP_CONFIG);
  const cliDir = path.join(dir, '.zcode', 'cli');
  if (secret !== null) { fs.mkdirSync(cliDir, { recursive: true }); fs.writeFileSync(path.join(cliDir, 'credential.secret'), secret); }
  const scenario = path.join(dir, 'scenario.json');
  const record = path.join(dir, 'login.jsonl');
  const bundleRecord = path.join(dir, 'bundle.jsonl');
  fs.writeFileSync(scenario, JSON.stringify({ login_record: record }));
  return { dir, v2, cli: cliDir, builtin: builtinFile, record, bundleRecord,
    env: { USERPROFILE: dir, HOME: dir, ZCODE_CLI_PATH: cli, AGENT_FAKE_SCENARIO: scenario, FAKE_BUNDLE_RECORD: bundleRecord } };
}

const zcli = (h, args, input = '') => spawnSync(process.execPath, [ZCLI, ...args], { encoding: 'utf8', env: cleanEnv(h.env), input, windowsHide: true });
const records = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
const appConfig = h => fs.readFileSync(path.join(h.v2, 'provider_config.json'), 'utf8');

test('zcli login-key: the key from stdin goes to configureCodingPlanApiKey of the bundle, with the CLI store and a copy of the config', t => {
  const h = home(t, { cli: FAKE_BUNDLE });
  const r = zcli(h, ['login-key'], KEY + '\n');
  assert.equal(r.status, 0, r.stderr);
  const [rec] = records(h.bundleRecord);
  assert.deepEqual([rec.apiKey, rec.providerId], [KEY, 'zai']);
  assert.equal(rec.credentials, path.join(h.cli, 'credentials.json'));
  assert.equal(rec.secret, path.join(h.cli, 'credential.secret'));
  assert.equal(rec.builtin, h.builtin);
  assert.ok(rec.personal.startsWith(h.cli + path.sep), 'the copy lives in ~/.zcode/cli, not in the temp dir: ' + rec.personal);
  assert.equal(fs.existsSync(rec.personal), false, 'the copy is removed');
  assert.equal(appConfig(h), APP_CONFIG, 'the app config is untouched');
  assert.ok(!(r.stdout + r.stderr).includes(KEY), 'the key is never printed');
  assert.match(r.stderr, /GLM-5\.4/);
});

test('zcli login-key: creates the CLI secret file once (32-4096 bytes), keeps an existing one', t => {
  const fresh = home(t, { cli: FAKE_BUNDLE });
  assert.equal(zcli(fresh, ['login-key'], KEY).status, 0);
  const made = fs.readFileSync(path.join(fresh.cli, 'credential.secret'), 'utf8');
  assert.ok(Buffer.byteLength(made) >= 32 && Buffer.byteLength(made) <= 4096, String(made.length));
  const kept = home(t, { secret: 's'.repeat(40), cli: FAKE_BUNDLE });
  assert.equal(zcli(kept, ['login-key'], KEY).status, 0);
  assert.equal(fs.readFileSync(path.join(kept.cli, 'credential.secret'), 'utf8'), 's'.repeat(40));
});

test('zcli login-key: a key in the command line, an empty key and a rejected key are refused', t => {
  const h = home(t, { cli: FAKE_BUNDLE });
  const inArgs = zcli(h, ['login-key', KEY]);
  assert.notEqual(inArgs.status, 0);
  assert.ok(!inArgs.stderr.includes(KEY), 'not echoed back');
  assert.notEqual(zcli(h, ['login-key'], '\n').status, 0, 'empty key');
  assert.deepEqual(records(h.bundleRecord), [], 'nothing reached the bundle');
  const rejected = zcli(h, ['login-key'], 'rejected\n');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /API key rejected/);
  assert.equal(appConfig(h), APP_CONFIG);
});

test('zcli login-key: a ZCode bundle without the known entry points is a clear error with its version; the key is not asked', t => {
  const other = path.join(tmpDir(t), 'zcode.cjs');
  fs.writeFileSync(other, fs.readFileSync(FAKE_BUNDLE, 'utf8').replace('Dst();lQc();', 'Dst();lQc();Dst();'));
  const h = home(t, { cli: other });
  const r = zcli(h, ['login-key'], KEY);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /ZCode 0\.18\.3/);
  assert.match(r.stderr, /login zai/, 'names the way that still works');
  assert.deepEqual(records(h.bundleRecord), []);
});

test('zcli: no built-in provider config (the app never ran) — says to start the ZCode app once', t => {
  const h = home(t, { builtin: false });
  const r = zcli(h, ['login', 'zai']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /start the ZCode app once/);
});

test('zcli: the config copy of a zcli that was killed is removed on the next start; a live one is kept', t => {
  const h = home(t);
  const dead = spawnSync(process.execPath, ['-e', '0']).pid;
  const stale = path.join(h.cli, `run-${dead}-abc`);
  const live = path.join(h.cli, `run-${process.pid}-abc`);
  for (const d of [stale, live]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'provider_config.json'), APP_CONFIG); }
  const r = zcli(h, ['login', 'zai']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(stale), false, 'left by a dead zcli');
  assert.equal(fs.existsSync(live), true, 'another zcli still runs');
  const [rec] = records(h.record);
  assert.ok(rec.personal.startsWith(h.cli + path.sep), rec.personal);
  assert.equal(fs.existsSync(path.dirname(rec.personal)), false, 'its own copy is removed');
});

test('zcli login zai (browser) does not touch the app config either', t => {
  const h = home(t);
  const r = zcli(h, ['login', 'zai']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(appConfig(h), APP_CONFIG);
  assert.deepEqual(records(h.record)[0].argv.slice(0, 2), ['login', 'zai']);
});

// ZCode opens the browser with cmd /c start and an unquoted URL: cmd cuts it at the first "&" (CEA-22).
// zcli asks ZCode not to open it, finds the URL in its output and opens the whole URL itself, without a shell.
const LOGIN_URL = 'https://chat.z.ai/cli-auth?flow_id=f1&poll_token=abc&redirect_uri=http%3A%2F%2Flocalhost%3A1&state=s%26x';

function withOpener(t, h, scenario = {}) {
  const opened = path.join(h.dir, 'opened.jsonl');
  const opener = path.join(h.dir, 'open.mjs');
  fs.writeFileSync(opener, `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(opened)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
  fs.writeFileSync(h.env.AGENT_FAKE_SCENARIO, JSON.stringify({ login_record: h.record, login_url: LOGIN_URL, ...scenario }));
  return { ...h, opened, env: { ...h.env, ZCLI_OPEN_URL_SCRIPT: opener } };
}

test('zcli login zai: opens the whole sign-in URL with every "&", ZCode opens no browser, its output is shown', t => {
  const h = withOpener(t, home(t));
  const r = zcli(h, ['login', 'zai']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(records(h.record)[0].argv, ['login', 'zai', '--no-browser']);
  assert.deepEqual(records(h.opened), [[LOGIN_URL]]);
  assert.ok(r.stdout.includes(LOGIN_URL), r.stdout);
  assert.match(r.stdout, /Login successful/);
});

test('zcli login --no-browser given by the user: zcli opens nothing either', t => {
  const h = withOpener(t, home(t));
  const r = zcli(h, ['login', 'zai', '--no-browser']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(records(h.record)[0].argv, ['login', 'zai', '--no-browser']);
  assert.equal(fs.existsSync(h.opened), false);
  assert.ok(r.stdout.includes(LOGIN_URL), r.stdout);
});

test('zcli login: the exit code of ZCode is passed on, its stderr is shown', t => {
  const h = withOpener(t, home(t), { login_exit: 1 });
  const r = zcli(h, ['login', 'zai']);
  assert.equal(r.status, 1);
  assert.deepEqual(records(h.opened), [[LOGIN_URL]]);
  assert.match(r.stderr, /Authorization failed\. Please retry login\./);
});

// CEA-24 R2: ZCode with --json prints the URL in stderr; a pipe may cut the URL between two chunks.
test('zcli login: the URL in stderr is opened too and shown in stderr', t => {
  const h = withOpener(t, home(t), { login_url_stream: 'stderr' });
  const r = zcli(h, ['login', 'zai']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(records(h.opened), [[LOGIN_URL]]);
  assert.ok(r.stderr.includes(LOGIN_URL), r.stderr);
});

test('zcli login: a URL that comes in two chunks is opened whole', t => {
  for (const stream of ['stdout', 'stderr']) {
    const h = withOpener(t, home(t), { login_url_split: true, login_url_stream: stream });
    const r = zcli(h, ['login', 'zai']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(records(h.opened), [[LOGIN_URL]], stream);
  }
});

// CEA-24 R1: only https URLs of Z.ai and BigModel are opened; another one is shown and left to the user.
test('zcli login: opens https URLs of z.ai and bigmodel.cn only; another URL is shown, not opened', t => {
  for (const url of ['https://open.bigmodel.cn/cli-auth?a=1&b=2', 'https://z.ai/auth?x=1']) {
    const h = withOpener(t, home(t), { login_url: url });
    assert.equal(zcli(h, ['login', 'zai']).status, 0);
    assert.deepEqual(records(h.opened), [[url]], url);
  }
  // R14: a user part before the host, a look-alike letter (Cyrillic «а», IDN) and a trailing dot are other hosts too.
  for (const url of ['http://chat.z.ai/cli-auth?a=1', 'https://evil.example/cli-auth?a=1', 'https://chat.z.ai.evil.example/x', 'https://notz.ai/x',
    'https://z.ai@evil.example/x', 'https://chat.z.\u0430i/x', 'https://z.ai./x']) {
    const h = withOpener(t, home(t), { login_url: url });
    const r = zcli(h, ['login', 'zai']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(h.opened), false, url);
    assert.ok(r.stdout.includes(url), r.stdout);
    assert.match(r.stderr, /not opening/, url);
  }
});

// CEA-24 R13: the opener gets the URL as parsed and checked, not the raw text the CLI printed.
test('zcli login: the URL is opened as parsed — the checked host is the opened one', t => {
  for (const [raw, parsed] of [['https://CHAT.Z.AI/cli-auth?a=1', 'https://chat.z.ai/cli-auth?a=1'], ['https://z.ai\\@evil.example/x', 'https://z.ai/@evil.example/x']]) {
    const h = withOpener(t, home(t), { login_url: raw });
    assert.equal(zcli(h, ['login', 'zai']).status, 0);
    assert.deepEqual(records(h.opened), [[parsed]], raw);
  }
});
