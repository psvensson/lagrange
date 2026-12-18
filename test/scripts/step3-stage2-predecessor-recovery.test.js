// Step 3 Stage 2 acceptance tests: validated predecessor progress recovery.
//
// Proves every Step 3 acceptance obligation with injected clocks, real
// classified test files in disposable base/candidate repos, real report
// validation, and one bounded real child-process SIGTERM interruption:
//   1. Interrupt at ~10%, ~90%, finish 100%: exact final membership, zero
//      repeated completed invocations, zero leftovers, clean admission.
//   2. Interrupt after final file and during live cleanup: live phase stays
//      separate and restarts on a clean cluster without repeating tests.
//   3. Unchanged retry budget & blocking failure preservation (retryable pass
//      qualified, retry budget exhausted blocks, non-retryable failure blocks,
//      >5 failed files blocks).
//   4. Safe refusal / full-union fallback on bound-input mismatch (no
//      cross-candidate substitution), expiry, corrupt state/sections,
//      outstanding non-test obligation, older base without Stage 1 support,
//      and hard refusal on unresolved active worker.
//   5. Bounded real child-process SIGTERM interruption + clean recovery.

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';

import {
  PROOF_MODE,
  SELECTION_PRECISE,
} from '../../scripts/checks/change-selection-constants.js';
import {
  PREDECESSOR_PROGRESS_CONSUME_ENABLED,
  PREDECESSOR_PROGRESS_STAGE,
  loadPredecessor,
  provePredecessor,
} from '../../scripts/checks/proof-machinery.js';
import {runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {
  LIVE_PHASE_STATUS,
  PREDECESSOR_PROGRESS_FILES,
  PREDECESSOR_PROGRESS_REFUSAL,
  buildPredecessorProgressBinding,
  loadPredecessorProgress,
  persistPredecessorProgress,
  predecessorProgressDirectory,
  updatePredecessorLivePhase,
  validatePredecessorProgress,
} from '../../scripts/predecessor-progress-retention.js';
import {runClassifiedTestFiles} from '../../scripts/run-classified-test-files.js';
import * as reportOwner from '../../scripts/test-execution-report.js';
import {RETRY_LEDGER_ENV} from '../../scripts/test-retry-policy.js';

const UTF8 = 'utf8';
const PROGRESS_OWNER = {
  buildPredecessorProgressBinding,
  persistPredecessorProgress,
  predecessorProgressDirectory,
  updatePredecessorLivePhase,
  validatePredecessorProgress,
  loadPredecessorProgress,
};

function createBaseCandidateRepo(t, testCount = 10) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-stage2-repo-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const git = (args) => {
    const out = spawnSync('git', args, {cwd: dir, encoding: UTF8});
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim();
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'fixture', type: 'module'}));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({lockfileVersion: 3}));
  fs.writeFileSync(path.join(dir, '.taprc'), 'timeout: 30\n');
  fs.mkdirSync(path.join(dir, 'scripts'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'src'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'test/unit'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'scripts/gate.js'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/core.js'), 'export const c = 1;\n');
  const testFiles = [];
  for (let index = 1; index <= testCount; index += 1) {
    const rel = `test/unit/case-${String(index).padStart(2, '0')}.test.js`;
    fs.writeFileSync(
      path.join(dir, rel),
      'import test from \'node:test\'; import assert from \'node:assert/strict\';\n' +
      `test('case ${index}', () => { assert.equal(${index}, ${index}); });\n`,
    );
    testFiles.push(rel);
  }
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);

  fs.writeFileSync(path.join(dir, 'scripts/gate.js'), 'export const v = 2;\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'candidate-1']);
  const candidateSha = git(['rev-parse', 'HEAD']);
  const checkout = reportOwner.describeCheckout(dir);
  return {dir, git, baseSha, candidateSha, checkout, testFiles};
}

function makeFakePredecessor({
  repo, tests, runHandler, hasProgressSupport = true, runLiveE2e = false,
}) {
  const runFiles = (files, options) => runHandler(files, options);
  return {
    base: repo.baseSha,
    directory: repo.dir,
    hasPlacedRunner: false,
    hasProgressSupport,
    progress: hasProgressSupport ? PROGRESS_OWNER : null,
    retained: {required: [], outstanding: []},
    plan: () => ({
      tests: tests.map((file) => ({path: file})),
      runLiveE2e,
      refusals: [],
    }),
    planTestPaths: (plan) => plan.tests.map((entry) => entry.path),
    runFiles,
    defaultRunFiles: runFiles,
    report: reportOwner,
  };
}

function writeRunSection(sectionsFile, {runId, checkout, planned, settled, complete, exitStatus}) {
  reportOwner.appendExecutionSection(sectionsFile, {
    kind: reportOwner.SECTION_KIND.START,
    runId,
    checkout,
    argv: planned,
    planned,
  });
  for (const record of settled) {
    reportOwner.appendExecutionSection(sectionsFile, {
      kind: reportOwner.SECTION_KIND.FILE,
      runId,
      result: record,
    });
  }
  if (complete) {
    reportOwner.appendExecutionSection(sectionsFile, {
      kind: reportOwner.SECTION_KIND.END,
      runId,
      results: settled,
      exitStatus,
    });
  }
}

function passRecord(file, assertions = 3) {
  return {
    file,
    ok: true,
    assertions,
    attempts: [{attempt: 1, ok: true, assertions, reasons: []}],
  };
}

function failRecord(file, reasons, extra = {}) {
  return {
    file,
    ok: false,
    assertions: extra.assertions ?? 1,
    attempts: [{
      attempt: 1,
      ok: false,
      assertions: extra.assertions ?? 1,
      reasons,
      ...(extra.signal ? {signal: extra.signal} : {}),
      ...(extra.status !== undefined ? {status: extra.status} : {}),
      ...(extra.failureClass ? {failureClass: extra.failureClass} : {}),
    }],
  };
}

test('Step 3 Stage 2: interrupts at 10% and 90%, recovers to 100% with exact membership, zero repeated files, and zero leftovers', (t) => {
  assert.equal(PREDECESSOR_PROGRESS_STAGE, 'stage-2-consume-enabled');
  assert.equal(PREDECESSOR_PROGRESS_CONSUME_ENABLED, true);

  const repo = createBaseCandidateRepo(t, 10);
  const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-progress-'));
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-report-'));
  t.after(() => {
    fs.rmSync(progressDir, {recursive: true, force: true});
    fs.rmSync(reportRoot, {recursive: true, force: true});
  });

  let clockMs = 1_700_000_000_000;
  const now = () => clockMs;
  const invocationHistory = [];
  const settledHistory = [];
  let roundCounter = 0;

  const predecessor = makeFakePredecessor({
    repo,
    tests: repo.testFiles,
    runHandler: (files, {env}) => {
      roundCounter += 1;
      invocationHistory.push([...files]);
      const sectionsFile = env[reportOwner.EXECUTION_SECTIONS_ENV];
      if (roundCounter === 1) {
        // Interrupt at 10% (1/10 settled, run truncated without END).
        const settled = [files[0]];
        settledHistory.push(...settled);
        writeRunSection(sectionsFile, {
          runId: 'run-round-1',
          checkout: repo.checkout,
          planned: files,
          settled: settled.map((file) => passRecord(file)),
          complete: false,
          exitStatus: 143,
        });
        return 143;
      }
      if (roundCounter === 2) {
        // Interrupt at 90% (8 of 9 remaining settled, 1 left unsettled).
        const settled = files.slice(0, 8);
        settledHistory.push(...settled);
        writeRunSection(sectionsFile, {
          runId: 'run-round-2',
          checkout: repo.checkout,
          planned: files,
          settled: settled.map((file) => passRecord(file)),
          complete: false,
          exitStatus: 143,
        });
        return 143;
      }
      // Final round completes remaining 1 file cleanly.
      settledHistory.push(...files);
      writeRunSection(sectionsFile, {
        runId: 'run-round-3',
        checkout: repo.checkout,
        planned: files,
        settled: files.map((file) => passRecord(file)),
        complete: true,
        exitStatus: 0,
      });
      return 0;
    },
  });

  // Round 1: 10% settled -> interrupted.
  const logs = [];
  const r1 = provePredecessor({
    predecessor,
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: repo.candidateSha,
    now,
    progressDirectory: progressDir,
    write: (line) => logs.push(line),
  });
  assert.equal(r1.status, 1);
  assert.equal(invocationHistory[0].length, 10);

  // Round 2: resumes ONLY the 9 unsettled files -> 90% settled -> interrupted.
  clockMs += 5_000;
  const r2 = provePredecessor({
    predecessor,
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: repo.candidateSha,
    now,
    progressDirectory: progressDir,
    write: (line) => logs.push(line),
  });
  assert.equal(r2.status, 1);
  assert.equal(invocationHistory[1].length, 9);
  assert.equal(invocationHistory[1].includes(repo.testFiles[0]), false,
    'completed file 1 must not repeat in round 2');

  // Round 3: resumes ONLY the final 1 unsettled file -> 100% admitted cleanly!
  clockMs += 5_000;
  const r3 = provePredecessor({
    predecessor,
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: repo.candidateSha,
    now,
    progressDirectory: progressDir,
    write: (line) => logs.push(line),
  });
  assert.equal(r3.status, 0, logs.join(''));
  assert.deepEqual(invocationHistory[2], [repo.testFiles[9]]);

  // Exact membership and ZERO repeated completed invocations across all 3 rounds.
  assert.deepEqual(invocationHistory.map((batch) => batch.length), [10, 9, 1]);
  assert.equal(settledHistory.length, 10);
  assert.deepEqual([...new Set(settledHistory)].sort(), [...repo.testFiles].sort());
  // No already-settled file ever reappeared in any subsequent round's planned batch.
  assert.equal(invocationHistory[1].includes(repo.testFiles[0]), false);
  for (const doneFile of repo.testFiles.slice(0, 9)) {
    assert.equal(invocationHistory[2].includes(doneFile), false);
  }

  // Final report validates cleanly under the report owner with 0 problems and 0 retried passes.
  const finalReport = reportOwner.readExecutionReport(
    path.join(reportRoot, reportOwner.EXECUTION_REPORT_PATH),
  );
  const checked = reportOwner.executionReportProblems(finalReport, {
    sha: repo.candidateSha,
    tree: repo.checkout.tree,
    retryPolicy: reportOwner.RETRY_POLICY.ADMIT_QUALIFIED,
    requiredFiles: repo.testFiles,
    allowPlacement: true,
  });
  assert.deepEqual(checked.problems, []);
  assert.equal(checked.summary.executed, 10);
  assert.equal(checked.summary.passedOnRetry, 0);

  // Zero leftover .round or .tmp files.
  const reportEntries = fs.readdirSync(path.join(reportRoot, 'test-output/reports'));
  assert.equal(reportEntries.some((entry) => entry.endsWith('.round')), false);
  const progressEntries = fs.readdirSync(progressDir);
  assert.equal(progressEntries.some((entry) => entry.endsWith('.tmp')), false);
});

test('Step 3 Stage 2: interrupt after final file and during live cleanup restarts ONLY live check on clean cluster with zero repeated tests', (t) => {
  const repo = createBaseCandidateRepo(t, 4);
  const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-live-progress-'));
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-live-report-'));
  t.after(() => {
    fs.rmSync(progressDir, {recursive: true, force: true});
    fs.rmSync(reportRoot, {recursive: true, force: true});
  });

  let clockMs = 1_700_000_010_000;
  let testRunnerCalls = 0;
  let liveCalls = 0;
  let wroteScope = null;

  const predecessor = makeFakePredecessor({
    repo,
    tests: repo.testFiles,
    runLiveE2e: true,
    runHandler: (files, {env}) => {
      testRunnerCalls += 1;
      writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
        runId: `run-live-${testRunnerCalls}`,
        checkout: repo.checkout,
        planned: files,
        settled: files.map((file) => passRecord(file)),
        complete: true,
        exitStatus: 0,
      });
      return 0;
    },
  });

  const plan = {
    kind: SELECTION_PRECISE,
    inert: false,
    refusalCode: null,
    refusals: [],
    changedPaths: ['scripts/checks/proof-machinery.js'],
    tests: [],
    runLiveE2e: true,
  };
  const decision = {mode: PROOF_MODE.CHANGE_PROOF, reasons: []};

  // Run 1: all 4 tests pass, then live MovieLens fails during cleanup (exit 1).
  const s1 = runDecision(plan, decision, {
    checkoutRoot: repo.dir,
    reportRoot,
    head: () => repo.candidateSha,
    predecessor,
    prepare: () => ({refusals: []}),
    runDuplication: () => 0,
    runLiveE2e: () => {
      liveCalls += 1;
      return 1;
    },
    writeScope: (scope) => {
      wroteScope = scope;
    },
    clearScope: () => {},
    now: () => clockMs,
    progressDirectory: progressDir,
    write: () => {},
  });
  assert.equal(s1, 1);
  assert.equal(testRunnerCalls, 1);
  assert.equal(liveCalls, 1);
  assert.equal(wroteScope, null);

  // Confirm livePhase persisted as FAILED while all 4 tests are completed.
  const stateAfterFail = JSON.parse(
    fs.readFileSync(path.join(progressDir, PREDECESSOR_PROGRESS_FILES.STATE), UTF8),
  );
  assert.equal(stateAfterFail.livePhase.status, LIVE_PHASE_STATUS.FAILED);
  assert.deepEqual(stateAfterFail.completedFiles, repo.testFiles);

  // Run 2: restart after live cleanup failure -> ZERO test calls, ONLY live check runs!
  clockMs += 5_000;
  const s2 = runDecision(plan, decision, {
    checkoutRoot: repo.dir,
    reportRoot,
    head: () => repo.candidateSha,
    predecessor,
    prepare: () => ({refusals: []}),
    runDuplication: () => 0,
    runLiveE2e: () => {
      liveCalls += 1;
      return 0;
    },
    writeScope: (scope) => {
      wroteScope = scope;
    },
    clearScope: () => {},
    now: () => clockMs,
    progressDirectory: progressDir,
    write: () => {},
  });
  assert.equal(s2, 0);
  assert.equal(testRunnerCalls, 1, 'accepted test files must not re-run when retrying live phase');
  assert.equal(liveCalls, 2);
  assert.equal(wroteScope.head, repo.candidateSha);

  const stateAfterPass = JSON.parse(
    fs.readFileSync(path.join(progressDir, PREDECESSOR_PROGRESS_FILES.STATE), UTF8),
  );
  assert.equal(stateAfterPass.livePhase.status, LIVE_PHASE_STATUS.PASSED);
});

