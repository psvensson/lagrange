// Incremental operation-signature maintenance in ReplicaPlacementOwner (Finding 6D):
// recordTouchedOperationSignature uses indexed lookups (getShared or primary-key
// SQL) without scanning replica_operations via getAll; submitPlacementAttempt records
// touched operationIds incrementally; readPassCensus does not rescan replica_operations.
//
// REAL: ReplicaPlacementOwner, real SQLite replica_operations and outcome tables,
// and applyPlacementCommand.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  TABLES,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {
  PLACEMENT_RESULT_FIELD,
} from '../../src/partition/partition-placement-admission-constants.js';
import {
  OperationType,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  PLACEMENT_OUTCOME,
  PLACEMENT_TRIGGER,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  createReplicaPlacementOwner,
} from '../../src/rebalancer/replica-placement-owner.js';
import {
  createPlacementOwnerSqlLedgerHarness,
  createPlacementOwnerSystemCache,
} from './helpers/placement-owner-ledger-test-harness.js';

const NOW_MS = 1_000_000;

function createSimpleSystemCache(initialPartitions = [], initialServices = []) {
  return createPlacementOwnerSystemCache(initialPartitions, initialServices);
}

function createRealSqlLedgerHarness(cache, nodeId = 'n1') {
  return createPlacementOwnerSqlLedgerHarness(cache, {nodeId, nowMs: NOW_MS});
}

test('Finding 6D: recordTouchedOperationSignature uses indexed lookup (getShared or primary-key SQL) and never scans replica_operations via getAll', () => {
  const baseCache = createSimpleSystemCache();
  const ledger = createRealSqlLedgerHarness(baseCache, 'n1');
  try {
    const getAllCalls = [];
    const sharedRows = new Map([[
      'op-shared',
      {
        operation_id: 'op-shared',
        workflow_step: WORKFLOW_STEP.PENDING,
        status: 'pending',
        steps_history: '[{"step":"PENDING"}]',
      },
    ]]);
    const cacheWithShared = {
      ...baseCache,
      getAll(tableName) {
        getAllCalls.push(tableName);
        return baseCache.getAll(tableName);
      },
      getShared(tableName, id) {
        return tableName === TABLES.REPLICA_OPERATIONS ? sharedRows.get(id) : undefined;
      },
      get() {
        throw new Error('get() should not be called by recordTouchedOperationSignature');
      },
    };
    const nodeAuthority = {
      answerCommittedNodes: () => ({state: 'unavailable', reason: 'init', nodeRows: []}),
      scheduleRefresh: () => {},
      subscribe: () => () => {},
    };
    const ownerShared = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: ledger.service,
      nodeAuthority,
      systemTableCache: cacheWithShared,
      now: () => NOW_MS,
      logger: ledger.service.logger,
    });
    ownerShared.recordTouchedOperationSignature('op-shared');
    assert.equal(
      ownerShared.seenRowSignatures.get('op-shared'),
      `${WORKFLOW_STEP.PENDING}:pending:[{"step":"PENDING"}]`,
    );
    assert.deepEqual(getAllCalls, []);

    // Cache miss falls back to primary-key SQL WHERE operation_id = ? without calling getAll():
    ledger.db.prepare(
      `INSERT INTO replica_operations (
        operation_id, type, partition_id, replica_id, source_node_id, target_node_id,
        status, workflow_step, created_at, updated_at, completed_at, steps_history,
        entity_type, entity_id
      ) VALUES (?, 'ADD', 'tables-p1', 'tables-p1-r9', 'n1', 'n2', 'pending', ?, 1, 1, NULL, ?, 'partition', 'tables-p1')`,
    ).run('op-sql', WORKFLOW_STEP.SYNCING, '[{"step":"SYNCING"}]');
    ownerShared.recordTouchedOperationSignature('op-sql');
    assert.equal(
      ownerShared.seenRowSignatures.get('op-sql'),
      `${WORKFLOW_STEP.SYNCING}:pending:[{"step":"SYNCING"}]`,
    );
    assert.deepEqual(getAllCalls, []);
  } finally {
    ledger.db.close();
  }
});

