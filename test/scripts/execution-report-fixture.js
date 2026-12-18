// One complete, valid execution report of a fixture checkout, shaped by the
// report owner (scripts/test-execution-report.js), for the tests that record
// receipts through the proof authority. A falsifier breaks one thing in a
// copy of it.
import fs from 'node:fs';
import path from 'node:path';
import {describeCandidate} from '../../scripts/proof-authority.js';
import {
  RELEASE_COMMAND_LABEL, RELEASE_MODE_EXACT_CORPUS, RELEASE_MODE_FULL,
  RELEASE_MODE_INCREMENTAL, RELEASE_TAIL_MANIFEST_PATH,
} from '../../scripts/release-proof-obligations.js';
import {buildExecutionReport} from '../../scripts/test-execution-report.js';

export const REPORT_FILE_A = 'test/a.test.js';
export const REPORT_FILE_B = 'test/b.test.js';
export const REPORT_FILE_C = 'test/c.test.js';
export const FIRST_FAILURE = 'test process received SIGKILL';

export const TINY_RELEASE_TAIL_MANIFEST = Object.freeze({
  schemaVersion: 1,
  id: 'release-hardening-tail',
  environment: {inherit: true, set: {FORCE_COLOR: '0'}},
  commands: [
    {
      id: 'focused-contracts',
      executable: 'node',
      argv: ['scripts/run-test-files.js', '--jobs=1'],
      timeoutMs: 60000,
      acceptableExitCodes: [0],
      requiredArtifact: {
        mode: 'captured-output',
        path: 'test-output/acceptance/release-hardening/focused-contracts.json',
      },
    },
    {
      id: 'owner-debt-report-inputs',
      executable: 'node',
      argv: ['scripts/generate-global-owner-debt-inventory.js'],
      timeoutMs: 60000,
      acceptableExitCodes: [0],
      requiredArtifact: {
        mode: 'captured-output',
        path: 'test-output/acceptance/release-hardening/owner-debt-report-inputs.json',
      },
    },
    {
      id: 'golden-capability-guard-scenarios',
      executable: 'node',
      argv: ['scripts/checks/run-golden-capability-guard-scenarios.js'],
      timeoutMs: 60000,
      acceptableExitCodes: [0],
      requiredArtifact: {
        mode: 'captured-output',
        path: 'test-output/acceptance/release-hardening/golden-capability-guard-scenarios.json',
      },
    },
  ],
});

const TINY_GOLDEN_GUARD_PATH = 'scripts/checks/run-golden-capability-guard-scenarios.js';

export function writeTinyReleaseTailManifest(repoRoot, manifest = TINY_RELEASE_TAIL_MANIFEST,
  {withGoldenGuard = true} = {}) {
  const full = path.join(repoRoot, RELEASE_TAIL_MANIFEST_PATH);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  if (withGoldenGuard) {
    const guardFile = path.join(repoRoot, TINY_GOLDEN_GUARD_PATH);
    fs.mkdirSync(path.dirname(guardFile), {recursive: true});
    fs.writeFileSync(guardFile, `export const SCENARIOS = {smoke: ['${REPORT_FILE_A}']};\n`, 'utf8');
  }
  return full;
}

function validReleaseTailChildren(manifest = TINY_RELEASE_TAIL_MANIFEST) {
  return manifest.commands.map((cmd, index) => ({
    id: cmd.id,
    argv: [cmd.executable, ...cmd.argv],
    exitStatus: 0,
    status: 'PASS',
    artifactPath: cmd.requiredArtifact?.path ?? null,
    artifactDigest: `${String(index + 1).repeat(64)}`,
  }));
}

export function validReleaseCommands({
  mode = RELEASE_MODE_FULL,
  manifest = TINY_RELEASE_TAIL_MANIFEST,
} = {}) {
  const commands = [
    {label: RELEASE_COMMAND_LABEL.STATIC, argv: ['npm', 'run', 'test:static'], exitStatus: 0},
    {label: RELEASE_COMMAND_LABEL.MODELS, argv: ['npm', 'run', 'model:contracts'], exitStatus: 0},
  ];
  if (mode === RELEASE_MODE_FULL) {
    commands.push({
      label: RELEASE_COMMAND_LABEL.CORPUS, argv: ['npm', 'run', 'test:all'], exitStatus: 0,
    });
  } else if (mode === RELEASE_MODE_INCREMENTAL) {
    commands.push({
      label: RELEASE_COMMAND_LABEL.INCREMENTAL,
      argv: ['node', 'scripts/run-classified-test-files.js', '--stdin'],
      exitStatus: 0,
    });
  }
  commands.push(
    {
      label: RELEASE_COMMAND_LABEL.CHART_SYNC,
      argv: ['npm', 'run', 'test:chart:endpoint-sync'],
      exitStatus: 0,
    },
    {
      label: RELEASE_COMMAND_LABEL.HARDENING_TAIL,
      argv: [
        'node', 'scripts/run-project-hardening-acceptance.js',
        '--manifest', RELEASE_TAIL_MANIFEST_PATH,
      ],
      exitStatus: 0,
      children: validReleaseTailChildren(manifest),
    },
  );
  return commands;
}

