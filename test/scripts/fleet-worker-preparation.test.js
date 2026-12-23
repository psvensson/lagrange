// Qualification tests for Harnessd native contract, read-only occupancy,
// split repo/deps preparation, strict verify-deps, offline drift refusal,
// pinned tool digests, honest sandbox capabilities, 5-way failure handling,
// host slot cadence, manifest preflight, and tamper-evident accounting.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import zlib from 'node:zlib';

import {ALLOY_LINUX_BIN_SHA256} from '../../scripts/check-alloy-models.js';
import {MOVIELENS_DATASET} from '../../scripts/checks/test-resource-classification-constants.js';
import {
  isFleetSupportedManifestCommand, preflightFleetManifest,
} from '../../scripts/checks/acceptance-proof-manifest-runner.js';
import {ensureJar} from '../../scripts/model-tlc.js';
import {TLA_NO_DOWNLOAD_ENV, TLA_TOOLS_JAR_SHA256} from '../../scripts/model-tlc-constants.js';
import {
  FLEET_ACCOUNTING_ENV, FLEET_ACCOUNTING_SCHEMA, FLEET_EXPECTATIONS_ENV, FLEET_PLAN_DIGEST_ENV,
  createFleetAccountingLedger, readFleetAccountingLedger, recordToEnvLedger, sha256Hex,
  verifyFleetAccounting,
} from '../../scripts/lab/fleet-accounting.js';
import {
  isVerifiedProvenBusyNonStart, reobserveFreeEligiblePeer, runFleetJobWithBusyReroute,
} from '../../scripts/lab/fleet-busy-reroute.js';
import {
  partitionRegularAudits, runManifestCommandOnFleet, runStaticAuditsOnFleet,
} from '../../scripts/lab/fleet-gate-dispatch.js';
import {
  DOCKER_UNAVAILABLE_REASON, EXCLUDED_FLEET_HOSTS, FLEET_ATTEMPT_ID_ENV,
  FLEET_FORBIDDEN_AMBIENT_ENVS, FLEET_PRIORITY_HOSTS, FLEET_REFUSAL_CODE,
  FLEET_SESSION_CACHE_ENV, FleetOnlyRefusalError, HARNESSD_LIMITS, PLACEMENT_ENV,
  PLACEMENT_MODE, PRIVATE_TMP_CAPABILITY, allowUnmeasurableWorkers, compareHostPriority,
  findForbiddenFleetAmbientEnvs, formatOutstandingObligations, hostPriorityRank,
  isFleetOnlyMode, resolvePlacementMode, validateNativeRequestBounds,
} from '../../scripts/lab/fleet-policy.js';
import {
  MAX_BUSY_QUEUE_WAIT_MS, MAX_BUSY_RETRIES_PER_TASK, NATIVE_FAILURE_CLASS, OBSERVE_SCOPE,
  classifyNativeFailure, extractNativeErrorEnvelope, loadNativeWorkContract,
  resetHostSlotsForTest, withPhysicalHostSlot,
} from '../../scripts/lab/fleet-native-contract.js';
import {
  DEPS_MODE, PREP_MARKER, PREP_OUTCOME, buildBaseKey, lockfileGraphDigest,
  prepareFleetSessionCached, prepareFleetWorkers, prepareWorkerBase,
  resolveControllerToolDigests, resolveFleetRequirement, resolveTreeSha,
  selectLiveMeasuredTargets, verifyInstalledDeps,
} from '../../scripts/lab/worker-preparation.js';
import {
  JOB_MARKER, buildIncrementalBundle, pickAlternativeWorkerAfterBusy, runFleetJob,
  runFleetJobWave, selectEligibleWorkers, withHostLease, workerMatchesRequirements,
} from '../../scripts/lab/fleet-job-runner.js';
import {
  cancelNativeRequest, discoverNative, isolatedCommand, nativeStatus, observeNativeFleet,
  reconcileNativeRequest,
} from '../../scripts/lab/harnessd.js';
import {
  fleetMachineFitsCost, machineFitsCost, planFleetShards,
} from '../../scripts/lab/placement-batches.js';

const ROOT = process.cwd();
const HEAD_SHA = '2d19c0f90c3729f7376bee5bc6f4a4542b206a3e';
const BASE_SHA = '5bd4863579a795d331e3f0fb80a30c8df14ba832';
const HEAD_TREE = '4dca967eae58c202f4d38deed00f869297de6faa';
const REQ_UUID_1 = 'aaaaaaaa-1111-4111-8111-111111111111';
const REQ_UUID_2 = 'bbbbbbbb-2222-4222-8222-222222222222';
const REQ_UUID_3 = 'cccccccc-3333-4333-8333-333333333333';
const CTRL_GEN = 'ecf9288d-8542-4a8e-b42a-d62b3609c233';
const WORKER_GEN = '27cbcac1-581d-4935-95a3-2a9475a105ca';
const WORKER_GEN_2 = '3f99824d-7a86-4729-962b-ae548c4627af';
const INTENT_HEX = 'a'.repeat(64);
const ARTIFACT_HEX = 'b'.repeat(64);
const LOCK_HEX = 'c'.repeat(64);
const LOCK_HEX_DRIFT = 'd'.repeat(64);

const makeTarget = (host, endpoint = `peter@${host}`, worker = WORKER_GEN) => ({
  host, worker, generation: CTRL_GEN, endpoint,
});

const makeObservedHost = (host, overrides = {}) => ({
  host, worker: WORKER_GEN, workerGeneration: WORKER_GEN, generation: CTRL_GEN,
  endpoint: `peter@${host}`, state: 'READY', target: null, workerState: 'READY',
  generationMatch: true, eligible: true, capabilities: ['command', 'process-cluster'],
  executionPolicy: {mode: 'sensor-required', cadence_ms: 0, max_concurrency: 1},
  thermal: {outcome: 'READY', cpuCelsius: 44}, thermalReason: null,
  occupancy: {advisory: true, state: 'FREE', reason: null},
  ...overrides,
});

function makePrepMarker(overrides = {}) {
  const d = resolveControllerToolDigests();
  return PREP_MARKER + JSON.stringify({
    ok: true, warmHit: false, installCount: 0, bytesTransferred: 0,
    baseKey: '5bd4863579a7-3d73543112f2-n22',
    baseDir: '/home/peter/.cache/lagrange-fleet-base/repos/5bd4863579a7-tree',
    repoPath: '/home/peter/.cache/lagrange-fleet-base/repos/5bd4863579a7-tree/repo',
    legacyRepoPath: '/home/peter/projects/lagrange',
    depsPath: '/home/peter/projects/lagrange/node_modules',
    predecessorDepsPath: '/home/peter/projects/lagrange/node_modules',
    depsMode: DEPS_MODE.VERIFIED_RO_BIND, baseSha: BASE_SHA,
    baseTree: resolveTreeSha(ROOT, BASE_SHA), lockGraphSha256: LOCK_HEX,
    baseLockGraphSha256: LOCK_HEX, nodePath: '/home/peter/.nvm/versions/node/v22.23.2/bin/node',
    nodeVersion: 'v22.23.2', nodeAbi: '127', bootId: 'boot-adam-1',
    movielensSha256: d.movielensSha256, tlaJarSha256: d.tlaToolsJarSha256,
    tlaToolsJarSha256: d.tlaToolsJarSha256, alloyBinSha256: d.alloyBinSha256,
    freeBytes: 8_000_000_000, cores: 8, memKiB: 16_000_000, cpuSampleMs: 500,
    usernsAvailable: true, pidnsAvailable: true, netnsAvailable: true,
    roBindAvailable: true, privateTmpOwnership: true,
    thermal: {source: 'measured', cpuCelsius: 44, nvmeCompositeCelsius: 25, overheated: false},
    depsCheck: {ok: true, checked: 500, abi: '127', node: 'v22.23.2'},
    tools: {
      'git': true, 'docker': true, 'helm': true, 'wasm-tools': true,
      'psql': true, 'java': true, 'rg': true, 'jq': true,
    },
    ...overrides,
  });
}

const makeJobReply = ({id, ok, cmdId, trackedMutationDetected = false, leaseReleased = true}) => ({
  id, status: ok ? 0 : 1,
  log: JOB_MARKER + JSON.stringify({
    ok, exitCode: ok ? 0 : 1, trackedMutationDetected,
    results: [{id: cmdId, exitCode: 0, stdout: '', stderr: ''}], artifacts: [],
  }),
  result: {
    state: ok ? 'COMPLETE' : 'FAILED', execution_scope_closed: true,
    lease_released: leaseReleased, intentDigest: INTENT_HEX,
  },
});

async function loadTestContract() {
  const installed = path.join(
    os.homedir(), '.local/share/harnessd/native-work-v1/src/native-lab-work.js',
  );
  if (fs.existsSync(installed)) return loadNativeWorkContract();
  return {
    NATIVE_ERROR_PREFIX: 'HARNESSD_ERROR_JSON ', NATIVE_ERROR_SCHEMA: 'harnessd-native-error/v1',
    parseNativeErrorEnvelope: (text) => {
      const lines = String(text || '').split(/\r?\n/u)
        .filter((l) => l.startsWith('HARNESSD_ERROR_JSON '));
      return lines.length === 1 ? JSON.parse(lines[0].slice(20)) : null;
    },
    verifyNativeBusyOutcome: (env, term) => Boolean(
      env?.code === 'NATIVE_HOST_BUSY' && env.state === 'BUSY' && env.retryable === true &&
      env.terminalRetained === true && term?.state === 'BUSY' &&
      term.job_id === env.requestId && term.intentDigest === env.intentDigest &&
      term.execution_scope_closed === true && term.workload_started === false &&
      term.lease_released === true,
    ),
    isObservedHostEligible: (h, ep, caps) =>
      h?.state === 'READY' && h.worker_state === 'READY' && h.generation_match === true &&
      h.eligible === true && Boolean(ep) && Array.isArray(caps) && caps.includes('command'),
  };
}

const makeBusyEnvelope = (overrides = {}) => ({
  schema: 'harnessd-native-error/v1', code: 'NATIVE_HOST_BUSY', state: 'BUSY',
  reason: 'PHYSICAL_LOCK_BUSY', retryable: true, action: 'REPLAN_OR_WAIT',
  host: 'adam-laptop', generation: CTRL_GEN, worker: WORKER_GEN,
  requestId: REQ_UUID_1, intentDigest: INTENT_HEX, execution_scope_closed: true,
  workload_started: false, source_execution_started: false, lease_acquired: false,
  lease_released: true, host_lock_free_guaranteed: false,
  clientAborted: false, deadlineExceeded: false, terminalRetained: true,
  ...overrides,
});

