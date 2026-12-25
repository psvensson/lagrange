import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {estimateFileCosts} from '../../scripts/run-classified-test-files.js';
import {
  FLEET_ACCOUNTING_ENV, FLEET_ATTEMPT_ENV, FLEET_PLAN_DIGEST_ENV,
  createFleetAccountingLedger, readFleetAccountingLedger, verifyFleetAccounting,
} from '../../scripts/lab/fleet-accounting.js';
import {
  discoverNative, nativeShard, observeNativeFleet, refreshNativeHostThermal,
} from '../../scripts/lab/harnessd.js';
import {
  shouldRestWaveWorkerAfterTask,
} from '../../scripts/lab/fleet-busy-reroute.js';
import {runBatches} from '../../scripts/lab/placement-batches.js';
import {
  DEFAULT_MAX_TELEMETRY_AGE_MS,
  NATIVE_MAX_BUNDLE_BYTES,
  PREFLIGHT_REASON,
} from '../../scripts/lab/placement-scheduler.js';
import {
  PLACEMENT_EXIT, placementMachines, placementScript, runPlacedTestFiles,
} from '../../scripts/lab/probe.js';
import {remoteWorkerJobsCap} from '../../scripts/lab/process.js';
import {runDecision} from '../../scripts/checks/push-gate-change-proof.js';
import {runTestFiles} from '../../scripts/run-test-files.js';
import {fakeInventory} from './test-placement-fixtures.js';

const sha = 'a'.repeat(40);
const FIXED_NOW_MS = 1_760_000_000_000;
const UUID_PATTERN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const REQUIRED_NATIVE_CAPS = Object.freeze(['command', 'process-cluster']);
const target = {
  host: 'alpha', endpoint: 'peer@alpha',
  worker: '22222222-2222-4222-8222-222222222222',
  generation: '11111111-1111-4111-8111-111111111111',
};
const hasRequiredNativeCaps = (caps) =>
  Array.isArray(caps) && REQUIRED_NATIVE_CAPS.every((cap) => caps.includes(cap));
const isReadyNativeHost = (h, ep) =>
  h?.state === 'READY' && h.target == null && h.worker_state === 'READY' &&
  h.generation_match === true && h.eligible === true &&
  typeof h.generation === 'string' && UUID_PATTERN.test(h.generation) &&
  typeof ep === 'string' && ep.length > 0;
const isReadyNativePolicy = (h) =>
  (h?.occupancy?.state === 'FREE' || h?.occupancy?.state === 'BUSY') &&
  h?.execution_policy?.mode === 'sensor-required' && h?.thermal?.outcome === 'READY';
const discoveryContract = Object.freeze({
  NATIVE_ERROR_PREFIX: 'HARNESSD_ERROR_JSON ',
  NATIVE_ERROR_SCHEMA: 'harnessd-native-error/v1',
  parseNativeErrorEnvelope: () => null,
  verifyNativeBusyOutcome: () => false,
  isObservedHostEligible: (h, ep, caps) =>
    isReadyNativeHost(h, ep) && hasRequiredNativeCaps(caps) && isReadyNativePolicy(h),
});
const file = 'test/example.test.js';
function validMachine(overrides = {}) {
  return {
    name: target.host,
    capability: {
      bootId: 'boot',
      probedAt: FIXED_NOW_MS - 10_000,
      nodeVersion: 'v22.22.3',
      thermal: 'measured',
      repoPath: '/repo',
      repo: {present: true, head: sha, nodeModules: true, dependenciesCurrent: true},
      tools: {git: true, helm: true},
      usernsAvailable: true,
      ...overrides.capability,
    },
    readiness: overrides.readiness !== undefined ?
      overrides.readiness :
      {ready: true, missing: [], gaps: []},
    requirement: overrides.requirement !== undefined ?
      overrides.requirement :
      {nodeMinimum: '22.20.0', nodeRange: '>=22.20.0 <23.0.0'},
    factor: 1,
    target: overrides.target !== undefined ? overrides.target : target,
    repoPath: overrides.repoPath !== undefined ? overrides.repoPath : '/repo',
    speed: 1,
    nodeMajor: overrides.nodeMajor !== undefined ? overrides.nodeMajor : '22',
    avoid: [],
    ...(overrides.name !== undefined ? {name: overrides.name} : {}),
  };
}
const machine = validMachine();

test('the placement threshold accounts for the controller lane limit', () => {
  const lanes = [{jobs: 4, files: [file]}, {jobs: 1, files: ['other']}];
  assert.deepEqual(estimateFileCosts(lanes, [], 2).map((cost) => cost.jobs), [2, 1]);
  assert.deepEqual(estimateFileCosts(lanes, []).map((cost) => cost.jobs), [4, 1]);
});

