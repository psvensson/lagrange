// Red-on-revert witness for system-replica placement spread across a 7-node
// cluster (Wave 1.5 Track F): verifies that ReplicaPlacementOwner distributes
// 46 RF=3 founding system partitions evenly across all 6 non-seed nodes
// (node-2..node-7) using hosted-replica-count + partition-keyed Rendezvous
// (HRW) tie-breaking instead of starving node-6/node-7 via lexicographic ties.
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import Database from 'better-sqlite3';
import {REPLICA_OPERATIONS_SCHEMA} from '../../src/bootstrap/system-table-schemas-constants.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {COLUMN} from '../../src/constants/columns.js';
import {
  CDC_OPERATION,
  SERVICE_STATUS,
  TABLES,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {PARTITION_CDC_EVENT_BUILD_STATE} from '../../src/partition/partition-cdc-generator.js';
import {ensureCdcObligationLedger} from '../../src/partition/partition-cdc-obligation-ledger.js';
import {
  committedStatementEntryKey,
  createCommittedStatementOutcomeTable,
} from '../../src/partition/partition-committed-statement-outcome.js';
import {
  openParticipantTransactionStore,
} from '../../src/partition/partition-participant-transaction-store.js';
import {buildPlacementCommand} from '../../src/partition/partition-placement-admission-command.js';
import {
  PLACEMENT_ADMIT_TYPE,
  PLACEMENT_RELEASE_HOLD_TYPE,
  RETAINED_COPY_POLICY_STATE,
} from '../../src/partition/partition-placement-admission-constants.js';
import {LEDGER_PARTITION_ID} from '../../src/partition/partition-placement-admission-decision.js';
import {applyPlacementCommand} from '../../src/partition/partition-placement-admission.js';
import {PARTITION_SERVICE_OPERATION} from '../../src/partition/partition-service-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {OperationType} from '../../src/rebalancer/replica-operation-progress.js';
import {
  createAdaptivePlacementBudgetController,
} from '../../src/rebalancer/replica-placement-adaptive-budget.js';
import {
  PLACEMENT_FORMATION_STATE,
  PLACEMENT_MOVE_TYPE,
  PLACEMENT_REFUSAL,
  PLACEMENT_TRIGGER,
  PLACEMENT_WAITING_REASON,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  buildPartitionReplicaRows,
  buildPlacementNodeEligibility,
  countHostedReplicasByNode,
  evaluatePartitionDeficit,
} from '../../src/rebalancer/replica-placement-owner-deficits.js';
import {
  buildCurrentRetainedCopyPolicy,
} from '../../src/rebalancer/replica-placement-owner-retained-repair-statement.js';
import {createReplicaPlacementOwner} from '../../src/rebalancer/replica-placement-owner.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {PRESSURE_STATE} from '../../src/rebalancer/storage-capacity-constants.js';
import {leadingLedgerStubFields} from '../test-helpers/controllable-consensus-port.js';

const NOW_MS = 1_000_000;
const LEASE_MS = 60_000;
const SEED_NODE_ID = 'node-1';
const NON_SEED_NODE_IDS = Object.freeze([
  'node-2', 'node-3', 'node-4', 'node-5', 'node-6', 'node-7',
]);
const ALL_NODE_IDS = Object.freeze([SEED_NODE_ID, ...NON_SEED_NODE_IDS]);
const SYSTEM_PARTITION_COUNT = 46;
const REPLICATION_FACTOR = 3;
const EXPECTED_ADDED_REPLICAS = SYSTEM_PARTITION_COUNT * (REPLICATION_FACTOR - 1);
const MIN_REPLICAS_PER_NON_SEED_NODE = 14;
const MAX_NON_SEED_SPREAD = 2;
const MIN_REPLICAS_FOR_HALF_SPEED_NODE = 8;
const MAX_SIMULATION_ROUNDS = 200;
const SMALL_WAVE_LIMIT = 4;
const SLOW_NODES = Object.freeze(new Set(['node-6', 'node-7']));
const HEALTHY_MEMORY_BYTES = 4096 * 1024 * 1024;
const CAPACITY_SCORE_HIGH = 5;
const CAPACITY_SCORE_LOW = 1;
const MIN_HRW_DISTINCT_TARGETS = 4;

function buildNodeRow(nodeId, hostId) {
  return {
    [COLUMN.NODE_ID]: nodeId,
    [COLUMN.HOST_ID]: hostId,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    [COLUMN.READY_LEASE_EXPIRES_AT]: NOW_MS + LEASE_MS,
    [COLUMN.BOOT_INCARNATION]: 1,
  };
}

function buildSystemPartitionIds() {
  return Array.from({length: SYSTEM_PARTITION_COUNT}, (_unused, idx) =>
    idx === 0 ? LEDGER_PARTITION_ID : `sys_meta_${String(idx).padStart(2, '0')}-p1`);
}

function buildHealthyObservation(nowMs, sampleId) {
  return {
    sampledAtMs: nowMs,
    sampleId,
    congestionEpochId: sampleId,
    bootIncarnation: 1,
    sampleIntervalMs: 1000,
    mainThreadCpuPercent: 20,
    eventLoopUtilizationPercent: 25,
    eventLoopDelayMs: 5,
    writeLatencyMs: 3,
    availableMemoryBytes: HEALTHY_MEMORY_BYTES,
  };
}

function createSimulationCache(partitionIds) {
  const partitions = partitionIds.map((partitionId) => ({
    [COLUMN.PARTITION_ID]: partitionId,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    replica_count: REPLICATION_FACTOR,
    [COLUMN.LEADER_NODE_ID]: SEED_NODE_ID,
  }));
  const services = partitionIds.map((partitionId) => ({
    [COLUMN.SERVICE_ID]: `${partitionId}-r1`,
    [COLUMN.REPLICA_ID]: `${partitionId}-r1`,
    [COLUMN.PARTITION_ID]: partitionId,
    [COLUMN.NODE_ID]: SEED_NODE_ID,
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    [COLUMN.RAFT_ROLE]: RAFT_ROLE.LEADER,
  }));
  const rowsByTable = new Map([
    [TABLES.PARTITIONS, partitions],
    [TABLES.SERVICES, services],
    [TABLES.REPLICA_OPERATIONS, []],
    [TABLES.TABLES, []],
  ]);
  const listeners = new Set();
  return {
    services,
    getAll(tableName) {
      return [...(rowsByTable.get(tableName) || [])];
    },
    onCacheApplyChange(fn) {
      listeners.add(fn);
    },
    offCacheApplyChange(fn) {
      listeners.delete(fn);
    },
    applySystemTableChange(tableName, operation, row) {
      const list = rowsByTable.get(tableName) || [];
      if (tableName === TABLES.REPLICA_OPERATIONS) {
        const idx = list.findIndex((r) => r.operation_id === row.operation_id);
        if (operation === CDC_OPERATION.DELETE) {
          if (idx >= 0) list.splice(idx, 1);
        } else if (idx >= 0) {
          list[idx] = {...row};
        } else {
          list.push({...row});
        }
        rowsByTable.set(tableName, list);
      }
      for (const fn of listeners) fn(tableName, operation, row);
    },
  };
}

function createRealSqlLedgerHarness(cache) {
  const db = new Database(':memory:');
  db.exec(generateCreateTableSQL(REPLICA_OPERATIONS_SCHEMA));
  for (const indexSql of generateCreateIndexSQL(REPLICA_OPERATIONS_SCHEMA)) {
    db.exec(indexSql);
  }
  createCommittedStatementOutcomeTable(db);
  openParticipantTransactionStore(db);
  ensureCdcObligationLedger(db);
  let logIndex = 0;
  const resolvedWrites = new Map();
  const emitter = new EventEmitter();
  const service = Object.assign(emitter, {
    ...leadingLedgerStubFields(),
    partitionId: LEDGER_PARTITION_ID,
    tableName: REPLICA_OPERATIONS_SCHEMA.tableName,
    replicaId: `${LEDGER_PARTITION_ID}-r1`,
    nodeId: SEED_NODE_ID,
    db,
    systemTableCache: cache,
    timeSource: {now: () => NOW_MS},
    hlcClock: {now: () => `${NOW_MS}:0:${SEED_NODE_ID}`},
    logger: {debug() {}, info() {}, warn() {}, error() {}},
    cdcPipelineMetrics: {increment() {}},
    isLeader: true,
    isShutdown: false,
    trackPendingCDCEvent() {},
    cdcDelivery: {driveCdcObligations: async () => {}},
    getCommittedEntryKey: (command) => committedStatementEntryKey(command),
    syncCDCGeneratorDependencies: () => ({
      buildEvent: ({type, tableName, data, whereClause, entryId, timestamp}) => ({
        state: PARTITION_CDC_EVENT_BUILD_STATE.BUILT,
        cdcEvent: {
          type,
          tableName,
          operation: type === PARTITION_SERVICE_OPERATION.INSERT ?
            CDC_OPERATION.INSERT : CDC_OPERATION.UPDATE,
          data,
          whereClause,
          entryId,
          timestamp,
        },
      }),
    }),
    resolveCommittedWrite: (entryId, answer) => {
      resolvedWrites.set(entryId, answer);
    },
    rejectCommittedWrite: (_entryId, error) => {
      throw error;
    },
  });

  const executeCommand = (type, {entryId, body}) => {
    const command = buildPlacementCommand(service, {type, entryId, body});
    logIndex += 1;
    const afterCommit = [];
    db.transaction(() => {
      applyPlacementCommand(service, {
        command,
        index: logIndex,
        term: 1,
        afterCommit: (fn) => afterCommit.push(fn),
        afterRollback: () => {},
      });
    })();
    for (const fn of afterCommit) fn();
    const answer = resolvedWrites.get(command.entryId);
    resolvedWrites.delete(command.entryId);
    return answer;
  };

  return {
    db,
    service,
    admitPlacement: (payload) => executeCommand(PLACEMENT_ADMIT_TYPE, payload),
    releasePlacementHold: (payload) => executeCommand(PLACEMENT_RELEASE_HOLD_TYPE, payload),
  };
}

function completeOperationInLedgerAndCache(ledger, cache, row) {
  ledger.db.prepare(
    'UPDATE replica_operations SET workflow_step = ?, status = ?, completed_at = ? ' +
      'WHERE operation_id = ?',
  ).run(WORKFLOW_STEP.ACTIVE, SERVICE_STATUS.ACTIVE, NOW_MS, row.operation_id);
  if (row.type === OperationType.ADD) {
    cache.services.push({
      [COLUMN.SERVICE_ID]: row.replica_id,
      [COLUMN.REPLICA_ID]: row.replica_id,
      [COLUMN.PARTITION_ID]: row.partition_id,
      [COLUMN.NODE_ID]: row.target_node_id,
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.RAFT_ROLE]: RAFT_ROLE.LEARNER,
    });
    return;
  }
  if (row.type === PLACEMENT_MOVE_TYPE.GROWTH_PROMOTE) {
    const promoteIds = new Set([row.replica_id, row.source_replica_id].filter(Boolean));
    for (const svc of cache.services) {
      if (svc[COLUMN.PARTITION_ID] === row.partition_id &&
          promoteIds.has(svc[COLUMN.REPLICA_ID])) {
        svc[COLUMN.RAFT_ROLE] = RAFT_ROLE.FOLLOWER;
      }
    }
  }
}

