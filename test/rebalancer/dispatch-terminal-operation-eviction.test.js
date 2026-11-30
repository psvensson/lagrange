import {createMockCache} from './test-helpers.js';
/**
 * Terminal operation eviction & reconciliation in reservation and epoch gates.
 * Verifies that when an operation becomes terminal authoritatively or is failed
 * closed by the epoch gate:
 * 1. The local operation object is reconciled to terminal state.
 * 2. The local priority operation progress row is applied to systemTableCache.
 * 3. Terminal retry state is cleared on the coordinator.
 * 4. A terminal failed result is returned so ReplicaDispatchService does not
 *    defer and retry endlessly.
 * 5. ReplicaDispatchService drops stale retries when an authoritative row
 *    has become terminal.
 */

import {test} from '../../src/test-helpers/tap.js';
import {TABLES, WORKFLOW_STEP} from '../../src/constants/index.js';
import {OperationType, ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {ensureDispatchReservationOrSkip} from '../../src/rebalancer/operation-workflow-dispatch-reservation-gate.js';
import {
  STALE_DISPATCH_EPOCH_PREFIX,
  ensureDispatchMembershipEpochOrSkip,
} from '../../src/rebalancer/operation-workflow-dispatch-epoch-gate.js';
import {STORAGE_RESERVATION_AUTHORITY_ERROR} from '../../src/rebalancer/storage-reservation-authority.js';
import {
  buildStorageIncreasingOperation,
  createCoordinatorWithStorage,
  createTrackingSqlEngine,
  initializeConfig,
  seedAuthoritativeOperation,
} from './reservation-dispatch-gate-test-harness.js';
import {
  PLANNING_EPOCH,
  buildEpochBoundAddOperation,
  createEpochCoordinator,
} from './epoch-fence-test-harness.js';
import {
  ReplicaDispatchService,
} from '../../src/control-plane/replica-dispatch-service.js';

test('terminal authoritative operation in reservation gate reconciles local state and returns terminal result', async (t) => {
  initializeConfig();
  const sqlEngine = createTrackingSqlEngine();
  const {coordinator} = await createCoordinatorWithStorage({
    sqlQueryEngine: sqlEngine,
  });

  const operation = buildStorageIncreasingOperation();
  const authoritativeTerminal = {
    ...operation,
    status: ReplicaStatus.FAILED,
    workflowStep: WORKFLOW_STEP.FAILED,
    completedAt: Date.now(),
    errorMessage: 'terminal in authority',
  };
  seedAuthoritativeOperation(sqlEngine, authoritativeTerminal);

  let progressRowApplied = null;
  coordinator.repository.applyLocalPriorityOperationProgressRow = (op) => {
    progressRowApplied = op;
    return true;
  };
  coordinator.workflowOwner.repository.isOperationLocallyOwned = () => true;
  let retriesCleared = false;
  coordinator.workflowOwner.clearTerminalOperationRetryState = () => {
    retriesCleared = true;
  };

  try {
    const result = await ensureDispatchReservationOrSkip(
      coordinator.workflowOwner,
      operation,
    );
    t.ok(result, 'dispatch gate returns a result');
    t.equal(result.success, false, 'dispatch result is failure');
    t.equal(result.terminal, true, 'dispatch result is terminal');
    t.equal(
      operation.status,
      ReplicaStatus.FAILED,
      'local operation is reconciled to authoritative failed status',
    );
    t.equal(
      operation.workflowStep,
      WORKFLOW_STEP.FAILED,
      'local operation step is reconciled to FAILED',
    );
    t.ok(progressRowApplied, 'progress row was applied to cache');
    t.equal(retriesCleared, true, 'coordinator terminal retries were cleared');
  } finally {
    await coordinator.shutdown();
  }
});

test('stale epoch in epoch gate marks terminal, updates cache progress row and clears retries', async (t) => {
  initializeConfig();
  const systemTableCache = createMockCache();
  const sqlEngine = createTrackingSqlEngine({systemTableCache});
  const {coordinator} = createEpochCoordinator({
    currentEpoch: PLANNING_EPOCH + 1,
    sqlQueryEngine: sqlEngine,
    systemTableCache,
  });
  const operation = buildEpochBoundAddOperation(PLANNING_EPOCH, {
    operationId: 'epoch-stale-terminal-test',
    type: OperationType.ADD,
    sourceNodeId: coordinator.nodeId,
    workflowStep: WORKFLOW_STEP.PENDING,
  });
  seedAuthoritativeOperation(sqlEngine, operation);

  coordinator.workflowOwner.repository.isOperationLocallyOwned = () => true;
  let retriesCleared = false;
  coordinator.workflowOwner.clearTerminalOperationRetryState = () => {
    retriesCleared = true;
  };

  try {
    const result = await ensureDispatchMembershipEpochOrSkip(
      coordinator.workflowOwner,
      operation,
    );
    t.ok(result, 'epoch gate returns a result');
    t.equal(result.success, false, 'epoch gate result is failure');
    t.equal(result.terminal, true, 'epoch gate result is terminal');
    t.match(
      result.error,
      new RegExp(STALE_DISPATCH_EPOCH_PREFIX),
      'error matches stale epoch prefix',
    );
    const durable = sqlEngine.getOperationRow(operation.operationId);
    t.equal(durable.workflow_step, WORKFLOW_STEP.FAILED, 'SQLite committed FAILED');
    const cached = systemTableCache.get(TABLES.REPLICA_OPERATIONS, operation.operationId);
    t.equal(cached.workflow_step, durable.workflow_step,
      'the committed operation update was mirrored in the fixture cache');
    t.equal(cached.completed_at, durable.completed_at, 'cache preserves the committed terminal');
    t.equal(retriesCleared, true, 'coordinator terminal retries were cleared');
  } finally {
    await coordinator.shutdown();
  }
});

test('ReplicaDispatchService recognizes terminal dispatch results and drops stale retries on authoritative terminal row', async (t) => {
  initializeConfig();
  const dispatchService = new ReplicaDispatchService({
    nodeId: 'test-node',
    systemTableCache: {
      get: () => null,
      getAll: () => [],
      onCacheChange: () => {},
    },
    messageRouter: {
      getConnectionState: () => 'connected',
      isOutboundQueueAvailable: () => true,
      getConnectedNodes: () => [],
    },
    controlPlaneReadinessService: {},
  });

  t.equal(
    dispatchService.isTerminalDispatchResult({terminal: true}),
    true,
    'explicit terminal property is recognized as terminal',
  );
  t.equal(
    dispatchService.isTerminalDispatchResult({
      error: `storage reservation unavailable: ${STORAGE_RESERVATION_AUTHORITY_ERROR.OPERATION_TERMINAL}`,
    }),
    true,
    'reservation terminal error is recognized as terminal',
  );
  t.equal(
    dispatchService.isTerminalDispatchResult({
      error: `${STALE_DISPATCH_EPOCH_PREFIX}6; current epoch is 9`,
    }),
    true,
    'stale dispatch epoch error is recognized as terminal',
  );
  t.equal(
    dispatchService.isTerminalDispatchResult({
      error: 'transient network timeout',
    }),
    false,
    'transient error is not terminal',
  );

  const staleContextRow = {
    operation_id: 'op-stale-1',
    type: 'add',
    status: 'sending',
    workflow_step: 'sending',
  };
  const authoritativeTerminalRow = {
    operation_id: 'op-stale-1',
    type: 'add',
    status: 'failed',
    workflow_step: 'failed',
  };

  dispatchService.getReplicaOperationRow = async (operationId) => {
    if (operationId === 'op-stale-1') {
      return authoritativeTerminalRow;
    }
    return null;
  };

  const resolvedRow = await dispatchService.resolveOperationDispatchReconcileRow(
    'op-stale-1',
    {row: staleContextRow},
  );
  t.equal(
    resolvedRow.workflow_step,
    'failed',
    'resolveOperationDispatchReconcileRow prefers authoritative terminal row over stale SENDING contextRow',
  );

  const authoritativeCreatingRow = {
    operation_id: 'op-ahead-1',
    type: OperationType.ADD,
    status: ReplicaStatus.CREATING,
    workflow_step: WORKFLOW_STEP.CREATING,
    updated_at: 200,
  };
  dispatchService.getReplicaOperationRow = async (operationId) =>
    operationId === 'op-ahead-1' ? authoritativeCreatingRow : null;
  const resolvedAheadRow = await dispatchService.resolveOperationDispatchReconcileRow(
    'op-ahead-1',
    {
      row: {
        ...authoritativeCreatingRow,
        status: ReplicaStatus.SENDING,
        workflow_step: WORKFLOW_STEP.SENDING,
        updated_at: 100,
      },
    },
  );
  t.equal(
    resolvedAheadRow.workflow_step,
    WORKFLOW_STEP.CREATING,
    'resolveOperationDispatchReconcileRow prefers ahead authoritative non-terminal row over stale SENDING contextRow',
  );
});

test('withheld reservation gate redrive preserves routineCreateRearmWake and cause on CHANGED verdict', async (t) => {
  initializeConfig();
  const sqlEngine = createTrackingSqlEngine();
  const {coordinator} = await createCoordinatorWithStorage({sqlQueryEngine: sqlEngine});
  const operation = buildStorageIncreasingOperation();
  const owner = coordinator.workflowOwner;
  owner.ensureReservationForOperation = async () => ({outcome: 'already_active'});
  owner.repository.ensureRetainedOperationRow = async () => {
    owner.repository.retainedPlacementRepairs?.set?.(operation.operationId, {
      callerAnswer: 'withheld',
    });
    return false;
  };
  const redrivenCalls = [];
  owner.dispatchOperation = async (id, opts) => {
    redrivenCalls.push({id, opts});
  };
  try {
    const skipped = await ensureDispatchReservationOrSkip(owner, operation, {
      routineCreateRearmWake: true,
      cause: 'routine_wake',
      dispatchWake: {reasons: ['cdc_operation_pending']},
    });
    t.equal(
      skipped.success,
      false,
      'gate withholds dispatch when retained row repair is unconfirmed',
    );
    const redriven = owner.observeRetainedRepairVerdict({
      operationId: operation.operationId,
      createdAt: operation.createdAt,
      verdict: {state: 'retired', reason: 'row_changed'},
    });
    await redriven.dispatch;
    t.equal(redrivenCalls.length, 1, 'CHANGED verdict redrives withheld dispatch once');
    t.equal(redrivenCalls[0].opts.routineCreateRearmWake, true, 'preserves routineCreateRearmWake');
    t.equal(redrivenCalls[0].opts.cause, 'routine_wake', 'preserves dispatch cause');
  } finally {
    owner.repository.retainedPlacementRepairs?.delete?.(operation.operationId);
    await coordinator.shutdown();
  }
});
