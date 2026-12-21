// Step 3 Stage 1 acceptance tests:
// 1. Side-effect-free machine-readable effective planner (--plan-json),
//    refusal nonzero exit codes, renamed/deleted curated obligations, and
//    exact identity against dispatch.
// 2. Atomic predecessor progress persistence & strict binding validator
//    (every bound input, output digest, expiry, corrupt write, unresolved
//    worker, live-phase isolation, and Stage 1 consumption-off invariant).
// 3. Aligned deadlines, drain reserves, worker-closure enforcement,
//    diagnostic taxonomy (thermal-hold / lock-wait / lost-telemetry /
//    deadline-drain / test-failure), and bounded real child-process drain.

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after, before, test} from 'node:test';

import {ACCEPTANCE_PROOF} from '../../scripts/checks/acceptance-proof-manifest-constants.js';
import {
  classifyCommandDiagnostic, executeCommandWithAlignedDeadline,
  runAcceptanceManifest, runAcceptanceManifestAsync,
} from '../../scripts/checks/acceptance-proof-manifest-runner.js';
import {
  OBSERVATION_DRIFT_HINT, PROOF_MODE, REFUSAL_RELEASE_PROOF_REQUIRED, REFUSAL_UNKNOWN_SCOPE,
  REFUSED_IMPORT_GRAPH_PROBLEM, SELECTION_PRECISE, SELECTION_REFUSED,
} from '../../scripts/checks/change-selection-constants.js';
import {IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH}
  from '../../scripts/checks/impact-proof-cone-constants.js';
import {OBSERVATION_DRIFT_PROBLEM, SUBSYSTEM_MANIFEST_PATH}
  from '../../scripts/checks/test-subsystem-classification-constants.js';
import {
  PREDECESSOR_PROGRESS_CONSUME_ENABLED, PREDECESSOR_PROGRESS_STAGE,
  loadPredecessor, provePredecessor,
} from '../../scripts/checks/proof-machinery.js';
import {emitMachinePlan} from '../../scripts/checks/push-gate-change-proof.js';
import {EFFECTIVE_PLAN_SCHEMA, EXECUTION_ROUTE, buildEffectivePushProofPlan}
  from '../../scripts/checks/push-gate-effective-plan.js';
import {renderPushGatePlanSummary} from '../../scripts/checks/push-gate-plan-summary.js';
import {summarizeSelectionAttribution} from '../../scripts/checks/push-gate-selection-summary.js';
import {DEFAULT_TERMINATE_GRACE_MS} from '../../scripts/checks/thermal-watchdog.js';
import {
  DEADLINE_BUDGET_EXHAUSTED, PLACEMENT_DIAGNOSTIC, alignedShardDeadlineMs,
  classifyPlacementDiagnostic, isConfirmedWorkerClosed,
} from '../../scripts/lab/placement-deadline-policy.js';
import {runPlacedTestFiles} from '../../scripts/lab/probe.js';
import {
  LIVE_PHASE_STATUS, PREDECESSOR_PROGRESS_CAPABILITY, PREDECESSOR_PROGRESS_FILES,
  PREDECESSOR_PROGRESS_REFUSAL, buildPredecessorProgressBinding, computePredecessorPlanDigest,
  loadPredecessorProgress, persistPredecessorProgress, updatePredecessorLivePhase,
  validatePredecessorProgress,
} from '../../scripts/predecessor-progress-retention.js';
import {runClassifiedTestFiles} from '../../scripts/run-classified-test-files.js';
import {EXECUTION_SECTIONS_ENV, SECTION_KIND, appendExecutionSection, describeCheckout}
  from '../../scripts/test-execution-report.js';

const UTF8 = 'utf8';
const POSTPUSH_MANIFEST_PATH = 'test/manifests/project-hardening-proof-postpush-manifest.json';

let disposableRepoTemplate = null;

function gitAt(dir, args) {
  const out = spawnSync('git', args, {cwd: dir, encoding: UTF8});
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim();
}

before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-stage1-template-'));
  gitAt(dir, ['init', '-q', '-b', 'main']);
  gitAt(dir, ['config', 'maintenance.auto', 'false']);
  gitAt(dir, ['config', 'gc.auto', '0']);
  gitAt(dir, ['config', 'user.email', 'test@example.com']);
  gitAt(dir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: 'fixture', type: 'module'}));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({lockfileVersion: 3}));
  fs.writeFileSync(path.join(dir, '.taprc'), 'timeout: 30\n');
  fs.mkdirSync(path.join(dir, 'scripts'), {recursive: true});
  fs.mkdirSync(path.join(dir, 'src'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'scripts/helper.js'), 'export const v = 1;\n');
  fs.writeFileSync(path.join(dir, 'src/index.js'), 'export const x = 1;\n');
  gitAt(dir, ['add', '.']);
  gitAt(dir, ['commit', '-q', '-m', 'base']);
  const baseSha = gitAt(dir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(dir, 'scripts/helper.js'), 'export const v = 2;\n');
  gitAt(dir, ['add', '.']);
  gitAt(dir, ['commit', '-q', '-m', 'candidate']);
  const candidateSha = gitAt(dir, ['rev-parse', 'HEAD']);
  disposableRepoTemplate = {dir, baseSha, candidateSha, checkout: describeCheckout(dir)};
});

after(() => {
  if (!disposableRepoTemplate) return;
  try {
    assert.equal(gitAt(disposableRepoTemplate.dir, ['rev-parse', 'HEAD']), disposableRepoTemplate.candidateSha);
    assert.equal(gitAt(disposableRepoTemplate.dir, ['status', '--porcelain']), '');
  } finally {
    fs.rmSync(disposableRepoTemplate.dir, {recursive: true, force: true});
    disposableRepoTemplate = null;
  }
});

function makeDisposableGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-stage1-repo-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.cpSync(disposableRepoTemplate.dir, dir, {recursive: true, verbatimSymlinks: true});
  const git = (args) => gitAt(dir, args);
  return {
    dir, git, baseSha: disposableRepoTemplate.baseSha,
    candidateSha: disposableRepoTemplate.candidateSha,
    checkout: {...disposableRepoTemplate.checkout},
  };
}

function spawnAsync(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding(UTF8);
    child.stderr.setEncoding(UTF8);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({status, signal, stdout, stderr}));
  });
}

function makeDisposableCliRepo(t) {
  const repo = makeDisposableGitRepo(t);
  const {dir, git} = repo;
  fs.renameSync(path.join(dir, 'scripts'), path.join(dir, 'fixture-scripts'));
  fs.symlinkSync(path.resolve('scripts'), path.join(dir, 'scripts'), 'dir');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'test-output/\n');
  const manifestDestination = path.join(dir, POSTPUSH_MANIFEST_PATH);
  fs.mkdirSync(path.dirname(manifestDestination), {recursive: true});
  fs.copyFileSync(path.resolve(POSTPUSH_MANIFEST_PATH), manifestDestination);
  const digests = {
    sourceDigest: 'fixture', producerInputDigest: 'fixture',
    resolverStateDigest: 'fixture', snapshotDigest: 'fixture',
  };
  for (const [file, value] of [
    [SUBSYSTEM_MANIFEST_PATH, {classes: {}, observations: {}}],
    [IMPORT_GRAPH_PATH, {schemaVersion: 1, importers: {}, ...digests}],
    [IMPORT_GRAPH_SEAL_PATH, {importGraphSchemaVersion: 1, ...digests}],
  ]) {
    const absolute = path.join(dir, file);
    fs.mkdirSync(path.dirname(absolute), {recursive: true});
    fs.writeFileSync(absolute, JSON.stringify(value));
  }
  git(['add', '--all']);
  git(['commit', '-q', '-m', 'configure fixture CLI']);
  const head = git(['rev-parse', 'HEAD']);
  // Keep the entrypoint URL in this disposable checkout while using the real code.
  const cli = ['--preserve-symlinks-main', 'scripts/checks/push-gate-change-proof.js'];
  const options = {cwd: dir, env: {...process.env, LAGRANGE_CHECK_BASE: 'HEAD'}, encoding: UTF8};
  return {...repo, head, cli, options};
}

function writePartialSections(sectionsFile, checkout, planned, results, runId = 'run-1') {
  fs.mkdirSync(path.dirname(sectionsFile), {recursive: true});
  fs.writeFileSync(sectionsFile, '', UTF8);
  appendExecutionSection(sectionsFile, {
    kind: SECTION_KIND.START, runId, checkout, argv: planned, planned,
  });
  for (const result of results) {
    appendExecutionSection(sectionsFile, {kind: SECTION_KIND.FILE, runId, result});
  }
}

