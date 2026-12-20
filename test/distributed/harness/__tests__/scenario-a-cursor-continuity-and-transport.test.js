// Strict transaction-telemetry cursor identity, continuation, page continuity,
// role pairing (zero index fallback), campaign hygiene, and real HTTP
// multi-trial retained transport payload-reduction + join + custody exercise.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  createTransactionTelemetryAnswerBuilder,
  parseTransactionTelemetryCursor,
} from '../../../../src/admin/admin-transaction-telemetry-answer.js';
import {
  TRANSACTION_OPERATION_KIND,
} from '../../../../src/diagnostics/transaction-telemetry-collection.js';
import {
  createCoordinatorTelemetryStore,
  createTransactionTelemetry,
  distributedTransactionTelemetryReadMethods,
  finalizeTransactionTelemetry,
  queueTransactionOperation,
  settleTransactionOperation,
  startTransactionOperation,
} from '../../../../src/query/distributed/distributed-transaction-telemetry.js';
import {
  createParticipantRequestTelemetryStore,
} from '../../../../src/query/query-executor-delivery-telemetry.js';
import {
  OPERATION_OUTCOME,
  buildBenchmarkAttemptRecord,
  retainBenchmarkResponseEvidence,
} from '../benchmark-operation-outcome.js';
import {BENCHMARK_PROFILE_CLASS} from '../benchmark-workload-dispatch.js';
import {
  COMPARATIVE_SMOKE_PROFILE,
  buildComparativeCampaignManifest,
} from '../comparative-benchmark-campaign-manifest.js';
import {
  createTransactionTelemetryCollectors,
  runComparativeCampaign,
} from '../comparative-benchmark-campaign-runner.js';
import {buildFixtureRun} from '../comparative-benchmark-fixtures.js';
import {
  createRemoteWorkloadRunner,
  createWorkloadRunExecutor,
} from '../comparative-benchmark-workload-call-site.js';
import {validateRunRecord} from '../raw-observation-record.js';
import {
  captureWindowAlignedPreMeasurementCursor,
  summarizeTrialTransactionTelemetry,
} from '../raw-observation-transaction-telemetry.js';
import {
  defaultLocalFetchHttpJson,
  recordRetainedGroupEndCursor,
} from '../raw-observation-transaction-telemetry-cursor.js';
import {COMMITTED_SERVER_OUTCOME} from '../raw-observation-transaction-telemetry-join.js';
import {createScriptedSsh} from './real-product-deployer-scripted-ssh-fixture.js';
import {
  arrayMap,
  stringIncludes,
} from '../real-product-captured-intrinsics.js';

const TELEMETRY_PORT = 8081;
const NODE_1_ADDRESS = '10.0.0.1';
const NODE_2_ADDRESS = '10.0.0.2';

const MANIFEST = buildComparativeCampaignManifest({
  campaignId: 'bench-cap-cursor-1',
  profile: COMPARATIVE_SMOKE_PROFILE,
  targets: ['lagrange', 'pg-single-primary'],
});
const HEADER = Object.freeze({
  executionTarget: 'lab',
  physicalHosts: [],
  harness: {gitCommit: 'f'.repeat(40), driverSourceSha256: null, adapterIds: []},
});
const CONTENT = `sha256:${'c'.repeat(64)}`;

function buildHealthyResourceResponse() {
  return {
    status: 200,
    json: {
      diagnostics: {
        resources: {
          latest: {
            sampleId: 9,
            process: {
              sampleIntervalMs: 1000,
              eventLoopDelayMs: 2.0,
              eventLoopUtilizationPercent: 25.0,
              mainThreadCpuPercent: 20.0,
              processCpuCores: 1.0,
              hostCpuUtilizationPercent: 20.0,
            },
            io: {writeBytesDelta: 1024, writeBytesPerSec: 1024},
          },
        },
      },
    },
  };
}

const STRICT_PAGE_DEFAULTS = Object.freeze({
  nodeId: 'n1', bootIncarnation: 1, coordEpoch: 1, deliveryEpoch: 1,
  sinceSequence: 0, lastCompletionSequence: 0, sampleSequences: [],
  moreFollows: false, droppedCount: 0, firstRetainedSequence: undefined,
  withoutSample: Object.freeze({droppedCount: 0, entries: Object.freeze([])}),
  coordAvailability: 'measured', deliveryAvailability: 'measured',
  capturedAtMonotonicMs: 1000, observations: Object.freeze({}),
});

function buildStrictPage(opts = {}) {
  const cfg = {...STRICT_PAGE_DEFAULTS, ...opts};
  const nextSinceSequence = Object.hasOwn(opts, 'nextSinceSequence') ?
    opts.nextSinceSequence : cfg.lastCompletionSequence;
  const observationCount = Object.hasOwn(opts, 'observationCount') ?
    opts.observationCount : cfg.lastCompletionSequence;
  const samples = {
    lastCompletionSequence: cfg.lastCompletionSequence,
    droppedCount: cfg.droppedCount,
    moreFollows: cfg.moreFollows,
    nextSinceSequence,
    entries: arrayMap(cfg.sampleSequences, (seq) => ({
      completionSequence: seq,
      identity: {sessionId: 'sess-1', transactionId: `tx-${seq}`, transactionEpoch: 1},
      startedAtMonotonicMs: seq * 10,
      outcome: COMMITTED_SERVER_OUTCOME,
      operations: [],
    })),
    ...(cfg.firstRetainedSequence !== undefined ?
      {firstRetainedSequence: cfg.firstRetainedSequence} : {}),
  };
  return {
    status: 200,
    json: {
      schemaVersion: 1,
      nodeId: cfg.nodeId,
      bootIncarnation: cfg.bootIncarnation,
      capturedAtEpochMs: 1000,
      capturedAtMonotonicMs: cfg.capturedAtMonotonicMs,
      timeOriginEpochMs: 0,
      answerBuildMs: 1.5,
      sinceSequence: cfg.sinceSequence,
      sections: {
        coordinator: {
          availability: cfg.coordAvailability,
          telemetryEpoch: cfg.coordEpoch,
          observationCount,
          observations: cfg.observations,
          samples,
          withoutSample: cfg.withoutSample,
        },
        delivery: {
          availability: cfg.deliveryAvailability,
          telemetryEpoch: cfg.deliveryEpoch,
          observationCount,
          observations: cfg.observations,
          requests: {entries: []},
        },
      },
    },
  };
}