const makeBusyTerminal = (overrides = {}) => ({
  job_id: REQ_UUID_1, requestId: REQ_UUID_1, host: 'adam-laptop', generation: WORKER_GEN,
  intentDigest: INTENT_HEX, state: 'BUSY', reason: 'PHYSICAL_LOCK_BUSY', retryable: true,
  cancelRequested: false, execution_scope_closed: true, workload_started: false,
  source_execution_started: false, lease_acquired: false, lease_released: true,
  host_lock_free_guaranteed: false, exit_code: null, outcome_known: true,
  ...overrides,
});

test('fleet-policy resolves modes, enforces bounds, forbids ambient envs, and prioritizes hosts', () => {
  assert.equal(resolvePlacementMode({}), PLACEMENT_MODE.AUTO);
  assert.equal(resolvePlacementMode({[PLACEMENT_ENV]: 'local'}), PLACEMENT_MODE.LOCAL);
  assert.equal(resolvePlacementMode({[PLACEMENT_ENV]: 'fleet'}), PLACEMENT_MODE.FLEET);
  assert.equal(resolvePlacementMode({[PLACEMENT_ENV]: 'fleet-only'}), PLACEMENT_MODE.FLEET);
  assert.equal(isFleetOnlyMode({[PLACEMENT_ENV]: 'fleet'}), true);
  assert.equal(isFleetOnlyMode({[PLACEMENT_ENV]: 'auto'}), false);
  assert.equal(allowUnmeasurableWorkers({}), false);
  assert.equal(allowUnmeasurableWorkers({LAGRANGE_FLEET_ALLOW_UNMEASURABLE: '1'}), true);
  assert.ok(EXCLUDED_FLEET_HOSTS.includes('local-workstation'));
  assert.equal(PRIVATE_TMP_CAPABILITY, 'privateTmpOwnership');
  assert.equal(DOCKER_UNAVAILABLE_REASON, 'native-sandbox-no-docker-socket');
  assert.equal(FLEET_SESSION_CACHE_ENV, 'LAGRANGE_FLEET_SESSION_CACHE_PATH');
  assert.deepEqual(findForbiddenFleetAmbientEnvs({}), []);
  const ambient = Object.fromEntries(FLEET_FORBIDDEN_AMBIENT_ENVS.map((k) => [k, '1']));
  assert.deepEqual(findForbiddenFleetAmbientEnvs(ambient), [...FLEET_FORBIDDEN_AMBIENT_ENVS]);
  assert.throws(
    () => resolvePlacementMode({[PLACEMENT_ENV]: 'hybrid-invalid'}),
    (e) => e instanceof FleetOnlyRefusalError &&
      e.code === FLEET_REFUSAL_CODE.INVALID_PLACEMENT_MODE,
  );
  assert.deepEqual(
    ['lenovo-laptop', 'adams-gamla', 'tv-dator', 'adam-laptop'].sort(compareHostPriority),
    [...FLEET_PRIORITY_HOSTS],
  );
  assert.equal(hostPriorityRank('adam-laptop'), 0);
  assert.ok(hostPriorityRank('unknown-host') >= FLEET_PRIORITY_HOSTS.length);
  const bOk = validateNativeRequestBounds({argv: ['/bin/sh', '-c', 'true'], bundleBytes: 1024});
  assert.equal(bOk.ok, true);
  assert.match(validateNativeRequestBounds({
    argv: ['/bin/sh'], bundleBytes: HARNESSD_LIMITS.MAX_BUNDLE_BYTES + 1,
  }).reasons[0], /fleet-bundle-exceeds-native-limit/u);
  assert.equal(validateNativeRequestBounds({
    argv: ['/bin/sh', 'x'.repeat(HARNESSD_LIMITS.MAX_ARG_BYTES + 1)], bundleBytes: 0,
  }).ok, false);
  assert.equal(validateNativeRequestBounds({argv: ['bad\0arg'], bundleBytes: 0}).ok, false);
  assert.equal(validateNativeRequestBounds({
    argv: Array.from({length: 20}, () => 'a'.repeat(60000)), bundleBytes: 0,
  }).ok, false);
  const text = formatOutstandingObligations(
    new FleetOnlyRefusalError(FLEET_REFUSAL_CODE.HOST_LOST_NO_PEER, 'adam-laptop lost', {
      outstanding: ['test/a.test.js', {file: 'test/b.test.js', reason: 'avoided by peers'}],
    }),
  );
  assert.match(text, /fleet-host-lost-no-peer/u);
  assert.match(text, /test\/b\.test\.js \(avoided by peers\)/u);
});

test('worker-preparation handles coalescing, true HEAD-vs-base lock drift, offline failure, and honest capabilities', async () => {
  const requirement = {
    lockGraphSha256: LOCK_HEX, nodeMinimum: '22.20.0', nodeRange: '>=22.20.0 <23.0.0',
  };
  const target = makeTarget('adam-laptop');
  let callCount = 0;

  const coldCall = async (req) => {
    assert.equal(req.op, 'run');
    callCount += 1;
    await new Promise((r) => setTimeout(r, 15));
    return {
      id: REQ_UUID_1, status: 0,
      log: makePrepMarker({warmHit: false, installCount: 0, depsMode: DEPS_MODE.VERIFIED_RO_BIND}),
      result: {state: 'COMPLETE', execution_scope_closed: true, intentDigest: INTENT_HEX},
    };
  };
  const [c1, c2] = await Promise.all([
    prepareWorkerBase({target, root: ROOT, baseSha: BASE_SHA, requirement, call: coldCall}),
    prepareWorkerBase({target, root: ROOT, baseSha: BASE_SHA, requirement, call: coldCall}),
  ]);
  assert.equal(callCount, 1);
  assert.equal(c1.ok, true);
  assert.equal(c1.outcome, PREP_OUTCOME.PREPARED_REUSE);
  assert.equal(c1.capability.dockerReachable, false);
  assert.equal(c1.capability.dockerUnavailableReason, DOCKER_UNAVAILABLE_REASON);
  assert.equal(c1.capability[PRIVATE_TMP_CAPABILITY], true);
  assert.equal(c2.requestId, c1.requestId);

  let driftArgv = null;
  const driftRes = await prepareWorkerBase({
    target, root: ROOT, baseSha: BASE_SHA,
    requirement: {...requirement, lockGraphSha256: LOCK_HEX_DRIFT},
    baseRequirement: requirement,
    targetPackageJson: '{"name":"lagrange","engines":{"node":">=22.20.0 <23.0.0"}}',
    targetPackageLockJson: JSON.stringify({
      name: 'lagrange', lockfileVersion: 3, packages: {'': {name: 'lagrange'}},
    }),
    call: async (req) => {
      driftArgv = req.argv;
      return {
        id: REQ_UUID_2, status: 0,
        log: makePrepMarker({
          warmHit: false, installCount: 1, depsMode: DEPS_MODE.ISOLATED_OFFLINE_INSTALL,
          lockGraphSha256: LOCK_HEX_DRIFT, baseLockGraphSha256: LOCK_HEX,
          depsPath: `/cache/deps/${LOCK_HEX_DRIFT}-n22-abi127/node_modules`,
          predecessorDepsPath: `/cache/deps/${LOCK_HEX}-n22-abi127/node_modules`,
        }),
        result: {state: 'COMPLETE', execution_scope_closed: true},
      };
    },
  });
  assert.equal(driftRes.ok, true);
  assert.equal(driftRes.outcome, PREP_OUTCOME.PREPARED_OFFLINE_INSTALL);
  assert.notEqual(driftRes.depsPath, driftRes.predecessorDepsPath);
  assert.equal(validateNativeRequestBounds({argv: driftArgv, bundleBytes: 0}).ok, true);
  assert.ok(!/npm ci[^\n]*\|\|\s*true/u.test(driftArgv[2]));
  assert.ok(driftArgv.includes(LOCK_HEX_DRIFT) && driftArgv.includes(LOCK_HEX));

  const dualMount = isolatedCommand({
    readOnlyDepsPath: driftRes.depsPath,
    readOnlyPredecessorDepsPath: driftRes.predecessorDepsPath,
  }).join(' ');
  assert.match(dualMount, /mount -t tmpfs -o mode=700,size=4G tmpfs \/tmp/u);
  assert.match(dualMount, /TMPDIR=\/tmp/u);
  assert.match(dualMount, /\/var\/tmp\/deps-ro\/node_modules/u);
  assert.match(dualMount, /\/var\/tmp\/pred-deps-ro\/node_modules/u);

  const driftMissing = await prepareWorkerBase({
    target, root: ROOT, baseSha: BASE_SHA, requirement, forceOfflineDrift: true,
    call: async () => ({
      id: REQ_UUID_2, status: 1,
      log: PREP_MARKER + JSON.stringify({
        ok: false, code: FLEET_REFUSAL_CODE.OFFLINE_DEPS_MISSING,
        detail: 'isolated offline npm ci failed (exit 1)', exitCode: 1,
        stderrTail: 'npm ERR! code ENOTCACHED',
      }),
    }),
  });
  assert.equal(driftMissing.ok, false);
  assert.equal(driftMissing.code, FLEET_REFUSAL_CODE.OFFLINE_DEPS_MISSING);
  assert.equal(driftMissing.exitCode, 1);
  assert.match(driftMissing.stderrTail, /ENOTCACHED/u);

  let dispatched = false;
  const oversize = await prepareWorkerBase({
    target, root: ROOT, baseSha: BASE_SHA, requirement,
    bundleBuffer: Buffer.alloc(HARNESSD_LIMITS.MAX_BUNDLE_BYTES + 100),
    call: async () => {
      dispatched = true; return {status: 0, log: ''};
    },
  });
  assert.equal(oversize.ok, false);
  assert.equal(dispatched, false);
  assert.equal(oversize.code, FLEET_REFUSAL_CODE.REQUEST_BOUNDS_EXCEEDED);

  const seenOps = [];
  const unresolved = await prepareWorkerBase({
    target, root: ROOT, baseSha: BASE_SHA, requirement,
    call: async (req) => {
      seenOps.push(req.op);
      if (req.op === 'run') throw new Error(`NATIVE_COOLING_UNRESOLVED for ${REQ_UUID_1}`);
      return {
        job_id: REQ_UUID_1, host: 'adam-laptop', state: 'UNCERTAIN',
        reason: 'ORIGINAL_LAUNCH_UNSETTLED', execution_scope_closed: false,
      };
    },
  });
  assert.equal(unresolved.ok, false);
  assert.deepEqual(seenOps, ['run', 'status']);
  assert.equal(unresolved.failureClass, NATIVE_FAILURE_CLASS.UNCERTAIN);
  assert.equal(unresolved.reconciliation.executionScopeClosed, false);
});