test('Harnessd discovery only uses registered workers under the Lab lock', async () => {
  const {state, fleet} = fakeInventory();
  fleet[0].capability.bootId = 'local';
  const calls = [];
  const occupancyReply = {
    generation: target.generation,
    hosts: [
      {
        ...target,
        state: 'READY',
        workerState: 'READY',
        workerGeneration: target.worker,
        generationMatch: true,
        eligible: true,
        capabilities: [...REQUIRED_NATIVE_CAPS],
        executionPolicy: {mode: 'sensor-required', cadence_ms: 0, max_concurrency: 1},
        thermal: {outcome: 'READY'},
        occupancy: {state: 'FREE'},
      },
      {host: 'local-workstation', state: 'QUARANTINED', workerState: 'QUARANTINED', eligible: false},
      {
        host: 'beta',
        endpoint: 'old',
        worker: target.worker,
        generation: target.generation,
        state: 'READY',
        workerState: 'READY',
        workerGeneration: target.worker,
        generationMatch: true,
        eligible: true,
        capabilities: [...REQUIRED_NATIVE_CAPS],
        executionPolicy: {mode: 'sensor-required', cadence_ms: 0, max_concurrency: 1},
        thermal: {outcome: 'READY'},
        occupancy: {state: 'FREE'},
      },
    ],
  };
  const input = {
    state, placementMachines, contract: discoveryContract,
    script: 'probe', parse: () => fleet[1].capability,
    call: async (request) => {
      calls.push(request);
      if (request.op === 'occupancy') return occupancyReply;
      return {status: 0, log: 'probe'};
    },
    discoverFleet: async ({nodes, probe}) => {
      assert.deepEqual(nodes.map((n) => n.name), [target.host]);
      const capability = await probe({sshTarget: nodes[0].name, repoPath: '/repo'});
      return [fleet[0], {...fleet[1], capability}];
    },
  };
  Object.assign(fleet[1].capability, {bootId: 'remote', machineLock: {state: 'busy'}});
  const result = await discoverNative(input);
  assert.equal(result.fleet.length, 2);
  assert.deepEqual(result.machines.map((m) => m.target), [target]);
  assert.deepEqual(calls.map((r) => r.op), ['occupancy', 'run']);
  fleet[1].capability.machineLock.state = 'free';
  assert.deepEqual((await discoverNative(input)).machines, []);
});

test('empty placement still measures the controller without contacting an unconfigured lab',
  async () => {
    const {fleet, state} = fakeInventory();
    const [controller] = fleet;
    controller.capability.bootId = 'local';
    const calls = [];
    const input = {
      placementMachines, contract: discoveryContract,
      requirement: {nodeMinimum: '22.20.0', nodeRange: '>=22.20.0 <23.0.0'},
      call: async (request) => {
        calls.push(request.op);
        return {generation: target.generation, hosts: []};
      },
      localProbe: () => controller.capability,
      discoverFleet: async ({nodes, probe, nodeMinimum, nodeRange}) => {
        assert.deepEqual(nodes, []);
        assert.equal(nodeMinimum, '22.20.0');
        assert.equal(nodeRange, '>=22.20.0 <23.0.0');
        assert.equal(await probe({sshTarget: null}), controller.capability);
        return [controller];
      },
    };
    const discover = (nodes) => discoverNative({...input, state: {nodes}});
    const measured = {fleet: [controller], machines: []};
    assert.deepEqual(await discover({}), measured);
    assert.deepEqual(await discover({'local-workstation': {ssh: 'local'}}), measured);
    assert.deepEqual(calls, []);
    assert.deepEqual(await discover(state.nodes), measured);
    assert.deepEqual(calls, ['occupancy']);
    delete controller.capability.bootId;
    assert.deepEqual(await discover({}), measured);
  });

function shard(t, call, files = [file], extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'harnessd-placement-'));
  t.after(() => rmSync(root, {force: true, recursive: true}));
  return nativeShard(
    {machine: extra.machine ?? machine, files, requires: extra.requires},
    {sha, deadlineMs: 2000, now: () => FIXED_NOW_MS, ...extra.options},
    {
      root,
      args: ['', '', '', '', ''],
      bundleFor: extra.bundleFor ?? (() => null),
      call,
      script: (list, head) => placementScript(list, true, head),
    },
  );
}

test('the native command binds source, worker, supervisor and a private mount', async (t) => {
  const result = await shard(t, async (request) => {
    assert.equal(request.target, target);
    assert.equal(request.timeoutSeconds, 2);
    assert.ok(request.argv.includes(sha));
    const script = request.argv.find((arg) => arg.includes('git clone'));
    assert.match(request.argv.join(' '), /mount -t tmpfs/u);
    assert.match(script, /git bundle|bundle verify/u);
    assert.match(script, /LAGRANGE_PLACEMENT=local/u);
    assert.match(script, /placement-worker\.js/u);
    assert.ok(script.includes(file));
    assert.doesNotMatch(script, /worktree prune|machine\.lock|ssh /u);
    return {status: 0, log: 'placement-head=' + sha};
  }).done;
  assert.equal(result.status, 0, result.reason);
  const mismatch = await shard(t, async () => ({status: 0, log: 'placement-head=bad'})).done;
  assert.equal(mismatch.status, 1);
});

test('lost Harnessd observation blocks the run without issuing the shard again', async (t) => {
  const seen = [];
  const files = Array.from({length: 10}, (_, i) => 'file-' + i);
  const status = await runPlacedTestFiles(files, {
    env: {}, write: () => {}, checkBase: () => sha, commitAt: () => sha,
    discover: async () => ({machines: [machine]}),
    planCosts: () => files.map((name) => ({file: name, jobs: 1, ms: 90000})),
    runLocal: (list) => {
      seen.push(...list); return 0;
    },
    runRemote: (batch) => shard(t, async () => {
      seen.push(...batch.files);
      throw new Error('uncertain');
    }, batch.files),
  });
  assert.equal(status, 1);
  assert.deepEqual(seen.sort(), files);
});

