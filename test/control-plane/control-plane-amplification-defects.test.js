/**
 * Targeted discriminating regression tests for Track C control-plane
 * amplification, active-gate snapshotCoverage, replica-dispatch dead-peer
 * backoff, and cross-leader membership-publication defects (Defects 1, 2B-2E,
 * 5, 6, 7).
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  COLUMN,
  SERVICE_STATUS,
  STATE,
  TABLES,
} from '../../src/constants/index.js';
import {TRANSPORT_EVENT} from '../../src/constants/transport.js';
import {
  SystemTableCache,
  CDC_OPERATIONS,
} from '../../src/cache/system-table-cache.js';
import {
  ReadOnlySystemTableCache,
} from '../../src/cache/read-only-system-table-cache.js';
import {
  MembershipPublicationCoordinator,
} from '../../src/control-plane/membership-publication-coordinator.js';
import {
  MembershipPublicationCoordinatorReconcile,
} from '../../src/control-plane/membership-publication-coordinator-reconcile.js';
import {HeartbeatService} from '../../src/control-plane/heartbeat-service.js';
import {
  ReplicaDispatchService,
} from '../../src/control-plane/replica-dispatch-service.js';
import {
  buildPublicationRecoveryGateSnapshot,
} from '../../src/control-plane/publication-recovery-gate.js';
import {
  buildCanonicalPublicationRecoveryEvidence,
} from '../../src/control-plane/publication-recovery-evidence.js';
import {
  buildPriorityRecoveryObservationSnapshot,
} from '../../src/control-plane/priority-recovery-observation-snapshot.js';
import {
  isRecursivelyImmutableOwnData,
} from '../../src/control-plane/publication-recovery-evidence-builders.js';
import {
  isResolvedNodePlanningAnswerForContext,
} from '../../src/control-plane/readiness-resolved-planning-answer-context.js';
import {
  resolveMembershipEvidenceAuthoritativeReadMode,
  buildPublicationListReadOptions,
} from '../../src/control-plane/membership-publication-planning-evidence.js';
import {
  MEMBERSHIP_PUBLICATION_READ_PROFILE,
  MEMBERSHIP_PUBLICATION_READ_SOURCE,
  MEMBERSHIP_PUBLICATION_STATUS,
} from '../../src/control-plane/membership-publication-row-contract.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway-constants.js';
import {RECONCILE_REASON} from '../../src/workflow/reconcile-queue-constants.js';
import {
  createReadinessServiceForTest,
} from '../helpers/readiness-service-fixture.js';

const NOW_MS = 1_700_000_000_000;

function makeReadyNodeRow(nodeId, nowMs = NOW_MS) {
  return {
    [COLUMN.NODE_ID]: nodeId,
    node_address: `ws://${nodeId}:9000`,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    [COLUMN.CONNECTION_STATE]: STATE.READY,
    [COLUMN.LAST_HEARTBEAT]: nowMs,
    [COLUMN.READY_LEASE_EXPIRES_AT]: nowMs + 60_000,
    [COLUMN.STORAGE_BUDGET_BYTES]: 20_000_000,
  };
}

test('Defect 1: ReadOnlySystemTableCache delivers apply-change deltas so ' +
  'joiner readiness classifies mutations with zero unclassified changes',
async (t) => {
  const writable = new SystemTableCache();
  writable.applySystemTableChange(
    TABLES.NODES,
    CDC_OPERATIONS.UPSERT,
    makeReadyNodeRow('node-1'),
  );
  const readOnly = new ReadOnlySystemTableCache(writable);
  const readiness = createReadinessServiceForTest({
    nodeId: 'node-2',
    systemTableCache: readOnly,
    now: () => NOW_MS,
  });
  t.teardown(() => readiness.shutdown());

  // Establish baseline and apply a heartbeat mutation to the underlying cache.
  readiness.readPlanningProjectionIdentity('node-1', NOW_MS);
  writable.applySystemTableChange(
    TABLES.NODES,
    CDC_OPERATIONS.UPSERT,
    makeReadyNodeRow('node-1', NOW_MS + 1000),
  );
  const owner = readiness.readinessPlanningSnapshotOwner;
  const observation = owner.readCurrentSourceObservation();
  t.equal(
    owner.hasUnclassifiedSourceChange(observation),
    false,
    'joiner ReadOnlySystemTableCache classifies underlying mutations with 0 unclassified source changes',
  );
});

test('Defect 2B: reconcile() publishes cleanly on first attempt when ' +
  'localReporter and transport grace change, while external drift is still refused',
async (t) => {
  let nowMs = NOW_MS;
  const cache = new SystemTableCache();
  cache.applySystemTableChange(
    TABLES.NODES,
    CDC_OPERATIONS.UPSERT,
    makeReadyNodeRow('node-1', nowMs),
  );
  let consecutiveFailures = 0;
  const readiness = createReadinessServiceForTest({
    nodeId: 'node-1',
    systemTableCache: cache,
    heartbeatService: {
      getHeartbeatPublicationDiagnostics: () => ({
        consecutiveFailures,
        lastFailureAtMs: consecutiveFailures > 0 ? nowMs : null,
        lastFailureStage: consecutiveFailures > 0 ? 'write' : null,
        lastSuccessAtMs: nowMs,
        publicationPath: 'direct',
      }),
    },
    messageRouter: {
      getConnectionState: () => STATE.CONNECTED,
      getConnectedNodes: () => new Set(['node-1']),
      nodeConnections: new Map([['node-1', {state: STATE.CONNECTED}]]),
      on() {},
      off() {},
    },
    now: () => nowMs,
  });
  t.teardown(() => readiness.shutdown());

  const owner = readiness.readinessPlanningSnapshotOwner;
  // Prime initial snapshot.
  owner.reconcile('node-1', {options: {}});
  t.ok(owner.readCompleted('node-1', owner.captureBuildOptionsKey('node-1', {})),
    'initial reconcile publishes completed snapshot');

  // Mutate localReporter failure diagnostics before the next reconcile (no
  // cache write!) so pre-build liveness reconciliation must fold it BEFORE
  // startSource is snapshotted.
  consecutiveFailures = 3;
  nowMs += 50;
  const beforeBuilds = owner.buildCount;
  const published = owner.reconcile('node-1', {options: {}});
  t.equal(owner.buildCount, beforeBuilds + 1, 'single build performed');
  t.not(
    published.readinessPlanningTokenStatus,
    'stale',
    'reconcile publishes cleanly on first attempt without self-refusal',
  );

  // Mid-build transport grace transition via owned build hook must also publish.
  const origBuild = readiness.buildNodeReadinessSyncCurrent.bind(readiness);
  let graceFlipped = false;
  readiness.buildNodeReadinessSyncCurrent = (nodeId, opts) => {
    if (!graceFlipped) {
      graceFlipped = true;
      owner.runWithOwnedTransportGrace(nodeId, () => {
        readiness.nodeLivenessSemanticProjectionOwner
          .recordTransportGraceEvidence(
            nodeId,
            {eligible: true, startedAtMs: nowMs},
            nowMs,
          );
      });
    }
    return origBuild(nodeId, opts);
  };
  const gracePublished = owner.reconcile('node-1', {options: {}});
  t.not(
    gracePublished.readinessPlanningTokenStatus,
    'stale',
    'owned transport-grace update during reconcile publishes without self-refusal',
  );

  // Inverse witness: EXTERNAL mid-build transport grace drift is still refused.
  let externalDrifted = false;
  readiness.buildNodeReadinessSyncCurrent = (nodeId, opts) => {
    const result = origBuild(nodeId, opts);
    if (!externalDrifted) {
      externalDrifted = true;
      readiness.nodeLivenessSemanticProjectionOwner
        .recordTransportGraceEvidence(
          nodeId,
          {eligible: true, startedAtMs: nowMs},
          nowMs,
        );
    }
    return result;
  };
  const refused = owner.reconcile('node-1', {options: {}});
  t.equal(
    refused.readinessPlanningTokenStatus,
    'stale',
    'external unowned mid-build liveness drift is still refused fail-closed',
  );
});

test('Defect 2C: sync AVAILABLE planning answer remembers resolved identity ' +
  'so downstream context lookup avoids a second merge', async (t) => {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(
    TABLES.NODES,
    CDC_OPERATIONS.UPSERT,
    makeReadyNodeRow('node-1'),
  );
  const readiness = createReadinessServiceForTest({
    nodeId: 'node-1',
    systemTableCache: cache,
    now: () => NOW_MS,
  });
  t.teardown(() => readiness.shutdown());

  const observedAt = new Date(NOW_MS).toISOString();
  const membershipPublication = {
    publicationEpoch: 4,
    status: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
    publishedActiveNodeIds: ['node-1'],
    requiredAckNodeIds: ['node-1'],
    acknowledgedNodeIds: ['node-1'],
  };
  const answer = readiness.resolveNodeMembershipPublicationPlanningAnswerSync(
    'node-1',
    observedAt,
    membershipPublication,
    {},
  );
  t.ok(answer, 'sync AVAILABLE planning answer resolved');
  t.equal(
    isResolvedNodePlanningAnswerForContext(
      readiness,
      answer,
      {nodeId: 'node-1', observedAt},
      membershipPublication,
    ),
    true,
    'resolved sync planning answer retains its context identity',
  );

  let extraMerges = 0;
  const origMerge = readiness.mergeMembershipPublicationPlanningSnapshot;
  readiness.mergeMembershipPublicationPlanningSnapshot = function(...args) {
    extraMerges += 1;
    return origMerge.apply(this, args);
  };
  const reused = readiness
    .resolveMemoizedMembershipPublicationPlanningSnapshotForContextSync(
      {
        nodeId: 'node-1',
        observedAt,
        membershipPublicationPlanningSnapshot: answer,
      },
      membershipPublication,
    );
  t.equal(reused, answer, 'downstream stage reuses exact resolved answer identity');
  t.equal(extraMerges, 0, 'downstream stage performs 0 extra merges');
});

test('Defect 2D: canonical gate, observation, and evidence outputs are ' +
  'recursively immutable own data so WeakMap caches hit without freezing caller inputs',
async (t) => {
  const mutableSummary = {satisfied: true, degradedPartitionIds: []};
  const mutableWitness = {state: 'closed', unresolvedPartitionIds: []};
  const gate = buildPublicationRecoveryGateSnapshot({
    publicationEpoch: 5,
    publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
    priorityPartitionSummary: mutableSummary,
    priorityRecoveryClosureWitness: mutableWitness,
    requiredAckNodeIds: ['node-1'],
    acknowledgedNodeIds: ['node-1'],
  });
  t.equal(
    isRecursivelyImmutableOwnData(gate),
    true,
    'gate output satisfies isRecursivelyImmutableOwnData',
  );
  t.equal(Object.isFrozen(mutableSummary), false,
    'unfrozen caller summary is cloned, never frozen in place');
  t.equal(Object.isFrozen(mutableWitness), false,
    'unfrozen caller witness is cloned, never frozen in place');

  const obs = buildPriorityRecoveryObservationSnapshot({
    publicationConvergenceGate: gate,
  });
  t.equal(
    isRecursivelyImmutableOwnData(obs),
    true,
    'observation snapshot satisfies isRecursivelyImmutableOwnData',
  );

  const evidenceMemo = new WeakMap();
  const evidence1 = buildCanonicalPublicationRecoveryEvidence({
    publicationConvergence: gate,
    publicationConvergenceGate: gate,
    priorityRecoveryObservation: obs,
  }, evidenceMemo);
  const evidence2 = buildCanonicalPublicationRecoveryEvidence({
    publicationConvergence: gate,
    publicationConvergenceGate: gate,
    priorityRecoveryObservation: obs,
  }, evidenceMemo);
  t.equal(
    isRecursivelyImmutableOwnData(evidence1),
    true,
    'canonical publication evidence satisfies isRecursivelyImmutableOwnData',
  );
  t.equal(
    evidence2,
    evidence1,
    'publicationEvidenceByConvergence hits WeakMap cache on identical immutable inputs',
  );
});

test('Defect 2E: raw TABLES.NODES heartbeat writes do not bust ' +
  '_clusterCandidateSyncMemoByPublisher while semantic transitions do',
async (t) => {
  let nowMs = NOW_MS;
  const cache = new SystemTableCache();
  cache.applySystemTableChange(
    TABLES.NODES,
    CDC_OPERATIONS.UPSERT,
    makeReadyNodeRow('node-1', nowMs),
  );
  cache.applySystemTableChange(
    TABLES.NODES,
    CDC_OPERATIONS.UPSERT,
    makeReadyNodeRow('node-2', nowMs),
  );
  const readiness = createReadinessServiceForTest({
    nodeId: 'node-1',
    systemTableCache: cache,
    now: () => nowMs,
  });
  t.teardown(() => readiness.shutdown());
  const coordinator = new MembershipPublicationCoordinator({
    nodeId: 'node-1',
    systemTableCache: cache,
    controlPlaneReadinessService: readiness,
    now: () => nowMs,
  });
  t.teardown(() => coordinator.stopOwnerMembershipDriver?.());

  let planningReads = 0;
  const origRead = coordinator.readPublicationPlanningSnapshotSync.bind(coordinator);
  coordinator.readPublicationPlanningSnapshotSync = (options) => {
    planningReads += 1;
    return origRead(options);
  };

  const candidateOpts = {deferNestedPriorityRecoveryPlanning: true};
  // Prime initial snapshot & memo once.
  const first = coordinator.deriveClusterMembershipCandidateSync(candidateOpts);
  const readsAfterPrime = planningReads;

  // Fresh heartbeat only updates last_heartbeat/ready_lease_expires_at.
  nowMs += 500;
  cache.applySystemTableChange(
    TABLES.NODES,
    CDC_OPERATIONS.UPSERT,
    makeReadyNodeRow('node-2', nowMs),
  );
  const afterHeartbeat = coordinator.deriveClusterMembershipCandidateSync(
    candidateOpts,
  );
  t.equal(afterHeartbeat, first,
    'raw heartbeat mutation hits _clusterCandidateSyncMemoByPublisher');
  t.equal(planningReads, readsAfterPrime,
    '0 extra candidate sweeps on fresh heartbeat');

  // Semantic transition (node-2 becomes stopped/disconnected) must bust memo.
  cache.applySystemTableChange(TABLES.NODES, CDC_OPERATIONS.UPSERT, {
    ...makeReadyNodeRow('node-2', nowMs),
    [COLUMN.STATUS]: SERVICE_STATUS.STOPPED,
    [COLUMN.CONNECTION_STATE]: STATE.DISCONNECTED,
  });
  const afterSemanticChange = coordinator.deriveClusterMembershipCandidateSync(
    candidateOpts,
  );
  t.not(afterSemanticChange, first, 'semantic node transition invalidates memo');
  t.equal(planningReads, readsAfterPrime + 1,
    'semantic change triggers fresh derivation');
});

test('Defect 5: active-gate handoff receives authoritative snapshotCoverage ' +
  'witness in both owner driver and heartbeat reconcile tick while keeping ' +
  'incomplete coverage fail-closed', async (t) => {
  const allNodeIds = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];
  const nodeRows = allNodeIds.map((id) => makeReadyNodeRow(id));
  const fullReadinessEntries = allNodeIds.map((id) => ({
    nodeId: id,
    dimensions: {
      clusterMemberHealthy: true,
      processAlive: true,
      controlPlaneRecoveryEligible: true,
    },
  }));
  const publishedRow = {
    publicationEpoch: 12,
    status: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
    publishedActiveNodeIds: allNodeIds,
    requiredAckNodeIds: allNodeIds,
    acknowledgedNodeIds: allNodeIds,
    sourceSnapshotVersion: 12,
    priorityPartitionSummary: {satisfied: true},
  };

  let capturedOwnerHandoff = null;
  const driverCtx = {
    nodeId: 'n1',
    systemTableCache: {
      get: (table, key) =>
        table === TABLES.PARTITIONS && key === 'control_plane_publications-p1' ?
          {leader_node_id: 'n1'} : null,
      find: () => null,
    },
    cdcIntegrationService: {canWriteSystemTableLocally: () => true},
    assertSingleMembershipPartition: () => {},
    now: () => NOW_MS,
    readPublicationPlanningSnapshot: async () => ({
      nodeRows,
      readinessEntries: fullReadinessEntries,
      readinessByNodeId: null,
      latestPublicationRow: publishedRow,
      latestPublishedPublicationRow: publishedRow,
    }),
    refreshDeferredPublicationsCacheFromAuthority: async () => {},
    refreshDeferredPropagatedCachesFromAuthority: async () => {},
    _emitConvergenceDecisionTrace: () => {},
    _buildPublicationReadinessTraceFields: (handoff) => {
      capturedOwnerHandoff = handoff;
      return {};
    },
    logger: {warn() {}},
  };
  await MembershipPublicationCoordinatorReconcile.prototype
    .driveOwnerMembershipReconcile.call(driverCtx);
  t.ok(capturedOwnerHandoff, 'owner driver built active-gate handoff contract');
  t.equal(
    capturedOwnerHandoff.activeGateCatchupFence.snapshotCoverage.covered,
    true,
    'healthy 7-node cluster has covered snapshotCoverage',
  );
  t.equal(
    capturedOwnerHandoff.activeGateCatchupFence.promotionAllowed,
    true,
    'healthy 7-node cluster converges to promotionAllowed=true',
  );
  t.not(capturedOwnerHandoff.state, 'degraded',
    'healthy 7-node cluster is no longer permanently degraded');

  // Inverse witness: only 2 of 7 nodes observed -> fail-closed degraded.
  let incompleteHandoff = null;
  driverCtx.readPublicationPlanningSnapshot = async () => ({
    nodeRows,
    readinessEntries: fullReadinessEntries.slice(0, 2),
    readinessByNodeId: null,
    latestPublicationRow: publishedRow,
    latestPublishedPublicationRow: publishedRow,
  });
  driverCtx._buildPublicationReadinessTraceFields = (handoff) => {
    incompleteHandoff = handoff;
    return {};
  };
  await MembershipPublicationCoordinatorReconcile.prototype
    .driveOwnerMembershipReconcile.call(driverCtx);
  t.equal(
    incompleteHandoff.activeGateCatchupFence.snapshotCoverage.covered,
    false,
    '2/7 observed nodes fail closed with incomplete snapshotCoverage',
  );
  t.equal(
    incompleteHandoff.activeGateCatchupFence.promotionAllowed,
    false,
    'incomplete coverage denies promotion fail-closed',
  );

  // HeartbeatService scheduled reconcile tick also passes snapshotCoverage.
  let capturedHeartbeatHandoff = null;
  const hbCtx = Object.assign(Object.create(HeartbeatService.prototype), {
    nodeId: 'n1',
    scheduledReconcileTickInFlight: false,
    scheduledReconcileObligationEnabled: false,
    logger: {warn() {}, error() {}},
    systemTableCache: {
      getAll: (table) => table === TABLES.PARTITIONS ? [{
        table_id: TABLES.CONTROL_PLANE_PUBLICATIONS,
        partition_id: 'control_plane_publications-p1',
        leader_node_id: 'n1',
      }] : [],
    },
    membershipPublicationService: {
      readPublicationPlanningSnapshot: async () => ({
        nodeRows,
        readinessEntries: fullReadinessEntries,
        readinessByNodeId: null,
        latestPublicationRow: {
          ...publishedRow,
          publishedActiveNodeIds: allNodeIds.slice(0, 6),
        },
        latestPublishedPublicationRow: {
          ...publishedRow,
          publishedActiveNodeIds: allNodeIds.slice(0, 6),
        },
      }),
      reconcileActiveGateMembershipPublication: async (handoff) => {
        capturedHeartbeatHandoff = handoff;
      },
    },
  });
  await hbCtx.runScheduledMembershipPublicationReconcileTick();
  t.ok(capturedHeartbeatHandoff, 'heartbeat tick drove active-gate reconcile');
  t.equal(
    capturedHeartbeatHandoff.activeGateCatchupFence.snapshotCoverage.covered,
    true,
    'heartbeat tick passes authoritative snapshotCoverage witness',
  );
});

test('Defect 6: replica-dispatch dead-peer deferrals back off exponentially, ' +
  'rate-limit INFO logs, and reset on progress or peer reconnect', async (t) => {
  const scheduled = [];
  const infoLogs = [];
  const debugLogs = [];
  const routerListeners = new Map();
  const messageRouter = {
    on(eventName, listener) {
      if (!routerListeners.has(eventName)) routerListeners.set(eventName, []);
      routerListeners.get(eventName).push(listener);
    },
    off(eventName, listener) {
      const list = routerListeners.get(eventName) || [];
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
    },
    emit(eventName, payload) {
      for (const listener of routerListeners.get(eventName) || []) {
        listener(payload);
      }
    },
  };
  const cache = new SystemTableCache();
  const readiness = createReadinessServiceForTest({
    nodeId: 'node-1',
    systemTableCache: cache,
    now: () => NOW_MS,
  });
  t.teardown(() => readiness.shutdown());
  const dispatch = new ReplicaDispatchService({
    nodeId: 'node-1',
    messageRouter,
    systemTableCache: cache,
    cdcIntegrationService: {
      updateSystemTableRow: async () => ({success: true}),
      upsertSystemTableRow: async () => ({success: true}),
    },
    rebalanceCoordinator: {},
    controlPlaneReadinessService: readiness,
    operationDispatchRetryAfterMs: 250,
    setTimeoutFn: (fn, delayMs) => {
      const handle = {fn, delayMs, cleared: false};
      scheduled.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => {
      if (handle) handle.cleared = true;
    },
  });
  dispatch.logger = {
    info: (msg, ctx) => infoLogs.push({msg, ctx}),
    debug: (msg, ctx) => debugLogs.push({msg, ctx}),
    warn() {},
    error() {},
  };
  dispatch.initialize();
  t.teardown(() => dispatch.stop());

  const opId = 'op-dead-peer-1';
  const row = {operation_id: opId, target_node_id: 'node-dead'};
  const retryableError = new Error('No connection to node-dead');
  const observedDelays = [];
  for (let attempt = 0; attempt < 7; attempt += 1) {
    dispatch.deferOperationDispatchRetry(opId, retryableError, row);
    const armed = scheduled.at(-1);
    observedDelays.push(armed.delayMs);
    // Simulate timer expiring before next retry attempt.
    dispatch.operationDispatchDeferredRetries.delete(opId);
  }
  t.same(
    observedDelays,
    [250, 500, 1000, 2000, 4000, 5000, 5000],
    'dead-peer deferrals follow bounded exponential backoff 250->500->1s->2s->4s->5s',
  );
  const deferredInfoLogs = infoLogs.filter(
    (entry) => entry.ctx?.operationId === opId,
  );
  const deferredDebugLogs = debugLogs.filter(
    (entry) => entry.ctx?.operationId === opId,
  );
  t.equal(deferredInfoLogs.length, 1,
    'identical dead-peer deferral emits 1 INFO log within 10s window');
  t.equal(deferredDebugLogs.length, 6,
    'suppressed repeats are downgraded to debug');

  // Reconnect event for node-dead resets backoff streak immediately without
  // tearing down an armed fenced retry.
  dispatch.deferOperationDispatchRetry(opId, retryableError, row);
  messageRouter.emit(TRANSPORT_EVENT.CONNECTION_ESTABLISHED, {
    nodeId: 'node-dead',
  });
  dispatch.operationDispatchDeferredRetries.delete(opId);
  dispatch.deferOperationDispatchRetry(opId, retryableError, row);
  t.equal(
    scheduled.at(-1).delayMs,
    250,
    'peer reconnect resets backoff streak back to 250ms',
  );
});

test('Defect 7: cross-leader PLANNING+CACHE_PREFERRED uses OWNER_RPC_PREFERRED, ' +
  'queue backs off 1s->2s->4s->8s->15s, and duplicate cache echoes do not wake backoff',
async (t) => {
  // 1. Cross-leader read mode mapping.
  t.equal(
    resolveMembershipEvidenceAuthoritativeReadMode({
      tableName: TABLES.NODES,
      readSource: MEMBERSHIP_PUBLICATION_READ_SOURCE.CACHE_PREFERRED,
    }),
    CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED,
    'PLANNING + CACHE_PREFERRED uses OWNER_RPC_PREFERRED instead of OWNER_LOCAL_ONLY',
  );
  t.equal(
    resolveMembershipEvidenceAuthoritativeReadMode({
      tableName: TABLES.SERVICES,
      readSource: MEMBERSHIP_PUBLICATION_READ_SOURCE.AUTHORITATIVE_PREFERRED,
    }),
    CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED,
    'non-NODES AUTHORITATIVE_PREFERRED uses OWNER_RPC_PREFERRED',
  );
  t.equal(
    buildPublicationListReadOptions({
      readProfile: MEMBERSHIP_PUBLICATION_READ_PROFILE.PLANNING,
    }).authoritativeReadMode,
    CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY,
    'control_plane_publications list read stays OWNER_LOCAL_ONLY on write leader',
  );

  // 2. Exponential backoff 1s->2s->4s->8s->15s->15s & non-waking duplicate cache echo.
  const retryDelays = [];
  let activeTimer = null;
  let drainAttempts = 0;
  const cache = new SystemTableCache();
  const coordinator = new MembershipPublicationCoordinator({
    nodeId: 'node-1',
    systemTableCache: cache,
    now: () => NOW_MS,
  });
  coordinator.reconcileQueue.setTimeoutFn = (fn, delayMs) => {
    retryDelays.push(delayMs);
    activeTimer = {fn, delayMs, cleared: false};
    return activeTimer;
  };
  coordinator.reconcileQueue.clearTimeoutFn = (handle) => {
    if (handle) handle.cleared = true;
  };
  coordinator.reconcileClusterMembership = async () => {
    drainAttempts += 1;
    throw new Error('No connection to node-2');
  };
  t.teardown(() => {
    coordinator.reconcileQueue.shutdown();
    coordinator.stopOwnerMembershipDriver?.();
  });

  const pubRowEpoch5 = {
    publicationEpoch: 5,
    status: MEMBERSHIP_PUBLICATION_STATUS.OPEN,
    publishedActiveNodeIds: ['node-1', 'node-2'],
    requiredAckNodeIds: ['node-1', 'node-2'],
    acknowledgedNodeIds: ['node-1'],
  };
  coordinator.enqueueClusterMembershipReconcile(
    RECONCILE_REASON.CONTROL_PLANE_PUBLICATION_CACHE_UPDATE,
    {latestPublicationRow: pubRowEpoch5},
  );
  // Drain 6 consecutive retryable failures.
  for (let step = 0; step < 6; step += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (step === 1) {
      // Inject a duplicate unchanged cache echo while backoff timer is active:
      // must NOT clear/wake the active timer!
      const timerBeforeEcho = activeTimer;
      coordinator.enqueueClusterMembershipReconcile(
        RECONCILE_REASON.CONTROL_PLANE_PUBLICATION_CACHE_UPDATE,
        {latestPublicationRow: {...pubRowEpoch5}},
      );
      t.equal(
        timerBeforeEcho.cleared,
        false,
        'duplicate unchanged CONTROL_PLANE_PUBLICATION_CACHE_UPDATE echo does NOT wake active backoff timer',
      );
    }
    if (step < 5 && activeTimer && !activeTimer.cleared) {
      const fire = activeTimer.fn;
      activeTimer = null;
      fire();
    }
  }
  t.same(
    retryDelays,
    [1000, 2000, 4000, 8000, 15000, 15000],
    'membership-publication queue backs off 1s->2s->4s->8s->15s->15s',
  );
  t.equal(drainAttempts, 6, 'echo did not trigger extra unbacked-off drain attempts');

  // An actual publication progress advance (new ack) MUST wake immediately!
  const timerBeforeProgress = activeTimer;
  coordinator.enqueueClusterMembershipReconcile(
    RECONCILE_REASON.CONTROL_PLANE_PUBLICATION_CACHE_UPDATE,
    {
      latestPublicationRow: {
        ...pubRowEpoch5,
        status: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
        acknowledgedNodeIds: ['node-1', 'node-2'],
      },
    },
  );
  t.equal(
    timerBeforeProgress.cleared,
    true,
    'genuine publication progress advance wakes active backoff timer immediately',
  );
});
