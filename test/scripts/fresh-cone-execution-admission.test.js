// Negative and positive admission controls for fresh-cone exact-candidate
// execution (TE-2). Every fresh cone run must pass exact-candidate execution
// report validation through the canonical authority: a runner exit 0 without
// valid, complete, clean, exact-candidate sections for every planned file is
// always refused and never admits proof-scope.json or green cone evidence.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {PROOF_MODE, SELECTION_PRECISE} from '../../scripts/checks/change-selection-constants.js';
import {reportedGateRun, runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {
  EXECUTION_PROBLEM, EXECUTION_REPORT_PATH, EXECUTION_SECTIONS_ENV, RETRY_POLICY, SECTION_KIND,
  appendExecutionSection, buildExecutionReport, executionReportProblems, readExecutionRuns,
  writeExecutionReport,
} from '../../scripts/test-execution-report.js';
import {
  coneEvidenceDirectory, executeWithContinuation,
} from '../../scripts/test-execution-retention.js';
import {candidateCheckout, passingConeSectionsRunner} from './push-gate-change-proof-fixture.js';
import {REPORT_FILE_A, REPORT_FILE_B, passingResult} from './execution-report-fixture.js';

const UTF8 = 'utf8';
const ORDINARY_SOURCE = 'src/x.js';
const CONE_DECISION = Object.freeze({mode: PROOF_MODE.CHANGE_PROOF, reasons: []});
const TWO_FILES = Object.freeze([REPORT_FILE_A, REPORT_FILE_B]);

function conePlan(files = TWO_FILES) {
  return {
    kind: SELECTION_PRECISE,
    inert: false,
    refusalCode: null,
    refusals: [],
    changedPaths: [ORDINARY_SOURCE],
    spineCount: 0,
    selectedCount: files.length,
    runLiveE2e: false,
    tests: files.map((file) => ({path: file, reasons: ['direct-importer']})),
  };
}

function runFreshConeCase(t, {files = TWO_FILES, mutateCheckout = null, runCone}) {
  const candidate = candidateCheckout(t);
  if (mutateCheckout) mutateCheckout(candidate);
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-cone-admit-'));
  t.after(() => fs.rmSync(reportRoot, {recursive: true, force: true}));
  const scopeFile = path.join(reportRoot, 'test-output/proof-scope.json');
  const greenDir = coneEvidenceDirectory(candidate.root, candidate.sha, files);
  const status = runDecision(conePlan(files), CONE_DECISION, {
    head: () => candidate.sha,
    checkoutRoot: candidate.root,
    reportRoot,
    runDuplication: () => 0,
    runLiveE2e: () => 0,
    record: () => assert.fail('a cone run never mints a corpus receipt'),
    runCone: (planned, options) => runCone(planned, options, candidate),
  });
  return {
    candidate,
    reportRoot,
    status,
    scopeExists: fs.existsSync(scopeFile),
    greenExists: greenDir !== null && fs.existsSync(greenDir),
    reportFile: path.join(reportRoot, EXECUTION_REPORT_PATH),
  };
}

test('TE-2(a): missing result sections with runner exit 0 refuses admission and writes no proof-scope.json', (t) => {
  const outcome = runFreshConeCase(t, {
    runCone: () => 0,
  });
  assert.equal(outcome.status, 1);
  assert.equal(outcome.scopeExists, false, 'no proof-scope.json admitted');
  assert.equal(outcome.greenExists, false, 'no green cone evidence retained');
});

test('TE-2(b): malformed NDJSON or invalid section record alongside runner exit 0 refuses admission', (t) => {
  const unparseable = runFreshConeCase(t, {
    runCone: (files, {env}, candidate) => {
      passingConeSectionsRunner(candidate)(files, {env});
      fs.appendFileSync(env[EXECUTION_SECTIONS_ENV], '{corrupted-json-line\n', UTF8);
      return 0;
    },
  });
  assert.equal(unparseable.status, 1);
  assert.equal(unparseable.scopeExists, false);
  const unparseableReport = JSON.parse(fs.readFileSync(unparseable.reportFile, UTF8));
  const unparseableCodes = executionReportProblems(unparseableReport, {
    sha: unparseable.candidate.sha,
    tree: unparseable.candidate.tree,
    retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    requiredFiles: TWO_FILES,
  }).problems.map((entry) => entry.code);
  assert.ok(unparseableCodes.includes(EXECUTION_PROBLEM.SECTION_MALFORMED),
    `expected ${EXECUTION_PROBLEM.SECTION_MALFORMED}, got ${JSON.stringify(unparseableCodes)}`);

  const invalidRecord = runFreshConeCase(t, {
    runCone: (files, {env}, candidate) => {
      passingConeSectionsRunner(candidate)(files, {env});
      appendExecutionSection(env[EXECUTION_SECTIONS_ENV], {unexpected: 'record-without-runId'});
      return 0;
    },
  });
  assert.equal(invalidRecord.status, 1);
  assert.equal(invalidRecord.scopeExists, false);
  const runs = readExecutionRuns(path.join(invalidRecord.reportRoot, 'nonexistent.ndjson'));
  assert.deepEqual(runs, []);
});

test('TE-2(c): foreign-SHA and dirty-checkout result sections with runner exit 0 refuse admission', (t) => {
  const foreignSha = runFreshConeCase(t, {
    runCone: (files, {env}, candidate) => {
      const sections = env[EXECUTION_SECTIONS_ENV];
      const results = files.map((file) => passingResult(file));
      appendExecutionSection(sections, {
        kind: SECTION_KIND.START, runId: 'foreign-1', planned: files, argv: files,
        checkout: {head: 'f'.repeat(40), tree: candidate.tree, clean: true},
      });
      appendExecutionSection(sections, {
        kind: SECTION_KIND.END, runId: 'foreign-1', exitStatus: 0, results,
      });
      return 0;
    },
  });
  assert.equal(foreignSha.status, 1);
  assert.equal(foreignSha.scopeExists, false);

  const dirtySection = runFreshConeCase(t, {
    runCone: (files, {env}, candidate) => {
      const sections = env[EXECUTION_SECTIONS_ENV];
      const results = files.map((file) => passingResult(file));
      appendExecutionSection(sections, {
        kind: SECTION_KIND.START, runId: 'dirty-1', planned: files, argv: files,
        checkout: {head: candidate.sha, tree: candidate.tree, clean: false},
      });
      appendExecutionSection(sections, {
        kind: SECTION_KIND.END, runId: 'dirty-1', exitStatus: 0, results,
      });
      return 0;
    },
  });
  assert.equal(dirtySection.status, 1);
  assert.equal(dirtySection.scopeExists, false);

  const dirtyTree = runFreshConeCase(t, {
    mutateCheckout: (candidate) => {
      fs.writeFileSync(path.join(candidate.root, 'package.json'), '{"type":"module","dirty":true}\n');
    },
    runCone: (files, options, candidate) => passingConeSectionsRunner(candidate)(files, options),
  });
  assert.equal(dirtyTree.status, 1);
  assert.equal(dirtyTree.scopeExists, false);
});

test('TE-2(d): truncated (complete: false) and zero-assertion sections with runner exit 0 refuse admission', (t) => {
  const truncated = runFreshConeCase(t, {
    runCone: (files, {env}, candidate) => {
      const sections = env[EXECUTION_SECTIONS_ENV];
      appendExecutionSection(sections, {
        kind: SECTION_KIND.START, runId: 'trunc-1', planned: files, argv: files,
        checkout: {head: candidate.sha, tree: candidate.tree, clean: true},
      });
      for (const file of files) {
        appendExecutionSection(sections, {
          kind: SECTION_KIND.FILE, runId: 'trunc-1', result: passingResult(file),
        });
      }
      return 0;
    },
  });
  assert.equal(truncated.status, 1);
  assert.equal(truncated.scopeExists, false);

  const zeroAssertions = runFreshConeCase(t, {
    runCone: (files, {env}, candidate) => {
      const sections = env[EXECUTION_SECTIONS_ENV];
      const results = files.map((file) => passingResult(file, 0));
      appendExecutionSection(sections, {
        kind: SECTION_KIND.START, runId: 'zero-1', planned: files, argv: files,
        checkout: {head: candidate.sha, tree: candidate.tree, clean: true},
      });
      appendExecutionSection(sections, {
        kind: SECTION_KIND.END, runId: 'zero-1', exitStatus: 0, results,
      });
      return 0;
    },
  });
  assert.equal(zeroAssertions.status, 1);
  assert.equal(zeroAssertions.scopeExists, false);
});

test('TE-2(e): missing planned file from unit.planned with runner exit 0 refuses admission in both reportedGateRun and runUnitWhole', (t) => {
  const missingInRunner = runFreshConeCase(t, {
    runCone: (files, {env}, candidate) => {
      passingConeSectionsRunner(candidate)(files.slice(0, 1), {env});
      return 0;
    },
  });
  assert.equal(missingInRunner.status, 1);
  assert.equal(missingInRunner.scopeExists, false);

  // Even if a custom reportedRun writes a self-consistent subset report omitting
  // a file from unit.planned and returns 0, runUnitWhole gates on admittedStatus
  // with requiredFiles: unit.planned and refuses admission.
  const candidate = candidateCheckout(t);
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'unit-whole-subset-'));
  t.after(() => fs.rmSync(reportRoot, {recursive: true, force: true}));
  const reportFile = path.join(reportRoot, EXECUTION_REPORT_PATH);
  const logs = [];
  const status = executeWithContinuation({
    checkoutRoot: candidate.root,
    reportRoot,
    reportFile,
    plan: conePlan(TWO_FILES),
    sha: candidate.sha,
    log: (line) => logs.push(line),
    now: Date.now,
    waitForLoad: () => ({waitedMs: 0, load: 0.1, skipped: false}),
    runCone: () => 0,
  }, () => {
    const subsetReport = buildExecutionReport({
      candidate: {sha: candidate.sha, tree: candidate.tree, clean: true, identity: null},
      producer: {kind: 'push-gate', id: 'subset'},
      commands: [{label: 'cone', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
        runs: ['sub-1']}],
      planned: [REPORT_FILE_A],
      runs: [{
        runId: 'sub-1',
        complete: true,
        checkout: {head: candidate.sha, tree: candidate.tree, clean: true},
        planned: [REPORT_FILE_A],
        results: [passingResult(REPORT_FILE_A)],
        exitStatus: 0,
      }],
    });
    writeExecutionReport(reportFile, subsetReport);
    return 0;
  }, {
    fullCorpus: false,
    allowDelta: true,
    label: 'cone',
    planned: [...TWO_FILES],
    run: () => 0,
    outputs: candidate.root,
  });
  assert.equal(status, 1, 'runUnitWhole must refuse a report missing a file from unit.planned');
  assert.match(logs.join(''), /execution-report-planned-file-not-executed/u);
});