test('strict verifyInstalledDeps and lockfileGraphDigest reject integrity/extra/Node/ABI/addon defects', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-verify-deps-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const wantLockPath = path.join(dir, 'package-lock.json');
  const depsDir = path.join(dir, 'node_modules');
  fs.mkdirSync(path.join(depsDir, 'better-sqlite3'), {recursive: true});
  const baseWant = {
    name: 'fixture', version: '1.0.0', lockfileVersion: 3,
    packages: {
      '': {name: 'fixture', version: '1.0.0'},
      'node_modules/better-sqlite3': {version: '11.0.0', integrity: 'sha512-aaa=='},
      'node_modules/pkg-a': {version: '2.0.0', integrity: 'sha512-bbb=='},
    },
  };
  const writeInst = (doc) => fs.writeFileSync(
    path.join(depsDir, '.package-lock.json'), JSON.stringify(doc),
  );
  fs.writeFileSync(wantLockPath, JSON.stringify(baseWant));
  writeInst(baseWant);
  fs.writeFileSync(
    path.join(depsDir, 'better-sqlite3/package.json'), JSON.stringify({version: '11.0.0'}),
  );
  const goodAddon = () => class FakeDb {
    prepare() {
      return {get: () => ({ok: 1})};
    }
    close() {}
  };
  assert.equal(verifyInstalledDeps({
    wantLockPath, depsDir, nodeVersion: 'v22.22.0', nodeRange: '>=22.20.0 <23.0.0',
    expectedAbi: '127', currentAbi: '127', loadAddon: goodAddon,
  }).ok, true);

  const bumped = structuredClone(baseWant);
  bumped.version = '9.9.9';
  bumped.packages[''].version = '9.9.9';
  assert.equal(
    lockfileGraphDigest(JSON.stringify(baseWant), sha256Hex),
    lockfileGraphDigest(JSON.stringify(bumped), sha256Hex),
  );
  assert.equal(lockfileGraphDigest('{"packages":{"":{},"a":{"n":1.5}}}', sha256Hex), null);
  assert.equal(verifyInstalledDeps({
    wantLockPath, depsDir, expectedAbi: '127', currentAbi: '115', loadAddon: goodAddon,
  }).reason, 'node-abi-mismatch');
  assert.equal(verifyInstalledDeps({
    wantLockPath, depsDir, nodeVersion: 'v20.11.0', nodeRange: '>=22.20.0 <23.0.0',
    loadAddon: goodAddon,
  }).reason, 'node-version-incompatible');

  const missingInt = structuredClone(baseWant);
  delete missingInt.packages['node_modules/pkg-a'].integrity;
  writeInst(missingInt);
  assert.match(
    verifyInstalledDeps({wantLockPath, depsDir, loadAddon: goodAddon}).sample.join(','),
    /integrity-missing:node_modules\/pkg-a/u,
  );
  const badInt = structuredClone(baseWant);
  badInt.packages['node_modules/pkg-a'].integrity = 'sha512-TAMPERED==';
  writeInst(badInt);
  assert.match(
    verifyInstalledDeps({wantLockPath, depsDir, loadAddon: goodAddon}).sample.join(','),
    /integrity-mismatch:node_modules\/pkg-a/u,
  );
  const extraPkg = structuredClone(baseWant);
  extraPkg.packages['node_modules/rogue'] = {version: '1.0.0', integrity: 'sha512-ccc=='};
  writeInst(extraPkg);
  assert.match(
    verifyInstalledDeps({wantLockPath, depsDir, loadAddon: goodAddon}).sample.join(','),
    /extra:node_modules\/rogue/u,
  );
  writeInst(baseWant);
  const rAddon = verifyInstalledDeps({
    wantLockPath, depsDir, loadAddon: () => {
      throw new Error('ERR_DLOPEN_FAILED');
    },
  });
  assert.equal(rAddon.ok, false);
  assert.equal(rAddon.reason, 'native-addon-incompatible');
});

test('observeNativeFleet excludes non-measured hosts and prepareFleetSessionCached reuses 0600 session cache', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-sess-cache-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const cachePath = path.join(tmpDir, 'session-cache.json');
  const contract = await loadTestContract();
  let workerGenAdam = WORKER_GEN;
  let occCalls = 0;
  let prepCalls = 0;

  const makeObsReply = () => ({
    generation: CTRL_GEN, advisory: true,
    hosts: [
      makeObservedHost('adam-laptop', {worker: workerGenAdam, workerGeneration: workerGenAdam, endpoint: 'peter@adam'}),
      makeObservedHost('local-workstation', {state: 'QUARANTINED', eligible: false, endpoint: 'peter@localhost'}),
      makeObservedHost('carinas-windows', {
        endpoint: 'peter@carina', thermal: null,
        executionPolicy: {mode: 'operator-paced', cadence_ms: 5000, max_concurrency: 1},
      }),
      makeObservedHost('adams-gamla', {
        endpoint: 'peter@gamla', eligible: false,
        occupancy: {advisory: true, state: 'UNKNOWN', reason: 'WORKER_OBSERVE_UNSUPPORTED'},
      }),
    ],
  });
  const mockCall = async (req) => {
    if (req.op === 'occupancy') {
      occCalls += 1;
      return makeObsReply();
    }
    prepCalls += 1;
    return {
      id: REQ_UUID_1, status: 0,
      log: makePrepMarker({
        warmHit: true, installCount: 0, bytesTransferred: 0,
        lockGraphSha256: resolveFleetRequirement(ROOT, BASE_SHA).lockGraphSha256,
      }),
      result: {state: 'COMPLETE', execution_scope_closed: true},
    };
  };

  const obs = await observeNativeFleet({
    call: mockCall,
    env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET, LAGRANGE_FLEET_ALLOW_UNMEASURABLE: '1'},
    contract,
  });
  const byHost = new Map(obs.hosts.map((h) => [h.host, h]));
  assert.equal(byHost.get('adam-laptop').scope, OBSERVE_SCOPE.MEASURED);
  assert.equal(byHost.get('local-workstation').scope, OBSERVE_SCOPE.EXCLUDED_CONTROLLER);
  assert.equal(byHost.get('carinas-windows').scope, OBSERVE_SCOPE.EXCLUDED_UNMEASURABLE);
  assert.equal(byHost.get('adams-gamla').scope, OBSERVE_SCOPE.EXCLUDED_UNSUPPORTED);

  const state = {
    nodes: {
      'adam-laptop': {ssh: 'peter@adam'}, 'carinas-windows': {ssh: 'peter@carina'},
      'adams-gamla': {ssh: 'peter@gamla'}, 'local-workstation': {ssh: 'peter@localhost'},
    },
  };
  const env = {
    [PLACEMENT_ENV]: PLACEMENT_MODE.FLEET, [FLEET_ATTEMPT_ID_ENV]: REQ_UUID_1,
    [FLEET_SESSION_CACHE_ENV]: cachePath,
  };
  occCalls = 0;
  prepCalls = 0;
  const sessOpts = {
    root: ROOT, sha: BASE_SHA, base: BASE_SHA, env, state, call: mockCall, contract,
  };
  const s1 = await prepareFleetSessionCached(sessOpts);
  assert.equal(occCalls, 1);
  assert.equal(prepCalls, 1);
  assert.equal(s1.workers[0].warmHit, true);
  assert.equal(s1.workers[0].installCount, 0);
  assert.equal(fs.statSync(cachePath).mode & 0o777, 0o600);
  const s2 = await prepareFleetSessionCached(sessOpts);
  assert.equal(occCalls, 2);
  assert.equal(prepCalls, 1);
  assert.equal(s2.sessionCacheHit, true);
  workerGenAdam = WORKER_GEN_2;
  const s3 = await prepareFleetSessionCached(sessOpts);
  assert.equal(occCalls, 3);
  assert.equal(prepCalls, 2);
  assert.equal(s3.sessionCacheHit, false);

  const realReq = resolveFleetRequirement(ROOT, BASE_SHA);
  const key = buildBaseKey({
    baseSha: BASE_SHA, lockGraphSha256: realReq.lockGraphSha256, nodeMajor: '22',
  });
  assert.match(key, /^5bd4863579a7-/u);
  const fleetPrep = await prepareFleetWorkers({
    state, root: ROOT, baseSha: BASE_SHA, requirement: realReq, env, call: mockCall, contract,
  });
  assert.deepEqual(fleetPrep.availableHosts, ['adam-laptop']);
});

