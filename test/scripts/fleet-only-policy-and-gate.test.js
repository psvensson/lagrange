// Qualification tests for explicit fleet-only policy across placement,
// classified test runner, 4-host CP15 projection & adam-laptop loss,
// static-audit fleet batching, pre-push static orchestration, manifest dispatch,
// and predecessor execution closure (identical vs changed).

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {test} from 'node:test';

import {
  DOCKER_UNAVAILABLE_REASON,
  FLEET_ACCOUNTING_PATH_ENV,
  FLEET_ATTEMPT_ID_ENV,
  FLEET_REFUSAL_CODE,
  FleetOnlyRefusalError,
  PLACEMENT_ENV,
  PLACEMENT_MODE,
  PRIVATE_TMP_CAPABILITY,
} from '../../scripts/lab/fleet-policy.js';
import {
  FLEET_PLAN_DIGEST_ENV,
  RECONCILE_PHASE_PROBE,
  appendReconciliationToEnvLedger,
  createFleetAccountingLedger,
  verifyFleetAccounting,
} from '../../scripts/lab/fleet-accounting.js';
import {
  JOB_MARKER,
  resolveCommitSha,
} from '../../scripts/lab/fleet-job-runner.js';
import {
  PREP_MARKER,
  DEPS_MODE,
  resolveControllerToolDigests,
  resolveTreeSha,
} from '../../scripts/lab/worker-preparation.js';
import {
  filterFleetMachines,
  isFleetDirectManifestCommand,
  manifestCommandRequirements,
  partitionRegularAudits,
  runBaseOwnedPredecessorOnFleet,
  runManifestCommandOnFleet,
  runStaticAuditsOnFleet,
  selectPreferredWorker,
} from '../../scripts/lab/fleet-gate-dispatch.js';
import {
  CANONICAL_PREPUSH_STAGES,
  buildPrepushStaticTasks,
  runNonPushingGateRehearsal,
  runPrepushStaticOnFleet,
} from '../../scripts/lab/fleet-prepush-orchestrator.js';
import {
  needsController,
  needsPrivateTmpOwnership,
  needsTimingController,
} from '../../scripts/lab/placement-batches.js';
import {
  DEFAULT_MAX_FILES_PER_BATCH,
  assignShardsBySchedule,
} from '../../scripts/lab/placement-scheduler.js';
import {
  fits,
  placeTestFiles,
  runPlacedTestFiles,
} from '../../scripts/lab/probe.js';
import {runPlacedClassifiedTestFiles} from '../../scripts/run-classified-test-files.js';
import {
  runAcceptanceManifest,
  runAcceptanceManifestAsync,
} from '../../scripts/checks/acceptance-proof-manifest-runner.js';
import {committedChangedRecords} from '../../scripts/checks/changed-paths.js';
import {
  PROOF_MODE,
  SELECTION_PRECISE,
  WORKSPACE_INJECTION_ENV,
} from '../../scripts/checks/change-selection-constants.js';
import {prepareProofCheckout} from '../../scripts/checks/proof-checkout-preparation.js';
import {predecessorExecutionClosureIdentical} from '../../scripts/checks/proof-machinery.js';
import {
  EXECUTION_ROUTE,
  buildEffectivePushProofPlan,
  describeStrictCheckout,
  extractCommittedCliArgs,
  resolveEffectiveChangedRecords,
} from '../../scripts/checks/push-gate-effective-plan.js';
import {REQUIRES_DOCKER} from '../../scripts/checks/test-resource-classification-constants.js';

const ROOT = process.cwd();
const BASE_SHA = '5bd4863579a795d331e3f0fb80a30c8df14ba832';
const CTRL_GEN = 'ecf9288d-8542-4a8e-b42a-d62b3609c233';
const INTENT_HEX = 'a'.repeat(64);
const PLAN_DIGEST_HEX = 'b'.repeat(64);
const FLEET_ENV = Object.freeze({[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET});
const MOCK_CAPS = Object.freeze(['command', 'process-cluster']);

function makeObservedHost(host, worker, endpoint, {cadenceMs = 0} = {}) {
  return {
    host,
    worker,
    workerGeneration: worker,
    generation: CTRL_GEN,
    endpoint,
    state: 'READY',
    target: null,
    workerState: 'READY',
    generationMatch: true,
    eligible: true,
    capabilities: [...MOCK_CAPS],
    executionPolicy: {mode: 'sensor-required', cadence_ms: cadenceMs, max_concurrency: 1},
    thermal: {outcome: 'READY'},
    occupancy: {state: 'FREE'},
  };
}

function makeObservedReply(hostSpecs) {
  return {
    generation: CTRL_GEN,
    hosts: hostSpecs.map(([host, worker, endpoint, opts]) =>
      makeObservedHost(host, worker, endpoint, opts)),
  };
}

function withMockLabInventory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-lab-home-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.writeFileSync(path.join(dir, 'inventory.json'), JSON.stringify({
    version: 1,
    controller: {},
    nodes: {
      'adam-laptop': {ssh: 'peter@192.168.86.47', repoPath: '~/projects/lagrange'},
      'lenovo-laptop': {ssh: 'peter@192.168.86.48', repoPath: '~/projects/lagrange'},
      'tv-dator': {ssh: 'peter@192.168.86.45', repoPath: '~/projects/lagrange'},
    },
  }));
  const prev = process.env.LAGRANGE_LAB_HOME;
  process.env.LAGRANGE_LAB_HOME = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.LAGRANGE_LAB_HOME;
    else process.env.LAGRANGE_LAB_HOME = prev;
  });
  return dir;
}

function makeMachine(name, {
  speed = 1.5,
  thermal = 'measured',
  avoid = [],
  privateTmpOwnership = true,
  dockerReachable = false,
  cores = 8,
  memKiB = 16_000_000,
} = {}) {
  return {
    name,
    controller: false,
    speed,
    cores,
    memKiB,
    factor: 2,
    sshTarget: `peter@${name}`,
    repoPath: '/home/peter/.cache/lagrange-fleet-base/bases/b/repo',
    repoHead: BASE_SHA,
    nodeMajor: '22',
    avoid,
    target: {host: name, worker: '27cbcac1-581d-4935-95a3-2a9475a105ca', generation: CTRL_GEN},
    capability: {
      probedAt: Date.now(),
      bootId: `boot-${name}`,
      repoPath: '/home/peter/.cache/lagrange-fleet-base/bases/b/repo',
      nodeVersion: 'v22.23.2',
      cores,
      memKiB,
      tools: {
        'git': true, 'helm': true, 'wasm-tools': true,
        'psql': true, 'java': true, 'rg': true, 'jq': true,
      },
      dockerReachable,
      [PRIVATE_TMP_CAPABILITY]: privateTmpOwnership,
      usernsAvailable: true,
      thermal,
      repo: {present: true, head: BASE_SHA, nodeModules: true, dependenciesCurrent: true},
      movielensSha256: resolveControllerToolDigests().movielensSha256,
    },
  };
}

