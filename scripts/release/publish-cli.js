/**
 * Strict pre-work CLI and programmatic argument validation for the sole
 * full-release entrypoint (`scripts/release-preflight.js`) and the non-mutating
 * package helper CLI (`scripts/release-npm-package.js`).
 *
 * Rejects unknown options, cross-mode flags, dry-run/offline/preview/legacy
 * flags on mutating commands, duplicate flags, positional junk, bare `--`,
 * missing/empty/flag-like values, and boolean-with-value syntax BEFORE any
 * git, filesystem, proof, or network work begins.
 */

import {parseSemver} from './channel-ordering.js';

const CFG = Object.freeze({
  EMPTY: '',
  DASH: '-',
  DOUBLE_DASH: '--',
  EQUALS: '=',
  DEFAULT_REMOTE: 'origin',
  ERR_NAME: 'ReleaseCliError',
  HELP_KEY: 'help',
  GIT_HEAD_KEY: 'git-head',
  SHA_LEN: 40,
  NPM_DEFAULT_HEADING: 'npm',
  NPM_CONFIG_HEADING: 'npm_config_heading',
  NPM_CONFIG_PARSEABLE: 'npm_config_parseable',
  NPM_CONFIG_LONG: 'npm_config_long',
  NPM_CONFIG_ALL: 'npm_config_all',
  NPM_PLAN_SHORTHAND_KEY: 'npm_config_parseable+npm_config_long+npm_config_all',
  NPM_PLAN_FLAG: '--plan',
  NPM_HEAD_FLAG: '--head',
});

const MSG = Object.freeze({
  ARGV_ARRAY: 'argv must be an array',
  BARE_DOUBLE_DASH: 'bare "--" is not allowed',
  PUBLISH_OPTIONS_REQUIRED:
    'publish requires explicit options with authorizeVersion, sha, and bundleDir',
  AUTHORIZE_VERSION_REQUIRED:
    'publish requires --authorize-version naming a valid SemVer 2.0.0 version',
  BUNDLE_DIR_REQUIRED:
    'publish requires --bundle-dir pointing to the verified release candidate bundle',
  REMOTE_REQUIRED: '--remote requires a non-empty remote name',
  JSON_BOOLEAN: 'publish option "json" must be a boolean',
  CHANNEL_VERSION_REQUIRED: 'channel requires --version <semver>',
  STATUS_DOUBLE_DASH_HINT:
    'pass "--" before status flags (e.g. npm run release:preflight -- --offline)',
});

const COMMAND = Object.freeze({
  STATUS: 'status',
  PREPARE: 'prepare',
  PUBLISH: 'publish',
});

const NPM_COMMAND_NAME = Object.freeze({
  VERIFY: 'verify',
  CHANNEL: 'channel',
  PUBLISH: 'publish',
});

const CLI_ERROR_CODE = Object.freeze({
  INVALID_CLI_ARGUMENT: 'INVALID_CLI_ARGUMENT',
  AUTHORIZATION_REFUSED: 'AUTHORIZATION_REFUSED',
  RETIRED_PUBLISH_ENTRY: 'RETIRED_PUBLISH_ENTRY',
});

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/u;

const RETIRED_NPM_PUBLISH_MESSAGE =
  'direct npm publish entry is retired; publish all release channels through the sole ' +
  'explicit full-release entry: node scripts/release-preflight.js publish ' +
  '--authorize-version <version> --sha <40-char-sha> --bundle-dir <dir>';

const PREFLIGHT_USAGE = Object.freeze({
  [COMMAND.STATUS]:
    'usage: node scripts/release-preflight.js [status] [--json] [--offline] [--remote <name>]',
  [COMMAND.PREPARE]:
    'usage: node scripts/release-preflight.js prepare [--live] [--record-proof] [--json] ' +
    '[--stage-dir <dir>] [--run-id <id>] [--artifact-name <name>] [--remote <name>] ' +
    '[--github-output <file>]',
  [COMMAND.PUBLISH]:
    'usage: node scripts/release-preflight.js publish --authorize-version <semver> ' +
    '--sha <40-char-sha> --bundle-dir <dir> [--remote <name>] [--json]',
});