test('native preflight refuses missing, stale, or incompatible discovery facts before invoking transport',
  async (t) => {
    const cases = [
      {
        label: 'missing nodeVersion despite truthy nodeMajor',
        machine: validMachine({capability: {nodeVersion: null}}),
        expectedReason: PREFLIGHT_REASON.NODE_INCOMPATIBLE,
      },
      {
        label: 'incompatible Node semver below nodeMinimum',
        machine: validMachine({capability: {nodeVersion: 'v20.11.0'}, nodeMajor: '20'}),
        expectedReason: PREFLIGHT_REASON.NODE_INCOMPATIBLE,
      },
      {
        label: 'incompatible Node 22 patch below 22.20.0 floor',
        machine: validMachine({capability: {nodeVersion: 'v22.19.0'}, nodeMajor: '22'}),
        expectedReason: PREFLIGHT_REASON.NODE_INCOMPATIBLE,
      },
      {
        label: 'incompatible Node 23 major outside >=22.20.0 <23.0.0 range',
        machine: validMachine({capability: {nodeVersion: 'v23.0.0'}, nodeMajor: '23'}),
        expectedReason: PREFLIGHT_REASON.NODE_INCOMPATIBLE,
      },
      {
        label: 'missing Git repo / objects unavailable',
        machine: validMachine({capability: {repo: {present: false, head: null}}}),
        expectedReason: PREFLIGHT_REASON.MISSING_OBJECTS,
      },
      {
        label: 'unbundled unknown SHA without objectsAvailable',
        machine: validMachine({
          capability: {repo: {present: true, head: 'b'.repeat(40), nodeModules: true, dependenciesCurrent: true}},
        }),
        expectedReason: PREFLIGHT_REASON.MISSING_OBJECTS,
      },
      {
        label: 'missing git tool',
        machine: validMachine({capability: {tools: {git: false}}}),
        expectedReason: PREFLIGHT_REASON.TOOLS_MISSING,
      },
      {
        label: 'missing userns support',
        machine: validMachine({capability: {usernsAvailable: false}}),
        expectedReason: PREFLIGHT_REASON.TOOLS_MISSING,
      },
      {
        label: 'missing shard-required tool (psql)',
        machine: validMachine({capability: {tools: {git: true, psql: false}}}),
        requires: ['exec:psql'],
        expectedReason: PREFLIGHT_REASON.TOOLS_MISSING,
      },
      {
        label: 'stale telemetry past maxTelemetryAgeMs',
        machine: validMachine({
          capability: {probedAt: FIXED_NOW_MS - DEFAULT_MAX_TELEMETRY_AGE_MS - 1},
        }),
        expectedReason: PREFLIGHT_REASON.TELEMETRY_STALE,
      },
      {
        label: 'missing telemetry timestamp',
        machine: validMachine({capability: {probedAt: null}}),
        expectedReason: PREFLIGHT_REASON.TELEMETRY_STALE,
      },
      {
        label: 'missing bootId refuses both telemetry and identity',
        machine: validMachine({capability: {bootId: ''}}),
        expectedReason: PREFLIGHT_REASON.IDENTITY_INVALID,
      },
      {
        label: 'mismatched target.host vs machine.name',
        machine: validMachine({target: {...target, host: 'beta'}}),
        expectedReason: PREFLIGHT_REASON.IDENTITY_INVALID,
      },
    ];

    for (const entry of cases) {
      let calls = 0;
      const result = await shard(t, async () => {
        calls += 1;
        return {status: 0, log: `placement-head=${sha}`};
      }, [file], {machine: entry.machine, requires: entry.requires}).done;
      assert.equal(calls, 0, `${entry.label}: transport must NOT be invoked`);
      assert.equal(result.status, PLACEMENT_EXIT.SETUP, `${entry.label}: expected setup refusal`);
      assert.equal(result.preDispatchRefusal, true);
      assert.equal(result.confirmedClosed, true);
      assert.ok(result.reason.includes(entry.expectedReason),
        `${entry.label}: expected ${entry.expectedReason}, got ${result.reason}`);
    }

    // Oversized bundle refused before transport call.
    let bundleCalls = 0;
    const bundleRoot = mkdtempSync(join(tmpdir(), 'harnessd-oversized-'));
    t.after(() => rmSync(bundleRoot, {force: true, recursive: true}));
    const oversized = join(bundleRoot, 'big.bundle');
    writeFileSync(oversized, Buffer.alloc(NATIVE_MAX_BUNDLE_BYTES + 1, 0x42));
    const bundleResult = await shard(t, async () => {
      bundleCalls += 1;
      return {status: 0, log: `placement-head=${sha}`};
    }, [file], {bundleFor: () => oversized}).done;
    assert.equal(bundleCalls, 0);
    assert.equal(bundleResult.status, PLACEMENT_EXIT.SETUP);
    assert.equal(bundleResult.preDispatchRefusal, true);
    assert.ok(bundleResult.reason.includes(PREFLIGHT_REASON.BUNDLE_TOO_LARGE));

    // Positive control: complete valid discovery facts (including WSL2 thermal=unmeasurable) dispatch cleanly.
    let dispatched = 0;
    const wslMachine = validMachine({capability: {thermal: 'unmeasurable'}});
    const ok = await shard(t, async () => {
      dispatched += 1;
      return {status: 0, log: `placement-head=${sha}`};
    }, [file], {machine: wslMachine}).done;
    assert.equal(dispatched, 1);
    assert.equal(ok.status, 0, ok.reason);
  });

function okBatchLog(files) {
  return [`placement-head=${sha}`, ...files.map((f) => `ok ${f} (1 assertions, 10ms)`)].join('\n');
}