test('fleet-only policy refuses every local fallback path in runPlacedTestFiles and runPlacedClassifiedTestFiles', async () => {
  let localCalled = 0;
  const runLocal = () => {
    localCalled += 1;
    return 0;
  };
  const files = ['test/a.test.js', 'test/b.test.js'];
  const planCosts = (list) => list.map((file) => ({file, ms: 1000, jobs: 4, lane: 'ordinary'}));

  // 1. Short plan (< 5 min) must NOT fall back to local; must dispatch to fleet!
  const remoteDispatched = [];
  const shortStatus = await runPlacedTestFiles(files, {
    env: FLEET_ENV,
    planCosts,
    runLocal,
    commitAt: () => BASE_SHA,
    checkBase: () => BASE_SHA,
    discover: async () => ({machines: [makeMachine('adam-laptop')]}),
    runRemote: (shard) => {
      remoteDispatched.push({host: shard.machine.name, files: shard.files});
      const log = shard.files.map((f) => `ok ${f} (1 assertions, 10ms)`).join('\n');
      return {done: Promise.resolve({status: 0, log}), abort: () => {}};
    },
    write: () => {},
  });
  assert.equal(shortStatus, 0);
  assert.equal(localCalled, 0, 'short plan in fleet mode must never run locally');
  assert.equal(remoteDispatched.length, 1);

  // 2. failFast refuses cleanly without local fallback
  const failFastLines = [];
  const ffStatus = await runPlacedTestFiles(files, {
    env: FLEET_ENV, failFast: true, planCosts, runLocal,
    commitAt: () => BASE_SHA, checkBase: () => BASE_SHA,
    discover: async () => ({machines: [makeMachine('adam-laptop')]}),
    runRemote: () => assert.fail('must not run remote'),
    write: (l) => failFastLines.push(l),
  });
  assert.equal(ffStatus, 1);
  assert.equal(localCalled, 0);
  assert.match(failFastLines.join('\n'), new RegExp(FLEET_REFUSAL_CODE.FAIL_FAST_UNSUPPORTED));

  // 3. Dirty checkout refuses cleanly without local fallback
  const dirtyLines = [];
  const dirtyStatus = await runPlacedTestFiles(files, {
    env: FLEET_ENV, planCosts, runLocal,
    commitAt: () => null, checkBase: () => BASE_SHA,
    discover: async () => ({machines: [makeMachine('adam-laptop')]}),
    runRemote: () => assert.fail('must not run remote'),
    write: (l) => dirtyLines.push(l),
  });
  assert.equal(dirtyStatus, 1);
  assert.equal(localCalled, 0);
  assert.match(dirtyLines.join('\n'), new RegExp(FLEET_REFUSAL_CODE.DIRTY_CHECKOUT));

  // 4. Discovery error & unmeasurable-only host refuse without local fallback
  const unmeasLines = [];
  const unmeasStatus = await runPlacedTestFiles(files, {
    env: FLEET_ENV, planCosts, runLocal,
    commitAt: () => BASE_SHA, checkBase: () => BASE_SHA,
    discover: async () => ({machines: [makeMachine('carinas-windows', {thermal: 'unmeasurable'})]}),
    runRemote: () => assert.fail('must not dispatch to unmeasurable host by default'),
    write: (l) => unmeasLines.push(l),
  });
  assert.equal(unmeasStatus, 1);
  assert.equal(localCalled, 0);
  assert.match(unmeasLines.join('\n'), new RegExp(FLEET_REFUSAL_CODE.NO_ELIGIBLE_HOST));

  // 5. Unresolved checkBase refuses without local fallback
  const baseLines = [];
  const baseStatus = await runPlacedTestFiles(files, {
    env: FLEET_ENV, planCosts, runLocal,
    commitAt: () => BASE_SHA,
    checkBase: () => {
      throw new Error('base missing');
    },
    discover: async () => ({machines: [makeMachine('adam-laptop')]}),
    runRemote: () => assert.fail('must not dispatch'),
    write: (l) => baseLines.push(l),
  });
  assert.equal(baseStatus, 1);
  assert.equal(localCalled, 0);
  assert.match(baseLines.join('\n'), new RegExp(FLEET_REFUSAL_CODE.CHECK_BASE_UNRESOLVED));

  // 6. Late worker loss (busy/thermal) with no remaining peer refuses with exact outstanding files
  const lostLines = [];
  const lostStatus = await runPlacedTestFiles(files, {
    env: FLEET_ENV, planCosts, runLocal,
    commitAt: () => BASE_SHA, checkBase: () => BASE_SHA,
    discover: async () => ({machines: [makeMachine('adam-laptop')]}),
    runRemote: () => ({
      done: Promise.resolve({
        status: 98,
        confirmedClosed: true,
        log: 'machine-lock-busy={"agent":"other","project":"x"}',
      }),
      abort: () => {},
    }),
    write: (l) => lostLines.push(l),
  });
  assert.equal(lostStatus, 1);
  assert.equal(localCalled, 0, 'late host loss must never call finishLocally in fleet mode');
  assert.match(lostLines.join('\n'), new RegExp(FLEET_REFUSAL_CODE.HOST_LOST_NO_PEER));
  assert.match(lostLines.join('\n'), /test\/a\.test\.js/u);
  assert.match(lostLines.join('\n'), /test\/b\.test\.js/u);

  // 7. Semantic local dispatch is explicitly refused in fleet-only mode
  const semLines = [];
  const semStatus = await runPlacedClassifiedTestFiles(
    ['test/scripts/fleet-worker-preparation.test.js'],
    {
      root: ROOT,
      env: FLEET_ENV,
      invocationContext: {seed: '42', stage: 'seeded-audit'},
      write: (l) => semLines.push(l),
    },
  );
  assert.equal(semStatus, 1);
  assert.match(semLines.join('\n'), new RegExp(FLEET_REFUSAL_CODE.SEMANTIC_LOCAL_FORBIDDEN));
});

test('4-host CP15 projection places all files including adam-laptop-only files, and losing adam-laptop reports exact 3 outstanding files', async () => {
  const adamOnlyThree = [
    'test/scripts/dt6-publication-failback-pct-search.test.js',
    'test/scripts/content-bound-review-and-interaction-proof.test.js',
    'test/scripts/execution-obligation-continuation.test.js',
  ];
  const sharedFiles = [
    'test/scripts/metric-report-provenance.test.js',
    'test/scripts/push-gate-change-proof.test.js',
    'test/scripts/harnessd-placement.test.js',
    'test/scripts/static-audit-input-triggers.test.js',
  ];
  const allFiles = [...adamOnlyThree, ...sharedFiles];
  const costs = allFiles.map((file) => ({file, ms: 15000, jobs: 2, lane: 'ordinary'}));

  const adam = makeMachine('adam-laptop', {
    speed: 2.0,
    avoid: ['test/scripts/metric-report-provenance.test.js', 'test/scripts/push-gate-change-proof.test.js'],
  });
  const tv = makeMachine('tv-dator', {speed: 1.5, avoid: [...adamOnlyThree]});
  const gamla = makeMachine('adams-gamla', {speed: 2.5, avoid: [...adamOnlyThree]});
  const lenovo = makeMachine('lenovo-laptop', {speed: 1.8, avoid: [...adamOnlyThree]});

  // 1. All 4 hosts available -> 100% placed across fleet with zero controller files
  const shards = placeTestFiles(costs, filterFleetMachines([adam, tv, gamla, lenovo], FLEET_ENV));
  const placedFiles = shards.flatMap((s) => s.files).sort();
  assert.deepEqual(placedFiles, [...allFiles].sort());
  const adamShard = shards.find((s) => s.machine.name === 'adam-laptop');
  assert.ok(adamShard, 'adam-laptop must receive the 3 files avoided by peers');
  for (const f of adamOnlyThree) {
    assert.ok(adamShard.files.includes(f), `${f} must route to adam-laptop`);
  }

  // 2. Lose adam-laptop -> fleet-only refuses with exact 3 unplaceable files (never falls back locally!)
  const remainingPeers = filterFleetMachines([tv, gamla, lenovo], FLEET_ENV);
  let refusalError = null;
  try {
    placeTestFiles(costs, remainingPeers);
  } catch (error) {
    refusalError = error;
  }
  assert.ok(refusalError, 'losing adam-laptop must refuse when peers avoid those 3 files');
  const refusedFiles = refusalError.refusals.flatMap((r) => r.files).sort();
  assert.deepEqual(refusedFiles, [...adamOnlyThree].sort());
});

test('static audits fleet batching preserves impact->shards ordering, priority separation, and file-size report pairing', async (t) => {
  withMockLabInventory(t);
  const regularTasks = [
    {parentIndex: 0, subIndex: 0, scriptName: 'audit:file-size:from-report', extraArguments: []},
    {parentIndex: 1, subIndex: 0, scriptName: 'audit:impact-contracts', extraArguments: []},
    {parentIndex: 2, subIndex: 0, scriptName: 'audit:shards', extraArguments: []},
    {parentIndex: 3, subIndex: 0, scriptName: 'audit:docs', extraArguments: []},
  ];
  const batches = partitionRegularAudits(regularTasks, 2, false);
  const paired = batches.find((b) => b.tasks.some((t) => t.scriptName === 'audit:impact-contracts'));
  assert.ok(paired);
  const impactPos = paired.tasks.findIndex((t) => t.scriptName === 'audit:impact-contracts');
  const shardsPos = paired.tasks.findIndex((t) => t.scriptName === 'audit:shards');
  assert.ok(impactPos >= 0 && shardsPos > impactPos, 'audit:impact-contracts must precede audit:shards on same worker');

  const fsBatch = batches.find((b) => b.tasks.some((t) => t.scriptName === 'audit:file-size:from-report'));
  assert.equal(fsBatch.commands[0].argv.includes('audit:file-size'), true,
    'without local report, worker batch produces verified file-size report before audit:file-size:from-report');

  // Verify runStaticAuditsOnFleet preserves serial-first barrier and deterministic parent output order
  const callOrder = [];
  const digests = resolveControllerToolDigests();
  const staticHostSpecs = [
    ['adam-laptop', '27cbcac1-581d-4935-95a3-2a9475a105ca', 'peter@192.168.86.47'],
    ['lenovo-laptop', '3f99824d-7a86-4729-962b-ae548c4627af', 'peter@192.168.86.48'],
  ];
  const mockCall = async (req) => {
    assert.notEqual(req.op, 'hosts');
    if (req.op === 'occupancy') return makeObservedReply(staticHostSpecs);
    const script = req.argv.join(' ');
    if (script.includes(PREP_MARKER)) {
      return {
        id: '11111111-1111-4111-8111-111111111111',
        status: 0,
        log: PREP_MARKER + JSON.stringify({
          ok: true, warmHit: true, installCount: 0, bytesTransferred: 0,
          baseKey: 'k', baseDir: '/tmp/b', repoPath: '/tmp/b/repo', legacyRepoPath: '/tmp/l',
          depsPath: '/tmp/d', depsMode: DEPS_MODE.VERIFIED_RO_BIND,
          baseSha: BASE_SHA, baseTree: resolveTreeSha(ROOT, BASE_SHA),
          lockGraphSha256: '3d73543112f25028523faccac188918edc166ebfe74decfe6110456ed5d71fc9',
          nodePath: '/usr/bin/node', nodeVersion: 'v22.23.2', nodeAbi: '127', bootId: 'b',
          ...digests, freeBytes: 1e9, cores: 8, memKiB: 16e6, cpuSampleMs: 500,
          [PRIVATE_TMP_CAPABILITY]: true, dockerReachable: false,
          thermal: {source: 'measured', cpuCelsius: 45, overheated: false},
          depsCheck: {ok: true}, tools: {git: true, java: true, psql: true},
        }),
      };
    }
    callOrder.push(req.target.host);
    // Decode command IDs from spec_b64 (second-to-last or fixed position after bundle_sha)
    const cmdResults = [
      {id: 'steering:check', exitCode: 0, stdout: 'STEERING_OK\n', stderr: ''},
      {id: '1:0:test:deps', exitCode: 0, stdout: 'DEPS_OK\n', stderr: ''},
      {id: '2:0:audit:docs', exitCode: 0, stdout: 'DOCS_OK\n', stderr: ''},
    ];
    return {
      id: `22222222-2222-4222-8222-${String(callOrder.length).padStart(12, '0')}`,
      status: 0,
      log: JOB_MARKER + JSON.stringify({
        ok: true, exitCode: 0, trackedMutationDetected: false,
        results: cmdResults, artifacts: [],
      }),
      result: {
        state: 'COMPLETE', execution_scope_closed: true, lease_released: true,
        intentDigest: INTENT_HEX,
      },
    };
  };
  const {results} = await runStaticAuditsOnFleet({
    root: ROOT,
    env: {...FLEET_ENV, LAGRANGE_CHECK_BASE: BASE_SHA},
    owed: ['steering:check', 'test:deps', 'audit:docs'],
    serialFirstScripts: ['steering:check'],
    heavyTasks: [{parentIndex: 1, subIndex: 0, scriptName: 'test:deps', extraArguments: []}],
    regularTasks: [{parentIndex: 2, subIndex: 0, scriptName: 'audit:docs', extraArguments: []}],
    taskCounts: [1, 1, 1],
    log: () => {},
    call: mockCall,
  });
  assert.deepEqual(results.map((r) => r.scriptName), ['steering:check', 'test:deps', 'audit:docs']);
  assert.ok(results.every((r) => r.exitCode === 0));
});

