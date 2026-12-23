#!/usr/bin/env node

// Fleet-only landing & pre-commit checks for `solve land` and the pre-commit hook.
// Materializes the staged index as an ephemeral commit (`git commit-tree $(git write-tree) -p HEAD`)
// anchored only by a temporary ref cleaned up in `finally` (zero repo history mutation),
// executes heavy checks on eligible Harnessd fleet workers via `runFleetJob`, and relays
// verified generated metadata outputs via `fleet-artifact-relay.js`.

import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';

import {resolvedCheckBaseCommit} from '../checks/changed-paths.js';
import {spawnGit} from '../checks/git-invocation.js';
import {gitProcessEnvironment} from '../checks/git-process-environment.js';
import {
  IMPORT_GRAPH_PATH,
  IMPORT_GRAPH_SEAL_PATH,
} from '../checks/impact-proof-cone-constants.js';
import {PRIMARY_CLASS_MANIFEST_PATH} from '../checks/test-primary-classification-constants.js';
import {RESOURCE_CLASS_MANIFEST_PATH} from '../checks/test-resource-classification-constants.js';
import {SUBSYSTEM_MANIFEST_PATH} from '../checks/test-subsystem-classification-constants.js';
import {isDirectExecution} from '../entrypoint-identity.js';
import {sha256Hex} from './fleet-accounting.js';
import {
  buildExpectedArtifactsSpec,
  promoteStagedArtifacts,
  stageAndVerifyRelayedArtifacts,
} from './fleet-artifact-relay.js';
import {
  FLEET_REFUSAL_CODE,
  FleetOnlyRefusalError,
  formatOutstandingObligations,
} from './fleet-policy.js';
import {runFleetJobWithBusyReroute} from './fleet-busy-reroute.js';
import {prepareFleetSession, runFleetJob} from './fleet-job-runner.js';
import {selectPreferredWorker} from './placement-batches.js';

const THIS_SCRIPT = fileURLToPath(import.meta.url);
const UTF8 = 'utf8';
const BASE64 = 'base64';
const NEWLINE = '\n';
const NUL = '\0';
const TAB = '\t';
const SPACE = ' ';
const SEMI_JOIN = '; ';
const COMMA_JOIN = ', ';
const EMPTY = '';
const SHA40_RE = /^[0-9a-f]{40}$/u;
const EPHEMERAL_REF_PREFIX = 'refs/lagrange-placement/ephemeral-land-';
const EPHEMERAL_COMMIT_MSG = 'ephemeral fleet landing check';
const UUID_PREFIX_LEN = 8;
const TIMEOUT_SECONDS = 600;
const SYNC_TIMEOUT_MS = 10 * 60 * 1000;
const SPAWN_MAX_BUFFER = 64 * 1024 * 1024;
const EXIT_USAGE = 2;
const DIR_MODE_PRIVATE = 0o700;
const COMPLETE_STATE = 'COMPLETE';
const REMOTE_PATCH_PATH = '/var/tmp/lagrange-integration-metadata.patch';
const REMOTE_GRAPH_PATH = '/var/tmp/lagrange-integration-import-graph.json';
const TMP_RELAY_PREFIX = 'lagrange-fleet-land-relay-';
const PATCH_FILE_NAME = 'integration-metadata.patch';
const GRAPH_FILE_NAME = 'integration-import-graph.json';
const GIT_INDEX_ENV = 'GIT_INDEX_FILE';
const COMPLEXITY_CMD_ID = 'complexity-scoped';
const IMPORT_GRAPH_PROBLEM_PREFIX = 'land: canonical import-graph verification failed: ';
const SOURCE_INDEX_PREFIX = 'src/';
const SOURCE_INDEX_SUFFIX = '/INDEX.md';
const SOURCE_INDEX_ROOT = 'src/INDEX.md';
const SOURCE_INDEX_PATHSPEC = ':(glob)src/**/INDEX.md';
const JS_FILE_RE = /\.(?:js|mjs|cjs)$/u;
const CODE_JS_RE = /^(?:src|scripts)\//u;
const DOC_FILE_RE = /^(?:docs\/.*\.md|examples\/.*)$/u;

