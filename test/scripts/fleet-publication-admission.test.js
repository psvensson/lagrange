// Deterministic unit and negative-control suite for CP17C Stream 1:
// - single publisher admission path (`publishHead` / `runFleetPublicationAdmission`)
// - hash-chained cross-process safe NDJSON accounting (`fleet-accounting.js`)
// - private staged artifact relay (`fleet-artifact-relay.js`)
// - ephemeral-commit fleet landing checks (`fleet-landing-checks.js`)
// Proves `pushCalls.length === 0` on EVERY bad case and on green `--rehearse`,
// and `pushCalls.length === 1` on a complete green non-rehearse publish.

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import zlib from 'node:zlib';

import {PROOF_MODE, RANGE_SOURCE} from '../../scripts/checks/change-selection-constants.js';
import {execGit} from '../../scripts/checks/git-invocation.js';
import {IMPORT_GRAPH_PATH, IMPORT_GRAPH_SEAL_PATH} from '../../scripts/checks/impact-proof-cone-constants.js';
import {runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {buildEffectivePushProofPlan} from '../../scripts/checks/push-gate-effective-plan.js';
import {METRIC_REPORTS} from '../../scripts/metric-report-constants.js';
import {
  EXECUTION_REPORT_PATH, buildExecutionReport, fileResultRecord, writeExecutionReport,
} from '../../scripts/test-execution-report.js';
import {
  FLEET_ACCOUNTING_ENV, FLEET_ACCOUNTING_SCHEMA, FLEET_ATTEMPT_ENV, FLEET_EXPECTATIONS_ENV,
  FLEET_PLAN_DIGEST_ENV, appendReconciliationToEnvLedger, computeRecordDigest,
  createFleetAccountingLedger, formatAccountingSummary, readFleetAccountingLedger,
  recordFleetInvocation, recordToEnvLedger, sha256Hex, verifyFleetAccounting,
} from '../../scripts/lab/fleet-accounting.js';
import {
  ARTIFACT_KIND, DEFAULT_MAX_ARTIFACT_BYTES, buildExpectedArtifactsSpec, cleanupStagingDir,
  promoteStagedArtifacts, stageAndVerifyRelayedArtifacts,
} from '../../scripts/lab/fleet-artifact-relay.js';
import {
  cleanupEphemeralIndexCommit, materializeEphemeralIndexCommit, runFleetCanonicalImportGraphCheck,
  runFleetCanonicalImportGraphCheckSync, runFleetIntegrationMetadataRefresh,
  runFleetIntegrationMetadataRefreshSync, runFleetPreCommitChecks,
} from '../../scripts/lab/fleet-landing-checks.js';
import {OBSERVE_SCOPE} from '../../scripts/lab/fleet-native-contract.js';
import {
  FLEET_FORBIDDEN_AMBIENT_ENVS, FLEET_REFUSAL_CODE, FleetOnlyRefusalError,
  GATE_RED_MAIN_CHECKED_ENV, PLACEMENT_ENV, PLACEMENT_MODE, PUSH_ON_RED_ENV,
} from '../../scripts/lab/fleet-policy.js';
import {runNonPushingGateRehearsal} from '../../scripts/lab/fleet-prepush-orchestrator.js';
import {
  CANONICAL_PREPUSH_STAGES, FLEET_PREPUSH_RESULT_DIR_ENV, buildAttemptExpectationManifest,
  createDefaultGitTransport, diffControllerCpuMs, discoverEligibleFleetWorkers,
  rejectForbiddenFleetAmbientEnvs, runFleetPublicationAdmission, sampleControllerCpuMs,
} from '../../scripts/lab/fleet-publication-admission.js';
import {parsePublishArgs, publishHead} from '../../scripts/publish-head.js';

const UTF8 = 'utf8';
const BASE64 = 'base64';
const NEWLINE = '\n';
const CTRL_GEN = 'ecf9288d-8542-4a8e-b42a-d62b3609c233';
const WORKER_GEN = '27cbcac1-581d-4935-95a3-2a9475a105ca';
const INTENT_HEX = 'a'.repeat(64);
const PLAN_DIGEST = 'b'.repeat(64);
const ART_HEX = 'c'.repeat(64);
const LOCK_HEX = 'd'.repeat(64);
const TEST_FILE = 'test/unit/sample.test.js';
const WORKER_HOST = 'adam-laptop';
const LOCAL_HOST = 'local-workstation';
const COMPLETE_STATE = 'COMPLETE';
const FAILED_STATE = 'FAILED';
const FILE_SIZE_REL = METRIC_REPORTS.fileSize.reportPath;
const TEST_MANIFEST_IDS = Object.freeze(['model-contracts', 'change-proof']);
const DEAD_PID = 999_999_999;
const CONCURRENT_WORKERS = 5;
const FLEET_CLEAN_ENV = Object.freeze({[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET});

function git(cwd, args) {
  return String(execGit(args, {cwd, encoding: UTF8})).trim();
}

function makeUuid(seq) {
  return `11111111-1111-4111-8111-${String(seq).padStart(12, '0')}`;
}

function createRepoFixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-admit-'));
  t.after(() => fs.rmSync(parent, {recursive: true, force: true}));
  const root = path.join(parent, 'repo');
  fs.mkdirSync(path.join(root, '.githooks'), {recursive: true});
  fs.mkdirSync(path.join(root, 'src'), {recursive: true});
  fs.mkdirSync(path.join(root, 'test', 'unit'), {recursive: true});
  fs.mkdirSync(path.join(root, 'test', 'shards'), {recursive: true});
  fs.mkdirSync(path.join(root, 'scripts'), {recursive: true});
  fs.writeFileSync(path.join(root, '.gitignore'), 'test-output/\ndata/\nnode_modules/\n');
  fs.writeFileSync(path.join(root, '.githooks', 'pre-push'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
  fs.writeFileSync(path.join(root, 'src', 'mod.js'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(root, TEST_FILE), 'export const ok = true;\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({name: 'fixture', version: '1.0.0'}));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(root, 'src', 'mod.js'), 'export const x = 2;\n');
  git(root, ['add', 'src/mod.js']);
  git(root, ['commit', '-m', 'head']);
  const head = git(root, ['rev-parse', 'HEAD']);
  const tree = git(root, ['rev-parse', 'HEAD^{tree}']);
  const reservationDir = path.join(parent, 'reservations');
  return {parent, root, base, head, tree, reservationDir};
}

function makeFakeTransport(baseSha) {
  const pushCalls = [];
  let remoteTip = baseSha;
  return {
    pushCalls,
    transport: {
      remoteMainSha: () => remoteTip,
      fetchMain: () => {},
      push: (call) => {
        pushCalls.push(call);
        remoteTip = call.head;
      },
    },
  };
}

function makeFakePlan({head, tree, base}) {
  return {
    schema: 'lagrange-effective-push-gate-plan/v1',
    ok: true,
    exitCode: 0,
    range: {base, head, headTree: tree, clean: true, source: 'flag'},
    mode: 'change-proof',
    route: 'cone',
    inert: false,
    refusalCode: null,
    refusals: [],
    changedPaths: ['src/mod.js'],
    tests: {effective: [TEST_FILE]},
    liveChecks: [],
    staticObligations: {
      duplicationRequired: false,
      manifestCommandIds: [...TEST_MANIFEST_IDS],
    },
    planDigest: PLAN_DIGEST,
  };
}

function populateValidPrepushDir(dir, {head, base, attemptId, omitStage = null, summaryOk = true}) {
  const stages = {};
  for (const stageId of CANONICAL_PREPUSH_STAGES) {
    stages[stageId] = {stage: stageId, exitCode: 0, host: WORKER_HOST};
    if (stageId === omitStage) continue;
    fs.writeFileSync(path.join(dir, `${stageId}.json`), JSON.stringify({
      head, base, attemptId, stage: stageId, exitCode: 0,
      stdout: '', stderr: '', timingMs: {wallMs: 5},
    }));
  }
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify({
    ok: summaryOk,
    firstFailedStage: summaryOk ? null : 'lint',
    head, base, attemptId,
    fileSizeReportVerified: true,
    outstanding: [],
    stages,
  }));
}

function populateValidAcceptanceAndExec(worktree, {head, tree}) {
  const accDir = path.join(worktree, 'test-output', 'acceptance');
  fs.mkdirSync(accDir, {recursive: true});
  fs.writeFileSync(path.join(accDir, 'gate.report.json'), JSON.stringify({
    schemaVersion: 1,
    passed: true,
    incomplete: false,
    validationProblems: [],
    commands: TEST_MANIFEST_IDS.map((id) => ({id, status: 'PASS'})),
    summary: {
      total: TEST_MANIFEST_IDS.length, passed: TEST_MANIFEST_IDS.length, failed: 0, notRun: 0,
    },
  }));
  const report = buildExecutionReport({
    candidate: {sha: head, tree, clean: true, identity: null},
    producer: {kind: 'push-gate', id: 'test-1'},
    commands: [{label: 'cone', argv: ['node'], exitStatus: 0, runs: ['run-1']}],
    planned: [TEST_FILE],
    runs: [{
      runId: 'run-1',
      complete: true,
      exitStatus: 0,
      checkout: {head, tree, clean: true},
      argv: [TEST_FILE],
      planned: [TEST_FILE],
      results: [fileResultRecord({file: TEST_FILE, ok: true, assertions: 3})],
    }],
  });
  writeExecutionReport(path.join(worktree, EXECUTION_REPORT_PATH), report);
}

function makeInvocation(overrides) {
  return {
    host: WORKER_HOST,
    controllerGeneration: CTRL_GEN,
    workerGeneration: WORKER_GEN,
    bootId: 'boot-adam',
    intentDigest: INTENT_HEX,
    terminalState: COMPLETE_STATE,
    executionScopeClosed: true,
    leaseReleased: true,
    workloadStarted: true,
    exitCode: 0,
    trackedClean: true,
    cleanupVerified: true,
    workerCpuMs: 25,
    ...overrides,
  };
}

function populateCompleteLedger(env, {skipStage = null, skipShard = false, extraInv = false} = {}) {
  let reqSeq = 1;
  for (const stageId of CANONICAL_PREPUSH_STAGES) {
    if (stageId === skipStage) continue;
    recordToEnvLedger(makeInvocation({
      stage: 'prepush-static',
      invocationId: stageId,
      requestId: makeUuid(reqSeq++),
      commands: [{id: stageId, executable: 'node', argv: [], exitCode: 0, durationMs: 5}],
      artifactDigests: stageId === 'corpus-ratchets' ? {[FILE_SIZE_REL]: ART_HEX} : {},
    }), env);
  }
  recordToEnvLedger(makeInvocation({
    stage: 'postpush-manifest',
    invocationId: 'manifest:model-contracts',
    requestId: makeUuid(reqSeq++),
    commands: [{id: 'model-contracts', executable: 'npm', argv: [], exitCode: 0, durationMs: 10}],
  }), env);
  if (!skipShard) {
    recordToEnvLedger(makeInvocation({
      stage: 'classified-test-shard',
      invocationId: 'classified-test-shard:adam-laptop:1',
      requestId: makeUuid(reqSeq++),
      files: [TEST_FILE],
      commands: [{id: 'shard-1', executable: 'node', argv: [TEST_FILE], exitCode: 0, durationMs: 12}],
    }), env);
  }
  if (extraInv) {
    recordToEnvLedger(makeInvocation({
      stage: 'unexpected-stage',
      invocationId: 'unexpected:rogue',
      requestId: makeUuid(reqSeq++),
      commands: [],
    }), env);
  }
}

function makeAdmissionBaseOptions(fx, transport, hookFn) {
  return {
    root: fx.root,
    env: FLEET_CLEAN_ENV,
    gitTransport: transport,
    observeFleet: async () => [{
      host: WORKER_HOST, worker: WORKER_GEN, generation: CTRL_GEN,
      endpoint: 'peter@adam', workerState: 'READY', generationMatch: true,
      executionPolicy: {mode: 'sensor-required'}, thermal: {outcome: 'READY'},
    }],
    computeEffectivePlan: ({head, tree, base}) => makeFakePlan({head, tree, base}),
    skipProofCheckoutPrep: true,
    reservationDir: fx.reservationDir,
    queryCi: false,
    run: hookFn,
  };
}

function greenHook({omitStage = null, summaryOk = true, hookStatus = 0, ledgerOpts = {}} = {}) {
  return (_cmd, _args, opts) => {
    const dir = opts.env[FLEET_PREPUSH_RESULT_DIR_ENV];
    const head = opts.env.LAGRANGE_GATE_PUSHED_SHA;
    const base = opts.env.LAGRANGE_CHECK_BASE;
    const attemptId = opts.env[FLEET_ATTEMPT_ENV];
    const tree = git(opts.cwd, ['rev-parse', 'HEAD^{tree}']);
    populateValidPrepushDir(dir, {head, base, attemptId, omitStage, summaryOk});
    populateValidAcceptanceAndExec(opts.cwd, {head, tree});
    populateCompleteLedger(opts.env, ledgerOpts);
    return {status: hookStatus, stdout: '', stderr: ''};
  };
}

test('1. ambient skip/ledger/plan/prior-proof env vars rejected before worktree or push', async (t) => {
  const fx = createRepoFixture(t);
  assert.deepEqual(parsePublishArgs(['--dry-run', '--head', fx.head, '--base', fx.base, '--report', 'r.json']), {
    rehearse: true, head: fx.head, base: fx.base, report: 'r.json',
  });
  assert.throws(() => parsePublishArgs(['--git-transport', 'fake']), /unknown argument/u);
  assert.equal(typeof createDefaultGitTransport().push, 'function');

  for (const envName of FLEET_FORBIDDEN_AMBIENT_ENVS) {
    const {transport, pushCalls} = makeFakeTransport(fx.base);
    assert.throws(() => rejectForbiddenFleetAmbientEnvs({[envName]: '1'}), /untrusted ambient/u);
    await assert.rejects(
      () => publishHead({
        ...makeAdmissionBaseOptions(fx, transport, greenHook()),
        env: {...FLEET_CLEAN_ENV, [envName]: 'injected'},
        rehearse: false,
      }),
      /untrusted ambient fleet environment/u,
      `ambient ${envName} must be refused`,
    );
    assert.equal(pushCalls.length, 0, `${envName} must never reach push`);
    assert.equal(fs.existsSync(path.join(fx.root, 'test-output', 'publish-worktrees')), false);
  }
});

test('2 & 3. all-green stage files with nonzero parent or absent stage with zero parent never push', async (t) => {
  const fx = createRepoFixture(t);

  // Case A: all 5 stage JSONs exit 0, but hook/orchestrator exits nonzero
  const caseA = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, caseA.transport, greenHook({hookStatus: 1})),
      rehearse: false,
    }),
    /pre-push hook exited 1/u,
  );
  assert.equal(caseA.pushCalls.length, 0);

  // Case B: all 5 stage JSONs exit 0, hook exits 0, but summary.json ok=false
  const caseB = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, caseB.transport, greenHook({summaryOk: false})),
      rehearse: false,
    }),
    /pre-push summary/u,
  );
  assert.equal(caseB.pushCalls.length, 0);

  // Case C: absent stage JSON file with zero parent exit
  const caseC = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, caseC.transport, greenHook({omitStage: 'unused-exports'})),
      rehearse: false,
    }),
    /missing file unused-exports\.json/u,
  );
  assert.equal(caseC.pushCalls.length, 0);
});