function shouldDelaySlowNodeRow(row, round, pendingSinceRound, delaySlowNodes) {
  return delaySlowNodes &&
    row.type === OperationType.ADD &&
    SLOW_NODES.has(row.target_node_id) &&
    round === pendingSinceRound.get(row.operation_id);
}

async function drainSimulationRounds({owner, ledger, cache, delaySlowNodes}) {
  const pendingSinceRound = new Map();
  for (let round = 0; round < MAX_SIMULATION_ROUNDS; round += 1) {
    const openRows = ledger.db.prepare(
      'SELECT operation_id, type, partition_id, replica_id, source_replica_id, ' +
        'target_node_id FROM replica_operations WHERE completed_at IS NULL ORDER BY rowid',
    ).all();
    if (openRows.length === 0) break;
    for (const row of openRows) {
      if (!pendingSinceRound.has(row.operation_id)) {
        pendingSinceRound.set(row.operation_id, round);
      }
      if (shouldDelaySlowNodeRow(row, round, pendingSinceRound, delaySlowNodes)) continue;
      completeOperationInLedgerAndCache(ledger, cache, row);
    }
    owner.notify(PLACEMENT_TRIGGER.LEDGER_COMMIT);
    await owner.awaitCurrentWorkIdle();
  }
}

async function runSevenNodeFormationSimulation({
  delaySlowNodes = false,
  sourceLimit = null,
} = {}) {
  const partitionIds = buildSystemPartitionIds();
  const nodeRows = ALL_NODE_IDS.map((nodeId, idx) => buildNodeRow(nodeId, `host-${idx + 1}`));
  const cache = createSimulationCache(partitionIds);
  const ledger = createRealSqlLedgerHarness(cache);
  const controller = createAdaptivePlacementBudgetController(
    sourceLimit === null ? {} : {
      sourceWindow: {initialLimit: sourceLimit, minLimit: 1, maxLimit: sourceLimit},
    },
  );
  for (const nodeId of ALL_NODE_IDS) {
    controller.recordObservation(nodeId, buildHealthyObservation(NOW_MS, 1), {
      nowMs: NOW_MS,
      notifyOnRecovery: false,
    });
  }
  const nodeAuthority = {
    subscribe: () => () => {},
    scheduleRefresh: () => {},
    answerCommittedNodes: () => ({
      state: 'ready',
      epoch: {publicationEpoch: 1},
      nodeRows,
      formation: {state: PLACEMENT_FORMATION_STATE.FORMED, latchEpoch: 1},
    }),
  };
  const owner = createReplicaPlacementOwner({
    nodeId: SEED_NODE_ID,
    ledgerPartitionService: ledger.service,
    nodeAuthority,
    systemTableCache: cache,
    now: () => NOW_MS,
    logger: ledger.service.logger,
    admitPlacement: ledger.admitPlacement,
    releasePlacementHold: ledger.releasePlacementHold,
    adaptiveBudgetController: controller,
  });

  try {
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    await drainSimulationRounds({owner, ledger, cache, delaySlowNodes});

    const addRows = ledger.db.prepare(
      'SELECT partition_id, target_node_id FROM replica_operations WHERE type = ?',
    ).all(OperationType.ADD);
    const promoteRows = ledger.db.prepare(
      'SELECT partition_id FROM replica_operations WHERE type = ?',
    ).all(PLACEMENT_MOVE_TYPE.GROWTH_PROMOTE);
    const countsByNode = Object.fromEntries(NON_SEED_NODE_IDS.map((id) => [id, 0]));
    for (const row of addRows) {
      countsByNode[row.target_node_id] = (countsByNode[row.target_node_id] ?? 0) + 1;
    }
    return {addRows, promoteRows, countsByNode};
  } finally {
    owner.shutdown();
    ledger.db.close();
  }
}