const NPM_PACKAGE_USAGE =
  'usage: node scripts/release-npm-package.js verify [--output <dir>] [--git-head <40-char-sha>] ' +
  '[--receipt-file <file>] | channel --version <semver> ' +
  '(direct publish is retired; use node scripts/release-preflight.js publish)';

const FLAG = Object.freeze({
  HELP: '--help',
  HELP_SHORT: '-h',
  JSON: '--json',
  OFFLINE: '--offline',
  LIVE: '--live',
  RECORD_PROOF: '--record-proof',
  REMOTE: '--remote',
  STAGE_DIR: '--stage-dir',
  BUNDLE_DIR: '--bundle-dir',
  RUN_ID: '--run-id',
  ARTIFACT_NAME: '--artifact-name',
  AUTHORIZE_VERSION: '--authorize-version',
  SHA: '--sha',
  GITHUB_OUTPUT: '--github-output',
  OUTPUT: '--output',
  GIT_HEAD: '--git-head',
  RECEIPT_FILE: '--receipt-file',
  VERSION: '--version',
});

const REFUSED_FLAGS = new Set([
  '--dry-run', '--offline', '--preview', '--plan', '--plan-summary', '--plan-json',
  '--explain', '--list', '--tarball', '--integrity', '--git-head', '--tag', '--otp',
]);

const TRUTHY_ENV_FLAGS = new Set(['true', '1', 'yes', 'on']);
const FALSY_ENV_FLAGS = new Set(['false', '0', 'no', 'off']);

const REFUSED_NPM_CONFIG_FLAGS = Object.freeze([
  Object.freeze(['npm_config_dry_run', '--dry-run']),
  Object.freeze(['npm_config_offline', '--offline']),
  Object.freeze(['npm_config_preview', '--preview']),
  Object.freeze(['npm_config_plan', '--plan']),
  Object.freeze(['npm_config_plan_summary', '--plan-summary']),
  Object.freeze(['npm_config_plan_json', '--plan-json']),
  Object.freeze(['npm_config_explain', '--explain']),
  Object.freeze(['npm_config_list', '--list']),
  Object.freeze(['npm_config_help', '--help']),
  Object.freeze(['npm_config_json', '--json']),
  Object.freeze(['npm_config_live', '--live']),
  Object.freeze(['npm_config_record_proof', '--record-proof']),
]);

const REFUSED_NPM_CONFIG_VALUES = Object.freeze([
  Object.freeze(['npm_config_tarball', '--tarball']),
  Object.freeze(['npm_config_integrity', '--integrity']),
  Object.freeze(['npm_config_tag', '--tag']),
  Object.freeze(['npm_config_otp', '--otp']),
  Object.freeze(['npm_config_git_head', '--git-head']),
  Object.freeze(['npm_config_base', '--base']),
  Object.freeze(['npm_config_head', '--head']),
  Object.freeze(['npm_config_authorize_version', '--authorize-version']),
  Object.freeze(['npm_config_sha', '--sha']),
  Object.freeze(['npm_config_bundle_dir', '--bundle-dir']),
  Object.freeze(['npm_config_remote', '--remote']),
  Object.freeze(['npm_config_stage_dir', '--stage-dir']),
  Object.freeze(['npm_config_run_id', '--run-id']),
  Object.freeze(['npm_config_artifact_name', '--artifact-name']),
  Object.freeze(['npm_config_github_output', '--github-output']),
]);

const REFUSED_RECONCILE_KEYS = new Set([
  'dryRun', 'offline', 'preview', 'plan', 'planSummary', 'planJson', 'explain', 'list',
  'tarball', 'tarballPath', 'integrity', 'help', 'tag', 'otp', 'gitHead',
]);