test('4 & 5. validly rehashed incomplete ledger and bad/replayed/wrong-host/unresolved ledgers never push', async (t) => {
  const fx = createRepoFixture(t);

  // Validly hash-chained ledger missing an expected pre-push stage -> pushCalls.length === 0
  const missingStage = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, missingStage.transport,
        greenHook({ledgerOpts: {skipStage: 'lint'}})),
      rehearse: false,
    }),
    /missing expected pre-push stage: lint/u,
  );
  assert.equal(missingStage.pushCalls.length, 0);

  // Validly hash-chained ledger missing expected shard test file -> pushCalls.length === 0
  const missingShard = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, missingShard.transport,
        greenHook({ledgerOpts: {skipShard: true}})),
      rehearse: false,
    }),
    /missing expected test shard file/u,
  );
  assert.equal(missingShard.pushCalls.length, 0);

  // Extra unexpected invocation -> pushCalls.length === 0
  const extraInv = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, extraInv.transport,
        greenHook({ledgerOpts: {extraInv: true}})),
      rehearse: false,
    }),
    /unexpected invocation not in expectations/u,
  );
  assert.equal(extraInv.pushCalls.length, 0);

  // Direct ledger negative matrix: missing env ledger fails closed (never fabricates!),
  // symlink ledger, wrong host (local-workstation), duplicate pass, replayed requestId,
  // non-retryable retry, unresolved reconciliation, and native binding cross-check.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-acct-neg-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const missingPath = path.join(tmpDir, 'does-not-exist.ndjson');
  assert.throws(
    () => recordToEnvLedger(makeInvocation({invocationId: 'x', requestId: makeUuid(1)}), {
      [FLEET_ACCOUNTING_ENV]: missingPath,
    }),
    /missing or unreadable/u,
    'recordToEnvLedger must never fabricate a blank ledger',
  );
  assert.equal(fs.existsSync(missingPath), false);

  const ledgerPath = path.join(tmpDir, 'ledger.ndjson');
  const expectations = {
    invocations: [{stage: 's', invocationId: 'inv-1', commands: ['c1']}],
    expectedTests: [],
  };
  const handle = createFleetAccountingLedger({
    attemptId: makeUuid(90), head: fx.head, tree: fx.tree, base: fx.base,
    planDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations, outputPath: ledgerPath,
  });
  assert.equal(handle.ledger.schema, FLEET_ACCOUNTING_SCHEMA);
  const rec1 = recordFleetInvocation(ledgerPath, makeInvocation({
    stage: 's', invocationId: 'inv-1', requestId: makeUuid(1), exitCode: 1,
    terminalState: FAILED_STATE, retryable: false, commands: [],
  }));
  assert.equal(computeRecordDigest(rec1), rec1.recordDigest);
  recordFleetInvocation(ledgerPath, makeInvocation({
    stage: 's', invocationId: 'inv-1', requestId: makeUuid(1), attemptNumber: 2,
    host: LOCAL_HOST, commands: [{id: 'c1', executable: 'node', argv: [], exitCode: 0}],
  }));
  appendReconciliationToEnvLedger({
    requestId: makeUuid(77), host: WORKER_HOST, state: 'UNCERTAIN', executionScopeClosed: false,
  }, {[FLEET_ACCOUNTING_ENV]: ledgerPath});

  const negCheck = verifyFleetAccounting({
    ledgerPath, expectedHead: fx.head, expectedTree: fx.tree, expectedBase: fx.base,
    expectedPlanDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations,
    nativeStateDir: path.join(tmpDir, 'native-empty'), verifyNativeBindings: true,
  });
  assert.equal(negCheck.ok, false);
  const text = formatAccountingSummary(negCheck);
  assert.match(text, /FAIL/u);
  assert.match(text, /unauthorized or wrong host/u);
  assert.match(text, /duplicate requestId/u);
  assert.match(text, /non-retryable retry/u);
  assert.match(text, /fleet-unresolved-native-request/u);
  assert.match(text, /missing or unreadable native binding/u);

  const symlinkLedger = path.join(tmpDir, 'link.ndjson');
  fs.symlinkSync(ledgerPath, symlinkLedger);
  assert.equal(verifyFleetAccounting({
    ledgerPath: symlinkLedger, expectedHead: fx.head, expectedTree: fx.tree,
    expectedPlanDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations,
  }).ok, false);
});

