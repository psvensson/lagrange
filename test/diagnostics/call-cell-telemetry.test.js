/**
 * B-R3 per-call cost attribution telemetry owner, admin diagnostics route,
 * and startup SQL-runtime handoff wiring tests
 * (quest scenario-b-call-path-cost-attribution).
 */

import {test} from '../../src/test-helpers/tap.js';
import {AdminWebSocketAPI} from '../../src/admin/admin-websocket-api.js';
import {ADMIN_ERROR_MESSAGE, ADMIN_ROUTE} from '../../src/admin/admin-constants.js';
import {createCallCellTelemetryAnswerBuilder} from
  '../../src/admin/admin-call-cell-telemetry-answer.js';
import {attachSqlRuntimeToStartupOwner} from
  '../../src/bootstrap/shared/startup-sql-runtime-handoff.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  CALL_CELL_COORDINATION_OP,
  CALL_CELL_COORDINATION_PHASE,
  CALL_CELL_TELEMETRY_ANSWER_MAX_BYTES,
  CALL_CELL_TELEMETRY_AVAILABILITY,
  CALL_CELL_TELEMETRY_DIFF_STATE,
  CALL_CELL_TELEMETRY_SCHEMA_VERSION,
  CALL_CELL_TELEMETRY_UNAVAILABLE_REASON,
  createCallCellTelemetryStore,
  diffCallCellTelemetrySnapshots,
  readCallCellTelemetrySnapshot,
} from '../../src/diagnostics/call-cell-telemetry.js';
import {
  RAFT_DURABILITY_CENSUS_DIFF_STATE,
  readRaftDurabilityCensusSnapshot,
  recordRaftSyncedCommit,
} from '../../src/diagnostics/raft-durability-census.js';
import {TELEMETRY_HISTOGRAM_BUCKET_COUNT} from '../../src/diagnostics/telemetry-histogram.js';

ConfigurationManager.getInstance().initialize();
LoggingService.getInstance().initialize({level: 'error'});

const NODE_ID = '00000000-0000-4000-8000-0000000000b3';
const BOOT_INCARNATION = 7;
const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;

function makeSqlEngineStub(executed) {
  return {
    executeQuery: async (sql, params, options) => {
      executed.push({sql, params, options});
      return {success: true, rows: [], affectedRows: 1};
    },
    getTableInfo: () => null,
    getTablePartitions: () => [],
    isPartitionVisibleForRouting: () => true,
    parse: () => ({type: 'SELECT', from: {name: 'items'}}),
    partitionResolver: {resolvePartitions: () => []},
    resolveActivePartitionVersion: () => 1,
    queryExecutor: {
      buildSelectSQL: () => 'SELECT 1',
      executeOnPartitions: async () => [],
      getPartitionRecord: () => null,
      resolvePartitionServiceCandidates: () => ({candidates: [], routingSnapshot: null}),
    },
  };
}

test('uncomposed telemetry store and uncomposed admin route return explicit typed unavailability',
  async (t) => {
    const uncomposed = readCallCellTelemetrySnapshot(null);
    t.equal(uncomposed.schemaVersion, CALL_CELL_TELEMETRY_SCHEMA_VERSION);
    t.same(uncomposed.availability, {
      state: CALL_CELL_TELEMETRY_AVAILABILITY.UNAVAILABLE,
      reason: CALL_CELL_TELEMETRY_UNAVAILABLE_REASON.NOT_COMPOSED,
    });
    t.equal(uncomposed.invocations, undefined, 'never fabricates zero invocation counters');

    // Admin API without builder -> 503
    const apiWithoutBuilder = new AdminWebSocketAPI({
      nodeId: NODE_ID,
      sqlQueryEngine: {},
      enableAdminStream: false,
    });
    await apiWithoutBuilder.initialize(0, {listen: false});
    try {
      const res = await apiWithoutBuilder.getFastify().inject({
        method: 'GET',
        url: ADMIN_ROUTE.CALL_CELL_DIAGNOSTICS,
      });
      t.equal(res.statusCode, HTTP_SERVICE_UNAVAILABLE);
      t.equal(res.json().error, ADMIN_ERROR_MESSAGE.CALL_CELL_TELEMETRY_NOT_COMPOSED);
    } finally {
      await apiWithoutBuilder.shutdown();
    }

    // Admin API with builder but uncomposed sqlQueryEngine.callCellTelemetry -> explicit unavailable
    const apiUncomposedStore = new AdminWebSocketAPI({
      nodeId: NODE_ID,
      sqlQueryEngine: {},
      callCellTelemetryAnswerBuilder: createCallCellTelemetryAnswerBuilder({
        nodeId: NODE_ID,
        bootIncarnation: BOOT_INCARNATION,
      }),
      enableAdminStream: false,
    });
    await apiUncomposedStore.initialize(0, {listen: false});
    try {
      const res = await apiUncomposedStore.getFastify().inject({
        method: 'GET',
        url: ADMIN_ROUTE.CALL_CELL_DIAGNOSTICS,
      });
      t.equal(res.statusCode, HTTP_OK);
      const body = res.json();
      t.equal(body.nodeId, NODE_ID);
      t.equal(body.bootIncarnation, BOOT_INCARNATION);
      t.same(body.availability, {
        state: CALL_CELL_TELEMETRY_AVAILABILITY.UNAVAILABLE,
        reason: CALL_CELL_TELEMETRY_UNAVAILABLE_REASON.NOT_COMPOSED,
      });
      t.equal(body.invocations, undefined, 'route never returns fake zeros when uncomposed');
    } finally {
      await apiUncomposedStore.shutdown();
    }
    t.end();
  });

