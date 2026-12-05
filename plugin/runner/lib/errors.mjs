// Error codes of the agent-task contract (docs/spec.md, section 4.1) and the exit code of each.
// Commands throw RunnerError; cli.mjs turns it into {"ok": false, "error": {...}} and the exit code.

export const EXIT_CODES = Object.freeze({
  internal: 1,
  bad_args: 2,
  unsupported_option: 2,
  unknown_model: 2,
  busy: 3,
  stale_round: 3,
  max_rounds: 3,
  task_exists: 3,
  branch_exists: 3,
  worktree_exists: 3,
  worktree_busy: 3,
  not_finished: 3,
  task_closed: 3,
  gh_missing: 3,
  login_required: 3,
  model_mismatch: 3,
  not_found: 4,
});

/** Exit code of a --wait command whose round ended in a status other than completed. */
export const EXIT_WAIT_NOT_COMPLETED = 5;

export class RunnerError extends Error {
  constructor(code, message) {
    // An unknown code is a programming error: fail loudly instead of exiting with an undefined code.
    if (!Object.hasOwn(EXIT_CODES, code)) throw new Error(`unknown error code "${code}": ${message}`);
    super(message);
    this.name = 'RunnerError';
    this.code = code;
  }

  get exitCode() { return EXIT_CODES[this.code]; }
}

export const fail = (code, message) => { throw new RunnerError(code, message); };

/** For layout stubs: names the task that fills the stub, so a call never passes silently. */
export const notImplemented = (what, task) => new RunnerError('internal', `${what} is not implemented yet (${task})`);

/**
 * A command's successful answer with a non-zero exit code (5 for --wait, section 4.1).
 * Commands return a plain object for exit code 0, or exitWith(code, body) otherwise.
 */
export class CommandResult {
  constructor(exitCode, body) { this.exitCode = exitCode; this.body = body; }
}
export const exitWith = (exitCode, body) => new CommandResult(exitCode, body);