test('6. private staged artifact relay rejects failed jobs, escapes, symlinks, bad digests, and stale reports', (t) => {
  const fx = createRepoFixture(t);
  assert.ok(DEFAULT_MAX_ARTIFACT_BYTES > 0);
  const existingOut = path.join(fx.root, 'test-output', 'keep.txt');
  fs.mkdirSync(path.dirname(existingOut), {recursive: true});
  fs.writeFileSync(existingOut, 'original-content');

  // Allowlist rejects escapes, .git, absolute untrusted paths, unmapped /var/tmp, tracked files, duplicates
  assert.throws(() => buildExpectedArtifactsSpec({root: fx.root, relayArtifacts: ['../escape.txt']}));
  assert.throws(() => buildExpectedArtifactsSpec({root: fx.root, relayArtifacts: ['.git/config']}));
  assert.throws(() => buildExpectedArtifactsSpec({root: fx.root, relayArtifacts: ['/etc/passwd']}));
  assert.throws(() => buildExpectedArtifactsSpec({root: fx.root, relayArtifacts: ['/var/tmp/x.ndjson']}));
  assert.throws(() => buildExpectedArtifactsSpec({root: fx.root, relayArtifacts: ['src/mod.js']}));
  assert.throws(() => buildExpectedArtifactsSpec({
    root: fx.root, relayArtifacts: ['test-output/a.txt', 'test-output/a.txt'],
  }));

  // Symlink parent rejected
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-sym-'));
  t.after(() => fs.rmSync(outsideDir, {recursive: true, force: true}));
  fs.symlinkSync(outsideDir, path.join(fx.root, 'test-output', 'sym'));
  assert.throws(() => buildExpectedArtifactsSpec({
    root: fx.root, relayArtifacts: ['test-output/sym/pwn.txt'],
  }), /symlink/u);

  // Failed job NEVER stages or modifies controller files
  const keepSpecs = buildExpectedArtifactsSpec({root: fx.root, relayArtifacts: ['test-output/keep.txt']});
  const payload = Buffer.from('corrupted-by-failed-job');
  const art = {
    relPath: 'test-output/keep.txt',
    sha256: sha256Hex(payload),
    bytes: payload.length,
    gzipBase64: zlib.gzipSync(payload).toString(BASE64),
  };
  const failedStage = stageAndVerifyRelayedArtifacts({
    root: fx.root, expectedSpecs: keepSpecs, returnedArtifacts: [art],
    jobOk: false, executionScopeClosed: true, trackedMutationDetected: false,
    jobState: FAILED_STATE,
  });
  assert.equal(failedStage.ok, false);
  assert.equal(failedStage.stagedDir, null);
  assert.equal(fs.readFileSync(existingOut, UTF8), 'original-content');

  // Oversize, bad digest, extra/missing artifacts all rejected
  const badDigest = stageAndVerifyRelayedArtifacts({
    root: fx.root, expectedSpecs: keepSpecs,
    returnedArtifacts: [{...art, sha256: '0'.repeat(64)}],
    jobOk: true, executionScopeClosed: true, trackedMutationDetected: false,
    jobState: COMPLETE_STATE,
  });
  assert.equal(badDigest.ok, false);

  const oversizeSpecs = buildExpectedArtifactsSpec({
    root: fx.root, relayArtifacts: ['test-output/keep.txt'], maxBytes: 4,
  });
  const oversizeRes = stageAndVerifyRelayedArtifacts({
    root: fx.root, expectedSpecs: oversizeSpecs, returnedArtifacts: [art],
    jobOk: true, executionScopeClosed: true, trackedMutationDetected: false,
    jobState: COMPLETE_STATE,
  });
  assert.equal(oversizeRes.ok, false);

  // Stale file-size report rejected; fresh provenance-v2 report verified & promoted atomically
  const fsSpecs = buildExpectedArtifactsSpec({root: fx.root, relayArtifacts: [FILE_SIZE_REL]});
  assert.equal(fsSpecs[0].kind, ARTIFACT_KIND.FILE_SIZE_REPORT);
  const staleBuf = Buffer.from(JSON.stringify({provenance: {schema: 'metric-report-provenance-v2', id: 'fileSize', reportDigest: '0'.repeat(64)}}));
  const staleRes = stageAndVerifyRelayedArtifacts({
    root: fx.root, expectedSpecs: fsSpecs,
    returnedArtifacts: [{
      relPath: FILE_SIZE_REL, sha256: sha256Hex(staleBuf), bytes: staleBuf.length,
      gzipBase64: zlib.gzipSync(staleBuf).toString(BASE64),
    }],
    jobOk: true, executionScopeClosed: true, trackedMutationDetected: false,
    jobState: COMPLETE_STATE,
  });
  assert.equal(staleRes.ok, false);

  const helper = path.join(os.tmpdir(), `lagrange-fsize-${process.pid}-${Date.now()}.mjs`);
  const provUrl = JSON.stringify(
    pathToFileURL(path.resolve('scripts/metric-report-provenance.js')).href,
  );
  fs.writeFileSync(helper,
    `import {beginMetricMeasurement, finishMetricMeasurement} from ${provUrl};\n` +
    'const m = beginMetricMeasurement("fileSize", {root: process.argv[2]});\n' +
    'process.stdout.write(finishMetricMeasurement(m, {entries: []}, {version: 1}));\n');
  const prodRun = spawnSync(process.execPath, [helper, fx.root], {encoding: UTF8});
  fs.rmSync(helper, {force: true});
  assert.equal(prodRun.status, 0, prodRun.stderr);
  const producedPath = prodRun.stdout.trim();
  const freshBytes = fs.readFileSync(producedPath);
  fs.rmSync(producedPath);
  const freshStage = stageAndVerifyRelayedArtifacts({
    root: fx.root, expectedSpecs: fsSpecs,
    returnedArtifacts: [{
      relPath: FILE_SIZE_REL, sha256: sha256Hex(freshBytes), bytes: freshBytes.length,
      gzipBase64: zlib.gzipSync(freshBytes).toString(BASE64),
    }],
    jobOk: true, executionScopeClosed: true, trackedMutationDetected: false,
    jobState: COMPLETE_STATE,
    head: fx.head, tree: fx.tree, base: fx.base,
  });
  assert.equal(freshStage.ok, true, freshStage.problems.join('; '));
  const promoted = promoteStagedArtifacts(freshStage);
  assert.equal(promoted.digests[FILE_SIZE_REL], sha256Hex(freshBytes));
  assert.equal(fs.existsSync(producedPath), true);
  cleanupStagingDir(freshStage.stagedDir);

  // Import-graph bad seal rejected
  const seal = {
    schemaVersion: 1, importGraphSchemaVersion: 'g-v2',
    sourceDigest: ART_HEX, producerInputDigest: ART_HEX,
    resolverStateDigest: ART_HEX, snapshotDigest: ART_HEX,
  };
  fs.writeFileSync(path.join(fx.root, IMPORT_GRAPH_SEAL_PATH), JSON.stringify(seal));
  const igSpecs = buildExpectedArtifactsSpec({root: fx.root, relayArtifacts: [IMPORT_GRAPH_PATH]});
  const badGraph = Buffer.from(JSON.stringify({schemaVersion: 'g-v2', snapshotDigest: '0'.repeat(64), importers: {'a.js': []}}));
  const badIg = stageAndVerifyRelayedArtifacts({
    root: fx.root, expectedSpecs: igSpecs,
    returnedArtifacts: [{
      relPath: IMPORT_GRAPH_PATH, sha256: sha256Hex(badGraph), bytes: badGraph.length,
      gzipBase64: zlib.gzipSync(badGraph).toString(BASE64),
    }],
    jobOk: true, executionScopeClosed: true, trackedMutationDetected: false,
    jobState: COMPLETE_STATE,
  });
  assert.equal(badIg.ok, false);
});

