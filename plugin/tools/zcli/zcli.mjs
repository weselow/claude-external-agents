#!/usr/bin/env node
// zcli — zcode CLI with its own credential store and optional per-run model selection.
//
//   zcli -m glm-5.3-flash -p "…"            model from models.json, default reasoning level
//   zcli -m glm-5.4$max -p "…"              explicit reasoning level
//   zcli -p "…"                             model by default (CLI default, see note below)
//   zcli models                             list models from models.json
//   zcli login-key                          sign in with a Coding Plan API key (typed hidden, or piped to stdin)
//   zcli login zai                          sign in through the browser (zcli opens the sign-in URL itself)
//
// Every CLI run gets a temporary copy of the personal provider config: on login the CLI writes its model selection
// into that file, and without the copy it would be the desktop app's ~/.zcode/v2/provider_config.json.
// The CLI has no --model flag. A model is selected by pointing the CLI at a temporary copy of the
// personal provider config with another defaultModelSelection. The copy holds provider API keys: it lives in
// ~/.zcode/cli/run-<pid>-* (owner only), is removed on exit and on Ctrl+C, and a copy left by a killed zcli is
// removed on the next start. Shared config files are never changed.
// "login-key" does not run the CLI: the installed ZCode has no TUI, so zcli reads the key itself and calls
// configureCodingPlanApiKey of the ZCode bundle (zcode-api.mjs). The key never goes to the command line.
// Note: if the requested model is unavailable, the CLI silently runs another model. To be sure,
// pass --output-format stream-json and check "providerId"/"modelId" in the events.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleVersion, loadBundleApi } from './zcode-api.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const zcode = process.env.ZCODE_CLI_PATH || path.join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'glm', 'zcode.cjs');
const fail = msg => { console.error('zcli: ' + msg); process.exit(2); };

const args = process.argv.slice(2);
let modelArg = null;
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-m' || a === '--model') modelArg = args[++i];
  else if (a.startsWith('--model=')) modelArg = a.slice('--model='.length);
  else rest.push(a);
}
if (modelArg === undefined) fail('--model requires a value');
// Keys of "API Keys" in the z.ai account are for the pay-as-you-go API only (since 2026-10-16), not the plan.
const LOGIN_KEY_HELP = 'zcli: paste the API key from the "Personal Coding Plan" page of your z.ai account, not from "API Keys"';

const home = os.homedir();
const cliDir = path.join(home, '.zcode', 'cli');
const v2Dir = path.join(home, '.zcode', 'v2');
const env = { ...process.env };
// Own credential store, separate from the desktop app. Scoped to the child process only.
env.ZCODE_CREDENTIALS_FILE = path.join(cliDir, 'credentials.json');
env.ZCODE_CREDENTIAL_SECRET_FILE = path.join(cliDir, 'credential.secret');

function run(cmdArgs) {
  const r = spawnSync(process.execPath, [zcode, ...cmdArgs], { env, stdio: 'inherit' });
  if (r.error) { console.error('zcli: ' + r.error.message); return 1; }
  return r.status ?? 1;
}

// ZCode opens the sign-in URL with `cmd /c start "" <url>` and the URL unquoted, so cmd cuts it at the first "&".
// zcli runs the login with --no-browser, takes the URL from the CLI output and opens it itself, without a shell.
function openUrl(url) {
  const script = process.env.ZCLI_OPEN_URL_SCRIPT; // tests: a Node script that gets the URL instead of a browser
  const [cmd, cmdArgs] = script ? [process.execPath, [script, url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  return new Promise(resolve => {
    const p = spawn(cmd, cmdArgs, { stdio: 'ignore', windowsHide: true });
    p.on('error', e => { console.error(`zcli: could not open the browser (${e.message}) — open the URL above by hand`); resolve(); });
    p.on('exit', resolve);
  });
}

// Copies a CLI stream through and calls onUrl once for the first line that is a bare http(s) URL.
function watchForUrl(from, to, onUrl) {
  let tail = '';
  from.setEncoding('utf8');
  from.on('data', text => {
    to.write(text);
    const lines = (tail + text).split(/\r?\n/);
    tail = lines.pop();
    const url = lines.map(l => l.trim()).find(l => /^https?:\/\/\S+$/.test(l));
    if (url) onUrl(url);
  });
}

// Only the sign-in pages of Z.ai and BigModel are opened (CEA-24 R1): the URL comes from the CLI output, and the opener
// would start whatever it names. Another URL is shown and left to the user. The parsed URL is what gets opened, so
// the checked host and the opened one are the same by construction (CEA-24 R13).
const LOGIN_HOSTS = ['z.ai', 'bigmodel.cn'];
function loginUrlOf(text) {
  let url;
  try { url = new URL(text); } catch { return null; }
  const ok = url.protocol === 'https:' && LOGIN_HOSTS.some(h => url.hostname === h || url.hostname.endsWith('.' + h));
  return ok ? url.href : null;
}

function runLoginOpeningUrl(cmdArgs) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [zcode, ...cmdArgs, '--no-browser'], { env, stdio: ['inherit', 'pipe', 'pipe'] });
    let opening = null;
    const onUrl = url => {
      if (opening) return;
      const login = loginUrlOf(url);
      if (login) opening = openUrl(login);
      else { opening = Promise.resolve(); console.error(`zcli: not opening ${url}: not an https page of ${LOGIN_HOSTS.join(' or ')} — open it by hand if you trust it`); }
    };
    watchForUrl(child.stdout, process.stdout, onUrl);
    watchForUrl(child.stderr, process.stderr, onUrl);
    child.on('error', e => { console.error('zcli: ' + e.message); resolve(1); });
    child.on('close', async code => { await opening; resolve(code ?? 1); });
  });
}