test('Step 3.1: buildEffectivePushProofPlan emits canonical planDigest, handles refusals nonzero, and tracks renamed/deleted curated obligations', (t) => {
  const repo = makeDisposableGitRepo(t);
  const estimateStub = (_root, files) => ({
    lanes: [{lane: 'ordinary', jobs: 4, fileCount: files.length, estimatedMs: files.length * 100, unknownCount: 0}],
    totalEstimatedMs: files.length * 100,
    unknownCount: 0,
  });

  // 1. Inert plan: ok=true, exitCode=0, route='inert', liveChecks=[].
  const inert = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: {
      kind: SELECTION_PRECISE, inert: true, refusalCode: null, refusals: [],
      changedPaths: ['docs/guide.md'], tests: [], runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    estimateLanes: estimateStub,
  });
  assert.equal(inert.schema, EFFECTIVE_PLAN_SCHEMA);
  assert.equal(inert.ok, true);
  assert.equal(inert.exitCode, 0);
  assert.equal(inert.route, EXECUTION_ROUTE.INERT);
  assert.deepEqual(inert.liveChecks, []);
  assert.match(inert.planDigest, /^[0-9a-f]{64}$/u);

  // 2. Unknown scope refusal -> ok=false, exitCode=1, route='refused'.
  const refused = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: {
      kind: SELECTION_REFUSED, inert: false, refusalCode: REFUSAL_UNKNOWN_SCOPE,
      refusals: ['unowned.xyz is outside the taxonomy'],
      changedPaths: ['unowned.xyz'], tests: [], runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.REFUSED, reasons: ['selection refused: UNKNOWN_SCOPE']},
    estimateLanes: estimateStub,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.route, EXECUTION_ROUTE.REFUSED);
  const refusalSummary = renderPushGatePlanSummary(refused, {
    baseCommit: repo.baseSha, exactCheckout: false, checkoutRoot: repo.dir,
  });
  assert.match(refusalSummary, /Checkout: dirty or unreadable/u);
  assert.match(refusalSummary, /Route: refused/u);
  assert.match(refusalSummary, /Refusal \(UNKNOWN_SCOPE\): unowned\.xyz is outside the taxonomy/u);
  assert.match(refusalSummary, /Declared test requirements \(advisory\): unknown \(proof plan refused\)/u);

  // 3. Release proof required: refused when missing receipt, accepted when satisfied.
  const releasePlan = {
    kind: SELECTION_REFUSED, inert: false, refusalCode: REFUSAL_RELEASE_PROOF_REQUIRED,
    refusals: ['Dockerfile alters shipped surface'],
    changedPaths: ['Dockerfile'], tests: [{path: 'test/a.test.js', reasons: ['safety-spine']}],
    runLiveE2e: true,
  };
  const releaseBlocked = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: releasePlan,
    decision: {mode: PROOF_MODE.FULL_CORPUS, reasons: ['selection refused: RELEASE_PROOF_REQUIRED']},
    corpusFilesFn: () => ['test/a.test.js'],
    releaseProofCheck: () => false,
    estimateLanes: estimateStub,
  });
  assert.equal(releaseBlocked.ok, false);
  assert.equal(releaseBlocked.exitCode, 1);

  const releaseOk = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: releasePlan,
    decision: {mode: PROOF_MODE.FULL_CORPUS, reasons: ['selection refused: RELEASE_PROOF_REQUIRED']},
    corpusFilesFn: () => ['test/a.test.js', 'test/b.test.js'],
    releaseProofCheck: () => true,
    estimateLanes: estimateStub,
  });
  assert.equal(releaseOk.ok, true);
  assert.equal(releaseOk.exitCode, 0);
  assert.equal(releaseOk.route, EXECUTION_ROUTE.FULL_CORPUS);
  assert.deepEqual(releaseOk.tests.effective, ['test/a.test.js', 'test/b.test.js']);

  // 4. Proof-machinery change with renamed curated test -> included in union;
  //    deleted curated test -> refused with exitCode=1.
  const machineryPlan = {
    kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
    changedPaths: ['scripts/checks/push-gate-change-proof.js'],
    tests: [{path: 'test/a.test.js', reasons: ['direct']}],
    runLiveE2e: false,
  };
  const renamedPred = {
    base: repo.baseSha,
    directory: repo.dir,
    hasPlacedRunner: true,
    hasProgressSupport: true,
    retained: {required: ['test/renamed-spine.test.js'], outstanding: []},
    plan: () => ({tests: [{path: 'test/pred.test.js'}], runLiveE2e: true, refusals: []}),
    planTestPaths: (p) => p.tests.map((entry) => entry.path),
  };
  const withRename = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: machineryPlan,
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    predecessor: renamedPred,
    closureCheck: () => ({identical: true}),
    estimateLanes: estimateStub,
  });
  assert.equal(withRename.ok, true);
  assert.equal(withRename.route, EXECUTION_ROUTE.PREDECESSOR_PLACED);
  assert.equal(withRename.predecessor.supportsProgressPersistence, true);
  assert.deepEqual(withRename.tests.effective, [
    'test/a.test.js', 'test/pred.test.js', 'test/renamed-spine.test.js',
  ]);
  assert.deepEqual(withRename.liveChecks, ['movielens-3node']);
  assert.deepEqual(withRename.tests.reasonsByFile['test/renamed-spine.test.js'],
    ['predecessor-retained']);
  const placedSummary = renderPushGatePlanSummary(withRename, {
    baseCommit: repo.baseSha, exactCheckout: true, checkoutRoot: repo.dir,
  });
  assert.match(placedSummary, /eligible for placement \(execution-closure-identical\)/u);
  assert.doesNotMatch(placedSummary, /The predecessor union runs on the controller/u);

  const withLocalUnion = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: machineryPlan,
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    predecessor: renamedPred,
    closureCheck: () => ({identical: false, reason: 'closure-changed: scripts/run-test-files.js'}),
    estimateLanes: () => ({
      lanes: [{lane: 'ordinary', jobs: 2, fileCount: 3, estimatedMs: 120000, unknownCount: 1}],
      totalEstimatedMs: 120000,
      unknownCount: 1,
    }),
  });
  assert.equal(withLocalUnion.route, EXECUTION_ROUTE.PREDECESSOR_LOCAL);
  const localSummary = renderPushGatePlanSummary(withLocalUnion, {
    baseCommit: repo.baseSha, exactCheckout: true, checkoutRoot: repo.dir,
  });
  assert.match(localSummary, /proof preview \(read-only\)/u);
  assert.ok(localSummary.includes(repo.candidateSha));
  assert.ok(localSummary.includes(repo.baseSha));
  assert.match(localSummary, /Route: predecessor-local/u);
  assert.match(localSummary, /1 candidate, 1 predecessor-selected, 1 retained, 3 unique effective/u);
  assert.match(localSummary, /Proof machinery changes .*scripts\/checks\/push-gate-change-proof\.js/u);
  assert.match(localSummary, /local execution \(closure-changed: scripts\/run-test-files\.js\)/u);
  assert.match(localSummary, /independently, preview each separately against its publication base/u);
  assert.match(localSummary, /Keep coupled changes and their witnesses together/u);
  assert.match(localSummary, /Test lane estimate: ~120 s total, 1 file without usable timing\./u);
  assert.match(localSummary, /ordinary: 3 files, 2 jobs, ~120 s, 1 without usable timing/u);
  assert.match(localSummary, /Live checks: movielens-3node/u);
  assert.match(localSummary, /Predecessor progress persistence: supported/u);
  assert.match(localSummary, /Publication validates any retained progress/u);

  const deletedPred = {
    ...renamedPred,
    retained: {required: [], outstanding: ['test/deleted-spine.test.js (test/shards/safety-spine.json)']},
  };
  const withDeleted = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: machineryPlan,
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    predecessor: deletedPred,
    estimateLanes: estimateStub,
  });
  assert.equal(withDeleted.ok, false);
  assert.equal(withDeleted.exitCode, 1);
  assert.equal(withDeleted.predecessor.outstandingDeleted.length, 1);
});

function assertOwnedAllocationsRemoved(ownedPaths) {
  const leaked = ownedPaths.filter((entry) => fs.existsSync(entry));
  assert.deepEqual(
    leaked,
    [],
    `owned predecessor allocation leaked: ${leaked.join(', ')}`,
  );
}