function makeSixtyFileRun(t, {refreshTelemetry}) {
  let nowMs = FIXED_NOW_MS;
  const files = Array.from({length: 60}, (_, i) => `test/batch-${String(i).padStart(2, '0')}.test.js`);
  const worker = validMachine({
    capability: {probedAt: nowMs},
    speed: 1,
  });
  worker.refreshTelemetry = refreshTelemetry ? () => refreshTelemetry(nowMs) : null;
  let remoteCalls = 0;
  const remoteFiles = [];
  const localFiles = [];
  const root = mkdtempSync(join(tmpdir(), 'harnessd-multibatch-'));
  t.after(() => rmSync(root, {force: true, recursive: true}));
  const run = runPlacedTestFiles(files, {
    env: {}, write: () => {}, checkBase: () => sha, commitAt: () => sha,
    now: () => nowMs,
    controllerHeadroom: () => ({fit: false, reason: 'hot'}),
    discover: async () => ({machines: [worker]}),
    planCosts: () => files.map((name) => ({file: name, jobs: 1, ms: 20_000, lane: 'ordinary'})),
    runLocal: (list) => {
      localFiles.push(...list); return 0;
    },
    runRemote: (batch, options) => nativeShard(batch, options, {
      root, args: ['', '', '', '', ''], bundleFor: () => null,
      script: (list, head) => placementScript(list, true, head),
      call: async () => {
        remoteCalls += 1;
        remoteFiles.push(...batch.files);
        if (remoteCalls === 1) nowMs += 6 * 60_000;
        return {status: 0, log: okBatchLog(batch.files)};
      },
    }),
  });
  return run.then((status) => ({
    status, files, remoteFiles, localFiles, get remoteCalls() {
      return remoteCalls;
    },
  }));
}

test('multi-batch native runs >5m refresh live telemetry cleanly and fail closed without uncertain corruption when refresh fails',
  async (t) => {
    // 1. Live refresh succeeds after 6-minute Batch 1 -> Batch 2 runs remotely and exits 0.
    let refreshes = 0;
    const healthy = await makeSixtyFileRun(t, {
      refreshTelemetry: async (nowMs) => {
        refreshes += 1;
        return {bootId: 'boot', thermal: 'measured', probedAt: nowMs};
      },
    });
    assert.equal(healthy.status, 0);
    assert.equal(refreshes, 1);
    assert.equal(healthy.remoteCalls, 2);
    assert.equal(healthy.remoteFiles.length, 60);
    assert.deepEqual(healthy.localFiles, []);

    // 2. Refresh fails / returns stale telemetry -> Batch 2 refused BEFORE call(...) and finishes locally (exit 0).
    const staleRefresh = await makeSixtyFileRun(t, {
      refreshTelemetry: async (nowMs) => ({
        bootId: 'boot', thermal: 'measured', probedAt: nowMs - DEFAULT_MAX_TELEMETRY_AGE_MS - 10_000,
      }),
    });
    assert.equal(staleRefresh.status, 0);
    assert.equal(staleRefresh.remoteCalls, 1, 'stale Batch 2 must refuse preflight BEFORE call(...)');
    assert.equal(staleRefresh.remoteFiles.length, 48);
    assert.equal(staleRefresh.localFiles.length, 12);
    assert.deepEqual([...staleRefresh.remoteFiles, ...staleRefresh.localFiles].sort(),
      [...staleRefresh.files].sort());

    // 3. Refresh reports rebooted bootId -> Batch 2 refused BEFORE call(...) and finishes locally (exit 0).
    const rebooted = await makeSixtyFileRun(t, {
      refreshTelemetry: async (nowMs) => ({
        bootId: 'boot-after-reboot', thermal: 'measured', probedAt: nowMs,
      }),
    });
    assert.equal(rebooted.status, 0);
    assert.equal(rebooted.remoteCalls, 1, 'mismatched bootId must refuse preflight BEFORE call(...)');
    assert.equal(rebooted.localFiles.length, 12);
  });

test('production assign/startShard threads per-shard requires into nativeShard requiredTools and refuses missing tools before transport',
  async (t) => {
    const costs = [
      {file: 'test/needs-psql.test.js', jobs: 1, ms: 120_000, lane: 'external-toolchain', requires: ['exec:psql', 'exec:helm']},
      {file: 'test/needs-helm.test.js', jobs: 1, ms: 120_000, lane: 'external-toolchain', requires: ['exec:helm']},
      {file: 'test/plain.test.js', jobs: 1, ms: 120_000, lane: 'ordinary'},
    ];
    const workerWithPsql = validMachine({capability: {tools: {git: true, helm: true, psql: true}}});
    const workerMissingPsql = validMachine({
      capability: {tools: {git: true, helm: true, psql: false}},
    });

    // 1. runBatches assign attaches deduplicated sorted requires onto the shard.
    const assigned = [];
    await runBatches({
      shards: [{machine: workerMissingPsql, files: costs.map((c) => c.file)}],
      costs, fits: () => true, jobsOn: () => 1, setupMs: 0, cancelled: () => false,
      run: async (batch) => {
        assigned.push(batch); return true;
      },
    });
    assert.deepEqual(assigned[0].requires, ['exec:helm', 'exec:psql']);

    // 2. Real runPlacedTestFiles -> runBatches/assign -> startShard -> nativeShard forwards requiredTools
    //    and refuses missing tools BEFORE call(...), cleanly routing unstarted files to controller.
    const root = mkdtempSync(join(tmpdir(), 'harnessd-req-tools-'));
    t.after(() => rmSync(root, {force: true, recursive: true}));
    let transportCalls = 0;
    const seenRequiredTools = [];
    const localRan = [];
    const status = await runPlacedTestFiles(costs.map((c) => c.file), {
      env: {}, write: () => {}, checkBase: () => sha, commitAt: () => sha,
      now: () => FIXED_NOW_MS,
      controllerHeadroom: () => ({fit: false, reason: 'hot'}),
      controllerCapability: {tools: {git: true, helm: true, psql: true}},
      discover: async () => ({machines: [workerWithPsql]}),
      planCosts: () => costs,
      runLocal: (list) => {
        localRan.push(...list); return 0;
      },
      runRemote: (batch, options) => {
        seenRequiredTools.push({shardRequires: batch.requires, optionTools: options.requiredTools});
        return nativeShard({...batch, machine: workerMissingPsql}, options, {
          root, args: ['', '', '', '', ''], bundleFor: () => null,
          script: (list, head) => placementScript(list, true, head),
          call: async () => {
            transportCalls += 1;
            return {status: 0, log: okBatchLog(batch.files)};
          },
        });
      },
    });
    assert.equal(status, 0);
    assert.equal(transportCalls, 0, 'nativeShard must refuse missing shard tool BEFORE invoking call(...)');
    assert.deepEqual(seenRequiredTools, [{
      shardRequires: ['exec:helm', 'exec:psql'],
      optionTools: ['exec:helm', 'exec:psql'],
    }]);
    assert.deepEqual(localRan.sort(), costs.map((c) => c.file).sort());
  });

