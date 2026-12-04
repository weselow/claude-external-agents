#!/usr/bin/env node
// Stand-in for the zcode CLI in tests of runner/adapters/glm.mjs (docs/spec.md, section 13 and appendix Б).
// "--version" answers as zcode 0.18.3. "-p <text> ..." is a headless run: it never reads stdin, appends
// {argv, env, cwd, attachments, selection, builtin} as one JSON line to the "record" file of the scenario and runs
// its steps. Like the real CLI, a new session takes its model from config.defaultModelSelection of the file named by
// ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, when both config variables are set and the selection has a reasoning level,
// else a fallback model; a resumed session keeps the model it was created with (the "sessions" file of the scenario).
// The scenario is the JSON file named by AGENT_FAKE_SCENARIO: {"record", "sessions"?, "session"?, "steps", "hang"?}.
// Steps: {"print": <object|string>} a stdout line, where the strings "{{session}}", "{{provider}}" and "{{model}}"
// become the session id and the providerId/modelId of the session model; {"stderr": <text>}; {"write": {"path",
// "content"}} a file relative to cwd; {"sleep": <ms>}; {"exit": <code>} ends at once with that code.
// "hang": {"on": "version"}: --version never ends (the caller's time limit stops it).
// A prompt that starts with "[agent-task:login-check]" is the runner's login check (runner/lib/login-check.mjs): it runs
// "probe" steps of the scenario, by default a successful turn, appends to "probe_record" and leaves "record" and
// "sessions" alone. No arguments (the TUI) or "login ...": like the real CLI's login, it writes defaultModelSelection
// into ZCODE_PERSONAL_PROVIDER_CONFIG_FILE when both config variables are set, else into ~/.zcode/v2/provider_config.json
// (the desktop app's file), and appends {argv, personal, credentials, secret} to "login_record". With "login_url" in the
// scenario, "login" prints it as the real CLI does: after "Open this URL to sign in:" with --no-browser, else after
// "Fallback URL:", then "Login successful."; "login_exit" ends the login with that code instead. "login_url_stream":
// "stderr" prints the URL there (ZCode with --json); "login_url_split": true writes it in two parts, a pause between.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FALLBACK_MODEL = 'deepseek/deepseek-flash';
const argv = process.argv.slice(2);
const file = process.env.AGENT_FAKE_SCENARIO;
const scenario = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};

function values(key) {
  const out = [];
  argv.forEach((a, i) => { if (a === key) out.push(argv[i + 1]); });
  return out;
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

// The model a new session gets: a valid selection of the personal config copy, else the fallback.
function newSessionModel() {
  const personal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  const builtin = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  const selection = personal && builtin ? readJson(personal)?.config?.defaultModelSelection : null;
  if (!selection?.providerId || !selection.modelId || !selection.options?.reasoningLevel) return { model: FALLBACK_MODEL, selection: selection ?? null };
  return { model: `${selection.providerId}/${selection.modelId}`, selection };
}

function session() {
  const store = scenario.sessions ? readJson(scenario.sessions) ?? {} : {};
  const [resume] = values('--resume');
  if (resume) return { id: resume, model: store[resume] ?? FALLBACK_MODEL, selection: null };
  const id = scenario.session ?? `sess_${crypto.randomBytes(8).toString('hex')}`;
  const picked = newSessionModel();
  if (scenario.sessions) fs.writeFileSync(scenario.sessions, JSON.stringify({ ...store, [id]: picked.model }));
  return { id, ...picked };
}

const fill = (value, vars) => (typeof value === 'string'
  ? value.replace(/\{\{(session|provider|model)\}\}/g, (_, k) => vars[k])
  : Array.isArray(value) ? value.map(v => fill(v, vars))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, vars)]))
  : value);

const PROBE = '[agent-task:login-check]';
const PROBE_OK = [
  { print: { type: 'model.request', sessionId: '{{session}}', payload: { providerId: '{{provider}}', modelId: '{{model}}' } } },
  { print: { type: 'turn.completed', sessionId: '{{session}}', payload: { resultType: 'success' } } },
  { print: { type: 'result', sessionId: '{{session}}', response: 'OK', usage: { inputTokens: 1, outputTokens: 1 } } },
];