test('Step 3 Stage 2: preserves retry budget, admits qualified retryable pass, and blocks non-retryable or exhausted failures', (t) => {
  const repo = createBaseCandidateRepo(t, 7);
  let clockMs = 1_700_000_020_000;
  const now = () => clockMs;

  // Subcase A: retryable infrastructure interruption passes on resume -> admitted qualified,
  // RETRY_FAILED_ONCE_ENV stripped on resume round so budget cannot double.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-retry-ok-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-retry-ok-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    const seenEnvs = [];
    let call = 0;
    const files = repo.testFiles.slice(0, 3);
    const pred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: (batch, {env}) => {
        call += 1;
        seenEnvs.push(env[reportOwner.RETRY_FAILED_ONCE_ENV]);
        if (call === 1) {
          writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
            runId: 'retry-r1',
            checkout: repo.checkout,
            planned: batch,
            settled: [
              passRecord(files[0]),
              failRecord(files[1], ['worker killed by SIGKILL'], {
                signal: 'SIGKILL', status: null, assertions: 0,
              }),
            ],
            complete: false,
            exitStatus: 1,
          });
          return 1;
        }
        assert.deepEqual(batch, [files[1], files[2]]);
        writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
          runId: 'retry-r2',
          checkout: repo.checkout,
          planned: batch,
          settled: batch.map((file) => passRecord(file)),
          complete: true,
          exitStatus: 0,
        });
        return 0;
      },
    });
    const r1 = provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
      env: {...process.env, [reportOwner.RETRY_FAILED_ONCE_ENV]: '1'},
    });
    assert.equal(r1.status, 1);
    clockMs += 2_000;
    const r2 = provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
      env: {...process.env, [reportOwner.RETRY_FAILED_ONCE_ENV]: '1'},
    });
    assert.equal(r2.status, 0);
    assert.equal(seenEnvs[0], '1');
    assert.equal(seenEnvs[1], undefined, 'resume round must strip RETRY_FAILED_ONCE_ENV');
    const finalReport = reportOwner.readExecutionReport(
      path.join(reportRoot, reportOwner.EXECUTION_REPORT_PATH),
    );
    const checked = reportOwner.executionReportProblems(finalReport, {
      sha: repo.candidateSha, tree: repo.checkout.tree,
      retryPolicy: reportOwner.RETRY_POLICY.ADMIT_QUALIFIED,
      requiredFiles: files, allowPlacement: true,
    });
    assert.deepEqual(checked.problems, []);
    assert.equal(checked.qualification.length, 1);
    assert.equal(checked.qualification[0].file, files[1]);
  }

  // Subcase B: retryable failure failing AGAIN exhausts budget -> 3rd run blocked with 0 executions.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-retry-exh-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-retry-exh-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const files = repo.testFiles.slice(0, 2);
    const pred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: (batch, {env}) => {
        calls += 1;
        writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
          runId: `exh-r${calls}`,
          checkout: repo.checkout,
          planned: batch,
          settled: [
            ...(calls === 1 ? [passRecord(files[0])] : []),
            failRecord(files[1], ['worker killed by SIGKILL'], {
              signal: 'SIGKILL', status: null, assertions: 0,
            }),
          ],
          complete: true,
          exitStatus: 1,
        });
        return 1;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(calls, 2);
    // 3rd attempt must block without executing any files.
    const logs = [];
    const r3 = provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir,
      write: (line) => logs.push(line),
    });
    assert.equal(r3.status, 1);
    assert.equal(calls, 2, 'exhausted retry budget must not launch a 3rd run');
    assert.match(logs.join(''), /preserved blocking failure/u);
  }

  // Subcase C: non-retryable assertion failure blocks immediately on 2nd run with 0 executions.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-block-assert-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-block-assert-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const files = repo.testFiles.slice(0, 2);
    const pred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: (batch, {env}) => {
        calls += 1;
        writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
          runId: `assert-r${calls}`,
          checkout: repo.checkout,
          planned: batch,
          settled: [
            passRecord(files[0]),
            failRecord(files[1], ['TAP assertions failed (observed test point)']),
          ],
          complete: true,
          exitStatus: 1,
        });
        return 1;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(calls, 1, 'non-retryable assertion failure must block without re-running');
  }

  // Subcase D: > AUTOMATIC_RERUN_MAX_FILES (6 retryable failures) blocks automatic recovery.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-block-many-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-block-many-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const files = repo.testFiles.slice(0, 7);
    const pred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: (batch, {env}) => {
        calls += 1;
        writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
          runId: `many-r${calls}`,
          checkout: repo.checkout,
          planned: batch,
          settled: [
            passRecord(files[0]),
            ...files.slice(1).map((file) => failRecord(file, ['worker killed by SIGKILL'], {
              signal: 'SIGKILL', status: null, assertions: 0,
            })),
          ],
          complete: true,
          exitStatus: 1,
        });
        return 1;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    const logs = [];
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir,
      write: (line) => logs.push(line),
    }).status, 1);
    assert.equal(calls, 1, 'more than 5 failed files must block automatic recovery');
    assert.match(logs.join(''), /retry budget exhausted/u);
  }
});

