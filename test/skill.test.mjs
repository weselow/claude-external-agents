// Check of the skill (CEA-5): skills/agent-task/SKILL.md is all the orchestrator reads (decision 3), so
// every command example in it must run as written — here over the fake agent in a temp repository —
// it must stay short, carry no executor CLI syntax, and the plugin manifest must let Claude Code find it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { COMMANDS } from '../plugin/runner/lib/cli.mjs';
import { mergeConfig, readJsonFile } from '../plugin/runner/lib/config.mjs';
import { REPORT } from './fixtures.mjs';
import { git, pluginCopy, pluginRoot, repoRoot, runCli, tmpDir, tmpRepo, workersGone } from './helpers.mjs';

const SKILL_DIR = path.join(pluginRoot, 'skills', 'agent-task');
const SKILL = path.join(SKILL_DIR, 'SKILL.md');
const ROOT_VAR = '${CLAUDE_PLUGIN_ROOT}';
// How the skill tells the orchestrator to call the runner; the examples then write just "agent-task".
const INVOCATION = 'node "' + ROOT_VAR + '/runner/agent-task.mjs"';
const FAKE_CLI = path.join(repoRoot, 'test', 'fake-cli.mjs');
const DEFAULTS = readJsonFile(path.join(pluginRoot, 'config', 'config.json'));
const REAL_MODELS = readJsonFile(path.join(pluginRoot, 'config', 'models.json'));
const REAL_AGENTS = ['codex', 'glm'];
const CLOSING = ['accept', 'abort'];
const MAX_CHARS = 6000;
const MAX_DESCRIPTION = 300;

const readSkill = () => fs.readFileSync(SKILL, 'utf8');

/** {name, description, body} of a SKILL.md with a "---" frontmatter of plain "key: value" lines. */
function parseSkill(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  assert.ok(m, 'SKILL.md must start with a --- frontmatter block');
  const fields = Object.fromEntries(m[1].split(/\r?\n/).map(l => /^([a-z-]+):\s*(.*)$/.exec(l)).filter(Boolean).map(x => [x[1], x[2].trim()]));
  return { ...fields, body: m[2] };
}

/** Splits one example line like a POSIX shell would for these simple cases: spaces, "double" and 'single' quotes. */
function splitWords(line) {
  const words = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m; (m = re.exec(line));) words.push(m[1] ?? m[2] ?? m[3]);
  return words;
}

/**
 * Every command example, in the order of the text, as an argument array without "agent-task": a line of a fenced
 * code block or an inline code span that starts with "agent-task ".
 */
function commandExamples(text) {
  const fence = /^\x60\x60\x60[^\n]*\n([\s\S]*?)^\x60\x60\x60[^\n]*$|\x60([^\x60\n]+)\x60/gm;
  const lines = [...text.matchAll(fence)].flatMap(m => (m[1] !== undefined ? m[1].split(/\r?\n/) : [m[2]]));
  return lines.map(l => l.trim()).filter(l => l.startsWith('agent-task ')).map(l => splitWords(l).slice(1));
}

const optionOf = (argv, key) => { const i = argv.indexOf(key); return i < 0 ? undefined : argv[i + 1]; };

// The fake agent stands in for codex and glm with all their real models, so a model named in an example
// must exist in config/models.json.
const FAKE_MODELS = { fake: { default: REAL_MODELS.glm.default, models: REAL_AGENTS.flatMap(a => REAL_MODELS[a].models) } };

const reportText = report => 'Готово.\n\x60\x60\x60json\n' + JSON.stringify(report) + '\n\x60\x60\x60\n';
const roundSteps = (file, report) => [{ print: { type: 'session', id: 'sess-1' } }, { write: { path: file, content: file + '\n' } },
  { print: { type: 'result', text: reportText(report) } }];
const REVISED = { ...REPORT, remarks_addressed: [{ item: 'замечание 1', resolution: 'исправлено' }] };