test('7. nonzero git status exit or nonzero worktree removal exit refuses and never pushes', async (t) => {
  const fx = createRepoFixture(t);

  const badStatus = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, badStatus.transport, greenHook()),
      checkStatus: () => ({status: 128, stdout: '', stderr: 'status failed'}),
      rehearse: false,
    }),
    /git status failed/u,
  );
  assert.equal(badStatus.pushCalls.length, 0);

  const badRemove = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, badRemove.transport, greenHook()),
      removeWorktreeFn: () => ({status: 1, stdout: '', stderr: 'worktree remove refused'}),
      rehearse: false,
    }),
    /git worktree remove --force failed/u,
  );
  assert.equal(badRemove.pushCalls.length, 0);
});

test('8. concurrent cross-process ledger appends serialize cleanly with dead-PID lock eviction', async (t) => {
  const fx = createRepoFixture(t);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-lock-race-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const ledgerPath = path.join(tmpDir, 'concurrent.ndjson');
  const attemptId = makeUuid(500);
  const expectations = {
    invocations: Array.from({length: CONCURRENT_WORKERS}, (_, i) => ({
      stage: 'race', invocationId: `worker-${i}`, commands: [],
    })),
    expectedTests: [],
  };
  createFleetAccountingLedger({
    attemptId, head: fx.head, tree: fx.tree, base: fx.base,
    planDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations, outputPath: ledgerPath,
  });
  // Seed a dead-PID stale lock to verify safe dead-PID eviction before concurrent appends
  fs.writeFileSync(`${ledgerPath}.lock`, JSON.stringify({pid: DEAD_PID, createdAt: new Date().toISOString()}));

  const acctUrl = pathToFileURL(path.resolve('scripts/lab/fleet-accounting.js')).href;
  const childCode = [
    `import {recordToEnvLedger} from ${JSON.stringify(acctUrl)};`,
    'const idx = Number(process.argv[1]);',
    'const rid = `22222222-2222-4222-8222-${String(idx + 1).padStart(12, "0")}`;',
    'recordToEnvLedger({',
    '  stage: "race", invocationId: `worker-${idx}`, host: "adam-laptop",',
    `  controllerGeneration: ${JSON.stringify(CTRL_GEN)}, workerGeneration: ${JSON.stringify(WORKER_GEN)},`,
    `  bootId: "b", requestId: rid, intentDigest: ${JSON.stringify(INTENT_HEX)},`,
    '  terminalState: "COMPLETE", executionScopeClosed: true, exitCode: 0,',
    '  trackedClean: true, cleanupVerified: true, commands: [],',
    '});',
  ].join(NEWLINE);

  const children = Array.from({length: CONCURRENT_WORKERS}, (_, idx) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, String(idx)], {
        env: {
          ...process.env,
          [FLEET_ACCOUNTING_ENV]: ledgerPath,
          [FLEET_ATTEMPT_ENV]: attemptId,
          [FLEET_PLAN_DIGEST_ENV]: PLAN_DIGEST,
          [FLEET_EXPECTATIONS_ENV]: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
      });
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`child ${idx} exited ${code}: ${stderr}`));
      });
    }));
  await Promise.all(children);

  assert.equal(fs.existsSync(`${ledgerPath}.lock`), false);
  const loaded = readFleetAccountingLedger(ledgerPath);
  assert.equal(loaded.chainValid, true, loaded.chainProblems.join('; '));
  assert.equal(loaded.entries.length, CONCURRENT_WORKERS + 1);
  const verified = verifyFleetAccounting({
    ledgerPath, expectedHead: fx.head, expectedTree: fx.tree, expectedBase: fx.base,
    expectedAttemptId: attemptId, expectedPlanDigest: PLAN_DIGEST,
    allowedHosts: [WORKER_HOST], expectations,
  });
  assert.equal(verified.ok, true, verified.problems.join('; '));
});

test('9 & 10. green --rehearse never pushes & records descendant CPU; green publish pushes exactly once', async (t) => {
  const fx = createRepoFixture(t);
  const reportPath = path.join(fx.parent, 'rehearsal-report.json');
  const cpuBefore = sampleControllerCpuMs();
  const cpuDiff = diffControllerCpuMs(cpuBefore, sampleControllerCpuMs());
  assert.ok(Number.isFinite(cpuDiff.totalMs));

  const exp = buildAttemptExpectationManifest({
    attemptId: makeUuid(80), head: fx.head, tree: fx.tree, base: fx.base, baseTree: fx.tree,
    plan: makeFakePlan({head: fx.head, tree: fx.tree, base: fx.base}),
    allowedHosts: [WORKER_HOST], worktree: fx.root,
  });
  assert.equal(exp.planDigest, PLAN_DIGEST);

  // 9. Green --rehearse via publishHead AND runNonPushingGateRehearsal: pushCalls.length === 0
  const rehearseTx = makeFakeTransport(fx.base);
  const rehearsed = await publishHead({
    ...makeAdmissionBaseOptions(fx, rehearseTx.transport, greenHook()),
    rehearse: true,
    report: reportPath,
  });
  assert.equal(rehearsed.ok, true);
  assert.equal(rehearsed.rehearsed, true);
  assert.equal(rehearsed.pushed, false);
  assert.equal(rehearsed.cleanupVerified, true);
  assert.equal(rehearseTx.pushCalls.length, 0);
  assert.equal(fs.existsSync(reportPath), true);
  const written = JSON.parse(fs.readFileSync(reportPath, UTF8));
  assert.equal(written.planDigest, PLAN_DIGEST);
  assert.ok(typeof written.controllerCpuMs.childrenUserMs === 'number');

  const orchRehearse = await runNonPushingGateRehearsal({
    ...makeAdmissionBaseOptions(fx, rehearseTx.transport, greenHook()),
    head: fx.head, base: fx.base,
  });
  assert.equal(orchRehearse.ok, true);
  assert.equal(rehearseTx.pushCalls.length, 0);

  // 10. Green non-rehearse publish: gitTransport.push called EXACTLY ONCE
  const liveTx = makeFakeTransport(fx.base);
  const published = await publishHead({
    ...makeAdmissionBaseOptions(fx, liveTx.transport, greenHook()),
    rehearse: false,
  });
  assert.equal(published.ok, true);
  assert.equal(published.pushed, true);
  assert.equal(liveTx.pushCalls.length, 1);
  assert.equal(liveTx.pushCalls[0].head, fx.head);
  assert.equal(liveTx.pushCalls[0].refspec, `${fx.head}:refs/heads/main`);
  assert.equal(fs.existsSync(published.receipt), true);

  // Direct admission export & ephemeral commit lifecycle check (zero history mutation)
  const beforeHead = git(fx.root, ['rev-parse', 'HEAD']);
  const eph = materializeEphemeralIndexCommit(fx.root, FLEET_CLEAN_ENV);
  assert.equal(eph.parentHead, beforeHead);
  cleanupEphemeralIndexCommit(fx.root, eph, FLEET_CLEAN_ENV);
  assert.equal(git(fx.root, ['rev-parse', 'HEAD']), beforeHead);
  assert.equal(typeof runFleetPublicationAdmission, 'function');
  assert.equal(typeof runFleetPreCommitChecks, 'function');
  assert.equal(typeof runFleetCanonicalImportGraphCheck, 'function');
  assert.equal(typeof runFleetIntegrationMetadataRefresh, 'function');
  assert.equal(typeof runFleetCanonicalImportGraphCheckSync, 'function');
  assert.equal(typeof runFleetIntegrationMetadataRefreshSync, 'function');
  assert.equal(LOCK_HEX.length, 64);
});

test('11. HIGH-1: buildPlanDigest ignores range.source and change-proof refuses digest mismatch', (t) => {
  const fx = createRepoFixture(t);
  const samplePlan = {
    kind: 'PRECISE',
    changedPaths: ['src/mod.js'],
    tests: [{path: TEST_FILE, reasons: ['direct']}],
    refusals: [],
    refusalCode: null,
    runLiveE2e: false,
    inert: false,
  };
  const decision = {mode: PROOF_MODE.CHANGE_PROOF, reasons: []};
  const common = {
    root: fx.root,
    plan: samplePlan,
    decision,
    env: FLEET_CLEAN_ENV,
    labState: {controller: {}, nodes: {}},
    estimateLanes: () => ({ok: true, lanes: [], totalEstimatedMs: 0, unknownCount: 0}),
  };
  const flagPlan = buildEffectivePushProofPlan({
    ...common, range: {base: fx.base, source: RANGE_SOURCE.FLAG}, head: fx.head, committed: true,
  });
  const envPlan = buildEffectivePushProofPlan({
    ...common, range: {base: fx.base, source: RANGE_SOURCE.ENVIRONMENT}, head: null,
    committed: false,
  });
  assert.equal(flagPlan.ok, true);
  assert.equal(envPlan.ok, true);
  assert.equal(flagPlan.range.source, RANGE_SOURCE.FLAG);
  assert.equal(envPlan.range.source, RANGE_SOURCE.ENVIRONMENT);
  assert.equal(flagPlan.range.base, envPlan.range.base);
  assert.equal(flagPlan.range.baseTree, envPlan.range.baseTree);
  assert.equal(flagPlan.range.head, envPlan.range.head);
  assert.equal(flagPlan.range.headTree, envPlan.range.headTree);
  assert.equal(flagPlan.range.clean, true);
  assert.equal(envPlan.range.clean, true);
  assert.equal(flagPlan.planDigest, envPlan.planDigest);

  const dirtyPlan = buildEffectivePushProofPlan({
    ...common,
    range: {base: fx.base, source: RANGE_SOURCE.FLAG},
    describeCheckoutFn: () => ({head: fx.head, tree: fx.tree, clean: false, root: fx.root}),
  });
  assert.notEqual(dirtyPlan.planDigest, flagPlan.planDigest);

  // push-gate-change-proof must fail closed when authoritative env planDigest mismatches
  assert.throws(
    () => runDecision(samplePlan, decision, {
      env: {...FLEET_CLEAN_ENV, [FLEET_PLAN_DIGEST_ENV]: PLAN_DIGEST},
      effective: {ok: true, planDigest: 'f'.repeat(64)},
      head: () => fx.head,
      checkoutRoot: fx.root,
      reportRoot: fx.root,
      clearScope: () => {},
      writeScope: () => {},
      write: () => {},
      runCone: () => 0,
      runDuplication: () => 0,
      runLiveE2e: () => 0,
    }),
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.ACCOUNTING_INVALID &&
      /authoritative planDigest mismatch/u.test(err.message),
  );

  // Matching authoritative env planDigest succeeds without overwriting
  let seenDigest = null;
  const dupPlan = {
    kind: 'PRECISE', changedPaths: ['package.json'], tests: [],
    refusals: [], refusalCode: null, runLiveE2e: false, inert: true,
  };
  const status = runDecision(dupPlan, decision, {
    env: {...FLEET_CLEAN_ENV, [FLEET_PLAN_DIGEST_ENV]: PLAN_DIGEST},
    effective: {ok: true, planDigest: PLAN_DIGEST},
    head: () => fx.head,
    checkoutRoot: fx.root,
    reportRoot: fx.root,
    clearScope: () => {},
    writeScope: () => {},
    write: () => {},
    runCone: () => 0,
    runDuplication: ({env}) => {
      seenDigest = env[FLEET_PLAN_DIGEST_ENV];
      return 0;
    },
    runLiveE2e: () => 0,
  });
  assert.equal(status, 0);
  assert.equal(seenDigest, PLAN_DIGEST);
});