function loadModels() {
  const file = path.join(here, 'models.json');
  if (!fs.existsSync(file)) fail('models.json not found next to zcli.mjs');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).models ?? []; }
  catch (e) { fail('models.json is invalid: ' + e.message); }
}

if (rest[0] === 'models') {
  const models = loadModels();
  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad('MODEL', 52), pad('LEVELS', 18), 'DEFAULT');
  for (const m of models) console.log(pad(m.id, 52), pad((m.reasoning_levels ?? []).join(','), 18), m.default_level ?? '-', m.enabled === false ? '(disabled)' : '');
  process.exit(0);
}

// The login needs the secret file (32-4096 bytes) before it can write the store; made once, never replaced.
function ensureSecret() {
  const file = env.ZCODE_CREDENTIAL_SECRET_FILE;
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, crypto.randomBytes(48).toString('base64url'), { mode: 0o600, flag: 'wx' });
  console.error('zcli: created ' + file);
}

if (rest[0] === 'login-key' && rest.length > 1) fail('usage: zcli login-key — the key is typed when asked (hidden) or piped to stdin, never in the command line');
if (rest[0] === 'login') ensureSecret();

const norm = s => String(s).trim().toLowerCase();
function pickSelection() {
  const models = loadModels();
  let [id, level] = (() => { const i = modelArg.lastIndexOf('$'); return i > 0 ? [modelArg.slice(0, i), modelArg.slice(i + 1)] : [modelArg, null]; })();
  const model = models.find(m => norm(m.id) === norm(id))
    ?? models.find(m => (m.aliases ?? []).some(a => norm(a) === norm(id)))
    ?? models.find(m => norm(m.id.split('/').pop()) === norm(id));
  if (!model) fail(`unknown model "${id}" — add it to models.json`);
  if (model.enabled === false) fail(`model ${model.id} is disabled in models.json`);
  const levels = model.reasoning_levels ?? [];
  level ??= model.default_level ?? levels.at(-1);
  if (!level) fail(`no reasoning level for ${model.id}: pass id$level or set default_level in models.json`);
  if (levels.length && !levels.includes(level)) fail(`reasoning level "${level}" is not supported by ${model.id}; choose one of: ${levels.join(', ')}`);
  const slash = model.id.indexOf('/');
  return { providerId: model.id.slice(0, slash), modelId: model.id.slice(slash + 1), options: { reasoningLevel: level } };
}
const selection = modelArg ? pickSelection() : null;

// Built-in provider config with the highest revision (the one next to the CLI is stale).
function newestBuiltin(root) {
  let best = null;
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === 'zcode-builtin.json') {
        let revision = -1;
        try { revision = Number(JSON.parse(fs.readFileSync(p, 'utf8')).revision ?? -1); } catch { /* skip unreadable */ }
        const mtime = fs.statSync(p).mtimeMs;
        if (!best || revision > best.revision || (revision === best.revision && mtime > best.mtime)) best = { path: p, revision, mtime };
      }
    }
  };
  walk(root);
  return best?.path ?? null;
}
const builtin = newestBuiltin(path.join(v2Dir, 'runtime', 'provider'));
const personal = path.join(v2Dir, 'provider_config.json');
if (!builtin) fail('built-in provider config not found under ~/.zcode/v2/runtime/provider — start the ZCode app once, then retry');
if (selection && !fs.existsSync(personal)) fail('personal provider config not found: ' + personal);
if (selection) for (const f of [env.ZCODE_CREDENTIALS_FILE, env.ZCODE_CREDENTIAL_SECRET_FILE]) if (!fs.existsSync(f)) fail('missing ' + f + ' — run: zcli login-key');