test('pre-push static orchestrator enforces canonical stage order, fail-fast cancellation, and manifest fleet contracts', async (t) => {
  withMockLabInventory(t);
  assert.equal(typeof runNonPushingGateRehearsal, 'function');
  assert.deepEqual(CANONICAL_PREPUSH_STAGES, [
    'unused-files', 'lint', 'corpus-ratchets', 'circular-dependencies', 'unused-exports',
  ]);
  const tasks = buildPrepushStaticTasks({base: BASE_SHA});
  assert.equal(tasks.length, 5);
  assert.equal(isFleetDirectManifestCommand('model-contracts'), true);
  assert.equal(isFleetDirectManifestCommand('owner-debt-report-inputs'), true);
  assert.equal(isFleetDirectManifestCommand('golden-capability-guard-scenarios'), true);
  assert.equal(isFleetDirectManifestCommand('change-proof'), false);
  assert.equal(manifestCommandRequirements('model-contracts').requirements.requireTlaJar, true);

  // Verify manifest runner skips local thermal wait in fleet-only mode
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-manifest-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const manifestRel = 'm.json';
  fs.writeFileSync(path.join(tmpDir, manifestRel), JSON.stringify({
    schemaVersion: 1,
    id: 'fleet-test-manifest',
    environment: {inherit: true, set: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET}},
    commands: [{
      id: 'c1',
      executable: process.execPath,
      argv: ['-e', 'console.log("ok")'],
      timeoutMs: 10000,
      acceptableExitCodes: [0],
      requiredArtifact: {mode: 'captured-output', path: 'out/c1.json'},
    }],
  }));
  const mReport = await runAcceptanceManifestAsync({
    root: tmpDir,
    manifestPath: manifestRel,
    execute: async () => ({status: 0, signal: null, stdout: 'ok\n', stderr: '', error: null}),
  });
  assert.equal(mReport.passed, true);

  // Verify runManifestCommandOnFleet refuses cleanly when no host has matching tla2tools.jar digest
  const lenovoSpecs = [
    ['lenovo-laptop', '3f99824d-7a86-4729-962b-ae548c4627af', 'peter@192.168.86.48'],
  ];
  const missingTla = await runManifestCommandOnFleet({
    root: ROOT,
    env: {...FLEET_ENV, LAGRANGE_CHECK_BASE: BASE_SHA},
    command: {id: 'model-contracts', executable: 'npm', argv: ['run', 'model:contracts'], timeoutMs: 60000},
    call: async (req) => {
      assert.notEqual(req.op, 'hosts');
      if (req.op === 'occupancy') return makeObservedReply(lenovoSpecs);
      return {
        id: '33333333-3333-4333-8333-333333333333',
        status: 0,
        log: PREP_MARKER + JSON.stringify({
          ok: true, warmHit: true, installCount: 0, bytesTransferred: 0,
          baseKey: 'k', baseDir: '/tmp/b', repoPath: '/tmp/b/repo', legacyRepoPath: '/tmp/l',
          depsPath: '/tmp/d', depsMode: DEPS_MODE.VERIFIED_RO_BIND,
          baseSha: BASE_SHA, baseTree: resolveTreeSha(ROOT, BASE_SHA),
          lockGraphSha256: '3d73543112f25028523faccac188918edc166ebfe74decfe6110456ed5d71fc9',
          nodePath: '/usr/bin/node', nodeVersion: 'v22.23.2', nodeAbi: '127', bootId: 'b',
          movielensSha256: resolveControllerToolDigests().movielensSha256,
          tlaJarSha256: '0'.repeat(64),
          alloyBinSha256: resolveControllerToolDigests().alloyBinSha256,
          freeBytes: 1e9, cores: 8, memKiB: 16e6, cpuSampleMs: 500,
          [PRIVATE_TMP_CAPABILITY]: true, dockerReachable: false,
          thermal: {source: 'measured', cpuCelsius: 45, overheated: false},
          depsCheck: {ok: true}, tools: {git: true, java: true},
        }),
      };
    },
  });
  assert.equal(missingTla.status, 1);
  assert.match(missingTla.stderr, /tla2tools\.jar digest mismatch/u);

  // Verify canonical task order, live in-flight peer cancellation, and true first-failure attribution
  const orderedTasks = buildPrepushStaticTasks({base: BASE_SHA});
  assert.deepEqual(orderedTasks.map((task) => task.id), [...CANONICAL_PREPUSH_STAGES]);
  const cancelRpcIds = [];
  const abortedPeers = [];
  const resDir = path.join(tmpDir, 'prepush-res');
  let peerStarted = null;
  const peerReady = new Promise((resolve) => {
    peerStarted = resolve;
  });
  let jobCounter = 0;
  const prepPayload = PREP_MARKER + JSON.stringify({
    ok: true, warmHit: true, installCount: 0, bytesTransferred: 0,
    baseKey: 'k', baseDir: '/tmp/b', repoPath: '/tmp/b/repo', legacyRepoPath: '/tmp/l',
    depsPath: '/tmp/d', depsMode: DEPS_MODE.VERIFIED_RO_BIND,
    baseSha: BASE_SHA, baseTree: resolveTreeSha(ROOT, BASE_SHA),
    lockGraphSha256: '3d73543112f25028523faccac188918edc166ebfe74decfe6110456ed5d71fc9',
    nodePath: '/usr/bin/node', nodeVersion: 'v22.23.2', nodeAbi: '127', bootId: 'b',
    ...resolveControllerToolDigests(),
    freeBytes: 1e9, cores: 8, memKiB: 16e6, cpuSampleMs: 500,
    [PRIVATE_TMP_CAPABILITY]: true, dockerReachable: false,
    thermal: {source: 'measured', cpuCelsius: 45, overheated: false},
    depsCheck: {ok: true}, tools: {git: true},
  });
  const mockHostSpecs = [
    ['adam-laptop', '27cbcac1-581d-4935-95a3-2a9475a105ca', 'peter@192.168.86.47'],
    ['lenovo-laptop', '3f99824d-7a86-4729-962b-ae548c4627af', 'peter@192.168.86.48'],
    ['tv-dator', '8fef86c2-482f-4361-8c93-13ba699d82b7', 'peter@192.168.86.45'],
  ];
  const makeJobResult = (id, stage, ok) => ({
    id, status: ok ? 0 : 1,
    log: JOB_MARKER + JSON.stringify({
      ok, exitCode: ok ? 0 : 1, trackedMutationDetected: false,
      results: [{id: stage, exitCode: ok ? 0 : 1, stdout: '', stderr: ''}],
      artifacts: [],
    }),
    result: {
      state: ok ? 'COMPLETE' : 'FAILED', execution_scope_closed: true,
      lease_released: true, intentDigest: INTENT_HEX,
    },
  });
  const handleMockJob = async (signal, opts) => {
    jobCounter += 1;
    if (jobCounter === 1) {
      const rid = '55555555-5555-4555-8555-555555555551';
      signal?.addEventListener('abort', () => abortedPeers.push(rid), {once: true});
      opts?.onRequest?.(rid);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return makeJobResult(rid, 'unused-files', true);
    }
    if (jobCounter === 2) {
      const rid = '55555555-5555-4555-8555-555555555552';
      signal?.addEventListener('abort', () => abortedPeers.push(rid), {once: true});
      opts?.onRequest?.(rid);
      await peerReady;
      return makeJobResult(rid, 'lint', false);
    }
    const peerRid = '55555555-5555-4555-8555-555555555553';
    opts?.onRequest?.(peerRid);
    peerStarted();
    await new Promise((resolve) => signal?.addEventListener('abort', () => {
      abortedPeers.push(peerRid);
      resolve();
    }, {once: true}));
    return makeJobResult(peerRid, 'corpus-ratchets', false);
  };
  const failRes = await runPrepushStaticOnFleet({
    root: ROOT,
    head: BASE_SHA,
    base: BASE_SHA,
    resultDir: resDir,
    env: FLEET_ENV,
    call: async (req, signal, opts) => {
      assert.notEqual(req.op, 'hosts');
      if (req.op === 'occupancy') return makeObservedReply(mockHostSpecs);
      if (req.op === 'cancel') {
        cancelRpcIds.push(req.id);
        return {cancelled: true};
      }
      if (req.argv.join(' ').includes(PREP_MARKER)) {
        return {id: '44444444-4444-4444-8444-444444444444', status: 0, log: prepPayload};
      }
      return handleMockJob(signal, opts);
    },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.firstFailedStage, 'lint');
  assert.deepEqual(cancelRpcIds, [],
    'single cancellation owner: cancelLivePeers must issue 0 duplicate op:cancel RPCs');
  assert.ok(abortedPeers.includes('55555555-5555-4555-8555-555555555553'),
    'later in-flight peer must be cancelled via abort signal only');
  assert.ok(!abortedPeers.includes('55555555-5555-4555-8555-555555555551'),
    'earlier canonical stage must not be aborted');
  assert.ok(!abortedPeers.includes('55555555-5555-4555-8555-555555555552'),
    'already-settled failing stage must not be aborted');
  assert.equal(fs.existsSync(path.join(resDir, 'lint.json')), true);
});

