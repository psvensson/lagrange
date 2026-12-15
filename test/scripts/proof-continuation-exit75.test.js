// Focused regression & acceptance suite for proof-continuation reconciliation
// of complete:true / exitStatus:75 (dispatch-gate thermal & controller-
// reservation refusals), unexecuted planned files, repeated interruptions,
// delta continuation, malformed reports, unexplained nonzero exits, non-test
// obligations, zero-assertion passes, and conflicting evidence.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  IMPACT_CONTRACTS_PATH, PROOF_MODE, SAFETY_SPINE_PATH,
} from '../../scripts/checks/change-selection-constants.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {gitProcessEnvironment} from '../../scripts/checks/git-process-environment.js';
import {
  IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH,
} from '../../scripts/checks/impact-proof-cone-constants.js';
import {runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {buildManifest as buildPrimaryManifest}
  from '../../scripts/checks/test-primary-classification.js';
import {
  CONVERGENCE_PROBES_SHARD_PATH, PRIMARY_CLASS_MANIFEST_PATH,
} from '../../scripts/checks/test-primary-classification-constants.js';
import {SUBSYSTEM_MANIFEST_PATH}
  from '../../scripts/checks/test-subsystem-classification-constants.js';
import {THERMAL_REFUSAL, THERMAL_REFUSAL_EXIT}
  from '../../scripts/checks/wait-for-thermal-headroom.js';
import {
  CONTROLLER_RESERVATION_REFUSAL, CONTROLLER_RESERVATION_REFUSAL_EXIT,
} from '../../scripts/lab/controller-reservation.js';
import {
  EXECUTION_REPORT_CONFLICT_ERROR, PLACEMENT_EXECUTION_REPORT_PREFIX,
  createLiveExecutionReportRelay,
} from '../../scripts/lab/placement-execution-report-relay.js';
import {CORPUS_FULL_PROOF, validatedExecution} from '../../scripts/proof-authority.js';
import {runTestFiles} from '../../scripts/run-test-files.js';
import {GATE_DECISION} from '../../scripts/test-dispatch-gate.js';
import {evaluateCandidateDelta} from '../../scripts/test-execution-delta.js';
import {
  CONTINUATION_OUTCOME, CONTINUATION_REFUSAL, EXECUTION_PROBLEM, EXECUTION_SECTIONS_ENV,
  RETRY_POLICY, SECTION_KIND, appendExecutionSection, buildExecutionReport, continuationPlan,
  executionReportProblems, readExecutionRuns,
} from '../../scripts/test-execution-report.js';
import {describeEnvelope, retentionDirectory} from '../../scripts/test-execution-retention.js';
import {executionSections} from '../../scripts/test-execution-sections.js';
import {
  FIRST_FAILURE, REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C, failedResult, passingResult,
} from './execution-report-fixture.js';
import {SENTINEL_REGISTRY, SENTINEL_TEST} from './sentinel-impact-registry-fixture.js';

const UTF8 = 'utf8';
const REPORT_FILE_D = 'test/d.test.js';
const SUBJECT = Object.freeze({sha: 'a'.repeat(40), tree: 'b'.repeat(40)});
const SUBJECT_CHECKOUT = Object.freeze({head: SUBJECT.sha, tree: SUBJECT.tree, clean: true});
const QUIET_HOST = Object.freeze({waitedMs: 0, load: 0.1, skipped: false});
const CONE_DECISION = Object.freeze({mode: PROOF_MODE.CHANGE_PROOF, reasons: []});
const FULL_DECISION = Object.freeze({mode: PROOF_MODE.FULL_CORPUS, reasons: []});
const TEST_A = 'test/query/alpha.test.js';
const TEST_B = 'test/raft/beta.test.js';
const TEST_C = 'test/raft/gamma.test.js';
const SRC_A = 'src/query/alpha.js';
const SRC_B = 'src/raft/beta.js';
const SRC_C = 'src/raft/gamma.js';
const ALL_DELTA_TESTS = Object.freeze([TEST_A, TEST_B, TEST_C]);
const SEAL_DIGESTS = Object.freeze({
  schemaVersion: 1, importGraphSchemaVersion: 1, sourceDigest: '1'.repeat(64),
  producerInputDigest: '2'.repeat(64), resolverStateDigest: '3'.repeat(64),
  snapshotDigest: '4'.repeat(64),
});

function writeFile(root, relative, content) {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content, UTF8);
}

const DEFAULT_EXIT75 = Object.freeze({
  sha: SUBJECT.sha, tree: SUBJECT.tree,
  planned: [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C],
  results: [passingResult(REPORT_FILE_A)],
  omitResults: false, exitStatus: THERMAL_REFUSAL_EXIT,
  runId: 'run-75', label: 'full-corpus', complete: true,
});

function exit75Report(overrides = {}) {
  const opts = {...DEFAULT_EXIT75, ...overrides};
  const run = {
    runId: opts.runId, complete: opts.complete,
    checkout: {head: opts.sha, tree: opts.tree, clean: true},
    argv: opts.planned, planned: opts.planned, exitStatus: opts.exitStatus,
  };
  if (!opts.omitResults) run.results = opts.results;
  if (opts.settled !== undefined) run.settled = opts.settled;
  return buildExecutionReport({
    candidate: {sha: opts.sha, tree: opts.tree, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'exit75-repro'},
    commands: [{
      label: opts.label, argv: ['node'], exitStatus: opts.exitStatus,
      obligation: 'test-execution', runs: [opts.runId],
    }],
    planned: opts.planned, runs: [run],
  });
}

