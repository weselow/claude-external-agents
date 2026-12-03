// Prompt and report of a round (docs/spec.md, section 6). The prompt is the header line plus a template
// from templates/ with the statement or remarks put in as they are: only a leading BOM goes and CRLF
// becomes LF, so quotes, $, %, ^, &, |, \\ and tabs reach the model untouched (check 1).
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile } from './config.mjs';
import { RunnerError } from './errors.mjs';

const TEMPLATES = Object.freeze({ first: 'first.md', revise: 'revise.md', new_session: 'new-session.md' });
const PLACEHOLDER = /{{(\w+)}}/g;

/** Strip one leading BOM, CRLF -> LF; nothing else changes. */
export const normalizeText = text => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

// One pass over the template only: inserted texts are never scanned again, so a statement holding
// "{{remarks}}" or "$&" stays literal.
function fill(template, values, file) {
  return template.replace(PLACEHOLDER, (_, name) => {
    if (typeof values[name] !== 'string') throw new RunnerError('internal', `${file}: no value for {{${name}}}`);
    return values[name];
  });
}

/**
 * Prompt text of a round: "[agent-task:<task_id> r<N>] <title>", an empty line, then the template of
 * the kind with {{statement}}, {{remarks}}, {{diff_stat}} and {{report_instructions}} filled in.
 * @param {{templatesDir: string, kind: 'first'|'revise'|'new_session', task_id: string, round: number,
 *   title: string, statement?: string, remarks?: string, diff_stat?: string, report_instructions: string}} o
 */
export function buildPrompt(o) {
  if (!Object.hasOwn(TEMPLATES, o.kind)) throw new RunnerError('internal', `buildPrompt: unknown round kind ${o.kind}`);
  const file = path.join(o.templatesDir, TEMPLATES[o.kind]);
  const template = normalizeText(fs.readFileSync(file, 'utf8'));
  const values = { report_instructions: o.report_instructions };
  for (const key of ['statement', 'remarks', 'diff_stat']) if (typeof o[key] === 'string') values[key] = normalizeText(o[key]);
  const title = normalizeText(o.title ?? '').replace(/\s+/g, ' ').trim();
  return `[agent-task:${o.task_id} r${o.round}] ${title}\n\n` + fill(template, values, file);
}

export const loadReportSchema = templatesDir => readJsonFile(path.join(templatesDir, 'report.schema.json'));

const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/**
 * Checks a value against the subset of JSON Schema the report schema uses: type, enum, required,
 * properties, additionalProperties: false, items. Returns error texts, empty when valid.
 */
export function validateReport(value, schema, at = '$') {
  if (typeOf(value) !== schema.type) return [`${at}: expected ${schema.type}, got ${typeOf(value)}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${at}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`];
  if (schema.type === 'array') return value.flatMap((item, i) => validateReport(item, schema.items, `${at}[${i}]`));
  if (schema.type !== 'object') return [];
  const errors = (schema.required ?? []).filter(k => !Object.hasOwn(value, k)).map(k => `${at}: missing ${k}`);
  for (const [k, v] of Object.entries(value)) {
    if (Object.hasOwn(schema.properties, k)) errors.push(...validateReport(v, schema.properties[k], `${at}.${k}`));
    else if (schema.additionalProperties === false) errors.push(`${at}: unexpected ${k}`);
  }
  return errors;
}

// The whole message as one JSON object (codex --output-schema) or the last ```json block (appendix Б).
function extractJson(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return trimmed;
  const blocks = [...text.matchAll(/^```json[ \t]*\n([\s\S]*?)^```/gm)];
  return blocks.length ? blocks.at(-1)[1] : null;
}

/**
 * Report JSON from the final message (section 6). json is the object only when it passed the schema;
 * otherwise json=null and error says why (the worker turns it into the report_format warning).
 * @returns {{json: object|null, error: string|null}}
 */
export function parseReport(text, schema) {
  const raw = extractJson(text ?? '');
  if (raw === null) return { json: null, error: 'no JSON object and no json code block in the final message' };
  let value;
  try { value = JSON.parse(raw); } catch (e) { return { json: null, error: `invalid JSON: ${e.message}` }; }
  const errors = validateReport(value, schema);
  return errors.length ? { json: null, error: `not by the report schema: ${errors.slice(0, 5).join('; ')}` } : { json: value, error: null };
}