test('predecessor closure check remains strict and base-owned predecessor fleet bootstrap relays execution sections', async (t) => {
  withMockLabInventory(t);
  // Extract intact BASE_SHA scripts/src to test closure strictly against CP15 and HEAD
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-base-closure-'));
  t.after(() => fs.rmSync(baseDir, {recursive: true, force: true}));
  const tarPath = path.join(baseDir, 'base.tar');
  const arch = spawnSync(
    'git',
    [
      'archive', '--format=tar', '-o', tarPath, BASE_SHA, '--',
      'package.json', 'scripts', 'src', 'examples/service-data-affinity', 'eslint.config.js',
    ],
    {cwd: ROOT, encoding: 'utf8'},
  );
  assert.equal(arch.status, 0, arch.stderr);
  const untar = spawnSync('tar', ['-xf', tarPath, '-C', baseDir], {encoding: 'utf8'});
  assert.equal(untar.status, 0, untar.stderr);

  // 1. Closure check between BASE_SHA and CP15 (no scripts/lab edits) is identical
  const sameClosure = predecessorExecutionClosureIdentical({
    directory: baseDir,
    root: ROOT,
    base: BASE_SHA,
    sha: '2d19c0f90c3729f7376bee5bc6f4a4542b206a3e',
  });
  assert.equal(sameClosure.identical, true, sameClosure.reason || '');

  // 2. Closure check between BASE_SHA and HEAD (scripts/lab edited) MUST be non-identical
  const headOut = spawnSync('git', ['rev-parse', 'HEAD'], {cwd: ROOT, encoding: 'utf8'});
  const headSha = headOut.stdout.trim();
  if (headSha !== '2d19c0f90c3729f7376bee5bc6f4a4542b206a3e') {
    const changedClosure = predecessorExecutionClosureIdentical({
      directory: baseDir,
      root: ROOT,
      base: BASE_SHA,
      sha: headSha,
    });
    assert.equal(
      changedClosure.identical,
      false,
      'editing scripts/lab/** must invalidate placed predecessor closure',
    );
  }

  // 2. Base-owned predecessor fleet bootstrap relays verified execution sections
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pred-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const roundSections = path.join(tmpDir, 'round.ndjson');
  fs.writeFileSync(roundSections, '');
  const zlib = await import('node:zlib');
  const crypto = await import('node:crypto');
  const sectionLine = `${JSON.stringify({kind: 'start', runId: 'base-run-1'})}\n`;
  const gzB64 = zlib.gzipSync(Buffer.from(sectionLine)).toString('base64');
  const artSha = crypto.createHash('sha256').update(sectionLine).digest('hex');

  const adamOnlySpecs = [
    ['adam-laptop', '27cbcac1-581d-4935-95a3-2a9475a105ca', 'peter@192.168.86.47'],
  ];
  const status = await runBaseOwnedPredecessorOnFleet({
    predecessorBase: BASE_SHA,
    tests: ['test/scripts/harnessd-placement.test.js'],
    checkoutRoot: ROOT,
    roundSectionsPath: roundSections,
    sha: BASE_SHA,
    tree: resolveTreeSha(ROOT, BASE_SHA),
    env: FLEET_ENV,
    write: () => {},
    call: async (req) => {
      assert.notEqual(req.op, 'hosts');
      if (req.op === 'occupancy') return makeObservedReply(adamOnlySpecs);
      if (req.argv.join(' ').includes(PREP_MARKER)) {
        return {
          id: '66666666-6666-4666-8666-666666666666',
          status: 0,
          log: PREP_MARKER + JSON.stringify({
            ok: true, warmHit: true, installCount: 0, bytesTransferred: 0,
            baseKey: 'k', baseDir: '/tmp/b', repoPath: '/tmp/b/repo', legacyRepoPath: '/tmp/l',
            depsPath: '/tmp/d', depsMode: DEPS_MODE.VERIFIED_RO_BIND,
            baseSha: BASE_SHA, baseTree: resolveTreeSha(ROOT, BASE_SHA),
            lockGraphSha256: '3d73543112f25028523faccac188918edc166ebfe74decfe6110456ed5d71fc9',
            nodePath: '/usr/bin/node', nodeVersion: 'v22.23.2', nodeAbi: '127', bootId: 'b',
            ...resolveControllerToolDigests(),
            freeBytes: 1e9, cores: 8, memKiB: 16e6, cpuSampleMs: 500,
            [PRIVATE_TMP_CAPABILITY]: true, dockerReachable: false,
            thermal: {source: 'measured', cpuCelsius: 45, overheated: false},
            depsCheck: {ok: true}, tools: {git: true},
          }),
        };
      }
      return {
        id: '77777777-7777-4777-8777-777777777777',
        status: 0,
        log: JOB_MARKER + JSON.stringify({
          ok: true, exitCode: 0, trackedMutationDetected: false,
          results: [{id: 'predecessor-base-batch-1', exitCode: 0, stdout: '', stderr: ''}],
          artifacts: [{relPath: '/var/tmp/pred-sections.ndjson', sha256: artSha, bytes: sectionLine.length, gzipBase64: gzB64}],
        }),
        result: {
          state: 'COMPLETE', execution_scope_closed: true, lease_released: true,
          intentDigest: INTENT_HEX,
        },
      };
    },
  });
  assert.equal(status, 0);
  assert.equal(fs.readFileSync(roundSections, 'utf8'), sectionLine);
});

test('accounting rejects stripped or empty recordDigest and persists env-ledger reconciliations', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-acct-strict-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const tree = resolveTreeSha(ROOT, BASE_SHA);
  const ledgerPath = path.join(dir, 'accounting.ndjson');
  const expectations = {invocations: ['inv-1']};
  const handle = createFleetAccountingLedger({
    attemptId: 'strict-digest-attempt',
    head: BASE_SHA, tree, base: BASE_SHA, planDigest: PLAN_DIGEST_HEX,
    allowedHosts: ['lenovo-laptop'], expectations, outputPath: ledgerPath,
  });
  handle.recordInvocation({
    stage: 'static-audits',
    invocationId: 'inv-1',
    host: 'lenovo-laptop',
    controllerGeneration: CTRL_GEN,
    workerGeneration: '3f99824d-7a86-4729-962b-ae548c4627af',
    bootId: 'boot-1',
    requestId: '88888888-8888-4888-8888-888888888888',
    intentDigest: INTENT_HEX,
    terminalState: 'COMPLETE',
    executionScopeClosed: true,
    leaseReleased: true,
    exitCode: 0,
    trackedClean: true,
    cleanupVerified: true,
  });
  const baseLedger = handle.finalize();

  // Stripping or blanking recordDigest MUST fail closed
  const stripped = structuredClone(baseLedger);
  delete stripped.entries[1].recordDigest;
  const checkStripped = verifyFleetAccounting({
    ledger: stripped, expectedHead: BASE_SHA, expectedTree: tree, expectedBase: BASE_SHA,
    expectedPlanDigest: PLAN_DIGEST_HEX, allowedHosts: ['lenovo-laptop'], expectations,
  });
  assert.equal(checkStripped.ok, false);
  assert.ok(checkStripped.problems.some((p) => p.includes('recordDigest')));

  const blanked = structuredClone(baseLedger);
  blanked.entries[1].recordDigest = '';
  const checkBlanked = verifyFleetAccounting({
    ledger: blanked, expectedHead: BASE_SHA, expectedTree: tree, expectedBase: BASE_SHA,
    expectedPlanDigest: PLAN_DIGEST_HEX, allowedHosts: ['lenovo-laptop'], expectations,
  });
  assert.equal(checkBlanked.ok, false);

  // Env-ledger reconciliation: unresolved job reconciliation fails accounting closed
  const env = {
    [FLEET_ACCOUNTING_PATH_ENV]: ledgerPath,
    [FLEET_ATTEMPT_ID_ENV]: 'strict-digest-attempt',
    [FLEET_PLAN_DIGEST_ENV]: PLAN_DIGEST_HEX,
  };
  appendReconciliationToEnvLedger({
    requestId: '99999999-9999-4999-8999-999999999991',
    host: 'carinas-windows',
    executionScopeClosed: true,
    phase: RECONCILE_PHASE_PROBE,
    hostSkipped: true,
  }, env);
  assert.equal(
    verifyFleetAccounting({
      ledgerPath, expectedHead: BASE_SHA, expectedTree: tree, expectedBase: BASE_SHA,
      expectedPlanDigest: PLAN_DIGEST_HEX, allowedHosts: ['lenovo-laptop'], expectations,
    }).ok,
    true,
  );
  appendReconciliationToEnvLedger({
    requestId: '99999999-9999-4999-8999-999999999992',
    host: 'lenovo-laptop',
    executionScopeClosed: false,
  }, env);
  const checkUnresolved = verifyFleetAccounting({
    ledgerPath, expectedHead: BASE_SHA, expectedTree: tree, expectedBase: BASE_SHA,
    expectedPlanDigest: PLAN_DIGEST_HEX, allowedHosts: ['lenovo-laptop'], expectations,
  });
  assert.equal(checkUnresolved.ok, false);
  assert.ok(checkUnresolved.problems.some(
    (p) => p.includes(FLEET_REFUSAL_CODE.UNRESOLVED_NATIVE_REQUEST),
  ));
});