test('pinned tool digests, offline model-tlc, and manifest preflight fail before Command 1', async (t) => {
  const digests = resolveControllerToolDigests('/nonexistent/ambient/path');
  assert.equal(digests.tlaToolsJarSha256, TLA_TOOLS_JAR_SHA256);
  assert.equal(digests.tlaJarSha256, TLA_TOOLS_JAR_SHA256);
  assert.equal(digests.alloyBinSha256, ALLOY_LINUX_BIN_SHA256);
  assert.equal(digests.movielensSha256, MOVIELENS_DATASET.sha256);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-tla-offline-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const missingJar = path.join(tmpDir, 'tla2tools.jar');
  await assert.rejects(
    () => ensureJar({jarPath: missingJar, env: {[TLA_NO_DOWNLOAD_ENV]: '1'}}),
    /network download is disabled/u,
  );
  fs.writeFileSync(missingJar, 'corrupt-jar-bytes');
  await assert.rejects(
    () => ensureJar({jarPath: missingJar, env: {[TLA_NO_DOWNLOAD_ENV]: '1'}}),
    /SHA-256 checksum mismatch/u,
  );

  assert.equal(isFleetSupportedManifestCommand('static-analysis-postpush'), true);
  assert.equal(isFleetSupportedManifestCommand('model-contracts'), true);
  assert.equal(isFleetSupportedManifestCommand('unknown-local-command'), false);
  await assert.rejects(
    () => preflightFleetManifest({
      root: ROOT,
      commands: [{id: 'static-analysis-postpush'}, {id: 'unwhitelisted-cmd'}],
      env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET},
    }),
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.LOCAL_FORBIDDEN,
  );

  const badTlaWorker = {
    host: 'lenovo-laptop',
    capability: {
      tools: {java: true, psql: true}, privateTmpOwnership: true,
      movielensSha256: digests.movielensSha256, tlaToolsJarSha256: '0'.repeat(64),
      alloyBinSha256: digests.alloyBinSha256, thermalReading: {overheated: false},
    },
  };
  await assert.rejects(
    () => preflightFleetManifest({
      root: ROOT, commands: [{id: 'static-analysis-postpush'}, {id: 'model-contracts'}],
      env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET},
      session: {workers: [badTlaWorker], controllerToolDigests: digests},
    }),
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.TOOL_MISSING && /tla2tools\.jar/u.test(err.message),
  );
  const adam = {
    host: 'adam-laptop',
    capability: {...badTlaWorker.capability, tlaToolsJarSha256: digests.tlaToolsJarSha256},
  };
  const sel = selectEligibleWorkers(
    [badTlaWorker, adam], {tools: ['java'], requireTlaJar: true, requireAlloy: true}, digests,
  );
  assert.deepEqual(sel.eligible.map((w) => w.host), ['adam-laptop']);
  assert.equal(workerMatchesRequirements(adam, {requireDocker: true}, digests).ok, false);
  const noTmp = {...adam, capability: {...adam.capability, privateTmpOwnership: false}};
  const tmpCheck = workerMatchesRequirements(noTmp, {requirePrivateTmp: true}, digests);
  assert.equal(tmpCheck.ok, false);
});

test('HARNESSD_ERROR_JSON parsing, 5-way classifyNativeFailure, bounded BUSY replanning, and cadence slots', async () => {
  const contract = await loadTestContract();
  await assert.rejects(
    () => loadNativeWorkContract({modulePath: '/nonexistent/native-lab-work.js'}),
    (err) => err instanceof FleetOnlyRefusalError,
  );

  const busyEnv = makeBusyEnvelope();
  const busyTerm = makeBusyTerminal();
  const syntheticErr = Object.assign(new Error('NATIVE_HOST_BUSY'), {
    stderr: 'huge truncated stderr without json',
    errorJsonLines: [`${contract.NATIVE_ERROR_PREFIX}${JSON.stringify(busyEnv)}`],
  });
  const parsedEnv = extractNativeErrorEnvelope(syntheticErr, contract);
  assert.equal(parsedEnv.code, 'NATIVE_HOST_BUSY');
  assert.equal(parsedEnv.requestId, REQ_UUID_1);

  const provenBusy = classifyNativeFailure({envelope: busyEnv, terminal: busyTerm, contract});
  assert.equal(provenBusy.kind, NATIVE_FAILURE_CLASS.PROVEN_BUSY);
  assert.equal(provenBusy.retryable, true);
  assert.equal(provenBusy.busyVerified, true);

  const ac = new AbortController();
  ac.abort();
  const cRes = classifyNativeFailure({
    envelope: busyEnv, terminal: busyTerm, signal: ac.signal, contract,
  });
  assert.equal(cRes.kind, NATIVE_FAILURE_CLASS.CANCELLED);
  const dRes = classifyNativeFailure({
    envelope: busyEnv, terminal: busyTerm, deadlineMs: 1000, nowMs: 1000, contract,
  });
  assert.equal(dRes.kind, NATIVE_FAILURE_CLASS.DEADLINE);
  const coolEnv = makeBusyEnvelope({
    code: 'NATIVE_HOST_COOLING', state: 'COOLING', action: 'WAIT_COOLING_OR_REPLAN',
  });
  const cooling = classifyNativeFailure({
    envelope: coolEnv,
    terminal: makeBusyTerminal({state: 'COOLING', execution_scope_closed: false}),
    contract,
  });
  assert.equal(cooling.kind, NATIVE_FAILURE_CLASS.COOLING);
  assert.equal(cooling.retryable, false);
  const unverified = classifyNativeFailure({
    envelope: busyEnv, terminal: makeBusyTerminal({workload_started: true}), contract,
  });
  assert.equal(unverified.kind, NATIVE_FAILURE_CLASS.UNCERTAIN);
  assert.equal(unverified.retryable, false);
  const missingTerm = classifyNativeFailure({envelope: busyEnv, terminal: null, contract});
  assert.equal(missingTerm.kind, NATIVE_FAILURE_CLASS.UNCERTAIN);

  const st = await nativeStatus(REQ_UUID_1, {call: async () => busyTerm});
  assert.equal(st.job_id, REQ_UUID_1);
  assert.equal(st.cancelRequested, false);
  assert.equal(st.lease_released, true);
  assert.equal((await reconcileNativeRequest(REQ_UUID_1, async () => busyTerm)).reconciled, true);
  assert.equal((await cancelNativeRequest(REQ_UUID_1, async () => ({ok: 1}))).ok, 1);

  assert.equal(MAX_BUSY_RETRIES_PER_TASK, 3);
  assert.equal(MAX_BUSY_QUEUE_WAIT_MS, 60_000);
  const tree = resolveTreeSha(ROOT, BASE_SHA);
  const mkW = (host, gen) => ({
    host, target: makeTarget(host, `peter@${host}`, gen), baseSha: BASE_SHA,
    repoPath: '/tmp/repo', depsPath: '/tmp/deps',
    capability: {
      bootId: `b-${host}`, nodeVersion: 'v22.23.2', cpuSampleMs: 500,
      repo: {lockGraphSha256: LOCK_HEX},
    },
  });
  const workers = [mkW('adam-laptop', WORKER_GEN), mkW('lenovo-laptop', WORKER_GEN_2)];
  const busyTried = [];
  const waveBusy = await runFleetJobWave({
    workers, tasks: [{id: 't-busy', commands: [{id: 'c', executable: 'node', argv: ['-e', '0']}]}],
    root: ROOT, sha: BASE_SHA, tree, base: BASE_SHA, contract,
    call: async (req) => {
      if (req.op === 'occupancy') {
        const lenovoObs = makeObservedHost('lenovo-laptop', {
          worker: WORKER_GEN_2, workerGeneration: WORKER_GEN_2,
        });
        return {
          generation: CTRL_GEN, advisory: true,
          hosts: [
            makeObservedHost('adam-laptop', {occupancy: {advisory: true, state: 'BUSY', reason: 'locked'}}),
            lenovoObs,
          ],
        };
      }
      if (req.op === 'status') return makeBusyTerminal({host: 'adam-laptop'});
      busyTried.push(req.target.host);
      if (req.target.host === 'adam-laptop') throw syntheticErr;
      return makeJobReply({id: REQ_UUID_2, ok: true, cmdId: 'c'});
    },
  });
  assert.equal(waveBusy.ok, true);
  assert.deepEqual(busyTried, ['adam-laptop', 'lenovo-laptop']);

  const coolingTried = [];
  const waveCool = await runFleetJobWave({
    workers, tasks: [{id: 't-cool', commands: [{id: 'c', executable: 'node', argv: ['-e', '0']}]}],
    root: ROOT, sha: BASE_SHA, tree, base: BASE_SHA, contract,
    call: async (req) => {
      if (req.op === 'status') return makeBusyTerminal({state: 'COOLING', execution_scope_closed: false});
      coolingTried.push(req.target.host);
      throw Object.assign(new Error('NATIVE_HOST_COOLING'), {
        errorJsonLines: [`${contract.NATIVE_ERROR_PREFIX}${JSON.stringify(coolEnv)}`],
      });
    },
  });
  assert.equal(waveCool.ok, false);
  assert.deepEqual(coolingTried, ['adam-laptop']);
  assert.equal(waveCool.resultsByTaskId.get('t-cool').failureClass, NATIVE_FAILURE_CLASS.COOLING);

  resetHostSlotsForTest();
  const order = [];
  const zeroSleeps = [];
  const zeroOpts = {cadenceMs: 0, sleepFn: (ms) => zeroSleeps.push(ms)};
  await Promise.all([
    withPhysicalHostSlot('tv-dator', zeroOpts, async () => {
      order.push('1-start');
      await new Promise((r) => setTimeout(r, 15));
      order.push('1-end');
    }),
    withHostLease('tv-dator', async () => {
      order.push('2-start');
      order.push('2-end');
    }),
  ]);
  assert.deepEqual(order, ['1-start', '1-end', '2-start', '2-end']);
  assert.deepEqual(zeroSleeps, []);

  let fakeNow = 10_000;
  const cadenceSleeps = [];
  const slotOpts = {
    cadenceMs: 5000, nowFn: () => fakeNow, sleepFn: async (ms) => cadenceSleeps.push(ms),
  };
  await withPhysicalHostSlot('adam-laptop', slotOpts, async () => {});
  fakeNow += 2000;
  await withPhysicalHostSlot('adam-laptop', slotOpts, async () => {});
  fakeNow += 6000;
  await withPhysicalHostSlot('adam-laptop', slotOpts, async () => {});
  assert.deepEqual(cadenceSleeps, [3000]);
  resetHostSlotsForTest();

  const bundle = buildIncrementalBundle({root: ROOT, sha: HEAD_SHA, baseSha: BASE_SHA});
  assert.ok(bundle.length > 0 && bundle.length < HARNESSD_LIMITS.MAX_BUNDLE_BYTES);
  assert.equal(buildIncrementalBundle({root: ROOT, sha: BASE_SHA, baseSha: BASE_SHA}).length, 0);
});