function repoFixture(t, files = [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C, REPORT_FILE_D]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exit75-cont-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Exit75 Fixture');
  git('config', 'user.email', 'exit75@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  for (const file of files) writeFile(root, file, '// test\n');
  writeFile(root, '.gitignore', 'test-output/\n.tap/\n');
  writeFile(root, 'package.json', JSON.stringify({
    scripts: {'test:all': 'node scripts/run-classified-test-files.js --primary unit'},
  }));
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  const sha = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  return {root, git, files, sha, tree, directory: () => retentionDirectory(root, sha, files)};
}

function makeConePlan(files, changedPaths = ['src/x.js']) {
  return {
    kind: 'PRECISE', refusalCode: null, refusals: [], changedPaths,
    spineCount: 1, selectedCount: files.length, runLiveE2e: false,
    tests: files.map((file) => ({path: file, reasons: ['r']})),
  };
}

function emitRunSection(sections, {sha, tree, root, runId, planned, results, exitStatus,
  complete = true}) {
  appendExecutionSection(sections, {
    kind: SECTION_KIND.START, runId, planned, argv: planned,
    checkout: {head: sha, tree, clean: true}, envelope: describeEnvelope(root),
  });
  for (const result of results) {
    appendExecutionSection(sections, {kind: SECTION_KIND.FILE, runId, result});
  }
  if (complete) {
    appendExecutionSection(sections, {kind: SECTION_KIND.END, runId, exitStatus, results});
  }
}

function readReport(root) {
  return JSON.parse(fs.readFileSync(
    path.join(root, 'test-output/reports/execution-report.json'), UTF8));
}

function deltaFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exit75-delta-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const git = (...args) => execGit(args, {
    cwd: root, encoding: UTF8, env: gitProcessEnvironment(),
  }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Delta Exit75');
  git('config', 'user.email', 'delta75@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFile(root, '.gitignore', 'test-output/\n.tap/\n');
  writeFile(root, 'package.json', JSON.stringify({
    type: 'module', scripts: {'test:all': 'node scripts/run-classified-test-files.js'},
  }, null, 2) + '\n');
  writeFile(root, SRC_A, 'export const a = 1;\n');
  writeFile(root, SRC_B, 'export const b = 1;\n');
  writeFile(root, SRC_C, 'export const c = 1;\n');
  writeFile(root, TEST_A, 'import {a} from \'../../src/query/alpha.js\';\nexport {a};\n');
  writeFile(root, TEST_B, 'import {b} from \'../../src/raft/beta.js\';\nexport {b};\n');
  writeFile(root, TEST_C, 'import {c} from \'../../src/raft/gamma.js\';\nexport {c};\n');
  writeFile(root, 'src/sentinel/a.js', 'export const a = 1;\n');
  writeFile(root, 'src/sentinel/b.js', 'export const b = 1;\n');
  writeFile(root, SENTINEL_TEST, '// sentinel\n');
  const classes = {
    [TEST_A]: 'query-sql', [TEST_B]: 'storage-raft', [TEST_C]: 'storage-raft',
    [SENTINEL_TEST]: 'test-infrastructure',
  };
  writeFile(root, SUBSYSTEM_MANIFEST_PATH,
    `${JSON.stringify({schemaVersion: 1, classes, observations: {}}, null, 2)}\n`);
  writeFile(root, CONVERGENCE_PROBES_SHARD_PATH, '\n');
  writeFile(root, PRIMARY_CLASS_MANIFEST_PATH,
    `${JSON.stringify(buildPrimaryManifest(root), null, 2)}\n`);
  writeFile(root, SAFETY_SPINE_PATH, `${JSON.stringify({tests: [TEST_A]}, null, 2)}\n`);
  writeFile(root, IMPACT_CONTRACTS_PATH, `${JSON.stringify(SENTINEL_REGISTRY, null, 2)}\n`);
  writeFile(root, 'test/manifests/developer-smoke-proof-manifest.json',
    JSON.stringify({commands: [{id: 'smoke', executable: 'npx', argv: ['tap', TEST_A]}]}) + '\n');
  writeFile(root, IMPORT_GRAPH_SEAL_PATH, `${JSON.stringify(SEAL_DIGESTS, null, 2)}\n`);
  writeFile(root, IMPORT_GRAPH_PATH, `${JSON.stringify({
    ...SEAL_DIGESTS, importers: {[SRC_A]: [TEST_A], [SRC_B]: [TEST_B], [SRC_C]: [TEST_C]},
  }, null, 2)}\n`);
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return {sha: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}')};
  };
  return {root, git, commit, c1: commit('c1')};
}

// ---- 1. Real runner complete:true / exitStatus:75 (thermal & reservation) ----

for (const [label, refusal, status] of [
  ['thermal refusal', THERMAL_REFUSAL, THERMAL_REFUSAL_EXIT],
  ['controller-reservation refusal', CONTROLLER_RESERVATION_REFUSAL,
    CONTROLLER_RESERVATION_REFUSAL_EXIT],
]) {
  test(`real runner emits complete:true exitStatus:${status} on ${label} and continuation admits only unexecuted files cleanly`, async (t) => {
    assert.equal(status, 75, 'both thermal and controller-reservation share exit 75');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-exit75-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const sectionsFile = path.join(dir, 'sections.ndjson');
    const files = [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C];
    const sections = executionSections(files, {
      ...process.env, [EXECUTION_SECTIONS_ENV]: sectionsFile,
    });
    let ran = 0;
    const summary = await runTestFiles(files, {
      jobs: 1,
      print: false,
      onSettled: sections.settled,
      runFile: async (file) => {
        ran += 1;
        return {file, ok: true, assertions: 4, reasons: []};
      },
      dispatchGate: {
        isDue: () => ran >= 1,
        admit: async () => ({decision: GATE_DECISION.REFUSE, refusal, status}),
      },
    });
    assert.equal(summary.refusal.refusal, refusal);
    assert.equal(summary.refusal.status, 75);
    assert.deepEqual(summary.notRun, [REPORT_FILE_B, REPORT_FILE_C]);
    sections.end(summary, new Map(), summary.refusal.status);

    const [recordedRun] = readExecutionRuns(sectionsFile);
    assert.equal(recordedRun.complete, true, 'END section marks complete:true');
    assert.equal(recordedRun.exitStatus, 75);
    assert.deepEqual(recordedRun.planned, files);
    assert.equal(recordedRun.results.length, 1);

    const report = buildExecutionReport({
      candidate: {sha: SUBJECT.sha, tree: SUBJECT.tree, clean: true, identity: null},
      producer: {kind: 'local-corpus', id: `test-${refusal}`},
      commands: [{
        label: 'local-corpus', argv: ['node'], exitStatus: 75,
        obligation: 'test-execution', runs: [recordedRun.runId],
      }],
      planned: files,
      runs: [{...recordedRun, checkout: {...SUBJECT_CHECKOUT}}],
    });
    const plan = continuationPlan(report, {...SUBJECT, planned: files});
    assert.equal(plan.outcome, CONTINUATION_OUTCOME.CONTINUE);
    assert.deepEqual(plan.failed, []);
    assert.deepEqual(plan.interrupted, []);
    assert.deepEqual(plan.unexecuted, [REPORT_FILE_B, REPORT_FILE_C]);
    assert.deepEqual(plan.files, [REPORT_FILE_B, REPORT_FILE_C]);
    assert.deepEqual(plan.spent, []);

    const contRun = {
      runId: 'cont-1', complete: true, checkout: {...SUBJECT_CHECKOUT},
      argv: plan.files, planned: plan.files, exitStatus: 0,
      results: plan.files.map((file) => passingResult(file)),
    };
    const composed = {
      ...report,
      commands: [...report.commands, {
        label: 'continuation', argv: ['node'], exitStatus: 0,
        obligation: 'test-execution', runs: ['cont-1'],
      }],
      runs: [...report.runs, contRun],
      continuation: {
        files: plan.files, rounds: [{runs: ['cont-1'], trigger: 'automatic'}], of: 'e'.repeat(64),
      },
    };
    for (const retryPolicy of [RETRY_POLICY.REFUSE, RETRY_POLICY.ADMIT_QUALIFIED]) {
      const checked = executionReportProblems(composed, {...SUBJECT, retryPolicy});
      assert.deepEqual(checked.problems, [], `${label} (${retryPolicy})`);
      assert.deepEqual(checked.qualification, [], 'unexecuted files pass cleanly, not qualified');
      assert.equal(checked.summary.passedOnRetry, 0);
    }
  });
}

// ---- 2. Same-SHA continuation end-to-end (>5 unexecuted, clean receipt, no budget burn) ----

test('same-SHA continuation after complete:true exitStatus:75 with >5 unexecuted files retains passes and mints clean receipt', (t) => {
  const many = Array.from({length: 8}, (_, index) => `test/m-${index}.test.js`);
  const fx = repoFixture(t, many);
  const calls = [];
  const recorded = [];
  const lines = [];
  const first = runDecision(makeConePlan(many), FULL_DECISION, {
    head: () => fx.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: (sha) => recorded.push(sha), runLiveE2e: () => 0, log: (line) => lines.push(line),
    runFull: ({env}) => {
      calls.push([...many]);
      emitRunSection(env[EXECUTION_SECTIONS_ENV], {
        sha: fx.sha, tree: fx.tree, root: fx.root, runId: 'run-75',
        planned: many, results: [passingResult(many[0]), passingResult(many[1])], exitStatus: 75,
      });
      return 75;
    },
    runCone: () => assert.fail('must not call runCone during full run'),
  });
  assert.equal(first, 75);
  assert.deepEqual(recorded, []);

  const second = runDecision(makeConePlan(many), FULL_DECISION, {
    head: () => fx.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: (sha) => recorded.push(sha), runLiveE2e: () => 0, log: (line) => lines.push(line),
    runFull: () => assert.fail('must not re-run whole corpus'),
    runCone: (files, {env}) => {
      calls.push([...files]);
      emitRunSection(env[EXECUTION_SECTIONS_ENV], {
        sha: fx.sha, tree: fx.tree, root: fx.root, runId: 'run-cont',
        planned: files, results: files.map((file) => passingResult(file)), exitStatus: 0,
      });
      return 0;
    },
  });
  assert.equal(second, 0, lines.join(''));
  assert.deepEqual(calls, [many, many.slice(2)], 'executes ONLY the 6 unexecuted files');
  assert.deepEqual(recorded, [fx.sha]);
  assert.doesNotMatch(lines.join(''), /# finding continued/u, 'unexecuted files are not failure findings');
  const report = readReport(fx.root);
  const exec = validatedExecution({proofId: CORPUS_FULL_PROOF, sha: fx.sha, report, cwd: fx.root});
  assert.equal(exec.qualification, undefined, 'clean pass carries no qualification');
  assert.equal(exec.summary.passedOnRetry, 0);
});

// ---- 3. Same-command multi-run placement re-placement ----

test('same-command multi-run placement re-placement forgives earlier unexecuted shard run but never forgives failed shard run', () => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C];
  const baseRuns = [
    {
      runId: 'run-hostA', complete: true, checkout: {...SUBJECT_CHECKOUT},
      argv: planned, planned, exitStatus: 75, results: [passingResult(REPORT_FILE_A)],
    },
    {
      runId: 'run-fallback', complete: true, checkout: {...SUBJECT_CHECKOUT},
      argv: [REPORT_FILE_B, REPORT_FILE_C], planned: [REPORT_FILE_B, REPORT_FILE_C],
      exitStatus: 75, results: [passingResult(REPORT_FILE_B)],
    },
    {
      runId: 'run-cont', complete: true, checkout: {...SUBJECT_CHECKOUT},
      argv: [REPORT_FILE_C], planned: [REPORT_FILE_C], exitStatus: 0,
      results: [passingResult(REPORT_FILE_C)],
    },
  ];
  const report = buildExecutionReport({
    candidate: {...SUBJECT, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'placement-replacement'},
    commands: [
      {label: 'full-corpus', argv: ['node'], exitStatus: 75, obligation: 'test-execution',
        runs: ['run-hostA', 'run-fallback']},
      {label: 'continuation', argv: ['node'], exitStatus: 0, obligation: 'test-execution',
        runs: ['run-cont']},
    ],
    planned, runs: baseRuns,
    continuation: {
      files: [REPORT_FILE_C], rounds: [{runs: ['run-cont'], trigger: 'automatic'}],
      of: 'e'.repeat(64),
    },
  });
  const ok = executionReportProblems(report, {
    ...SUBJECT, retryPolicy: RETRY_POLICY.REFUSE,
  });
  assert.deepEqual(ok.problems, [], 'same-command fallback pass accounts for unexecuted file B');

  // Contrast: if run-hostA actually FAILED B (not unexecuted), run-fallback passing B must NOT forgive it!
  const failedInstead = JSON.parse(JSON.stringify(report));
  failedInstead.runs[0].results.push(failedResult(REPORT_FILE_B));
  const refusedFailed = executionReportProblems(failedInstead, {
    ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  });
  assert.ok(refusedFailed.problems.some((p) => p.code === EXECUTION_PROBLEM.PLANNED_FILE_FAILED));
  assert.ok(refusedFailed.problems.some((p) => p.code === EXECUTION_PROBLEM.RUN_FAILED &&
    p.detail.includes('run-hostA')));
});