test('records invocation counters, latency/count histograms, rolling ring, coordination SQL ' +
  'metrics, and paired A6 Raft durability deltas', (t) => {
  const store = createCallCellTelemetryStore({ringCapacity: 2});
  const raftBefore = readRaftDurabilityCensusSnapshot();
  const snapBefore = store.snapshot();

  store.recordInvocation({
    activationLeasesPublished: 1,
    bytesEmittedAsPartials: 2048,
    configuredConcurrency: 8,
    failureCode: 'none',
    peakConcurrentShardRuns: 4,
    readyCellHits: 3,
    reduceMs: 12.5,
    selectedPartitionCount: 4,
    shardDispatchMs: 30.25,
    totalMs: 44.5,
  });
  store.recordInvocation({
    activationLeasesPublished: 0,
    bytesEmittedAsPartials: 512,
    configuredConcurrency: 8,
    failureCode: 'DEADLINE_EXHAUSTED',
    peakConcurrentShardRuns: 2,
    readyCellHits: 2,
    reduceMs: 0,
    selectedPartitionCount: 2,
    shardDispatchMs: 50,
    totalMs: 55,
  });
  store.recordInvocation({
    activationLeasesPublished: 0,
    bytesEmittedAsPartials: 0,
    configuredConcurrency: 8,
    failureCode: 'none',
    peakConcurrentShardRuns: 1,
    readyCellHits: 1,
    reduceMs: 4,
    selectedPartitionCount: 1,
    shardDispatchMs: 6,
    totalMs: 11,
  });

  store.recordCoordinationMetric({
    phase: CALL_CELL_COORDINATION_PHASE.SEED,
    op: CALL_CELL_COORDINATION_OP.WRITE,
    durationMs: 3.5,
    ok: true,
  });
  store.recordCoordinationMetric({
    phase: CALL_CELL_COORDINATION_PHASE.LEASE,
    op: CALL_CELL_COORDINATION_OP.WRITE,
    durationMs: 2.0,
    ok: true,
  });
  store.recordCoordinationMetric({
    phase: CALL_CELL_COORDINATION_PHASE.PUBLISH_PARTIAL,
    op: CALL_CELL_COORDINATION_OP.WRITE,
    durationMs: 1.5,
    ok: true,
  });
  store.recordCoordinationMetric({
    phase: CALL_CELL_COORDINATION_PHASE.RESOLVE_PARTIALS,
    op: CALL_CELL_COORDINATION_OP.READ,
    durationMs: 0.8,
    ok: true,
  });
  store.recordCoordinationMetric({
    phase: CALL_CELL_COORDINATION_PHASE.PUBLISH_FINAL,
    op: CALL_CELL_COORDINATION_OP.WRITE,
    durationMs: 2.2,
    ok: true,
  });
  store.recordCoordinationMetric({
    phase: CALL_CELL_COORDINATION_PHASE.RECLAIM,
    op: CALL_CELL_COORDINATION_OP.WRITE,
    durationMs: 1.1,
    ok: true,
  });
  recordRaftSyncedCommit(1.5, true);

  const snapAfter = store.snapshot({raftDurabilityBaseline: raftBefore});
  t.equal(snapAfter.availability.state, CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED);
  t.equal(snapAfter.invocations.totalInvocations, 3);
  t.equal(snapAfter.invocations.succeeded, 2);
  t.equal(snapAfter.invocations.failed, 1);
  t.same(snapAfter.invocations.failedByCode, {DEADLINE_EXHAUSTED: 1});
  t.equal(snapAfter.invocations.readyCellHits, 6);
  t.equal(snapAfter.invocations.activationLeasesPublished, 1);
  t.equal(snapAfter.invocations.bytesEmittedAsPartialsTotal, 2560);
  t.equal(snapAfter.invocations.selectedPartitionCountTotal, 7);

  t.equal(snapAfter.invocations.histograms.selectedPartitionCount.count, 3);
  t.equal(snapAfter.invocations.histograms.selectedPartitionCount.sum, 7);
  t.equal(snapAfter.invocations.histograms.peakConcurrentShardRuns.count, 3);
  t.equal(snapAfter.invocations.histograms.peakConcurrentShardRuns.sum, 7);
  t.equal(snapAfter.invocations.histograms.bytesEmittedAsPartials.count, 3);
  t.equal(snapAfter.invocations.histograms.bytesEmittedAsPartials.sum, 2560);
  t.equal(snapAfter.invocations.histograms.totalMs.count, 3);
  // totalMs is the producer's end-to-end value, never dispatch + reduce.
  t.equal(snapAfter.invocations.histograms.totalMs.sumMs, 44.5 + 55 + 11);
  t.equal(snapAfter.invocations.histograms.totalMs.bucketCounts.length,
    TELEMETRY_HISTOGRAM_BUCKET_COUNT);
  t.equal(snapAfter.invocations.histograms.shardDispatchMs.sumMs, 86.25);
  t.equal(snapAfter.invocations.histograms.reduceMs.sumMs, 16.5);

  // Rolling ring capacity = 2 -> oldest entry dropped, last 2 retained in order.
  t.equal(snapAfter.recentInvocations.capacity, 2);
  t.equal(snapAfter.recentInvocations.lastSequence, 3);
  t.equal(snapAfter.recentInvocations.droppedCount, 1);
  t.same(snapAfter.recentInvocations.entries.map((entry) => entry.sequence), [2, 3]);
  t.equal(snapAfter.recentInvocations.entries[0].failureCode, 'DEADLINE_EXHAUSTED');

  // Coordination SQL attribution counts + phase latency histograms.
  t.equal(snapAfter.coordination.writes.seedWrites, 1);
  t.equal(snapAfter.coordination.writes.leaseWrites, 1);
  t.equal(snapAfter.coordination.writes.publishPartialWrites, 1);
  t.equal(snapAfter.coordination.writes.publishFinalWrites, 1);
  t.equal(snapAfter.coordination.writes.reclaimWrites, 1);
  t.equal(snapAfter.coordination.writes.totalWrites, 5);
  t.equal(snapAfter.coordination.reads.resolvePartialsReads, 1);
  t.equal(snapAfter.coordination.reads.totalReads, 1);
  t.equal(snapAfter.coordination.phaseLatencyMs.seed.count, 1);
  t.equal(snapAfter.coordination.phaseLatencyMs.seed.sumMs, 3.5);
  t.equal(snapAfter.coordination.phaseLatencyMs.resolvePartials.count, 1);

  // Paired A6 Raft durability delta helper.
  t.equal(snapAfter.raftDurability.delta.state, RAFT_DURABILITY_CENSUS_DIFF_STATE.COMPARABLE);
  t.ok(snapAfter.raftDurability.delta.sync.commitCount >= 1);

  // Window diff between two snapshots.
  const windowDiff = diffCallCellTelemetrySnapshots(snapAfter, snapBefore);
  t.equal(windowDiff.state, CALL_CELL_TELEMETRY_DIFF_STATE.COMPARABLE);
  t.equal(windowDiff.invocations.totalInvocations, 3);
  t.equal(windowDiff.coordination.writes.totalWrites, 5);
  t.equal(windowDiff.coordination.reads.totalReads, 1);
  t.equal(windowDiff.raftDurability.state, RAFT_DURABILITY_CENSUS_DIFF_STATE.COMPARABLE);

  // Incomparable checks: epoch mismatch and regressed counter.
  const otherStore = createCallCellTelemetryStore();
  t.equal(
    diffCallCellTelemetrySnapshots(otherStore.snapshot(), snapAfter).state,
    CALL_CELL_TELEMETRY_DIFF_STATE.INCOMPARABLE,
  );
  t.equal(
    diffCallCellTelemetrySnapshots(snapBefore, snapAfter).state,
    CALL_CELL_TELEMETRY_DIFF_STATE.INCOMPARABLE,
  );
  t.equal(
    diffCallCellTelemetrySnapshots(readCallCellTelemetrySnapshot(null), snapAfter).state,
    CALL_CELL_TELEMETRY_DIFF_STATE.INCOMPARABLE,
  );
  t.end();
});