test('Finding 6D: submitPlacementAttempt records signatures for every operationId in placementResult.operationIds without full-table scan or recordSeenOperationSignatures', async () => {
  const baseCache = createSimpleSystemCache();
  const ledger = createRealSqlLedgerHarness(baseCache, 'n1');
  try {
    let replicaOpsGetAllCount = 0;
    const cache = {
      ...baseCache,
      getAll(tableName) {
        if (tableName === TABLES.REPLICA_OPERATIONS) replicaOpsGetAllCount += 1;
        return baseCache.getAll(tableName);
      },
      getShared: () => undefined,
    };
    const owner = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: ledger.service,
      nodeAuthority: {
        answerCommittedNodes: () => ({state: 'unavailable', reason: 'init', nodeRows: []}),
        scheduleRefresh: () => {},
        subscribe: () => () => {},
      },
      systemTableCache: cache,
      now: () => NOW_MS,
      logger: ledger.service.logger,
    });
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();

    replicaOpsGetAllCount = 0;
    let recordSeenCount = 0;
    owner.recordSeenOperationSignatures = () => {
      recordSeenCount += 1;
    };
    const touchedIds = [];
    const origRecordTouched = owner.recordTouchedOperationSignature.bind(owner);
    owner.recordTouchedOperationSignature = (operationId) => {
      touchedIds.push(operationId);
      return origRecordTouched(operationId);
    };

    const insertOp = ledger.db.prepare(
      `INSERT INTO replica_operations (
        operation_id, type, partition_id, replica_id, source_node_id, target_node_id,
        status, workflow_step, created_at, updated_at, completed_at, steps_history,
        entity_type, entity_id
      ) VALUES (?, 'ADD', 'tbl-batch-p1', ?, 'n1', ?, 'pending', ?, 1, 1, NULL, ?, 'partition', 'tbl-batch-p1')`,
    );
    const attempt = {
      attemptKey: 'admit:tbl-batch-p1',
      intentKey: 'tbl-batch-p1:ADD:n2',
      entryId: 'placement-owner:n1:admit:tbl-batch-p1:1',
      body: {
        partitionId: 'tbl-batch-p1',
        moves: [
          {type: OperationType.ADD, targetNodeId: 'n2', copySourceNodeId: 'n1'},
          {type: OperationType.ADD, targetNodeId: 'n3', copySourceNodeId: 'n1'},
        ],
      },
    };
    const pass = {custody: owner.custody, operationIds: [], refused: {}, failedCandidates: {},
      localFailures: {}, uncertainCandidates: {}, observation: owner.observation};
    const progress = {handedOver: false, answered: false, answer: null};

    const answer = await owner.submitPlacementAttempt(
      attempt,
      async () => {
        insertOp.run('op-batch-1', 'tbl-batch-p1-r1', 'n2', WORKFLOW_STEP.PENDING, '[{"step":"PENDING","idx":1}]');
        insertOp.run('op-batch-2', 'tbl-batch-p1-r2', 'n3', WORKFLOW_STEP.PENDING, '[{"step":"PENDING","idx":2}]');
        return {
          success: true,
          committed: true,
          [PLACEMENT_RESULT_FIELD]: {
            outcome: PLACEMENT_OUTCOME.ADMITTED,
            operationIds: ['op-batch-1', 'op-batch-2'],
          },
        };
      },
      pass,
      progress,
    );

    assert.equal(answer.committed, true);
    assert.deepEqual(touchedIds, ['op-batch-1', 'op-batch-2']);
    assert.equal(recordSeenCount, 0);
    assert.equal(replicaOpsGetAllCount, 0);
    assert.equal(
      owner.seenRowSignatures.get('op-batch-1'),
      `${WORKFLOW_STEP.PENDING}:pending:[{"step":"PENDING","idx":1}]`,
    );
    assert.equal(
      owner.seenRowSignatures.get('op-batch-2'),
      `${WORKFLOW_STEP.PENDING}:pending:[{"step":"PENDING","idx":2}]`,
    );
    owner.shutdown();
  } finally {
    ledger.db.close();
  }
});

test('Finding 6D: readPassCensus does not call recordSeenOperationSignatures or systemTableCache.getAll(replica_operations)', async () => {
  const baseCache = createSimpleSystemCache();
  const ledger = createRealSqlLedgerHarness(baseCache, 'n1');
  try {
    let replicaOpsGetAllCount = 0;
    const cache = {
      ...baseCache,
      getAll(tableName) {
        if (tableName === TABLES.REPLICA_OPERATIONS) replicaOpsGetAllCount += 1;
        return baseCache.getAll(tableName);
      },
    };
    const owner = createReplicaPlacementOwner({
      nodeId: 'n1',
      ledgerPartitionService: ledger.service,
      nodeAuthority: {
        answerCommittedNodes: () => ({state: 'unavailable', reason: 'init', nodeRows: []}),
        scheduleRefresh: () => {},
        subscribe: () => () => {},
      },
      systemTableCache: cache,
      now: () => NOW_MS,
      logger: ledger.service.logger,
    });

    // Leadership start seeds signatures once during reconcileUnresolvedAttemptsOnLeadershipStart:
    owner.setLeader(true);
    await owner.awaitCurrentWorkIdle();
    assert.equal(replicaOpsGetAllCount, 1);
    assert.equal(owner.custody.reconciled, true);

    replicaOpsGetAllCount = 0;
    let recordSeenCount = 0;
    owner.recordSeenOperationSignatures = () => {
      recordSeenCount += 1;
    };

    const census = await owner.readPassCensus({custody: owner.custody});
    assert.ok(Array.isArray(census));
    assert.equal(recordSeenCount, 0);
    assert.equal(replicaOpsGetAllCount, 0);

    // Subsequent passes also skip recordSeenOperationSignatures and getAll('replica_operations'):
    owner.notify(PLACEMENT_TRIGGER.RESYNC);
    await owner.awaitCurrentWorkIdle();
    assert.equal(recordSeenCount, 0);
    assert.equal(replicaOpsGetAllCount, 0);
    owner.shutdown();
  } finally {
    ledger.db.close();
  }
});