// ---- 4. Repeated interruptions (exit 75 -> exit 75 -> truncated -> pass) & mixed budgets ----

test('repeated interruptions preserve original passes, first failures, and retry budgets across rounds', (t) => {
  const fx = repoFixture(t);
  const calls = [];
  const log = [];
  const step = (fn) => runDecision(makeConePlan(fx.files), CONE_DECISION, {
    head: () => fx.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: (line) => log.push(line),
    runCone: (files, {env}) => {
      calls.push([...files]);
      return fn(files, env[EXECUTION_SECTIONS_ENV]);
    },
  });

  // Initial run (exit 75): A passes, B fails (attempt 1), C & D unexecuted.
  assert.equal(step((files, sections) => {
    emitRunSection(sections, {
      sha: fx.sha, tree: fx.tree, root: fx.root, runId: 'r0', planned: files,
      results: [passingResult(REPORT_FILE_A), failedResult(REPORT_FILE_B)], exitStatus: 75,
    });
    return 75;
  }), 75);

  // Round 1 (automatic, exit 75): runs [B, C, D]; B passes (retry 1), C fails (1st-ever!), D unexecuted.
  assert.equal(step((files, sections) => {
    emitRunSection(sections, {
      sha: fx.sha, tree: fx.tree, root: fx.root, runId: 'r1', planned: files,
      results: [passingResult(REPORT_FILE_B), failedResult(REPORT_FILE_C)], exitStatus: 75,
    });
    return 75;
  }), 1);
  assert.doesNotMatch(log.join(''), /test\/d\.test\.js failed again/u,
    'unexecuted D must not be reported as failed again');

  // Verify C has NOT spent its retry budget (it only ran once!) and D is still unexecuted.
  const afterR1 = continuationPlan(readReport(fx.root), {...fx, planned: fx.files});
  assert.equal(afterR1.outcome, CONTINUATION_OUTCOME.CONTINUE);
  assert.deepEqual(afterR1.failed, [REPORT_FILE_C]);
  assert.deepEqual(afterR1.unexecuted, [REPORT_FILE_D]);
  assert.deepEqual(afterR1.spent, []);

  // Round 2 (automatic, truncated): runs [C, D]; D settles cleanly, C cut short before settling.
  assert.equal(step((files, sections) => {
    emitRunSection(sections, {
      sha: fx.sha, tree: fx.tree, root: fx.root, runId: 'r2', planned: files,
      results: [passingResult(REPORT_FILE_D)], exitStatus: 1, complete: false,
    });
    return 1;
  }), 1);

  // Round 3 (automatic, passes): runs ONLY [C]; C clears on its 1st retry!
  assert.equal(step((files, sections) => {
    emitRunSection(sections, {
      sha: fx.sha, tree: fx.tree, root: fx.root, runId: 'r3', planned: files,
      results: [passingResult(REPORT_FILE_C)], exitStatus: 0,
    });
    return 0;
  }), 0);

  assert.deepEqual(calls, [
    [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C, REPORT_FILE_D],
    [REPORT_FILE_B, REPORT_FILE_C, REPORT_FILE_D],
    [REPORT_FILE_C, REPORT_FILE_D],
    [REPORT_FILE_C],
  ]);
  const finalReport = readReport(fx.root);
  const checked = executionReportProblems(finalReport, {
    sha: fx.sha, tree: fx.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.qualification.map((q) => [q.file, q.clearedBy, q.attempts.length]), [
    [REPORT_FILE_B, 'continuation', 2],
    [REPORT_FILE_C, 'continuation', 2],
  ], 'only actually failed files B and C are qualified; A and D pass cleanly');
  assert.deepEqual(checked.qualification[0].attempts[0].reasons, [FIRST_FAILURE]);
});

// ---- 5. Corrected-candidate delta continuation after complete:true / exitStatus:75 ----

test('delta continuation after complete:true exitStatus:75 reuses passes, runs only outstanding/changed, and preserves retry budgets', (t) => {
  const fx = deltaFixture(t);
  const calls = [];
  const runAt = (commit, changedPaths, fn) => runDecision(
    makeConePlan(ALL_DELTA_TESTS, changedPaths), CONE_DECISION, {
      head: () => commit.sha, checkoutRoot: fx.root, reportRoot: fx.root,
      runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
      record: () => {}, runLiveE2e: () => 0, log: () => {},
      runCone: (files, {env}) => {
        calls.push([...files]);
        return fn(files, env[EXECUTION_SECTIONS_ENV], commit);
      },
    });

  // C1 exits 75: TEST_A passes, TEST_B fails (1 attempt), TEST_C unexecuted.
  assert.equal(runAt(fx.c1, [SRC_B], (files, sections, commit) => {
    emitRunSection(sections, {
      sha: commit.sha, tree: commit.tree, root: fx.root, runId: 'c1-75', planned: files,
      results: [passingResult(TEST_A), failedResult(TEST_B)], exitStatus: 75,
    });
    return 75;
  }), 75);

  // C2 makes an unrelated docs edit: TEST_A is reused, [TEST_B, TEST_C] run!
  // TEST_B keeps its C1 failure (passed-qualified), TEST_C passes cleanly (not qualified).
  writeFile(fx.root, 'docs/note.md', 'note\n');
  const c2 = fx.commit('unrelated docs edit');
  assert.equal(runAt(c2, [SRC_B, 'docs/note.md'], (files, sections, commit) => {
    emitRunSection(sections, {
      sha: commit.sha, tree: commit.tree, root: fx.root, runId: 'c2-delta', planned: files,
      results: files.map((file) => passingResult(file)), exitStatus: 0,
    });
    return 0;
  }), 0);
  assert.deepEqual(calls, [[...ALL_DELTA_TESTS], [TEST_B, TEST_C]]);
  const report = readReport(fx.root);
  const checked = executionReportProblems(report, {
    sha: c2.sha, tree: c2.tree, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.qualification.map((q) => [q.file, q.clearedBy, q.attempts.length]),
    [[TEST_B, 'continuation', 2]]);
  assert.deepEqual(checked.qualification[0].attempts[0].reasons, [FIRST_FAILURE]);

  // C1 with spent in-run retry [F, F] on TEST_B alongside unexecuted TEST_C -> investigate on unrelated C3!
  const fx2 = deltaFixture(t);
  assert.equal(runDecision(makeConePlan(ALL_DELTA_TESTS, [SRC_B]), CONE_DECISION, {
    head: () => fx2.c1.sha, checkoutRoot: fx2.root, reportRoot: fx2.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: (files, {env}) => {
      emitRunSection(env[EXECUTION_SECTIONS_ENV], {
        sha: fx2.c1.sha, tree: fx2.c1.tree, root: fx2.root, runId: 'c1-spent', planned: files,
        results: [passingResult(TEST_A), failedResult(TEST_B, 2, {retried: true})], exitStatus: 75,
      });
      return 75;
    },
  }), 75);
  writeFile(fx2.root, 'docs/note.md', 'note\n');
  const c2b = fx2.commit('unrelated edit after spent failure');
  const lines = [];
  assert.equal(runDecision(makeConePlan(ALL_DELTA_TESTS, [SRC_B, 'docs/note.md']), CONE_DECISION, {
    head: () => c2b.sha, checkoutRoot: fx2.root, reportRoot: fx2.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: (line) => lines.push(line),
    runCone: () => assert.fail('must not auto-retry spent unchanged failure'),
  }), 1);
  assert.match(lines.join(''), /continuation-investigate/u);
});

// ---- 6. Absent results & mixed failed + zero-assertion + unexecuted ----

test('absent or empty results on complete:true exitStatus:75 classify all planned files as unexecuted and admit continuation', () => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B];
  for (const variant of [{omitResults: true}, {results: []}]) {
    const report = exit75Report({planned, ...variant});
    const plan = continuationPlan(report, {...SUBJECT, planned});
    assert.equal(plan.outcome, CONTINUATION_OUTCOME.CONTINUE);
    assert.deepEqual(plan.unexecuted, planned);
    assert.deepEqual(plan.failed, []);
    const cont = {
      ...report,
      commands: [...report.commands, {
        label: 'continuation', argv: ['node'], exitStatus: 0,
        obligation: 'test-execution', runs: ['c1'],
      }],
      runs: [...report.runs, {
        runId: 'c1', complete: true, checkout: {...SUBJECT_CHECKOUT}, argv: planned, planned,
        exitStatus: 0, results: planned.map((file) => passingResult(file)),
      }],
      continuation: {files: planned, rounds: [{runs: ['c1'], trigger: 'automatic'}],
        of: 'e'.repeat(64)},
    };
    const checked = executionReportProblems(cont, {...SUBJECT, retryPolicy: RETRY_POLICY.REFUSE});
    assert.deepEqual(checked.problems, []);
    assert.deepEqual(checked.qualification, []);
  }
});