const MODE_FLAG = Object.freeze({
  PRE_COMMIT: '--staged-checks',
  VERIFY_IMPORT_GRAPH: '--verify-import-graph',
  REFRESH_METADATA: '--refresh-integration-metadata',
});

const STAGE = Object.freeze({
  PRE_COMMIT: 'fleet-staged-checks',
  VERIFY_IMPORT_GRAPH: 'fleet-verify-import-graph',
  REFRESH_METADATA: 'fleet-refresh-integration-metadata',
});

const CMD_ID = Object.freeze({
  FILE_SIZE: 'file-size-no-regression',
  HOT_PATH: 'hot-path-diagnostics',
  ESLINT: 'eslint',
  LITERALS: 'guideline-literals',
  DECISION: 'guideline-decision-boundaries',
  INTRINSICS: 'guideline-ambient-intrinsics',
  SILENT_CATCH: 'guideline-silent-catch',
  NAVIGABILITY: 'guideline-navigability',
  DOC_HYPHENS: 'doc-ascii-hyphens',
});

const MSG = Object.freeze({
  EPHEMERAL_COMMIT_FAIL: 'cannot materialize ephemeral commit from staged index',
  PRE_COMMIT_JOB_FAIL: 'staged-checks fleet job failed',
  NO_WORKER_PRE_COMMIT: 'no eligible fleet worker available for staged checks',
  NO_WORKER_REFRESH: 'no eligible worker for metadata refresh',
  REFRESH_MISSING_OUTPUTS: 'fleet integration metadata refresh did not relay required outputs',
});

const EXEC = Object.freeze({
  NODE: 'node',
  NPM: 'npm',
  SHELL: '/bin/sh',
  SHELL_C: '-c',
  NPM_RUN: 'run',
  NPM_SILENT: '-s',
  BASE_FLAG: '--base',
  PARENT_REV: 'HEAD~1',
  NO_WARN_IGNORED: '--no-warn-ignored',
  SCOPED_FLAG: '--scoped',
  ESLINT_BIN: 'node_modules/eslint/bin/eslint.js',
  FILE_SIZE_SCRIPT: 'scripts/check-file-size-thresholds.js',
  HOT_PATH_SCRIPT: 'audit:guideline:hot-path-diagnostics',
  LITERALS_SCRIPT: 'scripts/check-guideline-literals.js',
  DECISION_SCRIPT: 'scripts/check-guideline-decision-boundaries.js',
  INTRINSICS_SCRIPT: 'scripts/check-guideline-ambient-intrinsics.js',
  SILENT_CATCH_SCRIPT: 'scripts/check-guideline-silent-catch.js',
  NAVIGABILITY_SCRIPT: 'scripts/check-guideline-navigability.js',
  COMPLEXITY_SCRIPT: 'scripts/check-complexity.js',
  DOC_HYPHENS_SCRIPT: 'scripts/checks/check-doc-ascii-hyphens.js',
  IMPORT_GRAPH_PRODUCER: 'scripts/generate-global-owner-debt-inventory.js',
  VERIFY_IMPORT_GRAPH_FLAG: '--verify-import-graph',
});

const GENERATED_TRACKED_PATHS = Object.freeze([
  PRIMARY_CLASS_MANIFEST_PATH,
  RESOURCE_CLASS_MANIFEST_PATH,
  SUBSYSTEM_MANIFEST_PATH,
  IMPORT_GRAPH_SEAL_PATH,
]);
const ALLOWED_GENERATED_SET = Object.freeze(new Set(GENERATED_TRACKED_PATHS));