test('7-node 46-RF=3-system-partition formation spreads replicas evenly across node-2..node-7 without starving node-6/node-7', async () => {
  // 1. Full K_SRC wave completion: all 6 non-seed nodes receive balanced replicas.
  const symmetric = await runSevenNodeFormationSimulation({delaySlowNodes: false});
  assert.equal(symmetric.addRows.length, EXPECTED_ADDED_REPLICAS);
  assert.equal(symmetric.promoteRows.length, SYSTEM_PARTITION_COUNT);
  const symCounts = NON_SEED_NODE_IDS.map((id) => symmetric.countsByNode[id]);
  assert.ok(
    Math.min(...symCounts) >= MIN_REPLICAS_PER_NON_SEED_NODE,
    `expected balanced non-seed counts >= ${MIN_REPLICAS_PER_NON_SEED_NODE}, ` +
      `got ${JSON.stringify(symmetric.countsByNode)}`,
  );
  assert.ok(
    Math.max(...symCounts) - Math.min(...symCounts) <= MAX_NON_SEED_SPREAD,
    `expected spread <= ${MAX_NON_SEED_SPREAD}, got ${JSON.stringify(symmetric.countsByNode)}`,
  );

  // 2. Small-wave (K_SRC=4) completion where occ returns to 0 between passes:
  // before the fix, lexicographic compareText picked node-2..node-5 on every
  // pass, starving node-6 and node-7 with 0/92 replicas (spread >= 25).
  const smallWave = await runSevenNodeFormationSimulation({sourceLimit: SMALL_WAVE_LIMIT});
  assert.equal(smallWave.addRows.length, EXPECTED_ADDED_REPLICAS);
  assert.equal(smallWave.promoteRows.length, SYSTEM_PARTITION_COUNT);
  const smallCounts = NON_SEED_NODE_IDS.map((id) => smallWave.countsByNode[id]);
  assert.ok(
    Math.min(...smallCounts) >= MIN_REPLICAS_PER_NON_SEED_NODE,
    `expected K_SRC=${SMALL_WAVE_LIMIT} non-seed counts >= ${MIN_REPLICAS_PER_NON_SEED_NODE}, ` +
      `got ${JSON.stringify(smallWave.countsByNode)}`,
  );
  assert.ok(
    Math.max(...smallCounts) - Math.min(...smallCounts) <= MAX_NON_SEED_SPREAD,
    `expected K_SRC=${SMALL_WAVE_LIMIT} spread <= ${MAX_NON_SEED_SPREAD}, ` +
      `got ${JSON.stringify(smallWave.countsByNode)}`,
  );

  // 3. Half-speed node-6/node-7 (2x slower copy latency): capacity ranker keeps
  // fast nodes work-conserving while hosted-count + HRW still feeds node-6/7
  // proportionally instead of starving them to 0.
  const asymmetric = await runSevenNodeFormationSimulation({delaySlowNodes: true});
  assert.equal(asymmetric.addRows.length, EXPECTED_ADDED_REPLICAS);
  assert.equal(asymmetric.promoteRows.length, SYSTEM_PARTITION_COUNT);
  assert.ok(
    asymmetric.countsByNode['node-6'] >= MIN_REPLICAS_FOR_HALF_SPEED_NODE &&
      asymmetric.countsByNode['node-7'] >= MIN_REPLICAS_FOR_HALF_SPEED_NODE,
    `expected half-speed node-6/7 >= ${MIN_REPLICAS_FOR_HALF_SPEED_NODE} replicas, ` +
      `got ${JSON.stringify(asymmetric.countsByNode)}`,
  );
});