test('Step 3.1: push-gate-change-proof --plan-json keeps clean HEAD contract and cleans up owned predecessor extractions alongside a live sibling barrier', async (t) => {
  // 1. Real CLI clean HEAD check (schema, digest, no predecessor extracted).
  const fixture = makeDisposableCliRepo(t);
  const res = spawnSync(process.execPath, [...fixture.cli, '--plan-json'], fixture.options);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.schema, EFFECTIVE_PLAN_SCHEMA);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.range.clean, true);
  assert.equal(parsed.predecessor.active, false);
  assert.equal(parsed.staticObligations.manifestCommandIds.includes('change-proof'), true);
  assert.match(parsed.planDigest, /^[0-9a-f]{64}$/u);

  // 2. Real planning path forced machinery-changing extraction with a concurrent
  // sibling allocation held open across the check via deterministic barriers.
  const isolatedParent = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-plan-alloc-'));
  t.after(() => fs.rmSync(isolatedParent, {recursive: true, force: true}));
  const headSha = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: process.cwd(), encoding: UTF8,
  }).stdout.trim();
  const makeTrackedAllocator = (bucket) => () => {
    const dir = fs.mkdtempSync(path.join(isolatedParent, 'base-'));
    bucket.push(dir);
    return dir;
  };

  let releaseSibling;
  const siblingHold = new Promise((resolve) => {
    releaseSibling = resolve;
  });
  let markSiblingActive;
  const siblingActive = new Promise((resolve) => {
    markSiblingActive = resolve;
  });
  const siblingAllocations = [];
  let siblingLoaded = null;
  const siblingTask = (async () => {
    siblingLoaded = await loadPredecessor({
      root: process.cwd(),
      base: headSha,
      changedPaths: ['scripts/checks/proof-machinery.js'],
      vanishedPaths: new Set(),
      allocateDirectory: makeTrackedAllocator(siblingAllocations),
    });
    assert.equal(siblingLoaded.problem, undefined, siblingLoaded.problem);
    try {
      markSiblingActive();
      await siblingHold;
    } finally {
      siblingLoaded.predecessor?.remove?.();
    }
  })();

  const machineryInput = {
    range: {base: headSha, source: 'environment'},
    records: [{status: 'M', path: 'scripts/checks/proof-machinery.js'}],
    plan: {
      kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
      changedPaths: ['scripts/checks/proof-machinery.js'], tests: [], runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
  };

  try {
    await siblingActive;
    assert.equal(siblingAllocations.length, 1);
    const siblingDir = siblingAllocations[0];
    assert.equal(fs.existsSync(siblingDir), true, 'sibling allocation is held live across check');
    const clonePredecessorAllocation = (bucket, {leak = false} = {}) => async () => {
      const copyDir = makeTrackedAllocator(bucket)();
      fs.cpSync(siblingDir, copyDir, {recursive: true, verbatimSymlinks: true});
      return {
        predecessor: {
          ...siblingLoaded.predecessor,
          directory: copyDir,
          remove: leak ? () => {} : () => fs.rmSync(copyDir, {recursive: true, force: true}),
        },
      };
    };

    // Normal machinery-changing plan: clones real extracted dir, removes it, leaves sibling intact.
    const ownedAllocations = [];
    let output = '';
    const effective = await emitMachinePlan({
      ...machineryInput,
      loadPredecessorFn: clonePredecessorAllocation(ownedAllocations),
      write: (text) => {
        output += text;
      },
    });
    assert.equal(ownedAllocations.length, 1, 'machinery-changing plan must extract predecessor');
    assert.equal(effective.predecessor.active, true);
    assert.match(JSON.parse(output).planDigest, /^[0-9a-f]{64}$/u);
    assertOwnedAllocationsRemoved(ownedAllocations);
    assert.equal(fs.existsSync(siblingDir), true, 'concurrent sibling allocation must survive');

    // Negative control: a deliberately leaked owned allocation MUST fail the check.
    const leakedAllocations = [];
    try {
      await emitMachinePlan({
        ...machineryInput,
        loadPredecessorFn: clonePredecessorAllocation(leakedAllocations, {leak: true}),
        write: () => {},
      });
      assert.equal(leakedAllocations.length, 1);
      assert.throws(
        () => assertOwnedAllocationsRemoved(leakedAllocations),
        /owned predecessor allocation leaked/u,
      );
      assert.equal(fs.existsSync(siblingDir), true, 'sibling survived negative control');
    } finally {
      for (const leakedDir of leakedAllocations) {
        fs.rmSync(leakedDir, {recursive: true, force: true});
      }
    }

    // Exception cleanup: a controlled buildPlan throw must still remove its owned extraction.
    const failingAllocations = [];
    await assert.rejects(
      () => emitMachinePlan({
        ...machineryInput,
        loadPredecessorFn: clonePredecessorAllocation(failingAllocations),
        buildPlan: () => {
          throw new Error('controlled-plan-boom');
        },
        write: () => {},
      }),
      /controlled-plan-boom/u,
    );
    assert.equal(failingAllocations.length, 1, 'exception path extracted before throwing');
    assertOwnedAllocationsRemoved(failingAllocations);
    assert.equal(fs.existsSync(siblingDir), true, 'sibling survived exception cleanup');
  } finally {
    releaseSibling();
    await siblingTask;
  }
  assertOwnedAllocationsRemoved(siblingAllocations);
});

test('Step 3.1: effective lane estimates count unusable TAP and include the longest file', (t) => {
  const repo = makeDisposableGitRepo(t);
  const testsByTap = {
    'test/long.test.js': 'ok 1 - long\n# time=120000ms\n',
    'test/red.test.js': 'not ok 1 - red\n# time=50ms\n',
    'test/no-time.test.js': 'ok 1 - no timing\n',
    'test/no-verdict.test.js': '# time=10ms\n',
  };
  const tapDir = path.join(repo.dir, '.tap/test-results');
  fs.mkdirSync(path.join(tapDir, 'test'), {recursive: true});
  fs.mkdirSync(path.join(repo.dir, 'test'), {recursive: true});
  for (const [file, tap] of Object.entries(testsByTap)) {
    fs.writeFileSync(path.join(repo.dir, file), '');
    fs.writeFileSync(path.join(tapDir, `${file}.tap`), tap);
  }
  const planFor = (files, env = {}) => buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: {
      kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
      changedPaths: ['src/index.js'], tests: files.map((file) => ({path: file})),
      runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    env,
  });
  const single = planFor(['test/long.test.js']);
  assert.equal(single.ok, true, JSON.stringify(single.refusals));
  assert.ok(single.laneEstimates.lanes[0].jobs > 1);
  assert.equal(single.laneEstimates.totalEstimatedMs, 120000);
  assert.equal(single.laneEstimates.unknownCount, 0);

  const singleFailed = planFor(['test/red.test.js'], {LAGRANGE_LANE_JOBS_CAP: '1'});
  assert.equal(singleFailed.ok, true, JSON.stringify(singleFailed.refusals));
  assert.equal(singleFailed.laneEstimates.unknownCount, 1);
  const singleFailedSummary = renderPushGatePlanSummary(singleFailed, {
    baseCommit: repo.baseSha, exactCheckout: true, checkoutRoot: repo.dir,
  });
  assert.match(
    singleFailedSummary,
    /Test lane estimate: ~\d+ s total, 1 file without usable timing\./u,
  );
  assert.match(
    singleFailedSummary,
    /ordinary: 1 file, 1 job, ~\d+ s, 1 without usable timing\./u,
  );

  const files = Object.keys(testsByTap);
  const mixed = planFor(files, {LAGRANGE_LANE_JOBS_CAP: '2'});
  assert.equal(mixed.ok, true, JSON.stringify(mixed.refusals));
  assert.deepEqual(mixed.laneEstimates.lanes[0], {
    lane: 'ordinary', jobs: 2, fileCount: 4, estimatedMs: 240000, unknownCount: 3,
  });
  assert.equal(mixed.laneEstimates.unknownCount, 3);
  fs.writeFileSync(path.join(tapDir, 'test/red.test.js.tap'), 'ok 1 - passed\n# time=500ms\n');
  const updated = planFor(files, {LAGRANGE_LANE_JOBS_CAP: '2'});
  assert.equal(updated.laneEstimates.unknownCount, 2);
  assert.equal(updated.planDigest, mixed.planDigest);
});

test('Step 3.1: preview lists selected source requirements without preparing them', (t) => {
  const repo = makeDisposableGitRepo(t);
  const dataset = 'data/examples/movielens-100k/u.data';
  const dockerSource = 'import {execFileSync} from "node:child_process";\n' +
    'execFileSync("docker", ["info"]);\n';
  const selected = {
    'test/a-docker.test.js': dockerSource + 'execFileSync("wasm-tools", ["--version"]);\n',
    'test/b-docker.test.js': dockerSource,
    'test/dataset.test.js': `import fs from "node:fs";\nfs.readFileSync("${dataset}");\n`,
    'test/unresolved.test.js': 'import "./unavailable.js";\nimport "./z-missing.js";\n',
  };
  fs.mkdirSync(path.join(repo.dir, 'test'));
  for (const [file, source] of Object.entries(selected)) {
    fs.writeFileSync(path.join(repo.dir, file), source);
  }
  fs.writeFileSync(path.join(repo.dir, 'test/unselected.test.js'),
    'import {execFileSync} from "node:child_process";\nexecFileSync("java", ["--version"]);\n');
  const effective = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: {
      kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
      changedPaths: ['src/index.js'], tests: Object.keys(selected).map((file) => ({path: file})),
      runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    env: {},
  });
  assert.equal(effective.exitCode, 0);
  const summary = renderPushGatePlanSummary(effective, {
    baseCommit: repo.baseSha, exactCheckout: false, checkoutRoot: repo.dir,
  });
  assert.match(summary, /Declared test requirements \(advisory\):/u);
  assert.match(summary, /dataset:movielens-100k: 1 file\(s\), including test\/dataset\.test\.js/u);
  assert.match(summary, /docker: 2 file\(s\), including test\/a-docker\.test\.js/u);
  assert.match(summary, /exec:wasm-tools: 1 file\(s\), including test\/a-docker\.test\.js/u);
  assert.ok(summary.includes('Unknown for 1 selected file(s), including test/unresolved.test.js ' +
    '(unresolvable:./unavailable.js).'));
  assert.doesNotMatch(summary, /exec:java|prerequisite-missing|z-missing/u);
  assert.equal(fs.existsSync(path.join(repo.dir, dataset)), false);
});

