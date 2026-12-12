// Discriminating witnesses for Track D (7-Node Formation Scalability bottlenecks):
// - Bug A: Local process-pressure sample stamped slightly ahead of pass-start nowMs
//   must classify FRESH (not OBSERVATION_STALE) and recover src.limit 1 -> 2, while
//   remote future-skewed or genuinely stale samples still fail closed as OBSERVATION_STALE.
// - Bug B1: buildPublicationRecoveryGateSnapshot and buildPriorityRecoveryPlanningProjection
//   reuse frozen outputs on identical inputs and invalidate immediately on any 1-field
//   mutation, generation advance, or cache swap.
// - Bug B2: ReplicaPlacementOwner ignores non-placement SERVICES_CHANGED updates (e.g.
//   updated_at-only or non-partition services), still wakes immediately on status/raft_role
//   changes, and coalesces bursty SERVICES_CHANGED / TARGET_CAPACITY_CHANGED wakes.
// - Bug C: ReplicaDispatchOperationExecution skips stale PENDING CDC replay rows once live
//   workflow/repository/local-ledger state has advanced past PENDING (0 readiness/dispatch
//   calls, 0 retained-row repair refusals) while still dispatching genuine PENDING rows.
// - Seed registration: SeedRegistrationPhase yields macrotask turns across 46-partition
//   registration, system-table registration, and partition-size batches.
import {test} from 'node:test';
import {setImmediate as nextCheckPhase} from 'node:timers/promises';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  CDC_OPERATION,
  COLUMN,
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {ResourceDiagnosticsSampler} from '../../src/diagnostics/resource-diagnostics-sampler.js';
import {
  PLACEMENT_ADAPTIVE_BUDGET_REASON as REASON,
  PLACEMENT_ADAPTIVE_OBSERVATION_STATE as OBS_STATE,
  PLACEMENT_ADAPTIVE_WINDOW_ACTION as ACTION,
  createAdaptivePlacementBudgetController,
} from '../../src/rebalancer/replica-placement-adaptive-budget.js';
import {
  createControlPlanePlacementNodeObservationReader,
} from '../../src/rebalancer/replica-placement-owner-capacity.js';
import {createReplicaPlacementOwner} from '../../src/rebalancer/replica-placement-owner.js';
import {
  PLACEMENT_FORMATION_STATE,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {OperationType} from '../../src/rebalancer/replica-operation-progress.js';
import {
  buildPublicationRecoveryGateSnapshot,
} from '../../src/control-plane/publication-recovery-gate.js';
import {
  ReplicaDispatchOperationExecution,
} from '../../src/control-plane/replica-dispatch-operation-execution.js';
import {BootstrapService} from '../../src/bootstrap/bootstrap-service.js';
import {SeedRegistrationPhase} from '../../src/bootstrap/phases/seed-registration-phase.js';
import {SYSTEM_TABLE_SCHEMAS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {createReadinessServiceForTest} from '../helpers/readiness-service-fixture.js';

const BASE_NOW_MS = 1_760_000_000_000;
const LEASE_MS = 60_000;
const SEED_PARTITION_COUNT = 46;
const MAX_BATCH_WITHOUT_YIELD = 4;

function createInMemoryTableCache(initial = {}) {
  const tables = new Map();
  const versions = new Map();
  const applyListeners = new Set();
  const keyFieldFor = (table) => ({
    [TABLES.NODES]: COLUMN.NODE_ID,
    [TABLES.SERVICES]: COLUMN.SERVICE_ID,
    [TABLES.PARTITIONS]: COLUMN.PARTITION_ID,
    [TABLES.TABLES]: COLUMN.TABLE_ID,
    [TABLES.REPLICA_OPERATIONS]: COLUMN.OPERATION_ID,
  }[table] || 'id');
  const ensureTable = (table) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  for (const [table, rows] of Object.entries(initial)) {
    const map = ensureTable(table);
    const keyField = keyFieldFor(table);
    for (const row of rows) map.set(row[keyField], {...row});
  }
  return {
    get: (table, key) => tables.get(table)?.get(key) ?? null,
    getAll: (table) => [...(tables.get(table)?.values() || [])],
    filter: (table, pred) => [...(tables.get(table)?.values() || [])].filter(pred),
    getTableMutationVersion: (table) => versions.get(table) || 0,
    bump(table) {
      versions.set(table, (versions.get(table) || 0) + 1);
    },
    onCacheApplyChange: (fn) => applyListeners.add(fn),
    offCacheApplyChange: (fn) => applyListeners.delete(fn),
    onCacheChange: () => {},
    offCacheChange: () => {},
    applySystemTableChange(table, op, row) {
      const map = ensureTable(table);
      const key = row[keyFieldFor(table)];
      if (op === CDC_OPERATION.DELETE) map.delete(key);
      else map.set(key, {...row});
      versions.set(table, (versions.get(table) || 0) + 1);
      for (const listener of [...applyListeners]) listener(table, op, row);
    },
  };
}

function createMinimalLedgerDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE replica_operations (
      operation_id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      partition_id TEXT,
      entity_type TEXT,
      entity_id TEXT,
      replica_id TEXT,
      source_replica_id TEXT,
      source_node_id TEXT,
      target_node_id TEXT,
      copy_source_node_id TEXT,
      target_claim_key TEXT,
      workflow_step TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER,
      updated_at INTEGER,
      completed_at INTEGER,
      steps_history TEXT
    );
  `);
  return db;
}

function createSilentLogger() {
  return {debug() {}, info() {}, warn() {}, error() {}};
}

test('Bug A: local pressure sample stamped after pass-start nowMs is FRESH and grows src.limit 1 -> 2 while stale/remote samples stay OBSERVATION_STALE', () => {
  let samplerNowMs = BASE_NOW_MS - 1_000;
  let currentEldMs = 140;
  let currentElu = 0.96;
  const cache = createInMemoryTableCache({
    [TABLES.NODES]: [
      {
        [COLUMN.NODE_ID]: 'n01',
        [COLUMN.BOOT_INCARNATION]: 1,
        memory_mb: 16_384,
        memory_usage_percent: 35,
      },
      {
        [COLUMN.NODE_ID]: 'n02',
        [COLUMN.BOOT_INCARNATION]: 1,
        memory_mb: 16_384,
        memory_usage_percent: 35,
        telemetry_sampled_at: BASE_NOW_MS + 2_002,
        telemetry_sample_id: 201,
        resource_sample_interval_ms: 1_000,
        event_loop_delay_ms: 10,
        event_loop_utilization_percent: 20,
      },
      {
        [COLUMN.NODE_ID]: 'n03',
        [COLUMN.BOOT_INCARNATION]: 1,
        memory_mb: 16_384,
        memory_usage_percent: 35,
        telemetry_sampled_at: BASE_NOW_MS - 20_000,
        telemetry_sample_id: 202,
        resource_sample_interval_ms: 1_000,
        event_loop_delay_ms: 10,
        event_loop_utilization_percent: 20,
      },
    ],
  });
  const sampler = new ResourceDiagnosticsSampler({
    nodeId: 'n01',
    nowFn: () => samplerNowMs,
    cpuUsageFn: () => ({user: 200_000, system: 50_000}),
    cpusFn: () => [{model: 'cpu-0'}, {model: 'cpu-1'}],
    eluFn: () => ({utilization: currentElu}),
    eventLoopDelayProvider: () => currentEldMs,
  });
  // Prime initial baseline sample so Pass 1 has a valid 1000ms sample interval.
  sampler.getSharedProcessPressureSample();
  samplerNowMs = BASE_NOW_MS;
  const readNodeObservation = createControlPlanePlacementNodeObservationReader({
    localNodeId: 'n01',
    resourceDiagnosticsSampler: sampler,
    systemTableCache: cache,
  });
  const controller = createAdaptivePlacementBudgetController({
    readNodeObservation,
    sourceWindow: {
      initialLimit: 2,
      minLimit: 1,
      maxLimit: 8,
      minAdjustIntervalMs: 1_000,
      requiredHealthySamplesAfterDecrease: 1,
    },
  });
  const nodeInput = {
    eligibility: {
      eligibleNodeIds: ['n01', 'n02', 'n03'],
      nodeBoots: new Map([['n01', 1], ['n02', 1], ['n03', 1]]),
      declaredHosts: new Map([['n01', 'h1'], ['n02', 'h2'], ['n03', 'h3']]),
    },
  };

  // Pass 1: Congested local sample drives n01 src.limit 2 -> 1.
  const congestedSnap = controller.evaluatePassBudgets({
    nodeInput,
    occupancy: {bySource: new Map([['n01', 2]]), byTarget: new Map(), unrecordedSourceCopies: 0},
    waitingBySource: new Map([['n01', 4]]),
    waitingByTarget: new Map(),
    nowMs: BASE_NOW_MS,
  });
  assert.equal(congestedSnap.sourceDecisions.get('n01').action, ACTION.DECREASE);
  assert.equal(congestedSnap.sourceBudgetOf('n01'), 1);

  // Pass 2: Pass starts at passNowMs = BASE_NOW_MS + 2000; mid-pass synchronous local
  // pressure read stamps sampledAtMs = passNowMs + 2 at eld=24.8ms, elu=89.93%.
  const passNowMs = BASE_NOW_MS + 2_000;
  samplerNowMs = passNowMs + 2;
  currentEldMs = 24.8;
  currentElu = 0.8993;

  const recoverySnap = controller.evaluatePassBudgets({
    nodeInput,
    occupancy: {
      bySource: new Map([['n01', 1], ['n02', 1], ['n03', 1]]),
      byTarget: new Map(),
      unrecordedSourceCopies: 0,
    },
    waitingBySource: new Map([['n01', 4], ['n02', 4], ['n03', 4]]),
    waitingByTarget: new Map(),
    nowMs: passNowMs,
  });

  const localDecision = recoverySnap.sourceDecisions.get('n01');
  assert.equal(localDecision.observationState, OBS_STATE.FRESH,
    'live local process sample collected mid-pass (+2ms) must be FRESH, not OBSERVATION_STALE');
  assert.equal(localDecision.action, ACTION.INCREASE);
  assert.equal(localDecision.reason, REASON.HEALTHY_BUDGET_CONSTRAINED_DEMAND);
  assert.equal(localDecision.previousLimit, 1);
  assert.equal(localDecision.limit, 2, 'n01 src.limit must recover 1 -> 2 at eld=24.8ms, elu=89.93%');

  // Remote future-skewed sample (+2ms) and genuinely old remote sample (-20s) MUST still fail closed.
  const remoteFuture = recoverySnap.sourceDecisions.get('n02');
  assert.equal(remoteFuture.observationState, OBS_STATE.STALE);
  assert.equal(remoteFuture.reason, REASON.OBSERVATION_STALE);

  const remoteOld = recoverySnap.sourceDecisions.get('n03');
  assert.equal(remoteOld.observationState, OBS_STATE.STALE);
  assert.equal(remoteOld.reason, REASON.OBSERVATION_STALE);

  // Genuinely stale local sample (older than maxSampleAgeMs=15s) MUST still fail closed.
  const staleLocalSnap = controller.evaluatePassBudgets({
    nodeInput: {
      eligibility: {
        eligibleNodeIds: ['n01'],
        nodeBoots: new Map([['n01', 1]]),
        declaredHosts: new Map([['n01', 'h1']]),
      },
    },
    occupancy: {bySource: new Map([['n01', 2]]), byTarget: new Map(), unrecordedSourceCopies: 0},
    waitingBySource: new Map([['n01', 4]]),
    waitingByTarget: new Map(),
    nowMs: passNowMs + 25_000,
  });
  // samplerNowMs is still passNowMs + 2 (< nowMs - 15s), so sampler returns cached old sample.
  assert.equal(staleLocalSnap.sourceDecisions.get('n01').observationState, OBS_STATE.STALE);
  assert.equal(staleLocalSnap.sourceDecisions.get('n01').reason, REASON.OBSERVATION_STALE);
});

test('Bug B1: publication recovery gate avoids redundant fallback owner-stream rebuild and planning projection reuses O(1) canonical WeakMap without stale hits', () => {
  const buildGateInput = (overrides = {}) => ({
    publicationEpoch: 4,
    publicationStatus: 'PUBLISHED',
    publicationObservationState: 'authoritative',
    recoveryProtocolState: 'priority_spread_pending',
    requiredAckNodeIds: ['n01', 'n02', 'n03'],
    acknowledgedNodeIds: ['n01', 'n02', 'n03'],
    pendingAckNodeIds: [],
    pendingAckCount: 0,
    pendingAckEvidenceState: 'required_ack_node_list',
    missingPublishedNodeIds: [],
    reasonCodes: ['priority_partitions_not_spread'],
    priorityPartitionSummary: {
      blockedPartitionCount: 1,
      largestSpreadGap: 1,
      totalSpreadGap: 1,
      missingPartitionIds: ['nodes-p1'],
    },
    publicationExcludesTargetNode: false,
    ...overrides,
  });

  // Provided publicationOwnerStream is preserved directly without constructing a discarded fallback.
  const gateFirst = buildPublicationRecoveryGateSnapshot(buildGateInput());
  const gateWithProvided = buildPublicationRecoveryGateSnapshot(
    buildGateInput({publicationOwnerStream: gateFirst.publicationOwnerStream}),
  );
  assert.equal(gateWithProvided.publicationOwnerStream, gateFirst.publicationOwnerStream,
    'provided publicationOwnerStream must be preserved without rebuilding fallback stream');

  // Any 1-field scalar or nested mutation produces exact updated gate state with zero stale hit.
  const gateEpochFive = buildPublicationRecoveryGateSnapshot(
    buildGateInput({publicationEpoch: 5}),
  );
  assert.equal(gateEpochFive.publicationEpoch, 5);

  const mutableGateInput = buildGateInput();
  const gateBeforeMutate = buildPublicationRecoveryGateSnapshot(mutableGateInput);
  assert.equal(gateBeforeMutate.prioritySpreadPending, true);
  mutableGateInput.priorityPartitionSummary.blockedPartitionCount = 0;
  mutableGateInput.priorityPartitionSummary.largestSpreadGap = 0;
  mutableGateInput.priorityPartitionSummary.totalSpreadGap = 0;
  mutableGateInput.priorityPartitionSummary.missingPartitionIds = [];
  const gateAfterMutate = buildPublicationRecoveryGateSnapshot(mutableGateInput);
  assert.equal(gateAfterMutate.prioritySpreadPending, false);

  // Accessor/getter input never serves a stale snapshot.
  let dynamicEpoch = 9;
  const getterInput = {
    get publicationEpoch() {
      return dynamicEpoch;
    },
    publicationStatus: 'PUBLISHED',
  };
  const getterA = buildPublicationRecoveryGateSnapshot(getterInput);
  dynamicEpoch = 10;
  const getterB = buildPublicationRecoveryGateSnapshot(getterInput);
  assert.equal(getterA.publicationEpoch, 9);
  assert.equal(getterB.publicationEpoch, 10);

  // Planning projection reuses O(1) canonical WeakMap for same snapshot identity and invalidates on mutation/generation advance.
  const cache = createInMemoryTableCache();
  const readiness = createReadinessServiceForTest({
    nodeId: 'n01',
    systemTableCache: cache,
    now: () => BASE_NOW_MS,
    readinessPlanningScheduleDrainFn: () => {},
  });
  try {
    const basePlanning = {
      publicationEpoch: 4,
      publicationStatus: 'PUBLISHED',
      publicationObservationState: 'authoritative',
      recoveryProtocolState: 'steady_published',
      requiredAckNodeIds: Object.freeze(['n01', 'n02']),
      acknowledgedNodeIds: Object.freeze(['n01', 'n02']),
      pendingAckNodeIds: Object.freeze([]),
      pendingAckCount: 0,
      pendingAckEvidenceState: 'required_ack_node_list',
      missingPublishedNodeIds: Object.freeze([]),
      priorityPartitionSummary: Object.freeze({
        blockedPartitionCount: 0,
        largestSpreadGap: 0,
        totalSpreadGap: 0,
        missingPartitionIds: Object.freeze([]),
      }),
    };
    const snapA = Object.freeze({...basePlanning});
    const projA = readiness.buildPriorityRecoveryPlanningProjection(snapA, BASE_NOW_MS);
    const projAReused = readiness.buildPriorityRecoveryPlanningProjection(snapA, BASE_NOW_MS);
    assert.equal(projAReused, projA,
      'identical frozen planning snapshot reuses O(1) canonical projection within same generation');

    // 1-field mutation produces updated projection immediately.
    const projMutated = readiness.buildPriorityRecoveryPlanningProjection(
      Object.freeze({...basePlanning, publicationEpoch: 5}),
      BASE_NOW_MS,
    );
    assert.notEqual(projMutated, projA);
    assert.equal(projMutated.publicationEpoch, 5);

    // 1-field nested mutation on a fresh shallowly-frozen snapshot reflects immediately.
    const mutableNestedSummary = {
      blockedPartitionCount: 1,
      largestSpreadGap: 1,
      totalSpreadGap: 1,
      missingPartitionIds: ['nodes-p1'],
    };
    const shallowFrozen = Object.freeze({
      ...basePlanning,
      recoveryProtocolState: 'priority_spread_pending',
      priorityPartitionSummary: mutableNestedSummary,
    });
    const projShallow1 = readiness.buildPriorityRecoveryPlanningProjection(
      shallowFrozen, BASE_NOW_MS,
    );
    assert.equal(projShallow1.priorityRecoveryActive, true);
    mutableNestedSummary.blockedPartitionCount = 0;
    mutableNestedSummary.largestSpreadGap = 0;
    mutableNestedSummary.totalSpreadGap = 0;
    mutableNestedSummary.missingPartitionIds = [];
    const projShallow2 = readiness.buildPriorityRecoveryPlanningProjection(
      Object.freeze({
        ...basePlanning,
        recoveryProtocolState: 'priority_spread_pending',
        priorityPartitionSummary: mutableNestedSummary,
      }),
      BASE_NOW_MS,
    );
    assert.notEqual(projShallow2, projShallow1);
    assert.equal(projShallow2.priorityRecoveryActive, false);

    // Advancing the floored generation invalidates immediately.
    cache.bump(TABLES.NODES);
    const projNextGen = readiness.buildPriorityRecoveryPlanningProjection(
      snapA,
      BASE_NOW_MS + 500,
    );
    assert.notEqual(projNextGen, projA);
  } finally {
    readiness.shutdownReadinessPlanningOwner();
  }
});

test('Bug B2: ReplicaPlacementOwner ignores updated_at-only and non-partition SERVICES_CHANGED, wakes on real status/raft_role changes, and coalesces bursty wakes', async () => {
  const db = createMinimalLedgerDb();
  const partitionId = 'tbl-b2-p1';
  const nodeRows = ['n01', 'n02', 'n03'].map((id, i) => ({
    [COLUMN.NODE_ID]: id,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    [COLUMN.BOOT_INCARNATION]: 1,
    [COLUMN.HOST_ID]: `host-${i + 1}`,
    [COLUMN.LAST_HEARTBEAT]: BASE_NOW_MS,
    [COLUMN.READY_LEASE_EXPIRES_AT]: BASE_NOW_MS + LEASE_MS,
    connection_state: 'ready',
  }));
  const serviceRows = [
    {
      [COLUMN.SERVICE_ID]: `${partitionId}-r1`,
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
      [COLUMN.PARTITION_ID]: partitionId,
      [COLUMN.REPLICA_ID]: `${partitionId}-r1`,
      [COLUMN.NODE_ID]: 'n01',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.RAFT_ROLE]: RAFT_ROLE.LEADER,
      [COLUMN.CREATED_AT]: BASE_NOW_MS - 1_000,
      [COLUMN.UPDATED_AT]: BASE_NOW_MS,
    },
    {
      [COLUMN.SERVICE_ID]: `${partitionId}-r2`,
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
      [COLUMN.PARTITION_ID]: partitionId,
      [COLUMN.REPLICA_ID]: `${partitionId}-r2`,
      [COLUMN.NODE_ID]: 'n02',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.RAFT_ROLE]: RAFT_ROLE.FOLLOWER,
      [COLUMN.CREATED_AT]: BASE_NOW_MS - 1_000,
      [COLUMN.UPDATED_AT]: BASE_NOW_MS,
    },
    {
      [COLUMN.SERVICE_ID]: `${partitionId}-r3`,
      [COLUMN.SERVICE_TYPE]: SERVICE_TYPE.PARTITION,
      [COLUMN.PARTITION_ID]: partitionId,
      [COLUMN.REPLICA_ID]: `${partitionId}-r3`,
      [COLUMN.NODE_ID]: 'n03',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.RAFT_ROLE]: RAFT_ROLE.FOLLOWER,
      [COLUMN.CREATED_AT]: BASE_NOW_MS - 1_000,
      [COLUMN.UPDATED_AT]: BASE_NOW_MS,
    },
  ];
  const cache = createInMemoryTableCache({
    [TABLES.NODES]: nodeRows,
    [TABLES.PARTITIONS]: [{
      [COLUMN.PARTITION_ID]: partitionId,
      [COLUMN.TABLE_ID]: 'tbl-b2',
      [COLUMN.STATUS]: 'active',
      [COLUMN.LEADER_NODE_ID]: 'n01',
      replication_factor: 3,
    }],
    [TABLES.TABLES]: [{[COLUMN.TABLE_ID]: 'tbl-b2', active_partition_version: 1}],
    [TABLES.SERVICES]: serviceRows,
  });
  const tenure = Object.freeze({term: 2, epoch: 1, nodeId: 'n01'});
  const ledgerPartitionService = {
    partitionId: 'replica_operations-p1',
    db,
    leadershipTenure: tenure,
    on() {},
    off() {},
    raft: {
      subscribe: () => () => {},
      readStatus: () => ({
        role: 'leader',
        term: 2,
        currentTermApplied: true,
        appliedIndex: 5,
        commitIndex: 5,
      }),
    },
  };
  let capacityListener = null;
  const adaptiveBudgetController = createAdaptivePlacementBudgetController();
  const origSubscribe = adaptiveBudgetController.subscribe;
  const wrappedController = {
    ...adaptiveBudgetController,
    subscribe(fn) {
      capacityListener = fn;
      return origSubscribe.call(adaptiveBudgetController, fn);
    },
  };
  const owner = createReplicaPlacementOwner({
    nodeId: 'n01',
    ledgerPartitionService,
    systemTableCache: cache,
    nodeAuthority: {
      subscribe: () => () => {},
      scheduleRefresh() {},
      answerCommittedNodes: () => ({
        state: 'ready',
        nodeRows,
        epoch: {publicationEpoch: 1},
        formation: {state: PLACEMENT_FORMATION_STATE.FORMED, latchEpoch: 1},
      }),
    },
    now: () => BASE_NOW_MS,
    logger: createSilentLogger(),
    adaptiveBudgetController: wrappedController,
    admitPlacement: async () => ({committed: true, placementResult: {outcome: 'REFUSED'}}),
    releasePlacementHold: async () => ({committed: true}),
  });
  try {
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    const afterStartSeq = owner.lastPlacementDecision.passSequence;
    const afterStartSvcNotifs = owner.lastPlacementDecision.triggerNotifications.SERVICES_CHANGED;

    // 1. Ten updated_at-only updates on partition services + 5 non-partition runtime service updates.
    for (let i = 1; i <= 10; i++) {
      cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPDATE, {
        ...serviceRows[0],
        [COLUMN.UPDATED_AT]: BASE_NOW_MS + i * 100,
      });
    }
    for (let i = 1; i <= 5; i++) {
      cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPDATE, {
        [COLUMN.SERVICE_ID]: `sys-postgres-wire-r${i}`,
        [COLUMN.SERVICE_TYPE]: 'runtime_service',
        [COLUMN.NODE_ID]: 'n01',
        [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
        [COLUMN.UPDATED_AT]: BASE_NOW_MS + i * 100,
      });
    }
    await owner.awaitCurrentWorkIdle();
    assert.equal(owner.lastPlacementDecision.passSequence, afterStartSeq,
      'updated_at-only and non-partition SERVICES changes must not trigger redundant placement passes');
    assert.equal(
      owner.lastPlacementDecision.triggerNotifications.SERVICES_CHANGED,
      afterStartSvcNotifs,
      'no-op SERVICES updates must not increment SERVICES_CHANGED notifications',
    );

    // 2. Real status change wakes immediately.
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPDATE, {
      ...serviceRows[2],
      [COLUMN.STATUS]: SERVICE_STATUS.STOPPED,
      [COLUMN.UPDATED_AT]: BASE_NOW_MS + 2_000,
    });
    await owner.awaitCurrentWorkIdle();
    assert.equal(owner.lastPlacementDecision.passSequence, afterStartSeq + 1,
      'real status change must trigger a placement pass');

    // 3. Burst of real SERVICES_CHANGED + TARGET_CAPACITY_CHANGED events in one turn coalesces into 1 pass.
    const beforeBurstSeq = owner.lastPlacementDecision.passSequence;
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPDATE, {
      ...serviceRows[1],
      [COLUMN.RAFT_ROLE]: RAFT_ROLE.LEARNER,
      [COLUMN.UPDATED_AT]: BASE_NOW_MS + 3_000,
    });
    cache.applySystemTableChange(TABLES.SERVICES, CDC_OPERATION.UPDATE, {
      ...serviceRows[2],
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.UPDATED_AT]: BASE_NOW_MS + 3_001,
    });
    capacityListener?.({nodeId: 'n01'});
    capacityListener?.({nodeId: 'n02'});
    await owner.awaitCurrentWorkIdle();
    assert.equal(owner.lastPlacementDecision.passSequence, beforeBurstSeq + 1,
      'same-turn burst of SERVICES_CHANGED and TARGET_CAPACITY_CHANGED must coalesce into 1 pass');
  } finally {
    owner.shutdown();
    db.close();
  }
});

test('Bug C: dispatchOperationRow skips stale PENDING CDC replay once live workflow/repository/ledger advanced past PENDING, while still dispatching genuine PENDING rows', async () => {
  const ledgerDb = createMinimalLedgerDb();
  const makePendingRow = (opId, targetNodeId = 'n02') => ({
    operation_id: opId,
    type: OperationType.ADD,
    partition_id: 'tbl-c-p1',
    entity_type: 'partition',
    entity_id: 'tbl-c-p1',
    replica_id: `${opId}-r`,
    source_node_id: 'n01',
    target_node_id: targetNodeId,
    workflow_step: WORKFLOW_STEP.PENDING,
    status: 'pending',
    created_at: BASE_NOW_MS,
    updated_at: BASE_NOW_MS,
    steps_history: '[]',
  });

  // Insert an op in local ledger already advanced to SYNCING and one already COMPLETED.
  ledgerDb.prepare(`
    INSERT INTO replica_operations
      (operation_id, type, partition_id, entity_type, entity_id, replica_id, source_node_id,
       target_node_id, workflow_step, status, created_at, updated_at, completed_at, steps_history)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'op-ledger-syncing', OperationType.ADD, 'tbl-c-p1', 'partition', 'tbl-c-p1', 'r-sync',
    'n01', 'n02', WORKFLOW_STEP.SYNCING, 'syncing', BASE_NOW_MS, BASE_NOW_MS + 20, null, '[]',
  );
  ledgerDb.prepare(`
    INSERT INTO replica_operations
      (operation_id, type, partition_id, entity_type, entity_id, replica_id, source_node_id,
       target_node_id, workflow_step, status, created_at, updated_at, completed_at, steps_history)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'op-ledger-completed', OperationType.ADD, 'tbl-c-p1', 'partition', 'tbl-c-p1', 'r-done',
    'n01', 'n02', WORKFLOW_STEP.ACTIVE, 'active', BASE_NOW_MS, BASE_NOW_MS + 30,
    BASE_NOW_MS + 30, '[]',
  );

  const witnessByOp = new Map([[
    'op-witness-creating',
    {
      operation: {
        operationId: 'op-witness-creating',
        type: OperationType.ADD,
        workflowStep: WORKFLOW_STEP.CREATING,
        status: 'creating',
        createdAt: BASE_NOW_MS,
      },
    },
  ]]);
  const ackedCreates = new Map([['op-acked-create', {worker: {}}]]);

  let readinessCalls = 0;
  let dispatchCalls = 0;
  let retainedRepairRefusals = 0;
  const clearedDeferredRetries = [];

  const service = Object.create(ReplicaDispatchOperationExecution.prototype);
  Object.assign(service, {
    nodeId: 'n01',
    dispatchInFlight: new Set(),
    priorityDispatchInFlight: new Set(),
    dispatchFailureSignaturesByOperationId: new Map(),
    logger: createSilentLogger(),
    systemTableCache: createInMemoryTableCache({
      [TABLES.REPLICA_OPERATIONS]: [
        makePendingRow('op-witness-creating'),
        makePendingRow('op-acked-create'),
        makePendingRow('op-ledger-syncing'),
        makePendingRow('op-ledger-completed'),
        makePendingRow('op-genuinely-pending'),
      ],
    }),
    isBootstrapTopologyDispatchDeferred: () => false,
    isReplicaOperationLocallyOwned: () => true,
    buildOperationFromRow: (row) => ({
      operationId: row.operation_id,
      type: row.type,
      partitionId: row.partition_id,
      targetNodeId: row.target_node_id,
      workflowStep: row.workflow_step,
      createdAt: row.created_at,
    }),
    captureDispatchReadiness: async () => {
      readinessCalls += 1;
      return {ready: true, snapshot: {ready: true}};
    },
    clearDeferredOperationDispatchRetry(opId) {
      clearedDeferredRetries.push(opId);
    },
    emit() {},
    rebalanceCoordinator: {
      workflowOwner: {
        acknowledgedCreateByOperationId: ackedCreates,
        operationWorkflowOwnerAdapterOperationSnapshotByOperationId: new Map(),
      },
      repository: {
        getOwnerPersistedTransitionVisibilityWitness: (opId) => witnessByOp.get(opId) ?? null,
        lastIncompleteOperationObservation: [],
      },
      resolveActiveLocalLedgerLeaderService: () => ({db: ledgerDb}),
      dispatchOperation: async (op) => {
        dispatchCalls += 1;
        if (op.operationId !== 'op-genuinely-pending') {
          retainedRepairRefusals += 1;
          return {
            success: false,
            skipped: true,
            error: 'retained operation row repair refused',
          };
        }
        return {success: true};
      },
    },
  });

  try {
    await service.dispatchOperationRow(makePendingRow('op-witness-creating'));
    await service.dispatchOperationRow(makePendingRow('op-acked-create'));
    await service.dispatchOperationRow(makePendingRow('op-ledger-syncing'));
    await service.dispatchOperationRow(makePendingRow('op-ledger-completed'));

    assert.equal(readinessCalls, 0,
      'stale PENDING CDC replay rows must skip before captureDispatchReadiness');
    assert.equal(dispatchCalls, 0,
      'stale PENDING CDC replay rows must skip before rebalanceCoordinator.dispatchOperation');
    assert.equal(retainedRepairRefusals, 0,
      'stale PENDING rows must produce 0 retained operation row repair refused outcomes');
    assert.ok(clearedDeferredRetries.includes('op-ledger-completed'),
      'terminal live row clears any lingering deferred dispatch retry');

    // Control: genuinely PENDING row still dispatches cleanly.
    await service.dispatchOperationRow(makePendingRow('op-genuinely-pending'));
    assert.equal(readinessCalls, 1);
    assert.equal(dispatchCalls, 1);
    assert.equal(retainedRepairRefusals, 0);

    // Race control: row that advances PENDING -> CREATING during await captureDispatchReadiness
    // must be skipped after readiness returns with zero duplicate dispatch or repair refusal.
    const raceOpId = 'op-advanced-during-readiness';
    ledgerDb.prepare(
      'INSERT INTO replica_operations (operation_id, type, workflow_step, status, created_at) ' +
      'VALUES (?, ?, ?, ?, ?)',
    ).run(raceOpId, OperationType.ADD, WORKFLOW_STEP.PENDING, 'pending', BASE_NOW_MS);
    const origCapture = service.captureDispatchReadiness;
    service.captureDispatchReadiness = async (op) => {
      readinessCalls += 1;
      if (op.operationId === raceOpId) {
        ledgerDb.prepare(
          'UPDATE replica_operations SET workflow_step = ?, status = ? WHERE operation_id = ?',
        ).run(WORKFLOW_STEP.CREATING, 'creating', raceOpId);
      }
      return {ready: true, snapshot: {ready: true}};
    };
    try {
      await service.dispatchOperationRow(makePendingRow(raceOpId));
    } finally {
      service.captureDispatchReadiness = origCapture;
    }
    assert.equal(readinessCalls, 2);
    assert.equal(dispatchCalls, 1, 'post-await advanced row must not re-dispatch');
    assert.equal(retainedRepairRefusals, 0);
  } finally {
    ledgerDb.close();
  }
});

test('Seed registration yields macrotask turns across 46-partition service, table, and size batches', async () => {
  const partitionServices = new Map();
  const handlersByAddress = new Map();
  for (let i = 0; i < SEED_PARTITION_COUNT; i++) {
    const partitionId = `sys-seed-${i}-p1`;
    const replicaId = `${partitionId}-r1`;
    const unifiedAddress = `n01/partition/${replicaId}`;
    const transportHandler = () => {};
    handlersByAddress.set(unifiedAddress, transportHandler);
    partitionServices.set(replicaId, {
      partitionId,
      replicaId,
      tableName: `sys_seed_${i}`,
      isLeader: true,
      unifiedAddress,
      transportHandler,
      getAddress: () => `n01/partition/${partitionId}`,
      isLeaderReplica: () => true,
      calculatePartitionSize: async () => 4096,
    });
  }

  const bootstrap = new BootstrapService({nodeId: 'n01', hostId: 'host-1', bootIncarnation: 1});
  const {yieldEventLoopTurn} = bootstrap.seedRegistrationPhase.delegates;
  const order = [];
  await Promise.all([
    nextCheckPhase().then(() => order.push('before')),
    yieldEventLoopTurn().then(() => order.push('seed')),
    nextCheckPhase().then(() => order.push('after')),
  ]);
  assert.deepEqual(order, ['before', 'seed', 'after']);

  let currentTurnCount = 0;
  let maxConsecutiveInOneTurn = 0;
  let macrotaskYieldsObserved = 0;
  let probing = true;
  const probeLoop = () => {
    if (!probing) return;
    macrotaskYieldsObserved += 1;
    currentTurnCount = 0;
    setImmediate(probeLoop);
  };
  setImmediate(probeLoop);

  const recordBatchWork = () => {
    currentTurnCount += 1;
    if (currentTurnCount > maxConsecutiveInOneTurn) {
      maxConsecutiveInOneTurn = currentTurnCount;
    }
  };

  const writer = {
    enable() {},
    async insertSystemTableRow() {
      recordBatchWork();
      return {success: true, partitionResult: {affectedRows: 1}};
    },
    async readAuthoritativeRows() {
      return {success: true, rows: []};
    },
    async upsertSystemTableRow() {
      recordBatchWork();
      return {success: true};
    },
    async updateSystemTableRow() {
      recordBatchWork();
      return {success: true};
    },
  };

  const phase = new SeedRegistrationPhase({
    delegates: {
      assertOriginalSeedContinuation() {},
      yieldEventLoopTurn,
      getLogger: () => createSilentLogger(),
      getNodeId: () => 'n01',
      getPartitionServices: () => partitionServices,
      getMessageGroupServices: () => new Map(),
      getMessageRouter: () => ({
        isRegistered: (addr) => handlersByAddress.has(addr),
        getRegisteredHandler: (addr) => handlersByAddress.get(addr) || null,
      }),
      getSystemTableWriter: () => writer,
      getOriginalSeedPreparation: () => ({
        serviceBirth: (replicaId) => ({
          replicaId,
          createdAt: BASE_NOW_MS,
          createAttemptToken: `tok-${replicaId}`,
        }),
        publishOriginalRight: ({value, submit}) => submit(value),
      }),
      getReplicaStateMachine: () => ({
        async activateRegisteredReplica(options) {
          return {
            service_id: options.replicaId,
            partition_id: options.partitionId,
            node_id: options.nodeId,
            status: SERVICE_STATUS.ACTIVE,
          };
        },
      }),
      now: () => BASE_NOW_MS,
    },
  });

  try {
    macrotaskYieldsObserved = 0;
    maxConsecutiveInOneTurn = 0;
    currentTurnCount = 0;
    await phase.registerServices(BASE_NOW_MS);
    assert.ok(macrotaskYieldsObserved >= Math.floor(SEED_PARTITION_COUNT / MAX_BATCH_WITHOUT_YIELD),
      `registerServices must yield across 46-partition batches (observed ${macrotaskYieldsObserved} yields)`);
    assert.ok(maxConsecutiveInOneTurn <= MAX_BATCH_WITHOUT_YIELD,
      `registerServices must bound single-turn writes to <= ${MAX_BATCH_WITHOUT_YIELD} (saw ${maxConsecutiveInOneTurn})`);

    macrotaskYieldsObserved = 0;
    maxConsecutiveInOneTurn = 0;
    currentTurnCount = 0;
    await phase.registerSystemTables(BASE_NOW_MS);
    const expectedTableYields = Math.floor(SYSTEM_TABLE_SCHEMAS.length / MAX_BATCH_WITHOUT_YIELD);
    assert.ok(macrotaskYieldsObserved >= expectedTableYields * 2,
      `registerSystemTables must yield across table and partition batches (observed ${macrotaskYieldsObserved})`);
    assert.ok(maxConsecutiveInOneTurn <= MAX_BATCH_WITHOUT_YIELD,
      `registerSystemTables must bound single-turn writes to <= ${MAX_BATCH_WITHOUT_YIELD} (saw ${maxConsecutiveInOneTurn})`);

    macrotaskYieldsObserved = 0;
    maxConsecutiveInOneTurn = 0;
    currentTurnCount = 0;
    await phase.updatePartitionSizes();
    assert.ok(macrotaskYieldsObserved >= Math.floor(SEED_PARTITION_COUNT / MAX_BATCH_WITHOUT_YIELD),
      `updatePartitionSizes must yield across 46-partition batches (observed ${macrotaskYieldsObserved})`);
    assert.ok(maxConsecutiveInOneTurn <= MAX_BATCH_WITHOUT_YIELD,
      `updatePartitionSizes must bound single-turn writes to <= ${MAX_BATCH_WITHOUT_YIELD} (saw ${maxConsecutiveInOneTurn})`);
  } finally {
    probing = false;
  }
});