test('Step 3 Stage 2: safe refusal on bound-input change, expiry, corrupt write, outstanding obligation, unresolved worker, and older base', async (t) => {
  const repo = createBaseCandidateRepo(t, 3);
  const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-refuse-'));
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-refuse-rep-'));
  t.after(() => {
    fs.rmSync(progressDir, {recursive: true, force: true});
    fs.rmSync(reportRoot, {recursive: true, force: true});
  });

  const clockMs = 1_700_000_050_000;
  const now = () => clockMs;
  const executedBatches = [];
  let round = 0;

  const makePred = (extra = {}) => makeFakePredecessor({
    repo,
    tests: repo.testFiles,
    runHandler: (batch, {env}) => {
      round += 1;
      executedBatches.push([...batch]);
      writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
        runId: `refuse-r${round}`,
        checkout: reportOwner.describeCheckout(repo.dir),
        planned: batch,
        settled: extra.interruptFirst && round === 1 ?
          [passRecord(batch[0])] : batch.map((file) => passRecord(file)),
        complete: !(extra.interruptFirst && round === 1),
        exitStatus: extra.interruptFirst && round === 1 ? 143 : 0,
      });
      return extra.interruptFirst && round === 1 ? 143 : 0;
    },
    ...extra,
  });

  // Seed partial state (1/3 settled).
  assert.equal(provePredecessor({
    predecessor: makePred({interruptFirst: true}),
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: repo.candidateSha,
    now,
    progressDirectory: progressDir,
    write: () => {},
  }).status, 1);
  const statePath = path.join(progressDir, PREDECESSOR_PROGRESS_FILES.STATE);
  const sectionsPath = path.join(progressDir, PREDECESSOR_PROGRESS_FILES.SECTIONS);
  const validStateBackup = fs.readFileSync(statePath, UTF8);
  const validSectionsBackup = fs.readFileSync(sectionsPath, UTF8);

  // 1. Unresolved active worker -> HARD REFUSAL, 0 files executed (never reassigns!).
  const parsedState = JSON.parse(validStateBackup);
  fs.writeFileSync(statePath, JSON.stringify({
    ...parsedState,
    activeWorkers: [{workerId: 'remote-1', host: 'lenovo-laptop', status: 'active'}],
  }));
  const beforeWorkerCount = executedBatches.length;
  const workerLogs = [];
  const workerBlocked = provePredecessor({
    predecessor: makePred(),
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: repo.candidateSha,
    now,
    progressDirectory: progressDir,
    write: (line) => workerLogs.push(line),
  });
  assert.equal(workerBlocked.status, 1);
  assert.equal(executedBatches.length, beforeWorkerCount,
    'unresolved worker must refuse without executing or reassigning any files');
  assert.match(workerLogs.join(''), /unresolved active worker/u);

  // 2. Stale/expired state -> refuses reuse and runs FULL 3-file union fresh.
  fs.writeFileSync(statePath, validStateBackup);
  fs.writeFileSync(sectionsPath, validSectionsBackup);
  const expiredLogs = [];
  const expiredRun = provePredecessor({
    predecessor: makePred(),
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: repo.candidateSha,
    now: () => clockMs + parsedState.binding.policy.ttlMs + 1000,
    progressDirectory: progressDir,
    write: (line) => expiredLogs.push(line),
  });
  assert.equal(expiredRun.status, 0);
  assert.equal(executedBatches.at(-1).length, 3);
  assert.match(expiredLogs.join(''), new RegExp(PREDECESSOR_PROGRESS_REFUSAL.EXPIRED, 'u'));

  // 3. Interrupted/corrupt state.json -> refuses reuse and runs FULL union fresh.
  fs.writeFileSync(statePath, '{"schema":"broken');
  const corruptLogs = [];
  const corruptRun = provePredecessor({
    predecessor: makePred(),
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: repo.candidateSha,
    now,
    progressDirectory: progressDir,
    write: (line) => corruptLogs.push(line),
  });
  assert.equal(corruptRun.status, 0);
  assert.equal(executedBatches.at(-1).length, 3);
  assert.match(corruptLogs.join(''), new RegExp(PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_STATE, 'u'));

  // 4. Outstanding non-test obligation -> refuses reuse and runs FULL union fresh.
  fs.writeFileSync(statePath, JSON.stringify({
    ...parsedState,
    nonTestObligations: {duplication: 'failed', preparation: 'passed'},
  }));
  fs.writeFileSync(sectionsPath, validSectionsBackup);
  const nonTestLogs = [];
  const nonTestRun = provePredecessor({
    predecessor: makePred(),
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: repo.candidateSha,
    now,
    progressDirectory: progressDir,
    write: (line) => nonTestLogs.push(line),
  });
  assert.equal(nonTestRun.status, 0);
  assert.equal(executedBatches.at(-1).length, 3);
  assert.match(
    nonTestLogs.join(''),
    new RegExp(PREDECESSOR_PROGRESS_REFUSAL.NON_TEST_OBLIGATION_OUTSTANDING, 'u'),
  );

  // 5. Varied bound input (new candidate commit -> no cross-candidate substitution!).
  fs.writeFileSync(statePath, validStateBackup);
  fs.writeFileSync(sectionsPath, validSectionsBackup);
  fs.writeFileSync(path.join(repo.dir, 'src/core.js'), 'export const c = 2;\n');
  repo.git(['add', 'src/core.js']);
  repo.git(['commit', '-q', '-m', 'candidate-2']);
  const candidate2Sha = repo.git(['rev-parse', 'HEAD']);
  const crossLogs = [];
  const crossRun = provePredecessor({
    predecessor: makePred(),
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: candidate2Sha,
    now,
    progressDirectory: progressDir,
    write: (line) => crossLogs.push(line),
  });
  assert.equal(crossRun.status, 0);
  assert.equal(executedBatches.at(-1).length, 3,
    'cross-candidate commit must never reuse prior candidate progress');
  assert.match(
    crossLogs.join(''),
    new RegExp(PREDECESSOR_PROGRESS_REFUSAL.CANDIDATE_SHA_MISMATCH, 'u'),
  );

  // 6. Older base without Stage 1 progress support -> runs full union safely.
  const olderPred = makePred({hasProgressSupport: false});
  const olderRun = provePredecessor({
    predecessor: olderPred,
    candidateTests: [],
    checkoutRoot: repo.dir,
    reportRoot,
    sha: candidate2Sha,
    now,
    progressDirectory: progressDir,
    write: () => {},
  });
  assert.equal(olderRun.status, 0);
  assert.equal(executedBatches.at(-1).length, 3);

  // Confirm real git older base 5940e7de5 still reports hasProgressSupport === false.
  const realOld = await loadPredecessor({
    root: process.cwd(),
    base: '5940e7de5c1cadffbdc43ee85ddcebd4278f828b',
    changedPaths: ['scripts/checks/proof-machinery.js'],
    vanishedPaths: new Set(),
  });
  assert.equal(realOld.problem, undefined);
  try {
    assert.equal(realOld.predecessor.hasProgressSupport, false);
  } finally {
    realOld.predecessor.remove();
  }
});

