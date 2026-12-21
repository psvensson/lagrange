#!/usr/bin/env node
/**
 * Lagrange Admin CLI - Terminal-based administration tool for the distributed database
 * Entry point for the CLI application
 */

import {assertSupportedNodeRuntime} from '../../boot/node-runtime-support.js';
import {CLI_FLAG} from '../cli-constants.js';
import {AdminCLI} from '../index.js';

const LOCAL_STR_FATAL_ERROR = 'Fatal error:';
const HELP_OR_VERSION_FLAGS = Object.freeze(new Set([
  CLI_FLAG.HELP,
  CLI_FLAG.HELP_SHORT,
  CLI_FLAG.VERSION,
  CLI_FLAG.VERSION_SHORT,
]));

const cliArgs = process.argv.slice(2);
const isHelpOrVersion = cliArgs.some((arg) => HELP_OR_VERSION_FLAGS.has(arg));

if (!isHelpOrVersion) {
  try {
    assertSupportedNodeRuntime();
  } catch (err) {
    console.error(LOCAL_STR_FATAL_ERROR, err.message);
    process.exit(1);
  }
}

const cli = new AdminCLI();
cli.start(cliArgs).catch((err) => {
  console.error(LOCAL_STR_FATAL_ERROR, err.message);
  process.exit(1);
});
