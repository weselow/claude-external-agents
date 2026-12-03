// agent-task submit (docs/spec.md, section 4.2).
// CEA-8: validation of inputs — agent module, unsupported options, model and effort, statement file —
// all before anything is created, so a bad request exits with code 2 and leaves no traces (check 20).
// CEA-11 fills the rest: store record, branch and worktree (git.mjs, CEA-9), worker launch, --wait.
import fs from 'node:fs';
import { assertSupported, loadAdapter, resolveModel } from '../agents.mjs';
import { notImplemented, RunnerError } from '../errors.mjs';

function assertReadableFile(file, key) {
  let stat;
  try { stat = fs.statSync(file); } catch { throw new RunnerError('bad_args', `--${key} file not found: ${file}`); }
  if (!stat.isFile()) throw new RunnerError('bad_args', `--${key} is not a file: ${file}`);
  try { fs.accessSync(file, fs.constants.R_OK); } catch { throw new RunnerError('bad_args', `--${key} file is not readable: ${file}`); }
}

/**
 * Checks everything submit can check without side effects. Returns what the rest of submit needs.
 * @returns {Promise<{adapter: object, model: string, effort: string|null}>}
 */
export async function validate(opts, ctx) {
  const adapter = await loadAdapter(opts.agent);
  assertSupported(opts.agent, adapter, opts);
  const { model, effort } = resolveModel(ctx.models(), opts.agent, opts);
  assertReadableFile(opts.statement, 'statement');
  return { adapter, model, effort };
}

export async function run(opts, ctx) {
  await validate(opts, ctx);
  throw notImplemented('submit after validation', 'CEA-11');
}