test('fleet-accounting binds invocations and runFleetJob fails closed on tracked mutation or unclosed lease', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-acct-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const ledgerPath = path.join(tmpDir, 'ledger.ndjson');
  const planDigest = 'e'.repeat(64);
  const expectations = {
    invocations: [{
      invocationId: 'static:lint', stage: 'static', commands: ['lint'],
      requiredArtifacts: ['test-output/analysis/file-size-src-test.json'],
    }],
  };
  const handle = createFleetAccountingLedger({
    attemptId: REQ_UUID_1, head: HEAD_SHA, tree: HEAD_TREE, base: BASE_SHA,
    planDigest, allowedHosts: ['adam-laptop', 'lenovo-laptop'], expectations,
    outputPath: ledgerPath,
  });
  assert.equal(handle.ledger.header.schema, FLEET_ACCOUNTING_SCHEMA);
  const validEntry = {
    stage: 'static', invocationId: 'static:lint',
    commands: [{id: 'lint', executable: 'eslint', argv: [], exitCode: 0}],
    argv: ['eslint'], lockGraphSha256: LOCK_HEX, host: 'adam-laptop',
    controllerGeneration: CTRL_GEN, workerGeneration: WORKER_GEN, bootId: 'boot-adam-1',
    requestId: REQ_UUID_1, intentDigest: INTENT_HEX, terminalState: 'COMPLETE',
    executionScopeClosed: true, leaseReleased: true, workloadStarted: true, exitCode: 0,
    artifactDigests: {'test-output/analysis/file-size-src-test.json': ARTIFACT_HEX},
    cleanupVerified: true, trackedMutationDetected: false,
  };
  handle.recordInvocation(validEntry);
  const verifyBase = {
    ledgerPath, expectedHead: HEAD_SHA, expectedTree: HEAD_TREE, expectedBase: BASE_SHA,
    expectedAttemptId: REQ_UUID_1, expectedPlanDigest: planDigest,
    expectedLockGraphSha256: LOCK_HEX, allowedHosts: ['adam-laptop', 'lenovo-laptop'],
    expectations,
  };
  const okCheck = verifyFleetAccounting(verifyBase);
  assert.equal(okCheck.ok, true, okCheck.problems.join('; '));
  assert.equal(verifyFleetAccounting({...verifyBase, priorRequestIds: [REQ_UUID_1]}).ok, false);
  const tampered = readFleetAccountingLedger(ledgerPath);
  tampered.entries[1].host = 'lenovo-laptop';
  const badCheck = verifyFleetAccounting({...verifyBase, ledgerPath: null, ledger: tampered});
  assert.equal(badCheck.ok, false);

  const prevEnv = {
    LAGRANGE_FLEET_ACCOUNTING_PATH: process.env.LAGRANGE_FLEET_ACCOUNTING_PATH,
    LAGRANGE_FLEET_ATTEMPT_ID: process.env.LAGRANGE_FLEET_ATTEMPT_ID,
    LAGRANGE_FLEET_PLAN_DIGEST: process.env.LAGRANGE_FLEET_PLAN_DIGEST,
  };
  Object.assign(process.env, {
    LAGRANGE_FLEET_ACCOUNTING_PATH: ledgerPath,
    LAGRANGE_FLEET_ATTEMPT_ID: REQ_UUID_1,
    LAGRANGE_FLEET_PLAN_DIGEST: planDigest,
  });
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  recordToEnvLedger({
    ...validEntry, invocationId: 'static:extra', requestId: REQ_UUID_2,
    head: HEAD_SHA, tree: HEAD_TREE, base: BASE_SHA, planDigest,
  });
  assert.equal(readFleetAccountingLedger(ledgerPath).invocations.length, 2);

  const worker = {
    host: 'adam-laptop', target: makeTarget('adam-laptop'), baseSha: BASE_SHA,
    repoPath: '/tmp/repo', depsPath: '/tmp/deps',
    capability: {bootId: 'b1', nodeVersion: 'v22.23.2', repo: {lockGraphSha256: LOCK_HEX}},
  };
  const mutJob = await runFleetJob({
    worker, root: ROOT, sha: BASE_SHA, tree: resolveTreeSha(ROOT, BASE_SHA),
    stage: 'mutation-check', invocationId: 'mutation-check:1',
    commands: [{id: 'm1', executable: 'node', argv: ['-e', '0']}],
    call: async () => makeJobReply({
      id: REQ_UUID_2, ok: false, cmdId: 'm1', trackedMutationDetected: true,
    }),
  });
  assert.equal(mutJob.ok, false);
  assert.equal(mutJob.trackedMutationDetected, true);
  assert.equal(mutJob.error, FLEET_REFUSAL_CODE.TRACKED_MUTATION);
  const unclosedJob = await runFleetJob({
    worker, root: ROOT, sha: BASE_SHA, tree: resolveTreeSha(ROOT, BASE_SHA),
    stage: 'unclosed-check', invocationId: 'unclosed-check:1',
    commands: [{id: 'u1', executable: 'node', argv: ['-e', '0']}],
    call: async () => makeJobReply({id: REQ_UUID_3, ok: true, cmdId: 'u1', leaseReleased: false}),
  });
  assert.equal(unclosedJob.ok, false);
  assert.equal(unclosedJob.confirmedClosed, false);
});

function decodeWorkerSpecFromArgv(argv, sha) {
  const specIdx = argv.findIndex((arg) => arg === sha) + 7;
  return JSON.parse(zlib.gunzipSync(Buffer.from(argv[specIdx], 'base64')).toString('utf8'));
}

test('discoverNative uses op: occupancy and excludes BUSY, QUARANTINED, operator-paced, and controller hosts', async () => {
  const contract = await loadTestContract();
  const seenOps = [];
  const probedHosts = [];
  const state = {
    nodes: {
      'adam-laptop': {ssh: 'peter@adam', repoPath: '/repo'},
      'tv-dator': {ssh: 'peter@tv', repoPath: '/repo'},
      'carinas-windows': {ssh: 'peter@carina', repoPath: '/repo'},
      'adams-gamla': {ssh: 'peter@gamla', repoPath: '/repo'},
      'local-workstation': {ssh: 'peter@localhost', repoPath: '/repo'},
    },
  };
  const occReply = {
    generation: CTRL_GEN, advisory: true,
    hosts: [
      makeObservedHost('adam-laptop', {endpoint: 'peter@adam'}),
      makeObservedHost('tv-dator', {
        endpoint: 'peter@tv', occupancy: {advisory: true, state: 'BUSY', reason: 'locked'},
      }),
      makeObservedHost('carinas-windows', {
        endpoint: 'peter@carina', thermal: null,
        executionPolicy: {mode: 'operator-paced', cadence_ms: 5000, max_concurrency: 1},
      }),
      makeObservedHost('adams-gamla', {
        endpoint: 'peter@gamla', state: 'QUARANTINED', eligible: false,
      }),
      makeObservedHost('local-workstation', {
        endpoint: 'peter@localhost', state: 'QUARANTINED', eligible: false,
      }),
    ],
  };
  const remoteCap = {bootId: 'boot-adam', repoPath: '/repo', machineLock: {state: 'busy'}};
  const controllerEntry = {name: '(controller)', controller: true, capability: {bootId: 'boot-c'}};
  const result = await discoverNative({
    state, root: ROOT, requirement: {nodeMinimum: '22.20.0', nodeRange: '>=22.20.0 <23.0.0'},
    env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET}, contract,
    script: 'probe', parse: () => remoteCap, localProbe: () => controllerEntry.capability,
    placementMachines: (fleet) => fleet.filter((e) => !e.controller).map((e) => ({
      name: e.name, repoPath: '/repo', nodeMajor: '22', capability: e.capability,
    })),
    controllerFactor: 1,
    call: async (req) => {
      seenOps.push(req.op);
      assert.notEqual(req.op, 'hosts');
      if (req.op === 'occupancy') return occReply;
      probedHosts.push(req.target.host);
      return {status: 0, log: 'ok'};
    },
    discoverFleet: async ({nodes, probe}) => {
      assert.deepEqual(nodes.map((n) => n.name), ['adam-laptop']);
      const cap = await probe({sshTarget: 'adam-laptop', repoPath: '/repo', nodeMajor: '22'});
      return [controllerEntry, {name: 'adam-laptop', controller: false, capability: cap}];
    },
  });
  assert.deepEqual(seenOps, ['occupancy', 'run']);
  assert.deepEqual(probedHosts, ['adam-laptop']);
  assert.deepEqual(result.machines.map((m) => m.name), ['adam-laptop']);
  assert.equal(result.machines[0].target.host, 'adam-laptop');
});

test('selectLiveMeasuredTargets enforces LAGRANGE_FLEET_EXPECTATIONS_PATH allowedHosts and fails closed on invalid files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-exp-hosts-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const state = {
    nodes: {
      'adam-laptop': {ssh: 'peter@adam'},
      'lenovo-laptop': {ssh: 'peter@lenovo'},
    },
  };
  const observed = {
    generation: CTRL_GEN,
    hosts: [
      {...makeObservedHost('adam-laptop', {endpoint: 'peter@adam'}), scope: OBSERVE_SCOPE.MEASURED},
      {
        ...makeObservedHost('lenovo-laptop', {endpoint: 'peter@lenovo', worker: WORKER_GEN_2}),
        scope: OBSERVE_SCOPE.MEASURED,
      },
    ],
  };
  const expPath = path.join(dir, 'expectations.json');
  fs.writeFileSync(expPath, JSON.stringify({allowedHosts: ['adam-laptop']}));
  const filtered = selectLiveMeasuredTargets(
    observed, state, [], {[FLEET_EXPECTATIONS_ENV]: expPath},
  );
  assert.deepEqual(filtered.targets.map((entry) => entry.host), ['adam-laptop']);

  fs.writeFileSync(expPath, '{not-valid-json');
  assert.throws(
    () => selectLiveMeasuredTargets(observed, state, [], {[FLEET_EXPECTATIONS_ENV]: expPath}),
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
  );
  fs.writeFileSync(expPath, JSON.stringify({allowedHosts: []}));
  assert.throws(
    () => selectLiveMeasuredTargets(observed, state, [], {[FLEET_EXPECTATIONS_ENV]: expPath}),
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
  );
  assert.throws(
    () => selectLiveMeasuredTargets(
      observed, state, [], {[FLEET_EXPECTATIONS_ENV]: path.join(dir, 'missing.json')},
    ),
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.ACCOUNTING_INVALID,
  );
});