async function runSteps(steps, vars) {
  for (const step of steps) {
    if ('print' in step) process.stdout.write((typeof step.print === 'string' ? fill(step.print, vars) : JSON.stringify(fill(step.print, vars))) + '\n');
    else if ('stderr' in step) process.stderr.write(step.stderr + '\n');
    else if ('write' in step) fs.writeFileSync(path.resolve(step.write.path), step.write.content);
    else if ('sleep' in step) await new Promise(resolve => setTimeout(resolve, step.sleep));
    else if ('exit' in step) { process.exitCode = step.exit; return; }
    else throw new Error('fake-zcode: unknown step ' + JSON.stringify(step));
  }
}

async function runProbe(prompt) {
  const picked = newSessionModel();
  const slash = picked.model.indexOf('/');
  const vars = { session: 'sess_login_check', provider: picked.model.slice(0, slash), model: picked.model.slice(slash + 1) };
  if (scenario.probe_record) {
    fs.appendFileSync(scenario.probe_record, JSON.stringify({ argv, prompt, cwd: process.cwd(), selection: picked.selection,
      env: { ...process.env } }) + '\n');
  }
  await runSteps(scenario.probe ?? PROBE_OK, vars);
}

// What the real CLI does on login (prepareCliProviderRuntimeEnv, persistStandaloneCodingPlanConnection in zcode.cjs).
async function printLoginUrl() {
  const out = scenario.login_url_stream === 'stderr' ? process.stderr : process.stdout;
  const head = argv.includes('--no-browser') ? 'Open this URL to sign in:' : 'Opening browser for Z.AI authorization.\nFallback URL:';
  const text = `${head}\n${scenario.login_url}\n`;
  if (!scenario.login_url_split) { out.write(text); return; }
  const half = text.length - Math.floor(scenario.login_url.length / 2);
  out.write(text.slice(0, half));
  await new Promise(resolve => setTimeout(resolve, 300));
  out.write(text.slice(half));
}

async function runLogin() {
  if (scenario.login_url) await printLoginUrl();
  if (scenario.login_exit) { process.stderr.write('Error: Authorization failed. Please retry login.\n'); process.exitCode = scenario.login_exit; return; }
  const own = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const personal = own && process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ? own : path.join(home, '.zcode', 'v2', 'provider_config.json');
  const cfg = readJson(personal) ?? { config: {} };
  cfg.config.defaultModelSelection = { providerId: 'account:zai-individual-coding-plan', modelId: 'GLM-5.4' };
  fs.mkdirSync(path.dirname(personal), { recursive: true });
  fs.writeFileSync(personal, JSON.stringify(cfg));
  if (scenario.login_record) {
    fs.appendFileSync(scenario.login_record, JSON.stringify({ argv, personal, credentials: process.env.ZCODE_CREDENTIALS_FILE ?? null,
      secret: process.env.ZCODE_CREDENTIAL_SECRET_FILE ?? null }) + '\n');
  }
  if (scenario.login_url) process.stdout.write('Login successful as tester.\n');
}

async function runPrompt() {
  const [prompt] = [...values('-p'), ...values('--prompt')];
  if (!prompt) {
    process.stderr.write('Error: --prompt requires non-empty text. (traceId: fake)\n');
    process.exitCode = 1;
    return;
  }
  if (prompt.startsWith(PROBE)) { await runProbe(prompt); return; }
  const s = session();
  const slash = s.model.indexOf('/');
  const vars = { session: s.id, provider: s.model.slice(0, slash), model: s.model.slice(slash + 1) };
  const attachments = values('--attach').map(p => ({ path: p, content: fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null }));
  if (scenario.record) {
    fs.appendFileSync(scenario.record, JSON.stringify({ argv, env: { ...process.env }, cwd: process.cwd(), attachments,
      selection: s.selection, personal: process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? null,
      builtin: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? null }) + '\n');
  }
  await runSteps(scenario.steps ?? [], vars);
}

if (argv[0] === '--version' || argv[0] === '-v') {
  if (scenario.hang?.on === 'version') setTimeout(() => {}, 60000);
  else process.stdout.write('0.18.3\n');
} else if (argv.includes('-p') || argv.includes('--prompt')) {
  await runPrompt();
} else if (argv.length === 0 || argv[0] === 'login') {
  await runLogin();
} else {
  process.stderr.write(`Error: fake-zcode: unexpected arguments ${JSON.stringify(argv)}\n`);
  process.exitCode = 1;
}