test('mixed failed + zero-assertion + unexecuted in one exitStatus:75 run distinguishes failure vs unexecuted and never treats zero-assertion as passing', () => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C, REPORT_FILE_D];
  const report = exit75Report({
    planned,
    results: [passingResult(REPORT_FILE_A), failedResult(REPORT_FILE_B),
      passingResult(REPORT_FILE_C, 0)],
  });
  const plan = continuationPlan(report, {...SUBJECT, planned});
  assert.equal(plan.outcome, CONTINUATION_OUTCOME.CONTINUE);
  assert.deepEqual(plan.failed, [REPORT_FILE_B, REPORT_FILE_C]);
  assert.deepEqual(plan.unexecuted, [REPORT_FILE_D]);
  assert.deepEqual(plan.files, [REPORT_FILE_B, REPORT_FILE_C, REPORT_FILE_D]);

  // Truncated run with zero-assertion pass in settled also classifies it as failed!
  const truncatedZero = exit75Report({
    planned: [REPORT_FILE_A, REPORT_FILE_B], complete: false, omitResults: true,
    settled: [passingResult(REPORT_FILE_A, 0)],
  });
  const truncPlan = continuationPlan(truncatedZero,
    {...SUBJECT, planned: [REPORT_FILE_A, REPORT_FILE_B]});
  assert.deepEqual(truncPlan.failed, [REPORT_FILE_A]);
  assert.deepEqual(truncPlan.interrupted, [REPORT_FILE_B]);

  // Zero-assertion pass in continuation run is never treated as cleared!
  const zeroCont = {
    ...exit75Report({planned: [REPORT_FILE_A, REPORT_FILE_B],
      results: [passingResult(REPORT_FILE_A)]}),
    commands: [
      {label: 'full-corpus', argv: ['node'], exitStatus: 75,
        obligation: 'test-execution', runs: ['run-75']},
      {label: 'continuation', argv: ['node'], exitStatus: 0,
        obligation: 'test-execution', runs: ['cont-zero']},
    ],
    runs: [
      {runId: 'run-75', complete: true, checkout: {...SUBJECT_CHECKOUT},
        argv: [REPORT_FILE_A, REPORT_FILE_B], planned: [REPORT_FILE_A, REPORT_FILE_B],
        exitStatus: 75, results: [passingResult(REPORT_FILE_A)]},
      {runId: 'cont-zero', complete: true, checkout: {...SUBJECT_CHECKOUT},
        argv: [REPORT_FILE_B], planned: [REPORT_FILE_B], exitStatus: 0,
        results: [passingResult(REPORT_FILE_B, 0)]},
    ],
    continuation: {
      files: [REPORT_FILE_B], rounds: [{runs: ['cont-zero'], trigger: 'automatic'}],
      of: 'e'.repeat(64),
    },
  };
  assert.ok(executionReportProblems(zeroCont, {
    ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  }).problems.some((p) => p.code === EXECUTION_PROBLEM.ZERO_ASSERTION_PASS));

  // Clearing [B, C, D] qualifies B and C (attempt 1 was failed / zero-assertion) and keeps D clean!
  const composed = {
    ...report,
    commands: [...report.commands, {
      label: 'continuation', argv: ['node'], exitStatus: 0,
      obligation: 'test-execution', runs: ['cont-1'],
    }],
    runs: [...report.runs, {
      runId: 'cont-1', complete: true, checkout: {...SUBJECT_CHECKOUT},
      argv: plan.files, planned: plan.files, exitStatus: 0,
      results: plan.files.map((file) => passingResult(file)),
    }],
    continuation: {
      files: plan.files, rounds: [{runs: ['cont-1'], trigger: 'automatic'}], of: 'e'.repeat(64),
    },
  };
  const checked = executionReportProblems(composed, {
    ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  });
  assert.deepEqual(checked.problems, []);
  assert.deepEqual(checked.qualification.map((q) => q.file), [REPORT_FILE_B, REPORT_FILE_C]);
});

