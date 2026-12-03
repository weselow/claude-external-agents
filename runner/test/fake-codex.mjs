#!/usr/bin/env node
// Stand-in for codex-cli in tests of runner/adapters/codex.mjs (docs/spec.md, section 13 and appendix А).
// "--version" and "login status" answer as codex-cli 0.160.0 does. "exec ..." reads the prompt from stdin,
// appends {argv, stdin, env, cwd} as one JSON line to the "record" file of the scenario and runs its steps.
// The scenario is the JSON file named by AGENT_FAKE_SCENARIO: {"record", "steps", "login"?: {"text", "exit"}}.
// Steps: {"print": <object|string>} a stdout line; {"stderr": <text>}; {"write": {"path", "content"}} a file
// relative to cwd; {"sleep": <ms>}; {"last_message": <text>} the file after -o/--output-last-message, as
// codex writes the final message there; {"exit": <code>} ends at once with that code.
// "hang": {"on": "version"|"login", "pid_file"}: that service call starts a sleeping child (a grandchild of the
// caller, as codex.exe is of codex.js), writes its pid to pid_file and never ends.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const file = process.env.AGENT_FAKE_SCENARIO;
const scenario = file && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};

const serviceCall = argv[0] === '--version' ? 'version' : argv[0] === 'login' ? 'login' : null;
if (serviceCall && scenario.hang?.on === serviceCall) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(scenario.hang.pid_file, String(child.pid));
  setTimeout(() => {}, 60000);
} else if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.160.0\n');
} else if (argv[0] === 'login' && argv[1] === 'status') {
  const login = scenario.login ?? { text: 'Logged in using ChatGPT', exit: 0 };
  (login.exit ? process.stderr : process.stdout).write(login.text + '\n');
  process.exitCode = login.exit ?? 0;
} else if (argv[0] === 'exec') {
  await runExec();
} else {
  process.stderr.write(`fake-codex: unexpected arguments ${JSON.stringify(argv)}\n`);
  process.exitCode = 2;
}

function lastMessagePath() {
  const i = argv.findIndex(a => a === '-o' || a === '--output-last-message');
  if (i < 0 || !argv[i + 1]) throw new Error('fake-codex: last_message step without -o');
  return argv[i + 1];
}

async function runExec() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const stdin = Buffer.concat(chunks).toString('utf8');
  if (scenario.record) fs.appendFileSync(scenario.record, JSON.stringify({ argv, stdin, env: { ...process.env }, cwd: process.cwd() }) + '\n');
  for (const step of scenario.steps ?? []) {
    if ('print' in step) process.stdout.write((typeof step.print === 'string' ? step.print : JSON.stringify(step.print)) + '\n');
    else if ('stderr' in step) process.stderr.write(step.stderr + '\n');
    else if ('write' in step) fs.writeFileSync(path.resolve(step.write.path), step.write.content);
    else if ('sleep' in step) await new Promise(resolve => setTimeout(resolve, step.sleep));
    else if ('last_message' in step) fs.writeFileSync(lastMessagePath(), step.last_message);
    else if ('exit' in step) { process.exitCode = step.exit; return; }
    else throw new Error('fake-codex: unknown step ' + JSON.stringify(step));
  }
}
