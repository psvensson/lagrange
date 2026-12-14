import assert from 'node:assert/strict';
import test from 'node:test';

import {TABLES, WORKFLOW_STEP} from '../../src/constants/index.js';
import {SERVICE_TYPE} from '../../src/constants/service.js';
import {OPERATION_METADATA_KEY, OperationType, ReplicaStatus} from '../../src/rebalancer/replica-operation-progress.js';
import {refreshStalePendingDispatchOperation} from '../../src/rebalancer/operation-workflow-dispatch-reservation-gate.js';
import {isValidNonTerminalMonotonicForwardOperation} from '../../src/rebalancer/replica-operation-update-outcome.js';
import {
  TEST_OPERATION_ID,
  TEST_PARTITION_ID,
  TEST_TARGET_NODE_ID,
  buildStorageIncreasingOperation,
  createCoordinatorWithStorage,
  createTrackingSqlEngine,
  initializeConfig,
  seedAuthoritativeOperation,
} from './reservation-dispatch-gate-test-harness.js';

test('executeOperationFromReconcilePath enforces the dispatch reservation gate on PENDING storage-increasing ops', async () => {
  initializeConfig();
  const sqlEngine = createTrackingSqlEngine({failReservationInsert: true});
  const {coordinator} = await createCoordinatorWithStorage({sqlQueryEngine: sqlEngine});
  const operation = buildStorageIncreasingOperation({
    operationId: TEST_OPERATION_ID,
    partitionId: TEST_PARTITION_ID,
    targetNodeId: TEST_TARGET_NODE_ID,
    workflowStep: WORKFLOW_STEP.PENDING,
  });
  seedAuthoritativeOperation(sqlEngine, operation);

  let executed = 0;
  coordinator.workflowOwner.executeOperationInternal = async () => {
    executed += 1;
    return {success: true, operationId: operation.operationId};
  };

  try {
    const result = await coordinator.workflowOwner.executeOperationFromReconcilePath(operation);
    assert.equal(executed, 0, 'PENDING reconcile dispatch must not bypass reservation gate');
    assert.equal(result?.skipped, true);
    assert.match(
      String(result?.error || ''),
      /storage reservation unavailable.*injected storage_reservations constraint violation/,
      'PENDING reconcile dispatch must fail closed on reservation gate refusal',
    );
  } finally {
    await coordinator.shutdown();
  }
});

test('refreshStalePendingDispatchOperation upgrades stale PENDING object input when cache shows later step', () => {
  const stalePending = {
    operationId: 'op-stale-1',
    workflowStep: WORKFLOW_STEP.PENDING,
    updatedAt: 1000,
  };
  const liveCreating = {
    operationId: 'op-stale-1',
    workflowStep: WORKFLOW_STEP.CREATING,
    updatedAt: 1200,
  };
  let cachedRow = {operation_id: 'op-stale-1', workflow_step: WORKFLOW_STEP.CREATING, updated_at: 1200};
  const owner = {
    systemTableCache: {
      get(tableName, key) {
        return tableName === TABLES.REPLICA_OPERATIONS && key === 'op-stale-1' ? cachedRow : null;
      },
    },
    repository: {
      rowToOperation(row) {
        return {
          operationId: row.operation_id,
          workflowStep: row.workflow_step,
          updatedAt: row.updated_at,
        };
      },
    },
  };

  const upgraded = refreshStalePendingDispatchOperation(
    owner.systemTableCache, owner.repository, stalePending, stalePending,
  );
  assert.deepEqual(upgraded, liveCreating);

  // Older cache row must never downgrade a newer snapshot.
  cachedRow = {
    operation_id: 'op-stale-1',
    workflow_step: WORKFLOW_STEP.CREATING,
    updated_at: 900,
  };
  assert.equal(
    refreshStalePendingDispatchOperation(
      owner.systemTableCache, owner.repository, stalePending, stalePending,
    ),
    stalePending,
  );

  // String operationId input is already freshly queried, so it is returned unchanged.
  cachedRow = {
    operation_id: 'op-stale-1',
    workflow_step: WORKFLOW_STEP.CREATING,
    updated_at: 1500,
  };
  assert.equal(
    refreshStalePendingDispatchOperation(
      owner.systemTableCache, owner.repository, 'op-stale-1', stalePending,
    ),
    stalePending,
  );
});

test('isValidNonTerminalMonotonicForwardOperation accepts bootstrap-topology keys added to stepsHistory[0] and rejects arbitrary edits', () => {
  const basePending = {
    operationId: 'op-boot-1',
    type: OperationType.ADD,
    entityType: SERVICE_TYPE.PARTITION,
    entityId: 'orders-p1',
    partitionId: 'orders-p1',
    replicaId: 'orders-p1-r2',
    targetNodeId: 'node-2',
    sourceNodeId: 'node-1',
    workflowStep: WORKFLOW_STEP.PENDING,
    status: ReplicaStatus.PENDING,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
    stepsHistory: [{step: WORKFLOW_STEP.PENDING, timestamp: 1000, reason: 'placement_admitted'}],
  };
  const enrichedCreating = {
    ...basePending,
    workflowStep: WORKFLOW_STEP.CREATING,
    status: ReplicaStatus.CREATING,
    updatedAt: 1100,
    stepsHistory: [
      {
        ...basePending.stepsHistory[0],
        [OPERATION_METADATA_KEY.REPLICA_IDS]: ['orders-p1-r1', 'orders-p1-r2'],
        [OPERATION_METADATA_KEY.PEER_ADDRESSES]: {'orders-p1-r1': 'n1', 'orders-p1-r2': 'n2'},
        [OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP]: {voters: ['orders-p1-r1']},
      },
      {step: WORKFLOW_STEP.SENDING, timestamp: 1050},
      {step: WORKFLOW_STEP.CREATING, timestamp: 1100},
    ],
  };
  assert.equal(isValidNonTerminalMonotonicForwardOperation(basePending, enrichedCreating), true);

  // Arbitrary extra key in stepsHistory[0] must be rejected.
  const tamperedExtraKey = {
    ...enrichedCreating,
    stepsHistory: [
      {...enrichedCreating.stepsHistory[0], unexpectedKey: true},
      ...enrichedCreating.stepsHistory.slice(1),
    ],
  };
  assert.equal(isValidNonTerminalMonotonicForwardOperation(basePending, tamperedExtraKey), false);

  // Mutating an existing field in stepsHistory[0] must be rejected.
  const tamperedReason = {
    ...enrichedCreating,
    stepsHistory: [
      {...enrichedCreating.stepsHistory[0], reason: 'rewritten'},
      ...enrichedCreating.stepsHistory.slice(1),
    ],
  };
  assert.equal(isValidNonTerminalMonotonicForwardOperation(basePending, tamperedReason), false);
});