test('startup SQL runtime handoff composes callCellTelemetry into invoker, coordinator, and ' +
  'GET /api/admin/diagnostics/call-cells', async (t) => {
  const executed = [];
  const sqlQueryEngine = makeSqlEngineStub(executed);
  const commandOwner = {
    catalogOwner: {getGateway: () => ({setSqlQueryEngine() {}})},
  };
  const startupOwner = {serviceLifecycleCommandOwner: commandOwner};

  attachSqlRuntimeToStartupOwner({
    owner: startupOwner,
    sqlQueryEngine,
    systemTableCache: {get: () => null, getAll: () => []},
    messageRouter: {deliver: async () => ({success: true})},
  });

  t.ok(sqlQueryEngine.callCellTelemetry, 'telemetry store attached to sqlQueryEngine');
  t.equal(startupOwner.callCellTelemetry, sqlQueryEngine.callCellTelemetry);

  // Drive real reduceCoordinator seed + lease + publishPartial + final snapshot through the handoff
  const coordinator = commandOwner.callCellInvoker._reduceCoordinator;
  await coordinator.seedInvocation('inv-handoff-1', [1, 2]);
  await coordinator.acquireReduceLease('inv-handoff-1', 'r1', 1);
  await coordinator.publishPartial('inv-handoff-1', 1, 'r1', '[{"groupKey":"k","aggValue":1}]', 100);
  await coordinator.publishFinalSnapshot('inv-handoff-1', '{"ok":true}', {schemaVersion: 1, slots: []});
  // Drive invocation telemetry hook wired on CallCellInvoker
  commandOwner.callCellInvoker._onInvocationTelemetry({
    activationLeasesPublished: 0,
    bytesEmittedAsPartials: 32,
    configuredConcurrency: 8,
    failureCode: 'none',
    peakConcurrentShardRuns: 1,
    readyCellHits: 1,
    reduceMs: 2,
    selectedPartitionCount: 1,
    shardDispatchMs: 5,
  });

  const api = new AdminWebSocketAPI({
    nodeId: NODE_ID,
    sqlQueryEngine,
    callCellTelemetryAnswerBuilder: createCallCellTelemetryAnswerBuilder({
      nodeId: NODE_ID,
      bootIncarnation: BOOT_INCARNATION,
    }),
    enableAdminStream: false,
  });
  await api.initialize(0, {listen: false});
  try {
    const res = await api.getFastify().inject({
      method: 'GET',
      url: ADMIN_ROUTE.CALL_CELL_DIAGNOSTICS,
    });
    t.equal(res.statusCode, HTTP_OK);
    t.ok(Buffer.byteLength(res.body, 'utf8') <= CALL_CELL_TELEMETRY_ANSWER_MAX_BYTES);
    const body = res.json();
    t.equal(body.availability.state, CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED);
    t.equal(body.invocations.totalInvocations, 1);
    t.equal(body.invocations.succeeded, 1);
    t.equal(body.coordination.writes.seedWrites, 2, 'batched slot INSERT + result INSERT');
    t.equal(body.coordination.reads.seedReads, 0, 'zero pre-SELECT on fresh seed');
    t.equal(body.coordination.writes.leaseWrites, 1, 'single atomic lease UPDATE');
    t.equal(body.coordination.reads.leaseReads, 0, 'zero post-UPDATE SELECT on happy lease');
    t.equal(body.coordination.writes.publishPartialWrites, 1);
    t.equal(body.coordination.reads.publishPartialReads, 0, 'zero pre-SELECT on happy publish');
    t.equal(body.coordination.writes.publishFinalWrites, 1);
    t.equal(body.coordination.writes.totalWrites, 5);
    t.equal(body.coordination.reads.totalReads, 0);
    t.ok(body.raftDurability?.current?.availability?.state === 'measured');
  } finally {
    await api.shutdown();
  }

  // Handoff without Call Cell dependencies leaves callCellTelemetry uncomposed.
  const bareEngine = makeSqlEngineStub([]);
  attachSqlRuntimeToStartupOwner({
    owner: {},
    sqlQueryEngine: bareEngine,
    systemTableCache: null,
    messageRouter: null,
  });
  t.equal(bareEngine.callCellTelemetry, undefined,
    'telemetry stays uncomposed when CallCellInvoker was not attached');
  t.end();
});

