/**
 * Deterministic witness W6 for Track A Defect 1F:
 * Delayed replica_operations CDC lag (PENDING -> SENDING committed
 * authoritatively while caller/cache still carries stale PENDING snapshot)
 * with an ALREADY_ACTIVE storage reservation in ensureDispatchReservationOrSkip
 * must reconcile forward progress cleanly without false
 * "retained operation row repair refused" / row_changed storms, while
 * preserving every safety refusal for missing, terminal, changed-birth, or
 * same-step-mutated rows.
 */

import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {
  OperationType,
  ReplicaStatus,
  createOperationAt,
} from '../../src/rebalancer/replica-status.js';
import {
  ensureDispatchReservationOrSkip,
} from '../../src/rebalancer/operation-workflow-dispatch-reservation-gate.js';
import {
  OPERATION_RESERVATION_ATTEMPT_OUTCOME as RESERVATION,
} from '../../src/rebalancer/operation-reservation-attempt-outcome.js';
import {
  NODE,
  ledgerRows,
} from '../partition/placement-admission-fixture.js';
import {
  withRepairLedger,
} from '../partition/placement-retained-row-repair-fixture.js';
import {
  clearFixtureSingletons,
  resetFixtureSingletons,
} from '../test-helpers/participant-transaction-fixture.js';

beforeEach(resetFixtureSingletons);
afterEach(clearFixtureSingletons);

const PARTITION_ID = 'w6-cdc-lag-svc';

async function createPendingOperationInLedger(world, suffix) {
  const createdAt = Date.now();
  const operation = createOperationAt({
    operationId: `w6-op-${suffix}`,
    type: OperationType.ADD,
    partitionId: PARTITION_ID,
    sourceNodeId: NODE.A,
    targetNodeId: NODE.B,
    replicaId: `${PARTITION_ID}-r-${suffix}`,
    membershipPublicationEpoch: 7,
    targetNodeBootIncarnation: 1,
    targetNodeStorageIncarnation: 1,
  }, createdAt);
  operation.entityType = 'runtime_service';
  operation.entityId = PARTITION_ID;
  await world.coordinator.repository.persistNewOperation(operation);
  const pendingSnapshot = await world.coordinator.getOperation(
    operation.operationId,
  );
  assert.ok(pendingSnapshot, 'created durable PENDING operation');
  return pendingSnapshot;
}

