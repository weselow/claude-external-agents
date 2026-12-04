#!/usr/bin/env node
// Stand-in for the GitHub CLI in accept --pr tests: the runner must never reach the real gh.
// Each call appends {argv, stdin, cwd} as a JSON line to FAKE_GH_RECORD.
// --version answers; "pr list" prints FAKE_GH_EXISTING as an open PR (else none); "pr create" prints a URL;
// FAKE_GH_FAIL_CREATE makes "pr create" fail as a lost network would; anything else (pr merge above all) exits 1, so a test sees it in the record and in the failure.
import fs from 'node:fs';

const argv = process.argv.slice(2);
const chunks = [];
if (argv.includes('--body-file')) for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks).toString('utf8');
if (process.env.FAKE_GH_RECORD) fs.appendFileSync(process.env.FAKE_GH_RECORD, JSON.stringify({ argv, stdin, cwd: process.cwd() }) + '\n');

const [a, b] = argv;
if (a === '--version') console.log('gh version 0.0.0-fake');
else if (a === 'pr' && b === 'list') console.log(JSON.stringify(process.env.FAKE_GH_EXISTING ? [{ url: process.env.FAKE_GH_EXISTING }] : []));
else if (a === 'pr' && b === 'create' && process.env.FAKE_GH_FAIL_CREATE) { console.error('fake-gh: network is down'); process.exitCode = 1; }
else if (a === 'pr' && b === 'create') console.log('https://github.example/o/r/pull/7');
else { console.error('fake-gh: unexpected call ' + argv.join(' ')); process.exitCode = 1; }
