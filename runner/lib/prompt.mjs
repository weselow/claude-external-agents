// Prompt of a round (docs/spec.md, section 6). Layout stub from CEA-8; CEA-10 fills it (names are a proposal).
const TASK = 'CEA-10';
import { notImplemented } from './errors.mjs';

/** Strip BOM, CRLF -> LF; nothing else changes. */
export function normalizeText(text) { throw notImplemented('prompt.normalizeText', TASK); }

/** First line [agent-task:<task_id> r<N>] <title>, then templates/first|revise|new-session.md with {{report_instructions}}. */
export function buildPrompt(opts) { throw notImplemented('prompt.buildPrompt', TASK); }
