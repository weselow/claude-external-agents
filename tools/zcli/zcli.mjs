#!/usr/bin/env node
// zcli — zcode CLI with its own credential store and optional per-run model selection.
//
//   zcli -m glm-5.3-flash -p "…"            model from models.json, default reasoning level
//   zcli -m glm-5.4$max -p "…"              explicit reasoning level
//   zcli -p "…"                             model by default (CLI default, see note below)
//   zcli models                             list models from models.json
//
// The CLI has no --model flag. A model is selected by pointing the CLI at a temporary copy of the
// personal provider config with another defaultModelSelection; the copy holds provider API keys,
// lives in the user's temp dir and is removed after the run. Shared config files are never changed.
// Note: if the requested model is unavailable, the CLI silently runs another model. To be sure,
// pass --output-format stream-json and check "providerId"/"modelId" in the events.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

const home = os.homedir();
const cliDir = path.join(home, '.zcode', 'cli');
const v2Dir = path.join(home, '.zcode', 'v2');
const env = { ...process.env };
// Own credential store, separate from the desktop app. Scoped to the child process only.
env.ZCODE_CREDENTIALS_FILE = path.join(cliDir, 'credentials.json');
env.ZCODE_CREDENTIAL_SECRET_FILE = path.join(cliDir, 'credential.secret');
// Let the CLI resolve its provider configs itself unless a model is selected below.
delete env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
delete env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;

function run(cmdArgs) {
  const r = spawnSync(process.execPath, [zcode, ...cmdArgs], { env, stdio: 'inherit' });
  if (r.error) { console.error('zcli: ' + r.error.message); return 1; }
  return r.status ?? 1;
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

if (!modelArg) process.exit(run(rest));

const norm = s => String(s).trim().toLowerCase();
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
const selection = { providerId: model.id.slice(0, slash), modelId: model.id.slice(slash + 1), options: { reasoningLevel: level } };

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
if (!builtin) fail('built-in provider config not found under ~/.zcode/v2/runtime/provider');
if (!fs.existsSync(personal)) fail('personal provider config not found: ' + personal);
for (const f of [env.ZCODE_CREDENTIALS_FILE, env.ZCODE_CREDENTIAL_SECRET_FILE]) if (!fs.existsSync(f)) fail('missing ' + f + ' — run: zcli login zai');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zcli-'));
try {
  const cfg = JSON.parse(fs.readFileSync(personal, 'utf8'));
  cfg.config.defaultModelSelection = selection;
  const copy = path.join(tmp, 'provider_config.json');
  fs.writeFileSync(copy, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = copy;
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin;
  console.error(`zcli: model ${selection.providerId}/${selection.modelId} (reasoning: ${level})`);
  process.exitCode = run(rest);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