// ---- 7. Unexplained nonzero exits (exit 1 & exit 75) MUST remain refused ----

test('unexplained nonzero exits (exit 75 and exit 1) with all planned passed, empty planned, zero runs, or pre-lane zero-failed runs MUST stay refused', () => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B];
  const allPassed = (exitStatus) => exit75Report({
    planned, exitStatus, results: planned.map((file) => passingResult(file)),
  });
  for (const status of [1, 75]) {
    assert.deepEqual(continuationPlan(allPassed(status), {...SUBJECT, planned}), {
      outcome: CONTINUATION_OUTCOME.REFUSED, reason: CONTINUATION_REFUSAL.UNTYPED_OUTCOME,
    }, `exit ${status} with all planned files passed must stay refused`);
    const problems = executionReportProblems(allPassed(status), {
      ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    }).problems.map((p) => p.code);
    assert.ok(problems.includes(EXECUTION_PROBLEM.RUN_FAILED));
    assert.ok(problems.includes(EXECUTION_PROBLEM.COMMAND_FAILED));
  }

  // complete:true exitStatus:75 with planned:[] and results:[] -> untyped-outcome!
  const emptyPlannedRun = exit75Report({planned, exitStatus: 75, results: []});
  emptyPlannedRun.runs[0].planned = [];
  assert.deepEqual(continuationPlan(emptyPlannedRun, {...SUBJECT, planned}), {
    outcome: CONTINUATION_OUTCOME.REFUSED, reason: CONTINUATION_REFUSAL.UNTYPED_OUTCOME,
  });

  // Zero-run command exiting 75 -> untyped-outcome!
  const zeroRuns = buildExecutionReport({
    candidate: {...SUBJECT, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'zero-runs'},
    commands: [{label: 'full-corpus', argv: ['node'], exitStatus: 75,
      obligation: 'test-execution', runs: []}],
    planned, runs: [],
  });
  assert.deepEqual(continuationPlan(zeroRuns, {...SUBJECT, planned}), {
    outcome: CONTINUATION_OUTCOME.REFUSED, reason: CONTINUATION_REFUSAL.UNTYPED_OUTCOME,
  });

  // Pre-lane refusal where Lane 1 exited 0 (no failed run accounting for exit 75) -> untyped-outcome!
  const preLane = buildExecutionReport({
    candidate: {...SUBJECT, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'pre-lane'},
    commands: [{label: 'full-corpus', argv: ['node'], exitStatus: 75,
      obligation: 'test-execution', runs: ['lane-1']}],
    planned,
    runs: [{
      runId: 'lane-1', complete: true, checkout: {...SUBJECT_CHECKOUT},
      argv: [REPORT_FILE_A], planned: [REPORT_FILE_A], exitStatus: 0,
      results: [passingResult(REPORT_FILE_A)],
    }],
  });
  assert.deepEqual(continuationPlan(preLane, {...SUBJECT, planned}), {
    outcome: CONTINUATION_OUTCOME.REFUSED, reason: CONTINUATION_REFUSAL.UNTYPED_OUTCOME,
  });
});

// ---- 8. Non-test obligations failing alongside exitStatus:75 MUST stay refused ----