test('Step 3.1: --plan-summary formats the CLI plan and exits before dispatch', async () => {
  const env = {...process.env, LAGRANGE_CHECK_BASE: 'HEAD'};
  const script = 'scripts/checks/push-gate-change-proof.js';
  const options = {cwd: process.cwd(), env, encoding: UTF8};
  const [json, summary] = await Promise.all([
    spawnAsync(process.execPath, [script, '--plan-json'], options),
    spawnAsync(process.execPath, [script, '--plan-summary'], options),
  ]);
  assert.equal(summary.status, json.status, summary.stderr || summary.stdout);
  const effective = JSON.parse(json.stdout);
  assert.match(summary.stdout, /Publication proof preview \(read-only\)/u);
  assert.ok(summary.stdout.includes(`Candidate: ${effective.range.head}`));
  assert.ok(summary.stdout.includes(`Base: ${effective.range.head} (source environment)`));
  assert.ok(summary.stdout.includes(`Route: ${effective.route}`));
  assert.ok(summary.stdout.includes(`${effective.tests.effective.length} unique effective`));
  assert.ok(summary.stdout.includes('Declared test requirements (advisory):'));
  assert.ok(summary.stdout.includes('Pre-push manifest commands:'));
  assert.doesNotMatch(summary.stdout, /proof range:|^TAP version|^# Subtest:/mu);
});

test('Step 3.1: --plan-summary sees untracked files hidden by Git status config', async (t) => {
  const {dir, git, head, cli, options} = makeDisposableCliRepo(t);
  git(['config', 'status.showUntrackedFiles', 'no']);

  const clean = await spawnAsync(process.execPath, [...cli, '--plan-summary'], options);
  assert.equal(clean.status, 0, clean.stderr || clean.stdout);
  assert.match(clean.stdout, /Checkout: clean/u);

  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'docs/untracked-fixture.md'), '# Untracked fixture\n');
  assert.equal(git(['status', '--porcelain']), '');
  const [json, summary] = await Promise.all([
    spawnAsync(process.execPath, [...cli, '--plan-json'], options),
    spawnAsync(process.execPath, [...cli, '--plan-summary'], options),
  ]);
  assert.equal(json.status, 0, json.stderr || json.stdout);
  assert.equal(summary.status, 0, summary.stderr || summary.stdout);
  assert.equal(JSON.parse(json.stdout).range.clean, true);
  assert.match(summary.stdout, /Checkout: dirty or unreadable/u);
  assert.equal(git(['rev-parse', 'HEAD']), head);
});

test('Step 3.2-3.3: atomic predecessor progress binding refuses every single mutated bound input, expiry, corruption, tampered digest, and unresolved worker', (t) => {
  assert.equal(PREDECESSOR_PROGRESS_STAGE, 'stage-2-consume-enabled');
  assert.equal(PREDECESSOR_PROGRESS_CONSUME_ENABLED, true);

  const repo = makeDisposableGitRepo(t);
  const planned = ['test/a.test.js', 'test/b.test.js', 'test/c.test.js'];
  const liveArtifact = path.join(repo.dir, 'test-output/live-marker.txt');
  fs.mkdirSync(path.dirname(liveArtifact), {recursive: true});
  fs.writeFileSync(liveArtifact, 'live-ok\n', UTF8);

  const sectionsFile = path.join(repo.dir, 'test-output/sections.ndjson');
  writePartialSections(sectionsFile, repo.checkout, planned, [
    {
      file: 'test/a.test.js', ok: true, assertions: 4,
      attempts: [{attempt: 1, ok: true, assertions: 4, reasons: []}],
    },
    {
      file: 'test/b.test.js', ok: false, assertions: 2,
      attempts: [{attempt: 1, ok: false, assertions: 2, reasons: ['TAP assertions failed']}],
    },
  ]);

  const {binding, bindingDigest} = buildPredecessorProgressBinding({
    checkoutRoot: repo.dir,
    baseSha: repo.baseSha,
    candidateSha: repo.candidateSha,
    planned,
    retained: ['test/a.test.js'],
    liveChecks: ['movielens-3node'],
    route: 'predecessor',
  });
  assert.equal(binding.planDigest, computePredecessorPlanDigest({
    planned, retained: ['test/a.test.js'], liveChecks: ['movielens-3node'], route: 'predecessor',
  }));

  const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-progress-dir-'));
  t.after(() => fs.rmSync(progressDir, {recursive: true, force: true}));
  const fixedNow = 1_700_000_000_000;
  const persisted = persistPredecessorProgress({
    checkoutRoot: repo.dir,
    sectionsFile,
    binding,
    bindingDigest,
    planned,
    retained: ['test/a.test.js'],
    nonTestObligations: {duplication: 'passed', preparation: 'passed'},
    livePhase: {required: true, status: LIVE_PHASE_STATUS.PENDING},
    activeWorkers: [{workerId: 'w1', host: 'controller', status: 'closed'}],
    incomplete: true,
    terminationReason: 'deadline-drain',
    now: fixedNow,
    directory: progressDir,
  });
  assert.equal(persisted.ok, true);

  // Valid load preserves completed test/a, blocking non-retryable test/b, unsettled test/c.
  const valid = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 1000,
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.completedFiles, ['test/a.test.js']);
  assert.deepEqual(valid.unsettledFiles, ['test/c.test.js']);
  assert.equal(valid.nonRetryableFiles.length, 1);
  assert.equal(valid.nonRetryableFiles[0].file, 'test/b.test.js');
  assert.deepEqual(valid.remainingFiles, ['test/c.test.js']);
  assert.equal(valid.livePhase.status, LIVE_PHASE_STATUS.PENDING);

  // Live phase updates independently without touching sections.
  const liveUpdated = updatePredecessorLivePhase({
    directory: progressDir,
    bindingDigest,
    livePhase: {
      required: true,
      status: LIVE_PHASE_STATUS.PASSED,
      artifactDigests: {[liveArtifact]: '0'.repeat(64)},
    },
    now: fixedNow + 2000,
  });
  assert.equal(liveUpdated.ok, true);
  const badLiveArtifact = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 2500,
  });
  assert.equal(badLiveArtifact.ok, false);
  assert.equal(badLiveArtifact.reason, PREDECESSOR_PROGRESS_REFUSAL.OUTPUT_DIGEST_MISMATCH);

  // Restore clean livePhase without mismatched artifact digest.
  assert.equal(updatePredecessorLivePhase({
    directory: progressDir,
    bindingDigest,
    livePhase: {required: true, status: LIVE_PHASE_STATUS.FAILED},
    now: fixedNow + 3000,
  }).ok, true);

  // Vary EVERY SINGLE bound field independently and require exact typed refusal.
  const mutations = [
    [{candidateSha: 'f'.repeat(40)}, PREDECESSOR_PROGRESS_REFUSAL.CANDIDATE_SHA_MISMATCH],
    [{candidateTree: 'e'.repeat(40)}, PREDECESSOR_PROGRESS_REFUSAL.CANDIDATE_TREE_MISMATCH],
    [{baseSha: 'd'.repeat(40)}, PREDECESSOR_PROGRESS_REFUSAL.BASE_SHA_MISMATCH],
    [{baseTree: 'c'.repeat(40)}, PREDECESSOR_PROGRESS_REFUSAL.BASE_TREE_MISMATCH],
    [{planDigest: '1'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.PLAN_DIGEST_MISMATCH],
    [{predecessorDigest: '2'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.PREDECESSOR_DIGEST_MISMATCH],
    [{executorClosureDigest: '3'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.EXECUTOR_CLOSURE_MISMATCH],
    [{validatorClosureDigest: '4'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.VALIDATOR_CLOSURE_MISMATCH],
    [{laneAndInvocationDigest: '5'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.LANE_INVOCATION_MISMATCH],
    [{lockfileDigest: '6'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.LOCKFILE_MISMATCH],
    [{runtime: {...binding.runtime, node: 'v99.0.0'}}, PREDECESSOR_PROGRESS_REFUSAL.RUNTIME_MISMATCH],
    [{configurationDigest: '7'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.CONFIGURATION_MISMATCH],
    [{datasetDigest: '8'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.DATASET_MISMATCH],
    [{preparedInputsDigest: '9'.repeat(64)}, PREDECESSOR_PROGRESS_REFUSAL.PREPARED_INPUTS_MISMATCH],
    [
      {policy: {...binding.policy, automaticRerunMaxFiles: 99}},
      PREDECESSOR_PROGRESS_REFUSAL.POLICY_MISMATCH,
    ],
  ];
  for (const [override, expectedCode] of mutations) {
    const res = validatePredecessorProgress({
      directory: progressDir,
      expectedBinding: {...binding, ...override},
      now: fixedNow + 3500,
    });
    assert.equal(res.ok, false, `expected refusal ${expectedCode}`);
    assert.equal(res.reason, expectedCode);
  }

  // Expiry refusal.
  const expired = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + binding.policy.ttlMs + 1,
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, PREDECESSOR_PROGRESS_REFUSAL.EXPIRED);

  // Unresolved active worker refusal.
  const stateFile = path.join(progressDir, PREDECESSOR_PROGRESS_FILES.STATE);
  const rawState = JSON.parse(fs.readFileSync(stateFile, UTF8));
  fs.writeFileSync(stateFile, JSON.stringify({
    ...rawState, activeWorkers: [{workerId: 'w2', host: 'lab1', status: 'active'}],
  }));
  const unresolved = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 4000,
  });
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.reason, PREDECESSOR_PROGRESS_REFUSAL.UNRESOLVED_WORKER);

  // Restore state, then tamper sections.ndjson -> OUTPUT_DIGEST_MISMATCH.
  fs.writeFileSync(stateFile, JSON.stringify(rawState));
  const persistedSections = path.join(progressDir, PREDECESSOR_PROGRESS_FILES.SECTIONS);
  fs.appendFileSync(persistedSections, '\n');
  const tamperedSections = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 4000,
  });
  assert.equal(tamperedSections.ok, false);
  assert.equal(tamperedSections.reason, PREDECESSOR_PROGRESS_REFUSAL.OUTPUT_DIGEST_MISMATCH);

  // Truncate sections.ndjson mid-JSON -> CORRUPT_SECTIONS.
  fs.writeFileSync(persistedSections, '{"kind":"start"');
  const corruptSections = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 4000,
  });
  assert.equal(corruptSections.ok, false);
  assert.equal(corruptSections.reason, PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_SECTIONS);

  // Truncate state.json mid-write -> CORRUPT_STATE.
  fs.writeFileSync(stateFile, '{"schema":');
  const corruptState = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 4000,
  });
  assert.equal(corruptState.ok, false);
  assert.equal(corruptState.reason, PREDECESSOR_PROGRESS_REFUSAL.CORRUPT_STATE);
});