const GIT_CMD = Object.freeze({
  WRITE_TREE: Object.freeze(['write-tree']),
  HEAD_COMMIT: Object.freeze(['rev-parse', '--verify', 'HEAD^{commit}']),
  COMMIT_TREE: 'commit-tree',
  PARENT_FLAG: '-p',
  MSG_FLAG: '-m',
  UPDATE_REF: 'update-ref',
  DELETE_FLAG: '-d',
  STAGED_ACMR: Object.freeze(['diff', '--cached', '--name-only', '-z', '--diff-filter=ACMR']),
  APPLY_INDEX: Object.freeze(['apply', '--index', '--whitespace=nowarn', '-']),
  APPLY_STAT: Object.freeze(['apply', '--numstat', '-']),
});

const METADATA_REFRESH_WORKER_SCRIPT = [
  'set -eu',
  'npm run -s test:metadata:refresh',
  'npm run -s generate:source-owner-index',
  `git add -N -- '${SOURCE_INDEX_PATHSPEC}'`,
  `git diff --binary --full-index HEAD -- ${GENERATED_TRACKED_PATHS.join(SPACE)} ` +
    `'${SOURCE_INDEX_PATHSPEC}' > '${REMOTE_PATCH_PATH}'`,
  `cp '${IMPORT_GRAPH_PATH}' '${REMOTE_GRAPH_PATH}'`,
  'git reset --quiet HEAD',
  'git checkout -- .',
  'git clean -fd -- src test/shards',
].join(NEWLINE);

function gitEnvPreservingIndex(env = process.env) {
  const clean = gitProcessEnvironment(env);
  if (typeof env?.[GIT_INDEX_ENV] === 'string' && env[GIT_INDEX_ENV].length > 0) {
    clean[GIT_INDEX_ENV] = env[GIT_INDEX_ENV];
  }
  return clean;
}

function runGitChecked(root, args, env, input = undefined) {
  const res = spawnGit(args, {
    cwd: root,
    env,
    encoding: UTF8,
    ...(input !== undefined ? {input} : {}),
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `git ${args.join(SPACE)} failed: ${String(res.stderr || res.stdout || EMPTY).trim()}`,
    );
  }
  return String(res.stdout || EMPTY);
}

function materializeEphemeralIndexCommit(root, env = process.env) {
  const gitEnv = gitEnvPreservingIndex(env);
  const treeSha = runGitChecked(root, [...GIT_CMD.WRITE_TREE], gitEnv).trim();
  const parentHead = runGitChecked(root, [...GIT_CMD.HEAD_COMMIT], gitEnv).trim();
  if (!SHA40_RE.test(treeSha) || !SHA40_RE.test(parentHead)) {
    throw new Error(MSG.EPHEMERAL_COMMIT_FAIL);
  }
  const sha = runGitChecked(root, [
    GIT_CMD.COMMIT_TREE, treeSha, GIT_CMD.PARENT_FLAG, parentHead,
    GIT_CMD.MSG_FLAG, EPHEMERAL_COMMIT_MSG,
  ], gitEnv).trim();
  if (!SHA40_RE.test(sha)) {
    throw new Error(`git commit-tree returned invalid sha: ${sha}`);
  }
  const tempRef = `${EPHEMERAL_REF_PREFIX}${process.pid}-${randomUUID().slice(0, UUID_PREFIX_LEN)}`;
  runGitChecked(root, [GIT_CMD.UPDATE_REF, tempRef, sha], gitProcessEnvironment(env));
  return {sha, tree: treeSha, parentHead, tempRef};
}

function cleanupEphemeralIndexCommit(root, ephemeral, env = process.env) {
  if (!ephemeral?.tempRef) return;
  spawnGit([GIT_CMD.UPDATE_REF, GIT_CMD.DELETE_FLAG, ephemeral.tempRef], {
    cwd: root,
    env: gitProcessEnvironment(env),
    encoding: UTF8,
  });
}

