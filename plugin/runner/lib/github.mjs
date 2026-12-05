// GitHub CLI for accept --pr (docs/spec.md, section 4.6; decision 18): open a pull request of the task branch.
// The runner never merges: merging is the human's step. gh_command from the config is the program and its leading
// arguments (tests point it at a fake); every call is an argument array without a shell.
import { spawnSync } from 'node:child_process';
import { RunnerError } from './errors.mjs';

const MISSING = 'install the GitHub CLI (https://cli.github.com) and run gh auth login, or accept with --push only and open the PR yourself; nothing was changed';

function runGh(command, args, { cwd, input, log }) {
  const started = Date.now();
  const r = spawnSync(command[0], [...command.slice(1), ...args], {
    cwd, input, encoding: 'utf8', windowsHide: true, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, GH_PROMPT_DISABLED: '1' },
  });
  log?.({ level: r.error || r.status !== 0 ? 'error' : 'info', event: 'gh', args: args.slice(0, 2), exit_code: r.status,
    duration_ms: Date.now() - started });
  return r;
}

/** gh is there and runs (gh --version); else gh_missing, before anything moves. */
export function assertGh({ command, cwd, log }) {
  const r = runGh(command, ['--version'], { cwd, log });
  if (r.error || r.status !== 0) {
    const why = r.error ? r.error.message : `exit ${r.status}: ${(r.stderr || '').trim().slice(-300)}`;
    throw new RunnerError('gh_missing', `--pr: ${command[0]} does not run (${why}): ${MISSING}`);
  }
}

function ghOut(command, args, o) {
  const r = runGh(command, args, o);
  if (r.error || r.status !== 0) {
    const why = r.error ? r.error.message : (r.stderr || '').trim().slice(-500);
    throw new RunnerError('internal', `gh ${args.slice(0, 2).join(' ')} failed (exit ${r.status}): ${why}; the branch is pushed; repeat accept --pr, with the same --message or without it`);
  }
  return r.stdout.trim();
}

/**
 * The open PR of branch, or a new one (gh pr create, body on stdin). A repeated accept --pr finds the PR it
 * opened before instead of failing on "already exists". base: the PR base branch, null for gh's default.
 * Returns {url, created}.
 */
export function openPr({ command, cwd, branch, base, title, body, log }) {
  const open = JSON.parse(ghOut(command, ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'url', '--limit', '1'], { cwd, log }) || '[]');
  if (open[0]?.url) return { url: open[0].url, created: false };
  const args = ['pr', 'create', '--head', branch, ...(base ? ['--base', base] : []), '--title', title, '--body-file', '-'];
  const url = ghOut(command, args, { cwd, input: body, log }).split('\n').at(-1).trim();
  return { url, created: true };
}