function writeNativePair(dir, reqId, terminalOverrides = {}) {
  fs.mkdirSync(dir, {recursive: true});
  fs.writeFileSync(path.join(dir, `${reqId}.binding`), JSON.stringify({
    request: {requestId: reqId, host: WORKER_HOST, generation: CTRL_GEN},
    worker: WORKER_GEN,
    digest: INTENT_HEX,
  }));
  fs.writeFileSync(path.join(dir, `${reqId}.terminal`), JSON.stringify({
    job_id: reqId,
    host: WORKER_HOST,
    generation: WORKER_GEN,
    intentDigest: INTENT_HEX,
    state: COMPLETE_STATE,
    exit_code: 0,
    execution_scope_closed: true,
    lease_released: true,
    ...terminalOverrides,
  }));
}

test('12. HIGH-2: nativeTerminalMatches rejects forged terminals & real publishHead defaults verifyNativeBindings', async (t) => {
  const fx = createRepoFixture(t);
  const nativeDir = path.join(fx.parent, 'native-work');
  const ledgerPath = path.join(fx.parent, 'h2-ledger.ndjson');
  const reqId = makeUuid(301);
  const expectations = {
    invocations: [{stage: 's', invocationId: 'inv-1', commands: ['c1']}],
    expectedTests: [],
  };
  createFleetAccountingLedger({
    attemptId: makeUuid(300), head: fx.head, tree: fx.tree, base: fx.base,
    planDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations, outputPath: ledgerPath,
  });
  recordFleetInvocation(ledgerPath, makeInvocation({
    stage: 's', invocationId: 'inv-1', requestId: reqId,
    commands: [{id: 'c1', executable: 'node', argv: [], exitCode: 0}],
  }));
  const verifyOpts = {
    ledgerPath, expectedHead: fx.head, expectedTree: fx.tree, expectedBase: fx.base,
    expectedPlanDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations,
    nativeStateDir: nativeDir, verifyNativeBindings: true,
  };
  const badTerminals = [
    {state: FAILED_STATE, exit_code: 1},
    {state: COMPLETE_STATE, exit_code: 1},
    {state: COMPLETE_STATE, exit_code: 0, lease_released: false},
    {state: COMPLETE_STATE, exit_code: 0, execution_scope_closed: false},
  ];
  for (const overrides of badTerminals) {
    writeNativePair(nativeDir, reqId, overrides);
    const bad = verifyFleetAccounting(verifyOpts);
    assert.equal(bad.ok, false);
    assert.ok(bad.problems.some((p) => p.includes('native terminal mismatch')));
  }
  writeNativePair(nativeDir, reqId);
  assert.equal(verifyFleetAccounting(verifyOpts).ok, true);

  // Real publishHead (omitting `run` so `run === spawnSync`, and omitting `verifyNativeBindings`)
  const acctUrl = new URL('../../scripts/lab/fleet-accounting.js', import.meta.url).href;
  const repUrl = new URL('../../scripts/test-execution-report.js', import.meta.url).href;
  const hookDriver = path.join(fx.parent, 'real-hook-driver.mjs');
  fs.writeFileSync(hookDriver, [
    'import fs from "node:fs";',
    'import path from "node:path";',
    `import {recordToEnvLedger} from ${JSON.stringify(acctUrl)};`,
    `import {EXECUTION_REPORT_PATH, buildExecutionReport, fileResultRecord, writeExecutionReport} from ${JSON.stringify(repUrl)};`,
    `const stages = ${JSON.stringify(CANONICAL_PREPUSH_STAGES)};`,
    `const manifestIds = ${JSON.stringify(TEST_MANIFEST_IDS)};`,
    `const testFile = ${JSON.stringify(TEST_FILE)};`,
    `const fsRel = ${JSON.stringify(FILE_SIZE_REL)};`,
    'const dir = process.env.LAGRANGE_FLEET_PREPUSH_RESULT_DIR;',
    'const head = process.env.LAGRANGE_GATE_PUSHED_SHA;',
    'const base = process.env.LAGRANGE_CHECK_BASE;',
    'const attemptId = process.env.LAGRANGE_FLEET_ATTEMPT_ID;',
    'const tree = process.argv[2];',
    'const summaryStages = {};',
    'let seq = 1;',
    'const uuid = () => `11111111-1111-4111-8111-${String(seq++).padStart(12, "0")}`;',
    'const baseInv = {host: "adam-laptop", controllerGeneration: ' +
      `${JSON.stringify(CTRL_GEN)}, workerGeneration: ${JSON.stringify(WORKER_GEN)}, ` +
      `bootId: "boot-adam", intentDigest: ${JSON.stringify(INTENT_HEX)}, ` +
      'terminalState: "COMPLETE", executionScopeClosed: true, leaseReleased: true, ' +
      'workloadStarted: true, exitCode: 0, trackedClean: true, cleanupVerified: true};',
    'for (const s of stages) {',
    '  summaryStages[s] = {stage: s, exitCode: 0, host: "adam-laptop"};',
    '  fs.writeFileSync(path.join(dir, `${s}.json`), JSON.stringify({head, base, attemptId, stage: s, exitCode: 0}));',
    '  recordToEnvLedger({...baseInv, stage: "prepush-static", invocationId: s, requestId: uuid(), ' +
      'commands: [{id: s, executable: "node", argv: [], exitCode: 0}], ' +
      `artifactDigests: s === "corpus-ratchets" ? {[fsRel]: ${JSON.stringify(ART_HEX)}} : {}});`,
    '}',
    'fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ok: true, firstFailedStage: null, head, base, attemptId, fileSizeReportVerified: true, outstanding: [], stages: summaryStages}));',
    'recordToEnvLedger({...baseInv, stage: "postpush-manifest", invocationId: "manifest:model-contracts", requestId: uuid(), commands: [{id: "model-contracts", executable: "npm", argv: [], exitCode: 0}]});',
    'recordToEnvLedger({...baseInv, stage: "classified-test-shard", invocationId: "classified-test-shard:adam-laptop:1", requestId: uuid(), files: [testFile], commands: [{id: "shard-1", executable: "node", argv: [testFile], exitCode: 0}]});',
    'fs.mkdirSync(path.join(process.cwd(), "test-output", "acceptance"), {recursive: true});',
    'fs.writeFileSync(path.join(process.cwd(), "test-output", "acceptance", "gate.report.json"), JSON.stringify({schemaVersion: 1, passed: true, incomplete: false, validationProblems: [], commands: manifestIds.map((id) => ({id, status: "PASS"})), summary: {total: 2, passed: 2, failed: 0, notRun: 0}}));',
    'const rep = buildExecutionReport({candidate: {sha: head, tree, clean: true, identity: null}, producer: {kind: "push-gate", id: "t"}, commands: [{label: "cone", argv: ["node"], exitStatus: 0, runs: ["r1"]}], planned: [testFile], runs: [{runId: "r1", complete: true, exitStatus: 0, checkout: {head, tree, clean: true}, argv: [testFile], planned: [testFile], results: [fileResultRecord({file: testFile, ok: true, assertions: 1})]}]});',
    'writeExecutionReport(path.join(process.cwd(), EXECUTION_REPORT_PATH), rep);',
  ].join(NEWLINE));
  fs.writeFileSync(
    path.join(fx.root, '.githooks', 'pre-push'),
    `#!/usr/bin/env bash\nset -euo pipefail\ncat >/dev/null\ntree="$(git rev-parse HEAD^{tree})"\n${JSON.stringify(process.execPath)} ${JSON.stringify(hookDriver)} "$tree"\n`,
    {mode: 0o755},
  );
  git(fx.root, ['add', '.githooks/pre-push']);
  git(fx.root, ['commit', '-m', 'install fixture real pre-push hook']);
  const realNativeDir = path.join(fx.parent, 'real-native-work');
  for (let i = 1; i <= 7; i += 1) {
    writeNativePair(realNativeDir, makeUuid(i), i === 1 ? {state: FAILED_STATE, exit_code: 1} : {});
  }
  const realTx = makeFakeTransport(fx.base);
  const realOpts = {
    ...makeAdmissionBaseOptions(fx, realTx.transport, undefined),
    env: {...FLEET_CLEAN_ENV, PATH: process.env.PATH},
    nativeStateDir: realNativeDir,
  };
  delete realOpts.run;
  await assert.rejects(
    () => publishHead({...realOpts, rehearse: false}),
    /native terminal mismatch/u,
  );
  assert.equal(realTx.pushCalls.length, 0);

  writeNativePair(realNativeDir, makeUuid(1));
  const okRehearsal = await publishHead({...realOpts, rehearse: true});
  assert.equal(okRehearsal.ok, true);
  assert.equal(okRehearsal.rehearsed, true);
  assert.equal(realTx.pushCalls.length, 0);
});