/** A temp repository with origin/master, the statement and remarks files the examples name, and a plugin copy. */
function setup(t) {
  let state = null;
  t.after(() => state && workersGone(state)); // registered first: hooks run in order, the temp dirs go after it
  const dir = tmpDir(t, 'agent-task-skill-');
  state = path.join(dir, 'state');
  const plugin = pluginCopy(t, { models: FAKE_MODELS, config: mergeConfig(DEFAULTS,
    { worktrees_root: path.join(dir, 'wt'), agents: { fake: { script: FAKE_CLI } } }) });
  const repo = tmpRepo(t);
  git(repo, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  const scenario = path.join(dir, 'scenario.json');
  const env = { AGENT_TASK_STATE_DIR: state, AGENT_TASK_TEST_ADAPTERS: '1', AGENT_FAKE_SCENARIO: scenario, AGENT_TASK_TEST_POLL_MS: '200' };
  return { repo, plugin, env, scenario };
}

/** Writes the files an example reads (relative to the repository, as the orchestrator's cwd) and the fake round. */
function prepare(s, argv) {
  for (const key of ['--statement', '--remarks']) {
    const file = optionOf(argv, key);
    if (file) fs.writeFileSync(path.resolve(s.repo, file), 'Текст для ' + key + '.\n');
  }
  if (argv[0] === 'submit' || argv[0] === 'revise') {
    const report = argv[0] === 'revise' ? REVISED : REPORT;
    fs.writeFileSync(s.scenario, JSON.stringify({ steps: roundSteps(argv[0] + '.txt', report) }));
  }
}

function runExample(s, argv) {
  const agent = optionOf(argv, '--agent');
  if (agent) assert.ok(REAL_AGENTS.includes(agent), 'example uses an unknown agent: ' + argv.join(' '));
  const args = argv.map((a, i) => (argv[i - 1] === '--agent' ? 'fake' : a));
  prepare(s, args);
  const r = runCli(args, { entry: s.plugin.entry, env: s.env, cwd: s.repo });
  assert.equal(r.code, 0, 'agent-task ' + argv.join(' ') + '\n' + r.stdout + r.stderr);
  assert.equal(r.json.ok, true, r.stdout);
  return r.json;
}

test('SKILL.md: frontmatter, size and the way to call the runner', () => {
  const text = readSkill();
  const skill = parseSkill(text);
  assert.equal(skill.name, 'agent-task');
  assert.ok(skill.description && skill.description.length <= MAX_DESCRIPTION, 'description: present and at most ' + MAX_DESCRIPTION + ' chars');
  assert.ok(text.length <= MAX_CHARS, 'SKILL.md is ' + text.length + ' chars, limit ' + MAX_CHARS);
  assert.ok(skill.body.includes(INVOCATION), 'the body must say how to call the runner: ' + INVOCATION);
});

test('SKILL.md: no executor CLI syntax (decision 3)', () => {
  const text = readSkill();
  for (const re of [/\bcodex exec\b/i, /\bzcode\b/i, /output-schema/, /--attach\b/, /--json\b/, /\bresume\b/]) {
    assert.doesNotMatch(text, re);
  }
});

test('SKILL.md: names every key of the orchestrator commands', () => {
  const text = readSkill();
  const missing = [];
  for (const name of ['submit', 'status', 'result', 'revise', 'accept', 'abort', 'list']) {
    for (const key of Object.keys(COMMANDS[name].flags)) {
      const flag = '--' + key.replaceAll('_', '-');
      if (!text.includes(flag)) missing.push(name + ' ' + flag);
    }
  }
  assert.deepEqual(missing, [], 'keys the skill does not name');
});

test('SKILL.md: advises --repo only for the commands that take it', () => {
  const taking = Object.keys(COMMANDS).filter(c => 'repo' in (COMMANDS[c].flags ?? {}));
  // doctor --repo (CEA-20) is the folder to probe the sandbox on, not where tasks are found; the failure of a codex round names it.
  assert.deepEqual(taking.sort(), ['doctor', 'list', 'submit']);
  const sentences = readSkill().split(/(?<=\.)\s/).filter(s => s.includes('--repo'));
  assert.ok(sentences.length > 0);
  for (const s of sentences) assert.match(s, /`submit` и `list`|`list` и `submit`|^- `list|--repo <путь>\]/, 'unscoped --repo advice: ' + s);
});

test('SKILL.md: every plugin path it names exists', () => {
  const paths = [...readSkill().matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^\s"\x60)]+)/g)].map(m => m[1]);
  assert.ok(paths.length > 0);
  for (const p of paths) assert.ok(fs.existsSync(path.join(pluginRoot, p)), 'missing in the plugin: ' + p);
});

test('plugin manifest lets Claude Code find the skill', () => {
  const manifest = readJsonFile(path.join(pluginRoot, '.claude-plugin', 'plugin.json'));
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  // Claude Code refuses to load a third-party plugin whose name passes for Anthropic's own (claude plugin validate).
  assert.doesNotMatch(manifest.name, /^(claude|anthropics?|cc-plugin)(-|$)/, 'reserved plugin name: ' + manifest.name);
  // Without a "skills" key Claude Code scans skills/ by default; a "skills" key adds to that scan.
  const extra = [].concat(manifest.skills ?? []);
  for (const p of extra) assert.ok(fs.existsSync(path.join(pluginRoot, p)), 'skills path missing: ' + p);
  assert.ok(fs.existsSync(SKILL), 'skills/agent-task/SKILL.md');
  const market = readJsonFile(path.join(repoRoot, '.claude-plugin', 'marketplace.json'));
  assert.ok(market.plugins.some(p => p.name === manifest.name && p.source === './plugin'), 'marketplace entry points at plugin/');
});

// CEA-16: the marketplace installs plugin/ only, so the developer's files must stay outside it.
test('plugin/ holds no tests, source archives or data tables', () => {
  const files = fs.readdirSync(pluginRoot, { recursive: true }).map(f => f.split(path.sep).join('/'));
  const stray = files.filter(f => /(^|\/)test(\/|$)|\.test\.mjs$|^docs\/sources(\/|$)|\.csv$|fake-(cli|codex|zcode)\.mjs$/.test(f));
  assert.deepEqual(stray, []);
});

test('SKILL.md examples cover the orchestrator commands', () => {
  const names = new Set(commandExamples(readSkill()).map(a => a[0]));
  for (const c of ['submit', 'status', 'result', 'revise', 'accept', 'abort', 'list']) assert.ok(names.has(c), 'no example of ' + c);
  for (const argv of commandExamples(readSkill()).filter(a => a[0] === 'submit' || a[0] === 'revise')) {
    assert.ok(argv.includes('--wait'), 'submit and revise examples wait in the background: ' + argv.join(' '));
  }
});

// accept and abort close the task, so each runs after its own copy of the other examples, in their order.
const examples = fs.existsSync(SKILL) ? commandExamples(readSkill()) : [];
const flow = examples.filter(a => !CLOSING.includes(a[0]));
const closers = examples.filter(a => CLOSING.includes(a[0]));
for (const closer of closers.length ? closers : [null]) {
  test('SKILL.md examples run as written, ending with ' + (closer ? closer.join(' ') : '(none)'), t => {
    assert.ok(closer, 'SKILL.md has no accept or abort example');
    const s = setup(t);
    for (const argv of [...flow, closer]) {
      const out = runExample(s, argv);
      if (argv[0] === 'result' || argv.includes('--wait')) assert.equal(out.next_action, 'review', argv.join(' '));
    }
  });
}
