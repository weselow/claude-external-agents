#!/usr/bin/env node
// agent-task — runner entry point (docs/spec.md). One JSON object on stdout, diagnostics on stderr.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from './lib/cli.mjs';

process.exitCode = await main(process.argv.slice(2), {
  stdout: s => process.stdout.write(s),
  stderr: s => process.stderr.write(s),
  readStdin: () => fs.readFileSync(0, 'utf8'),
  env: process.env,
  cwd: process.cwd(),
  pluginRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
});