test('preflightFleetManifest requires strict privateTmpOwnership === true and rejects undefined', async () => {
  const digests = resolveControllerToolDigests();
  const baseCap = {tools: {git: true}, thermalReading: {overheated: false}};
  const undefinedTmpWorker = {host: 'adam-laptop', capability: {...baseCap}};
  await assert.rejects(
    () => preflightFleetManifest({
      root: ROOT,
      commands: [{id: 'change-proof'}],
      env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET},
      session: {workers: [undefinedTmpWorker], controllerToolDigests: digests},
    }),
    (err) => err instanceof FleetOnlyRefusalError &&
      err.code === FLEET_REFUSAL_CODE.TOOL_MISSING &&
      /private \/tmp ownership/u.test(err.message),
  );
  const validTmpWorker = {
    host: 'adam-laptop',
    capability: {...baseCap, [PRIVATE_TMP_CAPABILITY]: true},
  };
  const ok = await preflightFleetManifest({
    root: ROOT,
    commands: [{id: 'change-proof'}],
    env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET},
    session: {workers: [validTmpWorker], controllerToolDigests: digests},
  });
  assert.equal(ok.ok, true);
});

test('runFleetJobWave forwards attemptId, planDigest, and ledger env without leaking LAGRANGE_FLEET_* to worker', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-wave-ledger-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const ledgerPath = path.join(dir, 'ledger.ndjson');
  const tree = resolveTreeSha(ROOT, BASE_SHA);
  const planDigest = 'f'.repeat(64);
  const expectations = {
    invocations: [{invocationId: 'wave-task-1', stage: 'prepush-static', commands: ['cmd-1']}],
  };
  createFleetAccountingLedger({
    attemptId: REQ_UUID_1, head: BASE_SHA, tree, base: BASE_SHA, planDigest,
    allowedHosts: ['adam-laptop'], expectations, outputPath: ledgerPath,
  });
  const worker = {
    host: 'adam-laptop', target: makeTarget('adam-laptop'), baseSha: BASE_SHA,
    repoPath: '/tmp/repo', depsPath: '/tmp/deps',
    capability: {
      bootId: 'boot-adam-1', nodeVersion: 'v22.23.2', cpuSampleMs: 500,
      repo: {lockGraphSha256: LOCK_HEX},
    },
  };
  let capturedSpec = null;
  const wave = await runFleetJobWave({
    workers: [worker],
    tasks: [{
      id: 'wave-task-1', stage: 'prepush-static',
      commands: [{id: 'cmd-1', executable: 'node', argv: ['-e', '0']}],
      env: {LAGRANGE_CHECK_BASE: BASE_SHA, [FLEET_ATTEMPT_ID_ENV]: 'must-not-leak'},
    }],
    root: ROOT, sha: BASE_SHA, tree, base: BASE_SHA,
    attemptId: REQ_UUID_1, planDigest,
    env: {[FLEET_ACCOUNTING_ENV]: ledgerPath},
    call: async (req) => {
      capturedSpec = decodeWorkerSpecFromArgv(req.argv, BASE_SHA);
      return makeJobReply({id: REQ_UUID_2, ok: true, cmdId: 'cmd-1'});
    },
  });
  assert.equal(wave.ok, true);
  assert.equal(capturedSpec.env.LAGRANGE_CHECK_BASE, BASE_SHA);
  assert.deepEqual(
    Object.keys(capturedSpec.env).filter((k) => k.startsWith('LAGRANGE_FLEET_')), [],
  );
  const loaded = readFleetAccountingLedger(ledgerPath);
  assert.equal(loaded.invocations.length, 1);
  assert.equal(loaded.invocations[0].attemptId, REQ_UUID_1);
  assert.equal(loaded.invocations[0].planDigest, planDigest);
  const verified = verifyFleetAccounting({
    ledgerPath, expectedHead: BASE_SHA, expectedTree: tree, expectedBase: BASE_SHA,
    expectedAttemptId: REQ_UUID_1, expectedPlanDigest: planDigest,
    allowedHosts: ['adam-laptop'], expectations,
  });
  assert.equal(verified.ok, true, verified.problems.join('; '));
});

test('pickAlternativeWorkerAfterBusy returns null when observeNativeFleet fails', async () => {
  const contract = await loadTestContract();
  const makeW = (host, gen) => ({
    host, target: makeTarget(host, `peter@${host}`, gen),
    capability: {tools: {git: true}, thermalReading: {overheated: false}},
  });
  const picked = await pickAlternativeWorkerAfterBusy(
    {id: 'busy-task', requirements: {}},
    new Set(['adam-laptop']),
    {
      workers: [makeW('adam-laptop', WORKER_GEN), makeW('lenovo-laptop', WORKER_GEN_2)],
      controllerToolDigests: {},
      env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET},
      contract,
      call: async () => {
        throw new Error('occupancy transport down');
      },
    },
  );
  assert.equal(picked, null);
});