function campaignProduct(containerId, host = NODE_1_ADDRESS) {
  return {
    role: 'node', host, containerId, imageRef: 'img:1',
    imageId: `sha256:${'a'.repeat(64)}`, repoDigest: 'img@sha256:1', entrypoint: ['x'],
    cmd: [], startedAt: '2026-11-01T10:00:00Z', reportedVersion: '1', contentIdentity: CONTENT,
    imageStore: 'containerd', provenance: 'registry:img@sha256:1',
  };
}

function campaignDeployment(runId, host = NODE_1_ADDRESS, nodeId = 'n1') {
  return {
    targetId: runId,
    runClass: 'research',
    roles: [{
      role: 'lagrange-node', host, address: host, containerId: 'c1', nodeId,
    }],
    endpoint: {host, port: 5432, containerId: 'c1'},
    access: {connection: {user: 'postgres', database: 'postgres'}},
    storage: [],
    hosts: [],
    readiness: {state: 'ready'},
    placement: null,
    identity: {products: [campaignProduct('c1', host)]},
  };
}

function campaignHarness(overrides = {}) {
  const records = [];
  const clock = 0;
  const deps = {
    now: () => clock,
    recordOwner: {
      validateCampaignHeader: (header) => header,
      validateRunRecord: (record) => record,
      computeRunObservationsDigest: (record) => `sha256:${'d'.repeat(63)}` +
        String(record.plan.orderIndex % 10),
    },
    deadlineAt: null,
    deployRun: async (run) => campaignDeployment(run.runId),
    runSemanticGate: async ({deployment: deployed}) => ({
      gate: {status: 'passed'}, deployment: deployed, events: [],
    }),
    inspectProducts: async () => [campaignProduct('c1')],
    teardownRun: async () => ({complete: true, removed: [], unclosed: []}),
    appendRecords: async (lines) => records.push(...lines),
    ...overrides,
  };
  return {deps, records};
}

function recordRealCoordinatorTx(coordinator, {sessionId, transactionId, readOps = 2}) {
  const tx = {sessionId, transactionId, transactionEpoch: 1};
  tx.telemetry = createTransactionTelemetry(
    coordinator, tx.transactionId, tx.sessionId, tx.transactionEpoch,
  );
  coordinator.transactionsBySession.set(tx.sessionId, tx);
  for (let i = 0; i < readOps; i += 1) {
    const op = queueTransactionOperation(coordinator, TRANSACTION_OPERATION_KIND.READ);
    startTransactionOperation(coordinator, tx.sessionId, op);
    settleTransactionOperation(coordinator, tx.sessionId, op);
  }
  const commit = queueTransactionOperation(coordinator, TRANSACTION_OPERATION_KIND.COMMIT);
  startTransactionOperation(coordinator, tx.sessionId, commit);
  settleTransactionOperation(coordinator, tx.sessionId, commit);
  finalizeTransactionTelemetry(coordinator, tx, COMMITTED_SERVER_OUTCOME);
}