const PREFLIGHT_SPECS = Object.freeze({
  [COMMAND.STATUS]: Object.freeze({
    booleans: Object.freeze({
      [FLAG.JSON]: 'json',
      [FLAG.OFFLINE]: 'offline',
      [FLAG.HELP]: CFG.HELP_KEY,
      [FLAG.HELP_SHORT]: CFG.HELP_KEY,
    }),
    valued: Object.freeze({
      [FLAG.REMOTE]: 'remote',
    }),
    usage: PREFLIGHT_USAGE[COMMAND.STATUS],
  }),
  [COMMAND.PREPARE]: Object.freeze({
    booleans: Object.freeze({
      [FLAG.LIVE]: 'live',
      [FLAG.RECORD_PROOF]: 'recordProof',
      [FLAG.JSON]: 'json',
      [FLAG.HELP]: CFG.HELP_KEY,
      [FLAG.HELP_SHORT]: CFG.HELP_KEY,
    }),
    valued: Object.freeze({
      [FLAG.STAGE_DIR]: 'stageDir',
      [FLAG.RUN_ID]: 'runId',
      [FLAG.ARTIFACT_NAME]: 'artifactName',
      [FLAG.REMOTE]: 'remote',
      [FLAG.GITHUB_OUTPUT]: 'githubOutput',
    }),
    usage: PREFLIGHT_USAGE[COMMAND.PREPARE],
  }),
  [COMMAND.PUBLISH]: Object.freeze({
    booleans: Object.freeze({
      [FLAG.JSON]: 'json',
      [FLAG.HELP]: CFG.HELP_KEY,
      [FLAG.HELP_SHORT]: CFG.HELP_KEY,
    }),
    valued: Object.freeze({
      [FLAG.AUTHORIZE_VERSION]: 'authorizeVersion',
      [FLAG.SHA]: 'sha',
      [FLAG.BUNDLE_DIR]: 'bundleDir',
      [FLAG.REMOTE]: 'remote',
    }),
    usage: PREFLIGHT_USAGE[COMMAND.PUBLISH],
  }),
});

const NPM_SPECS = Object.freeze({
  [NPM_COMMAND_NAME.VERIFY]: Object.freeze({
    booleans: Object.freeze({
      [FLAG.HELP]: CFG.HELP_KEY,
      [FLAG.HELP_SHORT]: CFG.HELP_KEY,
    }),
    valued: Object.freeze({
      [FLAG.OUTPUT]: 'output',
      [FLAG.GIT_HEAD]: 'git-head',
      [FLAG.RECEIPT_FILE]: 'receipt-file',
    }),
    usage: NPM_PACKAGE_USAGE,
  }),
  [NPM_COMMAND_NAME.CHANNEL]: Object.freeze({
    booleans: Object.freeze({
      [FLAG.HELP]: CFG.HELP_KEY,
      [FLAG.HELP_SHORT]: CFG.HELP_KEY,
    }),
    valued: Object.freeze({
      [FLAG.VERSION]: 'version',
    }),
    usage: NPM_PACKAGE_USAGE,
  }),
});

const ALLOWED_PUBLISH_KEYS = new Set([
  'authorizeVersion', 'sha', 'bundleDir', 'remote', 'json',
]);

const KNOWN_PREFLIGHT_COMMANDS = new Set(Object.values(COMMAND));

class ReleaseCliError extends Error {
  constructor(code, message, {command = null, usage = null} = {}) {
    super(message);
    this.name = CFG.ERR_NAME;
    this.code = code;
    if (command !== null) this.command = command;
    if (usage !== null) this.usage = usage;
  }
}

function failCli(code, message, meta) {
  throw new ReleaseCliError(code, message, meta);
}

function splitOptionToken(token) {
  const eqIndex = token.indexOf(CFG.EQUALS);
  if (eqIndex < 0) return {flag: token, inlineValue: null};
  return {flag: token.slice(0, eqIndex), inlineValue: token.slice(eqIndex + 1)};
}