test('non-test obligations failing alongside complete:true exitStatus:75 refuse continuation (obligation-outstanding)', () => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B];
  for (const obligation of ['checkout-integrity', 'injection-links', 'static-check', 'gate-command']) {
    const report = exit75Report({planned, results: [passingResult(REPORT_FILE_A)]});
    report.commands.push({label: 'gate', argv: [], exitStatus: 1, obligation});
    assert.deepEqual(continuationPlan(report, {...SUBJECT, planned}), {
      outcome: CONTINUATION_OUTCOME.REFUSED, reason: CONTINUATION_REFUSAL.OBLIGATION_OUTSTANDING,
    }, obligation);
    // Even if a continuation passes B and a later gate command passes the obligation, still refused!
    const forged = {
      ...report,
      commands: [
        ...report.commands,
        {label: 'continuation', argv: ['node'], exitStatus: 0,
          obligation: 'test-execution', runs: ['cont-1']},
        {label: 'gate', argv: [], exitStatus: 0, obligation},
      ],
      runs: [...report.runs, {
        runId: 'cont-1', complete: true, checkout: {...SUBJECT_CHECKOUT},
        argv: [REPORT_FILE_B], planned: [REPORT_FILE_B], exitStatus: 0,
        results: [passingResult(REPORT_FILE_B)],
      }],
      continuation: {
        files: [REPORT_FILE_B], rounds: [{runs: ['cont-1'], trigger: 'automatic'}],
        of: 'e'.repeat(64),
      },
    };
    const codes = executionReportProblems(forged, {
      ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    }).problems.map((p) => p.code);
    assert.ok(codes.includes(EXECUTION_PROBLEM.COMMAND_FAILED), obligation);
  }
});

// ---- 9. Malformed reports fail closed ----

test('malformed reports (bad file names, non-array results/planned/settled, invalid rounds) fail closed', (t) => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B];
  const cases = [
    ['empty file in report.planned', (r) => {
      r.planned = [REPORT_FILE_A, ''];
    }],
    ['non-string file in run.planned', (r) => {
      r.runs[0].planned = [REPORT_FILE_A, 42];
    }],
    ['non-array run.planned', (r) => {
      r.runs[0].planned = REPORT_FILE_A;
    }],
    ['non-array run.results', (r) => {
      r.runs[0].results = 'corrupt';
    }],
    ['null run.results', (r) => {
      r.runs[0].results = null;
    }],
    ['empty file name in run.results', (r) => {
      r.runs[0].results = [{file: '', ok: false, assertions: 0}];
    }],
    ['non-object entry in run.results', (r) => {
      r.runs[0].results = [null];
    }],
    ['non-array run.settled', (r) => {
      r.runs[0].complete = false;
      r.runs[0].settled = {};
    }],
    ['non-boolean run.complete', (r) => {
      r.runs[0].complete = 'true';
    }],
    ['invalid continuation round', (r) => {
      r.continuation = {files: [REPORT_FILE_B], rounds: [{runs: [], trigger: 'bogus'}],
        of: 'e'.repeat(64)};
    }],
    ['both continuation and deltaContinuation', (r) => {
      r.continuation = {files: [REPORT_FILE_B], rounds: [{runs: ['r2'], trigger: 'automatic'}],
        of: 'e'.repeat(64)};
      r.deltaContinuation = {fromSha: '1'.repeat(40)};
    }],
  ];
  for (const [label, mutate] of cases) {
    const report = exit75Report({planned});
    mutate(report);
    assert.deepEqual(continuationPlan(report, {...SUBJECT, planned}), {
      outcome: CONTINUATION_OUTCOME.REFUSED, reason: CONTINUATION_REFUSAL.UNREADABLE,
    }, `continuationPlan must refuse malformed: ${label}`);
    assert.ok(executionReportProblems(report, {
      ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    }).problems.length > 0, `executionReportProblems must refuse malformed: ${label}`);
  }

  // Delta evaluator also refuses malformed prior run structures.
  const fx = deltaFixture(t);
  const badPrior = exit75Report({
    sha: fx.c1.sha, tree: fx.c1.tree, planned: ALL_DELTA_TESTS,
    results: [passingResult(TEST_A)],
  });
  badPrior.runs[0].results = 'bad';
  const deltaVerdict = evaluateCandidateDelta({
    root: fx.root, priorReport: badPrior, priorSha: fx.c1.sha, priorTree: fx.c1.tree,
    toSha: 'c'.repeat(40), planned: ALL_DELTA_TESTS, continuationOwners: [],
  });
  assert.equal(deltaVerdict.outcome, CONTINUATION_OUTCOME.REFUSED);
  assert.equal(deltaVerdict.reason, CONTINUATION_REFUSAL.UNREADABLE);
});

// ---- 10. Conflicting evidence (duplicate fail+pass in one run & relay conflict) ----

