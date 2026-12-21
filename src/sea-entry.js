#!/usr/bin/env node
/**
 * Single Executable Application Entry Point
 *
 * This entry point handles version/help flags before loading the main module,
 * allowing the SEA to respond to basic commands without requiring native modules.
 */

import {assertSupportedNodeRuntime} from './boot/node-runtime-support.js';
import {
  ENTRYPOINT_TEXT,
  ENTRYPOINT_VERSION,
  ENTRYPOINT_FLAG,
} from './constants/entrypoint.js';
import {runServiceCommand} from './cli/service-command-router.js';

const LOCAL_STR_OPTIONS = 'Options:';
const LOCAL_STR_ENVIRONMENT_VARIABLES = 'Environment Variables:';
const LOCAL_STR_ERR_UNKNOWN_BUILTIN_MODULE = 'ERR_UNKNOWN_BUILTIN_MODULE';
const SERVICE_COMMAND_NAME = 'service';
const SERVICE_HELP_FLAGS = Object.freeze(new Set([
  ENTRYPOINT_FLAG.HELP_LONG,
  ENTRYPOINT_FLAG.HELP_SHORT,
]));
const SERVICE_HELP_MAX_ARGS = 2;

const VERSION = ENTRYPOINT_VERSION;

/**
 * Check for version flag.
 * @return {boolean} True if version was printed
 */
function checkVersionFlag(args) {
  if (args.includes(ENTRYPOINT_FLAG.VERSION_LONG) || args.includes(ENTRYPOINT_FLAG.VERSION_SHORT)) {
    console.log(ENTRYPOINT_TEXT.versionLine(VERSION));
    return true;
  }
  if (args.includes(ENTRYPOINT_FLAG.HELP_LONG) || args.includes(ENTRYPOINT_FLAG.HELP_SHORT)) {
    console.log(ENTRYPOINT_TEXT.headerLine(VERSION));
    console.log('');
    console.log(ENTRYPOINT_TEXT.USAGE_LINE);
    console.log('');
    console.log(LOCAL_STR_OPTIONS);
    for (const line of ENTRYPOINT_TEXT.OPTIONS_LINES) {
      console.log(line);
    }
    console.log('');
    console.log(LOCAL_STR_ENVIRONMENT_VARIABLES);
    for (const line of ENTRYPOINT_TEXT.ENVIRONMENT_LINES) {
      console.log(line);
    }
    return true;
  }
  return false;
}

function isServiceHelpRequest(serviceArgs) {
  if (serviceArgs.length === 0) return true;
  if (serviceArgs.length > SERVICE_HELP_MAX_ARGS) return false;
  return SERVICE_HELP_FLAGS.has(serviceArgs[serviceArgs.length - 1]);
}

function requireSupportedNodeOrExit() {
  try {
    assertSupportedNodeRuntime();
  } catch (error) {
    console.error(`${ENTRYPOINT_TEXT.FATAL_ERROR_PREFIX}`, error);
    process.exit(1);
  }
}

const entrypointArgs = process.argv.slice(2);
const isServiceCommand = entrypointArgs[0] === SERVICE_COMMAND_NAME;

if (isServiceCommand) {
  const serviceArgs = entrypointArgs.slice(1);
  if (!isServiceHelpRequest(serviceArgs)) {
    requireSupportedNodeOrExit();
  }
  runServiceCommand(serviceArgs).then(
    (exitCode) => process.exit(exitCode),
    (error) => {
      console.error(`${ENTRYPOINT_TEXT.FATAL_ERROR_PREFIX}`, error);
      process.exit(1);
    },
  );
} else if (checkVersionFlag(entrypointArgs)) {
  process.exit(0);
} else {
  requireSupportedNodeOrExit();
  // Load the main module (this will fail if native modules are not available).
  // The specifier must be a string LITERAL: esbuild only statically resolves and
  // bundles literal dynamic imports. With a const-variable specifier the import
  // was left as a runtime lookup that resolved ./index.js against the process
  // cwd, so the SEA binary could never boot the real system (ERR_MODULE_NOT_FOUND).
  import('./index.js').catch((err) => {
    if (err.code === LOCAL_STR_ERR_UNKNOWN_BUILTIN_MODULE) {
      console.error(ENTRYPOINT_TEXT.SEA_NATIVE_ERROR);
      console.error('');
      for (const line of ENTRYPOINT_TEXT.SEA_NATIVE_HELP) {
        console.error(line);
      }
      console.error('');
      for (const line of ENTRYPOINT_TEXT.SEA_RUN_INSTRUCTIONS) {
        console.error(line);
      }
      process.exit(1);
    }
    console.error(`${ENTRYPOINT_TEXT.FATAL_ERROR_PREFIX}`, err);
    process.exit(1);
  });
}
