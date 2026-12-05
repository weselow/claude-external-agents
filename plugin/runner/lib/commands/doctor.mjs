// agent-task doctor (docs/spec.md, section 4.8): the common part — Node, SQLite, Git, state root,
// config, models — plus doctor() of each agent module. A failed check is reported, never thrown:
// exit 0 means the command ran; "healthy" says whether every check passed.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { agentNames, assertAgent, loadAdapter, resolveModel } from '../agents.mjs';
import { loadConfig } from '../config.mjs';
import { fail } from '../errors.mjs';
import { checkLogin } from '../login-check.mjs';

const MIN_NODE = [22, 13];

async function check(name, fn) {
  try { return { name, ok: true, detail: String(await fn()) }; }
  catch (e) { return { name, ok: false, detail: e.message }; }
}

function nodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  const ok = major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
  if (!ok) throw new Error(`Node ${process.versions.node}; need ${MIN_NODE.join('.')}+ for node:sqlite without a flag`);
  return `Node ${process.versions.node}`;
}

async function sqliteVersion() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  try { return `SQLite ${db.prepare('SELECT sqlite_version() AS v').get().v}`; } finally { db.close(); }
}

function gitVersion() {
  const r = spawnSync('git', ['--version'], { encoding: 'utf8', windowsHide: true });
  if (r.error) throw new Error(`git not found: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git --version exited with ${r.status}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

// Creates the state root if needed and proves it is writable with a probe file.
function stateRoot(ctx) {
  const root = ctx.stateRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const probe = path.join(root, `.doctor-${process.pid}`);
  fs.writeFileSync(probe, 'ok');
  fs.rmSync(probe);
  return `${root} (writable)`;
}

function config(ctx) {
  const { defaultsPath, userPath, userLoaded } = loadConfig({ pluginRoot: ctx.pluginRoot, env: ctx.env, stateRoot: ctx.stateRoot() });
  return `defaults ${defaultsPath}; user ${userPath}${userLoaded ? '' : ' (absent, defaults only)'}`;
}

function models(ctx) {
  const all = ctx.models();
  return agentNames(ctx.env).map(a => `${a}: ${all[a]?.models?.length ?? 0} model(s), default ${all[a]?.default ?? 'none'}`).join('; ') + ` (${ctx.modelsPath})`;
}

// doctor --agent <a>: one short request with the default model (CEA-21). Not in a doctor of all agents: it costs a request.
async function liveLogin(name, adapter, ctx) {
  if (adapter.supports?.login_check !== true) return [];
  let picked;
  try { picked = resolveModel(ctx.models(), name, {}); } catch (e) { return [{ name: `${name}: login_live`, ok: false, detail: e.message }]; }
  const r = await checkLogin({ agent: name, adapter, ctx, ...picked });
  return r ? [{ name: `${name}: login_live`, ok: r.ok, detail: r.ok ? r.detail : `${r.reason}: ${r.detail}` }] : [];
}

// The module's own checks, prefixed with its name; a module that cannot run doctor is one failed check.
// repo (CEA-20): a module may probe it as the folder of a task (codex: its sandbox there).
// live (CEA-21): doctor --agent <a> adds the live login check.
async function agentChecks(name, ctx, { live = false, repo } = {}) {
  let settings = {};
  try { settings = ctx.config().agents?.[name] ?? {}; } catch { /* reported by the "config" check */ }
  try {
    const adapter = await loadAdapter(name, ctx.env);
    const list = await adapter.doctor({ settings, env: ctx.env, ...(repo === undefined ? {} : { repo }) });
    const checks = list.map(c => ({ name: `${name}: ${c.name}`, ok: c.ok === true, detail: String(c.detail ?? '') }));
    return live ? [...checks, ...await liveLogin(name, adapter, ctx)] : checks;
  } catch (e) {
    return [{ name, ok: false, detail: e.message }];
  }
}

export async function run(opts, ctx) {
  if (opts.agent !== undefined) assertAgent(opts.agent, ctx.env);
  if (opts.repo !== undefined && !fs.statSync(opts.repo, { throwIfNoEntry: false })?.isDirectory()) fail('bad_args', `--repo is not a folder: ${opts.repo}`);
  const checks = [
    await check('node', nodeVersion),
    await check('sqlite', sqliteVersion),
    await check('git', gitVersion),
    await check('state_root', () => stateRoot(ctx)),
    await check('config', () => config(ctx)),
    await check('models', () => models(ctx)),
  ];
  for (const name of opts.agent !== undefined ? [opts.agent] : agentNames(ctx.env)) checks.push(...await agentChecks(name, ctx, { live: opts.agent !== undefined, repo: opts.repo }));
  return { healthy: checks.every(c => c.ok), checks };
}