test('sync manifest refusal and fleet prepareProofCheckout reuse', (t) => {
  const prev = process.env[PLACEMENT_ENV];
  process.env[PLACEMENT_ENV] = PLACEMENT_MODE.FLEET;
  try {
    assert.throws(
      () => runAcceptanceManifest({
        root: ROOT,
        manifestPath: 'test/manifests/project-hardening-proof-postpush-manifest.json',
      }),
      (err) => err instanceof FleetOnlyRefusalError &&
        err.code === FLEET_REFUSAL_CODE.LOCAL_FORBIDDEN,
    );
  } finally {
    if (prev === undefined) delete process.env[PLACEMENT_ENV];
    else process.env[PLACEMENT_ENV] = prev;
  }

  // Isolated clean git repo proving prepareProofCheckout in fleet mode reuses a valid
  // sealed import graph and never runs the local generator script.
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-prep-checkout-'));
  t.after(() => fs.rmSync(tmpRepo, {recursive: true, force: true}));
  fs.mkdirSync(path.join(tmpRepo, 'scripts'), {recursive: true});
  fs.mkdirSync(path.join(tmpRepo, 'test/shards'), {recursive: true});
  fs.mkdirSync(path.join(tmpRepo, 'test-output/analysis'), {recursive: true});
  fs.writeFileSync(
    path.join(tmpRepo, 'scripts/generate-global-owner-debt-inventory.js'),
    'process.exit(99);\n',
  );
  const seal = {
    schemaVersion: 1,
    importGraphSchemaVersion: 'global-owner-debt-import-graph-v2',
    sourceDigest: 'a'.repeat(64),
    producerInputDigest: 'b'.repeat(64),
    resolverStateDigest: 'c'.repeat(64),
    snapshotDigest: 'd'.repeat(64),
  };
  fs.writeFileSync(
    path.join(tmpRepo, 'test/shards/impact-graph-seal.json'),
    `${JSON.stringify(seal, null, 2)}\n`,
  );
  fs.writeFileSync(path.join(tmpRepo, '.gitignore'), 'test-output/\n');
  spawnSync('git', ['init', '-q'], {cwd: tmpRepo});
  spawnSync('git', ['config', 'user.email', 'test@example.com'], {cwd: tmpRepo});
  spawnSync('git', ['config', 'user.name', 'Test'], {cwd: tmpRepo});
  spawnSync('git', ['add', '.'], {cwd: tmpRepo});
  spawnSync('git', ['commit', '-q', '-m', 'init'], {cwd: tmpRepo});
  fs.writeFileSync(
    path.join(tmpRepo, 'test-output/analysis/global-owner-debt-import-graph.json'),
    JSON.stringify({
      ...seal,
      schemaVersion: seal.importGraphSchemaVersion,
      importers: {'scripts/a.js': []},
    }),
  );
  const lines = [];
  const res = prepareProofCheckout(tmpRepo, {
    env: {...process.env, ...FLEET_ENV},
    write: (line) => lines.push(line),
  });
  assert.equal(res.ok, true, res.problem || '');
  assert.deepEqual(res.prepared, ['import-graph']);
});

test('scarce-first scheduling places Adam-only files first without starvation and Adam loss names exact avoided files', () => {
  const adamOnly = [
    'test/scripts/adam-scarce-1.test.js',
    'test/scripts/adam-scarce-2.test.js',
  ];
  const flexible = Array.from({length: 10}, (_, i) => `test/scripts/flex-${i}.test.js`);
  const costs = [
    ...flexible.map((file) => ({file, ms: 40_000, jobs: 2, lane: 'ordinary'})),
    ...adamOnly.map((file) => ({file, ms: 5_000, jobs: 2, lane: 'ordinary'})),
  ];
  const adam = makeMachine('adam-laptop', {speed: 2.2, avoid: []});
  const tv = makeMachine('tv-dator', {speed: 1.2, avoid: [...adamOnly]});
  const lenovo = makeMachine('lenovo-laptop', {speed: 1.8, avoid: [...adamOnly]});

  const {shards, refused} = assignShardsBySchedule(costs, [adam, tv, lenovo], {
    fits,
    jobsOn: (_m, c) => Math.min(c.jobs, 2),
    coldSetupMs: 30_000,
  });
  assert.deepEqual(refused, []);
  const adamShard = shards.find((s) => s.machine.name === 'adam-laptop');
  assert.deepEqual(adamShard.files.slice(0, 2), [...adamOnly].sort(),
    'scarce Adam-only files must be placed BEFORE flexible files on adam-laptop');

  let err = null;
  try {
    placeTestFiles(costs, [tv, lenovo]);
  } catch (caught) {
    err = caught;
  }
  assert.ok(err, 'losing adam-laptop must refuse with exact Adam-only avoided files');
  assert.deepEqual(err.refusals.flatMap((r) => r.files).sort(), [...adamOnly].sort());
});

test('proof-authority.test.js requires capability.privateTmpOwnership === true with no blind fleet-only bypass', async () => {
  const proofAuthFile = 'test/scripts/proof-authority.test.js';
  const timingFile = 'test/partition/participant-release-protocol.test.js';
  assert.equal(needsPrivateTmpOwnership(proofAuthFile), true);
  assert.equal(needsTimingController(proofAuthFile), false);
  assert.equal(needsController(proofAuthFile), true);
  assert.equal(needsTimingController(timingFile), true);
  assert.equal(needsPrivateTmpOwnership(timingFile), false);
  assert.equal(needsController(timingFile), true);

  const withTmp = makeMachine('adam-laptop', {privateTmpOwnership: true});
  const withoutTmp = makeMachine('lenovo-laptop', {privateTmpOwnership: false});
  const cost = {file: proofAuthFile, ms: 15_000, jobs: 2, needsPrivateTmpOwnership: true};
  assert.equal(fits(withTmp, cost), true);
  assert.equal(fits(withoutTmp, cost), false);

  // Fleet worker with privateTmpOwnership=true admits proof-authority.test.js
  const dispatched = [];
  const okStatus = await runPlacedTestFiles([proofAuthFile], {
    env: FLEET_ENV,
    planCosts: (list) => list.map((file) => ({file, ms: 10_000, jobs: 2, lane: 'ordinary'})),
    runLocal: () => assert.fail('must never run locally in fleet mode'),
    commitAt: () => BASE_SHA,
    checkBase: () => BASE_SHA,
    discover: async () => ({machines: [withTmp]}),
    runRemote: (shard) => {
      dispatched.push(...shard.files);
      return {done: Promise.resolve({status: 0, log: `ok ${proofAuthFile} (1 assertions, 5ms)`})};
    },
    write: () => {},
  });
  assert.equal(okStatus, 0);
  assert.deepEqual(dispatched, [proofAuthFile]);

  // Fleet worker WITHOUT privateTmpOwnership=true MUST fail closed (no blind !fleetOnly bypass!)
  await assert.rejects(
    () => runPlacedTestFiles([proofAuthFile], {
      env: FLEET_ENV,
      planCosts: (list) => list.map((file) => ({file, ms: 10_000, jobs: 2, lane: 'ordinary'})),
      runLocal: () => assert.fail('must never run locally'),
      commitAt: () => BASE_SHA,
      checkBase: () => BASE_SHA,
      discover: async () => ({machines: [withoutTmp]}),
      runRemote: () => assert.fail('must not dispatch without privateTmpOwnership'),
      write: () => {},
    }),
    (err) => err.refusals?.some((r) =>
      r.capability === PRIVATE_TMP_CAPABILITY && r.files.includes(proofAuthFile)),
  );
});

test('REQUIRES_DOCKER files are explicitly refused on fleet workers with dockerReachable: false', () => {
  const noDockerA = makeMachine('tv-dator', {dockerReachable: false});
  const noDockerB = makeMachine('lenovo-laptop', {dockerReachable: false});
  const dockerCost = {
    file: 'test/docker/container-smoke.test.js', ms: 10_000, jobs: 1, requires: [REQUIRES_DOCKER],
  };
  assert.equal(fits(noDockerA, dockerCost), false);
  assert.throws(
    () => placeTestFiles([dockerCost], [noDockerA, noDockerB]),
    (err) => err.refusals?.some((r) =>
      r.capability === REQUIRES_DOCKER && r.files.includes(dockerCost.file)),
  );
});

