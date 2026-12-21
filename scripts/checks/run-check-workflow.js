#!/usr/bin/env node
// Strict two-phase wrapper for `npm run check` (`developer`) and
// `npm run check:daily` (`daily`).
//
// Validates every CLI argument and resolves ONE shared proof base BEFORE
// Phase 1 (`scripts/check-fast-static.js`) begins, so misspelled preview flags,
// mixed preview/execution flags, invalid arguments, or an unresolvable base
// fail closed immediately with exit 1, zero static work, zero worker spawns,
// and zero proof-scope writes.

import {spawnSync} from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {isDirectExecution} from '../entrypoint-identity.js';
import {
  formatCheckWorkflowHelp,
  parseCheckWorkflowArgs,
} from './change-selection-cli.js';
import {CHECK_BASE_ENV} from './change-selection-constants.js';
import {
  resolvedCheckBaseCommit,
  resolvedCheckRange,
} from './changed-paths.js';

const arraySlice = Function.call.bind(Array.prototype.slice);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', '..',
);
const NEWLINE = '\n';
const ERROR_PREFIX = 'error: ';
const BASE_FLAG = '--base';
const STDIO_INHERIT = 'inherit';
const EXIT_SUCCESS = 0;
const EXIT_FAILURE = 1;
const ARGV_OFFSET = 2;
const FIRST_ARG_INDEX = 0;
const REST_ARG_INDEX = 1;

const WORKFLOW_DEVELOPER_MODE = 'developer';
const WORKFLOW_DAILY_MODE = 'daily';
const NPM_CONFIG_DRY_RUN_ENV = 'npm_config_dry_run';
const TRUTHY_ENV_FLAGS = Object.freeze(['true', '1', 'yes', 'on']);
const arrayIncludes = Function.call.bind(Array.prototype.includes);
const stringToLowerCase = Function.call.bind(String.prototype.toLowerCase);
const stringTrim = Function.call.bind(String.prototype.trim);

const DRY_RUN_ENV_HINT = Object.freeze({
  [WORKFLOW_DEVELOPER_MODE]: 'npm test -- --explain (or npm run test:plan for daily gate preview)',
  [WORKFLOW_DAILY_MODE]: 'npm run test:plan (or npm run test:plan:json)',
});

const DEFAULT_PHASE_SCRIPTS = Object.freeze({
  fastStatic: 'scripts/check-fast-static.js',
  [WORKFLOW_DEVELOPER_MODE]: 'scripts/select-change-tests.js',
  [WORKFLOW_DAILY_MODE]: 'scripts/checks/push-gate-change-proof.js',
});

function isTruthyEnvFlag(value) {
  return typeof value === 'string' &&
    arrayIncludes(TRUTHY_ENV_FLAGS, stringToLowerCase(stringTrim(value)));
}

function defaultResolveBase({explicitBase, env, workflowRoot}) {
  try {
    const range = resolvedCheckRange(explicitBase, env, workflowRoot);
    if (!range.base) {
      return {
        ok: true,
        base: null,
        explicit: explicitBase !== null,
        source: range.source,
      };
    }
    const commit = resolvedCheckBaseCommit(explicitBase, env, workflowRoot);
    return {
      ok: true,
      base: commit,
      explicit: explicitBase !== null,
      source: range.source,
    };
  } catch (error) {
    return {
      ok: false,
      error: `${ERROR_PREFIX}${error.message}`,
    };
  }
}

function buildChildEnv(env, resolvedBase) {
  if (!resolvedBase) return {...env};
  return {...env, [CHECK_BASE_ENV]: resolvedBase};
}

function runPhase({execPath, scriptPath, phaseArgs, workflowRoot, childEnv, spawn, writeErr}) {
  const result = spawn(execPath, [scriptPath, ...phaseArgs], {
    cwd: workflowRoot,
    env: childEnv,
    stdio: STDIO_INHERIT,
  });
  if (result?.error) {
    writeErr(`${ERROR_PREFIX}${result.error.message}${NEWLINE}`);
    return EXIT_FAILURE;
  }
  return typeof result?.status === 'number' ? result.status : EXIT_FAILURE;
}

/**
 * Validate wrapper CLI arguments, resolve one shared base commit, and execute
 * Phase 1 (fast static) followed by Phase 2 (developer selector or daily gate).
 * @param {string[]} argv CLI arguments starting with workflow mode (`developer` | `daily`)
 * @param {Object} [options] injectable runtime dependencies for deterministic tests
 * @return {number} process exit status
 */
export function runCheckWorkflow(argv = [], options = {}) {
  const workflowRoot = options.root ?? REPO_ROOT;
  const env = options.env ?? process.env;
  const spawn = options.spawn ?? spawnSync;
  const resolveBase = options.resolveBase ?? defaultResolveBase;
  const execPath = options.execPath ?? process.execPath;
  const scripts = {...DEFAULT_PHASE_SCRIPTS, ...(options.scripts ?? {})};
  const writeOut = options.writeOut ?? ((text) => process.stdout.write(text));
  const writeErr = options.writeErr ?? ((text) => process.stderr.write(text));

  const mode = argv[FIRST_ARG_INDEX];
  const rest = arraySlice(argv, REST_ARG_INDEX);
  const invocation = parseCheckWorkflowArgs(mode, rest);
  if (!invocation.ok) {
    writeErr(`${invocation.error}${NEWLINE}`);
    return EXIT_FAILURE;
  }
  if (invocation.help) {
    writeOut(formatCheckWorkflowHelp(invocation.mode));
    return EXIT_SUCCESS;
  }
  if (isTruthyEnvFlag(env?.[NPM_CONFIG_DRY_RUN_ENV])) {
    const hint = DRY_RUN_ENV_HINT[invocation.mode] ?? DRY_RUN_ENV_HINT[WORKFLOW_DAILY_MODE];
    writeErr(
      `${ERROR_PREFIX}npm_config_dry_run (--dry-run) is refused on two-phase execution ` +
      `wrapper; for read-only previews use: ${hint}${NEWLINE}`,
    );
    return EXIT_FAILURE;
  }

  const resolved = resolveBase({
    explicitBase: invocation.base,
    env,
    workflowRoot,
  });
  if (!resolved.ok) {
    writeErr(`${resolved.error}${NEWLINE}`);
    return EXIT_FAILURE;
  }

  const phaseArgs = resolved.explicit && resolved.base ? [BASE_FLAG, resolved.base] : [];
  const childEnv = buildChildEnv(env, resolved.base);

  const phase1Status = runPhase({
    execPath,
    scriptPath: scripts.fastStatic,
    phaseArgs,
    workflowRoot,
    childEnv,
    spawn,
    writeErr,
  });
  if (phase1Status !== EXIT_SUCCESS) return phase1Status;

  return runPhase({
    execPath,
    scriptPath: scripts[invocation.mode],
    phaseArgs,
    workflowRoot,
    childEnv,
    spawn,
    writeErr,
  });
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  process.exitCode = runCheckWorkflow(arraySlice(process.argv, ARGV_OFFSET));
}