test('13. HIGH-3a: rejects non-retryable failed optional/shard invocations; admits recovered retryable shard', async (t) => {
  const fx = createRepoFixture(t);

  // Non-retryable failed optional invocation -> pushCalls.length === 0
  const optTx = makeFakeTransport(fx.base);
  const optHook = (_cmd, _args, opts) => {
    const res = greenHook()(_cmd, _args, opts);
    recordToEnvLedger(makeInvocation({
      stage: 'proof-checkout-preparation',
      invocationId: 'proof-checkout:import-graph',
      requestId: makeUuid(20),
      exitCode: 1,
      terminalState: FAILED_STATE,
      retryable: false,
      commands: [],
    }), opts.env);
    return res;
  };
  await assert.rejects(
    () => publishHead({...makeAdmissionBaseOptions(fx, optTx.transport, optHook), rehearse: false}),
    /non-retryable failed invocation \(proof-checkout:import-graph, exit=1\)/u,
  );
  assert.equal(optTx.pushCalls.length, 0);

  // Non-retryable failed shard whose file later passed under another invocationId -> pushCalls === 0
  const badShardTx = makeFakeTransport(fx.base);
  const badShardHook = (_cmd, _args, opts) => {
    const res = greenHook({ledgerOpts: {skipShard: true}})(_cmd, _args, opts);
    recordToEnvLedger(makeInvocation({
      stage: 'classified-test-shard',
      invocationId: 'classified-test-shard:adam-laptop:fail-1',
      requestId: makeUuid(21),
      files: [TEST_FILE],
      exitCode: 1,
      terminalState: FAILED_STATE,
      retryable: false,
      commands: [{id: 'shard-fail', executable: 'node', argv: [TEST_FILE], exitCode: 1}],
    }), opts.env);
    recordToEnvLedger(makeInvocation({
      stage: 'classified-test-shard',
      invocationId: 'classified-test-shard:adam-laptop:pass-2',
      requestId: makeUuid(22),
      files: [TEST_FILE],
      exitCode: 0,
      terminalState: COMPLETE_STATE,
      commands: [{id: 'shard-pass', executable: 'node', argv: [TEST_FILE], exitCode: 0}],
    }), opts.env);
    return res;
  };
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, badShardTx.transport, badShardHook), rehearse: false,
    }),
    /non-retryable failed invocation \(classified-test-shard:adam-laptop:fail-1, exit=1\)/u,
  );
  assert.equal(badShardTx.pushCalls.length, 0);

  // Retryable failed shard whose files ALL pass in a later passing shard -> admitted!
  const retryShardTx = makeFakeTransport(fx.base);
  const retryShardHook = (_cmd, _args, opts) => {
    const res = greenHook({ledgerOpts: {skipShard: true}})(_cmd, _args, opts);
    recordToEnvLedger(makeInvocation({
      stage: 'classified-test-shard',
      invocationId: 'classified-test-shard:adam-laptop:busy-1',
      requestId: makeUuid(23),
      files: [TEST_FILE],
      exitCode: 98,
      terminalState: FAILED_STATE,
      retryable: true,
      commands: [{id: 'shard-busy', executable: 'node', argv: [TEST_FILE], exitCode: 98}],
    }), opts.env);
    recordToEnvLedger(makeInvocation({
      stage: 'classified-test-shard',
      invocationId: 'classified-test-shard:adam-laptop:pass-2',
      requestId: makeUuid(24),
      files: [TEST_FILE],
      exitCode: 0,
      terminalState: COMPLETE_STATE,
      commands: [{id: 'shard-pass', executable: 'node', argv: [TEST_FILE], exitCode: 0}],
    }), opts.env);
    return res;
  };
  const recovered = await publishHead({
    ...makeAdmissionBaseOptions(fx, retryShardTx.transport, retryShardHook), rehearse: true,
  });
  assert.equal(recovered.ok, true);
  assert.equal(retryShardTx.pushCalls.length, 0);

  // Unrecovered retryable failure (shard file missing later pass, or unrecovered optional) -> rejected
  const unrecDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-unrec-'));
  t.after(() => fs.rmSync(unrecDir, {recursive: true, force: true}));
  const unrecLedger = path.join(unrecDir, 'ledger.ndjson');
  const unrecExp = {
    invocations: [],
    optionalInvocations: ['proof-checkout:import-graph'],
    expectedTests: [TEST_FILE],
  };
  createFleetAccountingLedger({
    attemptId: makeUuid(25), head: fx.head, tree: fx.tree, base: fx.base,
    planDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations: unrecExp,
    outputPath: unrecLedger,
  });
  recordFleetInvocation(unrecLedger, makeInvocation({
    stage: 'classified-test-shard',
    invocationId: 'classified-test-shard:adam-laptop:busy-unrec',
    requestId: makeUuid(26),
    files: [TEST_FILE, 'test/unit/second.test.js'],
    exitCode: 98,
    terminalState: FAILED_STATE,
    retryable: true,
    commands: [],
  }));
  recordFleetInvocation(unrecLedger, makeInvocation({
    stage: 'classified-test-shard',
    invocationId: 'classified-test-shard:adam-laptop:pass-partial',
    requestId: makeUuid(27),
    files: [TEST_FILE],
    exitCode: 0,
    terminalState: COMPLETE_STATE,
    commands: [],
  }));
  recordFleetInvocation(unrecLedger, makeInvocation({
    stage: 'proof-checkout-preparation',
    invocationId: 'proof-checkout:import-graph',
    requestId: makeUuid(28),
    exitCode: 98,
    terminalState: FAILED_STATE,
    retryable: true,
    commands: [],
  }));
  const unrecCheck = verifyFleetAccounting({
    ledgerPath: unrecLedger, expectedHead: fx.head, expectedTree: fx.tree, expectedBase: fx.base,
    expectedPlanDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations: unrecExp,
  });
  assert.equal(unrecCheck.ok, false);
  assert.ok(unrecCheck.problems.some((p) => p.includes(
    'unrecovered retryable failure (classified-test-shard:adam-laptop:busy-unrec)',
  )));
  assert.ok(unrecCheck.problems.some((p) => p.includes(
    'unrecovered retryable failure (proof-checkout:import-graph)',
  )));
});

test('14. HIGH-3b: rejects ambient red-main bypass envs & preserves red-main-guard in --rehearse', async (t) => {
  const fx = createRepoFixture(t);
  assert.equal(FLEET_FORBIDDEN_AMBIENT_ENVS.includes(PUSH_ON_RED_ENV), true);
  assert.equal(FLEET_FORBIDDEN_AMBIENT_ENVS.includes(GATE_RED_MAIN_CHECKED_ENV), true);

  for (const envName of [PUSH_ON_RED_ENV, GATE_RED_MAIN_CHECKED_ENV]) {
    const tx = makeFakeTransport(fx.base);
    await assert.rejects(
      () => publishHead({
        ...makeAdmissionBaseOptions(fx, tx.transport, greenHook()),
        env: {...FLEET_CLEAN_ENV, [envName]: '1'},
        rehearse: false,
      }),
      /untrusted ambient fleet environment/u,
    );
    assert.equal(tx.pushCalls.length, 0);
  }

  // --rehearse must NOT inject LAGRANGE_GATE_RED_MAIN_CHECKED=1 or LAGRANGE_PUSH_ON_RED=1
  let seenEnv = null;
  const rehearseTx = makeFakeTransport(fx.base);
  const captureHook = (_cmd, _args, opts) => {
    seenEnv = {...opts.env};
    return greenHook()(_cmd, _args, opts);
  };
  const reh = await publishHead({
    ...makeAdmissionBaseOptions(fx, rehearseTx.transport, captureHook), rehearse: true,
  });
  assert.equal(reh.ok, true);
  assert.equal(seenEnv[GATE_RED_MAIN_CHECKED_ENV], undefined);
  assert.equal(seenEnv[PUSH_ON_RED_ENV], undefined);
  assert.equal(rehearseTx.pushCalls.length, 0);

  // Authorized --fixes-red on --rehearse sets LAGRANGE_PUSH_ON_RED=1 but still never GATE_RED_MAIN_CHECKED
  seenEnv = null;
  const authFixTx = makeFakeTransport(fx.base);
  const authReh = await publishHead({
    ...makeAdmissionBaseOptions(fx, authFixTx.transport, captureHook),
    args: {fixesRed: fx.base, reason: 'repair red main'},
    rehearse: true,
  });
  assert.equal(authReh.ok, true);
  assert.equal(seenEnv[PUSH_ON_RED_ENV], '1');
  assert.equal(seenEnv[GATE_RED_MAIN_CHECKED_ENV], undefined);
  assert.equal(authFixTx.pushCalls.length, 0);

  // Unauthorized --fixes-red (wrong head) refused before hook runs
  let hookRan = false;
  const badFixTx = makeFakeTransport(fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, badFixTx.transport, () => {
        hookRan = true;
        return {status: 0, stdout: '', stderr: ''};
      }),
      args: {fixesRed: '0'.repeat(40), reason: 'wrong sha'},
      rehearse: true,
    }),
    /repairing red branch/u,
  );
  assert.equal(hookRan, false);
  assert.equal(badFixTx.pushCalls.length, 0);
});