test('target ranking hierarchy: capacity ranker > hosted replica count > HRW spread, while preserving unranked refusal attribution', () => {
  const nodeRows = ALL_NODE_IDS.map((nodeId, idx) => buildNodeRow(nodeId, `host-${idx + 1}`));
  const eligibility = buildPlacementNodeEligibility({nodeRows, nowMs: NOW_MS});
  const seedReplica = (partitionId) => [{
    replicaId: `${partitionId}-r1`,
    nodeId: SEED_NODE_ID,
    isLeader: true,
    failed: false,
    role: RAFT_ROLE.LEADER,
    createdAt: NOW_MS,
    operationalVoter: true,
  }];

  // 1. Equal capacity & equal hosted counts spread across non-seed nodes by HRW.
  const equalCounts = new Map(NON_SEED_NODE_IDS.map((id) => [id, 0]));
  const hrwChosen = new Set();
  for (const partitionId of buildSystemPartitionIds()) {
    const res = evaluatePartitionDeficit({
      partitionId,
      replicationFactor: REPLICATION_FACTOR,
      replicaRows: seedReplica(partitionId),
      eligibility,
      hostedReplicaCountsByNode: equalCounts,
    });
    hrwChosen.add(res.candidate.move.targetNodeId);
  }
  assert.ok(
    hrwChosen.size >= MIN_HRW_DISTINCT_TARGETS,
    `expected HRW tie-break to spread across >= ${MIN_HRW_DISTINCT_TARGETS} nodes, ` +
      `got ${[...hrwChosen].join(', ')}`,
  );

  // 2. Hosted replica count strictly beats HRW when capacity ranker is null or tied.
  const skewedCounts = new Map([
    ['node-2', 5], ['node-3', 5], ['node-4', 5], ['node-5', 5], ['node-6', 5], ['node-7', 0],
  ]);
  const pickedByCount = evaluatePartitionDeficit({
    partitionId: 'sys_meta_01-p1',
    replicationFactor: REPLICATION_FACTOR,
    replicaRows: seedReplica('sys_meta_01-p1'),
    eligibility,
    hostedReplicaCountsByNode: skewedCounts,
  });
  assert.equal(pickedByCount.candidate.move.targetNodeId, 'node-7');

  // 3. Capacity ranker strictly beats hosted replica count.
  const pickedByCapacity = evaluatePartitionDeficit({
    partitionId: 'sys_meta_01-p1',
    replicationFactor: REPLICATION_FACTOR,
    replicaRows: seedReplica('sys_meta_01-p1'),
    eligibility,
    hostedReplicaCountsByNode: skewedCounts,
    targetCapacityRanker: (id) => (id === 'node-3' ? CAPACITY_SCORE_HIGH : CAPACITY_SCORE_LOW),
  });
  assert.equal(pickedByCapacity.candidate.move.targetNodeId, 'node-3');

  // 4. Unranked refusal attribution preserves lexicographic first-excluded reason.
  const excluded = new Map([
    ['node-2', PLACEMENT_WAITING_REASON.TARGET_STORAGE_UNKNOWN],
    ['node-3', PLACEMENT_WAITING_REASON.TARGET_STORAGE_CONSTRAINED],
    ['node-4', PLACEMENT_WAITING_REASON.TARGET_STORAGE_CONSTRAINED],
    ['node-5', PLACEMENT_WAITING_REASON.TARGET_STORAGE_CONSTRAINED],
    ['node-6', PLACEMENT_WAITING_REASON.TARGET_STORAGE_CONSTRAINED],
    ['node-7', PLACEMENT_WAITING_REASON.TARGET_STORAGE_CONSTRAINED],
  ]);
  const refused = evaluatePartitionDeficit({
    partitionId: 'sys_meta_01-p1',
    replicationFactor: REPLICATION_FACTOR,
    replicaRows: seedReplica('sys_meta_01-p1'),
    eligibility,
    storageExcludedTargets: excluded,
    hostedReplicaCountsByNode: skewedCounts,
    targetCapacityRanker: (id) => (id === 'node-7' ? CAPACITY_SCORE_HIGH : CAPACITY_SCORE_LOW),
  });
  assert.equal(refused.waiting.reason, PLACEMENT_WAITING_REASON.TARGET_STORAGE_UNKNOWN);
});