test('two-handoff seed-node sequence carries live CallCellTelemetryStore from engine1 to engine2 ' +
  'while keeping pre-injected uncomposed invokers fail-closed', async (t) => {
  const engine1 = makeSqlEngineStub([]);
  const engine2 = makeSqlEngineStub([]);
  const commandOwner = {
    catalogOwner: {getGateway: () => ({setSqlQueryEngine() {}})},
  };
  const startupOwner = {serviceLifecycleCommandOwner: commandOwner};
  const sharedDeps = {
    systemTableCache: {get: () => null, getAll: () => []},
    messageRouter: {deliver: async () => ({success: true})},
  };

  // Seed handoff 1: attaches invoker1 and creates store1 on engine1 + startupOwner.
  attachSqlRuntimeToStartupOwner({owner: startupOwner, sqlQueryEngine: engine1, ...sharedDeps});
  const firstInvoker = commandOwner.callCellInvoker;
  const firstStore = engine1.callCellTelemetry;
  t.ok(firstInvoker, 'first handoff attaches CallCellInvoker');
  t.ok(firstStore, 'first handoff attaches CallCellTelemetryStore');
  t.equal(startupOwner.callCellTelemetry, firstStore);

  // Seed handoff 2: final runtime engine2 has no callCellTelemetry yet; Admin binds to engine2.
  t.equal(engine2.callCellTelemetry, undefined, 'engine2 starts without callCellTelemetry');
  attachSqlRuntimeToStartupOwner({owner: startupOwner, sqlQueryEngine: engine2, ...sharedDeps});
  t.equal(commandOwner.callCellInvoker, firstInvoker, 'second handoff keeps original invoker');
  t.equal(engine2.callCellTelemetry, firstStore,
    'second handoff carries live CallCellTelemetryStore onto final engine2');
  t.equal(startupOwner.callCellTelemetry, firstStore);

  // Record metrics through the live invoker/coordinator wired during handoff 1.
  await firstInvoker._reduceCoordinator.seedInvocation('inv-seed-handoff-2', [1]);
  firstInvoker._onInvocationTelemetry({
    activationLeasesPublished: 1,
    bytesEmittedAsPartials: 48,
    configuredConcurrency: 4,
    failureCode: 'none',
    peakConcurrentShardRuns: 1,
    readyCellHits: 0,
    reduceMs: 3,
    selectedPartitionCount: 1,
    shardDispatchMs: 7,
  });

  // Admin diagnostics reading from engine2 sees the exact live telemetry written by invoker1.
  const answerBuilder = createCallCellTelemetryAnswerBuilder({
    nodeId: NODE_ID,
    bootIncarnation: BOOT_INCARNATION,
  });
  const built = answerBuilder({sqlQueryEngine: engine2});
  const body = JSON.parse(built.body);
  t.equal(built.answer.availability.state, CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED);
  t.equal(body.availability.state, CALL_CELL_TELEMETRY_AVAILABILITY.MEASURED);
  t.equal(body.invocations.totalInvocations, 1);
  t.equal(body.invocations.succeeded, 1);
  t.equal(body.coordination.writes.seedWrites, 2);

  // Pre-injected invoker with no telemetry store on owner or engine stays fail-closed.
  const stubEngine = makeSqlEngineStub([]);
  const stubOwner = {
    serviceLifecycleCommandOwner: {
      catalogOwner: {getGateway: () => ({setSqlQueryEngine() {}})},
      callCellInvoker: {invoke: async () => ({})},
    },
  };
  attachSqlRuntimeToStartupOwner({owner: stubOwner, sqlQueryEngine: stubEngine, ...sharedDeps});
  t.equal(stubEngine.callCellTelemetry, undefined,
    'pre-injected invoker without telemetry store does not fabricate a store');
  const stubBuilt = answerBuilder({sqlQueryEngine: stubEngine});
  const stubBody = JSON.parse(stubBuilt.body);
  t.equal(stubBody.availability.state, CALL_CELL_TELEMETRY_AVAILABILITY.UNAVAILABLE);
  t.equal(stubBody.availability.reason, CALL_CELL_TELEMETRY_UNAVAILABLE_REASON.NOT_COMPOSED);
  t.end();
});