test('Step 3.2: loadPredecessor handles older base without progress module safely and exposes progress support on newer base', async () => {
  // Base 5940e7de5 predates scripts/predecessor-progress-retention.js -> must load cleanly with hasProgressSupport=false.
  const older = await loadPredecessor({
    root: process.cwd(),
    base: '5940e7de5c1cadffbdc43ee85ddcebd4278f828b',
    changedPaths: ['scripts/checks/proof-machinery.js'],
    vanishedPaths: new Set(),
  });
  assert.equal(older.problem, undefined, older.problem);
  try {
    assert.equal(older.predecessor.hasProgressSupport, false);
    assert.equal(older.predecessor.progress, null);
  } finally {
    older.predecessor?.remove?.();
  }

  // Real Stage 1 base 0a2e00b6b exposes hasProgressSupport === true and full progress owner.
  const stage1Base = await loadPredecessor({
    root: process.cwd(),
    base: '0a2e00b6b124b0bc66acfff58a5f927f09f8f5a2',
    changedPaths: ['scripts/checks/proof-machinery.js'],
    vanishedPaths: new Set(),
  });
  assert.equal(stage1Base.problem, undefined);
  try {
    assert.equal(stage1Base.predecessor.hasProgressSupport, true);
    assert.equal(typeof stage1Base.predecessor.progress.loadPredecessorProgress, 'function');
  } finally {
    stage1Base.predecessor?.remove?.();
  }

  // Stage 2 provePredecessor persists progress when predecessor exposes progress owner
  // and runs all tests on first invocation when no prior state exists.
  const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-prove-progress-'));
  const reportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-prove-report-'));
  try {
    const checkout = describeCheckout(process.cwd());
    const executedFiles = [];
    const predecessor = {
      base: '0a2e00b6b124b0bc66acfff58a5f927f09f8f5a2',
      directory: process.cwd(),
      hasPlacedRunner: false,
      hasProgressSupport: true,
      progressCapability: PREDECESSOR_PROGRESS_CAPABILITY,
      progress: {
        buildPredecessorProgressBinding, persistPredecessorProgress, loadPredecessorProgress,
      },
      retained: {required: [], outstanding: []},
      plan: () => ({tests: [{path: 'test/a.test.js'}], runLiveE2e: false, refusals: []}),
      planTestPaths: (p) => p.tests.map((e) => e.path),
      runFiles: (files, {env}) => {
        executedFiles.push(...files);
        appendExecutionSection(env[EXECUTION_SECTIONS_ENV], {
          kind: SECTION_KIND.START, runId: 'pred-stage1', checkout: {...checkout, clean: true},
          argv: files, planned: files,
        });
        appendExecutionSection(env[EXECUTION_SECTIONS_ENV], {
          kind: SECTION_KIND.END, runId: 'pred-stage1', exitStatus: 0,
          results: files.map((file) => ({
            file, ok: true, assertions: 1,
            attempts: [{attempt: 1, ok: true, assertions: 1, reasons: []}],
          })),
        });
        return 0;
      },
      report: {
        EXECUTION_SECTIONS_PATH: 'sections.ndjson',
        EXECUTION_REPORT_PATH: 'report.json',
        EXECUTION_SECTIONS_ENV,
        RETRY_POLICY: {ADMIT_QUALIFIED: 'admit-qualified'},
        openExecutionSections: (f) => {
          fs.mkdirSync(path.dirname(f), {recursive: true});
          fs.writeFileSync(f, '', UTF8);
          return f;
        },
        describeCheckout: () => ({...checkout, clean: true}),
        readExecutionRuns: () => [{
          runId: 'pred-stage1', complete: true, checkout: {...checkout, clean: true},
          planned: ['test/a.test.js'], exitStatus: 0,
          results: [{file: 'test/a.test.js', ok: true, assertions: 1,
            attempts: [{attempt: 1, ok: true, assertions: 1, reasons: []}]}],
        }],
        buildExecutionReport: (i) => ({schema: 'lagrange-test-execution-report/v1', ...i}),
        writeExecutionReport: (f, r) => fs.writeFileSync(f, JSON.stringify(r), UTF8),
        executionReportProblems: () => ({problems: []}),
      },
    };
    predecessor.defaultRunFiles = predecessor.runFiles;
    const proved = provePredecessor({
      predecessor,
      candidateTests: ['test/a.test.js'],
      checkoutRoot: process.cwd(),
      reportRoot,
      sha: checkout.head,
      write: () => {},
      progressDirectory: progressDir,
    });
    assert.equal(proved.status, 0);
    assert.deepEqual(executedFiles, ['test/a.test.js']);
    assert.ok(proved.progressState);
    assert.equal(
      fs.existsSync(path.join(progressDir, PREDECESSOR_PROGRESS_FILES.STATE)), true,
      'Stage 1 must atomically persist predecessor progress state',
    );
  } finally {
    fs.rmSync(progressDir, {recursive: true, force: true});
    fs.rmSync(reportRoot, {recursive: true, force: true});
  }
});