test('Finding 1 regression: buildCurrentRetainedCopyPolicy accepts feasible retained target despite live count/HRW drift and rejects infeasible targets', () => {
  const targetPartition = 'sys_meta_01-p1';
  const fillerPartitions = Array.from({length: 10}, (_u, i) => `sys_meta_${String(i + 2).padStart(2, '0')}-p1`);
  const allPartitions = [targetPartition, ...fillerPartitions];
  const nodeRows = ALL_NODE_IDS.map((nodeId, idx) => ({
    ...buildNodeRow(nodeId, `host-${idx + 1}`),
    storage_incarnation: 1,
  }));
  const cache = createSimulationCache(allPartitions);
  // Stack all 10 filler partitions onto node-2 so node-2 is strictly worst by
  // live hosted count (10 vs 0 on node-3..node-7), yet still feasible for targetPartition.
  for (const pid of fillerPartitions) {
    cache.services.push({
      [COLUMN.SERVICE_ID]: `${pid}-r2`,
      [COLUMN.REPLICA_ID]: `${pid}-r2`,
      [COLUMN.PARTITION_ID]: pid,
      [COLUMN.NODE_ID]: 'node-2',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.RAFT_ROLE]: RAFT_ROLE.FOLLOWER,
    });
  }
  cache.get = (tableName, key) => {
    if (tableName === TABLES.NODES) {
      return nodeRows.find((r) => r[COLUMN.NODE_ID] === key) || null;
    }
    return null;
  };
  const ledger = createRealSqlLedgerHarness(cache);
  let excludedNode = null;
  const owner = createReplicaPlacementOwner({
    nodeId: SEED_NODE_ID,
    ledgerPartitionService: ledger.service,
    nodeAuthority: {
      subscribe: () => () => {},
      scheduleRefresh: () => {},
      answerCommittedNodes: () => ({
        state: 'ready',
        epoch: {publicationEpoch: 1},
        nodeRows,
        formation: {state: PLACEMENT_FORMATION_STATE.FORMED, latchEpoch: 1},
      }),
    },
    systemTableCache: cache,
    storageAccountingService: {
      subscribeCapacitySemanticChanges: () => () => {},
      getCapacitySemanticIdentity: (nodeId) => ({
        generation: 1,
        projection: {
          capacity: {
            nodeId,
            budgetBytes: 1_000_000,
            pressureState: nodeId === excludedNode ?
              PRESSURE_STATE.EXHAUSTED : PRESSURE_STATE.NORMAL,
          },
        },
      }),
    },
    now: () => NOW_MS,
    logger: ledger.service.logger,
    admitPlacement: ledger.admitPlacement,
    releasePlacementHold: ledger.releasePlacementHold,
  });

  try {
    const retainedOp = {
      operationId: 'op-retained-1',
      partitionId: targetPartition,
      type: OperationType.ADD,
      replicaId: `${targetPartition}-r2`,
      targetNodeId: 'node-2',
      copySourceNodeId: SEED_NODE_ID,
      sourceReplicaId: null,
      targetNodeBootIncarnation: 1,
      targetNodeStorageIncarnation: 1,
      membershipPublicationEpoch: 1,
    };

    // 1. Even though node-2 has 10 replicas while node-3..node-7 have 0 (so
    // ordinary planning does NOT pick node-2), node-2 is still feasible.
    const policy = buildCurrentRetainedCopyPolicy(owner, retainedOp);
    assert.equal(policy.state, RETAINED_COPY_POLICY_STATE.READY);
    assert.equal(policy.statement.moves[0].targetNodeId, 'node-2');
    assert.equal(policy.statement.repair, false);

    // 2. If node-2 becomes storage-excluded, retained copy policy fails closed.
    excludedNode = 'node-2';
    const excludedPolicy = buildCurrentRetainedCopyPolicy(owner, retainedOp);
    assert.equal(excludedPolicy.state, RETAINED_COPY_POLICY_STATE.UNAVAILABLE);
    assert.equal(excludedPolicy.reason, PLACEMENT_REFUSAL.RETAINED_COPY_POLICY_UNAVAILABLE);

    // 3. If node-2 already hosts targetPartition, retained copy policy fails closed.
    excludedNode = null;
    cache.services.push({
      [COLUMN.SERVICE_ID]: `${targetPartition}-r-existing`,
      [COLUMN.REPLICA_ID]: `${targetPartition}-r-existing`,
      [COLUMN.PARTITION_ID]: targetPartition,
      [COLUMN.NODE_ID]: 'node-2',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.RAFT_ROLE]: RAFT_ROLE.LEARNER,
    });
    const alreadyHostingPolicy = buildCurrentRetainedCopyPolicy(owner, retainedOp);
    assert.equal(alreadyHostingPolicy.state, RETAINED_COPY_POLICY_STATE.UNAVAILABLE);
  } finally {
    owner.shutdown();
    ledger.db.close();
  }
});