function assertValidOptionValue(flag, rawValue, meta) {
  if (rawValue === undefined || rawValue === null) {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, `option ${flag} requires a value`, meta);
  }
  const value = String(rawValue);
  if (value.trim().length === 0) {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, `option ${flag} requires a non-empty value`, meta);
  }
  if (value.startsWith(CFG.DASH)) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      `option ${flag} received flag-like value "${value}"`,
      meta,
    );
  }
  return value;
}

function describeDisallowedFlag(flag, commandName) {
  if (REFUSED_FLAGS.has(flag)) {
    return `flag ${flag} is refused on "${commandName}"`;
  }
  return `unknown or disallowed option "${flag}" for "${commandName}"`;
}

function applyBooleanFlag(flag, inlineValue, spec, seen, parsed, meta) {
  if (inlineValue !== null) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      `boolean flag ${flag} does not accept a value`,
      meta,
    );
  }
  const key = spec.booleans[flag];
  if (seen.has(key)) {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, `duplicate option ${flag}`, meta);
  }
  seen.add(key);
  parsed[key] = true;
}

function applyValuedFlag(flag, inlineValue, nextToken, spec, seen, parsed, meta) {
  const key = spec.valued[flag];
  if (seen.has(key)) {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, `duplicate option ${flag}`, meta);
  }
  const consumedNext = inlineValue === null;
  const rawValue = consumedNext ? nextToken : inlineValue;
  seen.add(key);
  parsed[key] = assertValidOptionValue(flag, rawValue, meta);
  return consumedNext;
}

function assertValidFlagToken(token, commandName, meta) {
  if (typeof token !== 'string') {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, `non-string argument for "${commandName}"`, meta);
  }
  if (token === CFG.DOUBLE_DASH) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      `bare "--" is not allowed on "${commandName}"`,
      meta,
    );
  }
  if (!token.startsWith(CFG.DASH) || token === CFG.DASH) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      `unexpected positional argument "${token}" for "${commandName}"`,
      meta,
    );
  }
}

function parseStrictFlags(tokens, spec, commandName) {
  const meta = {command: commandName, usage: spec.usage};
  const seen = new Set();
  const parsed = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    assertValidFlagToken(token, commandName, meta);
    const {flag, inlineValue} = splitOptionToken(token);
    if (Object.hasOwn(spec.booleans, flag)) {
      applyBooleanFlag(flag, inlineValue, spec, seen, parsed, meta);
    } else if (Object.hasOwn(spec.valued, flag)) {
      if (applyValuedFlag(flag, inlineValue, tokens[index + 1], spec, seen, parsed, meta)) {
        index += 1;
      }
    } else {
      failCli(
        CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
        describeDisallowedFlag(flag, commandName),
        meta,
      );
    }
  }
  return parsed;
}

function assertAllowedPublishKeys(options, meta) {
  for (const key of Object.keys(options)) {
    if (options[key] === undefined) continue;
    if (!ALLOWED_PUBLISH_KEYS.has(key)) {
      failCli(
        CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
        `disallowed publish option "${key}"`,
        meta,
      );
    }
  }
}

function assertNonEmptyOptionString(
  value, message, meta, code = CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    failCli(code, message, meta);
  }
  if (value.startsWith(CFG.DASH)) {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, `${message} (received flag-like "${value}")`, meta);
  }
  return value;
}

/**
 * Strictly validate programmatic or CLI options for `publish` BEFORE any git,
 * filesystem, proof, or adapter call.
 * @param {Object} options
 * @return {{authorizeVersion: string, sha: string, bundleDir: string, remote: string, json: boolean}}
 */
function validateAuthorizeVersion(authorizeVersion, meta) {
  if (authorizeVersion === undefined || authorizeVersion === null ||
      authorizeVersion === CFG.EMPTY) {
    failCli(CLI_ERROR_CODE.AUTHORIZATION_REFUSED, MSG.AUTHORIZE_VERSION_REQUIRED, meta);
  }
  if (typeof authorizeVersion !== 'string' || !parseSemver(authorizeVersion)) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      `--authorize-version must be a strict SemVer 2.0.0 version, received "${String(authorizeVersion)}"`,
      meta,
    );
  }
  return authorizeVersion;
}