test('centralized PROVEN_BUSY reroute verifies strict non-start proof, never retries thermal/cancel/uncertain/failed, and admits once with firstFailure:null', async (t) => {
  const contract = await loadTestContract();
  const tree = resolveTreeSha(ROOT, BASE_SHA);
  const adamWorker = {
    host: 'adam-laptop', target: makeTarget('adam-laptop', 'peter@adam', WORKER_GEN),
    baseSha: BASE_SHA, repoPath: '/tmp/repo', depsPath: '/tmp/deps',
    capability: {
      bootId: 'boot-adam-1', nodeVersion: 'v22.23.2', nodeAbi: '127', cpuSampleMs: 500,
      tools: {git: true, java: true, psql: true}, thermalReading: {overheated: false},
      repo: {lockGraphSha256: LOCK_HEX}, ...resolveControllerToolDigests(),
    },
  };
  const lenovoWorker = {
    host: 'lenovo-laptop', target: makeTarget('lenovo-laptop', 'peter@lenovo', WORKER_GEN_2),
    baseSha: BASE_SHA, repoPath: '/tmp/repo', depsPath: '/tmp/deps',
    capability: {
      bootId: 'boot-lenovo-1', nodeVersion: 'v22.23.2', nodeAbi: '127', cpuSampleMs: 400,
      tools: {git: true, java: true, psql: true}, thermalReading: {overheated: false},
      repo: {lockGraphSha256: LOCK_HEX}, ...resolveControllerToolDigests(),
    },
  };

  // 1. Strict predicate positive + negative controls (observed 62a5f267 shape)
  const observedBusyId = '62a5f267-67d0-4a5c-86f3-b57e5bb4263c';
  const validBusyOutcome = {
    ok: false, failureClass: NATIVE_FAILURE_CLASS.PROVEN_BUSY, busyVerified: true, retryable: true,
    executionScopeClosed: true, confirmedClosed: true, terminalRetained: true,
    workloadStarted: false, leaseAcquired: false, leaseReleased: true,
    host: 'adam-laptop', requestId: observedBusyId,
    envelope: makeBusyEnvelope({requestId: observedBusyId, host: 'adam-laptop', worker: WORKER_GEN}),
    terminal: makeBusyTerminal({job_id: observedBusyId, requestId: observedBusyId, host: 'adam-laptop', generation: WORKER_GEN}),
    reconciliation: {reconciled: true, executionScopeClosed: true},
  };
  const nowMs = 10_000;
  assert.equal(isVerifiedProvenBusyNonStart(validBusyOutcome, {
    worker: adamWorker, deadlineMs: nowMs + 5000, nowMs,
  }), true);
  const aborted = new AbortController();
  aborted.abort();
  for (const [label, badOut, opts] of [
    ['aborted signal', validBusyOutcome, {worker: adamWorker, signal: aborted.signal, deadlineMs: nowMs + 5000, nowMs}],
    ['expired deadline', validBusyOutcome, {worker: adamWorker, deadlineMs: nowMs, nowMs}],
    ['wrong worker gen', validBusyOutcome, {worker: lenovoWorker, deadlineMs: nowMs + 5000, nowMs}],
    ['workload started', {...validBusyOutcome, terminal: {...validBusyOutcome.terminal, workload_started: true}}, {worker: adamWorker, deadlineMs: nowMs + 5000, nowMs}],
    ['source started', {...validBusyOutcome, terminal: {...validBusyOutcome.terminal, source_execution_started: true}}, {worker: adamWorker, deadlineMs: nowMs + 5000, nowMs}],
    ['lease acquired', {...validBusyOutcome, terminal: {...validBusyOutcome.terminal, lease_acquired: true}}, {worker: adamWorker, deadlineMs: nowMs + 5000, nowMs}],
    ['lease unreleased', {...validBusyOutcome, terminal: {...validBusyOutcome.terminal, lease_released: false}}, {worker: adamWorker, deadlineMs: nowMs + 5000, nowMs}],
    ['scope unclosed', {...validBusyOutcome, executionScopeClosed: false, terminal: {...validBusyOutcome.terminal, execution_scope_closed: false}}, {worker: adamWorker, deadlineMs: nowMs + 5000, nowMs}],
    ['thermal exit 75', {ok: false, exitCode: 75, confirmedClosed: true, host: 'adam-laptop'}, {worker: adamWorker, deadlineMs: nowMs + 5000, nowMs}],
    ['failed test exit 1', {ok: false, exitCode: 1, confirmedClosed: true, host: 'adam-laptop'}, {worker: adamWorker, deadlineMs: nowMs + 5000, nowMs}],
    ['UNCERTAIN stop', {...validBusyOutcome, failureClass: NATIVE_FAILURE_CLASS.UNCERTAIN, busyVerified: false}, {worker: adamWorker, deadlineMs: nowMs + 5000, nowMs}],
  ]) {
    assert.equal(isVerifiedProvenBusyNonStart(badOut, opts), false, `${label} must NEVER retry`);
  }

  // 2. reobserveFreeEligiblePeer NEVER falls back to a BUSY peer
  const busyOnlyPeer = await reobserveFreeEligiblePeer({
    candidates: [adamWorker, lenovoWorker],
    tried: new Set(['adam-laptop']),
    env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET},
    contract,
    call: async () => ({
      generation: CTRL_GEN, advisory: true,
      hosts: [
        makeObservedHost('lenovo-laptop', {
          worker: WORKER_GEN_2, workerGeneration: WORKER_GEN_2, endpoint: 'peter@lenovo',
          occupancy: {advisory: true, state: 'BUSY', reason: 'locked'},
        }),
      ],
    }),
  });
  assert.equal(busyOnlyPeer, null, 'must never fall back to a BUSY peer');

  // 3. runFleetJobWave NEVER retries thermal exit 75 or ambiguous UNCERTAIN stop (0 replacement!)
  for (const [label, exitOrErr] of [
    ['thermal exit 75', () => ({
      id: REQ_UUID_1, status: 75,
      log: JOB_MARKER + JSON.stringify({ok: false, exitCode: 75, trackedMutationDetected: false, results: [{id: 'c', exitCode: 75}], artifacts: []}),
      result: {state: 'FAILED', execution_scope_closed: true, lease_released: true, intentDigest: INTENT_HEX},
    })],
    ['ambiguous UNCERTAIN stop', () => {
      const err = new Error('NATIVE_CLOSURE_UNCONFIRMED');
      err.requestId = REQ_UUID_1;
      throw err;
    }],
  ]) {
    const dispatchedHosts = [];
    const wave = await runFleetJobWave({
      workers: [adamWorker, lenovoWorker],
      tasks: [{id: `t-${label}`, commands: [{id: 'c', executable: 'node', argv: ['-e', '0']}]}],
      root: ROOT, sha: BASE_SHA, tree, base: BASE_SHA, contract,
      call: async (req) => {
        if (req.op === 'status') {
          return {job_id: REQ_UUID_1, host: req.target?.host || 'lenovo-laptop', state: 'UNCERTAIN', execution_scope_closed: false};
        }
        dispatchedHosts.push(req.target.host);
        return exitOrErr();
      },
    });
    assert.equal(wave.ok, false);
    assert.equal(dispatchedHosts.length, 1, `${label}: zero replacement allowed`);
  }

  // 4. End-to-end PROVEN_BUSY reroute on runManifestCommandOnFleet + runStaticAuditsOnFleet serial barrier + ledger + native binding proof
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-busy-e2e-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const invFile = path.join(dir, 'inventory.json');
  fs.writeFileSync(invFile, JSON.stringify({
    version: 1, controller: {},
    nodes: {
      'adam-laptop': {ssh: 'peter@adam', repoPath: '~/projects/lagrange'},
      'lenovo-laptop': {ssh: 'peter@lenovo', repoPath: '~/projects/lagrange'},
    },
  }));
  const prevLabHome = process.env.LAGRANGE_LAB_HOME;
  process.env.LAGRANGE_LAB_HOME = dir;
  t.after(() => {
    if (prevLabHome === undefined) delete process.env.LAGRANGE_LAB_HOME;
    else process.env.LAGRANGE_LAB_HOME = prevLabHome;
  });

  const ledgerPath = path.join(dir, 'ledger.ndjson');
  const nativeDir = path.join(dir, 'native-work');
  fs.mkdirSync(nativeDir, {recursive: true});
  const liveHead = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
  const liveTree = resolveTreeSha(ROOT, liveHead);
  const planDigest = 'e'.repeat(64);
  const expectations = {
    invocations: [{invocationId: 'manifest:model-contracts', commands: ['model-contracts']}],
    owedStaticLeaves: ['steering:check'],
  };
  createFleetAccountingLedger({
    attemptId: REQ_UUID_1, head: liveHead, tree: liveTree, base: BASE_SHA, planDigest,
    allowedHosts: ['adam-laptop', 'lenovo-laptop'], expectations, outputPath: ledgerPath,
  });
  const writeBindingAndTerminal = (reqId, host, workerGen, term) => {
    fs.writeFileSync(path.join(nativeDir, `${reqId}.binding`), JSON.stringify({
      request: {requestId: reqId, host, generation: CTRL_GEN},
      worker: workerGen, digest: INTENT_HEX,
    }));
    fs.writeFileSync(path.join(nativeDir, `${reqId}.terminal`), JSON.stringify(term));
  };
  const busyEnvManifest = makeBusyEnvelope({requestId: observedBusyId, host: 'adam-laptop', worker: WORKER_GEN});
  const busyTermManifest = makeBusyTerminal({job_id: observedBusyId, requestId: observedBusyId, host: 'adam-laptop', generation: WORKER_GEN});
  writeBindingAndTerminal(observedBusyId, 'adam-laptop', WORKER_GEN, busyTermManifest);
  writeBindingAndTerminal(REQ_UUID_2, 'lenovo-laptop', WORKER_GEN_2, {
    job_id: REQ_UUID_2, host: 'lenovo-laptop', generation: WORKER_GEN_2, intentDigest: INTENT_HEX,
    state: 'COMPLETE', exit_code: 0, execution_scope_closed: true, lease_released: true,
  });
  writeBindingAndTerminal(REQ_UUID_3, 'adam-laptop', WORKER_GEN, {
    job_id: REQ_UUID_3, host: 'adam-laptop', generation: WORKER_GEN, intentDigest: INTENT_HEX,
    state: 'COMPLETE', exit_code: 0, execution_scope_closed: true, lease_released: true,
  });
  const sharedEnv = {
    [PLACEMENT_ENV]: PLACEMENT_MODE.FLEET, LAGRANGE_CHECK_BASE: BASE_SHA,
    [FLEET_ACCOUNTING_ENV]: ledgerPath, [FLEET_ATTEMPT_ID_ENV]: REQ_UUID_1,
    [FLEET_PLAN_DIGEST_ENV]: planDigest,
  };
  const lockDigest = resolveFleetRequirement(ROOT, BASE_SHA).lockGraphSha256;
  const manifestHosts = [];
  const manifestRes = await runManifestCommandOnFleet({
    root: ROOT, env: sharedEnv, contract,
    command: {id: 'model-contracts', executable: 'npm', argv: ['run', 'model:contracts'], timeoutMs: 60000},
    call: async (req) => {
      if (req.op === 'occupancy') {
        return {
          generation: CTRL_GEN, advisory: true,
          hosts: [
            makeObservedHost('adam-laptop', {endpoint: 'peter@adam', worker: WORKER_GEN, workerGeneration: WORKER_GEN}),
            makeObservedHost('lenovo-laptop', {endpoint: 'peter@lenovo', worker: WORKER_GEN_2, workerGeneration: WORKER_GEN_2}),
          ],
        };
      }
      if (req.op === 'status' && req.id === observedBusyId) return busyTermManifest;
      if (req.argv.join(' ').includes(PREP_MARKER)) {
        const isAdam = req.target.host === 'adam-laptop';
        return {
          id: isAdam ? '11111111-1111-4111-8111-000000000001' : '11111111-1111-4111-8111-000000000002',
          status: 0,
          log: makePrepMarker({
            warmHit: true, lockGraphSha256: lockDigest, bootId: isAdam ? 'boot-adam-1' : 'boot-lenovo-1',
            cpuSampleMs: isAdam ? 200 : 400,
          }),
        };
      }
      manifestHosts.push(req.target.host);
      if (req.target.host === 'adam-laptop') {
        throw Object.assign(new Error('PHYSICAL_LOCK_BUSY'), {
          requestId: observedBusyId,
          errorJsonLines: [`${contract.NATIVE_ERROR_PREFIX}${JSON.stringify(busyEnvManifest)}`],
        });
      }
      return makeJobReply({id: REQ_UUID_2, ok: true, cmdId: 'model-contracts'});
    },
  });
  assert.equal(manifestRes.status, 0, manifestRes.stderr);
  assert.deepEqual(manifestHosts, ['adam-laptop', 'lenovo-laptop']);

  // Serial barrier via runStaticAuditsOnFleet also reroutes cleanly and completes expectations
  await runStaticAuditsOnFleet({
    root: ROOT, env: sharedEnv, contract, owed: ['steering:check'],
    serialFirstScripts: ['steering:check'], heavyTasks: [], regularTasks: [],
    taskCounts: [1], log: () => {},
    call: async (req) => {
      if (req.op === 'occupancy') {
        return {
          generation: CTRL_GEN, advisory: true,
          hosts: [makeObservedHost('adam-laptop', {endpoint: 'peter@adam', worker: WORKER_GEN, workerGeneration: WORKER_GEN})],
        };
      }
      if (req.argv.join(' ').includes(PREP_MARKER)) {
        return {id: '11111111-1111-4111-8111-000000000003', status: 0, log: makePrepMarker({warmHit: true, lockGraphSha256: lockDigest})};
      }
      return makeJobReply({id: REQ_UUID_3, ok: true, cmdId: 'steering:check'});
    },
  });

  const loaded = readFleetAccountingLedger(ledgerPath);
  const manifestInvs = loaded.invocations.filter(
    (i) => i.invocationId === 'manifest:model-contracts',
  );
  assert.deepEqual(
    manifestInvs.map((i) => [i.attemptNumber, i.terminalState, i.exitCode, i.host]),
    [
      [1, 'BUSY', null, 'adam-laptop'],
      [2, 'COMPLETE', 0, 'lenovo-laptop'],
    ],
  );
  const verified = verifyFleetAccounting({
    ledgerPath, expectedHead: liveHead, expectedTree: liveTree, expectedBase: BASE_SHA,
    expectedAttemptId: REQ_UUID_1, expectedPlanDigest: planDigest,
    allowedHosts: ['adam-laptop', 'lenovo-laptop'], expectations,
    nativeStateDir: nativeDir, verifyNativeBindings: true,
  });
  assert.equal(verified.ok, true, verified.problems.join('; '));
  assert.equal(verified.firstFailure, null);
  assert.equal(typeof runFleetJobWithBusyReroute, 'function');

  // 5. worker-preparation bounded reobserve-retry ONLY when all initially tried targets fail solely with PROVEN_BUSY
  const prepState = {
    nodes: {'adam-laptop': {ssh: 'peter@adam'}, 'lenovo-laptop': {ssh: 'peter@lenovo'}},
  };
  let prepObs = 0;
  const prepTried = [];
  const prepBusySession = await prepareFleetSessionCached({
    root: ROOT, sha: BASE_SHA, base: BASE_SHA, env: {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET},
    state: prepState, contract,
    call: async (req) => {
      if (req.op === 'occupancy') {
        prepObs += 1;
        return {
          generation: CTRL_GEN, advisory: true,
          hosts: [
            makeObservedHost('adam-laptop', {
              endpoint: 'peter@adam',
              occupancy: {advisory: true, state: prepObs === 1 ? 'FREE' : 'BUSY', reason: null},
            }),
            makeObservedHost('lenovo-laptop', {
              endpoint: 'peter@lenovo', worker: WORKER_GEN_2, workerGeneration: WORKER_GEN_2,
              occupancy: {advisory: true, state: prepObs === 1 ? 'BUSY' : 'FREE', reason: null},
            }),
          ],
        };
      }
      if (req.op === 'status') return busyTermManifest;
      prepTried.push(req.target.host);
      if (req.target.host === 'adam-laptop') {
        throw Object.assign(new Error('PHYSICAL_LOCK_BUSY'), {
          requestId: observedBusyId,
          errorJsonLines: [`${contract.NATIVE_ERROR_PREFIX}${JSON.stringify(busyEnvManifest)}`],
        });
      }
      return {
        id: REQ_UUID_2, status: 0,
        log: makePrepMarker({warmHit: true, lockGraphSha256: lockDigest}),
      };
    },
  });
  assert.equal(prepObs, 2);
  assert.deepEqual(prepTried, ['adam-laptop', 'lenovo-laptop']);
  assert.deepEqual(prepBusySession.workers.map((w) => w.host), ['lenovo-laptop']);
});