test('nativeShard records PROVEN_BUSY reconciliation + STATE.BUSY shard invocation superseded by passing peer with verifyNativeBindings',
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'harnessd-busy-shard-'));
    t.after(() => rmSync(dir, {force: true, recursive: true}));
    const ledgerPath = join(dir, 'ledger.ndjson');
    const nativeDir = join(dir, 'native-work');
    const ctrlGen = 'ecf9288d-8542-4a8e-b42a-d62b3609c233';
    const workerGenA = '27cbcac1-581d-4935-95a3-2a9475a105ca';
    const workerGenB = '3f99824d-7a86-4729-962b-ae548c4627af';
    const attemptId = '11111111-1111-4111-8111-111111111111';
    const busyReqId = '62a5f267-67d0-4a5c-86f3-b57e5bb4263c';
    const passReqId = '22222222-2222-4222-8222-222222222222';
    const intentDigest = 'a'.repeat(64);
    const planDigest = 'b'.repeat(64);
    const tree = 'c'.repeat(40);
    const base = 'd'.repeat(40);
    const expectations = {expectedTests: [file]};
    createFleetAccountingLedger({
      attemptId, head: sha, tree, base, planDigest,
      allowedHosts: ['alpha', 'beta'], expectations, outputPath: ledgerPath,
    });
    const env = {
      [FLEET_ACCOUNTING_ENV]: ledgerPath,
      [FLEET_ATTEMPT_ENV]: attemptId,
      [FLEET_PLAN_DIGEST_ENV]: planDigest,
    };
    const busyEnvelope = {
      schema: 'harnessd-native-error/v1', code: 'NATIVE_HOST_BUSY', state: 'BUSY',
      reason: 'PHYSICAL_LOCK_BUSY', retryable: true, action: 'REPLAN_OR_WAIT',
      host: 'alpha', generation: ctrlGen, worker: workerGenA,
      requestId: busyReqId, intentDigest, execution_scope_closed: true,
      workload_started: false, source_execution_started: false,
      lease_acquired: false, lease_released: true, host_lock_free_guaranteed: false,
      clientAborted: false, deadlineExceeded: false, terminalRetained: true,
    };
    const busyTerminal = {
      job_id: busyReqId, requestId: busyReqId, host: 'alpha', generation: workerGenA,
      intentDigest, state: 'BUSY', reason: 'PHYSICAL_LOCK_BUSY', retryable: true,
      cancelRequested: false, execution_scope_closed: true, workload_started: false,
      source_execution_started: false, lease_acquired: false, lease_released: true,
      host_lock_free_guaranteed: false, exit_code: null, outcome_known: true,
    };
    const passTerminal = {
      job_id: passReqId, host: 'beta', generation: workerGenB, intentDigest,
      state: 'COMPLETE', exit_code: 0, execution_scope_closed: true, lease_released: true,
    };
    const {mkdirSync} = await import('node:fs');
    mkdirSync(nativeDir, {recursive: true});
    writeFileSync(join(nativeDir, `${busyReqId}.binding`), JSON.stringify({
      request: {requestId: busyReqId, host: 'alpha', generation: ctrlGen},
      worker: workerGenA, digest: intentDigest,
    }));
    writeFileSync(join(nativeDir, `${busyReqId}.terminal`), JSON.stringify(busyTerminal));
    writeFileSync(join(nativeDir, `${passReqId}.binding`), JSON.stringify({
      request: {requestId: passReqId, host: 'beta', generation: ctrlGen},
      worker: workerGenB, digest: intentDigest,
    }));
    writeFileSync(join(nativeDir, `${passReqId}.terminal`), JSON.stringify(passTerminal));

    const testContract = {
      NATIVE_ERROR_PREFIX: 'HARNESSD_ERROR_JSON ', NATIVE_ERROR_SCHEMA: 'harnessd-native-error/v1',
      parseNativeErrorEnvelope: (text) => {
        const line = String(text || '').split('\n').find((l) => l.startsWith('HARNESSD_ERROR_JSON '));
        return line ? JSON.parse(line.slice(20)) : null;
      },
      verifyNativeBusyOutcome: (e, term) =>
        e?.code === 'NATIVE_HOST_BUSY' && term?.state === 'BUSY' && term.job_id === e.requestId &&
        term.execution_scope_closed === true && term.workload_started === false &&
        term.lease_released === true,
      isObservedHostEligible: () => true,
    };

    const machineA = validMachine({
      name: 'alpha', target: {host: 'alpha', endpoint: 'peer@alpha', worker: workerGenA, generation: ctrlGen},
    });
    const machineB = validMachine({
      name: 'beta', target: {host: 'beta', endpoint: 'peer@beta', worker: workerGenB, generation: ctrlGen},
    });

    const busyRes = await nativeShard(
      {machine: machineA, files: [file]},
      {sha, tree, base, deadlineMs: 2000, now: () => FIXED_NOW_MS, env},
      {
        root: dir, args: ['', '', '', '', ''], bundleFor: () => null, contract: testContract,
        script: (list, head) => placementScript(list, true, head),
        call: async (req) => {
          if (req.op === 'status') return busyTerminal;
          throw Object.assign(new Error('PHYSICAL_LOCK_BUSY'), {
            requestId: busyReqId,
            errorJsonLines: [`HARNESSD_ERROR_JSON ${JSON.stringify(busyEnvelope)}`],
          });
        },
      },
    ).done;
    assert.equal(busyRes.status, 98);
    assert.equal(busyRes.busyVerified, true);

    const passRes = await nativeShard(
      {machine: machineB, files: [file]},
      {sha, tree, base, deadlineMs: 2000, now: () => FIXED_NOW_MS, env},
      {
        root: dir, args: ['', '', '', '', ''], bundleFor: () => null, contract: testContract,
        script: (list, head) => placementScript(list, true, head),
        call: async () => ({
          id: passReqId, status: 0, log: okBatchLog([file]), result: passTerminal,
        }),
      },
    ).done;
    assert.equal(passRes.status, 0);

    const loaded = readFleetAccountingLedger(ledgerPath);
    assert.equal(loaded.reconciliations.length, 1);
    assert.equal(loaded.invocations.length, 2);
    assert.equal(loaded.invocations[0].terminalState, 'BUSY');
    assert.equal(loaded.invocations[0].exitCode, null);
    assert.deepEqual(loaded.invocations[0].files, [file]);
    const verified = verifyFleetAccounting({
      ledgerPath, expectedHead: sha, expectedTree: tree, expectedBase: base,
      expectedAttemptId: attemptId, expectedPlanDigest: planDigest,
      allowedHosts: ['alpha', 'beta'], expectations,
      nativeStateDir: nativeDir, verifyNativeBindings: true,
    });
    assert.equal(verified.ok, true, verified.problems.join('; '));
    assert.equal(verified.firstFailure, null);
  });