function isTruthyEnvFlag(value) {
  return typeof value === 'string' && TRUTHY_ENV_FLAGS.has(value.trim().toLowerCase());
}

function isActiveEnvFlag(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && !FALSY_ENV_FLAGS.has(normalized);
}

function isNonEmptyEnvValue(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function buildNormalizedEnvMap(env) {
  const normalized = new Map();
  for (const [key, value] of Object.entries(env)) {
    const lower = key.toLowerCase();
    if (!normalized.has(lower) || isNonEmptyEnvValue(value)) normalized.set(lower, value);
  }
  return normalized;
}

function findDisallowedNpmConfigEntry(env) {
  if (!env || typeof env !== 'object') return null;
  const lowered = buildNormalizedEnvMap(env);
  for (const [key, flag] of REFUSED_NPM_CONFIG_FLAGS) {
    if (isActiveEnvFlag(lowered.get(key))) return {key, flag};
  }
  for (const [key, flag] of REFUSED_NPM_CONFIG_VALUES) {
    if (isNonEmptyEnvValue(lowered.get(key))) return {key, flag};
  }
  if (isTruthyEnvFlag(lowered.get(CFG.NPM_CONFIG_PARSEABLE)) &&
      isTruthyEnvFlag(lowered.get(CFG.NPM_CONFIG_LONG)) &&
      isTruthyEnvFlag(lowered.get(CFG.NPM_CONFIG_ALL))) {
    return {key: CFG.NPM_PLAN_SHORTHAND_KEY, flag: CFG.NPM_PLAN_FLAG};
  }
  const heading = lowered.get(CFG.NPM_CONFIG_HEADING);
  if (isNonEmptyEnvValue(heading) && heading.trim() !== CFG.NPM_DEFAULT_HEADING) {
    return {key: CFG.NPM_CONFIG_HEADING, flag: CFG.NPM_HEAD_FLAG};
  }
  return null;
}

/**
 * Refuse npm-stripped preview, refusal, or override flags propagated via
 * `npm_config_*` env vars on mutating release commands.
 * @param {string} commandName
 * @param {Object} [env]
 */
function assertMutatingCommandEnvAllowed(commandName, env = process.env) {
  const disallowed = findDisallowedNpmConfigEntry(env);
  if (!disallowed) return;
  const meta = {command: commandName, usage: PREFLIGHT_USAGE[commandName] || null};
  failCli(
    CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
    `${disallowed.key} (${disallowed.flag}) is refused on mutating command "${commandName}"`,
    meta,
  );
}

/**
 * Refuse pre-separator flags swallowed by npm into `npm_config_*` when running
 * pinned `npm run release:preflight` (`status`).
 * @param {Object} [env]
 */
function assertPreflightStatusEnvAllowed(env = process.env) {
  const disallowed = findDisallowedNpmConfigEntry(env);
  if (!disallowed) return;
  failCli(
    CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
    `${disallowed.key} (${disallowed.flag}) was captured by npm before "--" on "status"; ` +
      MSG.STATUS_DOUBLE_DASH_HINT,
    {command: COMMAND.STATUS, usage: PREFLIGHT_USAGE[COMMAND.STATUS]},
  );
}

/**
 * Reject refusal/legacy option keys or mutating npm_config env flags passed
 * directly to `reconcileReleasePublication`.
 * @param {Object} options
 * @param {Object} [env]
 */
function assertReconcileOptionsSafe(options, env = process.env) {
  const meta = {command: COMMAND.PUBLISH, usage: PREFLIGHT_USAGE[COMMAND.PUBLISH]};
  assertMutatingCommandEnvAllowed(COMMAND.PUBLISH, env);
  if (!options || typeof options !== 'object' || Array.isArray(options)) return;
  for (const key of Object.keys(options)) {
    if (options[key] !== undefined && REFUSED_RECONCILE_KEYS.has(key)) {
      failCli(
        CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
        `disallowed refusal or legacy option "${key}" passed to release publication`,
        meta,
      );
    }
  }
}

function validatePublishCommandOptions(options, env = process.env) {
  const meta = {command: COMMAND.PUBLISH, usage: PREFLIGHT_USAGE[COMMAND.PUBLISH]};
  assertMutatingCommandEnvAllowed(COMMAND.PUBLISH, env);
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    failCli(CLI_ERROR_CODE.AUTHORIZATION_REFUSED, MSG.PUBLISH_OPTIONS_REQUIRED, meta);
  }
  assertAllowedPublishKeys(options, meta);
  const authorizeVersion = validateAuthorizeVersion(options.authorizeVersion, meta);
  if (typeof options.sha !== 'string' || !FULL_SHA_PATTERN.test(options.sha)) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      `publish requires --sha naming the full ${CFG.SHA_LEN}-character lowercase commit SHA`,
      meta,
    );
  }
  const bundleDir = assertNonEmptyOptionString(options.bundleDir, MSG.BUNDLE_DIR_REQUIRED, meta);
  const remote = options.remote === undefined || options.remote === null ?
    CFG.DEFAULT_REMOTE :
    assertNonEmptyOptionString(options.remote, MSG.REMOTE_REQUIRED, meta);
  if (options.json !== undefined && typeof options.json !== 'boolean') {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, MSG.JSON_BOOLEAN, meta);
  }
  return {authorizeVersion, sha: options.sha, bundleDir, remote, json: options.json === true};
}