function readStagedCheckFiles(root, env = process.env) {
  const raw = runGitChecked(root, [...GIT_CMD.STAGED_ACMR], gitEnvPreservingIndex(env));
  const staged = raw.split(NUL).filter(Boolean);
  const jsFiles = [];
  const codeJsFiles = [];
  const docFiles = [];
  for (const file of staged) {
    if (JS_FILE_RE.test(file)) {
      jsFiles.push(file);
      if (CODE_JS_RE.test(file)) codeJsFiles.push(file);
    }
    if (DOC_FILE_RE.test(file)) docFiles.push(file);
  }
  return {staged, jsFiles, codeJsFiles, docFiles};
}

function buildPreCommitCommands({jsFiles, codeJsFiles, docFiles}) {
  const commands = [];
  if (jsFiles.length > 0) {
    commands.push({
      id: CMD_ID.FILE_SIZE,
      executable: EXEC.NODE,
      argv: [EXEC.FILE_SIZE_SCRIPT, EXEC.BASE_FLAG, EXEC.PARENT_REV, ...jsFiles],
    });
  }
  commands.push({
    id: CMD_ID.HOT_PATH,
    executable: EXEC.NPM,
    argv: [EXEC.NPM_RUN, EXEC.NPM_SILENT, EXEC.HOT_PATH_SCRIPT],
  });
  if (jsFiles.length > 0) {
    commands.push(
      {id: CMD_ID.ESLINT, executable: EXEC.NODE,
        argv: [EXEC.ESLINT_BIN, EXEC.NO_WARN_IGNORED, ...jsFiles]},
      {id: CMD_ID.LITERALS, executable: EXEC.NODE, argv: [EXEC.LITERALS_SCRIPT, ...jsFiles]},
      {id: CMD_ID.DECISION, executable: EXEC.NODE, argv: [EXEC.DECISION_SCRIPT, ...jsFiles]},
      {id: CMD_ID.INTRINSICS, executable: EXEC.NODE, argv: [EXEC.INTRINSICS_SCRIPT, ...jsFiles]},
      {id: CMD_ID.SILENT_CATCH, executable: EXEC.NODE,
        argv: [EXEC.SILENT_CATCH_SCRIPT, ...jsFiles]},
      {id: CMD_ID.NAVIGABILITY, executable: EXEC.NODE,
        argv: [EXEC.NAVIGABILITY_SCRIPT, ...jsFiles]},
    );
  }
  if (codeJsFiles.length > 0) {
    commands.push({
      id: COMPLEXITY_CMD_ID,
      executable: EXEC.NODE,
      argv: [EXEC.COMPLEXITY_SCRIPT, EXEC.SCOPED_FLAG, ...codeJsFiles],
    });
  }
  if (docFiles.length > 0) {
    commands.push({
      id: CMD_ID.DOC_HYPHENS,
      executable: EXEC.NODE,
      argv: [EXEC.DOC_HYPHENS_SCRIPT, ...docFiles],
    });
  }
  return commands;
}

function collectPreCommitFailures(outcome) {
  const problems = [];
  for (const res of outcome.results || []) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.id !== COMPLEXITY_CMD_ID && res.exitCode !== 0) {
      problems.push(`${res.id} (exit ${res.exitCode})`);
    }
  }
  if (outcome.trackedMutationDetected) problems.push(FLEET_REFUSAL_CODE.TRACKED_MUTATION);
  if ((outcome.results || []).length === 0 && !outcome.ok) {
    problems.push(outcome.error || MSG.PRE_COMMIT_JOB_FAIL);
  }
  return problems;
}

function buildPreCommitResult(problems) {
  const passed = problems.length === 0;
  return {ok: passed, exitCode: passed ? 0 : 1, failures: problems};
}

function resolveFleetBaseCommit(root, parentHead, env) {
  const resolved = resolvedCheckBaseCommit(null, env, root);
  return SHA40_RE.test(String(resolved || EMPTY)) ? resolved : parentHead;
}