test('prepareFleetSessionCached, reobserveFreeEligiblePeer, and runFleetJobWave propagate live thermal headroom', async (t) => {
  const contract = await loadTestContract();
  const lockDigest = resolveFleetRequirement(ROOT, BASE_SHA).lockGraphSha256;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-thermal-prop-'));
  t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
  const cachePath = path.join(tmpDir, 'session-cache.json');
  const state = {
    nodes: {
      'tv-dator': {ssh: 'peter@tv'},
      'adams-gamla': {ssh: 'peter@ag'},
    },
  };
  let obsCount = 0;
  let prepCount = 0;
  const call = async (req) => {
    if (req.op === 'occupancy') {
      obsCount += 1;
      const tvMilli = obsCount === 1 ? 56_000 : 71_000;
      const agMilli = obsCount === 1 ? 39_000 : 35_000;
      return {
        generation: CTRL_GEN, advisory: true,
        hosts: [
          makeObservedHost('tv-dator', {
            endpoint: 'peter@tv', worker: WORKER_GEN, workerGeneration: WORKER_GEN,
            thermal: {outcome: 'READY', observations: {cpu: {millidegrees: tvMilli}}},
          }),
          makeObservedHost('adams-gamla', {
            endpoint: 'peter@ag', worker: WORKER_GEN_2, workerGeneration: WORKER_GEN_2,
            thermal: {outcome: 'READY', observations: {cpu: {millidegrees: agMilli}}},
          }),
        ],
      };
    }
    prepCount += 1;
    const isTv = req.target.host === 'tv-dator';
    return {
      id: isTv ? REQ_UUID_1 : REQ_UUID_2, status: 0,
      log: makePrepMarker({
        warmHit: true, lockGraphSha256: lockDigest,
        cores: isTv ? 12 : 4, cpuSampleMs: isTv ? 229 : 401,
      }),
    };
  };
  const env = {[PLACEMENT_ENV]: PLACEMENT_MODE.FLEET, [FLEET_ATTEMPT_ID_ENV]: REQ_UUID_1};
  const cold = await prepareFleetSessionCached({
    root: ROOT, sha: BASE_SHA, base: BASE_SHA, env, state, sessionCachePath: cachePath,
    contract, call,
  });
  assert.equal(prepCount, 2);
  assert.equal(
    cold.workers.find((w) => w.host === 'tv-dator').thermal.observations.cpu.millidegrees, 56_000,
  );
  // Second call hits session cache (0 new prep runs) AND refreshes live thermal readings
  const warm = await prepareFleetSessionCached({
    root: ROOT, sha: BASE_SHA, base: BASE_SHA, env, state, sessionCachePath: cachePath,
    contract, call,
  });
  assert.equal(prepCount, 2);
  assert.equal(warm.sessionCacheHit, true);
  assert.equal(
    warm.workers.find((w) => w.host === 'tv-dator').thermal.observations.cpu.millidegrees, 71_000,
  );
  assert.equal(
    warm.workers.find((w) => w.host === 'adams-gamla').thermal.observations.cpu.millidegrees, 35_000,
  );
  // reobserveFreeEligiblePeer refreshes thermal before selecting peer (cool adams-gamla beats hot tv-dator)
  const rerouted = await reobserveFreeEligiblePeer({
    candidates: cold.workers, tried: new Set(), preferHighHeadroom: true, contract, call, env,
  });
  assert.equal(rerouted.host, 'adams-gamla');
  assert.equal(rerouted.thermal.observations.cpu.millidegrees, 35_000);
  // runFleetJobWave rests hot tv-dator (71C >= 68C) across multi-task waves when cool peer can satisfy all tasks
  const dispatched = [];
  let seq = 0;
  const wave = await runFleetJobWave({
    workers: warm.workers, root: ROOT, sha: BASE_SHA, tree: resolveTreeSha(ROOT, BASE_SHA),
    base: BASE_SHA, env, contract,
    tasks: [
      {id: 'heavy-1', stage: 'static-audits', commands: [{id: 'c1', executable: 'node', argv: ['-e', '0']}]},
      {id: 'heavy-2', stage: 'static-audits', commands: [{id: 'c2', executable: 'node', argv: ['-e', '0']}]},
    ],
    call: async (req) => {
      seq += 1;
      dispatched.push(req.target.host);
      return {
        id: seq === 1 ? REQ_UUID_3 : 'dddddddd-4444-4444-8444-444444444444', status: 0,
        log: JOB_MARKER + JSON.stringify({
          ok: true, exitCode: 0, trackedMutationDetected: false,
          results: [{id: seq === 1 ? 'c1' : 'c2', exitCode: 0, stdout: '', stderr: ''}],
          artifacts: [],
        }),
        result: {
          state: 'COMPLETE', execution_scope_closed: true, lease_released: true,
          intentDigest: INTENT_HEX,
        },
      };
    },
  });
  assert.equal(wave.ok, true);
  assert.deepEqual(dispatched, ['adams-gamla', 'adams-gamla']);
  // Fresh (non-cached) worker whose post-prep thermal reading hits 68C is also treated as hot
  const postPrepHot = {
    ...cold.workers.find((w) => w.host === 'tv-dator'),
    capability: {
      ...cold.workers.find((w) => w.host === 'tv-dator').capability,
      thermalReading: {source: 'measured', cpuCelsius: 68, overheated: false},
    },
  };
  const dispatchedPostPrep = [];
  const wavePostPrep = await runFleetJobWave({
    workers: [postPrepHot, cold.workers.find((w) => w.host === 'adams-gamla')],
    root: ROOT, sha: BASE_SHA, tree: resolveTreeSha(ROOT, BASE_SHA),
    base: BASE_SHA, env, contract,
    tasks: [
      {id: 'h1', stage: 'static-audits', commands: [{id: 'c1', executable: 'node', argv: ['-e', '0']}]},
      {id: 'h2', stage: 'static-audits', commands: [{id: 'c2', executable: 'node', argv: ['-e', '0']}]},
    ],
    call: async (req) => {
      dispatchedPostPrep.push(req.target.host);
      const id = dispatchedPostPrep.length === 1 ? REQ_UUID_1 : REQ_UUID_2;
      const cid = dispatchedPostPrep.length === 1 ? 'c1' : 'c2';
      return {
        id, status: 0,
        log: JOB_MARKER + JSON.stringify({
          ok: true, exitCode: 0, trackedMutationDetected: false,
          results: [{id: cid, exitCode: 0, stdout: '', stderr: ''}], artifacts: [],
        }),
        result: {
          state: 'COMPLETE', execution_scope_closed: true, lease_released: true,
          intentDigest: INTENT_HEX,
        },
      };
    },
  });
  assert.equal(wavePostPrep.ok, true);
  assert.deepEqual(dispatchedPostPrep, ['adams-gamla', 'adams-gamla']);
});

test('fleetMachineFitsCost and planFleetShards place slow-governor scarce files up to 15m fleet fit ceiling', () => {
  const paced = {
    name: 'adam-laptop', host: 'adam-laptop', controller: false, speed: 7.5, factor: 7.5,
    cores: 8, memKiB: 16_000_000, cpuSampleMs: 1211, avoid: [],
    capability: {thermal: 'measured', tools: {git: true}}, waitMs: 0, tier: 0,
  };
  const peer = {
    name: 'adams-gamla', host: 'adams-gamla', controller: false, speed: 2.5, factor: 2.5,
    cores: 4, memKiB: 16_000_000, cpuSampleMs: 401, avoid: ['test/scripts/test-placement.test.js'],
    capability: {thermal: 'measured', tools: {git: true}}, waitMs: 0, tier: 0,
  };
  const scarceCost = {file: 'test/scripts/test-placement.test.js', lane: 'ordinary', jobs: 4, ms: 63_876};
  const tooSlowCost = {file: 'test/scripts/huge.test.js', lane: 'ordinary', jobs: 4, ms: 150_000};
  // Hybrid 5-minute cutoff rejects 479s paced estimate, whereas fleet-only 15-minute ceiling admits it
  assert.equal(machineFitsCost(paced, scarceCost), false);
  assert.equal(fleetMachineFitsCost(paced, scarceCost), true);
  assert.equal(fleetMachineFitsCost(paced, tooSlowCost), false);
  const planned = planFleetShards([scarceCost], [paced, peer]);
  assert.deepEqual(planned.outstanding, []);
  assert.deepEqual(planned.shards.map((s) => [s.machine.name, s.files]), [
    ['adam-laptop', ['test/scripts/test-placement.test.js']],
  ]);
  // partitionRegularAudits co-locates all import-graph consumers (including audit:source-owner-index)
  const batches3 = partitionRegularAudits([
    {parentIndex: 0, subIndex: 0, scriptName: 'audit:docs'},
    {parentIndex: 1, subIndex: 0, scriptName: 'audit:shards'},
    {parentIndex: 2, subIndex: 0, scriptName: 'audit:impact-contracts'},
    {parentIndex: 3, subIndex: 0, scriptName: 'audit:source-owner-index'},
    {parentIndex: 4, subIndex: 0, scriptName: 'audit:no-kiro'},
  ], 3, true);
  const graphBatches = batches3.filter((b) => b.prepareImportGraph);
  assert.equal(graphBatches.length, 1);
  assert.deepEqual(
    graphBatches[0].tasks.map((t) => t.scriptName),
    ['audit:impact-contracts', 'audit:shards', 'audit:source-owner-index'],
  );
  // Standalone audit:source-owner-index also enables prepareImportGraph
  const solo = partitionRegularAudits(
    [{parentIndex: 0, subIndex: 0, scriptName: 'audit:source-owner-index'}], 2, true,
  );
  assert.equal(solo[0].prepareImportGraph, true);
});
