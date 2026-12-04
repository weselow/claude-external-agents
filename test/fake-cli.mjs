#!/usr/bin/env node
// Stand-in for an agent CLI in tests (docs/spec.md, section 13), run by the "fake" agent module.
// The JSON file named by AGENT_FAKE_SCENARIO drives it: {"record": <file>, "steps": [...]}.
// Each launch appends one JSON line to "record": its arguments, stdin, environment and cwd.
// Steps: {"print": <object|string>} a stdout line; {"stderr": <text>}; {"write": {"path", "content"}}
// a file relative to cwd; {"sleep": <ms>}; {"child": <pid file>, "outside_job"?: true} a sleeping child
// process in the same tree, its pid written to the file; {"exit": <code>} ends at once with that code.
// outside_job (Windows): libuv puts a child into the parent's job object, which ends it with the parent;
// a detached child stays out, so only a tree stop (taskkill /T) reaches it. Elsewhere the child stays in
// the CLI's process group, which is what the runner stops.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const scenario = JSON.parse(fs.readFileSync(process.env.AGENT_FAKE_SCENARIO, 'utf8'));

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks).toString('utf8');
if (scenario.record) {
  const line = { argv: process.argv.slice(2), stdin, env: { ...process.env }, cwd: process.cwd() };
  fs.appendFileSync(scenario.record, JSON.stringify(line) + '\n');
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function startChild(pidFile, outsideJob) {
  const detached = Boolean(outsideJob) && process.platform === 'win32';
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true, detached });
  fs.writeFileSync(pidFile, String(child.pid));
}

for (const step of scenario.steps ?? []) {
  if ('print' in step) process.stdout.write((typeof step.print === 'string' ? step.print : JSON.stringify(step.print)) + '\n');
  else if ('stderr' in step) process.stderr.write(step.stderr + '\n');
  else if ('write' in step) fs.writeFileSync(path.resolve(step.write.path), step.write.content);
  else if ('sleep' in step) await sleep(step.sleep);
  else if ('child' in step) startChild(step.child, step.outside_job);
  else if ('exit' in step) { process.exitCode = step.exit; break; }
  else throw new Error('fake-cli: unknown step ' + JSON.stringify(step));
}
