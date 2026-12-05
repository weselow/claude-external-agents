// Agent module interface (docs/spec.md, section 13). Every runner/adapters/<agent>.mjs exports these
// names; the registry (runner/lib/agents.mjs) checks them on load, test/agents.test.mjs too.
// The common part knows nothing about CLI flags; a module knows nothing about the store, git or rounds
// beyond what it is given. Functions may return a value or a Promise: callers always await.

/** Export name -> typeof. */
export const ADAPTER_EXPORTS = Object.freeze({
  supports: 'object',
  reportInstructions: 'string',
  resolveCli: 'function',
  doctor: 'function',
  envRules: 'function',
  prepareLaunch: 'function',
  parseLine: 'function',
  finish: 'function',
});

/** Options a module may not support; a set one it does not support is unsupported_option (section 4.1). */
export const ADAPTER_OPTIONS = Object.freeze(['disallow']);

/**
 * What every config-level call gets. Modules read the environment from here, not from process.env,
 * so tests can pass their own.
 * @typedef {object} AdapterConfig
 * @property {Record<string, any>} settings  merged config "agents.<agent>" (config/config.json + user layer)
 * @property {Record<string, string>} env     environment of the runner process
 */

/**
 * @typedef {object} CliInfo
 * @property {string} script        absolute path of the CLI script, run as `node <script>` (section 9)
 * @property {string|null} version  version string reported by the CLI, null when unknown
 */

/**
 * @typedef {object} Check  one line of `doctor`
 * @property {string} name
 * @property {boolean} ok
 * @property {string} detail  human-readable; never secrets
 */

/**
 * @typedef {object} EnvRules  section 5, step 3; the common part also strips CLAUDE* and keeps env_keep
 * @property {string[]} strip              name prefixes to remove, e.g. ["ZCODE_", "ZAI_"]
 * @property {Record<string, string>} set  variables to add (after stripping)
 */

/**
 * Input of prepareLaunch. Fields of section 13, plus settings, cli and env the module needs to build
 * the command line.
 * @typedef {object} LaunchContext
 * @property {'first'|'revise'|'new_session'} kind
 * @property {number} round
 * @property {string} task_id
 * @property {string} prompt_path      <round_dir>/prompt.md, UTF-8 without BOM, LF
 * @property {number} prompt_chars
 * @property {string|null} session_id  set for kind=revise, null otherwise
 * @property {string} model            resolved model id from config/models.json
 * @property {string|null} effort      null when the model has no reasoning levels
 * @property {string} worktree         absolute; the CLI runs with cwd = worktree
 * @property {string} round_dir        absolute; the module may write its own files here
 * @property {Record<string, any>} options  task options, e.g. {disallow: "Bash"}
 * @property {Record<string, any>} settings config "agents.<agent>"
 * @property {CliInfo} cli             result of resolveCli
 * @property {Record<string, string>} env   environment the CLI will get (already stripped)
 */

/**
 * @typedef {object} LaunchPlan
 * @property {string[]} args                 arguments after the script: process.execPath [script, ...args]
 * @property {Record<string, string>} env    variables to set for this launch only (credentials, configs)
 * @property {'prompt'|'closed'} stdin       feed prompt.md bytes and close, or close stdin at once
 * @property {string[]} cleanup              files the runner removes in finally, whatever the outcome
 * @property {boolean} [read_only]           the CLI cannot change files this launch: an empty diff is expected, no no_changes
 */

/**
 * @typedef {object} Usage
 * @property {number|null} input_tokens
 * @property {number|null} output_tokens
 * @property {number|null} cached_input_tokens
 */

/**
 * @typedef {object} Warning
 * @property {string} code     e.g. "permission_denied", "write_outside_worktree", "model_unverified"
 * @property {string} message
 */

/**
 * What parseLine found in one stdout line; every field is optional, null/undefined means "nothing new".
 * The worker saves session_id at once and stops the round on an actual_model mismatch (section 5, step 6).
 * @typedef {object} LineUpdate
 * @property {string} [session_id]
 * @property {string} [actual_model]
 * @property {Usage} [usage]
 * @property {string} [final_text]
 * @property {{status: string, reason: string|null, message: string|null}} [outcome]
 * @property {Warning[]} [warnings]
 * @property {boolean} [stop]     the round cannot succeed (outcome says why): the worker stops the CLI at once
 */

/**
 * @typedef {object} FinishContext
 * @property {number|null} exit_code
 * @property {string|null} signal
 * @property {Record<string, any>} state  the object parseLine got for this round (module-owned)
 * @property {string} stderr_path
 * @property {string} round_dir
 * @property {string} worktree
 */

/**
 * Round outcome from the module (section 12, "Модуль признал …"). status is one of completed,
 * failed, terminated; timeout, stalled, cancelled and spawn/setup/model_mismatch come from the runner.
 * @typedef {object} Outcome
 * @property {'completed'|'failed'|'terminated'} status
 * @property {string|null} reason        e.g. "cli_error", "turn_failed", "no_result"
 * @property {string|null} message       human-readable detail, e.g. stderr tail
 * @property {string|null} report_text   final message of the agent -> report.md
 * @property {string|null} session_id
 * @property {Usage|null} usage
 * @property {{used: number, window: number}|null} context  share of the context window, if known
 */

/**
 * The module itself.
 * @typedef {object} Adapter
 * Optional export loginFallback({requested, actual}): the login_required text when the CLI of the login check reports
 * another model than the requested one (glm: ZCode fell back to another provider), or null; without it, model_mismatch.
 * A round stopped with model_mismatch takes this text as its message when there is one.
 * Optional export loginStamp({settings, env}): a string that changes with every new CLI login, or null; submit forgets a
 * remembered login check when it changes (runner/lib/login-check.mjs).
 * @property {{disallow: boolean, login_check?: boolean}} supports  login_check: the runner checks the login with a short
 *   round (runner/lib/login-check.mjs) in submit and doctor --agent
 * @property {string} reportInstructions  text for {{report_instructions}} in templates/ (section 6)
 * @property {(cfg: AdapterConfig) => CliInfo|Promise<CliInfo>} resolveCli  throws Error with a clear text
 * @property {(cfg: AdapterConfig) => Check[]|Promise<Check[]>} doctor
 * @property {(cfg: AdapterConfig) => EnvRules} envRules
 * @property {(ctx: LaunchContext) => LaunchPlan|Promise<LaunchPlan>} prepareLaunch
 * @property {(line: string, state: Record<string, any>) => LineUpdate|null} parseLine
 * @property {(ctx: FinishContext) => Outcome|Promise<Outcome>} finish
 */
