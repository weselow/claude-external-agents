// Agent module "fake" (docs/spec.md, section 13): a test stand-in that runs test/fake-cli.mjs of the repository.
// Registered only with AGENT_TASK_TEST_ADAPTERS=1 (runner/lib/agents.mjs).
// Its events are JSON lines: {"type": "session", "id"}, {"type": "model", "id"},
// {"type": "warning", "code", "message"}, {"type": "result", "text", "ok"?, "usage"?, "context"?}.
// Settings (config "agents.fake"): script — path of the CLI script, required (the tests live outside the plugin);
// prompt: "stdin" (default) or "arg".
import fs from 'node:fs';
import path from 'node:path';

const STDERR_TAIL = 2000;
// Exit codes of a stop by SIGHUP, SIGINT, SIGTERM.
const SIGNAL_CODES = new Set([129, 130, 143]);

/** @type {{disallow: boolean}} */
export const supports = Object.freeze({ disallow: true });

export const reportInstructions = 'В конце сообщения — ровно один блок кода `json` с отчётом по схеме.';

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').CliInfo} */
export function resolveCli({ settings = {} }) {
  const script = settings.script;
  if (!script) throw new Error('fake CLI script not set: agents.fake.script in the config');
  if (!fs.existsSync(script)) throw new Error(`fake CLI script not found: ${script}`);
  return { script, version: 'fake-cli 1' };
}

/** @param {import('./interface.mjs').AdapterConfig} cfg @returns {import('./interface.mjs').Check[]} */
export function doctor(cfg) {
  try { return [{ name: 'cli', ok: true, detail: resolveCli(cfg).script }]; }
  catch (e) { return [{ name: 'cli', ok: false, detail: e.message }]; }
}

/** @returns {import('./interface.mjs').EnvRules} */
export const envRules = () => ({ strip: ['FAKE_'], set: { FAKE_MODULE: 'set-by-module' } });

/** @param {import('./interface.mjs').LaunchContext} ctx @returns {import('./interface.mjs').LaunchPlan} */
export function prepareLaunch(ctx) {
  const args = ['--model', ctx.model];
  if (ctx.effort) args.push('--effort', ctx.effort);
  if (ctx.kind === 'revise') args.push('--resume', ctx.session_id);
  if (ctx.options?.disallow) args.push('--disallow', ctx.options.disallow);
  const viaArg = ctx.settings?.prompt === 'arg';
  if (viaArg) args.push('--prompt', fs.readFileSync(ctx.prompt_path, 'utf8'));
  // A module-owned temporary file, as glm's provider config copy: the runner removes it in finally.
  const temp = path.join(ctx.round_dir, 'fake-launch.tmp');
  fs.writeFileSync(temp, 'temporary file of the fake module', { mode: 0o600 });
  return { args, env: { FAKE_LAUNCH: temp }, stdin: viaArg ? 'closed' : 'prompt', cleanup: [temp] };
}

/** @returns {import('./interface.mjs').LineUpdate|null} */
export function parseLine(line, state) {
  let ev;
  try { ev = JSON.parse(line); } catch { return null; }
  switch (ev?.type) {
    case 'session': state.session_id ??= ev.id; return { session_id: ev.id };
    case 'model': return { actual_model: ev.id };
    case 'warning': return { warnings: [{ code: ev.code, message: ev.message }] };
    case 'result': state.result = ev; return { final_text: ev.text ?? null, usage: ev.usage ?? null };
    default: return null;
  }
}

function stderrTail(file) {
  try { return fs.readFileSync(file, 'utf8').slice(-STDERR_TAIL).trim() || null; } catch { return null; }
}

/** @param {import('./interface.mjs').FinishContext} ctx @returns {import('./interface.mjs').Outcome} */
export function finish({ exit_code, signal, state, stderr_path }) {
  const result = state.result ?? null;
  const base = { report_text: result?.text ?? null, session_id: state.session_id ?? null,
    usage: result?.usage ?? null, context: result?.context ?? null, message: null };
  if (signal || SIGNAL_CODES.has(exit_code)) return { ...base, status: 'terminated', reason: signal ?? `exit ${exit_code}` };
  if (exit_code !== 0) return { ...base, status: 'failed', reason: 'cli_error', message: stderrTail(stderr_path) };
  if (!result) return { ...base, status: 'failed', reason: 'no_result' };
  if (result.ok === false) return { ...base, status: 'failed', reason: 'turn_failed', message: result.error ?? null };
  return { ...base, status: 'completed', reason: null };
}