test('observeNativeFleet invokes op: refresh-thermal ONLY when thermalRefreshNeeded === true, never on QUARANTINED/hot/unknown hosts, and tolerates NATIVE_ACTION_UNAVAILABLE',
  async () => {
    const ctrlGen = 'ecf9288d-8542-4a8e-b42a-d62b3609c233';
    const mkHost = (host, worker, overrides = {}) => ({
      host, worker, workerGeneration: worker, generation: ctrlGen, endpoint: `peter@${host}`,
      state: 'READY', target: null, workerState: 'READY', generationMatch: true,
      eligible: true, capabilities: ['command', 'process-cluster'],
      executionPolicy: {mode: 'sensor-required', cadence_ms: 0, max_concurrency: 1},
      thermal: {outcome: 'READY'}, thermalReason: null,
      occupancy: {advisory: true, state: 'FREE', reason: null},
      ...overrides,
    });
    const testContract = {
      NATIVE_ERROR_PREFIX: 'HARNESSD_ERROR_JSON ', NATIVE_ERROR_SCHEMA: 'harnessd-native-error/v1',
      parseNativeErrorEnvelope: () => null,
      verifyNativeBusyOutcome: () => false,
      isObservedHostEligible: (h, ep) => Boolean(
        h?.state === 'READY' && h.worker_state === 'READY' && h.generation_match === true &&
        h.eligible === true && ep && h.thermal?.outcome === 'READY',
      ),
    };

    const makeMixedReply = (tvReady) => ({
      generation: ctrlGen, advisory: true,
      hosts: [
        mkHost('tv-dator', '8fef86c2-482f-4361-8c93-13ba699d82b7', tvReady ? {} : {
          state: 'COOLING', workerState: 'COOLING', eligible: false,
          thermal: {outcome: 'READY', observations: {cpu: {millidegrees: 55_000}}},
          storedThermalReason: 'THERMAL_ABORT:cpu', thermalRefreshNeeded: true,
        }),
        mkHost('warm-cooling-host', '11111111-1111-4111-8111-000000000004', {
          state: 'COOLING', workerState: 'COOLING', eligible: false,
          thermal: {outcome: 'READY', observations: {cpu: {millidegrees: 65_000}}},
          storedThermalReason: 'THERMAL_ABORT:cpu', thermalRefreshNeeded: true,
        }),
        mkHost('hot-host', '11111111-1111-4111-8111-000000000001', {
          workerState: 'COOLING', eligible: false,
          thermal: {outcome: 'COOLING'}, storedThermalReason: 'CPU_HOT', thermalRefreshNeeded: true,
        }),
        mkHost('quarantined-host', '11111111-1111-4111-8111-000000000002', {
          state: 'QUARANTINED', workerState: 'COOLING', eligible: false,
          thermal: {outcome: 'READY'}, thermalRefreshNeeded: true,
        }),
        mkHost('unknown-host', '11111111-1111-4111-8111-000000000003', {
          workerState: 'COOLING', generationMatch: false, eligible: false,
          thermal: {outcome: 'READY'}, thermalRefreshNeeded: true,
        }),
        mkHost('adam-laptop', '27cbcac1-581d-4935-95a3-2a9475a105ca'),
      ],
    });

    // 1. Read-only inspection exposes thermalRefreshNeeded & storedThermalReason safely
    const ro = await observeNativeFleet({
      contract: testContract, refreshThermal: false,
      call: async () => makeMixedReply(false),
    });
    const byHost = new Map(ro.hosts.map((h) => [h.host, h]));
    assert.equal(byHost.get('tv-dator').thermalRefreshNeeded, true);
    assert.equal(byHost.get('tv-dator').storedThermalReason, 'THERMAL_ABORT:cpu');
    assert.equal(byHost.get('warm-cooling-host').thermalRefreshNeeded, false);
    assert.equal(byHost.get('hot-host').thermalRefreshNeeded, false);
    assert.equal(byHost.get('quarantined-host').thermalRefreshNeeded, false);
    assert.equal(byHost.get('unknown-host').thermalRefreshNeeded, false);
    assert.equal(byHost.get('adam-laptop').thermalRefreshNeeded, false);

    // 2. Active observation invokes refresh-thermal ONLY for tv-dator, then re-observes ONCE
    const refreshedHosts = [];
    let occCount = 0;
    const afterRefresh = await observeNativeFleet({
      contract: testContract,
      call: async (req) => {
        if (req.op === 'refresh-thermal') {
          refreshedHosts.push(req.host);
          return {refreshed: true};
        }
        occCount += 1;
        return makeMixedReply(occCount >= 2);
      },
    });
    assert.deepEqual(refreshedHosts, ['tv-dator']);
    assert.equal(occCount, 2);
    const tvAfter = afterRefresh.hosts.find((h) => h.host === 'tv-dator');
    assert.equal(tvAfter.workerState, 'READY');
    assert.equal(tvAfter.eligible, true);

    // 3. Pre-rollout NATIVE_ACTION_UNAVAILABLE is tolerated gracefully without throwing
    let preRolloutOcc = 0;
    const preRollout = await observeNativeFleet({
      contract: testContract,
      call: async (req) => {
        if (req.op === 'refresh-thermal') throw new Error('NATIVE_ACTION_UNAVAILABLE');
        preRolloutOcc += 1;
        return makeMixedReply(false);
      },
    });
    assert.equal(preRolloutOcc, 1);
    assert.equal(preRollout.hosts.find((h) => h.host === 'tv-dator').thermalRefreshNeeded, true);

    const directUnavail = await refreshNativeHostThermal('tv-dator', {
      call: async () => {
        throw new Error('NATIVE_ACTION_UNAVAILABLE');
      },
    });
    assert.equal(directUnavail.refreshed, false);
    assert.equal(directUnavail.unavailable, true);
  });