async function runFleetPreCommitChecks({
  root = process.cwd(), env = process.env, call = undefined, contract = null,
} = {}) {
  const files = readStagedCheckFiles(root, env);
  if (files.staged.length === 0) return buildPreCommitResult([]);
  const commands = buildPreCommitCommands(files);
  const ephemeral = materializeEphemeralIndexCommit(root, env);
  const fleetBase = resolveFleetBaseCommit(root, ephemeral.parentHead, env);
  try {
    const session = await prepareFleetSession({
      root, sha: ephemeral.sha, base: fleetBase, env, call, contract,
    });
    if (session.workers.length === 0) {
      throw new FleetOnlyRefusalError(
        FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST,
        MSG.NO_WORKER_PRE_COMMIT,
      );
    }
    const outcome = await runFleetJobWithBusyReroute({
      initialWorker: selectPreferredWorker(session.workers, {preferHighHeadroom: true}),
      candidates: session.workers,
      runJob: runFleetJob,
      preferHighHeadroom: true,
      buildJobOptions: (worker, attemptNumber) => ({
        worker, root, sha: ephemeral.sha, tree: ephemeral.tree, base: fleetBase,
        stage: STAGE.PRE_COMMIT, invocationId: STAGE.PRE_COMMIT, commands, ledgerEnv: env,
        failFast: false, timeoutSeconds: TIMEOUT_SECONDS, attemptNumber, call, contract,
      }),
      call, env, contract,
    });
    return buildPreCommitResult(collectPreCommitFailures(outcome));
  } finally {
    cleanupEphemeralIndexCommit(root, ephemeral, env);
  }
}

async function runFleetCanonicalImportGraphCheck({
  root = process.cwd(),
  env = process.env,
  call = undefined,
  contract = null,
} = {}) {
  const ephemeral = materializeEphemeralIndexCommit(root, env);
  const fleetBase = resolveFleetBaseCommit(root, ephemeral.parentHead, env);
  try {
    const session = await prepareFleetSession({
      root, sha: ephemeral.sha, base: fleetBase, env, call, contract,
    });
    if (session.workers.length === 0) {
      return `${IMPORT_GRAPH_PROBLEM_PREFIX}no eligible fleet worker available`;
    }
    const outcome = await runFleetJobWithBusyReroute({
      initialWorker: selectPreferredWorker(session.workers, {preferHighHeadroom: true}),
      candidates: session.workers,
      runJob: runFleetJob,
      preferHighHeadroom: true,
      buildJobOptions: (worker, attemptNumber) => ({
        worker, root, sha: ephemeral.sha, tree: ephemeral.tree, base: fleetBase,
        stage: STAGE.VERIFY_IMPORT_GRAPH, invocationId: STAGE.VERIFY_IMPORT_GRAPH,
        prepareImportGraph: true,
        commands: [{
          id: STAGE.VERIFY_IMPORT_GRAPH,
          executable: EXEC.NODE,
          argv: [EXEC.IMPORT_GRAPH_PRODUCER, EXEC.VERIFY_IMPORT_GRAPH_FLAG],
        }],
        ledgerEnv: env, timeoutSeconds: TIMEOUT_SECONDS, attemptNumber, call, contract,
      }),
      call, env, contract,
    });
    if (outcome.ok) return null;
    const cmd = outcome.results?.[0];
    const detail = String(cmd?.stderr || outcome.error || `exit ${outcome.exitCode}`).trim();
    return `${IMPORT_GRAPH_PROBLEM_PREFIX}${detail}`;
  } finally {
    cleanupEphemeralIndexCommit(root, ephemeral, env);
  }
}

function isAllowedGeneratedMetadataPath(relPath) {
  if (ALLOWED_GENERATED_SET.has(relPath)) return true;
  return relPath === SOURCE_INDEX_ROOT ||
    (relPath.startsWith(SOURCE_INDEX_PREFIX) && relPath.endsWith(SOURCE_INDEX_SUFFIX));
}