test('W6: ALREADY_ACTIVE reservation with stale PENDING CDC snapshot passes ' +
  'dispatch gate cleanly when authoritative row monotonically progressed to SENDING',
() => withRepairLedger(async (world) => {
  const stalePending = await createPendingOperationInLedger(world, 'sending');
  const sendingUpdatedAt = stalePending.updatedAt + 50;
  const sendingHistory = [
    ...stalePending.stepsHistory,
    {
      step: WORKFLOW_STEP.SENDING,
      timestamp: sendingUpdatedAt,
      previousStep: WORKFLOW_STEP.PENDING,
      reason: 'dispatch_sending',
    },
  ];
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: stalePending.operationId},
    data: {
      workflow_step: WORKFLOW_STEP.SENDING,
      status: ReplicaStatus.PENDING,
      updated_at: sendingUpdatedAt,
      steps_history: JSON.stringify(sendingHistory),
    },
  });

  const owner = world.coordinator.workflowOwner;
  owner.hasStorageReservationSupport = () => true;
  owner.ensureReservationForOperation = async () => ({
    outcome: RESERVATION.ALREADY_ACTIVE,
    reservationId: `res-${stalePending.operationId}`,
  });

  const verdicts = [];
  const originalObserveVerdict = owner.observeRetainedRepairVerdict.bind(owner);
  owner.observeRetainedRepairVerdict = (event) => {
    verdicts.push(event);
    return originalObserveVerdict(event);
  };

  const commandsBefore = world.commands.length;
  const gateResult = await ensureDispatchReservationOrSkip(owner, stalePending);

  assert.equal(
    gateResult,
    null,
    'monotonically progressed SENDING row must not be refused as retained operation row repair refused',
  );
  assert.equal(
    stalePending.workflowStep,
    WORKFLOW_STEP.SENDING,
    'stale caller operation snapshot reconciles forward to authoritative SENDING step',
  );
  assert.equal(
    world.commands.length,
    commandsBefore,
    'confirming forward progress proposes zero native repair commands',
  );
  assert.equal(
    verdicts.length,
    0,
    'no withheld row_changed verdict storm emitted',
  );
  assert.equal(
    owner.withheldDispatchByOperationId.has(stalePending.operationId),
    false,
    'no withheld dispatch wait left dangling',
  );

  // Also cover the ALREADY_ACTIVE attempt carrying authoritativeOperation
  // (the real adoptAuthoritativeReservationForOperation return shape) for
  // PENDING -> CREATING forward CDC lag.
  const staleForCreating = await createPendingOperationInLedger(world, 'creating');
  const creatingUpdatedAt = staleForCreating.updatedAt + 75;
  const creatingHistory = [
    ...staleForCreating.stepsHistory,
    {
      step: WORKFLOW_STEP.SENDING,
      timestamp: staleForCreating.updatedAt + 25,
    },
    {
      step: WORKFLOW_STEP.CREATING,
      timestamp: creatingUpdatedAt,
    },
  ];
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: staleForCreating.operationId},
    data: {
      workflow_step: WORKFLOW_STEP.CREATING,
      status: ReplicaStatus.CREATING,
      updated_at: creatingUpdatedAt,
      steps_history: JSON.stringify(creatingHistory),
    },
  });
  const authoritativeCreating = await world.coordinator.getOperation(
    staleForCreating.operationId,
  );
  owner.ensureReservationForOperation = async () => ({
    outcome: RESERVATION.ALREADY_ACTIVE,
    reservationId: `res-${staleForCreating.operationId}`,
    authoritativeOperation: authoritativeCreating,
  });
  const creatingGateResult = await ensureDispatchReservationOrSkip(
    owner,
    staleForCreating,
  );
  assert.equal(
    creatingGateResult,
    null,
    'ALREADY_ACTIVE with authoritativeOperation at CREATING passes gate cleanly',
  );
  assert.equal(
    staleForCreating.workflowStep,
    WORKFLOW_STEP.CREATING,
    'stale caller snapshot reconciles forward to authoritative CREATING step',
  );
}));

test('W6 safety contrast: terminal, different-birth, and same-step-mutated ' +
  'authoritative rows remain refused by the dispatch reservation gate',
() => withRepairLedger(async (world) => {
  const owner = world.coordinator.workflowOwner;
  owner.hasStorageReservationSupport = () => true;
  owner.dispatchOperation = async () => ({success: false, skipped: true});

  // 1. Terminal authoritative row (FAILED) must NOT pass.
  const terminalOp = await createPendingOperationInLedger(world, 'terminal');
  const failedAt = terminalOp.updatedAt + 100;
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: terminalOp.operationId},
    data: {
      workflow_step: WORKFLOW_STEP.FAILED,
      status: ReplicaStatus.FAILED,
      updated_at: failedAt,
      completed_at: failedAt,
      error_message: 'authoritative failure',
    },
  });
  owner.ensureReservationForOperation = async () => ({
    outcome: RESERVATION.ALREADY_ACTIVE,
  });
  const terminalSkip = await ensureDispatchReservationOrSkip(owner, terminalOp);
  assert.ok(terminalSkip, 'terminal authoritative row must remain refused');

  // 2. Different birth (created_at changed) must NOT pass.
  const birthOp = await createPendingOperationInLedger(world, 'birth');
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: birthOp.operationId},
    data: {
      created_at: birthOp.createdAt + 1,
      workflow_step: WORKFLOW_STEP.SENDING,
      updated_at: birthOp.updatedAt + 50,
    },
  });
  const birthSkip = await ensureDispatchReservationOrSkip(owner, birthOp);
  assert.ok(birthSkip, 'changed-birth authoritative row must remain refused');

  // 3. Same-step mutation (PENDING with bumped updated_at) must NOT pass.
  const sameStepOp = await createPendingOperationInLedger(world, 'same-step');
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: sameStepOp.operationId},
    data: {
      updated_at: sameStepOp.updatedAt + 1,
    },
  });
  const sameStepSkip = await ensureDispatchReservationOrSkip(owner, sameStepOp);
  assert.ok(sameStepSkip, 'same-step mutated authoritative row must remain refused');
  assert.equal(ledgerRows(world.leader).length, 3);
}));