export function passingResult(file, assertions = 3) {
  return {file, ok: true, assertions,
    attempts: [{attempt: 1, ok: true, assertions, reasons: []}]};
}

/**
 * @param {{sha: string, tree: string, identity?: Object|null}} candidate
 * @return {Object}
 */
export function validExecutionReport({sha, tree, identity = null}) {
  const files = [REPORT_FILE_A, REPORT_FILE_B];
  return buildExecutionReport({
    candidate: {sha, tree, clean: true, identity},
    producer: {kind: 'test-fixture', id: 'report-run'},
    commands: [{label: 'corpus', argv: ['npm', 'run', 'test:all'], exitStatus: 0}],
    planned: files,
    runs: [{runId: 'run-1', complete: true, checkout: {head: sha, tree, clean: true},
      argv: files, planned: files, results: files.map((file) => passingResult(file)),
      exitStatus: 0}],
  });
}

export function validReleaseExecutionReport({
  sha,
  tree,
  identity = null,
  mode = RELEASE_MODE_FULL,
  files = mode === RELEASE_MODE_EXACT_CORPUS ? [] : [REPORT_FILE_A, REPORT_FILE_B],
  reusedProofs = [],
  manifest = TINY_RELEASE_TAIL_MANIFEST,
}) {
  const runs = files.length > 0 ? [{
    runId: 'run-1',
    complete: true,
    checkout: {head: sha, tree, clean: true},
    argv: [...files],
    planned: [...files],
    results: files.map((file) => passingResult(file)),
    exitStatus: 0,
  }] : [];
  return buildExecutionReport({
    candidate: {sha, tree, clean: true, identity},
    producer: {kind: 'test-fixture', id: 'release-report-run'},
    commands: validReleaseCommands({mode, manifest}),
    planned: [...files],
    reusedProofs,
    runs,
  });
}

/**
 * A valid report of the clean checkout at cwd, its candidate described by
 * the authority itself.
 * @param {string} cwd
 * @param {{release?: boolean, mode?: string, manifest?: Object}} [options]
 * @return {Object}
 */
export function checkoutExecutionReport(cwd, options = {}) {
  const candidate = describeCandidate({cwd});
  if (options.release !== false) {
    return validReleaseExecutionReport({...candidate, ...options});
  }
  return validExecutionReport(candidate);
}

// A failed file: one failed attempt, or with `retried` the runner's in-run
// retry failed too (its one automatic re-run spent).
export function failedResult(file, assertions = 2, {
  retried = false,
  failureClass = 'infrastructure_interruption',
  signal = failureClass === 'infrastructure_interruption' ? 'SIGKILL' : null,
  status = failureClass === 'infrastructure_interruption' ? null : 1,
  reasons = [FIRST_FAILURE],
} = {}) {
  return {file, ok: false, assertions, attempts: [
    {attempt: 1, ok: false, assertions, status, signal, reasons, failureClass},
    ...(retried ? [{attempt: 2, ok: false, assertions, status, signal,
      reasons: failureClass === 'infrastructure_interruption' ?
        [FIRST_FAILURE] : ['second attempt failed'],
      failureClass}] : [])]};
}

/**
 * A red whole-corpus report of the corpus files (three by default): the named
 * files failed (`retried`: on both attempts), so the one run and the corpus
 * command, a test execution naming that run, exited 1.
 * @param {{sha: string, tree: string, red?: string[], files?: string[],
 *   retried?: boolean, failureClass?: string, reasons?: string[]}} input
 * @return {Object}
 */
export function redExecutionReport({sha, tree, red = [REPORT_FILE_B],
  files = [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C], retried = false,
  failureClass = 'infrastructure_interruption', reasons = [FIRST_FAILURE]}) {
  return buildExecutionReport({
    candidate: {sha, tree, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'red-run'},
    commands: [{label: 'full-corpus', argv: ['npm', 'run', 'test:all'],
      exitStatus: red.length > 0 ? 1 : 0, obligation: 'test-execution', runs: ['run-1']}],
    planned: files,
    runs: [{runId: 'run-1', complete: true, checkout: {head: sha, tree, clean: true},
      argv: files, planned: files, exitStatus: red.length > 0 ? 1 : 0,
      results: files.map((file) =>
        (red.includes(file) ? failedResult(file, 0, {retried, failureClass, reasons}) :
          passingResult(file)))}],
  });
}

/**
 * The retained red report composed with one continuation run of the named
 * files, as the push gate composes it.
 * @param {Object} prior
 * @param {{files?: string[], exitStatus?: number}} [options]
 * @return {Object}
 */
export function continuedExecutionReport(prior, {files = [REPORT_FILE_B], exitStatus = 0} = {}) {
  const {sha, tree} = prior.candidate;
  const run = {runId: 'run-2', complete: true, checkout: {head: sha, tree, clean: true},
    argv: files, planned: files, exitStatus,
    results: files.map((file) => passingResult(file))};
  return {...prior,
    commands: [...prior.commands, {label: 'continuation', argv: ['node'], exitStatus,
      obligation: 'test-execution', runs: [run.runId]}],
    runs: [...prior.runs, run],
    continuation: {files: [...files], rounds: [{runs: [run.runId], trigger: 'automatic'}],
      of: 'e'.repeat(64)}};
}