function validateAndApplyMetadataPatch(root, patchPath, env) {
  const patchText = fs.readFileSync(patchPath, UTF8);
  if (patchText.trim().length === 0) return;
  const statOut = runGitChecked(
    root, [...GIT_CMD.APPLY_STAT], gitEnvPreservingIndex(env), patchText,
  );
  const touched = statOut.split(NEWLINE).filter(Boolean).map((line) => line.split(TAB)[2]);
  for (const relPath of touched) {
    if (!relPath || !isAllowedGeneratedMetadataPath(relPath)) {
      throw new Error(`refusing metadata patch touching disallowed path: ${String(relPath)}`);
    }
  }
  runGitChecked(root, [...GIT_CMD.APPLY_INDEX], gitEnvPreservingIndex(env), patchText);
}

function relayVerifiedImportGraph(root, stagedGraphPath, {sha, tree, base}) {
  const raw = fs.readFileSync(stagedGraphPath);
  const expectedSpecs = buildExpectedArtifactsSpec({
    root,
    relayArtifacts: [IMPORT_GRAPH_PATH],
  });
  const staged = stageAndVerifyRelayedArtifacts({
    root,
    expectedSpecs,
    returnedArtifacts: [{
      relPath: IMPORT_GRAPH_PATH,
      sha256: sha256Hex(raw),
      bytes: raw.length,
      gzipBase64: zlib.gzipSync(raw).toString(BASE64),
    }],
    jobOk: true,
    executionScopeClosed: true,
    trackedMutationDetected: false,
    jobState: COMPLETE_STATE,
    head: sha,
    tree,
    base,
  });
  if (!staged.ok) {
    throw new Error(
      `relayed import graph failed verification: ${staged.problems.join(SEMI_JOIN)}`,
    );
  }
  return promoteStagedArtifacts(staged);
}

async function runFleetIntegrationMetadataRefresh({
  root = process.cwd(), env = process.env, call = undefined, contract = null,
} = {}) {
  const ephemeral = materializeEphemeralIndexCommit(root, env);
  const fleetBase = resolveFleetBaseCommit(root, ephemeral.parentHead, env);
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), TMP_RELAY_PREFIX));
  fs.chmodSync(relayDir, DIR_MODE_PRIVATE);
  const patchDest = path.join(relayDir, PATCH_FILE_NAME);
  const graphDest = path.join(relayDir, GRAPH_FILE_NAME);
  try {
    const session = await prepareFleetSession({
      root, sha: ephemeral.sha, base: fleetBase, env, call, contract,
    });
    if (session.workers.length === 0) {
      throw new FleetOnlyRefusalError(
        FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST, MSG.NO_WORKER_REFRESH,
      );
    }
    const outcome = await runFleetJobWithBusyReroute({
      initialWorker: selectPreferredWorker(session.workers, {preferHighHeadroom: true}),
      candidates: session.workers,
      runJob: runFleetJob,
      preferHighHeadroom: true,
      buildJobOptions: (worker, attemptNumber) => ({
        worker, root, sha: ephemeral.sha, tree: ephemeral.tree, base: fleetBase,
        stage: STAGE.REFRESH_METADATA, invocationId: STAGE.REFRESH_METADATA,
        commands: [{
          id: STAGE.REFRESH_METADATA, executable: EXEC.SHELL,
          argv: [EXEC.SHELL_C, METADATA_REFRESH_WORKER_SCRIPT],
        }],
        ledgerEnv: env,
        relayArtifacts: [REMOTE_PATCH_PATH, REMOTE_GRAPH_PATH],
        artifactDestinations: {[REMOTE_PATCH_PATH]: patchDest, [REMOTE_GRAPH_PATH]: graphDest},
        timeoutSeconds: TIMEOUT_SECONDS, attemptNumber, call, contract,
      }),
      call, env, contract,
    });
    if (!outcome.ok) {
      throw new Error(`fleet metadata refresh failed: ${outcome.error || outcome.exitCode}`);
    }
    if (!fs.existsSync(patchDest) || !fs.existsSync(graphDest)) {
      throw new Error(MSG.REFRESH_MISSING_OUTPUTS);
    }
    validateAndApplyMetadataPatch(root, patchDest, env);
    relayVerifiedImportGraph(root, graphDest, {
      sha: ephemeral.sha, tree: ephemeral.tree, base: fleetBase,
    });
    return {ok: true};
  } finally {
    fs.rmSync(relayDir, {recursive: true, force: true});
    cleanupEphemeralIndexCommit(root, ephemeral, env);
  }
}