test('conflicting evidence (duplicate fail+pass or zero-assertion+pass in one run, and conflicting relay) stays refused', (t) => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B];
  for (const results of [
    [failedResult(REPORT_FILE_A), passingResult(REPORT_FILE_A), passingResult(REPORT_FILE_B)],
    [passingResult(REPORT_FILE_A), failedResult(REPORT_FILE_A), passingResult(REPORT_FILE_B)],
    [passingResult(REPORT_FILE_A, 0), passingResult(REPORT_FILE_A, 3),
      passingResult(REPORT_FILE_B)],
  ]) {
    // Plain report with duplicate conflicting entries in one run -> refused!
    const plain = exit75Report({planned, exitStatus: 0, results});
    assert.ok(executionReportProblems(plain, {
      ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    }).problems.length > 0, 'duplicate conflicting results in single run must be refused');

    // Same-SHA continuation where later run has duplicate conflicting entries -> refused!
    const prior = exit75Report({planned, results: [passingResult(REPORT_FILE_B)]});
    const cont = {
      ...prior,
      commands: [...prior.commands, {
        label: 'continuation', argv: ['node'], exitStatus: 0,
        obligation: 'test-execution', runs: ['cont-1'],
      }],
      runs: [...prior.runs, {
        runId: 'cont-1', complete: true, checkout: {...SUBJECT_CHECKOUT},
        argv: [REPORT_FILE_A], planned: [REPORT_FILE_A], exitStatus: 0,
        results: results.slice(0, 2),
      }],
      continuation: {
        files: [REPORT_FILE_A], rounds: [{runs: ['cont-1'], trigger: 'automatic'}],
        of: 'e'.repeat(64),
      },
    };
    assert.ok(executionReportProblems(cont, {
      ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
    }).problems.length > 0, 'duplicate conflicting results in continuation run must be refused');

    // Delta continuation reusing a file whose prior run had duplicate conflicting entries -> refused!
    const priorSha = '1'.repeat(40);
    const priorTree = '2'.repeat(40);
    const delta = buildExecutionReport({
      candidate: {...SUBJECT, clean: true, identity: null},
      producer: {kind: 'test-fixture', id: 'delta-conflict'},
      commands: [
        {label: 'cone', argv: ['node'], exitStatus: 75, obligation: 'test-execution', runs: ['r1']},
        {label: 'delta-continuation', argv: ['node'], exitStatus: 0,
          obligation: 'test-execution', runs: ['r2']},
      ],
      planned,
      runs: [
        {runId: 'r1', complete: true, checkout: {head: priorSha, tree: priorTree, clean: true},
          argv: planned, planned, exitStatus: 75, results: results.slice(0, 2)},
        {runId: 'r2', complete: true, checkout: {...SUBJECT_CHECKOUT},
          argv: [REPORT_FILE_B], planned: [REPORT_FILE_B], exitStatus: 0,
          results: [passingResult(REPORT_FILE_B)]},
      ],
      deltaContinuation: {
        fromSha: priorSha, fromTree: priorTree, priorCommits: [{sha: priorSha, tree: priorTree}],
        of: createHash('sha256').update('x').digest('hex'), changedPaths: [REPORT_FILE_B],
        invalidatedFiles: [REPORT_FILE_B],
        reusedFiles: [{
          file: REPORT_FILE_A, fromSha: priorSha, fromTree: priorTree, runId: 'r1',
          dependencyDigest: 'a'.repeat(64),
        }],
        executedFiles: [REPORT_FILE_B],
        rounds: [{runs: ['r2'], trigger: 'automatic'}],
      },
    });
    assert.ok(executionReportProblems(delta, {
      ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
    }).problems.length > 0, 'delta reuse of conflicting duplicate prior pass must be refused');
  }

  // Conflicting relayed duplicate section -> throws EXECUTION_REPORT_CONFLICTING_DUPLICATE!
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-conflict-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const relay = createLiveExecutionReportRelay(path.join(dir, 'sections.ndjson'));
  const lineFail = PLACEMENT_EXECUTION_REPORT_PREFIX + JSON.stringify({
    kind: SECTION_KIND.FILE, runId: 'r1', result: failedResult(REPORT_FILE_A),
  });
  const linePass = PLACEMENT_EXECUTION_REPORT_PREFIX + JSON.stringify({
    kind: SECTION_KIND.FILE, runId: 'r1', result: passingResult(REPORT_FILE_A),
  });
  assert.equal(relay.onLine(lineFail), true);
  assert.throws(() => relay.onLine(linePass), new RegExp(EXECUTION_REPORT_CONFLICT_ERROR, 'u'));

  // Cross-parent fail+pass in merge composition -> refused!
  const [shaA, treeA, shaB, treeB, shaM, treeM] = ['1', '2', '3', '4', '5', '6']
    .map((ch) => ch.repeat(40));
  const crossParent = buildExecutionReport({
    candidate: {sha: shaM, tree: treeM, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'cross-parent'},
    commands: [
      {label: 'cone', argv: [], exitStatus: 75, obligation: 'test-execution', runs: ['run-A']},
      {label: 'cone', argv: [], exitStatus: 0, obligation: 'test-execution', runs: ['run-B']},
      {label: 'delta-continuation', argv: [], exitStatus: 0,
        obligation: 'test-execution', runs: ['run-M']},
    ],
    planned: [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C],
    runs: [
      {runId: 'run-A', complete: true, checkout: {head: shaA, tree: treeA, clean: true},
        argv: [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C],
        planned: [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C], exitStatus: 75,
        results: [passingResult(REPORT_FILE_A), failedResult(REPORT_FILE_C)]},
      {runId: 'run-B', complete: true, checkout: {head: shaB, tree: treeB, clean: true},
        argv: [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C],
        planned: [REPORT_FILE_A, REPORT_FILE_B, REPORT_FILE_C], exitStatus: 0,
        results: [passingResult(REPORT_FILE_A), passingResult(REPORT_FILE_B),
          passingResult(REPORT_FILE_C)]},
      {runId: 'run-M', complete: true, checkout: {head: shaM, tree: treeM, clean: true},
        argv: [REPORT_FILE_B], planned: [REPORT_FILE_B], exitStatus: 0,
        results: [passingResult(REPORT_FILE_B)]},
    ],
    deltaContinuation: {
      fromSha: shaB, fromTree: treeB,
      priorCommits: [{sha: shaA, tree: treeA}, {sha: shaB, tree: treeB}],
      mergeParents: [shaA, shaB], of: '9'.repeat(64), changedPaths: ['src/x.js'],
      invalidatedFiles: [REPORT_FILE_B],
      reusedFiles: [
        {file: REPORT_FILE_A, fromSha: shaA, fromTree: treeA, runId: 'run-A',
          dependencyDigest: '1'.repeat(64)},
        {file: REPORT_FILE_C, fromSha: shaB, fromTree: treeB, runId: 'run-B',
          dependencyDigest: '2'.repeat(64)},
      ],
      executedFiles: [REPORT_FILE_B],
      rounds: [{runs: ['run-M'], trigger: 'automatic'}],
    },
  });
  assert.ok(executionReportProblems(crossParent, {
    sha: shaM, tree: treeM, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  }).problems.some((p) => p.detail.includes(`cannot prove prior pass for reused file: ${REPORT_FILE_C}`)));
});

// ---- 11. B1, S1, and S2 verifier regression witnesses ----

test('(B1) narrowed C2 dropping an unexecuted file from C1 exitStatus:75 refuses delta with tree-changed up front', (t) => {
  const fx = deltaFixture(t);
  const calls = [];
  // C1 exits 75 with planned [A, B, C], results [pass(A)], leaving [B, C] unexecuted.
  assert.equal(runDecision(makeConePlan(ALL_DELTA_TESTS, [SRC_B]), CONE_DECISION, {
    head: () => fx.c1.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: () => {},
    runCone: (files, {env}) => {
      calls.push([...files]);
      emitRunSection(env[EXECUTION_SECTIONS_ENV], {
        sha: fx.c1.sha, tree: fx.c1.tree, root: fx.root, runId: 'c1-75-narrow',
        planned: files, results: [passingResult(TEST_A)], exitStatus: 75,
      });
      return 75;
    },
  }), 75);

  // Direct evaluateCandidateDelta check when C2 narrows planned to [A, B] (drops unexecuted C).
  const c1Report = readReport(fx.root);
  writeFile(fx.root, SRC_B, 'export const b = 2;\n');
  const c2 = fx.commit('narrowed cone drops unexecuted C');
  const verdict = evaluateCandidateDelta({
    root: fx.root, priorReport: c1Report, priorSha: fx.c1.sha, priorTree: fx.c1.tree,
    toSha: c2.sha, planned: [TEST_A, TEST_B], continuationOwners: [],
  });
  assert.equal(verdict.outcome, CONTINUATION_OUTCOME.REFUSED);
  assert.equal(verdict.reason, CONTINUATION_REFUSAL.TREE_CHANGED);

  // End-to-end runDecision also refuses delta up front (runs [A, B] whole rather than failing admission).
  const lines = [];
  assert.equal(runDecision(makeConePlan([TEST_A, TEST_B], [SRC_B]), CONE_DECISION, {
    head: () => c2.sha, checkoutRoot: fx.root, reportRoot: fx.root,
    runDuplication: () => 0, waitForLoad: () => QUIET_HOST, writeScope: () => {},
    record: () => {}, runLiveE2e: () => 0, log: (line) => lines.push(line),
    runCone: (files, {env}) => {
      calls.push([...files]);
      emitRunSection(env[EXECUTION_SECTIONS_ENV], {
        sha: c2.sha, tree: c2.tree, root: fx.root, runId: 'c2-whole',
        planned: files, results: files.map((file) => passingResult(file)), exitStatus: 0,
      });
      return 0;
    },
  }), 0, lines.join(''));
  assert.deepEqual(calls, [[...ALL_DELTA_TESTS], [TEST_A, TEST_B]]);
  assert.match(lines.join(''), /continuation not used \(tree-changed\)/u);
});