test('Step 3 Stage 2: bounded real child-process SIGTERM interruption persists atomic progress and recovers with zero repeated files', async (t) => {
  const repo = createBaseCandidateRepo(t, 2);
  const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-sigterm-prog-'));
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-sigterm-rep-'));
  const signalFile = path.join(reportRoot, 'file1-settled.marker');
  t.after(() => {
    fs.rmSync(progressDir, {recursive: true, force: true});
    fs.rmSync(reportRoot, {recursive: true, force: true});
  });

  // Replace case-01 (fast pass + writes marker) and case-02 (waits up to 10s unless interrupted).
  fs.writeFileSync(
    path.join(repo.dir, repo.testFiles[0]),
    'import fs from \'node:fs\'; import test from \'node:test\'; ' +
    'import assert from \'node:assert/strict\';\n' +
    'test(\'fast file 1\', () => { assert.equal(1, 1); ' +
    'if (process.env.STEP3_MARKER) fs.writeFileSync(process.env.STEP3_MARKER, \'done\'); });\n',
  );
  fs.writeFileSync(
    path.join(repo.dir, repo.testFiles[1]),
    'import test from \'node:test\'; import assert from \'node:assert/strict\';\n' +
    'test(\'file 2\', async () => {\n' +
    '  if (process.env.STEP3_HOLD_MS) {\n' +
    '    await new Promise((r) => setTimeout(r, Number(process.env.STEP3_HOLD_MS)));\n' +
    '  }\n' +
    '  assert.equal(2, 2);\n' +
    '});\n',
  );
  repo.git(['add', '.']);
  repo.git(['commit', '-q', '-m', 'sigterm-tests']);
  const headSha = repo.git(['rev-parse', 'HEAD']);

  const driverScript = path.join(reportRoot, 'driver.mjs');
  const proofMachineryUrl = pathToFileURL(path.resolve('scripts/checks/proof-machinery.js')).href;
  const retentionUrl = pathToFileURL(path.resolve('scripts/predecessor-progress-retention.js')).href;
  const reportUrl = pathToFileURL(path.resolve('scripts/test-execution-report.js')).href;
  const runFilesUrl = pathToFileURL(path.resolve('scripts/run-test-files.js')).href;

  fs.writeFileSync(driverScript, `
    import {spawnSync} from 'node:child_process';
    import {provePredecessor} from ${JSON.stringify(proofMachineryUrl)};
    import * as progress from ${JSON.stringify(retentionUrl)};
    import * as report from ${JSON.stringify(reportUrl)};
    const tests = ${JSON.stringify(repo.testFiles)};
    const runFiles = (files, {env}) => {
      console.log('DRIVER_RUN:' + JSON.stringify(files));
      const res = spawnSync(process.execPath, [
        ${JSON.stringify(path.resolve('scripts/run-test-files.js'))}, '--jobs=1', ...files,
      ], {cwd: ${JSON.stringify(repo.dir)}, env, stdio: 'inherit'});
      return typeof res.status === 'number' ? res.status : 143;
    };
    const predecessor = {
      base: ${JSON.stringify(repo.baseSha)},
      directory: ${JSON.stringify(repo.dir)},
      hasPlacedRunner: false,
      hasProgressSupport: true,
      progress,
      retained: {required: [], outstanding: []},
      plan: () => ({tests: tests.map((file) => ({path: file})), runLiveE2e: false, refusals: []}),
      planTestPaths: (p) => p.tests.map((e) => e.path),
      runFiles,
      defaultRunFiles: runFiles,
      report,
    };
    const out = provePredecessor({
      predecessor,
      candidateTests: [],
      checkoutRoot: ${JSON.stringify(repo.dir)},
      reportRoot: ${JSON.stringify(reportRoot)},
      sha: ${JSON.stringify(headSha)},
      progressDirectory: ${JSON.stringify(progressDir)},
    });
    process.exit(out.status);
  `, UTF8);
  assert.ok(runFilesUrl.length > 0);

  // Run 1: spawn detached process group, wait for file 1 to settle, send SIGTERM to group.
  const child = spawn(process.execPath, [driverScript], {
    cwd: repo.dir,
    detached: true,
    env: {...process.env, STEP3_MARKER: signalFile, STEP3_HOLD_MS: '10000'},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout1 = '';
  let stderr1 = '';
  child.stdout.on('data', (chunk) => {
    stdout1 += chunk.toString(UTF8);
  });
  child.stderr.on('data', (chunk) => {
    stderr1 += chunk.toString(UTF8);
  });

  const roundSectionsPath = path.join(reportRoot, `${reportOwner.EXECUTION_SECTIONS_PATH}.round`);
  const waitDeadline = Date.now() + 10_000;
  let sentSigterm = false;
  while (Date.now() < waitDeadline && child.exitCode === null) {
    if (fs.existsSync(signalFile) && fs.existsSync(roundSectionsPath) &&
        fs.readFileSync(roundSectionsPath, UTF8).includes('"kind":"file"')) {
      process.kill(-child.pid, 'SIGTERM');
      sentSigterm = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.equal(sentSigterm, true, `file 1 must settle before SIGTERM (stderr=${stderr1})`);

  const exitCode1 = await new Promise((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.once('close', (code) => resolve(code ?? 1));
  });
  assert.notEqual(exitCode1, 0, 'interrupted run must exit nonzero');
  assert.match(stdout1, /DRIVER_RUN:\["test\/unit\/case-01\.test\.js","test\/unit\/case-02\.test\.js"\]/u);

  // Confirm atomic progress persisted with case-01 completed and case-02 unsettled.
  const persisted = JSON.parse(
    fs.readFileSync(path.join(progressDir, PREDECESSOR_PROGRESS_FILES.STATE), UTF8),
  );
  assert.deepEqual(persisted.completedFiles, [repo.testFiles[0]]);
  assert.deepEqual(persisted.unsettledFiles, [repo.testFiles[1]]);

  // Run 2: recovery runs ONLY case-02 (0 repeated runs of case-01!) and exits 0.
  const recovered = spawnSync(process.execPath, [driverScript], {
    cwd: repo.dir,
    env: {...process.env, STEP3_HOLD_MS: '0'},
    encoding: UTF8,
  });
  assert.equal(recovered.status, 0, `${recovered.stdout}\n${recovered.stderr}`);
  assert.match(recovered.stdout, /DRIVER_RUN:\["test\/unit\/case-02\.test\.js"\]/u);
  assert.doesNotMatch(recovered.stdout, /DRIVER_RUN:.*case-01/u);
});

test('Step 3 Stage 2 Round 2: inter-lane stops, 3-round retry, post-final-file truncation, and non-laundering', (t) => {
  const repo = createBaseCandidateRepo(t, 4);
  const now = () => 1_700_000_090_000;

  // 1. Inter-lane deadline stop (exit 124) after Lane 0 passed -> Round 2 resumes Lane 1 & admits,
  // Round 3 reuses complete with 0 extra calls.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f1-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f1-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const batches = [];
    const pred = makeFakePredecessor({
      repo,
      tests: repo.testFiles,
      runHandler: (files, {env}) => {
        calls += 1;
        batches.push([...files]);
        const sf = env[reportOwner.EXECUTION_SECTIONS_ENV];
        if (calls === 1) {
          writeRunSection(sf, {
            runId: 'lane-0', checkout: repo.checkout, planned: files.slice(0, 2),
            settled: files.slice(0, 2).map((f) => passRecord(f)), complete: true, exitStatus: 0,
          });
          return 124;
        }
        writeRunSection(sf, {
          runId: 'lane-1', checkout: repo.checkout, planned: files,
          settled: files.map((f) => passRecord(f)), complete: true, exitStatus: 0,
        });
        return 0;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 0);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 0);
    assert.equal(calls, 2);
    assert.deepEqual(batches[1], repo.testFiles.slice(2));
  }

  // 2. Inter-lane stop R0 -> R1 SIGKILL fail on case-03 -> R2 retries ONLY case-03 -> admits cleanly.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f4a-clean-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f4a-clean-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const batches = [];
    const pred = makeFakePredecessor({
      repo,
      tests: repo.testFiles,
      runHandler: (files, {env}) => {
        calls += 1;
        batches.push([...files]);
        const sf = env[reportOwner.EXECUTION_SECTIONS_ENV];
        if (calls === 1) {
          writeRunSection(sf, {
            runId: 'il-r0', checkout: repo.checkout, planned: files.slice(0, 2),
            settled: files.slice(0, 2).map((f) => passRecord(f)), complete: true, exitStatus: 0,
          });
          return 124;
        }
        if (calls === 2) {
          writeRunSection(sf, {
            runId: 'il-r1', checkout: repo.checkout, planned: files,
            settled: [
              failRecord(files[0], ['worker killed by SIGKILL'], {
                signal: 'SIGKILL', status: null, assertions: 0,
              }),
              passRecord(files[1]),
            ],
            complete: true, exitStatus: 1,
          });
          return 1;
        }
        writeRunSection(sf, {
          runId: 'il-r2', checkout: repo.checkout, planned: files,
          settled: files.map((f) => passRecord(f)), complete: true, exitStatus: 0,
        });
        return 0;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 0);
    assert.deepEqual(batches[2], [repo.testFiles[2]], 'R2 must retry only the failed file');
  }

  // 3. Interrupt after final file settles before END -> Round 2 refuses REUSE_COMPLETE & recovers fresh.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f2-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f2-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const logs = [];
    const files = repo.testFiles.slice(0, 2);
    const pred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: (batch, {env}) => {
        calls += 1;
        writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
          runId: `trunc-${calls}`, checkout: repo.checkout, planned: batch,
          settled: batch.map((f) => passRecord(f)),
          complete: calls > 1,
          exitStatus: calls === 1 ? 143 : 0,
        });
        return calls === 1 ? 143 : 0;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: (l) => logs.push(l),
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: (l) => logs.push(l),
    }).status, 0);
    assert.equal(calls, 2);
    assert.match(logs.join(''), /prior-runs-not-admissible/u);
  }

  // 4. Single-round runner exit 143 after complete run -> never laundered into exit 0 on Round 2.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f6a-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f6a-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const files = repo.testFiles.slice(0, 2);
    const pred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: (batch, {env}) => {
        calls += 1;
        writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
          runId: `launder-${calls}`, checkout: repo.checkout, planned: batch,
          settled: batch.map((f) => passRecord(f)), complete: true, exitStatus: 0,
        });
        return 143;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: () => {},
    }).status, 1);
    assert.equal(calls, 2, 'nonzero command exit must not reuse-complete into green');
    const rep = reportOwner.readExecutionReport(
      path.join(reportRoot, reportOwner.EXECUTION_REPORT_PATH),
    );
    assert.equal(rep.commands[0].exitStatus, 143);
  }
});