test('15 & 16. HIGH-5 COOLING allowedHosts & MEDIUM-1a proof-obligations fail-closed', async (t) => {
  const fx = createRepoFixture(t);
  const state = {
    nodes: {
      'adam-laptop': {ssh: 'peter@adam'},
      'lenovo-laptop': {ssh: 'peter@lenovo'},
      'tv-dator': {ssh: 'peter@tv'},
      'carinas-windows': {ssh: 'peter@carina'},
      'old-quarantined': {ssh: 'peter@old'},
      'adams-gamla': {ssh: 'peter@gamla'},
      'local-workstation': {ssh: 'peter@localhost'},
    },
  };
  const makePeer = (host, endpoint, overrides = {}) => ({
    host, worker: WORKER_GEN, generation: CTRL_GEN, endpoint,
    state: 'READY', target: null, workerState: 'READY', generationMatch: true,
    eligible: true, scope: OBSERVE_SCOPE.MEASURED,
    executionPolicy: {mode: 'sensor-required'},
    thermal: {outcome: 'READY'}, occupancy: {state: 'FREE'},
    ...overrides,
  });
  const mixedFleet = async () => [
    makePeer('adam-laptop', 'peter@adam'),
    makePeer('lenovo-laptop', 'peter@lenovo', {
      state: 'COOLING', eligible: false, scope: OBSERVE_SCOPE.EXCLUDED_QUARANTINED,
      thermal: {outcome: 'COOLING'},
    }),
    makePeer('tv-dator', 'peter@tv', {
      state: 'READY', eligible: false, scope: OBSERVE_SCOPE.EXCLUDED_UNRESOLVED,
      thermal: {outcome: 'COOLING'},
    }),
    makePeer('carinas-windows', 'peter@carina', {
      eligible: false, scope: OBSERVE_SCOPE.EXCLUDED_UNMEASURABLE,
      executionPolicy: {mode: 'operator-paced'}, thermal: null,
    }),
    makePeer('old-quarantined', 'peter@old', {
      state: 'QUARANTINED', eligible: false, scope: OBSERVE_SCOPE.EXCLUDED_QUARANTINED,
    }),
    makePeer('adams-gamla', 'peter@gamla', {
      workerState: 'UNSUPPORTED', eligible: false, scope: OBSERVE_SCOPE.EXCLUDED_UNSUPPORTED,
    }),
    makePeer('local-workstation', 'peter@localhost', {
      scope: OBSERVE_SCOPE.EXCLUDED_CONTROLLER,
    }),
    makePeer('rogue-unknown', 'peter@rogue'),
  ];

  const discovered = await discoverEligibleFleetWorkers({observeFleet: mixedFleet, state});
  assert.deepEqual(discovered.readyWorkers.map((w) => w.host), ['adam-laptop']);
  assert.deepEqual(discovered.allowedHosts, ['adam-laptop', 'lenovo-laptop', 'tv-dator']);
  for (const denied of [
    'carinas-windows', 'old-quarantined', 'adams-gamla', 'local-workstation', 'rogue-unknown',
  ]) {
    assert.equal(discovered.allowedHosts.includes(denied), false);
  }

  // No ready worker at t=0 -> NO_ELIGIBLE_HOST
  await assert.rejects(
    () => discoverEligibleFleetWorkers({
      observeFleet: async () => [
        makePeer('lenovo-laptop', 'peter@lenovo', {state: 'COOLING', eligible: false}),
        makePeer('carinas-windows', 'peter@carina', {
          eligible: false, executionPolicy: {mode: 'operator-paced'},
        }),
      ],
      state,
    }),
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST,
  );

  // expectations.json carries COOLING peer so mid-run recovery is admitted cleanly
  let writtenExpectations = null;
  const coolTx = makeFakeTransport(fx.base);
  const coolHook = (_cmd, _args, opts) => {
    writtenExpectations = JSON.parse(fs.readFileSync(opts.env[FLEET_EXPECTATIONS_ENV], UTF8));
    const res = greenHook({ledgerOpts: {skipShard: true}})(_cmd, _args, opts);
    assert.equal(opts.env.LC_ALL, 'C.UTF-8');
    assert.equal(opts.env.LANG, 'C.UTF-8');
    assert.equal(opts.env.TZ, 'UTC');
    recordToEnvLedger(makeInvocation({
      host: 'lenovo-laptop',
      stage: 'classified-test-shard',
      invocationId: 'classified-test-shard:lenovo-laptop:1',
      requestId: makeUuid(40),
      files: [TEST_FILE],
      commands: [{id: 'shard-cool', executable: 'node', argv: [TEST_FILE], exitCode: 0}],
    }), opts.env);
    return res;
  };
  const coolReh = await publishHead({
    ...makeAdmissionBaseOptions(fx, coolTx.transport, coolHook),
    observeFleet: mixedFleet,
    state,
    rehearse: true,
  });
  assert.equal(coolReh.ok, true);
  assert.deepEqual(writtenExpectations.allowedHosts, ['adam-laptop', 'lenovo-laptop', 'tv-dator']);
  assert.equal(coolTx.pushCalls.length, 0);

  // MEDIUM-1a: missing or corrupt proof-obligations.json fails closed with ACCOUNTING_INVALID
  const staticPlan = {
    ...makeFakePlan({head: fx.head, tree: fx.tree, base: fx.base}),
    staticObligations: {
      duplicationRequired: false,
      manifestCommandIds: ['static-analysis-postpush', 'change-proof'],
    },
  };
  const buildManifest = () => buildAttemptExpectationManifest({
    attemptId: makeUuid(95), head: fx.head, tree: fx.tree, base: fx.base, baseTree: fx.tree,
    plan: staticPlan, allowedHosts: [WORKER_HOST], worktree: fx.root,
  });
  assert.throws(
    buildManifest,
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.ACCOUNTING_INVALID &&
      /proof-obligations\.json/u.test(err.message),
  );
  fs.mkdirSync(path.join(fx.root, 'test', 'manifests'), {recursive: true});
  fs.writeFileSync(path.join(fx.root, 'test', 'manifests', 'proof-obligations.json'), '{bad-json');
  assert.throws(
    buildManifest,
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.ACCOUNTING_INVALID &&
      /proof-obligations\.json/u.test(err.message),
  );
});