test('TE-2: reportedGateRun fails closed on assembly/write throw for fresh cones when runner exits 0', (t) => {
  const candidate = candidateCheckout(t);
  const blocker = fs.mkdtempSync(path.join(os.tmpdir(), 'cone-throw-'));
  t.after(() => fs.rmSync(blocker, {recursive: true, force: true}));
  // Block writing execution-report.json by placing a directory at its path.
  const reportPath = path.join(blocker, EXECUTION_REPORT_PATH);
  fs.mkdirSync(reportPath, {recursive: true});
  const status = reportedGateRun({
    reportRoot: blocker,
    checkoutRoot: candidate.root,
    fullCorpus: false,
    plan: conePlan(TWO_FILES),
    sha: candidate.sha,
  }, (env) => passingConeSectionsRunner(candidate)([...TWO_FILES], {env}));
  assert.equal(status, 1, 'report write failure on exit 0 must never be swallowed for cones');
});

test('TE-2 positive control: exact-candidate clean cone with complete passing sections admits proof-scope.json', (t) => {
  const outcome = runFreshConeCase(t, {
    runCone: (files, options, candidate) => passingConeSectionsRunner(candidate)(files, options),
  });
  assert.equal(outcome.status, 0);
  assert.equal(outcome.scopeExists, true);
  assert.equal(outcome.greenExists, true);
});