function resolvePreflightSubcommand(argv) {
  if (!Array.isArray(argv)) {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, MSG.ARGV_ARRAY);
  }
  if (argv.length === 0) return {command: COMMAND.STATUS, tokens: []};
  const first = argv[0];
  if (KNOWN_PREFLIGHT_COMMANDS.has(first)) {
    return {command: first, tokens: argv.slice(1)};
  }
  if (first === CFG.DOUBLE_DASH) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      MSG.BARE_DOUBLE_DASH,
      {usage: PREFLIGHT_USAGE[COMMAND.STATUS]},
    );
  }
  if (typeof first === 'string' && first.startsWith(CFG.DASH) && first !== CFG.DASH) {
    return {command: COMMAND.STATUS, tokens: argv};
  }
  failCli(
    CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
    `unknown subcommand "${String(first)}"; expected status, prepare, or publish`,
    {usage: PREFLIGHT_USAGE[COMMAND.STATUS]},
  );
}

function finalizePreflightOptions(command, parsed, env = process.env) {
  if (command === COMMAND.STATUS) {
    return {
      json: Boolean(parsed.json),
      remote: parsed.remote || CFG.DEFAULT_REMOTE,
      offline: Boolean(parsed.offline),
    };
  }
  if (command === COMMAND.PREPARE) {
    return {
      json: Boolean(parsed.json),
      live: Boolean(parsed.live),
      recordProof: Boolean(parsed.recordProof),
      stageDir: parsed.stageDir || null,
      runId: parsed.runId || null,
      artifactName: parsed.artifactName || null,
      remote: parsed.remote || CFG.DEFAULT_REMOTE,
      githubOutput: parsed.githubOutput || null,
    };
  }
  return validatePublishCommandOptions(parsed, env);
}

/**
 * Parse and strictly validate CLI arguments for `scripts/release-preflight.js`.
 * @param {string[]} argv
 * @param {Object} [env]
 * @return {{command: string, help: boolean, usage: string, options: Object}}
 */
function parsePreflightCommand(argv, env = process.env) {
  const {command, tokens} = resolvePreflightSubcommand(argv);
  const spec = PREFLIGHT_SPECS[command];
  const parsed = parseStrictFlags(tokens, spec, command);
  if (parsed.help) {
    return {command, help: true, usage: spec.usage, options: {help: true}};
  }
  return {
    command,
    help: false,
    usage: spec.usage,
    options: finalizePreflightOptions(command, parsed, env),
  };
}