test('Step 3 Stage 2 Round 2: truncated-then-fail fresh fallback, cross-round >5 retry block, ledger wiring, and cleanup', (t) => {
  const repo = createBaseCandidateRepo(t, 8);
  const now = () => 1_700_000_095_000;

  // 1. Truncated R0 -> R1 SIGKILL fail on unexecuted file -> R2 refuses inadmissible partial reuse & passes fresh.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f4a-trunc-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f4a-trunc-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const logs = [];
    const files = repo.testFiles.slice(0, 4);
    const pred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: (batch, {env}) => {
        calls += 1;
        const sf = env[reportOwner.EXECUTION_SECTIONS_ENV];
        if (calls === 1) {
          writeRunSection(sf, {
            runId: 'tr-r0', checkout: repo.checkout, planned: batch,
            settled: [passRecord(batch[0])], complete: false, exitStatus: 143,
          });
          return 143;
        }
        if (calls === 2) {
          writeRunSection(sf, {
            runId: 'tr-r1', checkout: repo.checkout, planned: batch,
            settled: [
              failRecord(batch[0], ['worker killed by SIGKILL'], {
                signal: 'SIGKILL', status: null, assertions: 0,
              }),
              passRecord(batch[1]),
              passRecord(batch[2]),
            ],
            complete: true, exitStatus: 1,
          });
          return 1;
        }
        writeRunSection(sf, {
          runId: 'tr-r2', checkout: repo.checkout, planned: batch,
          settled: batch.map((f) => passRecord(f)), complete: true, exitStatus: 0,
        });
        return 0;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: (l) => logs.push(l),
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: (l) => logs.push(l),
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: (l) => logs.push(l),
    }).status, 0);
    assert.equal(calls, 3);
    assert.match(logs.join(''), /prior-interruption-retry-requires-fresh-run/u);
  }

  // 2. Cross-round retry budget (>5 files: 3 fail R0 -> pass R1 + 3 fail R1) blocks R2 with 0 executions,
  // even when predecessor returns empty retryCounts like Stage 1 base 0a2e00b6b.
  {
    const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f4b-'));
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f4b-rep-'));
    t.after(() => {
      fs.rmSync(progressDir, {recursive: true, force: true});
      fs.rmSync(reportRoot, {recursive: true, force: true});
    });
    let calls = 0;
    const logs = [];
    const stage1LikeProgress = {
      ...PROGRESS_OWNER,
      loadPredecessorProgress: (args) => {
        const res = loadPredecessorProgress(args);
        return res.ok ? {...res, retryCounts: {}} : res;
      },
    };
    const pred = makeFakePredecessor({
      repo,
      tests: repo.testFiles,
      progress: stage1LikeProgress,
      runHandler: (batch, {env}) => {
        calls += 1;
        const sf = env[reportOwner.EXECUTION_SECTIONS_ENV];
        if (calls === 1) {
          writeRunSection(sf, {
            runId: 'cr-r0', checkout: repo.checkout, planned: batch,
            settled: batch.slice(0, 3).map((f) => failRecord(f, ['worker killed by SIGKILL'], {
              signal: 'SIGKILL', status: null, assertions: 0,
            })),
            complete: false, exitStatus: 1,
          });
          return 1;
        }
        writeRunSection(sf, {
          runId: 'cr-r1', checkout: repo.checkout, planned: batch,
          settled: [
            ...batch.slice(0, 3).map((f) => passRecord(f)),
            ...batch.slice(3, 6).map((f) => failRecord(f, ['worker killed by SIGKILL'], {
              signal: 'SIGKILL', status: null, assertions: 0,
            })),
          ],
          complete: false, exitStatus: 1,
        });
        return 1;
      },
    });
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: (l) => logs.push(l),
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: (l) => logs.push(l),
    }).status, 1);
    assert.equal(provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, progressDirectory: progressDir, write: (l) => logs.push(l),
    }).status, 1);
    assert.equal(calls, 2, '6 failed files across rounds must block R2 with 0 executions');
    assert.match(logs.join(''), /retry budget exhausted/u);
  }

  // 3. Default progressDirectory=null wires RETRY_LEDGER_ENV into predecessorProgressDirectory on Round 0,
  // and throwing runner cleans up .round file cleanly.
  {
    const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f5-rep-'));
    t.after(() => fs.rmSync(reportRoot, {recursive: true, force: true}));
    let seenLedger = null;
    const files = repo.testFiles.slice(0, 2);
    const pred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: (batch, {env}) => {
        seenLedger = env[RETRY_LEDGER_ENV];
        writeRunSection(env[reportOwner.EXECUTION_SECTIONS_ENV], {
          runId: 'f5-r0', checkout: repo.checkout, planned: batch,
          settled: batch.map((f) => passRecord(f)), complete: true, exitStatus: 0,
        });
        return 0;
      },
    });
    const out = provePredecessor({
      predecessor: pred, candidateTests: [], checkoutRoot: repo.dir, reportRoot,
      sha: repo.candidateSha, now, write: () => {},
      env: {...process.env, [reportOwner.RETRY_FAILED_ONCE_ENV]: '1'},
    });
    assert.equal(out.status, 0);
    assert.ok(seenLedger && seenLedger.startsWith(out.progressState.directory),
      `expected retry ledger inside persisted progress dir, got ${seenLedger}`);

    // Throw inside runner -> .round file must not leak (isolated progress dir so
    // the completed state above cannot short-circuit via REUSE_COMPLETE when
    // LAGRANGE_RETRY_FAILED_ONCE is already set in ambient env).
    const throwReportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f6b-rep-'));
    const throwProgressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f6b-prog-'));
    t.after(() => {
      fs.rmSync(throwReportRoot, {recursive: true, force: true});
      fs.rmSync(throwProgressDir, {recursive: true, force: true});
    });
    const throwingPred = makeFakePredecessor({
      repo,
      tests: files,
      runHandler: () => {
        throw new Error('boom');
      },
    });
    assert.throws(() => provePredecessor({
      predecessor: throwingPred, candidateTests: [], checkoutRoot: repo.dir,
      reportRoot: throwReportRoot, sha: repo.candidateSha, now,
      progressDirectory: throwProgressDir, write: () => {},
    }), /boom/u);
    const entries = fs.readdirSync(path.join(throwReportRoot, 'test-output/reports'));
    assert.equal(entries.some((name) => name.endsWith('.round')), false,
      `leaked .round file in ${entries.join(', ')}`);
  }
});