test('Step 3.5: aligned deadlines stop issuing work before drain reserve, distinguish diagnostics, prevent uncertain worker reassignment, and drain real child process', async (t) => {
  assert.equal(DEFAULT_TERMINATE_GRACE_MS, 15000,
    'thermal watchdog terminate grace must exceed 10s test-runner flush drain');

  // 1. Injected-clock manifest runner stops before cleanup reserve & writes incomplete report.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-manifest-deadline-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const manifestPath = 'manifest.json';
  fs.writeFileSync(path.join(dir, manifestPath), JSON.stringify({
    schemaVersion: 1,
    id: 'deadline-test',
    environment: {inherit: false, set: {}},
    commands: [
      {
        id: 'cmd-1', executable: process.execPath, argv: ['-e', '0'], timeoutMs: 60000,
        acceptableExitCodes: [0],
        requiredArtifact: {mode: 'captured-output', path: 'out/cmd-1.json'},
      },
      {
        id: 'cmd-2', executable: process.execPath, argv: ['-e', '0'], timeoutMs: 60000,
        acceptableExitCodes: [0],
        requiredArtifact: {mode: 'captured-output', path: 'out/cmd-2.json'},
      },
    ],
  }));

  let clock = 1_000_000;
  const ranCommands = [];
  const report = runAcceptanceManifest({
    root: dir,
    manifestPath,
    now: () => clock,
    deadlineAtMs: 1_050_000,
    drainReserveMs: 20_000,
    execute: (cmd, opts) => {
      ranCommands.push({
        id: cmd.id,
        parentDeadline: opts.env[ACCEPTANCE_PROOF.PARENT_DEADLINE_AT_MS_ENV],
      });
      clock += 35_000; // leaves 15s < 20s drain reserve before cmd-2!
      return {status: 0, signal: null, stdout: 'ok', stderr: ''};
    },
  });
  assert.equal(report.passed, false);
  assert.equal(report.incomplete, true);
  assert.equal(report.terminationReason, ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.DEADLINE_DRAIN);
  assert.deepEqual(ranCommands.map((c) => c.id), ['cmd-1']);
  assert.equal(ranCommands[0].parentDeadline, '1050000');
  assert.equal(report.commands[1].status, ACCEPTANCE_PROOF.STATUS_NOT_RUN);
  assert.equal(
    report.commands[1].diagnosticClass, ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.DEADLINE_DRAIN,
  );
  assert.match(report.nextAction, /cmd-2/u);

  // 2. Diagnostic taxonomy distinguishes thermal-hold, lock-wait, lost-telemetry, deadline-drain, test-failure
  // using real Lagrange exit codes (reservation=75 + structured line, thermal=75, machine-lock=98)
  // without letting bare English text on exit 1 hijack test-failure.
  assert.equal(classifyCommandDiagnostic({
    status: 75, stdout: 'controller-reservation: controller-reservation-active - held\n', stderr: '',
  }), ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.LOCK_WAIT);
  assert.equal(classifyCommandDiagnostic({
    status: 75, stdout: '', stderr: 'thermal: refused - hot',
  }), ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.THERMAL_HOLD);
  assert.equal(classifyCommandDiagnostic({
    status: 98, stdout: 'machine-lock-busy={"agent":"other"}\n', stderr: '',
  }), ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.LOCK_WAIT);
  assert.equal(classifyCommandDiagnostic({
    status: 1, stdout: 'not ok 1 - lease held by node-2\nAssertionError: mismatch', stderr: '',
  }), ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.TEST_FAILURE);
  assert.equal(classifyCommandDiagnostic({
    status: 1, stdout: 'carinas-windows thermal: unmeasurable\nnot ok 1 - sql failed', stderr: '',
  }), ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.TEST_FAILURE);
  assert.equal(classifyCommandDiagnostic({
    status: 1, stdout: '', stderr: 'Harnessd response unavailable',
  }), ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.LOST_TELEMETRY);
  assert.equal(classifyCommandDiagnostic({status: null, signal: 'SIGTERM', stdout: '', stderr: ''}),
    ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.DEADLINE_DRAIN);
  assert.equal(classifyCommandDiagnostic({status: 1, stdout: '', stderr: 'AssertionError'}),
    ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.TEST_FAILURE);

  assert.equal(classifyPlacementDiagnostic({outcome: {status: null, reason: 'lost'}}),
    PLACEMENT_DIAGNOSTIC.UNRESOLVED_WORKER);
  assert.equal(classifyPlacementDiagnostic({outcome: {status: 75, log: ''}, refusal: 'too hot to run'}),
    PLACEMENT_DIAGNOSTIC.THERMAL_HOLD);
  assert.equal(classifyPlacementDiagnostic({
    outcome: {status: 98, log: ''}, lines: ['machine-lock-busy={"agent":"other"}'],
  }), PLACEMENT_DIAGNOSTIC.LOCK_WAIT);
  assert.equal(classifyPlacementDiagnostic({
    outcome: {status: 75, log: ''}, refusal: 'held by another agent',
  }), PLACEMENT_DIAGNOSTIC.LOCK_WAIT);
  assert.equal(classifyPlacementDiagnostic({outcome: {status: 1, reason: 'Harnessd response unavailable'}}),
    PLACEMENT_DIAGNOSTIC.LOST_TELEMETRY);

  // 3. runClassifiedTestFiles stops issuing lanes when parent deadline minus reserve is reached.
  const lines = [];
  const laneStatus = runClassifiedTestFiles(
    ['test/scripts/entrypoint-identity.test.js'].filter((f) => fs.existsSync(f)).length ?
      ['test/scripts/entrypoint-identity.test.js'] : ['test/scripts/push-gate-execution-integrity.test.js'],
    {
      root: process.cwd(),
      now: () => 2_000_000,
      env: {
        ...process.env,
        [ACCEPTANCE_PROOF.PARENT_DEADLINE_AT_MS_ENV]: '2010000',
        [ACCEPTANCE_PROOF.DRAIN_RESERVE_MS_ENV]: '30000',
      },
      spawn: () => assert.fail('must not spawn a lane past parent deadline drain reserve'),
      write: (text) => lines.push(text),
    },
  );
  assert.equal(laneStatus, 124);
  assert.match(lines.join(''), /deadline-budget-exhausted/u);

  // 4. Placement deadline alignment & worker-closure guard prevent reassigning uncertain live worker.
  const refusedBudget = alignedShardDeadlineMs({
    baseDeadlineMs: 120_000,
    env: {
      [ACCEPTANCE_PROOF.PARENT_DEADLINE_AT_MS_ENV]: '50000',
      [ACCEPTANCE_PROOF.DRAIN_RESERVE_MS_ENV]: '30000',
    },
    now: () => 25_000,
  });
  assert.equal(refusedBudget.allowed, false);
  assert.equal(refusedBudget.reason, DEADLINE_BUDGET_EXHAUSTED);
  assert.equal(isConfirmedWorkerClosed({status: 75, confirmedClosed: false}), false);
  assert.equal(isConfirmedWorkerClosed({status: 75}), true);

  let remoteCalled = 0;
  let reassignedToSecondHost = false;
  const placedStatus = await runPlacedTestFiles(
    ['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/d.test.js'],
    {
      env: {},
      planCosts: (files) => files.map((file) => ({
        file, ms: 120_000, jobs: 1, lane: 'ordinary', requires: [],
      })),
      runLocal: () => 0,
      commitAt: () => 'a'.repeat(40),
      checkBase: () => 'b'.repeat(40),
      discover: async () => ({
        machines: [
          {name: 'host-1', speed: 1, factor: 1, jobs: {ordinary: 4}, capability: {}},
          {name: 'host-2', speed: 1, factor: 1, jobs: {ordinary: 4}, capability: {}},
        ],
      }),
      runRemote: (shard) => {
        remoteCalled += 1;
        if (shard.machine.name === 'host-2' && remoteCalled > 2) reassignedToSecondHost = true;
        return {
          // Worker reports BUSY exit code but closure is NOT confirmed!
          done: Promise.resolve({
            status: 75, confirmedClosed: false, reason: 'unresolved-worker', log: '',
          }),
          abort: () => {},
        };
      },
      write: () => {},
    },
  );
  assert.ok(remoteCalled >= 1, 'must actually exercise remote placement');
  assert.notEqual(placedStatus, 0);
  assert.equal(reassignedToSecondHost, false,
    'uncertain/unclosed worker must never have its files reassigned to another host');

  // 5. Real bounded child-process SIGTERM drain via runAcceptanceManifestAsync.
  const flushMarker = path.join(dir, 'flushed-on-sigterm.txt');
  const drainManifest = 'drain-manifest.json';
  const childScript = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => {
      fs.writeFileSync(${JSON.stringify(flushMarker)}, 'flushed');
      process.exit(143);
    });
    setInterval(() => {}, 50);
  `;
  fs.writeFileSync(path.join(dir, drainManifest), JSON.stringify({
    schemaVersion: 1,
    id: 'real-drain-test',
    environment: {inherit: true, set: {}},
    commands: [{
      id: 'slow-cmd',
      executable: process.execPath,
      argv: ['-e', childScript],
      timeoutMs: 300,
      acceptableExitCodes: [0],
      requiredArtifact: {mode: 'captured-output', path: 'out/slow-cmd.json'},
    }],
  }));
  const asyncReport = await runAcceptanceManifestAsync({
    root: dir,
    manifestPath: drainManifest,
    terminateGraceMs: 150,
    waitForThermal: null,
  });
  assert.equal(asyncReport.passed, false);
  assert.equal(asyncReport.incomplete, true);
  assert.equal(asyncReport.terminationReason, ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.DEADLINE_DRAIN);
  assert.equal(fs.existsSync(flushMarker), true,
    'detached child process must receive SIGTERM during drain grace and flush cleanly before SIGKILL');
  assert.equal(fs.readFileSync(flushMarker, UTF8), 'flushed');
});

test('Step 3 Stage 1 adversarial regressions (Findings 1-6): retry eligibility, zero-assert refusal, tampered state/expiry/obligations/nulls, process-group cleanup, jobs cap, malformed manifest', async (t) => {
  // Finding 1 & 2: real evaluateRetryEligibility(file, attempt, {root}), zero-assertion refusal,
  // tampered state.planned, tampered state.expiresAt, outstanding nonTestObligations, null identity.
  const repo = makeDisposableGitRepo(t);
  const planned = [
    'test/infra-fail.test.js', 'test/retried-pass.test.js',
    'test/zero-assert.test.js', 'test/unsettled.test.js',
  ];
  const sectionsFile = path.join(repo.dir, 'test-output/f1-sections.ndjson');
  writePartialSections(sectionsFile, repo.checkout, planned, [
    {
      file: 'test/infra-fail.test.js', ok: false, assertions: 0,
      attempts: [{
        attempt: 1, ok: false, assertions: 0, signal: 'SIGKILL', status: null,
        reasons: ['test process received SIGKILL'],
      }],
    },
    {
      file: 'test/retried-pass.test.js', ok: true, assertions: 5,
      attempts: [
        {
          attempt: 1, ok: false, assertions: 0, signal: 'SIGKILL', status: null,
          reasons: ['test process received SIGKILL'],
        },
        {attempt: 2, ok: true, assertions: 5, reasons: []},
      ],
    },
    {
      file: 'test/zero-assert.test.js', ok: true, assertions: 0,
      attempts: [{attempt: 1, ok: true, assertions: 0, reasons: []}],
    },
  ]);
  const {binding, bindingDigest} = buildPredecessorProgressBinding({
    checkoutRoot: repo.dir, baseSha: repo.baseSha, candidateSha: repo.candidateSha,
    planned, retained: [], liveChecks: [], route: 'predecessor',
  });
  const progressDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-f12-'));
  t.after(() => fs.rmSync(progressDir, {recursive: true, force: true}));
  const fixedNow = 1_700_000_000_000;
  const saved = persistPredecessorProgress({
    checkoutRoot: repo.dir, sectionsFile, binding, bindingDigest, planned,
    nonTestObligations: {preparation: 'passed', duplication: 'passed'},
    now: fixedNow, directory: progressDir,
  });
  assert.equal(saved.ok, true);

  const v1 = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    checkoutRoot: repo.dir, now: fixedNow + 1000,
  });
  assert.equal(v1.ok, true);
  assert.deepEqual(v1.completedFiles, ['test/retried-pass.test.js'],
    'qualified SIGKILL->pass must complete; zero-assert pass must NEVER complete');
  assert.deepEqual(v1.remainingFiles, ['test/infra-fail.test.js', 'test/unsettled.test.js'],
    'retryable SIGKILL interruption must stay in remainingFiles');
  assert.deepEqual(v1.nonRetryableFiles.map((e) => e.file), ['test/zero-assert.test.js']);

  // Finding 2a: tampered state.planned -> PLAN_DIGEST_MISMATCH.
  const statePath = path.join(progressDir, PREDECESSOR_PROGRESS_FILES.STATE);
  const origState = JSON.parse(fs.readFileSync(statePath, UTF8));
  fs.writeFileSync(statePath, JSON.stringify({...origState, planned: ['test/retried-pass.test.js']}));
  const tamperedPlan = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 1000,
  });
  assert.equal(tamperedPlan.ok, false);
  assert.equal(tamperedPlan.reason, PREDECESSOR_PROGRESS_REFUSAL.PLAN_DIGEST_MISMATCH);

  // Finding 2b: tampered state.expiresAt beyond retainedAt + ttlMs -> EXPIRED.
  fs.writeFileSync(statePath, JSON.stringify({...origState, expiresAt: 9_999_999_999_999}));
  const tamperedExpiry = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 1000,
  });
  assert.equal(tamperedExpiry.ok, false);
  assert.equal(tamperedExpiry.reason, PREDECESSOR_PROGRESS_REFUSAL.EXPIRED);

  // Finding 2c: outstanding nonTestObligations -> NON_TEST_OBLIGATION_OUTSTANDING.
  fs.writeFileSync(statePath, JSON.stringify({
    ...origState, nonTestObligations: {preparation: 'failed', duplication: 'pending'},
  }));
  const badOblig = validatePredecessorProgress({
    directory: progressDir, expectedBinding: binding, expectedBindingDigest: bindingDigest,
    now: fixedNow + 1000,
  });
  assert.equal(badOblig.ok, false);
  assert.equal(badOblig.reason, PREDECESSOR_PROGRESS_REFUSAL.NON_TEST_OBLIGATION_OUTSTANDING);

  // Finding 2d: null equality on mandatory identity fields must fail closed.
  const nullBinding = {...binding, candidateTree: null};
  fs.writeFileSync(statePath, JSON.stringify({...origState, binding: nullBinding}));
  const nullTree = validatePredecessorProgress({
    directory: progressDir, expectedBinding: nullBinding, now: fixedNow + 1000,
  });
  assert.equal(nullTree.ok, false);
  assert.equal(nullTree.reason, PREDECESSOR_PROGRESS_REFUSAL.CANDIDATE_TREE_MISMATCH);

  // Finding 3b: leader exits on SIGTERM while grandchild ignores SIGTERM and holds stdio open ->
  // executeCommandWithAlignedDeadline must SIGKILL the process group and never hang or leak.
  const gcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step3-f3-gc-'));
  t.after(() => fs.rmSync(gcDir, {recursive: true, force: true}));
  const gcPidFile = path.join(gcDir, 'gc.pid');
  const gcScript = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => {});
    fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid));
    setInterval(() => {}, 1000);
  `;
  const leaderScript = `
    const {spawn} = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(gcScript)}], {stdio: 'inherit'});
    process.on('SIGTERM', () => process.exit(143));
    setInterval(() => {}, 1000);
  `;
  const gcExec = await executeCommandWithAlignedDeadline({
    id: 'gc-test', executable: process.execPath, argv: ['-e', leaderScript], timeoutMs: 300,
  }, {root: gcDir, env: process.env, timeoutMs: 300, terminateGraceMs: 100});
  assert.equal(gcExec.deadlineDrained, true);
  if (fs.existsSync(gcPidFile)) {
    const gcPid = Number(fs.readFileSync(gcPidFile, UTF8).trim());
    let alive = true;
    const reapDeadline = Date.now() + 1000;
    while (alive && Date.now() < reapDeadline) {
      try {
        process.kill(gcPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 20));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, 'grandchild ignoring SIGTERM must be SIGKILLed with process group');
  }

  // Finding 3a: parent SIGTERM to run-project-hardening-acceptance.js terminates detached child.
  const orphanPidFile = path.join(gcDir, 'child.pid');
  const orphanManifest = path.join(gcDir, 'orphan-manifest.json');
  const orphanChild = `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(orphanPidFile)}, String(process.pid));
    setInterval(() => {}, 1000);
  `;
  fs.writeFileSync(orphanManifest, JSON.stringify({
    schemaVersion: 1, id: 'orphan-test', environment: {inherit: true, set: {}},
    commands: [{
      id: 'loop', executable: process.execPath, argv: ['-e', orphanChild],
      timeoutMs: 30000, acceptableExitCodes: [0],
      requiredArtifact: {mode: 'captured-output', path: 'out/loop.json'},
    }],
  }));
  const parent = spawn(process.execPath, [
    path.resolve('scripts/run-project-hardening-acceptance.js'),
    '--manifest', orphanManifest,
  ], {cwd: gcDir, env: {...process.env, LAGRANGE_SKIP_THERMAL_GATE: '1'}, stdio: 'ignore'});
  const waitStart = Date.now();
  while (!fs.existsSync(orphanPidFile) && Date.now() - waitStart < 3000) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(fs.existsSync(orphanPidFile), true, 'child should start and write PID');
  const childPid = Number(fs.readFileSync(orphanPidFile, UTF8).trim());
  parent.kill('SIGTERM');
  await new Promise((r) => parent.once('close', r));
  await new Promise((r) => setTimeout(r, 150));
  let orphanAlive = false;
  try {
    process.kill(childPid, 0);
    orphanAlive = true;
  } catch {
    orphanAlive = false;
  }
  assert.equal(orphanAlive, false,
    'parent SIGTERM to run-project-hardening-acceptance must never orphan detached child');

  // Finding 6: LAGRANGE_LANE_JOBS_CAP honored in laneEstimates + malformed manifest refuses cleanly
  // + post-thermal-wait deadline re-check stops launch cleanly.
  const capPlan = buildEffectivePushProofPlan({
    root: process.cwd(),
    range: {base: 'HEAD', source: 'environment'},
    plan: {
      kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
      changedPaths: ['src/cli/admin-cli-render-methods.js'],
      tests: [{path: 'test/scripts/push-gate-execution-integrity.test.js', reasons: ['direct']}],
      runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    env: {...process.env, LAGRANGE_LANE_JOBS_CAP: '1'},
  });
  assert.equal(capPlan.ok, true, JSON.stringify(capPlan.refusals));
  assert.equal(capPlan.laneEstimates.lanes[0].jobs, 1,
    'defaultEstimateLanes must honor LAGRANGE_LANE_JOBS_CAP');

  fs.mkdirSync(path.join(repo.dir, 'test/manifests'), {recursive: true});
  fs.writeFileSync(path.join(repo.dir, POSTPUSH_MANIFEST_PATH), '{not-json');
  const badManifestPlan = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: {
      kind: SELECTION_PRECISE, inert: true, refusalCode: null, refusals: [],
      changedPaths: ['docs/guide.md'], tests: [], runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
  });
  assert.equal(badManifestPlan.ok, false);
  assert.equal(badManifestPlan.exitCode, 1);

  // Post-thermal-wait deadline exhaustion in runAcceptanceManifest stops command launch.
  let postThermalClock = 1_000_000;
  const postThermalReport = runAcceptanceManifest({
    root: gcDir,
    manifestPath: 'orphan-manifest.json',
    now: () => postThermalClock,
    deadlineAtMs: 1_050_000,
    drainReserveMs: 20_000,
    waitForThermal: () => {
      postThermalClock += 40_000;
      return {outcome: 'ok'};
    },
    execute: () => assert.fail('must not launch command when thermal wait exhausted deadline'),
  });
  assert.equal(postThermalReport.incomplete, true);
  assert.equal(
    postThermalReport.terminationReason, ACCEPTANCE_PROOF.DIAGNOSTIC_CLASS.DEADLINE_DRAIN,
  );
});