test('runBaseOwnedPredecessorOnFleet uses real scheduler, per-host jobsCap/factor, max-48 batching, and BUSY replanning', async (t) => {
  withMockLabInventory(t);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-pred-sched-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const roundSections = path.join(tmpDir, 'round.ndjson');
  fs.writeFileSync(roundSections, '');
  const crypto = await import('node:crypto');
  const sectionLine = `${JSON.stringify({kind: 'start', runId: 'pred-batch-run'})}\n`;
  const gzB64 = zlib.gzipSync(Buffer.from(sectionLine)).toString('base64');
  const artSha = crypto.createHash('sha256').update(sectionLine).digest('hex');

  const primaryClasses = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'test/shards/primary-classes.json'), 'utf8'),
  );
  const tests55 = Object.keys(primaryClasses.classes || primaryClasses.files || {})
    .filter((f) => /^(?:test\/(?:address|cli|config|utils)\/)/u.test(f) &&
      fs.existsSync(path.join(ROOT, f)))
    .slice(0, 55);
  assert.equal(tests55.length, 55);
  const dispatchedSpecs = [];
  const hostSpecs = [
    ['adam-laptop', '27cbcac1-581d-4935-95a3-2a9475a105ca', 'peter@192.168.86.47'],
    ['tv-dator', '8fef86c2-482f-4361-8c93-13ba699d82b7', 'peter@192.168.86.45'],
  ];
  let busyInjected = false;
  const busyReqId = '77777777-7777-4777-8777-777777777770';
  const tvWorkerGen = '8fef86c2-482f-4361-8c93-13ba699d82b7';
  const busyEnvelope = {
    schema: 'harnessd-native-error/v1',
    code: 'NATIVE_HOST_BUSY',
    state: 'BUSY',
    retryable: true,
    action: 'REPLAN_OR_WAIT',
    terminalRetained: true,
    clientAborted: false,
    deadlineExceeded: false,
    execution_scope_closed: true,
    workload_started: false,
    source_execution_started: false,
    lease_acquired: false,
    lease_released: true,
    host_lock_free_guaranteed: false,
    reason: 'PHYSICAL_LOCK_BUSY',
    host: 'tv-dator',
    generation: CTRL_GEN,
    worker: tvWorkerGen,
    requestId: busyReqId,
    intentDigest: INTENT_HEX,
  };
  const status = await runBaseOwnedPredecessorOnFleet({
    predecessorBase: BASE_SHA,
    tests: tests55,
    checkoutRoot: ROOT,
    roundSectionsPath: roundSections,
    sha: BASE_SHA,
    tree: resolveTreeSha(ROOT, BASE_SHA),
    env: FLEET_ENV,
    write: () => {},
    contract: {
      NATIVE_ERROR_PREFIX: 'HARNESSD_ERROR_JSON ',
      NATIVE_ERROR_SCHEMA: 'harnessd-native-error/v1',
      parseNativeErrorEnvelope: (text) => {
        const lines = String(text || '').split(/\r?\n/u)
          .filter((l) => l.startsWith('HARNESSD_ERROR_JSON '));
        return lines.length === 1 ? JSON.parse(lines[0].slice(20)) : null;
      },
      verifyNativeBusyOutcome: (e, t) => Boolean(
        e?.code === 'NATIVE_HOST_BUSY' && e.state === 'BUSY' && e.retryable === true &&
        t?.state === 'BUSY' && t.job_id === e.requestId && t.execution_scope_closed === true &&
        t.workload_started === false && t.lease_released === true,
      ),
      isObservedHostEligible: (h, ep, caps) => Boolean(
        h?.state === 'READY' && h.worker_state === 'READY' && h.generation_match === true &&
        h.eligible === true && ep && Array.isArray(caps) && caps.includes('command'),
      ),
    },
    planCosts: (list) => list.map((file) => ({file, ms: 25_000, jobs: 4, lane: 'ordinary'})),
    state: {
      controller: {testCapability: {cpuSampleMs: 160}},
      nodes: {
        'adam-laptop': {ssh: 'peter@192.168.86.47', placement: {avoid: []}},
        'tv-dator': {ssh: 'peter@192.168.86.45', placement: {avoid: tests55.slice(0, 50)}},
      },
    },
    call: async (req) => {
      if (req.op === 'occupancy') return makeObservedReply(hostSpecs);
      if (req.op === 'status' && req.id === busyReqId) {
        return {
          host: 'tv-dator', job_id: busyReqId, generation: tvWorkerGen, intentDigest: INTENT_HEX,
          state: 'BUSY', reason: 'PHYSICAL_LOCK_BUSY', retryable: true,
          execution_scope_closed: true, workload_started: false, source_execution_started: false,
          lease_acquired: false, lease_released: true, host_lock_free_guaranteed: false,
        };
      }
      if (req.argv.join(' ').includes(PREP_MARKER)) {
        const isAdam = req.target.host === 'adam-laptop';
        return {
          id: isAdam ? '11111111-1111-4111-8111-111111111111' :
            '11111111-1111-4111-8111-111111111112',
          status: 0,
          log: PREP_MARKER + JSON.stringify({
            ok: true, warmHit: true, installCount: 0, bytesTransferred: 0,
            baseKey: 'k', baseDir: '/tmp/b', repoPath: '/tmp/b/repo', legacyRepoPath: '/tmp/l',
            depsPath: '/tmp/d', depsMode: DEPS_MODE.VERIFIED_RO_BIND,
            baseSha: BASE_SHA, baseTree: resolveTreeSha(ROOT, BASE_SHA),
            lockGraphSha256: '3d73543112f25028523faccac188918edc166ebfe74decfe6110456ed5d71fc9',
            nodePath: '/usr/bin/node', nodeVersion: 'v22.23.2', nodeAbi: '127', bootId: 'b',
            ...resolveControllerToolDigests(), freeBytes: 1e9,
            cores: isAdam ? 4 : 12, memKiB: 16_000_000, cpuSampleMs: isAdam ? 320 : 240,
            [PRIVATE_TMP_CAPABILITY]: true, dockerReachable: false,
            thermal: {source: 'measured', cpuCelsius: 45, overheated: false},
            depsCheck: {ok: true}, tools: {git: true},
          }),
        };
      }
      const specIdx = req.argv.findIndex((a) => a === BASE_SHA) + 7;
      const spec = JSON.parse(zlib.gunzipSync(Buffer.from(req.argv[specIdx], 'base64')).toString('utf8'));
      const batchFiles = JSON.parse(spec.commands[0].argv[3]);
      dispatchedSpecs.push({
        host: req.target.host, invId: spec.commands[0].id, env: spec.env, count: batchFiles.length,
      });
      if (!busyInjected && req.target.host === 'tv-dator') {
        busyInjected = true;
        const err = new Error('PHYSICAL_LOCK_BUSY');
        err.requestId = busyReqId;
        err.errorJsonLines = [`HARNESSD_ERROR_JSON ${JSON.stringify(busyEnvelope)}`];
        throw err;
      }
      return {
        id: `77777777-7777-4777-8777-${String(dispatchedSpecs.length).padStart(12, '0')}`,
        status: 0,
        log: JOB_MARKER + JSON.stringify({
          ok: true, exitCode: 0, trackedMutationDetected: false,
          results: [{id: spec.commands[0].id, exitCode: 0, stdout: '', stderr: ''}],
          artifacts: [{
            relPath: '/var/tmp/pred-sections.ndjson', sha256: artSha,
            bytes: sectionLine.length, gzipBase64: gzB64,
          }],
        }),
        result: {
          state: 'COMPLETE', execution_scope_closed: true, lease_released: true,
          intentDigest: INTENT_HEX,
        },
      };
    },
  });
  assert.equal(status, 0);
  assert.ok(dispatchedSpecs.every((d) => d.count <= DEFAULT_MAX_FILES_PER_BATCH),
    'every predecessor batch must stay <= 48 files');
  const adamDispatches = dispatchedSpecs.filter((d) => d.host === 'adam-laptop');
  assert.ok(adamDispatches.length >= 2, '50+ Adam-only files must split across multiple <=48 batches');
  assert.equal(adamDispatches[0].env.LAGRANGE_LANE_JOBS_CAP, '1',
    '4-core adam-laptop must receive per-host remoteWorkerJobsCap=1, not hardcoded 2');
  assert.equal(adamDispatches[0].env.LAGRANGE_TEST_MACHINE_FACTOR, '2');
  assert.equal(busyInjected, true, 'tv-dator must trigger PROVEN_BUSY and replan to adam-laptop');
  const tvDispatches = dispatchedSpecs.filter((d) => d.host === 'tv-dator');
  assert.ok(tvDispatches.length >= 1, 'tv-dator must receive flexible files under cost scheduler');
  assert.ok(dispatchedSpecs.every((d) => /^predecessor-base-batch-\d+$/u.test(d.invId)),
    'predecessor batches must use host-independent logical invocationIds');
  const reroutedBatchId = tvDispatches[0].invId;
  assert.ok(adamDispatches.some((d) => d.invId === reroutedBatchId),
    'BUSY reroute must preserve the exact logical invocationId across peers');
  assert.equal(tvDispatches[0].env.LAGRANGE_LANE_JOBS_CAP, '2');
  assert.equal(tvDispatches[0].env.LAGRANGE_TEST_MACHINE_FACTOR, '1.5');
});

