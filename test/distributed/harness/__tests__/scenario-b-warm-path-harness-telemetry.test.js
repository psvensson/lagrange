/**
 * Scenario B warm-path harness telemetry (quest
 * scenario-b-warm-path-phase-telemetry): per-request physical HTTP ingress
 * endpoint attribution alongside logical endpoint, window-aligned node and
 * resource diagnostics matching Scenario A, cluster-level receiverPhases and
 * requestCells summaries, recordable cursor stripping, negative controls for
 * explicit absence, and behaviour-neutrality of workload accounting.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {createCallCellTelemetryAnswerBuilder} from
  '../../../../src/admin/admin-call-cell-telemetry-answer.js';
import {createCallCellTelemetryStore} from
  '../../../../src/diagnostics/call-cell-telemetry.js';
import {
  createBenchmarkConnectionRegistry,
  createBenchmarkOutcomeAdapter,
  createTrackedHttpServiceClientFactory,
} from '../benchmark-oltp-attempt-capture.js';
import {runOpenLoopOltpStep} from '../oltp-open-loop-step-owner.js';
import {
  COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
  buildComparativeCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {COMPARATIVE_TARGET} from '../real-product-cluster-deployers.js';
import {runComparativeCampaign} from '../comparative-benchmark-campaign-runner.js';
import {createFakeOltpProduct} from './real-product-workload-driver-fake-product.js';
import {
  computeRunObservationsDigest,
  validateCampaignHeader,
  validateRunRecord,
} from '../raw-observation-record.js';
import {
  createTransactionTelemetryCollectors,
} from '../raw-observation-transaction-telemetry.js';
import {executeBenchmarkWorkload} from '../real-product-workload-drivers.js';
import {
  SCENARIO_B_TELEMETRY_STATUS,
} from '../scenario-b-call-cell-telemetry.js';
import {SCENARIO_B_TARGET_ID} from '../scenario-b-configuration-registry.js';
import {describeScenarioBWorkloadIdentity} from '../scenario-b-run.js';
import {
  captureScenarioBPostWindow,
  captureScenarioBPreWindow,
  recordableScenarioBWindowTelemetry,
} from '../scenario-b-window-aligned-node-diagnostics.js';
import {
  arrayFind, arrayFindIndex, arrayIncludes, arrayMap, arrayPush, stringIncludes,
} from '../real-product-captured-intrinsics.js';

import {observeSqlPhases, transactionFixture} from './scenario-b-transaction-fixture.js';

const RAW_CURSOR_KEYS = Object.freeze([
  'capturedAt',
  'preMeasurementNodes',
  'postMeasurementTransactions',
  'postMeasurementResourceDiagnostics',
  'postMeasurementRaftDurabilitySnapshots',
]);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildPlacementPayload(nodeIds) {
  const tables = [
    'accounts', 'merchants', 'devices', 'account_events',
    'merchant_events', 'device_events', 'related_accounts', 'risk_decisions',
  ];
  const partitionsById = {};
  for (let i = 0; i < tables.length; i += 1) {
    for (let part = 1; part <= 2; part += 1) {
      const partitionId = `${tables[i]}-p${part}`;
      partitionsById[partitionId] = {
        partitionId,
        tableName: tables[i],
        leaderNodeId: nodeIds[(i + part - 1) % nodeIds.length],
        replicas: arrayMap(nodeIds, (nodeId) => ({nodeId, status: 'active'})),
      };
    }
  }
  return {nodeId: nodeIds[0], partitionsById};
}

function buildServiceDiagnosticsAnswer(sampleId, cpuPercent) {
  return {
    diagnostics: {
      resources: {
        latest: {
          sampleId,
          process: {
            sampleIntervalMs: 1000,
            eventLoopDelayMs: 1.5,
            eventLoopUtilizationPercent: 25.0,
            mainThreadCpuPercent: cpuPercent,
            processCpuCores: cpuPercent / 100,
            hostCpuUtilizationPercent: cpuPercent / 4,
          },
          io: {writeBytesDelta: 2048, writeBytesPerSec: 1024},
        },
      },
    },
  };
}

function recordWarmPhaseSamples(store, nodeIndex) {
  store.recordInvocation({
    failureCode: 'none',
    totalMs: 30 + nodeIndex,
    shardDispatchMs: 12 + nodeIndex,
    reduceMs: 4,
    selectedPartitionCount: 2,
    peakConcurrentShardRuns: 2,
    bytesEmittedAsPartials: 128,
    readyCellHits: 1,
    activationLeasesPublished: 0,
  });
  store.recordReceiverPhases({
    admissionMs: 2 + nodeIndex,
    exportName: 'run',
    healthMs: 1,
    inputReadMs: 3,
    invokeMs: 8 + nodeIndex,
    succeeded: true,
    totalMs: 14 + nodeIndex,
    workerCpuMs: 1.5 + nodeIndex,
  });
  store.recordReceiverPhases({
    admissionMs: 1,
    exportName: 'reduce',
    healthMs: 0.5,
    inputReadMs: 0,
    invokeMs: 4,
    succeeded: true,
    totalMs: 6,
    workerCpuMs: 0.5,
  });
  store.recordRequestCellInvocation({
    claimInsertMs: 5 + nodeIndex,
    driverMs: 20,
    ingress: nodeIndex === 0 ? 'local' : 'forwarded',
    kind: 'claimed',
    settlement: 'completed',
    settleUpdateMs: 6 + nodeIndex,
    totalMs: 32 + nodeIndex,
  });
}

function buildFullNodeDiagnosticsRuntime(nodeSpecs) {
  const events = [];
  const transactions = new Map(arrayMap(nodeSpecs, (s) =>
    [s.address, transactionFixture(s.nodeId)]));
  const stores = new Map();
  const builders = new Map();
  const serviceCallCount = new Map();
  for (const spec of nodeSpecs) {
    stores.set(spec.address, createCallCellTelemetryStore());
    builders.set(spec.address, createCallCellTelemetryAnswerBuilder({
      nodeId: spec.nodeId, bootIncarnation: spec.bootIncarnation ?? 1,
    }));
    serviceCallCount.set(spec.address, 0);
  }
  const placement = buildPlacementPayload(arrayMap(nodeSpecs, (s) => s.nodeId));
  let callCellsFetches = 0;
  let samplesRecorded = false;

  const fetchTelemetryHttpJson = async ({address, url}) => {
    if (stringIncludes(url, '/api/admin/diagnostics/partitions?view=placement')) {
      return {status: 200, json: placement};
    }
    if (stringIncludes(url, '/api/admin/diagnostics/call-cells')) {
      callCellsFetches += 1;
      if (callCellsFetches > nodeSpecs.length && !samplesRecorded) {
        samplesRecorded = true;
        for (let i = 0; i < nodeSpecs.length; i += 1) {
          recordWarmPhaseSamples(stores.get(nodeSpecs[i].address), i);
        }
      }
      const {answer} = builders.get(address)({
        sqlQueryEngine: {callCellTelemetry: stores.get(address)},
      });
      return {status: 200, json: answer};
    }
    if (stringIncludes(url, '/api/admin/diagnostics/transactions')) {
      const json = transactions.get(address).answer(url);
      if (address === nodeSpecs[0].address) arrayPush(events, json.sinceSequence);
      return {status: 200, json};
    }
    if (stringIncludes(url, '/api/admin/diagnostics/services')) {
      const count = (serviceCallCount.get(address) ?? 0) + 1;
      serviceCallCount.set(address, count);
      return {status: 200, json: buildServiceDiagnosticsAnswer(count, samplesRecorded ? 42 : 15)};
    }
    return {status: 404, json: null};
  };

  return {fetchTelemetryHttpJson, transactions, events};
}

function buildCampaignDeps(executeWorkloadRun, nodeSpecs, fetchHttpJson) {
  const appended = [];
  const manifest = buildComparativeCampaignManifest({
    campaignId: 'warm-phase-telemetry-camp',
    profile: COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
    targets: [COMPARATIVE_TARGET.LAGRANGE],
  });
  const collectors = createTransactionTelemetryCollectors({
    fetchHttpJson, collectServiceDiagnostics: true,
  });
  const roles = arrayMap(nodeSpecs, (s, idx) => ({
    role: 'lagrange-node', host: s.address, containerId: `ctr-${idx + 1}`, nodeId: s.nodeId,
  }));
  const products = arrayMap(roles, (r) => ({
    product: 'lagrange', role: r.role, host: r.host, containerId: r.containerId,
    imageRef: 'lagrange:cand', imageId: `sha256:${'a'.repeat(64)}`,
    repoDigest: `lagrange@sha256:${'c'.repeat(64)}`,
    contentIdentity: `sha256:${'b'.repeat(64)}`, entrypoint: ['/nodejs/bin/node'],
    cmd: ['src/index.js'], imageStore: 'containerd', provenance: 'local:lagrange:cand',
    reportedVersion: '0.4.4', startedAt: '2026-12-11T00:00:00.000Z',
  }));
  const deployment = {
    targetId: 'lagrange', topology: '3-node', runClass: 'research',
    hosts: arrayMap(nodeSpecs, (s, idx) => ({
      hostId: s.nodeId, ip: s.address, hostname: `${s.nodeId}.lan`,
      bootId: `boot-${idx + 1}`, cpus: 8, memGb: 32,
    })),
    roles,
    storage: arrayMap(roles, (r) => ({
      containerId: r.containerId, mount: '/data', kind: 'host-volume',
    })),
    readiness: {state: 'ready', observedAt: '2026-12-11T00:00:00.000Z'},
    endpoint: {host: nodeSpecs[0].address, port: 5432, containerId: 'ctr-1', protocol: 'postgresql'},
    placement: null,
    identity: {products},
    events: [{kind: 'containers-started', at: '2026-12-11T00:00:00.000Z'}],
  };
  const header = {
    executionTarget: 'lab',
    harness: {
      gitCommit: '0'.repeat(40), checkoutDirty: false,
      driverSourceSha256: '1'.repeat(64), adapterIds: ['lagrange-scenario-b'],
    },
    physicalHosts: deployment.hosts,
  };
  const deps = {
    now: () => Date.parse('2026-12-11T00:01:00.000Z'),
    deadlineAt: Date.parse('2026-12-11T01:00:00.000Z'),
    recordOwner: {computeRunObservationsDigest, validateCampaignHeader, validateRunRecord},
    appendRecords: (records) => {
      appended.push(...records);
    },
    deployRun: async () => deployment,
    inspectProducts: async () => products,
    teardownRun: async () => ({status: 'closed', removed: [], unclosed: [], complete: true}),
    executeWorkloadRun,
    captureTransactionTelemetryCursor: collectors.captureTransactionTelemetryCursor,
    collectTransactionTelemetryWindow: collectors.collectTransactionTelemetryWindow,
  };
  return {appended, deps, header, manifest};
}

test('HTTP ingress records the actual physical node per request and per retry attempt',
  async () => {
    const evidenceDir = makeTempDir('warm-ingress-');
    try {
      const registry = createBenchmarkConnectionRegistry();
      const logicalEndpoint = '10.166.15.234:5432';
      const httpTargets = [
        {host: '10.166.15.234', port: 8080, logicalEndpoint},
        {host: '10.166.15.235', port: 8080, logicalEndpoint},
        {host: '10.166.15.236', port: 8080, logicalEndpoint},
      ];
      let failOnceOnFirstNode = true;
      const factory = createTrackedHttpServiceClientFactory((options) => ({
        host: options.host,
        port: options.port,
        async connect() {},
        async requestJson(_method, _path, body) {
          if (failOnceOnFirstNode && body.requestId === 'op-3' && options.host === '10.166.15.234') {
            failOnceOnFirstNode = false;
            throw Object.assign(new Error('serialization conflict'), {code: '40001'});
          }
          return {statusCode: 200, json: {decision: 'APPROVE', host: options.host}};
        },
        async end() {},
        destroy() {},
      }), registry);
      const clients = arrayMap(httpTargets, (target) => factory(target));
      for (const client of clients) await client.connect();
      let rr = 0;
      const adapter = {
        async executeTransaction(op) {
          const client = clients[rr % clients.length];
          rr += 1;
          const res = await client.postJson('/risk/decision', {requestId: op.opId});
          return {decision: res.json.decision, observedHost: res.json.host};
        },
      };
      const outcomeAdapter = createBenchmarkOutcomeAdapter(adapter, registry);
      const ops = arrayMap([0, 1, 2, 3, 4, 5], (i) => ({
        opId: `op-${i}`, phase: 'measurement', workerId: 1, sequence: i + 1, kind: 'risk',
      }));
      const step = await runOpenLoopOltpStep(outcomeAdapter, ops, {
        offeredRatePerSec: 1000,
        watchdog: {boundMs: 5000, derivation: {kind: 'test-ingress-attribution'}},
        retrySleep: async () => {},
        evidence: {evidenceDir},
      });
      assert.equal(step.accounting.committed, 6);
      for (const rec of step.records) {
        assert.equal(rec.endpoint, logicalEndpoint,
          'logical endpoint stays unchanged for historical compatibility');
      }
      assert.deepEqual(
        arrayMap(step.records.slice(0, 3), (r) => r.ingressEndpoint),
        ['10.166.15.234:8080', '10.166.15.235:8080', '10.166.15.236:8080'],
        'round-robin HTTP ingress records each physical node distinct from the logical endpoint',
      );
      const retried = step.records[3];
      assert.equal(retried.attempts.length, 2, 'op-3 retried across two ingress nodes');
      assert.equal(retried.attempts[0].ingressEndpoint, '10.166.15.234:8080');
      assert.equal(retried.attempts[1].ingressEndpoint, '10.166.15.235:8080');
      assert.equal(retried.ingressEndpoint, '10.166.15.235:8080',
        'request-level ingressEndpoint tracks the settling attempt');
    } finally {
      fs.rmSync(evidenceDir, {recursive: true, force: true});
    }
  });

async function runWarmCampaign(drift = false) {
  const evidenceDir = makeTempDir('warm-window-');
  try {
    const nodeSpecs = [
      {nodeId: 'node-1', address: '10.0.1.1', bootIncarnation: 1},
      {nodeId: 'node-2', address: '10.0.1.2', bootIncarnation: 1},
      {nodeId: 'node-3', address: '10.0.1.3', bootIncarnation: 1},
    ];
    const product = createFakeOltpProduct();
    const {fetchTelemetryHttpJson, transactions, events} =
      buildFullNodeDiagnosticsRuntime(nodeSpecs);
    const createPgClient = observeSqlPhases(
      product, transactions.get(nodeSpecs[0].address), events, drift,
    );
    let workloadResult;
    const executeWorkloadRun = async () => {
      workloadResult = await executeBenchmarkWorkload({
        targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
        system: 'postgresql',
        scenario: 'scenarioB',
        subkind: COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE.workloadSubkind,
        connection: {endpoint: {host: '127.0.0.1', port: 5432}},
        drivers: {createPgClient},
        telemetryNodes: arrayMap(nodeSpecs, ({nodeId, address}) => ({nodeId, address})),
        runtime: {fetchTelemetryHttpJson},
        plan: {
          offeredRatePerSec: 100, repetition: 1, orderIndex: 0, sweepPlanSha256: null,
          workload: {
            profileId: 'b0-smoke', seed: 20261130, workers: 1,
            warmupOperationsPerWorker: 0, measurementOperationsPerWorker: 4,
            targetGraphShape: 'aggregate-mix',
          },
        },
        evidenceDir,
      });

      const identity = describeScenarioBWorkloadIdentity(
        COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE.workload, 'aggregate-mix',
      );
      return {
        plan: {
          ...COMPARATIVE_SCENARIO_B_V3_RESEARCH_PROFILE,
          operationSliceDigest: identity.operationSliceDigest,
          plannedOperationCounts: identity.plannedOperationCounts,
          warmup: identity.warmup,
          offeredRatePerSec: 10, repetition: 1, orderIndex: 0,
        },
        endpoint: {host: nodeSpecs[0].address, port: 5432},
        harness: {
          gitCommit: '0'.repeat(40), checkoutDirty: false,
          driverSourceSha256: '1'.repeat(64), adapterIds: ['lagrange-scenario-b'],
        },
        dataset: workloadResult.deployment.dataset,
        loadGenerator: {host: '10.0.1.99', nodeVersion: process.version, driverVersions: {}},
        observations: {
          ...workloadResult.observations,
          window: {
            ...workloadResult.observations.window,
            startedAt: '2026-12-11T00:00:00.000Z',
            endedAt: '2026-12-11T00:00:05.000Z',
          },
        },
        windowAlignedTelemetry: workloadResult.windowAlignedTelemetry,
        placement: null,
        correctness: {semanticGate: null, finalState: workloadResult.correctness.finalState},
        cleanup: {closed: true},
      };
    };
    const {appended, deps, header, manifest} = buildCampaignDeps(
      executeWorkloadRun, nodeSpecs, fetchTelemetryHttpJson,
    );
    await runComparativeCampaign({manifest, header, deps});
    const runRec = arrayFind(appended, (r) => r.recordType === 'run');
    assert.ok(runRec, 'campaign persisted the run record');
    validateRunRecord(runRec);
    return {runRec, workloadResult, events};
  } finally {
    fs.rmSync(evidenceDir, {recursive: true, force: true});
  }
}

test('Scenario B window capture attaches receiverPhases, requestCells and Scenario A-aligned ' +
  'node/resource diagnostics while persisting only the compact recordable copy', async () => {
  const {runRec, workloadResult} = await runWarmCampaign();
  const wat = workloadResult.windowAlignedTelemetry;
  assert.ok(wat, 'windowAlignedTelemetry is captured around the measurement window');
  const receiverPhases = wat.callCellTelemetry.clusterDelta.receiverPhases;
  assert.equal(receiverPhases.status, SCENARIO_B_TELEMETRY_STATUS.MEASURED);
  assert.equal(receiverPhases.complete, true);
  assert.equal(receiverPhases.comparableNodeCount, 3);
  assert.equal(receiverPhases.clusterTotals.run.total, 3);
  assert.equal(receiverPhases.clusterTotals.run.histograms.workerCpuMs.sumMs, 1.5 + 2.5 + 3.5);
  assert.equal(receiverPhases.clusterTotals.reduce.total, 3);
  assert.equal(receiverPhases.clusterTotals.reduce.histograms.workerCpuMs.sumMs, 1.5);
  const requestCells = wat.callCellTelemetry.clusterDelta.requestCells;
  assert.equal(requestCells.status, SCENARIO_B_TELEMETRY_STATUS.MEASURED);
  assert.equal(requestCells.complete, true);
  assert.equal(requestCells.clusterTotals.claimedInvocations, 3);
  assert.equal(requestCells.clusterTotals.completedSettlements, 3);
  assert.equal(requestCells.clusterTotals.ingressLocal, 1);
  assert.equal(requestCells.clusterTotals.ingressForwarded, 2);
  assert.equal(requestCells.clusterTotals.histograms.claimInsertMs.sumMs, 5 + 6 + 7);
  assert.equal(requestCells.clusterTotals.histograms.settleUpdateMs.sumMs, 6 + 7 + 8);
  assert.equal(wat.resourceDiagnostics.status, SCENARIO_B_TELEMETRY_STATUS.MEASURED);
  assert.equal(wat.resourceDiagnostics.measuredNodeCount, 3);
  assert.equal(wat.resourceDiagnostics.totalNodeCount, 3);
  assert.equal(wat.resourceDiagnostics.perNode.length, 3);
  assert.equal(wat.resourceDiagnostics.perNode[0].pre.mainThreadCpuPercent, 15);
  assert.equal(wat.resourceDiagnostics.perNode[0].post.mainThreadCpuPercent, 42);
  for (const key of RAW_CURSOR_KEYS) {
    assert.ok(wat[key] !== undefined,
      `raw Scenario A cursor field ${key} is present for the transaction telemetry collector`);
  }
  assert.equal(runRec.observations.transactionTelemetry.status, 'measured',
    'transaction telemetry collector consumed Scenario B window-aligned node diagnostics');
  assert.equal(runRec.observations.transactionTelemetry.nodes.length, 3);
  assert.equal(
    runRec.observations.transactionTelemetry.nodes[0].resourceDiagnostics.mainThreadCpuPercent,
    42,
  );
  const persistedWat = runRec.observations.windowAlignedTelemetry;
  for (const key of RAW_CURSOR_KEYS) {
    assert.equal(Object.hasOwn(persistedWat, key), false,
      `persisted observations.windowAlignedTelemetry drops raw cursor field ${key}`);
  }
  assert.equal(persistedWat.resourceDiagnostics.status, SCENARIO_B_TELEMETRY_STATUS.MEASURED);
  assert.equal(
    persistedWat.callCellTelemetry.clusterDelta.receiverPhases.clusterTotals.run.total, 3,
  );
  assert.equal(
    persistedWat.callCellTelemetry.clusterDelta.requestCells.clusterTotals.ingressForwarded, 2,
  );
  const tampered = {
    ...runRec,
    observations: {
      ...runRec.observations,
      windowAlignedTelemetry: {
        ...persistedWat,
        resourceDiagnostics: {...persistedWat.resourceDiagnostics, measuredNodeCount: 0},
      },
    },
  };
  assert.notEqual(computeRunObservationsDigest(tampered), runRec.rawObservationsDigest,
    'rawObservationsDigest covers the persisted window-aligned diagnostics');
});

test('Scenario B pins the transaction window before final readback', async () => {
  const {runRec, workloadResult, events} = await runWarmCampaign();
  const tx = runRec.observations.transactionTelemetry;
  const {delivery, coordinator} = tx.nodes[0].observations;
  assert.ok(arrayIncludes(events, 'verification'), JSON.stringify(events));
  assert.deepEqual([
    delivery['participantRequestMs.QUERY_READ'].count,
    delivery['participantRequestMs.QUERY_WRITE'].count,
    coordinator['runMs.RECOVERY'].count,
    arrayMap(tx.samples, (s) => s.completionSequence),
  ], [7, 4, 1, [11, 12, 13]], 'exclude the final dataset readback from counters and samples');
  const loadStart = arrayFindIndex(events, (event) => event === 'load');
  const cutoff = arrayFindIndex(events, (event) => event === 10);
  const verification = arrayFindIndex(events, (event) => event === 'verification');
  assert.ok(loadStart >= 0 && cutoff > loadStart);
  assert.ok(cutoff < verification);
  assert.equal(runRec.observations.executedOperationsDigest,
    workloadResult.observations.executedOperationsDigest);
});

test('Scenario B still detects drift in the final dataset readback', async () => {
  const {workloadResult, events} = await runWarmCampaign(true);
  assert.ok(arrayIncludes(events, 'verification'));
  assert.equal(workloadResult.correctness.scenarioBVerification.readOnlyHistoryImmutable, false);
  assert.equal(workloadResult.correctness.finalState.status, 'mismatch');
});

test('negative controls: older nodes, unreachable nodes and failing node diagnostics surface ' +
  'explicit unavailability without fabricating zeros or failing the window', async () => {
  const nodes = [
    {nodeId: 'n1', address: '10.0.2.1'},
    {nodeId: 'n2', address: '10.0.2.2'},
    {nodeId: 'n3', address: '10.0.2.3'},
  ];
  const store1 = createCallCellTelemetryStore();
  const store2 = createCallCellTelemetryStore();
  const build1 = createCallCellTelemetryAnswerBuilder({nodeId: 'n1', bootIncarnation: 1});
  const build2 = createCallCellTelemetryAnswerBuilder({nodeId: 'n2', bootIncarnation: 1});
  let postPhase = false;
  const fetchTelemetryHttpJson = async ({address, url}) => {
    if (stringIncludes(url, '/services') || stringIncludes(url, '/transactions')) {
      throw new Error('admin diagnostics unavailable');
    }
    if (stringIncludes(url, '/partitions?view=placement')) return {status: 404, json: null};
    if (address === '10.0.2.3') return {status: 503, json: null};
    if (address === '10.0.2.1') {
      if (postPhase) recordWarmPhaseSamples(store1, 0);
      return {status: 200, json: build1({sqlQueryEngine: {callCellTelemetry: store1}}).answer};
    }
    const {receiverPhases: _r, requestCells: _q, ...legacyAnswer} =
      build2({sqlQueryEngine: {callCellTelemetry: store2}}).answer;
    return {status: 200, json: legacyAnswer};
  };

  const pre = await captureScenarioBPreWindow(nodes, {fetchTelemetryHttpJson});
  postPhase = true;
  const post = await captureScenarioBPostWindow(pre, {fetchTelemetryHttpJson});
  assert.ok(post, 'failing node diagnostics never fail the window capture');
  assert.equal(post.resourceDiagnostics.status, SCENARIO_B_TELEMETRY_STATUS.UNAVAILABLE);
  const rp = post.callCellTelemetry.clusterDelta.receiverPhases;
  const rc = post.callCellTelemetry.clusterDelta.requestCells;
  assert.equal(rp.status, SCENARIO_B_TELEMETRY_STATUS.MEASURED);
  assert.equal(rp.complete, false);
  assert.equal(rp.comparableNodeCount, 1);
  assert.equal(rp.totalNodeCount, 3);
  assert.deepEqual(arrayMap(rp.unavailableNodes, (u) => u.nodeId).sort(), ['n2', 'n3'],
    'both the older node and the unreachable node are listed unavailable, never counted as 0');
  assert.equal(rc.comparableNodeCount, 1);
  assert.deepEqual(arrayMap(rc.unavailableNodes, (u) => u.nodeId).sort(), ['n2', 'n3']);

  assert.equal(await captureScenarioBPreWindow([], {fetchTelemetryHttpJson}), null);
  assert.equal(await captureScenarioBPostWindow(null, {fetchTelemetryHttpJson}), null);
  assert.equal(recordableScenarioBWindowTelemetry(null), null);
});

test('behaviour-neutral: capturing window telemetry leaves executedOperationsDigest, accounting, ' +
  'request outcomes and final state identical', async () => {
  const dirA = makeTempDir('warm-neutral-a-');
  const dirB = makeTempDir('warm-neutral-b-');
  try {
    const nodeSpecs = [{nodeId: 'node-1', address: '10.0.3.1', bootIncarnation: 1}];
    const {fetchTelemetryHttpJson, events} = buildFullNodeDiagnosticsRuntime(nodeSpecs);
    const sharedPlan = {
      offeredRatePerSec: 100, repetition: 1, orderIndex: 0, sweepPlanSha256: null,
      workload: {
        profileId: 'b0-smoke', seed: 20261130, workers: 1,
        warmupOperationsPerWorker: 0, measurementOperationsPerWorker: 4,
        targetGraphShape: 'aggregate-mix',
      },
    };
    const productA = createFakeOltpProduct();
    const withTelemetry = await executeBenchmarkWorkload({
      targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      system: 'postgresql', scenario: 'scenarioB', subkind: 'aggregate-mix',
      connection: {endpoint: {host: '127.0.0.1', port: 5432}},
      drivers: {createPgClient: productA.createPgClient},
      telemetryNodes: nodeSpecs,
      runtime: {fetchTelemetryHttpJson},
      plan: sharedPlan,
      evidenceDir: dirA,
    });
    assert.deepEqual(events, [0], 'capacity runs do not request unused post-window pages');
    const productB = createFakeOltpProduct();
    const withoutTelemetry = await executeBenchmarkWorkload({
      targetId: SCENARIO_B_TARGET_ID.PG_PLPGSQL_SINGLE_PRIMARY,
      system: 'postgresql', scenario: 'scenarioB', subkind: 'aggregate-mix',
      connection: {endpoint: {host: '127.0.0.1', port: 5432}},
      drivers: {createPgClient: productB.createPgClient},
      plan: sharedPlan,
      evidenceDir: dirB,
    });
    assert.equal(
      withTelemetry.observations.executedOperationsDigest,
      withoutTelemetry.observations.executedOperationsDigest,
    );
    assert.deepEqual(
      withTelemetry.observations.accounting, withoutTelemetry.observations.accounting,
    );
    const normalizeRequestOutcome = (r) => ({
      opId: r.opId,
      outcome: r.outcome,
      retries: r.retries,
      decision: r.effectSummary?.decision,
      totalScoreBps: r.effectSummary?.totalScoreBps,
      actualGraphShape: r.effectSummary?.actualGraphShape,
      stageNames: arrayMap(r.effectSummary?.stageSpans || [], (s) => s.stageName),
    });
    assert.deepEqual(
      arrayMap(withTelemetry.observations.requests, normalizeRequestOutcome),
      arrayMap(withoutTelemetry.observations.requests, normalizeRequestOutcome),
    );
    assert.deepEqual(withTelemetry.correctness.finalState, withoutTelemetry.correctness.finalState);
    assert.ok(withTelemetry.windowAlignedTelemetry);
    assert.equal(withoutTelemetry.windowAlignedTelemetry, undefined);
    assert.equal(Object.hasOwn(withTelemetry.observations.requests[0], 'ingressEndpoint'), false,
      'non-HTTP SQL targets do not emit ingressEndpoint');
  } finally {
    fs.rmSync(dirA, {recursive: true, force: true});
    fs.rmSync(dirB, {recursive: true, force: true});
  }
});