test('Step 3.1: selection attribution and recovery guidance cover overlap, observers, fixed-safety, predecessor, missing-reason, inert, and refusal plans', (t) => {
  const repo = makeDisposableGitRepo(t);
  const ctx = {baseCommit: repo.baseSha, exactCheckout: true, checkoutRoot: repo.dir};
  const effective = buildEffectivePushProofPlan({
    root: repo.dir,
    range: {base: repo.baseSha, source: 'environment'},
    plan: {
      kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
      changedPaths: ['scripts/checks/push-gate-change-proof.js'],
      tests: [
        {path: 'test/overlap.test.js', reasons: [
          'observer: files: scripts/runner.js', 'observer: files: scripts/alpha.js',
          'observer: files: scripts/beta.js',
        ]},
        {path: 'test/sole-runner.test.js', reasons: ['observer: files: scripts/runner.js']},
        {path: 'test/sole-beta.test.js', reasons: ['observer: files: scripts/beta.js']},
        {path: 'test/fixed-alpha.test.js', reasons: [
          'safety-spine', 'developer-smoke', 'observer: files: scripts/alpha.js',
        ]},
        {path: 'test/spine-only.test.js', reasons: ['safety-spine']},
        {path: 'test/smoke-only.test.js', reasons: ['developer-smoke']},
      ],
      runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    predecessor: {
      base: repo.baseSha, directory: repo.dir, hasPlacedRunner: false, hasProgressSupport: true,
      retained: {required: ['test/retained-only.test.js'], outstanding: []},
      plan: () => ({
        tests: [{path: 'test/overlap.test.js'}, {path: 'test/pred-only.test.js'}],
        runLiveE2e: false, refusals: [],
      }),
      planTestPaths: (p) => p.tests.map((entry) => entry.path),
    },
    estimateLanes: (_root, files) => ({
      lanes: [{
        lane: 'ordinary', jobs: 2, fileCount: files.length, estimatedMs: 1000, unknownCount: 0,
      }],
      totalEstimatedMs: 1000, unknownCount: 0,
    }),
  });

  const attr = summarizeSelectionAttribution(effective, {topObserverLimit: 2});
  assert.deepEqual(
    [attr.status, attr.effectiveCount, attr.overlappingCandidateCount, attr.singleCandidateCount,
      attr.provenanceOnlyCount, attr.missingReasonCount, attr.observerUniqueFileCount,
      attr.observerTriggerCount],
    ['ready', 8, 2, 4, 2, 0, 4, 3],
  );
  assert.deepEqual(attr.fixed, {
    uniqueCount: 3, fixedOnlyCount: 2, fixedAndVariableCount: 1,
    variableOnlyCount: 3, safetySpineCount: 2, developerSmokeCount: 2,
  });
  assert.deepEqual(attr.provenance, {
    predecessorSelectedCount: 2, predecessorRetainedCount: 1,
    fullCorpusCount: 0, provenanceOnlyCount: 2,
  });
  assert.deepEqual(attr.topObservers.map((o) => [o.trigger, o.fileCount, o.soleCandidateCount]), [
    ['scripts/beta.js', 2, 1], ['scripts/runner.js', 2, 1],
  ]);

  const summary = renderPushGatePlanSummary(effective, ctx);
  for (const pattern of [
    /Selection attribution \(from effective plan; read-only, does not authorize omitting tests\):/u,
    /2 overlapping, 4 single-candidate-reason, 2 provenance-only \(8 effective\)/u,
    /Fixed safety baseline: 3 unique \(2 safety-spine, 2 developer-smoke; 2 fixed-only, 1 also change-selected\)/u,
    /Provenance: 2 predecessor-selected, 1 predecessor-retained\./u,
    /scripts\/beta\.js: 2 files \(1 sole candidate reason\)\./u,
    /scripts\/alpha\.js: 2 files \(0 sole candidate reason\)\./u,
    /validate and resume retained predecessor progress/u,
    /`--rerun-outstanding` does not apply to predecessor unions/u,
  ]) assert.match(summary, pattern);
  assert.doesNotMatch(summary, /\b(?:droppable|auto-remove|skip tests)\b/iu);

  const predOnlyPlan = {...effective, tests: {
    candidate: [], predecessor: ['test/p.test.js'], retained: ['test/r.test.js'],
    effective: ['test/p.test.js', 'test/r.test.js'],
    reasonsByFile: {
      'test/p.test.js': ['predecessor-selected'], 'test/r.test.js': ['predecessor-retained'],
    },
  }};
  const predOnlyAttr = summarizeSelectionAttribution(predOnlyPlan);
  assert.deepEqual(
    [predOnlyAttr.status, predOnlyAttr.overlappingCandidateCount,
      predOnlyAttr.singleCandidateCount, predOnlyAttr.provenanceOnlyCount],
    ['ready', 0, 0, 2],
  );
  assert.match(renderPushGatePlanSummary(predOnlyPlan, ctx), /Top observer triggers: none\./u);

  const missingPlan = {...effective, tests: {...effective.tests, reasonsByFile: {}}};
  assert.equal(summarizeSelectionAttribution(missingPlan).status, 'unavailable');
  assert.match(renderPushGatePlanSummary(missingPlan, ctx),
    /Selection attribution: unavailable \(per-file selection reasons missing\)\./u);

  const inertPlan = {
    ...effective, route: EXECUTION_ROUTE.INERT, inert: true,
    predecessor: {...effective.predecessor, active: false},
    tests: {candidate: [], predecessor: [], retained: [], effective: [], reasonsByFile: {}},
    laneEstimates: {lanes: [], totalEstimatedMs: 0, unknownCount: 0},
  };
  assert.equal(summarizeSelectionAttribution(inertPlan).status, 'empty');
  const inertSummary = renderPushGatePlanSummary(inertPlan, ctx);
  assert.match(inertSummary, /Selection attribution: none \(0 effective test files\)\./u);
  assert.doesNotMatch(inertSummary, /Recovery guidance:/u);

  const basePred = {
    ...effective.predecessor, active: false, base: null,
    supportsProgressPersistence: false, progressConsumptionEnabled: false,
  };
  assert.equal(summarizeSelectionAttribution({...effective, ok: false}).status, 'refused');
  const refusedCase = (code, refusals, extra = {}) => ({
    ok: false, route: EXECUTION_ROUTE.REFUSED, refusalCode: code, refusals, ...extra,
  });
  const cases = [
    [refusedCase(REFUSAL_RELEASE_PROOF_REQUIRED, ['Release proof receipt is required']),
      [/Selection attribution: unavailable \(proof plan refused\)\./u, /npm run check:release/u]],
    [refusedCase(REFUSAL_UNKNOWN_SCOPE, [
      `${OBSERVATION_DRIFT_PROBLEM}: test/a.test.js: ${OBSERVATION_DRIFT_HINT}`,
    ]), [/Observation census drift: regenerate with node scripts\/generate-test-subsystem-classes\.js/u]],
    [refusedCase(REFUSAL_UNKNOWN_SCOPE, [REFUSED_IMPORT_GRAPH_PROBLEM]),
      [/node scripts\/generate-global-owner-debt-inventory\.js --refresh-import-graph-only/u]],
    [refusedCase('PREDECESSOR_REFUSED', ['deleted'], {
      predecessor: {...basePred, active: true, outstandingDeleted: ['test/del.test.js']},
    }), [/Deleted base obligation: restore the deleted required test/u]],
    [refusedCase('PREDECESSOR_REFUSED', ['no base'], {range: {...effective.range, base: null}}),
      [/LAGRANGE_CHECK_BASE=<base>/u]],
    [{route: EXECUTION_ROUTE.CONE, predecessor: basePred}, [
      /same-SHA continuation resumes unsettled files automatically/u,
      /npm run publish -- --rerun-outstanding "<why>"/u,
    ]],
    [{route: EXECUTION_ROUTE.PREDECESSOR_LOCAL, predecessor: {
      ...basePred, active: true, base: repo.baseSha, placementReason: 'placed-runner-unavailable',
    }}, [
      /base predecessor does not persist partial progress/u,
      /`--rerun-outstanding` does not apply to predecessor unions/u,
    ]],
  ];
  for (const [overrides, expected] of cases) {
    const out = renderPushGatePlanSummary({...effective, ...overrides}, ctx);
    for (const pattern of expected) assert.match(out, pattern);
  }
});