/**
 * Parse and strictly validate `status`-mode flags for `scripts/release-preflight.js`.
 * @param {string[]} argv
 * @return {{json: boolean, remote: string, offline: boolean}}
 */
function parsePreflightStatusArguments(argv) {
  if (!Array.isArray(argv)) {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, MSG.ARGV_ARRAY);
  }
  const spec = PREFLIGHT_SPECS[COMMAND.STATUS];
  const parsed = parseStrictFlags(argv, spec, COMMAND.STATUS);
  return {
    json: Boolean(parsed.json),
    remote: parsed.remote || CFG.DEFAULT_REMOTE,
    offline: Boolean(parsed.offline),
  };
}

/**
 * Parse and strictly validate CLI arguments for `scripts/release-npm-package.js`.
 * Unconditionally refuses `publish` before reading any flags or performing work.
 * @param {string[]} argv
 * @return {{command: string|null, help: boolean, usage: string, options: Object}}
 */
function validateNpmSubcommandOptions(command, parsed, spec) {
  if (command === NPM_COMMAND_NAME.VERIFY && parsed[CFG.GIT_HEAD_KEY] !== undefined &&
      !FULL_SHA_PATTERN.test(parsed[CFG.GIT_HEAD_KEY])) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      `--git-head must be a full ${CFG.SHA_LEN}-character lowercase commit SHA`,
      {command, usage: spec.usage},
    );
  }
  if (command === NPM_COMMAND_NAME.CHANNEL && !parsed.version) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      MSG.CHANNEL_VERSION_REQUIRED,
      {command, usage: spec.usage},
    );
  }
}

function parseNpmPackageCli(argv) {
  if (!Array.isArray(argv)) {
    failCli(CLI_ERROR_CODE.INVALID_CLI_ARGUMENT, MSG.ARGV_ARRAY);
  }
  if (argv.length === 0) {
    return {command: NPM_COMMAND_NAME.VERIFY, help: false, usage: NPM_PACKAGE_USAGE, options: {}};
  }
  const [first, ...rest] = argv;
  if (first === FLAG.HELP || first === FLAG.HELP_SHORT) {
    if (rest.length > 0) {
      failCli(
        CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
        `unexpected argument "${rest[0]}" after ${first}`,
        {usage: NPM_PACKAGE_USAGE},
      );
    }
    return {command: null, help: true, usage: NPM_PACKAGE_USAGE, options: {help: true}};
  }
  if (first === NPM_COMMAND_NAME.PUBLISH) {
    failCli(
      CLI_ERROR_CODE.RETIRED_PUBLISH_ENTRY,
      RETIRED_NPM_PUBLISH_MESSAGE,
      {command: NPM_COMMAND_NAME.PUBLISH, usage: PREFLIGHT_USAGE[COMMAND.PUBLISH]},
    );
  }
  if (!Object.hasOwn(NPM_SPECS, first)) {
    failCli(
      CLI_ERROR_CODE.INVALID_CLI_ARGUMENT,
      `unknown command "${String(first)}"; expected verify or channel (publish is retired)`,
      {usage: NPM_PACKAGE_USAGE},
    );
  }
  const spec = NPM_SPECS[first];
  const parsed = parseStrictFlags(rest, spec, first);
  if (parsed.help) {
    return {command: first, help: true, usage: spec.usage, options: {help: true}};
  }
  validateNpmSubcommandOptions(first, parsed, spec);
  return {command: first, help: false, usage: spec.usage, options: parsed};
}

export {
  CLI_ERROR_CODE,
  COMMAND,
  NPM_COMMAND_NAME,
  NPM_PACKAGE_USAGE,
  PREFLIGHT_USAGE,
  RETIRED_NPM_PUBLISH_MESSAGE,
  ReleaseCliError,
  assertMutatingCommandEnvAllowed,
  assertPreflightStatusEnvAllowed,
  assertReconcileOptionsSafe,
  parseNpmPackageCli,
  parsePreflightCommand,
  parsePreflightStatusArguments,
  validatePublishCommandOptions,
};