function runFleetCanonicalImportGraphCheckSync(root, env = process.env) {
  const res = spawnSync(process.execPath, [THIS_SCRIPT, MODE_FLAG.VERIFY_IMPORT_GRAPH], {
    cwd: root,
    env,
    encoding: UTF8,
    maxBuffer: SPAWN_MAX_BUFFER,
    timeout: SYNC_TIMEOUT_MS,
  });
  if (res.error) return `${IMPORT_GRAPH_PROBLEM_PREFIX}${res.error.message}`;
  if (res.status === 0) return null;
  const detail = String(res.stderr || res.stdout || `exit ${res.status}`).trim();
  return detail.startsWith(IMPORT_GRAPH_PROBLEM_PREFIX) ?
    detail : `${IMPORT_GRAPH_PROBLEM_PREFIX}${detail}`;
}

function runFleetIntegrationMetadataRefreshSync(root, env = process.env) {
  const res = spawnSync(process.execPath, [THIS_SCRIPT, MODE_FLAG.REFRESH_METADATA], {
    cwd: root,
    env,
    encoding: UTF8,
    maxBuffer: SPAWN_MAX_BUFFER,
    timeout: SYNC_TIMEOUT_MS,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `integration metadata refresh failed on fleet: ${String(res.stderr || res.stdout || res.status).trim()}`,
    );
  }
}

async function runCli(argv) {
  const flag = argv[0];
  if (flag === MODE_FLAG.PRE_COMMIT) {
    const res = await runFleetPreCommitChecks({root: process.cwd(), env: process.env});
    if (!res.ok) {
      process.stderr.write(
        `staged-checks (fleet): FAILED - ${res.failures.join(COMMA_JOIN)}${NEWLINE}`,
      );
    }
    process.exitCode = res.exitCode;
  } else if (flag === MODE_FLAG.VERIFY_IMPORT_GRAPH) {
    const problem = await runFleetCanonicalImportGraphCheck({
      root: process.cwd(), env: process.env,
    });
    if (problem) {
      process.stderr.write(`${problem}${NEWLINE}`);
      process.exitCode = 1;
    }
  } else if (flag === MODE_FLAG.REFRESH_METADATA) {
    await runFleetIntegrationMetadataRefresh({root: process.cwd(), env: process.env});
  } else {
    process.stderr.write(
      `usage: fleet-landing-checks.js ${MODE_FLAG.PRE_COMMIT} | ` +
      `${MODE_FLAG.VERIFY_IMPORT_GRAPH} | ${MODE_FLAG.REFRESH_METADATA}${NEWLINE}`,
    );
    process.exitCode = EXIT_USAGE;
  }
}

if (isDirectExecution(import.meta.url, process.argv[1])) {
  try {
    await runCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${formatOutstandingObligations(error)}${NEWLINE}`);
    process.exitCode = 1;
  }
}

export {
  cleanupEphemeralIndexCommit,
  materializeEphemeralIndexCommit,
  runFleetCanonicalImportGraphCheck,
  runFleetCanonicalImportGraphCheckSync,
  runFleetIntegrationMetadataRefresh,
  runFleetIntegrationMetadataRefreshSync,
  runFleetPreCommitChecks,
};