test('17. Item 4 pre-dispatch admission refuses capability gaps, missing owed routing, drift, cancellation & partial results with 0 pushes', async (t) => {
  const fx = createRepoFixture(t);
  const fullRouting = {
    'duplication': null, 'movielens-3node': null,
    'manifestCommands': {'model-contracts': WORKER_HOST, 'change-proof': WORKER_HOST},
  };
  const runExpectZeroPush = async (overrideOpts, pattern) => {
    const tx = makeFakeTransport(fx.base);
    let hookRan = false;
    await assert.rejects(
      () => publishHead({
        ...makeAdmissionBaseOptions(fx, tx.transport, (...args) => {
          hookRan = true;
          return greenHook()(...args);
        }),
        ...overrideOpts, rehearse: false,
      }),
      pattern,
    );
    assert.equal(tx.pushCalls.length, 0);
    return {hookRan};
  };
  const planWith = (fn) => ({computeEffectivePlan: (p) => fn(makeFakePlan(p))});

  // (a) plan.ok === false, (b) fleetPlan.capabilityRefusals, (c) missing owed commandRouting -> 0 hook, 0 push
  for (const [opts, re] of [
    [planWith((p) => ({
      ...p, ok: false, route: 'refused',
      refusalCode: FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE,
      refusals: ['fleet capability refusal (REQUIRES_DOCKER): test/docker/need.test.js'],
    })), /official plan refused/u],
    [planWith((p) => ({
      ...p, fleetPlan: {
        capabilityRefusals: [{
          capability: 'REQUIRES_DOCKER', reason: 'native-sandbox-no-docker-socket',
          files: ['test/docker/need.test.js'],
        }],
        commandRouting: fullRouting,
      },
    })), /deterministic capability refusal/u],
    [planWith((p) => ({
      ...p, staticObligations: {...p.staticObligations, duplicationRequired: true},
      fleetPlan: {capabilityRefusals: [], commandRouting: fullRouting},
    })), /duplication/u],
    [planWith((p) => ({
      ...p, liveChecks: ['movielens-3node'],
      fleetPlan: {capabilityRefusals: [], commandRouting: fullRouting},
    })), /movielens-3node/u],
    [planWith((p) => ({
      ...p, fleetPlan: {
        capabilityRefusals: [],
        commandRouting: {...fullRouting, manifestCommands: {'model-contracts': null, 'change-proof': WORKER_HOST}},
      },
    })), /manifest:model-contracts/u],
  ]) {
    assert.equal((await runExpectZeroPush(opts, re)).hookRan, false);
  }

  // (d) Remote main drift after green hook & (e) Cancellation (SIGTERM) -> 0 pushes
  const driftTx = makeFakeTransport(fx.base);
  let tipReads = 0;
  driftTx.transport.remoteMainSha = () => (++tipReads >= 2 ? 'f'.repeat(40) : fx.base);
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, driftTx.transport, greenHook()),
      rehearse: false,
    }),
    /remote main drifted/u,
  );
  assert.equal(driftTx.pushCalls.length, 0);

  const cancelTx = makeFakeTransport(fx.base);
  const sigtermHook = () => ({status: null, signal: 'SIGTERM', stdout: '', stderr: ''});
  await assert.rejects(
    () => publishHead({
      ...makeAdmissionBaseOptions(fx, cancelTx.transport, sigtermHook),
      rehearse: false,
    }),
    /killed by SIGTERM/u,
  );
  assert.equal(cancelTx.pushCalls.length, 0);

  // (f) Unowed null routing keys (duplicationRequired=false, liveChecks=[]) with valid manifest routing -> admitted!
  const okTx = makeFakeTransport(fx.base);
  const okRes = await publishHead({
    ...makeAdmissionBaseOptions(fx, okTx.transport, greenHook()),
    ...planWith((p) => ({...p, fleetPlan: {capabilityRefusals: [], commandRouting: fullRouting}})),
    rehearse: false,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.pushed, true);
  assert.equal(okTx.pushCalls.length, 1);
});

test('18. STATE.BUSY contiguous reroute admits with firstFailure:null & persists durable accounting outside /tmp and test-output/', async (t) => {
  const fx = createRepoFixture(t);
  const nativeDir = path.join(fx.parent, 'busy-native-work');
  const busyReqId = makeUuid(601);
  const passReqId = makeUuid(602);
  let seenAttemptDir = null;

  const busyThenPassHook = (_cmd, _args, opts) => {
    seenAttemptDir = path.dirname(opts.env[FLEET_ACCOUNTING_ENV]);
    const res = greenHook()(_cmd, _args, opts);
    // Replace manifest:model-contracts? Instead add optional proof-checkout:import-graph with BUSY attempt 1 -> COMPLETE attempt 2
    writeNativePair(nativeDir, busyReqId, {
      state: 'BUSY', exit_code: null, retryable: true, reason: 'PHYSICAL_LOCK_BUSY',
      workload_started: false, source_execution_started: false,
      lease_acquired: false, lease_released: true, execution_scope_closed: true,
    });
    writeNativePair(nativeDir, passReqId);
    for (let i = 1; i <= 7; i += 1) writeNativePair(nativeDir, makeUuid(i));
    appendReconciliationToEnvLedger({
      requestId: busyReqId, host: WORKER_HOST, state: 'BUSY', reason: 'PHYSICAL_LOCK_BUSY',
      executionScopeClosed: true, outcomeClass: 'PROVEN_BUSY', retryable: true,
      busyVerified: true, workloadStarted: false, leaseReleased: true,
    }, opts.env);
    recordToEnvLedger(makeInvocation({
      stage: 'proof-checkout-preparation', invocationId: 'proof-checkout:import-graph',
      requestId: busyReqId, attemptNumber: 1, terminalState: 'BUSY', exitCode: null,
      workloadStarted: false, retryable: true, failureReason: 'PHYSICAL_LOCK_BUSY',
      commands: [{id: 'import-graph', executable: 'node', argv: [], exitCode: null}],
    }), opts.env);
    recordToEnvLedger(makeInvocation({
      stage: 'proof-checkout-preparation', invocationId: 'proof-checkout:import-graph',
      requestId: passReqId, attemptNumber: 2, terminalState: COMPLETE_STATE, exitCode: 0,
      commands: [{id: 'import-graph', executable: 'node', argv: [], exitCode: 0}],
    }), opts.env);
    return res;
  };

  const tx = makeFakeTransport(fx.base);
  const res = await publishHead({
    ...makeAdmissionBaseOptions(fx, tx.transport, busyThenPassHook),
    nativeStateDir: nativeDir,
    verifyNativeBindings: true,
    rehearse: false,
  });
  assert.equal(res.ok, true);
  assert.equal(res.pushed, true);
  assert.equal(res.firstFailure, null, 'superseded STATE.BUSY attempt must yield firstFailure: null');
  assert.equal(tx.pushCalls.length, 1);

  // Temp attempt dir was deleted by finally, yet durable retained accounting persists under <gitCommonDir>/publish-receipts/!
  assert.equal(fs.existsSync(seenAttemptDir), false, 'finally must delete /tmp/lagrange-fleet-attempt-*');
  const expectedDir = path.join(fx.root, '.git', 'publish-receipts');
  assert.equal(res.retainedAccounting.dir, expectedDir);
  assert.equal(res.retainedAccounting.ledgerPath, path.join(expectedDir, `${fx.head}.fleet-accounting.ndjson`));
  assert.equal(res.retainedAccounting.expectationsPath, path.join(expectedDir, `${fx.head}.fleet-expectations.json`));
  assert.equal(res.retainedAccounting.ledgerPath.includes('test-output'), false);
  assert.equal(res.retainedAccounting.ledgerPath.includes('lagrange-fleet-attempt-'), false);
  assert.equal(fs.existsSync(res.retainedAccounting.ledgerPath), true);
  assert.equal(fs.existsSync(res.retainedAccounting.expectationsPath), true);

  const retainedExp = JSON.parse(fs.readFileSync(res.retainedAccounting.expectationsPath, UTF8));
  assert.equal(retainedExp.retainedAccounting.head, fx.head);
  assert.equal(retainedExp.retainedAccounting.summary.ok, true);
  assert.equal(retainedExp.remoteRef, undefined, 'must not masquerade as push-range receipt JSON');
  const verifiedRetained = verifyFleetAccounting({
    ledgerPath: res.retainedAccounting.ledgerPath, expectedHead: fx.head, expectedTree: fx.tree,
    expectedBase: fx.base, expectedAttemptId: res.attemptId, expectedPlanDigest: PLAN_DIGEST,
    allowedHosts: [WORKER_HOST], expectations: retainedExp,
    nativeStateDir: nativeDir, verifyNativeBindings: true,
  });
  assert.equal(verifiedRetained.ok, true, verifiedRetained.problems.join('; '));
  assert.equal(verifiedRetained.firstFailure, null);

  // Forged STATE.BUSY terminal (workload_started: true) MUST fail closed
  writeNativePair(nativeDir, busyReqId, {
    state: 'BUSY', exit_code: null, retryable: true, workload_started: true,
    source_execution_started: false, lease_acquired: false, lease_released: true,
    execution_scope_closed: true,
  });
  const forged = verifyFleetAccounting({
    ledgerPath: res.retainedAccounting.ledgerPath, expectedHead: fx.head, expectedTree: fx.tree,
    expectedBase: fx.base, expectedAttemptId: res.attemptId, expectedPlanDigest: PLAN_DIGEST,
    allowedHosts: [WORKER_HOST], expectations: retainedExp,
    nativeStateDir: nativeDir, verifyNativeBindings: true,
  });
  assert.equal(forged.ok, false);
  assert.ok(forged.problems.some((p) => p.includes('native terminal mismatch')));

  // STATE.BUSY with non-null exitCode or COMPLETE with null exitCode MUST fail closure validation
  const badBusyLedger = createFleetAccountingLedger({
    attemptId: makeUuid(610), head: fx.head, tree: fx.tree, base: fx.base,
    planDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST], expectations: {invocations: ['i']},
  });
  badBusyLedger.recordInvocation(makeInvocation({
    stage: 's', invocationId: 'i', requestId: makeUuid(611),
    terminalState: 'BUSY', exitCode: 0, workloadStarted: false, retryable: true,
  }));
  badBusyLedger.recordInvocation(makeInvocation({
    stage: 's', invocationId: 'i', requestId: makeUuid(612), attemptNumber: 2,
    terminalState: COMPLETE_STATE, exitCode: null,
  }));
  const badClosure = verifyFleetAccounting({
    ledger: badBusyLedger.finalize(), expectedHead: fx.head, expectedTree: fx.tree,
    expectedBase: fx.base, expectedPlanDigest: PLAN_DIGEST, allowedHosts: [WORKER_HOST],
    expectations: {invocations: ['i']},
  });
  assert.equal(badClosure.ok, false);
  assert.ok(badClosure.problems.some((p) => p.includes('invalid exitCode (0)')));
  assert.ok(badClosure.problems.some((p) => p.includes('invalid exitCode (null)')));
});