test('collector rejects node substitution, wrong echoed sinceSequence, invalid continuations, ' +
  'gaps, and drift across every page without emitting endCursor', async () => {
  const dep = {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'n1'}]};
  const runCase = async (responses, deployment = dep) => {
    const queue = [...responses];
    const api = createTransactionTelemetryCollectors({
      fetchHttpJson: async () => queue.shift(),
      port: TELEMETRY_PORT,
    });
    const pre = await api.captureTransactionTelemetryCursor({deployment});
    return api.collectTransactionTelemetryWindow({deployment, preWindowCursor: pre});
  };

  // 1. Healthy single-page control produces measured, comparable, and reusable endCursor:
  const healthy = await runCase([buildStrictPage({nodeId: 'n1'}), buildStrictPage({nodeId: 'n1'})]);
  assert.equal(healthy.status, 'measured');
  assert.equal(healthy.nodes[0].state, 'ANSWERED');
  assert.equal(healthy.nodes[0].windowComparable, true);
  assert.equal(healthy.endCursor.nodes[0].nodeId, 'n1');

  // 2. Single-page and multi-page negative controls (every one fails closed, zero endCursor):
  const preWithout = {droppedCount: 0, entries: [{completionSequence: 1}]};
  const preAt0 = buildStrictPage({
    nodeId: 'n1', capturedAtMonotonicMs: 1000, observationCount: 10,
    observations: {'runMs.COMMIT': {count: 5, sumMs: 50}},
    withoutSample: preWithout,
  });
  const validPage1 = buildStrictPage({
    nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 4, sampleSequences: [1, 2],
    moreFollows: true, nextSinceSequence: 2, observationCount: 12,
    observations: {'runMs.COMMIT': {count: 6, sumMs: 60}},
    withoutSample: preWithout,
  });
  const negativeCases = [
    ['node substitution page 0', [preAt0, buildStrictPage({
      nodeId: 'n2', withoutSample: preWithout,
    })], 'MALFORMED', 'n2', 'Telemetry response node identity mismatch', 1],
    ['empty nodeId page 0', [preAt0, buildStrictPage({
      nodeId: '', withoutSample: preWithout,
    })], 'MALFORMED', 'n1', 'Missing telemetry response nodeId', 1],
    ['node substitution page 2', [
      preAt0, validPage1,
      buildStrictPage({
        nodeId: 'n2', sinceSequence: 2, lastCompletionSequence: 4, sampleSequences: [3, 4],
        moreFollows: false, nextSinceSequence: 4, observationCount: 14,
        observations: {'runMs.COMMIT': {count: 7, sumMs: 70}}, withoutSample: preWithout,
      }),
    ], 'MALFORMED', 'n2', 'Telemetry response node identity mismatch', 2],
    ['non-advancing empty page (moreFollows=true, next=0)', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 4, sampleSequences: [],
        moreFollows: true, nextSinceSequence: 0, withoutSample: preWithout,
      }),
    ], 'MALFORMED', 'n1', 'Invalid telemetry page continuation', 1],
    ['stalled cursor page 2 (next <= requestedSince)', [
      preAt0, validPage1,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 2, lastCompletionSequence: 4, sampleSequences: [3],
        moreFollows: true, nextSinceSequence: 2, observationCount: 14,
        observations: {'runMs.COMMIT': {count: 7, sumMs: 70}}, withoutSample: preWithout,
      }),
    ], 'MALFORMED', 'n1', 'Invalid telemetry page continuation', 2],
    ['moreFollows=false with nextSinceSequence < lastCompletionSequence', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 4, sampleSequences: [1, 2],
        moreFollows: false, nextSinceSequence: 2, withoutSample: preWithout,
      }),
    ], 'MALFORMED', 'n1', 'Invalid telemetry page end cursor', 1],
    ['wrong echoed sinceSequence on post page 0', [
      buildStrictPage({nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 5}),
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 5, sampleSequences: [],
      }),
    ], 'MALFORMED', 'n1', 'Telemetry response sinceSequence mismatch', 1],
    ['wrong echoed sinceSequence on post page 2', [
      preAt0, validPage1,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 4, sampleSequences: [3, 4],
        moreFollows: false, nextSinceSequence: 4, observationCount: 14,
        observations: {'runMs.COMMIT': {count: 7, sumMs: 70}}, withoutSample: preWithout,
      }),
    ], 'MALFORMED', 'n1', 'Telemetry response sinceSequence mismatch', 2],
    ['unavailable coordinator section', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', coordAvailability: {state: 'unavailable', reason: 'NOT_COMPOSED'},
        withoutSample: preWithout,
      }),
    ], 'MALFORMED', 'n1', 'Telemetry section unavailable', 1],
    ['sample droppedCount > 0 gap', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 2, sampleSequences: [1, 2],
        droppedCount: 1, observationCount: 12,
        observations: {'runMs.COMMIT': {count: 6, sumMs: 60}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Telemetry samples dropped during window', 1],
    ['evicted firstRetainedSequence > since + 1 gap', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 3, sampleSequences: [2, 3],
        firstRetainedSequence: 2, observationCount: 12,
        observations: {'runMs.COMMIT': {count: 6, sumMs: 60}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Telemetry samples evicted before cursor', 1],
    ['non-contiguous sequence gap [1, 3]', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 3, sampleSequences: [1, 3],
        observationCount: 12, observations: {'runMs.COMMIT': {count: 6, sumMs: 60}},
        withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Telemetry sample sequence gap', 1],
    ['missing samples with lastCompletionSequence > since and moreFollows=false', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 3, sampleSequences: [],
        moreFollows: false, nextSinceSequence: 3, observationCount: 12,
        observations: {'runMs.COMMIT': {count: 6, sumMs: 60}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Missing telemetry samples in window', 1],
    ['in-window withoutSample eviction gap', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 0, observationCount: 10,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 50}},
        withoutSample: {droppedCount: 2, entries: [{completionSequence: 3}]},
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
    ['delivery telemetryEpoch drift', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', deliveryEpoch: 2, observationCount: 10,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 50}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
    ['page 2 coordinator telemetryEpoch drift', [
      preAt0, validPage1,
      buildStrictPage({
        nodeId: 'n1', coordEpoch: 2, sinceSequence: 2, lastCompletionSequence: 4,
        sampleSequences: [3, 4], moreFollows: false, nextSinceSequence: 4, observationCount: 14,
        observations: {'runMs.COMMIT': {count: 7, sumMs: 70}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry page transition', 2],
    ['regressing observation sumMs', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', observationCount: 10,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 40}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
    ['regressing monotonic clock', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', capturedAtMonotonicMs: 900, observationCount: 10,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 50}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
    ['multi-page non-transitive withoutSample eviction (pre->page2 fails)', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 4, sampleSequences: [1, 2],
        moreFollows: true, nextSinceSequence: 2, observationCount: 12,
        observations: {'runMs.COMMIT': {count: 6, sumMs: 60}},
        withoutSample: {droppedCount: 1, entries: [{completionSequence: 2},
          {completionSequence: 3}]},
      }),
      buildStrictPage({
        nodeId: 'n1', sinceSequence: 2, lastCompletionSequence: 4, sampleSequences: [3, 4],
        moreFollows: false, nextSinceSequence: 4, observationCount: 14,
        observations: {'runMs.COMMIT': {count: 7, sumMs: 70}},
        withoutSample: {droppedCount: 2, entries: [{completionSequence: 3},
          {completionSequence: 4}]},
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 2],
    ['withoutSample ring disappears after populated pre', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', observationCount: 10,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 50}},
        withoutSample: undefined,
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
    ['withoutSample ring reset/emptied after populated pre', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', observationCount: 10,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 50}},
        withoutSample: {droppedCount: 0, entries: []},
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
    ['withoutSample duplicate/unordered entries', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', observationCount: 10,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 50}},
        withoutSample: {droppedCount: 0, entries: [{completionSequence: 2},
          {completionSequence: 2}]},
      }),
    ], 'MALFORMED', 'n1', 'Invalid telemetry withoutSample ring', 1],
    ['dropped observation key present in pre', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', observationCount: 10, observations: {}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
    ['post capturedAtMonotonicMs NaN when pre was finite', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', capturedAtMonotonicMs: Number.NaN, observationCount: 10,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 50}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
    ['post observationCount omitted when pre was finite', [
      preAt0,
      buildStrictPage({
        nodeId: 'n1', observationCount: undefined,
        observations: {'runMs.COMMIT': {count: 5, sumMs: 50}}, withoutSample: preWithout,
      }),
    ], 'UNAVAILABLE', 'n1', 'Incomparable telemetry window', 1],
  ];
  for (const [label, responses, expectedState, expectedNodeId, expectedReason,
    expectedPages] of negativeCases) {
    const res = await runCase(responses);
    assert.equal(res.status, 'unavailable', label);
    assert.equal(res.pageCount, expectedPages, label);
    assert.equal(res.nodes[0].state, expectedState, label);
    assert.equal(res.nodes[0].nodeId, expectedNodeId, label);
    assert.equal(res.nodes[0].reason, expectedReason, label);
    assert.equal(res.nodes[0].windowComparable, false, label);
    assert.equal(Object.hasOwn(res, 'endCursor'), false, label);
    assert.deepEqual(res.samples, [], label);
  }

  // 3. Pre-window node substitution and wrong echoed sinceSequence fail closed with 0 post fetches:
  for (const [label, preResp] of [
    ['pre node substitution', buildStrictPage({nodeId: 'n2'})],
    ['pre wrong echoed sinceSequence', buildStrictPage({
      nodeId: 'n1', sinceSequence: 3, lastCompletionSequence: 3,
    })],
  ]) {
    let calls = 0;
    const api = createTransactionTelemetryCollectors({
      fetchHttpJson: async () => {
        calls += 1;
        return preResp;
      },
      port: TELEMETRY_PORT,
    });
    const pre = await api.captureTransactionTelemetryCursor({deployment: dep});
    assert.equal(pre.nodes[0].state, 'MALFORMED', label);
    assert.equal(pre.nodes[0].stage, 'outer-pre', label);
    const res = await api.collectTransactionTelemetryWindow({
      deployment: dep, preWindowCursor: pre,
    });
    assert.equal(calls, 1, `${label}: failed pre must not issue post fetches`);
    assert.equal(res.status, 'unavailable', label);
    assert.equal(res.nodes[0].windowComparable, false, label);
    assert.equal(Object.hasOwn(res, 'endCursor'), false, label);
  }

  // 4. Multi-node partial failure demotes cluster status to unavailable, keeps healthy node
  // evidence visible, and suppresses cluster endCursor:
  const twoNodes = {
    roles: [
      {role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'n1'},
      {role: 'lagrange-node', address: NODE_2_ADDRESS, nodeId: 'n2'},
    ],
  };
  let phase = 'pre';
  const partialApi = createTransactionTelemetryCollectors({
    fetchHttpJson: async ({address}) => {
      if (address === NODE_1_ADDRESS) return buildStrictPage({nodeId: 'n1'});
      return buildStrictPage({nodeId: phase === 'pre' ? 'n2' : 'n3'});
    },
    port: TELEMETRY_PORT,
  });
  const partialPre = await partialApi.captureTransactionTelemetryCursor({deployment: twoNodes});
  phase = 'post';
  const partialRes = await partialApi.collectTransactionTelemetryWindow({
    deployment: twoNodes, preWindowCursor: partialPre,
  });
  assert.equal(partialRes.status, 'unavailable');
  assert.equal(partialRes.nodes[0].state, 'ANSWERED');
  assert.equal(partialRes.nodes[0].windowComparable, true);
  assert.equal(partialRes.nodes[1].state, 'MALFORMED');
  assert.equal(partialRes.nodes[1].nodeId, 'n3');
  assert.equal(partialRes.nodes[1].windowComparable, false);
  assert.equal(Object.hasOwn(partialRes, 'endCursor'), false);
});

test('collector pairs reordered roles strictly by unique address and rejects missing or ' +
  'ambiguous roles with zero index fallback', async () => {
  const twoNodes = {
    roles: [
      {role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'n1'},
      {role: 'lagrange-node', address: NODE_2_ADDRESS, nodeId: 'n2'},
    ],
  };
  const reordered = {roles: [...twoNodes.roles].reverse()};
  const api = createTransactionTelemetryCollectors({
    fetchHttpJson: async ({address}) => buildStrictPage({
      nodeId: address === NODE_1_ADDRESS ? 'n1' : 'n2',
    }),
    port: TELEMETRY_PORT,
  });
  const pre = await api.captureTransactionTelemetryCursor({deployment: twoNodes});
  const okReordered = await api.collectTransactionTelemetryWindow({
    deployment: reordered, preWindowCursor: pre,
  });
  assert.equal(okReordered.status, 'measured');
  assert.deepEqual(arrayMap(okReordered.nodes, (n) => n.nodeId), ['n2', 'n1']);
  assert.deepEqual(arrayMap(okReordered.nodes, (n) => n.windowComparable), [true, true]);
  assert.deepEqual(arrayMap(okReordered.endCursor.nodes, (n) => n.nodeId), ['n2', 'n1']);

  let unexpectedFetches = 0;
  const strictApi = createTransactionTelemetryCollectors({
    fetchHttpJson: async () => {
      unexpectedFetches += 1;
      return buildStrictPage({nodeId: 'n2'});
    },
    port: TELEMETRY_PORT,
  });
  const onlyNode1Pre = {
    capturedAt: pre.capturedAt, preWindowCaptureElapsedMs: 1, nodes: [pre.nodes[0]],
  };
  const missingRes = await strictApi.collectTransactionTelemetryWindow({
    deployment: {roles: [{role: 'lagrange-node', address: NODE_2_ADDRESS, nodeId: 'n2'}]},
    preWindowCursor: onlyNode1Pre,
  });
  assert.equal(unexpectedFetches, 0);
  assert.equal(missingRes.status, 'unavailable');
  assert.equal(missingRes.nodes[0].state, 'MALFORMED');
  assert.equal(missingRes.nodes[0].windowComparable, false);
  assert.equal(Object.hasOwn(missingRes, 'endCursor'), false);

  const dupPreRes = await strictApi.collectTransactionTelemetryWindow({
    deployment: {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'n1'}]},
    preWindowCursor: {
      capturedAt: pre.capturedAt, preWindowCaptureElapsedMs: 1,
      nodes: [pre.nodes[0], pre.nodes[0]],
    },
  });
  assert.equal(unexpectedFetches, 0);
  assert.equal(dupPreRes.status, 'unavailable');
  assert.equal(dupPreRes.nodes[0].state, 'MALFORMED');
  assert.equal(dupPreRes.nodes[0].windowComparable, false);
  assert.equal(Object.hasOwn(dupPreRes, 'endCursor'), false);

  const mismatchRoleRes = await strictApi.collectTransactionTelemetryWindow({
    deployment: {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'n99'}]},
    preWindowCursor: onlyNode1Pre,
  });
  assert.equal(unexpectedFetches, 0);
  assert.equal(mismatchRoleRes.status, 'unavailable');
  assert.equal(mismatchRoleRes.nodes[0].state, 'MALFORMED');
  assert.equal(mismatchRoleRes.nodes[0].windowComparable, false);
  assert.equal(Object.hasOwn(mismatchRoleRes, 'endCursor'), false);

  const dupRolesDep = {
    roles: [
      {role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'n1'},
      {role: 'lagrange-node', address: NODE_1_ADDRESS, nodeId: 'n1-dup'},
    ],
  };
  const dupRolePre = await strictApi.captureTransactionTelemetryCursor({deployment: dupRolesDep});
  const dupRoleAligned = await captureWindowAlignedPreMeasurementCursor(
    dupRolesDep.roles, {
      fetchTelemetryHttpJson: async () => {
        unexpectedFetches += 1;
        return buildStrictPage({nodeId: 'n1'});
      },
    },
  );
  const dupRolePost = await strictApi.collectTransactionTelemetryWindow({
    deployment: dupRolesDep, preWindowCursor: pre,
  });
  assert.equal(unexpectedFetches, 0);
  assert.equal(dupRolePre.nodes[0].state, 'MALFORMED');
  assert.equal(dupRoleAligned.preMeasurementNodes[0].state, 'MALFORMED');
  assert.equal(dupRolePost.status, 'unavailable');
  assert.equal(dupRolePost.nodes[0].state, 'MALFORMED');
  assert.equal(dupRolePost.nodes[0].windowComparable, false);
  assert.equal(Object.hasOwn(dupRolePost, 'endCursor'), false);
});

test('campaign suppresses endCursor on substituted/non-advancing/gapped trial and clears on ' +
  'product change', async () => {
  const makeRun = (runId, trialIndex, deploymentGroup, freshDeployment) => ({
    ...MANIFEST.runs[0], runId, trialIndex, deploymentGroup, freshDeployment,
  });
  const okWorkload = (run) => ({
    observations: {
      runStatus: 'completed',
      accounting: {offered: 1, issued: 1, committed: 1, unissued: 0},
    },
    correctness: {semanticGate: {status: 'passed'}},
    plan: {operationSliceDigest: 'sha256:slice', plannedOperationCounts: {payment: 1}},
    dataset: {resetMethod: 'created-and-loaded'},
    loadGenerator: {host: '10.0.0.9', nodeVersion: 'v22', driverVersions: {}},
    failure: null,
    runId: run.runId,
  });

  for (const [label, badPost] of [
    ['node substitution', buildStrictPage({nodeId: 'n2'})],
    ['non-advancing page', buildStrictPage({
      nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 4, sampleSequences: [],
      moreFollows: true, nextSinceSequence: 0,
    })],
    ['sample gap', buildStrictPage({
      nodeId: 'n1', sinceSequence: 0, lastCompletionSequence: 2, sampleSequences: [1, 2],
      droppedCount: 1,
    })],
  ]) {
    const seenUrls = [];
    let callIdx = 0;
    const realCollectors = createTransactionTelemetryCollectors({
      fetchHttpJson: async ({url}) => {
        seenUrls.push(new URL(url).search);
        callIdx += 1;
        if (callIdx === 2) return badPost;
        return buildStrictPage({nodeId: 'n1'});
      },
    });
    const h = campaignHarness({
      captureTransactionTelemetryCursor: (ctx) =>
        realCollectors.captureTransactionTelemetryCursor(ctx),
      collectTransactionTelemetryWindow: (ctx) =>
        realCollectors.collectTransactionTelemetryWindow(ctx),
      executeWorkloadRun: async ({run}) => okWorkload(run),
    });
    await runComparativeCampaign({
      manifest: {
        ...MANIFEST,
        plan: {...MANIFEST.plan, profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH},
        runs: [
          makeRun('bad-1', 1, 'grp-bad', true),
          makeRun('bad-2', 2, 'grp-bad', false),
        ],
      },
      header: HEADER,
      deps: h.deps,
    });
    const trial1Tx = h.records[1].observations.transactionTelemetry;
    assert.equal(trial1Tx.status, 'unavailable', label);
    assert.equal(trial1Tx.nodes[0].windowComparable, false, label);
    assert.equal(Object.hasOwn(trial1Tx, 'endCursor'), false, label);
    assert.equal(seenUrls[2], '?sinceSequence=0',
      `${label}: Trial 2 must not receive tainted priorCursor`);
  }

  let inspectCalls = 0;
  const realCollectors = createTransactionTelemetryCollectors({
    fetchHttpJson: async () => buildStrictPage({nodeId: 'n1'}),
  });
  const changed = campaignHarness({
    captureTransactionTelemetryCursor: (ctx) =>
      realCollectors.captureTransactionTelemetryCursor(ctx),
    collectTransactionTelemetryWindow: (ctx) =>
      realCollectors.collectTransactionTelemetryWindow(ctx),
    executeWorkloadRun: async ({run}) => okWorkload(run),
    inspectProducts: async () => {
      inspectCalls += 1;
      return [campaignProduct(inspectCalls === 1 ? 'c-restarted' : 'c1')];
    },
  });
  await runComparativeCampaign({
    manifest: {
      ...MANIFEST,
      plan: {...MANIFEST.plan, profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH},
      runs: [
        makeRun('chg-1', 1, 'grp-chg', true),
        makeRun('chg-2', 2, 'grp-chg', false),
      ],
    },
    header: HEADER,
    deps: changed.deps,
  });
  assert.equal(changed.records[1].execution.state, 'failed');
  assert.equal(changed.records[1].execution.failure.code, 'product_changed');

  // Unlabelled role (syntheticNodeId preserved) succeeds with server nodeId and pins it on post:
  let syntheticCall = 0;
  const unlabelledAligned = await captureWindowAlignedPreMeasurementCursor(
    [{nodeId: 'ctr-fallback', address: NODE_1_ADDRESS, syntheticNodeId: true}],
    {
      fetchTelemetryHttpJson: async ({url}) => {
        if (stringIncludes(url, '/services')) return buildHealthyResourceResponse();
        return buildStrictPage({nodeId: 'server-uuid-1'});
      },
      telemetryPort: TELEMETRY_PORT,
    },
  );
  assert.equal(unlabelledAligned.preMeasurementNodes[0].state, 'ANSWERED');
  assert.equal(unlabelledAligned.preMeasurementNodes[0].nodeId, 'server-uuid-1');
  const unlabelledCollector = createTransactionTelemetryCollectors({
    fetchHttpJson: async () => {
      syntheticCall += 1;
      return buildStrictPage({nodeId: syntheticCall === 1 ? 'server-uuid-1' : 'server-uuid-2'});
    },
    port: TELEMETRY_PORT,
  });
  const unlabelledOk = await unlabelledCollector.collectTransactionTelemetryWindow({
    deployment: {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS}]},
    windowAlignedTelemetry: unlabelledAligned,
  });
  assert.equal(unlabelledOk.status, 'measured');
  assert.equal(unlabelledOk.nodes[0].nodeId, 'server-uuid-1');
  assert.equal(unlabelledOk.nodes[0].windowComparable, true);
  const unlabelledSubst = await unlabelledCollector.collectTransactionTelemetryWindow({
    deployment: {roles: [{role: 'lagrange-node', address: NODE_1_ADDRESS}]},
    windowAlignedTelemetry: unlabelledAligned,
  });
  assert.equal(unlabelledSubst.status, 'unavailable');
  assert.equal(unlabelledSubst.nodes[0].state, 'MALFORMED');
  assert.equal(unlabelledSubst.nodes[0].nodeId, 'server-uuid-2');
  assert.equal(Object.hasOwn(unlabelledSubst, 'endCursor'), false);

  // recordRetainedGroupEndCursor rejects malformed or misaligned endCursor.nodes entries:
  for (const badTelemetry of [
    {
      nodes: [{nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED', windowComparable: true}],
      endCursor: {nodes: [{nodeId: '', address: NODE_1_ADDRESS, state: 'ANSWERED', sinceSequence: 1,
        bootIncarnation: 1, telemetryEpoch: 1}]},
    },
    {
      nodes: [{nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED', windowComparable: true}],
      endCursor: {nodes: [{nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED', sinceSequence: 1,
        bootIncarnation: 0, telemetryEpoch: 1}]},
    },
    {
      nodes: [{nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED', windowComparable: true}],
      endCursor: {nodes: [{nodeId: 'n2', address: NODE_1_ADDRESS, state: 'ANSWERED', sinceSequence: 1,
        bootIncarnation: 1, telemetryEpoch: 1}]},
    },
    {
      nodes: [{nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED', windowComparable: true}],
      endCursor: {nodes: [{nodeId: 'n1', address: NODE_2_ADDRESS, state: 'ANSWERED', sinceSequence: 1,
        bootIncarnation: 1, telemetryEpoch: 1}]},
    },
    {
      nodes: [{nodeId: 'n1', state: 'ANSWERED', windowComparable: true}],
      endCursor: {nodes: [{nodeId: 'n1', address: NODE_1_ADDRESS, state: 'ANSWERED', sinceSequence: 1,
        bootIncarnation: 1, telemetryEpoch: 1}]},
    },
  ]) {
    const groupState = {isSessionGroup: true, previousTelemetryCursor: null};
    recordRetainedGroupEndCursor(groupState, {workload: {failure: null}}, {
      status: 'measured',
      ...badTelemetry,
    });
    assert.equal(groupState.previousTelemetryCursor, null);
  }

  // Post-telemetry throw (measureRoundTrip) in settleAttempt clears carried cursor cleanly:
  let rttCall = 0;
  const rttThrow = campaignHarness({
    measureRoundTrip: async () => {
      rttCall += 1;
      if (rttCall === 2) throw new Error('rtt probe disconnected');
      return {entries: []};
    },
    captureTransactionTelemetryCursor: (ctx) =>
      realCollectors.captureTransactionTelemetryCursor(ctx),
    collectTransactionTelemetryWindow: (ctx) =>
      realCollectors.collectTransactionTelemetryWindow(ctx),
    executeWorkloadRun: async ({run}) => okWorkload(run),
  });
  await runComparativeCampaign({
    manifest: {
      ...MANIFEST,
      plan: {...MANIFEST.plan, profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH},
      runs: [
        makeRun('rtt-1', 1, 'grp-rtt', true),
        makeRun('rtt-2', 2, 'grp-rtt', false),
      ],
    },
    header: HEADER,
    deps: rttThrow.deps,
  });
  assert.equal(rttThrow.records[1].execution.state, 'failed');
});

test('real HTTP multi-trial retained transport proves fenced payload reduction with unchanged ' +
  'exact joins and verified warmup + measured statement custody', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-retained-http-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));

  const coordinator = {
    transactionTelemetry: createCoordinatorTelemetryStore(),
    transactionsBySession: new Map(),
    ...distributedTransactionTelemetryReadMethods,
  };
  const deliveryStore = createParticipantRequestTelemetryStore();
  const buildAnswer = createTransactionTelemetryAnswerBuilder({
    nodeId: 'node-real-1', bootIncarnation: 1,
  });
  const sqlQueryEngine = {
    transactionCoordinator: coordinator,
    queryExecutor: {participantRequestTelemetry: deliveryStore},
  };
  for (let i = 1; i <= 20; i += 1) {
    recordRealCoordinatorTx(coordinator, {
      sessionId: 'sess-gate', transactionId: `tx-gate-${i}`, readOps: 6,
    });
  }

  const httpLog = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/admin/diagnostics/services') {
      const body = JSON.stringify(buildHealthyResourceResponse().json);
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(body);
      return;
    }
    if (url.pathname === '/api/admin/diagnostics/transactions') {
      const cursor = parseTransactionTelemetryCursor(Object.fromEntries(url.searchParams));
      if (!cursor) {
        res.writeHead(400, {'content-type': 'application/json'});
        res.end(JSON.stringify({reason: 'INVALID_CURSOR'}));
        return;
      }
      const built = buildAnswer({sqlQueryEngine, cursor});
      if (built.cursorRefusal) {
        res.writeHead(409, {'content-type': 'application/json'});
        res.end(JSON.stringify(built.cursorRefusal));
        return;
      }
      const bytes = Buffer.byteLength(built.body, 'utf8');
      httpLog.push({
        search: url.search,
        sinceSequence: cursor.sinceSequence,
        bytes,
        entries: built.answer.sections.coordinator.samples.entries.length,
        lastSeq: built.answer.sections.coordinator.samples.lastCompletionSequence,
      });
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(built.body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const baseFixture = buildFixtureRun();
  const baseRequest = baseFixture.observations.requests[0];
  const statementCatalog = ['SELECT price_cents FROM item WHERE item_id = $1'];
  const researchManifest = {
    ...MANIFEST,
    plan: {...MANIFEST.plan, profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH},
    runs: arrayMap([1, 2, 3], (trialIndex) => ({
      ...MANIFEST.runs[0],
      runId: `http-tr-${trialIndex}`,
      trialIndex,
      trialCount: 3,
      deploymentGroup: 'grp-http-real',
      freshDeployment: trialIndex === 1,
    })),
  };
  const localDep = {
    ...campaignDeployment('lagrange', '127.0.0.1', 'node-real-1'),
    operations: {observePlacement: async () => ({replicasByPartition: []})},
  };
  const collectors = createTransactionTelemetryCollectors({
    fetchHttpJson: defaultLocalFetchHttpJson,
    port,
    collectServiceDiagnostics: true,
  });

  const campaignEvidenceDir = path.join(root, 'campaign-evidence');
  const retainedChecks = [];
  const makeTrialWorkload = async (request, run) => {
    const trialIdx = run.trialIndex;
    const evidenceDir = path.join(root, `gen-${run.runId}`);
    const warmupRecords = [];
    for (let w = 1; w <= 3; w += 1) {
      const txId = `tx-t${trialIdx}-warm-${w}`;
      recordRealCoordinatorTx(coordinator, {
        sessionId: `sess-w-${trialIdx}`, transactionId: txId, readOps: 5,
      });
      const retained = retainBenchmarkResponseEvidence(
        [{statements: [{sql: 'BEGIN', status: 'ok'}, {sql: 'COMMIT', status: 'ok'}]}],
        {evidenceDir, inlineMaxBytes: w === 1 ? 1 : 65536},
      );
      warmupRecords.push({
        opId: `warmup:1:${w}`, phase: 'warmup', workerId: 1, sequence: w,
        operationKind: 'order_status', outcome: OPERATION_OUTCOME.COMMITTED,
        ...retained,
      });
    }
    const alignedPre = await captureWindowAlignedPreMeasurementCursor(request.telemetryNodes, {
      fetchTelemetryHttpJson: defaultLocalFetchHttpJson, telemetryPort: port,
    });
    const measuredRequests = [];
    for (let m = 1; m <= 8; m += 1) {
      const sessionId = `sess-m-${trialIdx}-${(m % 2) + 1}`;
      const txId = `tx-t${trialIdx}-meas-${m}`;
      recordRealCoordinatorTx(coordinator, {sessionId, transactionId: txId, readOps: 6});
      const attempt = buildBenchmarkAttemptRecord({
        ...baseRequest.attempts[0],
        sessionId,
        transactionId: txId,
        outcome: OPERATION_OUTCOME.COMMITTED,
        startedMs: m * 10,
        endedMs: m * 10 + 6,
        statements: [{sql: statementCatalog[0], status: 'ok'}],
        timeline: arrayMap([0, 1, 2, 3, 4, 5], (idx) => [0, m * 10 + idx, m * 10 + idx + 1, 'ok']),
      });
      const retained = retainBenchmarkResponseEvidence(
        [attempt],
        {evidenceDir, inlineMaxBytes: m === 1 ? 1 : 65536},
      );
      measuredRequests.push({
        ...baseRequest,
        opId: `measurement:1:${m}`,
        operationKind: 'order_status',
        workerId: (m % 2) + 1,
        sequence: m,
        executionStartedAtMs: m * 10,
        completedAtMs: m * 10 + 6,
        executionElapsedMs: 6,
        ...retained,
      });
    }
    const warmFile = warmupRecords[0].responseEvidence;
    const measFile = measuredRequests[0].responseEvidence;
    retainedChecks.push({runId: run.runId, warmFile, measFile});
    const b1 = {
      recordKind: 'benchmark-workload-run',
      dispatch: {status: 'executed'},
      identity: {harness: {driverSourceSha256: 'feed', adapterIds: ['lagrange-pgwire']}},
      plan: {
        datasetDigest: researchManifest.plan.datasetDigest.slice(7),
        profileClass: BENCHMARK_PROFILE_CLASS.RESEARCH,
        operationSliceDigest: 'slice',
        plannedOperationCounts: {order_status: 8},
        workloadProfileId: researchManifest.plan.workloadProfileId,
      },
      deployment: {
        endpoint: {host: '127.0.0.1', port: 5432},
        dataset: {
          resetMethod: 'truncated-and-reloaded',
          verification: {
            status: 'verified', method: 'm', observedLogicalChecksum: 'k',
            expectedLogicalChecksum: 'k', expectedTableRows: {item: 3},
            observedTableRows: {item: 3},
          },
        },
      },
      observations: {
        ...baseFixture.observations,
        runStatus: 'completed',
        statementCatalog,
        warmup: {records: warmupRecords},
        requests: measuredRequests,
      },
      windowAlignedTelemetry: alignedPre,
      correctness: {semanticGate: null, finalState: {status: 'reconciled'}},
      loadGenerator: {
        nodeVersion: process.version, nativeClients: {pg: '8.18.0'}, checkout: {gitCommit: 'abc'},
      },
    };
    const fetchRule = (file) => [`base64 -w0 '${file.path}'`, () =>
      `${fs.readFileSync(file.path, 'base64')}\n__exit_code=0`];
    const ssh = createScriptedSsh([
      [/git rev-parse HEAD/u, 'abc'],
      [/__detached_launch=/u, (cmd) => {
        const match = cmd.match(/--run-token '([0-9a-f]+)'/u);
        return `\n__detached_launch=pgid:4242 token:${match ? match[1] : ''}\n`;
      }],
      [/__detached_status=/u, (cmd) => {
        const match = cmd.match(/grep -Fq -- '([0-9a-f]+)'/u);
        return `\n__detached_status=${JSON.stringify({
          alive: 0, exitFilePresent: 1, exitCode: 0, exitToken: match ? match[1] : '',
          statusB64: '',
        })}\n`;
      }],
      [/tail -n 1/u, JSON.stringify(b1)],
      fetchRule(warmFile),
      fetchRule(measFile),
    ]);
    const remoteRunner = createRemoteWorkloadRunner({
      sshRun: ssh.sshRun, opts: {},
      host: {ip: '10.0.0.9', repoPath: '/srv/lagrange', nodePath: '/usr/bin/node'},
      harnessCommit: 'abc', campaignId: researchManifest.campaignId, campaignEvidenceDir,
    });
    return remoteRunner(request, run);
  };

  const workloadExecutor = createWorkloadRunExecutor({
    clientHost: '10.0.0.9',
    runWorkload: makeTrialWorkload,
    describeLoadGenerator: async () => ({hostname: 'lg', bootId: 'b'}),
  });
  const h = campaignHarness({
    deployRun: async () => localDep,
    inspectProducts: async () => [campaignProduct('c1', '127.0.0.1')],
    captureTransactionTelemetryCursor: (ctx) => collectors.captureTransactionTelemetryCursor(ctx),
    collectTransactionTelemetryWindow: (ctx) => collectors.collectTransactionTelemetryWindow(ctx),
    executeWorkloadRun: (ctx) => workloadExecutor(ctx),
  });
  const summary = await runComparativeCampaign({
    manifest: researchManifest,
    header: HEADER,
    deps: h.deps,
  });
  assert.equal(summary.exitCode, 0);

  const unboundedRes = await defaultLocalFetchHttpJson({
    url: `http://127.0.0.1:${port}/api/admin/diagnostics/transactions?sinceSequence=0`,
  });
  assert.equal(unboundedRes.status, 200);
  const unboundedBytes = Buffer.byteLength(JSON.stringify(unboundedRes.json), 'utf8');

  const trialReads = httpLog.slice(0, 9);
  assert.deepEqual(
    arrayMap(trialReads, (r) => r.sinceSequence),
    [0, 20, 23, 31, 31, 34, 42, 42, 45],
  );
  assert.equal(trialReads[3].entries, 0);
  assert.equal(trialReads[6].entries, 0);
  assert.ok(
    trialReads[6].bytes * 5 < unboundedBytes,
    `expected fenced Trial 3 outer-pre (${trialReads[6].bytes}B) < 20% of ${unboundedBytes}B`,
  );
  assert.ok(
    trialReads[7].bytes * 3 < unboundedBytes,
    `expected fenced Trial 3 aligned-pre (${trialReads[7].bytes}B) << ${unboundedBytes}B`,
  );

  const persistedRuns = h.records.slice(1);
  assert.equal(persistedRuns.length, 3);
  for (let i = 0; i < 3; i += 1) {
    const rec = persistedRuns[i];
    const tx = rec.observations.transactionTelemetry;
    assert.equal(tx.status, 'measured');
    assert.equal(tx.nodes[0].state, 'ANSWERED');
    assert.equal(tx.nodes[0].windowComparable, true);
    assert.equal(Object.hasOwn(tx, 'endCursor'), false);
    const trialSum = summarizeTrialTransactionTelemetry(rec.observations);
    assert.equal(trialSum.status, 'measured');
    assert.equal(trialSum.joinSummary.totalClientAttempts, 8);
    assert.equal(trialSum.joinSummary.exactJoinedAttempts, 8);
    assert.equal(trialSum.joinSummary.ambiguousAttempts, 0);
    assert.equal(trialSum.joinSummary.unmatchedAttempts, 0);
    assert.equal(trialSum.joinSummary.measurementServerSamples, 8);

    const {runId, warmFile, measFile} = retainedChecks[i];
    const savedWarm = rec.observations.warmup.records[0].responseEvidence;
    const savedMeas = rec.observations.requests[0].responseEvidence;
    assert.equal(savedWarm.custody.sha256, warmFile.sha256);
    assert.equal(savedWarm.custody.bytes, warmFile.bytes);
    assert.deepEqual(
      fs.readFileSync(path.join(campaignEvidenceDir, savedWarm.custody.path)),
      fs.readFileSync(warmFile.path),
    );
    assert.equal(savedMeas.custody.sha256, measFile.sha256);
    assert.equal(savedMeas.custody.bytes, measFile.bytes);
    assert.deepEqual(
      fs.readFileSync(path.join(campaignEvidenceDir, savedMeas.custody.path)),
      fs.readFileSync(measFile.path),
    );
    assert.doesNotThrow(() => validateRunRecord({
      ...baseFixture,
      observations: {
        ...baseFixture.observations,
        transactionTelemetry: tx,
      },
    }), runId);
  }
});
