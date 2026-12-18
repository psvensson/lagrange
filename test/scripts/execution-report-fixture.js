// One complete, valid execution report of a fixture checkout, shaped by the
// report owner (scripts/test-execution-report.js), for the tests that record
// receipts through the proof authority. A falsifier breaks one thing in a
// copy of it.
import {createHash} from 'node:crypto';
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

const TINY_GOLDEN_GUARD_PATH = 'scripts/checks/run-golden-capability-guard-scenarios.js';
const DEFAULT_OWNER_DEBT_OUTPUT = 'test-output/analysis/owner-debt-live-inventory.json';
const FIXTURE_GUARD_REPORT_PATH =
  'test-output/reports/golden-capability-guard-scenarios-fixture.report.json';

export const TINY_RELEASE_TAIL_MANIFEST = Object.freeze({
  schemaVersion: 1,
  id: 'release-hardening-tail',
  environment: {inherit: true, set: {FORCE_COLOR: '0'}},
  commands: [
    {
      id: 'focused-contracts',
      executable: 'node',
      argv: ['scripts/run-test-files.js', '--jobs=1', REPORT_FILE_B],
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

function sha256(bytesOrText) {
  return createHash('sha256').update(bytesOrText).digest('hex');
}

function writeJson(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(filePath, text, 'utf8');
  return sha256(text);
}

function extractArgvTestFiles(argv) {
  return (Array.isArray(argv) ? argv : []).filter(
    (entry) => typeof entry === 'string' && entry.startsWith('test/') && entry.endsWith('.test.js'),
  );
}

function extractOwnerDebtOutput(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const idx = list.indexOf('--output');
  return idx >= 0 && typeof list[idx + 1] === 'string' ? list[idx + 1] : DEFAULT_OWNER_DEBT_OUTPUT;
}

function extractGuardFilesOnDisk(repoRoot) {
  const guardFile = path.join(repoRoot, TINY_GOLDEN_GUARD_PATH);
  if (!fs.existsSync(guardFile)) return [REPORT_FILE_A];
  const source = fs.readFileSync(guardFile, 'utf8');
  const files = new Set();
  for (const match of source.matchAll(/['"](test\/[^'"]+\.test\.js)['"]/gu)) {
    files.add(match[1]);
  }
  return files.size > 0 ? [...files].sort() : [REPORT_FILE_A];
}

export function writeTinyReleaseTailManifest(repoRoot, manifest = TINY_RELEASE_TAIL_MANIFEST,
  {withGoldenGuard = true, goldenGuardFiles = [REPORT_FILE_A]} = {}) {
  const full = path.join(repoRoot, RELEASE_TAIL_MANIFEST_PATH);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  if (withGoldenGuard) {
    const guardFile = path.join(repoRoot, TINY_GOLDEN_GUARD_PATH);
    fs.mkdirSync(path.dirname(guardFile), {recursive: true});
    fs.writeFileSync(
      guardFile,
      `export const SCENARIOS = {smoke: ${JSON.stringify(goldenGuardFiles)}};\n`,
      'utf8',
    );
  }
  return full;
}

export function passingResult(file, assertions = 3) {
  return {file, ok: true, assertions,
    attempts: [{attempt: 1, ok: true, assertions, reasons: []}]};
}

function materializeFocusedCommand(cmd, argv, {sha, tree}) {
  const focused = extractArgvTestFiles(argv);
  const stdout = `${focused.map((f) => `ok ${f} (3 assertions, 5ms)`).join('\n')}\n` +
    `# test-files total=${focused.length} pass=${focused.length} fail=0 ` +
    `assertions=${focused.length * 3}\n`;
  const run = focused.length > 0 ? {
    runId: `tail-${cmd.id}`,
    complete: true,
    checkout: {head: sha, tree, clean: true},
    argv: ['--jobs=1', ...focused],
    planned: [...focused],
    results: focused.map((file) => passingResult(file)),
    exitStatus: 0,
  } : null;
  return {stdout, run};
}

function materializeOwnerDebtCommand(cwd, argv) {
  const summary = {totalFiles: 2, totalSignals: 0, totalScore: 0};
  if (argv.includes('--verify-import-graph') || argv.includes('--refresh-import-graph-only')) {
    return {stdout: `${JSON.stringify({ok: true, snapshotDigest: 'a'.repeat(64)})}\n`, run: null};
  }
  const outputPath = extractOwnerDebtOutput(argv);
  writeJson(path.join(cwd, outputPath), {schemaVersion: 1, summary});
  return {stdout: `${path.join(cwd, outputPath)}\n${JSON.stringify(summary)}\n`, run: null};
}

function materializeGoldenGuardCommand(cwd, cmd, guardFiles, {sha, tree, nowIso}) {
  const guardTests = guardFiles.map((file) => ({
    file, passed: true, assertions: 3, assertionsPassed: 3, elapsedMs: 5,
    status: 0, signal: null, timeout: null, firstFailureLine: null, reasons: [],
  }));
  writeJson(path.join(cwd, FIXTURE_GUARD_REPORT_PATH), {
    timestamp: nowIso,
    scenario: 'golden-capability-guard-scenario-gate-wiring',
    producer: 'guard-test-scenario-runner',
    fidelity: 'deterministic-guard',
    summary: {total: guardTests.length, passed: guardTests.length, failed: 0},
    optimizationSummary: {totalPriorityItems: 0},
    standardSummary: {
      scenarios: [{
        scenario: 'golden-capability-guard-scenario-gate-wiring',
        passed: true,
        current: {passed: true, verdict: 'PASS'},
        detail: {guardTests},
      }],
    },
  });
  const stdout = 'golden-capability-guard-scenario-gate-wiring: PASS — ' +
    `${guardFiles.length}/${guardFiles.length} guard files green\n` +
    `report: ${FIXTURE_GUARD_REPORT_PATH}\n`;
  const run = guardFiles.length > 0 ? {
    runId: `tail-${cmd.id}`,
    complete: true,
    checkout: {head: sha, tree, clean: true},
    argv: [...guardFiles],
    planned: [...guardFiles],
    results: guardFiles.map((file) => passingResult(file)),
    exitStatus: 0,
  } : null;
  return {stdout, run};
}

function materializeSingleTailCommand(cwd, cmd, guardFiles, ctx) {
  const argv = Array.isArray(cmd.argv) ? [...cmd.argv] : [];
  let produced = {stdout: '', run: null};
  if (argv.includes('scripts/run-test-files.js')) {
    produced = materializeFocusedCommand(cmd, argv, ctx);
  } else if (argv.includes('scripts/generate-global-owner-debt-inventory.js')) {
    produced = materializeOwnerDebtCommand(cwd, argv);
  } else if (argv.includes(TINY_GOLDEN_GUARD_PATH)) {
    produced = materializeGoldenGuardCommand(cwd, cmd, guardFiles, ctx);
  }
  const artifactPath = cmd.requiredArtifact?.path ?? null;
  const artifactDigest = artifactPath ? writeJson(path.join(cwd, artifactPath), {
    schemaVersion: 1, commandId: cmd.id, startedAt: ctx.nowIso, finishedAt: ctx.nowIso,
    checkout: {head: ctx.sha, tree: ctx.tree, clean: true},
    executable: cmd.executable, argv, exitCode: 0, signal: null, error: null,
    stdout: produced.stdout, stderr: '',
  }) : null;
  return {
    child: {
      id: cmd.id, argv: [cmd.executable, ...argv], exitStatus: 0, status: 'PASS',
      artifactPath, artifactDigest,
    },
    run: produced.run,
  };
}

/**
 * Materialize genuine candidate-bound release-tail child artifacts, producer
 * outputs (owner-debt inventory & golden-guard scenario report), and tail
 * runner execution sections on disk under `cwd`. Returns real recomputed
 * SHA-256 child records plus matching tail runs (zero corpus re-execution).
 * @param {string} cwd
 * @param {{sha: string, tree: string, manifest?: Object,
 *   goldenGuardFiles?: string[]|null}} options
 * @return {{children: Array<Object>, tailRuns: Array<Object>}}
 */
export function writeValidReleaseTailArtifacts(cwd, {
  sha,
  tree,
  manifest = TINY_RELEASE_TAIL_MANIFEST,
  goldenGuardFiles = null,
}) {
  const guardFiles = goldenGuardFiles ?? extractGuardFilesOnDisk(cwd);
  const ctx = {sha, tree, nowIso: '2026-12-18T12:00:00.000Z'};
  const children = [];
  const tailRuns = [];
  for (const cmd of manifest.commands) {
    const entry = materializeSingleTailCommand(cwd, cmd, guardFiles, ctx);
    children.push(entry.child);
    if (entry.run) tailRuns.push(entry.run);
  }
  return {children, tailRuns};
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
  tailChildren = null,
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
      children: tailChildren ?? validReleaseTailChildren(manifest),
    },
  );
  return commands;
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

function defaultReleaseFiles(mode) {
  return mode === RELEASE_MODE_EXACT_CORPUS ? [] : [REPORT_FILE_A, REPORT_FILE_B];
}

function buildBaseCorpusRuns(files, sha, tree) {
  if (files.length === 0) return [];
  return [{
    runId: 'run-1',
    complete: true,
    checkout: {head: sha, tree, clean: true},
    argv: [...files],
    planned: [...files],
    results: files.map((file) => passingResult(file)),
    exitStatus: 0,
  }];
}

function resolveReleaseTailForReport(options, manifest) {
  const repoDir = options.cwd ?? options.source ?? null;
  if (!repoDir) return {children: null, tailRuns: []};
  return writeValidReleaseTailArtifacts(repoDir, {
    sha: options.sha, tree: options.tree, manifest,
    goldenGuardFiles: options.goldenGuardFiles ?? null,
  });
}

export function validReleaseExecutionReport(options) {
  const mode = options.mode ?? RELEASE_MODE_FULL;
  const manifest = options.manifest ?? TINY_RELEASE_TAIL_MANIFEST;
  const files = options.files ?? defaultReleaseFiles(mode);
  const tail = resolveReleaseTailForReport(options, manifest);
  return buildExecutionReport({
    candidate: {
      sha: options.sha, tree: options.tree, clean: true, identity: options.identity ?? null,
    },
    producer: {kind: 'test-fixture', id: 'release-report-run'},
    commands: validReleaseCommands({mode, manifest, tailChildren: tail.children}),
    planned: [...files],
    reusedProofs: options.reusedProofs ?? [],
    runs: [...buildBaseCorpusRuns(files, options.sha, options.tree), ...tail.tailRuns],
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
    return validReleaseExecutionReport({...candidate, cwd, ...options});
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