test('post-task wave rest yields hot workers safely without stranding tasks', async () => {
  const tv = {host: 'tv-dator', tools: {java: false}};
  const gamla = {host: 'adams-gamla', tools: {java: false}};
  const adam = {host: 'adam-laptop', tools: {java: true}};
  const task = {id: 'unused-exports', needsJava: false};
  const matches = (w, t) => !t.needsJava || w.tools.java;
  const hotEntry = (host, mC) => ({
    host, state: 'READY', thermal: {outcome: 'READY', observations: {cpu: {millidegrees: mC}}},
  });
  const observeHotTv = async () => ({
    hosts: [hotEntry('tv-dator', 71000), hotEntry('adams-gamla', 38000)],
  });
  const active = new Set([tv, gamla]);
  assert.equal(await shouldRestWaveWorkerAfterTask({
    worker: tv, activeWorkers: active, remainingTasks: [task],
    workerMatches: matches, observe: observeHotTv,
  }), true);
  assert.equal(active.has(tv), false);
  assert.equal(await shouldRestWaveWorkerAfterTask({
    worker: gamla, activeWorkers: new Set([tv, gamla]), remainingTasks: [task],
    workerMatches: matches, observe: observeHotTv,
  }), false);
  // Two simultaneously hot workers must never both step aside and orphan the queue.
  const bothActive = new Set([tv, gamla]);
  const observeBothHot = async () => ({
    hosts: [hotEntry('tv-dator', 71000), hotEntry('adams-gamla', 66000)],
  });
  const [r1, r2] = await Promise.all([
    shouldRestWaveWorkerAfterTask({
      worker: tv, activeWorkers: bothActive, remainingTasks: [task],
      workerMatches: matches, observe: observeBothHot,
    }),
    shouldRestWaveWorkerAfterTask({
      worker: gamla, activeWorkers: bothActive, remainingTasks: [task],
      workerMatches: matches, observe: observeBothHot,
    }),
  ]);
  assert.equal([r1, r2].filter(Boolean).length, 1);
  assert.equal(bothActive.size, 1);
  // Scarce capability owner must never step aside when no active peer matches.
  assert.equal(await shouldRestWaveWorkerAfterTask({
    worker: adam, activeWorkers: new Set([adam, gamla]),
    remainingTasks: [{id: 'model-contracts', needsJava: true}],
    workerMatches: matches,
    observe: async () => ({hosts: [hotEntry('adam-laptop', 72000)]}),
  }), false);
});