test('committedChangedRecords and --committed exclude untracked Quest files while strict cleanliness reports clean: false', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-committed-clean-'));
  t.after(() => fs.rmSync(repo, {recursive: true, force: true}));
  const git = (args) => {
    const r = spawnSync('git', args, {cwd: repo, encoding: 'utf8'});
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
  const baseSha = git(['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repo, 'docs-note.md'), 'committed\n');
  git(['add', 'docs-note.md']);
  git(['commit', '-q', '-m', 'head']);
  const headSha = git(['rev-parse', 'HEAD']);

  // Clean working tree -> clean: true; with declared injection -> still clean: true
  assert.equal(describeStrictCheckout(repo).clean, true);
  fs.mkdirSync(path.join(repo, 'data'), {recursive: true});
  fs.writeFileSync(path.join(repo, 'data/u.data'), '1\n');
  assert.equal(describeStrictCheckout(repo, {env: {[WORKSPACE_INJECTION_ENV]: 'data'}}).clean, true);
  assert.equal(describeStrictCheckout(repo, {env: {}}).clean, false);

  // Add untracked Quest file under solve/quests/** -> clean MUST be false, yet --committed excludes it
  fs.mkdirSync(path.join(repo, 'solve/quests/sample'), {recursive: true});
  fs.writeFileSync(path.join(repo, 'solve/quests/sample/quest.json'), '{}\n');
  const strictDirty = describeStrictCheckout(repo, {env: {[WORKSPACE_INJECTION_ENV]: 'data'}});
  assert.equal(strictDirty.clean, false, 'untracked solve/quests/** must report clean: false');

  const committedRecs = committedChangedRecords({root: repo, base: baseSha, head: headSha});
  assert.deepEqual(committedRecs.map((r) => r.path), ['docs-note.md']);
  const viaHelper = resolveEffectiveChangedRecords({
    root: repo, base: baseSha, head: headSha, committed: true,
  });
  assert.deepEqual(viaHelper.map((r) => r.path), ['docs-note.md']);

  const cli = extractCommittedCliArgs(['--committed', '--head', headSha, '--plan-json']);
  assert.deepEqual(cli, {ok: true, committed: true, head: headSha, rest: ['--plan-json']});
  const effective = buildEffectivePushProofPlan({
    root: repo,
    range: {base: baseSha, source: 'flag'},
    plan: {
      kind: SELECTION_PRECISE, inert: true, refusalCode: null, refusals: [],
      changedPaths: committedRecs.map((r) => r.path), tests: [], runLiveE2e: false,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    head: headSha,
    committed: true,
    env: {[WORKSPACE_INJECTION_ENV]: 'data'},
  });
  assert.equal(effective.committed, true);
  assert.equal(effective.range.clean, false);
  assert.deepEqual(effective.changedPaths, ['docs-note.md']);
});

test('push-gate-effective-plan under LAGRANGE_PLACEMENT=fleet emits placeable predecessor-fleet-base AND fails closed on deterministic hard capability refusals', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-plan-preview-'));
  t.after(() => fs.rmSync(repo, {recursive: true, force: true}));
  const git = (args) => {
    const r = spawnSync('git', args, {cwd: repo, encoding: 'utf8'});
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'init']);
  const baseSha = git(['rev-parse', 'HEAD']);
  const makePred = (paths) => ({
    base: baseSha, directory: repo, hasPlacedRunner: true, hasProgressSupport: true,
    retained: {required: [], outstanding: []},
    plan: () => ({tests: paths.map((p) => ({path: p})), runLiveE2e: true, refusals: []}),
    planTestPaths: (p) => p.tests.map((e) => e.path),
  });
  fs.mkdirSync(path.join(repo, 'test/docker'), {recursive: true});
  fs.mkdirSync(path.join(repo, 'test/scripts'), {recursive: true});
  fs.mkdirSync(path.join(repo, 'test/partition'), {recursive: true});
  fs.writeFileSync(path.join(repo, 'test/scripts/proof-authority.test.js'), '// stub\n');
  fs.writeFileSync(path.join(repo, 'test/partition/participant-release-protocol.test.js'), '// stub\n');
  fs.writeFileSync(
    path.join(repo, 'test/docker/need.test.js'),
    'import {spawnSync} from "node:child_process"; spawnSync("docker", ["ps"]);\n',
  );
  const labA = {
    controller: {testCapability: {cpuSampleMs: 162}},
    nodes: {
      'local-workstation': {ssh: 'peter@localhost', testCapability: {cores: 20, memKiB: 32e6, cpuSampleMs: 162, thermal: 'measured'}},
      'tv-dator': {
        ssh: 'peter@192.168.86.20',
        placement: {avoid: ['test/scripts/proof-authority.test.js']},
        testCapability: {
          cores: 12, memKiB: 16_127_884, cpuSampleMs: 229, thermal: 'measured',
          usernsAvailable: true, dockerReachable: true, tools: {psql: true, java: true},
        },
      },
      'adam-laptop': {
        ssh: 'peter@192.168.86.47',
        executionPolicy: {cadence_ms: 5000},
        placement: {avoid: []},
        testCapability: {
          cores: 8, memKiB: 16_217_164, cpuSampleMs: 313, thermal: 'measured',
          usernsAvailable: true, dockerReachable: true, tools: {psql: true, java: true},
        },
      },
    },
  };
  const labB = structuredClone(labA);
  labB.nodes['tv-dator'].testCapability.cpuSampleMs = 400;
  const estimateStub = () => ({
    lanes: [{lane: 'ordinary', jobs: 2, fileCount: 2, estimatedMs: 20_000, unknownCount: 0}],
    totalEstimatedMs: 20_000, unknownCount: 0,
  });
  const baseArgs = {
    root: repo, range: {base: baseSha, source: 'flag'},
    plan: {
      kind: SELECTION_PRECISE, inert: false, refusalCode: null, refusals: [],
      changedPaths: ['scripts/lab/probe.js'],
      tests: [{path: 'test/scripts/proof-authority.test.js', reasons: ['direct']}],
      runLiveE2e: true,
    },
    decision: {mode: PROOF_MODE.CHANGE_PROOF, reasons: []},
    closureCheck: () => ({identical: false, reason: 'closure-changed: scripts/lab/probe.js'}),
    describeCheckoutFn: () => ({head: baseSha, tree: 'c'.repeat(40), clean: true}),
    estimateLanes: estimateStub, env: FLEET_ENV,
  };
  // (a) Placeable predecessor plan -> ok: true, predecessor-fleet-base, planDigest labState-invariant
  const placeablePred = makePred(['test/scripts/proof-authority.test.js']);
  const placeableBase = {...baseArgs, predecessor: placeablePred};
  const planA = buildEffectivePushProofPlan({...placeableBase, labState: labA});
  const planB = buildEffectivePushProofPlan({...placeableBase, labState: labB});
  assert.equal(planA.ok, true);
  assert.deepEqual(planA.refusals, []);
  assert.equal(planA.route, EXECUTION_ROUTE.PREDECESSOR_FLEET_BASE);
  assert.equal(planA.planDigest, planB.planDigest, 'fleetPlan must be excluded from planDigest');
  assert.ok(planA.fleetPlan.excludedWorkers.some((w) => w.host === 'local-workstation'));
  assert.equal(planA.fleetPlan.commandRouting['movielens-3node'], 'tv-dator');
  assert.deepEqual(planA.fleetPlan.capabilityRefusals, []);

  // (b) Deterministic hard capability refusals (REQUIRES_DOCKER + controller-timing) -> ok: false, route: refused, planDigest invariant, diagnostic fleetPlan attached
  const timingFile = 'test/partition/participant-release-protocol.test.js';
  const refusedPred = makePred([
    'test/scripts/proof-authority.test.js', 'test/docker/need.test.js', timingFile,
  ]);
  const refA = buildEffectivePushProofPlan({...baseArgs, predecessor: refusedPred, labState: labA});
  const refB = buildEffectivePushProofPlan({...baseArgs, predecessor: refusedPred, labState: labB});
  assert.equal(refA.ok, false);
  assert.equal(refA.route, EXECUTION_ROUTE.REFUSED);
  assert.equal(refA.refusalCode, FLEET_REFUSAL_CODE.PREDECESSOR_CLOSURE_UNPLACEABLE);
  assert.ok(refA.refusals.some((r) => r.includes('test/docker/need.test.js')));
  assert.ok(refA.refusals.some((r) => r.includes(timingFile)));
  assert.equal(refA.planDigest, refB.planDigest, 'hard-refused planDigest must stay labState-invariant');
  assert.ok(refA.fleetPlan, 'diagnostic fleetPlan must stay attached on hard capability refusal');
  assert.ok(refA.fleetPlan.capabilityRefusals.some((r) =>
    r.capability === REQUIRES_DOCKER && r.reason === DOCKER_UNAVAILABLE_REASON &&
    r.files.includes('test/docker/need.test.js')));
  assert.ok(refA.fleetPlan.capabilityRefusals.some((r) =>
    r.capability === 'controller-timing' && r.files.includes(timingFile)));
  assert.ok(refA.fleetPlan.outstandingFiles.some((o) =>
    o.file === 'test/docker/need.test.js' && o.reason === DOCKER_UNAVAILABLE_REASON));
});

test('selectPreferredWorker picks tv-dator over adam-laptop and lenovo-laptop for MovieLens and general commands', () => {
  const workers = [
    {
      host: 'adam-laptop',
      executionPolicy: {cadence_ms: 5000},
      capability: {cores: 8, memKiB: 16_217_164, cpuSampleMs: 313},
    },
    {
      host: 'lenovo-laptop',
      executionPolicy: {cadence_ms: 0},
      capability: {cores: 8, memKiB: 16_282_468, cpuSampleMs: 359},
    },
    {
      host: 'tv-dator',
      executionPolicy: {cadence_ms: 0},
      capability: {cores: 12, memKiB: 16_127_884, cpuSampleMs: 229},
    },
  ];
  assert.equal(
    selectPreferredWorker(workers, {preferHighHeadroom: true, scarceHosts: new Set(['adam-laptop'])})
      .host,
    'tv-dator',
  );
  assert.equal(selectPreferredWorker(workers).host, 'tv-dator');
  // Even if adam-laptop had zero cadence, marking it scarce keeps general commands on tv-dator/lenovo
  const noCadenceWorkers = workers.map((w) => ({...w, executionPolicy: {cadence_ms: 0}}));
  assert.equal(
    selectPreferredWorker(
      noCadenceWorkers.filter((w) => w.host !== 'tv-dator'),
      {scarceHosts: new Set(['adam-laptop'])},
    ).host,
    'lenovo-laptop',
  );
});

test('selectPreferredWorker respects live CPU thermal headroom and hot-zone deprioritization', () => {
  const mk = (host, cores, cpuSampleMs, cpuC, cadence = 0) => ({
    host, executionPolicy: {cadence_ms: cadence},
    capability: {cores, memKiB: 16_000_000, cpuSampleMs},
    thermal: cpuC === null ? null : {observations: {cpu: {millidegrees: cpuC * 1000}}},
  });
  // High-headroom jobs (model-contracts, golden-guards, movielens) prefer cool host (<=48C) over warm/moderate host
  assert.equal(
    selectPreferredWorker(
      [mk('tv-dator', 12, 229, 61), mk('adams-gamla', 4, 401, 38)],
      {preferHighHeadroom: true},
    ).host,
    'adams-gamla',
  );
  assert.equal(
    selectPreferredWorker(
      [mk('tv-dator', 12, 229, 54), mk('adams-gamla', 4, 401, 38)],
      {preferHighHeadroom: true},
    ).host,
    'adams-gamla',
  );
  // Same cool/moderate tier keeps faster host
  assert.equal(
    selectPreferredWorker(
      [mk('tv-dator', 12, 229, 54), mk('adams-gamla', 4, 401, 50)],
      {preferHighHeadroom: true},
    ).host,
    'tv-dator',
  );
  // General commands also prefer cooler thermal tier and keep faster host within the same tier
  assert.equal(
    selectPreferredWorker([mk('tv-dator', 12, 229, 61), mk('adams-gamla', 4, 401, 38)]).host,
    'adams-gamla',
  );
  assert.equal(
    selectPreferredWorker([mk('tv-dator', 12, 229, 56), mk('lenovo-laptop', 8, 430, 58)]).host,
    'tv-dator',
  );
  assert.equal(
    selectPreferredWorker([mk('tv-dator', 12, 229, 69), mk('adams-gamla', 4, 401, 38)]).host,
    'adams-gamla',
  );
  assert.equal(
    selectPreferredWorker([mk('tv-dator', 12, 229, 71), mk('adam-laptop', 8, 1000, 55, 5000)]).host,
    'adam-laptop',
  );
  // Cooler host wins when all candidates are hot
  assert.equal(
    selectPreferredWorker([mk('tv-dator', 12, 229, 73), mk('lenovo-laptop', 8, 430, 69)]).host,
    'lenovo-laptop',
  );
});

test('runStaticAuditsOnFleet forwards attemptId, planDigest, and ledger env across serial and wave dispatches', async (t) => {
  withMockLabInventory(t);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-static-ledger-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const ledgerPath = path.join(tmpDir, 'ledger.ndjson');
  const attemptId = '12121212-1212-4121-8121-121212121212';
  const headSha = resolveCommitSha(ROOT, 'HEAD');
  const headTree = resolveTreeSha(ROOT, headSha);
  const expectations = {owedStaticLeaves: ['steering:check', 'audit:docs']};
  createFleetAccountingLedger({
    attemptId, head: headSha, tree: headTree, base: headSha, planDigest: PLAN_DIGEST_HEX,
    allowedHosts: ['adam-laptop'], expectations, outputPath: ledgerPath,
  });
  let jobSeq = 0;
  const hostSpecs = [
    ['adam-laptop', '27cbcac1-581d-4935-95a3-2a9475a105ca', 'peter@192.168.86.47'],
  ];
  const staticPrep = {
    id: '11111111-1111-4111-8111-111111111119', status: 0,
    log: PREP_MARKER + JSON.stringify({
      ok: true, warmHit: true, installCount: 0, bytesTransferred: 0, baseKey: 'k',
      baseDir: '/tmp/b', repoPath: '/tmp/b/repo', legacyRepoPath: '/tmp/l', depsPath: '/tmp/d',
      depsMode: DEPS_MODE.VERIFIED_RO_BIND, baseSha: headSha, baseTree: headTree,
      lockGraphSha256: '3d73543112f25028523faccac188918edc166ebfe74decfe6110456ed5d71fc9',
      nodePath: '/usr/bin/node', nodeVersion: 'v22.23.2', nodeAbi: '127', bootId: 'b',
      ...resolveControllerToolDigests(), freeBytes: 1e9, cores: 8, memKiB: 16e6,
      cpuSampleMs: 500, [PRIVATE_TMP_CAPABILITY]: true, dockerReachable: false,
      thermal: {source: 'measured', cpuCelsius: 45, overheated: false},
      depsCheck: {ok: true}, tools: {git: true},
    }),
  };
  const {results} = await runStaticAuditsOnFleet({
    root: ROOT,
    env: {
      ...FLEET_ENV, LAGRANGE_CHECK_BASE: headSha,
      [FLEET_ACCOUNTING_PATH_ENV]: ledgerPath, [FLEET_ATTEMPT_ID_ENV]: attemptId,
      [FLEET_PLAN_DIGEST_ENV]: PLAN_DIGEST_HEX,
    },
    owed: ['steering:check', 'audit:docs'],
    serialFirstScripts: ['steering:check'],
    heavyTasks: [],
    regularTasks: [{parentIndex: 1, subIndex: 0, scriptName: 'audit:docs', extraArguments: []}],
    taskCounts: [1, 1],
    log: () => {},
    call: async (req) => {
      if (req.op === 'occupancy') return makeObservedReply(hostSpecs);
      if (req.argv.join(' ').includes(PREP_MARKER)) return staticPrep;
      jobSeq += 1;
      const cmdId = jobSeq === 1 ? 'steering:check' : '1:0:audit:docs';
      return {
        id: `34343434-3434-4343-8343-${String(jobSeq).padStart(12, '0')}`, status: 0,
        log: JOB_MARKER + JSON.stringify({
          ok: true, exitCode: 0, trackedMutationDetected: false,
          results: [{id: cmdId, exitCode: 0, stdout: 'OK\n', stderr: ''}], artifacts: [],
        }),
        result: {
          state: 'COMPLETE', execution_scope_closed: true, lease_released: true,
          intentDigest: INTENT_HEX,
        },
      };
    },
  });
  assert.equal(results.length, 2);
  const check = verifyFleetAccounting({
    ledgerPath, expectedHead: headSha, expectedTree: headTree, expectedBase: headSha,
    expectedAttemptId: attemptId, expectedPlanDigest: PLAN_DIGEST_HEX,
    allowedHosts: ['adam-laptop'], expectations,
  });
  assert.equal(check.ok, true, check.problems.join('; '));

  // Verify owner-debt-report-inputs with --refresh-import-graph-only relays only import graph
  let capturedArgv = [];
  const ownerDebtRes = await runManifestCommandOnFleet({
    root: ROOT,
    env: {...FLEET_ENV, LAGRANGE_CHECK_BASE: headSha},
    command: {
      id: 'owner-debt-report-inputs', executable: 'node', timeoutMs: 60000,
      argv: [
        'scripts/generate-global-owner-debt-inventory.js', '--refresh',
        '--refresh-import-graph-only', '--output',
        'test-output/analysis/owner-debt-live-inventory.json',
      ],
    },
    call: async (req) => {
      if (req.op === 'occupancy') return makeObservedReply(hostSpecs);
      if (req.argv.join(' ').includes(PREP_MARKER)) return staticPrep;
      capturedArgv = req.argv;
      return {
        id: '56565656-5656-4656-8656-000000000001', status: 0,
        log: JOB_MARKER + JSON.stringify({
          ok: true, exitCode: 0, trackedMutationDetected: false,
          results: [{id: 'owner-debt-report-inputs', exitCode: 0, stdout: '{}\n', stderr: ''}],
          artifacts: [],
        }),
        result: {
          state: 'COMPLETE', execution_scope_closed: true, lease_released: true,
          intentDigest: INTENT_HEX,
        },
      };
    },
  });
  const gzArg = capturedArgv.find((arg) => typeof arg === 'string' && arg.startsWith('H4sI'));
  assert.ok(gzArg);
  const specJson = JSON.parse(zlib.gunzipSync(Buffer.from(gzArg, 'base64')).toString('utf8'));
  assert.deepEqual(
    specJson.relayArtifacts,
    ['test-output/analysis/global-owner-debt-import-graph.json'],
  );
  assert.equal(ownerDebtRes.status, 1);
});
