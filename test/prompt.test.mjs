import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildPrompt, normalizeText, parseReport, loadReportSchema, validateReport } from '../plugin/runner/lib/prompt.mjs';
import { NASTY, NASTY_NORMALIZED, REPORT } from './fixtures.mjs';
import { pluginRoot, tmpDir } from './helpers.mjs';

const TEMPLATES = path.join(pluginRoot, 'templates');

test('normalizeText: strips one leading BOM and turns CRLF into LF, nothing else', () => {
  assert.equal(normalizeText(NASTY), NASTY_NORMALIZED);
  assert.equal(normalizeText('a\rb\r\n'), 'a\rb\n', 'a lone CR stays');
  assert.equal(normalizeText('x\uFEFF'), 'x\uFEFF', 'only a leading BOM goes');
});

const base = { templatesDir: TEMPLATES, task_id: 'CEA-1', round: 1, title: 'Заголовок', report_instructions: 'REPORT-HOW' };

test('buildPrompt first: header line, statement verbatim, report instructions; LF only, no BOM', () => {
  const p = buildPrompt({ ...base, kind: 'first', statement: NASTY });
  assert.ok(p.startsWith('[agent-task:CEA-1 r1] Заголовок\n'), p.slice(0, 80));
  assert.ok(p.includes(NASTY_NORMALIZED), 'statement must arrive unchanged');
  assert.ok(p.includes('REPORT-HOW'));
  assert.ok(!p.includes('\r') && !p.includes('\uFEFF'));
  assert.ok(!/{{(?!remarks}})\w+}}/.test(p), 'no unfilled placeholders besides the one inside the statement');
  assert.match(p, /AGENTS\.md/);
});

test('buildPrompt revise: remarks verbatim, no statement; new_session: statement, diff stat and remarks', () => {
  const rev = buildPrompt({ ...base, round: 2, kind: 'revise', remarks: NASTY, statement: 'STATEMENT-TEXT' });
  assert.ok(rev.startsWith('[agent-task:CEA-1 r2] Заголовок\n'));
  assert.ok(rev.includes(NASTY_NORMALIZED));
  assert.ok(!rev.includes('STATEMENT-TEXT'), 'the statement is already in the session history');
  assert.match(rev, /remarks_addressed/);
  const ns = buildPrompt({ ...base, round: 3, kind: 'new_session', statement: 'STATEMENT-TEXT', remarks: 'REMARKS-TEXT', diff_stat: ' a.txt | 1 +' });
  for (const s of ['STATEMENT-TEXT', 'REMARKS-TEXT', ' a.txt | 1 +']) assert.ok(ns.includes(s), s);
});

test('buildPrompt: a multi-line title becomes one line; an unknown placeholder in a template is internal', t => {
  const p = buildPrompt({ ...base, kind: 'first', statement: 's', title: '  два\r\nряда  ' });
  assert.ok(p.startsWith('[agent-task:CEA-1 r1] два ряда\n'));
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'first.md'), '{{statement}} {{nope}}');
  assert.throws(() => buildPrompt({ ...base, templatesDir: dir, kind: 'first', statement: 's' }), e => e.code === 'internal' && /nope/.test(e.message));
});

test('report schema: strict (every property required, no additional properties)', () => {
  const schema = loadReportSchema(TEMPLATES);
  const walk = s => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort());
      Object.values(s.properties).forEach(walk);
    }
    if (s.type === 'array') walk(s.items);
  };
  walk(schema);
  assert.deepEqual(validateReport(REPORT, schema), []);
});

test('check 21: parseReport takes a bare JSON object or the last json code block', () => {
  const schema = loadReportSchema(TEMPLATES);
  assert.deepEqual(parseReport(JSON.stringify(REPORT), schema).json, REPORT);
  const fenced = 'Текст\n\`\`\`json\n{"old": 1}\n\`\`\`\nещё\n\`\`\`json\n' + JSON.stringify(REPORT, null, 2) + '\n\`\`\`\n';
  assert.deepEqual(parseReport(fenced, schema).json, REPORT);
});

test('check 21: no JSON or JSON not by the schema gives json=null and a reason', () => {
  const schema = loadReportSchema(TEMPLATES);
  const cases = [
    ['plain text', 'просто текст'],
    ['empty', ''],
    ['broken JSON', '\`\`\`json\n{nope\n\`\`\`'],
    ['missing field', JSON.stringify({ ...REPORT, summary: undefined })],
    ['extra field', JSON.stringify({ ...REPORT, extra: 1 })],
    ['bad enum', JSON.stringify({ ...REPORT, status: 'finished' })],
    ['bad nested enum', JSON.stringify({ ...REPORT, changes: [{ path: 'a', kind: 'renamed', note: '' }] })],
    ['wrong type', JSON.stringify({ ...REPORT, assumptions: 'one' })],
    ['an array, not an object', JSON.stringify([REPORT])],
  ];
  for (const [name, text] of cases) {
    const r = parseReport(text, schema);
    assert.equal(r.json, null, name);
    assert.ok(r.error, name);
  }
});
