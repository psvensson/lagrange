/**
 * Unified release CLI (`status` [default], `prepare`, `publish`).
 *
 *   node scripts/release-preflight.js [status] [--json] [--remote <name>] [--offline]
 *   node scripts/release-preflight.js prepare [--stage-dir <dir>] [--run-id <id>] [--artifact-name <name>] [--remote <name>] [--live] [--record-proof] [--github-output <file>] [--json]
 *   node scripts/release-preflight.js publish --authorize-version <semver> --sha <40-char-sha> --bundle-dir <dir> [--remote <name>] [--json]
 */

import path from 'node:path';

import {prepareCandidateBundle} from './release/candidate-bundle.js';
import {
  createLiveArtifactStore,
  createLiveDockerAdapter,
  createLiveGitHubAdapter,
  createLiveNpmAdapter,
  createLivePublishAdapters,
  createLiveReceiptStore,
  createLiveReleaseTagsAdapter,
  readNpmRegistryMetadata,
  runLivePublishabilityChecks,
} from './release/live-adapters.js';
import {
  BUNDLE_AVAILABILITY,
  CHECK,
  CLI_ERROR_CODE,
  COMMAND,
  NPM_AVAILABILITY,
  PRE_TAG_ORDERING_SCOPE,
  ReleaseCliError,
  defaultNpmVersionChecker as defaultNpmVersionCheckerCore,
  evaluateReleasePreflight as evaluateReleasePreflightCore,
  gatherReleaseFacts as gatherReleaseFactsCore,
  parseArguments,
  parseCommand,
  renderPreflight,
  runCli as runCliCore,
  runPrepareCommand as runPrepareCommandCore,
  runPublishCommand as runPublishCommandCore,
  runReleasePreflight as runReleasePreflightCore,
} from './release/preflight-core.js';

const CFG = Object.freeze({
  ARGV_OFFSET: 2,
  EXIT_BLOCKED: 1,
  NL: '\n',
});

const REQUIRED_PREFLIGHT_CHECKS = Object.freeze([
  'candidate_bundle_available_and_verified',
]);

const PRODUCTION_DEPS = Object.freeze({
  prepareCandidateBundle,
  createLiveArtifactStore,
  createLivePublishAdapters,
  readNpmMetadata: readNpmRegistryMetadata,
  runLivePublishabilityChecks,
  requiredChecks: REQUIRED_PREFLIGHT_CHECKS,
});

function defaultNpmVersionChecker(options = {}) {
  return defaultNpmVersionCheckerCore({readNpmMetadata: readNpmRegistryMetadata, ...options});
}

function evaluateReleasePreflight(facts, options = {}) {
  return evaluateReleasePreflightCore(
    facts, {requiredChecks: REQUIRED_PREFLIGHT_CHECKS, ...options},
  );
}

function gatherReleaseFacts(options = {}) {
  return gatherReleaseFactsCore({readNpmMetadata: readNpmRegistryMetadata, ...options});
}

function runReleasePreflight(options = {}) {
  return runReleasePreflightCore({...PRODUCTION_DEPS, ...options});
}

function runPrepareCommand(options, deps = {}) {
  return runPrepareCommandCore(options, {...PRODUCTION_DEPS, ...deps});
}

function runPublishCommand(options, deps = {}) {
  return runPublishCommandCore(options, {...PRODUCTION_DEPS, ...deps});
}

function runCli(argv, deps = {}) {
  return runCliCore(argv, {...PRODUCTION_DEPS, ...deps});
}

async function main(argv, deps = {}) {
  return (await runCli(argv, deps)).exitCode;
}

const isMainModule = process.argv[1] &&
  import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;

if (isMainModule) {
  main(process.argv.slice(CFG.ARGV_OFFSET)).then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${error.message}${CFG.NL}`);
    process.exitCode = CFG.EXIT_BLOCKED;
  });
}

export {
  BUNDLE_AVAILABILITY, CHECK, CLI_ERROR_CODE, COMMAND, NPM_AVAILABILITY,
  PRE_TAG_ORDERING_SCOPE, ReleaseCliError,
  createLiveArtifactStore, createLiveDockerAdapter, createLiveGitHubAdapter,
  createLiveNpmAdapter, createLivePublishAdapters, createLiveReceiptStore,
  createLiveReleaseTagsAdapter, defaultNpmVersionChecker, evaluateReleasePreflight,
  gatherReleaseFacts, main, parseArguments, parseCommand, readNpmRegistryMetadata,
  renderPreflight, runCli, runLivePublishabilityChecks, runPrepareCommand, runPublishCommand,
  runReleasePreflight,
};