test('(S1) ghost runId in continuation.rounds or deltaContinuation.rounds is strictly refused without forgiving truncated rounds', () => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B];
  // Same-SHA: truncated round-1 followed by ghost round {"runs": ["ghost"]} MUST be refused!
  const sameShaGhost = buildExecutionReport({
    candidate: {...SUBJECT, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'ghost-round'},
    commands: [
      {label: 'full-corpus', argv: ['node'], exitStatus: 75,
        obligation: 'test-execution', runs: ['run-1']},
      {label: 'continuation', argv: ['node'], exitStatus: 1,
        obligation: 'test-execution', runs: ['round-1']},
    ],
    planned,
    runs: [
      {runId: 'run-1', complete: true, checkout: {...SUBJECT_CHECKOUT},
        argv: planned, planned, exitStatus: 75, results: [passingResult(REPORT_FILE_A)]},
      {runId: 'round-1', complete: false, checkout: {...SUBJECT_CHECKOUT},
        argv: [REPORT_FILE_B], planned: [REPORT_FILE_B],
        settled: [passingResult(REPORT_FILE_B)]},
    ],
    continuation: {
      files: [REPORT_FILE_B],
      rounds: [
        {runs: ['round-1'], trigger: 'automatic'},
        {runs: ['ghost'], trigger: 'automatic'},
      ],
      of: 'e'.repeat(64),
    },
  });
  const sameShaChecked = executionReportProblems(sameShaGhost, {
    ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED,
  });
  const sameShaCodes = sameShaChecked.problems.map((p) => p.code);
  assert.ok(sameShaCodes.includes(EXECUTION_PROBLEM.CONTINUATION_REFUSED), sameShaCodes.join());
  assert.ok(sameShaCodes.includes(EXECUTION_PROBLEM.RUN_TRUNCATED), sameShaCodes.join());
  assert.ok(sameShaCodes.includes(EXECUTION_PROBLEM.RUN_FAILED), sameShaCodes.join());
  assert.ok(sameShaCodes.includes(EXECUTION_PROBLEM.COMMAND_FAILED), sameShaCodes.join());
  assert.deepEqual(continuationPlan(sameShaGhost, {...SUBJECT, planned}), {
    outcome: CONTINUATION_OUTCOME.REFUSED, reason: CONTINUATION_REFUSAL.UNREADABLE,
  });

  // Delta continuation: truncated delta-1 followed by ghost round MUST be refused!
  const priorSha = '1'.repeat(40);
  const priorTree = '2'.repeat(40);
  const deltaGhost = buildExecutionReport({
    candidate: {...SUBJECT, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'delta-ghost-round'},
    commands: [
      {label: 'cone', argv: ['node'], exitStatus: 75, obligation: 'test-execution', runs: ['r1']},
      {label: 'delta-continuation', argv: ['node'], exitStatus: 1,
        obligation: 'test-execution', runs: ['d1']},
    ],
    planned,
    runs: [
      {runId: 'r1', complete: true, checkout: {head: priorSha, tree: priorTree, clean: true},
        argv: planned, planned, exitStatus: 75, results: [passingResult(REPORT_FILE_A)]},
      {runId: 'd1', complete: false, checkout: {...SUBJECT_CHECKOUT},
        argv: [REPORT_FILE_B], planned: [REPORT_FILE_B],
        settled: [passingResult(REPORT_FILE_B)]},
    ],
    deltaContinuation: {
      fromSha: priorSha, fromTree: priorTree, priorCommits: [{sha: priorSha, tree: priorTree}],
      of: 'e'.repeat(64), changedPaths: [REPORT_FILE_B], invalidatedFiles: [REPORT_FILE_B],
      reusedFiles: [{
        file: REPORT_FILE_A, fromSha: priorSha, fromTree: priorTree, runId: 'r1',
        dependencyDigest: 'a'.repeat(64),
      }],
      executedFiles: [REPORT_FILE_B],
      rounds: [
        {runs: ['d1'], trigger: 'automatic'},
        {runs: ['ghost-delta'], trigger: 'automatic'},
      ],
    },
  });
  const deltaChecked = executionReportProblems(deltaGhost, {
    ...SUBJECT, retryPolicy: RETRY_POLICY.ADMIT_QUALIFIED, allowDelta: true,
  });
  const deltaCodes = deltaChecked.problems.map((p) => p.code);
  assert.ok(deltaCodes.includes(EXECUTION_PROBLEM.CONTINUATION_REFUSED), deltaCodes.join());
  assert.ok(deltaCodes.includes(EXECUTION_PROBLEM.RUN_TRUNCATED), deltaCodes.join());
  assert.ok(deltaCodes.includes(EXECUTION_PROBLEM.COMMAND_FAILED), deltaCodes.join());
  assert.deepEqual(continuationPlan(deltaGhost, {...SUBJECT, planned, allowDelta: true}), {
    outcome: CONTINUATION_OUTCOME.REFUSED, reason: CONTINUATION_REFUSAL.UNREADABLE,
  });
});

test('(S2) spent automatic retry budget is preserved when a follow-up round is cut short before settling', () => {
  const planned = [REPORT_FILE_A, REPORT_FILE_B];
  const report = buildExecutionReport({
    candidate: {...SUBJECT, clean: true, identity: null},
    producer: {kind: 'test-fixture', id: 'spent-cut-short'},
    commands: [
      {label: 'full-corpus', argv: ['node'], exitStatus: 1,
        obligation: 'test-execution', runs: ['r0']},
      {label: 'continuation', argv: ['node'], exitStatus: 1,
        obligation: 'test-execution', runs: ['r1']},
    ],
    planned,
    runs: [
      {runId: 'r0', complete: true, checkout: {...SUBJECT_CHECKOUT},
        argv: planned, planned, exitStatus: 1,
        results: [passingResult(REPORT_FILE_A), failedResult(REPORT_FILE_B, 2, {retried: true})]},
      {runId: 'r1', complete: false, checkout: {...SUBJECT_CHECKOUT},
        argv: [REPORT_FILE_B], planned: [REPORT_FILE_B]},
    ],
    continuation: {
      files: [REPORT_FILE_B],
      rounds: [{runs: ['r1'], trigger: 'explicit', reason: 'operator retry cut short'}],
      of: 'e'.repeat(64),
    },
  });
  const plan = continuationPlan(report, {...SUBJECT, planned});
  assert.equal(plan.outcome, CONTINUATION_OUTCOME.INVESTIGATE,
    'CUT_SHORT in r1 must not erase r0 spent automatic retry budget');
  assert.deepEqual(plan.interrupted, [REPORT_FILE_B]);
  assert.deepEqual(plan.spent, [REPORT_FILE_B]);
});
