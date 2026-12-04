// Texts shared by runner tests (no tests here: *.test.mjs files must not import each other).

// Check 1: everything a shell would interpret, plus Cyrillic, tabs, BOM and CRLF.
export const NASTY = '\uFEFFЗадача: "кавычки" и \'апостроф\'\r\n$HOME %PATH% ^caret & amp | pipe \\back\\slash "\\"\r\n\tтаб\tи $' + '& $1 {{remarks}}\r\nконец';
// What the CLI must get: only the BOM is gone and CRLF became LF.
export const NASTY_NORMALIZED = NASTY.slice(1).replace(/\r\n/g, '\n');

/** A report that passes templates/report.schema.json. */
export const REPORT = Object.freeze({ status: 'done', summary: 'сделано', changes: [{ path: 'a.txt', kind: 'added', note: 'n' }],
  checks: [{ command: 'node --test', result: 'passed', note: '' }], assumptions: [], open_questions: [], remarks_addressed: [] });