test('Step 3 Stage 2 Round 2: SIGTERM stops multi-lane execution, preserves signal reason, and never swallows parent SIGTERM', async (t) => {
  // 1. runClassifiedTestFiles stops immediately on SIGTERM (exit 143) while preserving SIGKILL keep-going.
  const callsSigterm = [];
  const linesSigterm = [];
  const noResDir = path.join(os.tmpdir(), `step3-s2-no-res-${process.pid}`);
  const statusSigterm = runClassifiedTestFiles(
    ['test/address/address-manager.test.js', 'test/integration/admin-cdc-propagation.integration.test.js'],
    {
      root: process.cwd(),
      env: {...process.env, LAGRANGE_SKIP_THERMAL_WAIT: '1'},
      reservationOptions: {dir: noResDir},
      write: (line) => linesSigterm.push(line),
      spawn(_cmd, args) {
        callsSigterm.push(args.at(-1));
        return {status: null, signal: 'SIGTERM'};
      },
    },
  );
  assert.equal(statusSigterm, 143);
  assert.equal(callsSigterm.length, 1, 'SIGTERM on Lane 1 must prevent Lane 2 launch');
  assert.match(linesSigterm.join(''), /# signal-SIGTERM: 1 file\(s\) not run:/u);

  // 2. Parent-only SIGTERM during blocking spawnSync is NOT swallowed by executeWithSignalCapture.
  const recoveryUrl = pathToFileURL(path.resolve('scripts/checks/proof-machinery-recovery.js')).href;
  const parentOnly = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `
      import {spawnSync} from 'node:child_process';
      import {executeWithSignalCapture} from ${JSON.stringify(recoveryUrl)};
      executeWithSignalCapture(() => {
        const res = spawnSync(process.execPath, [
          '-e', 'process.kill(' + process.pid + ', "SIGTERM"); setTimeout(() => {}, 50);',
        ]);
        return res.status ?? 1;
      });
    `,
  ], {encoding: UTF8});
  assert.equal(parentOnly.signal, 'SIGTERM', 'parent-only SIGTERM must not be swallowed into exit 0');

  // 3. Process-group SIGTERM with abortIfSignaled prevents Lane 2 launch and captures SIGTERM.
  const drvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-s2-r2-f3-'));
  t.after(() => fs.rmSync(drvDir, {recursive: true, force: true}));
  const m1 = path.join(drvDir, 'lane1');
  const m2 = path.join(drvDir, 'lane2');
  const drv = path.join(drvDir, 'multi-lane.mjs');
  fs.writeFileSync(drv, `
    import {spawnSync} from 'node:child_process';
    import fs from 'node:fs';
    import {abortIfSignaled, executeWithSignalCapture} from ${JSON.stringify(recoveryUrl)};
    const ran = executeWithSignalCapture(() => {
      fs.writeFileSync(${JSON.stringify(m1)}, '1');
      const l1 = abortIfSignaled(spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']));
      fs.writeFileSync(${JSON.stringify(m2)}, '2');
      const l2 = abortIfSignaled(spawnSync(process.execPath, ['-e', 'process.exit(0)']));
      return l1.status || l2.status || 0;
    });
    console.log(JSON.stringify(ran));
  `, UTF8);
  const child = spawn(process.execPath, [drv], {detached: true, stdio: ['ignore', 'pipe', 'pipe']});
  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk.toString(UTF8);
  });
  const dl = Date.now() + 5000;
  while (Date.now() < dl && !fs.existsSync(m1)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 150));
  process.kill(-child.pid, 'SIGTERM');
  await new Promise((r) => child.once('close', r));
  assert.equal(fs.existsSync(m2), false, 'abortIfSignaled must prevent Lane 2 launch on SIGTERM');
  assert.deepEqual(JSON.parse(out.trim()), {status: 143, interruptedSignal: 'SIGTERM'});
});