test('remoteWorkerJobsCap serializes heavily throttled workers (factor >= 4)', () => {
  const memKiB = 16 * 1024 * 1024;
  const cap = {thermal: 'measured'};
  assert.equal(remoteWorkerJobsCap({cores: 8, memKiB, factor: 1.5, capability: cap}), 2);
  assert.equal(remoteWorkerJobsCap({cores: 8, memKiB, factor: 6.3, capability: cap}), 1);
  assert.equal(remoteWorkerJobsCap({cores: 8, memKiB, factor: 4, capability: cap}), 1);
});

test('runBatches yields hot workers via shouldRest so cooler peers steal remaining batches', async () => {
  const tv = {name: 'tv-dator', host: 'tv-dator', factor: 1.4, tier: 0, capability: {}};
  const gamla = {name: 'adams-gamla', host: 'adams-gamla', factor: 2.5, tier: 0, capability: {}};
  const tvFiles = Array.from({length: 60}, (_, i) => `test/unit/tv-${i}.test.js`);
  const gamlaFiles = ['test/unit/gamla-0.test.js'];
  const costs = [...tvFiles, ...gamlaFiles].map((f) => ({file: f, jobs: 1, ms: 1000}));
  const seen = [];
  const pending = await runBatches({
    shards: [{machine: tv, files: tvFiles}, {machine: gamla, files: gamlaFiles}],
    costs, fits: () => true, jobsOn: () => 1, setupMs: 0, cancelled: () => false,
    run: async (batch) => {
      seen.push({host: batch.machine.host, count: batch.files.length});
      if (batch.machine === gamla) await new Promise((r) => setTimeout(r, 20));
      return true;
    },
    shouldRest: ({machine, activeMachines, remainingBatches}) => shouldRestWaveWorkerAfterTask({
      worker: machine, activeWorkers: activeMachines, remainingTasks: remainingBatches,
      workerMatches: () => true,
      observe: async () => ({
        hosts: [
          {host: 'tv-dator', state: 'READY', thermal: {outcome: 'READY', cpuCelsius: 72}},
          {host: 'adams-gamla', state: 'READY', thermal: {outcome: 'READY', cpuCelsius: 38}},
        ],
      }),
    }),
  });
  assert.deepEqual(pending, []);
  assert.equal(seen.filter((s) => s.host === 'tv-dator').length, 1);
  assert.equal(seen.filter((s) => s.host === 'adams-gamla').length, 2);
});

test('runDecision only injects LAGRANGE_FLEET_PLAN_DIGEST in fleet or accounting mode while keeping mismatch refusal', () => {
  const digest = 'a'.repeat(64);
  const plan = {
    kind: 'PRECISE', changedPaths: ['package.json'], tests: [],
    refusals: [], refusalCode: null, runLiveE2e: false, inert: true,
  };
  const decision = {mode: 'change-proof', reasons: []};
  const runWith = (env) => {
    let seen = null;
    const status = runDecision(plan, decision, {
      env, effective: {ok: true, planDigest: digest}, head: () => sha,
      checkoutRoot: process.cwd(), reportRoot: process.cwd(),
      clearScope: () => {}, writeScope: () => {}, write: () => {},
      runCone: () => 0, runLiveE2e: () => 0,
      runDuplication: ({env: childEnv}) => {
        seen = childEnv[FLEET_PLAN_DIGEST_ENV];
        return 0;
      },
    });
    return {status, seen};
  };
  // Local/auto CI without fleet accounting must not leak LAGRANGE_FLEET_PLAN_DIGEST.
  assert.deepEqual(runWith({}), {status: 0, seen: undefined});
  assert.deepEqual(runWith({LAGRANGE_PLACEMENT: 'local'}), {status: 0, seen: undefined});
  // Fleet-only mode and explicit fleet accounting receive the authoritative digest.
  assert.deepEqual(runWith({LAGRANGE_PLACEMENT: 'fleet'}), {status: 0, seen: digest});
  assert.deepEqual(
    runWith({[FLEET_ACCOUNTING_ENV]: '/tmp/ledger.ndjson'}),
    {status: 0, seen: digest},
  );
  // Pre-injected mismatched digest still fails closed even in local mode.
  assert.throws(
    () => runWith({LAGRANGE_PLACEMENT: 'local', [FLEET_PLAN_DIGEST_ENV]: 'b'.repeat(64)}),
    /authoritative planDigest mismatch/u,
  );
});

test('runTestFiles strips inherited LAGRANGE_FLEET_* control-plane env vars from child test processes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lagrange-strip-fleet-env-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const testFile = join(dir, 'check-fleet-env.test.js');
  writeFileSync(
    testFile,
    'import assert from \'node:assert/strict\';\n' +
    'import {test} from \'node:test\';\n' +
    'test(\'no leaked fleet env\', () => {\n' +
    '  const leaked = Object.keys(process.env).filter((k) => k.startsWith(\'LAGRANGE_FLEET_\'));\n' +
    '  assert.deepEqual(leaked, []);\n' +
    '});\n',
    'utf8',
  );
  const summary = await runTestFiles([testFile], {
    cwd: dir,
    resultsDirectory: join(dir, 'results'),
    jobs: 1,
    print: false,
    env: {
      [FLEET_PLAN_DIGEST_ENV]: 'c'.repeat(64),
      [FLEET_ACCOUNTING_ENV]: '/tmp/outer-ledger.ndjson',
      [FLEET_ATTEMPT_ENV]: '11111111-1111-4111-8111-111111111111',
      LAGRANGE_FLEET_SESSION_CACHE_PATH: '/tmp/outer-session.json',
    },
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.passed, 1);
  assert.equal(summary.failed, 0);
});