// ---- the temporary config copy: ~/.zcode/cli/run-<pid>-* ----

let runDir = null;
const removeRunDir = () => {
  if (!runDir) return;
  try { fs.rmSync(runDir, { recursive: true, force: true, maxRetries: 3 }); runDir = null; }
  catch (e) { console.error(`zcli: could not remove ${runDir} (holds provider keys): ${e.message}`); }
};
process.on('exit', removeRunDir);
// Ctrl+C or a closed window reaches the CLI too; zcli only cleans up. A blocked spawnSync runs this after the CLI ends.
for (const sig of ['SIGINT', 'SIGBREAK', 'SIGHUP', 'SIGTERM']) process.on(sig, () => process.exit(130));

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Copies left by a zcli that was killed (no exit handler ran): the pid in the name is gone.
function removeStaleRuns() {
  for (const name of fs.readdirSync(cliDir)) {
    const pid = Number(/^run-(\d+)-/.exec(name)?.[1]);
    if (!pid || alive(pid)) continue;
    try { fs.rmSync(path.join(cliDir, name), { recursive: true, force: true }); }
    catch (e) { console.error(`zcli: could not remove ${name}: ${e.message}`); }
  }
}

/** A copy of the personal config (with the selection, if any) for this run; sets both config variables. */
function prepareConfigCopy() {
  fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  removeStaleRuns();
  runDir = fs.mkdtempSync(path.join(cliDir, `run-${process.pid}-`));
  fs.chmodSync(runDir, 0o700);
  const copy = path.join(runDir, 'provider_config.json');
  // No personal config yet (the app never ran): the CLI creates one in the run dir.
  if (fs.existsSync(personal)) {
    const cfg = JSON.parse(fs.readFileSync(personal, 'utf8'));
    if (selection) cfg.config.defaultModelSelection = selection;
    fs.writeFileSync(copy, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
  // The CLI uses both paths only when both are set; with one of them it falls back to the app's files.
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = copy;
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin;
}

// ---- login-key ----

/** The key: typed with no echo on a terminal, else the first line of stdin. */
function readKey() {
  const input = process.stdin;
  if (!input.isTTY) {
    return new Promise((resolve, reject) => {
      let text = '';
      input.setEncoding('utf8');
      input.on('data', chunk => { text += chunk; });
      input.on('end', () => resolve(text.split(/\r?\n/)[0].trim()));
      input.on('error', reject);
    });
  }
  process.stderr.write('Coding Plan API key (hidden): ');
  input.setRawMode(true);
  input.setEncoding('utf8');
  input.resume();
  return new Promise((resolve, reject) => {
    let key = '';
    const done = err => { input.setRawMode(false); input.pause(); input.off('data', onData); process.stderr.write('\n'); err ? reject(err) : resolve(key.trim()); };
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003') return done(new Error('cancelled'));
        if (ch === '\u007f' || ch === '\b') key = key.slice(0, -1);
        else if (ch >= ' ') key += ch;
      }
    };
    input.on('data', onData);
  });
}

async function loginKey() {
  // The paths, not the key: the bundle reads some settings from process.env when it loads.
  for (const k of ['ZCODE_CREDENTIALS_FILE', 'ZCODE_CREDENTIAL_SECRET_FILE']) process.env[k] = env[k];
  const api = loadBundleApi(zcode);
  if (!api) fail(`ZCode ${bundleVersion(zcode)} (${zcode}) has no known entry for the key login (checked on 0.18.3); sign in through the browser: zcli login zai`);
  console.error(LOGIN_KEY_HELP);
  let key;
  try { key = await readKey(); } catch (e) { fail(e.message); }
  if (!key) fail('no key given');
  ensureSecret();
  prepareConfigCopy();
  try {
    const r = await api.configureCodingPlanApiKey({ apiKey: key, env, providerId: 'zai' });
    console.error(`zcli: signed in with the Coding Plan key; default model of the CLI: ${r?.model ?? 'unknown'}`);
    return 0;
  } catch (e) {
    console.error('zcli: login failed: ' + (e?.message ?? e));
    return 1;
  }
}

// The bundle may leave timers and handles behind: exit explicitly.
if (rest[0] === 'login-key') process.exit(await loginKey());
prepareConfigCopy();
if (selection) console.error(`zcli: model ${selection.providerId}/${selection.modelId} (reasoning: ${selection.options.reasoningLevel})`);
const ownBrowser = rest[0] === 'login' && !rest.includes('--no-browser');
process.exitCode = ownBrowser ? await runLoginOpeningUrl(rest) : run(rest);