test('Finding 2 regression: countHostedReplicasByNode avoids active-ahead-of-ledger double-counts and retains completed learners on busy partitions', () => {
  const nodeRows = ALL_NODE_IDS.map((nodeId, idx) => buildNodeRow(nodeId, `host-${idx + 1}`));
  const eligibility = buildPlacementNodeEligibility({nodeRows, nowMs: NOW_MS});

  // Case (a): Active-ahead-of-ledger — SERVICES already shows active follower on
  // node-2 while replica_operations still holds an occupying SYNCING copy to node-2.
  const activeAheadServices = [
    {[COLUMN.REPLICA_ID]: 'p1-r1', [COLUMN.NODE_ID]: 'node-1',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE, [COLUMN.RAFT_ROLE]: RAFT_ROLE.LEADER},
    {[COLUMN.REPLICA_ID]: 'p1-r2', [COLUMN.NODE_ID]: 'node-2',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE, [COLUMN.RAFT_ROLE]: RAFT_ROLE.FOLLOWER},
  ];
  // Case (b): Busy 1->3 growth partition — learner #1 on node-3 is already ACTIVE
  // while learner #2 ADD to node-4 is in flight (isBusy=true drops learners from
  // replicaRows, yet hosted count must retain node-3 AND count in-flight node-4 once).
  const busyGrowthServices = [
    {[COLUMN.REPLICA_ID]: 'p2-r1', [COLUMN.NODE_ID]: 'node-1',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE, [COLUMN.RAFT_ROLE]: RAFT_ROLE.LEADER},
    {[COLUMN.REPLICA_ID]: 'p2-l2', [COLUMN.NODE_ID]: 'node-3',
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE, [COLUMN.RAFT_ROLE]: RAFT_ROLE.LEARNER},
    // Non-live rows must never inflate counts:
    {[COLUMN.REPLICA_ID]: 'p2-failed', [COLUMN.NODE_ID]: 'node-5',
      [COLUMN.STATUS]: ReplicaStatus.FAILED, [COLUMN.RAFT_ROLE]: null, previous_state: 'pending'},
    {[COLUMN.REPLICA_ID]: 'p2-removed', [COLUMN.NODE_ID]: 'node-6',
      [COLUMN.STATUS]: ReplicaStatus.REMOVED, [COLUMN.RAFT_ROLE]: RAFT_ROLE.FOLLOWER},
    {[COLUMN.REPLICA_ID]: 'p2-cleanup', [COLUMN.NODE_ID]: 'node-7',
      service_type: 'partition_cleanup', [COLUMN.STATUS]: 'owned', [COLUMN.RAFT_ROLE]: null},
  ];
  // Confirm buildPartitionReplicaRows with isBusy=true indeed omits p2-l2 from replicaRows:
  const busyFilteredReplicas = buildPartitionReplicaRows(busyGrowthServices, 'node-1', true);
  assert.equal(busyFilteredReplicas.some((r) => r.nodeId === 'node-3'), false);

  const inputsByPartition = new Map([
    ['p1', {replicationFactor: 3, replicaRows: [], serviceRows: activeAheadServices, isBusy: true}],
    ['p2', {replicationFactor: 3, replicaRows: busyFilteredReplicas,
      serviceRows: busyGrowthServices, isBusy: true}],
  ]);
  const occupancyCopies = [
    {partitionId: 'p1', targetNodeId: 'node-2', copySourceNodeId: 'node-1'},
    {partitionId: 'p2', targetNodeId: 'node-4', copySourceNodeId: 'node-1'},
  ];

  const counts = countHostedReplicasByNode(inputsByPartition, eligibility, occupancyCopies);
  assert.equal(counts.get('node-1'), 2);
  assert.equal(counts.get('node-2'), 1, 'active-ahead-of-ledger must not double-count node-2');
  assert.equal(counts.get('node-3'), 1, 'completed learner on busy partition must not disappear');
  assert.equal(counts.get('node-4'), 1, 'unpublished in-flight copy counted once');
  assert.equal(counts.get('node-5') ?? 0, 0, 'failedCreate row excluded');
  assert.equal(counts.get('node-6') ?? 0, 0, 'removed row excluded');
  assert.equal(counts.get('node-7') ?? 0, 0, 'cleanup tombstone excluded');
});
