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
  RETAINED_REPAIR_CUSTODY,
  RETAINED_REPAIR_DECISION_RUN,
  RETAINED_REPAIR_MODE,
  pinnedEntry,
} from '../../src/rebalancer/replica-operation-retained-repair-record.js';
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

test('W6-R2: corrupted terminal-with-null-completedAt and subject/binding/' +
  'history-mutated forward rows are rejected by ensureRetainedOperationRow ' +
  'and ensureDispatchReservationOrSkip',
() => withRepairLedger(async (world) => {
  const repo = world.coordinator.repository;
  const owner = world.coordinator.workflowOwner;
  owner.hasStorageReservationSupport = () => true;
  owner.dispatchOperation = async () => ({success: false, skipped: true});

  // 1. Partially-terminal FAILED row with completed_at = null must be refused.
  const nullCompletedFailed = await createPendingOperationInLedger(
    world, 'null-completed-failed',
  );
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: nullCompletedFailed.operationId},
    data: {
      workflow_step: WORKFLOW_STEP.FAILED,
      status: ReplicaStatus.FAILED,
      completed_at: null,
      updated_at: nullCompletedFailed.updatedAt + 20,
    },
  });
  const corruptedFailedAuth = await world.coordinator.getOperation(
    nullCompletedFailed.operationId,
  );
  owner.ensureReservationForOperation = async () => ({
    outcome: RESERVATION.ALREADY_ACTIVE,
    authoritativeOperation: corruptedFailedAuth,
  });
  const failedNullSkip = await ensureDispatchReservationOrSkip(
    owner,
    nullCompletedFailed,
  );
  assert.ok(failedNullSkip, 'FAILED row with completedAt=null must be refused');
  assert.equal(
    nullCompletedFailed.workflowStep,
    WORKFLOW_STEP.PENDING,
    'caller snapshot must not adopt corrupted FAILED/null-completedAt row',
  );

  // 2. Terminal ADD ACTIVE row with completed_at = null must be refused.
  const nullCompletedActive = await createPendingOperationInLedger(
    world, 'null-completed-active',
  );
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: nullCompletedActive.operationId},
    data: {
      workflow_step: WORKFLOW_STEP.ACTIVE,
      status: ReplicaStatus.ACTIVE,
      completed_at: null,
      updated_at: nullCompletedActive.updatedAt + 20,
    },
  });
  const activeConfirmed = await repo.ensureRetainedOperationRow(
    nullCompletedActive,
  );
  assert.equal(
    activeConfirmed,
    false,
    'terminal ADD ACTIVE row with completedAt=null must be refused',
  );

  // 3. Subject/binding/incarnation/history-mutated SENDING rows must be refused.
  const mutatedCases = [
    {
      suffix: 'mutated-entity',
      patch: {entity_id: 'other-service-id'},
    },
    {
      suffix: 'mutated-claim',
      patch: {target_claim_key: 'tampered-claim-key'},
    },
    {
      suffix: 'mutated-epoch',
      patch: {membership_publication_epoch: 999},
    },
    {
      suffix: 'mutated-incarnation',
      buildPatch: (op) => ({
        steps_history: JSON.stringify([
          {
            ...op.stepsHistory[0],
            targetNodeBootIncarnation: 99,
          },
          {step: WORKFLOW_STEP.SENDING, timestamp: op.updatedAt + 25},
        ]),
      }),
    },
    {
      suffix: 'mutated-history',
      buildPatch: () => ({
        steps_history: JSON.stringify([
          {step: WORKFLOW_STEP.PENDING, timestamp: 1, reason: 'rewritten'},
          {step: WORKFLOW_STEP.SENDING, timestamp: 2},
        ]),
      }),
    },
  ];
  for (const {suffix, patch, buildPatch} of mutatedCases) {
    const op = await createPendingOperationInLedger(world, suffix);
    const resolvedPatch = buildPatch ? buildPatch(op) : patch;
    await world.gateway.submitMutation({
      tableName: 'replica_operations',
      operation: 'update',
      whereClause: {operation_id: op.operationId},
      data: {
        workflow_step: WORKFLOW_STEP.SENDING,
        status: ReplicaStatus.PENDING,
        updated_at: op.updatedAt + 25,
        ...resolvedPatch,
      },
    });
    const authOp = await world.coordinator.getOperation(op.operationId);
    owner.ensureReservationForOperation = async () => ({
      outcome: RESERVATION.ALREADY_ACTIVE,
      authoritativeOperation: authOp,
    });
    const skipped = await ensureDispatchReservationOrSkip(owner, op);
    assert.ok(skipped, `${suffix}: mutated forward row must be refused`);
    assert.equal(
      op.workflowStep,
      WORKFLOW_STEP.PENDING,
      `${suffix}: caller snapshot must remain unmutated`,
    );
  }

  // Also test an ALREADY_ACTIVE attempt whose authoritativeOperation carries a
  // mutated targetNodeBootIncarnation even with a valid stepsHistory prefix!
  const incOp = await createPendingOperationInLedger(world, 'mutated-boot-auth');
  const incSendingAt = incOp.updatedAt + 25;
  const incHistory = [
    ...incOp.stepsHistory,
    {step: WORKFLOW_STEP.SENDING, timestamp: incSendingAt},
  ];
  owner.ensureReservationForOperation = async () => ({
    outcome: RESERVATION.ALREADY_ACTIVE,
    authoritativeOperation: {
      ...incOp,
      workflowStep: WORKFLOW_STEP.SENDING,
      status: ReplicaStatus.PENDING,
      updatedAt: incSendingAt,
      stepsHistory: incHistory,
      targetNodeBootIncarnation: 99,
    },
  });
  await ensureDispatchReservationOrSkip(owner, incOp);
  assert.equal(
    incOp.workflowStep,
    WORKFLOW_STEP.PENDING,
    'mutated targetNodeBootIncarnation on authoritativeOperation must not reconcile',
  );
}));

test('W6-R3: retained repair custody preservation, per-caller monotonic ' +
  'scoping, and recursive option forwarding',
() => withRepairLedger(async (world) => {
  const repo = world.coordinator.repository;

  // (a) Idle attempt with ENTRY.PINNED or CUSTODY.DELEGATED must NEVER be
  // deleted/replaced by resolveOrCreateRetainedRepairAttempt on mismatch.
  const pinnedOp = await createPendingOperationInLedger(world, 'pinned-custody');
  const pinnedAttempt = repo.resolveOrCreateRetainedRepairAttempt(pinnedOp);
  pinnedAttempt.entry = pinnedEntry('retained-repair:keep-entry-id', {
    copyPolicy: null,
  });
  const mismatchedPinnedOp = {...pinnedOp, updatedAt: pinnedOp.updatedAt + 10};
  const resolvedPinned = repo.resolveOrCreateRetainedRepairAttempt(
    mismatchedPinnedOp,
  );
  assert.equal(
    resolvedPinned,
    pinnedAttempt,
    'pinned idle attempt keeps single-entryId native-replay custody',
  );
  assert.equal(resolvedPinned.entry.entryId, 'retained-repair:keep-entry-id');
  repo.retainedPlacementRepairs.delete(pinnedOp.operationId);

  const delegatedOp = await createPendingOperationInLedger(
    world, 'delegated-custody',
  );
  const delegatedAttempt = repo.resolveOrCreateRetainedRepairAttempt(delegatedOp);
  delegatedAttempt.custody = {
    state: RETAINED_REPAIR_CUSTODY.DELEGATED,
    binding: {state: 'remote', nodeId: NODE.B},
    ledgerTerm: 1,
    entryId: 'retained-repair:delegated-entry-id',
  };
  const mismatchedDelegatedOp = {
    ...delegatedOp,
    updatedAt: delegatedOp.updatedAt + 10,
  };
  const resolvedDelegated = repo.resolveOrCreateRetainedRepairAttempt(
    mismatchedDelegatedOp,
  );
  assert.equal(
    resolvedDelegated,
    delegatedAttempt,
    'delegated idle attempt preserves remote custody without deletion',
  );
  repo.retainedPlacementRepairs.delete(delegatedOp.operationId);

  // (b) Overlapping strict repairRetainedOperation (false) + monotonic
  // ensureRetainedOperationRow (true) on a monotonically progressed SENDING
  // row: strict caller gets false (unmutated), monotonic caller gets true
  // (reconciled) with zero option leak onto shared attempt!
  const sharedOp = await createPendingOperationInLedger(world, 'shared-scope');
  const sharedSendingUpdatedAt = sharedOp.updatedAt + 50;
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: sharedOp.operationId},
    data: {
      workflow_step: WORKFLOW_STEP.SENDING,
      status: ReplicaStatus.PENDING,
      updated_at: sharedSendingUpdatedAt,
      steps_history: JSON.stringify([
        ...sharedOp.stepsHistory,
        {step: WORKFLOW_STEP.SENDING, timestamp: sharedSendingUpdatedAt},
      ]),
    },
  });
  const strictCopy = structuredClone(sharedOp);
  const monotonicCopy = structuredClone(sharedOp);
  const [strictAnswer, monotonicAnswer] = await Promise.all([
    repo.repairRetainedOperation(strictCopy),
    repo.ensureRetainedOperationRow(monotonicCopy),
  ]);
  assert.equal(
    strictAnswer,
    false,
    'strict caller still receives false on monotonically progressed row',
  );
  assert.equal(
    strictCopy.workflowStep,
    WORKFLOW_STEP.PENDING,
    'strict caller snapshot is never mutated by overlapping monotonic caller',
  );
  assert.equal(
    monotonicAnswer,
    true,
    'monotonic caller accepts valid forward progress without leaking to strict caller',
  );
  assert.equal(
    monotonicCopy.workflowStep,
    WORKFLOW_STEP.SENDING,
    'monotonic caller snapshot reconciles forward to SENDING',
  );

  // (c) answerRetainedRepairCaller preserves {allowMonotonicForwardProgress}
  // when joining a non-proposing CONFIRM decision and re-entering.
  const reentryOp = await createPendingOperationInLedger(world, 'reentry');
  const reentryUpdatedAt = reentryOp.updatedAt + 40;
  await world.gateway.submitMutation({
    tableName: 'replica_operations',
    operation: 'update',
    whereClause: {operation_id: reentryOp.operationId},
    data: {
      workflow_step: WORKFLOW_STEP.SENDING,
      status: ReplicaStatus.PENDING,
      updated_at: reentryUpdatedAt,
      steps_history: JSON.stringify([
        ...reentryOp.stepsHistory,
        {step: WORKFLOW_STEP.SENDING, timestamp: reentryUpdatedAt},
      ]),
    },
  });
  const reentryAttempt = repo.resolveOrCreateRetainedRepairAttempt(reentryOp);
  let resolveRunning;
  const runningPromise = new Promise((resolve) => {
    resolveRunning = resolve;
  });
  reentryAttempt.decision = {
    state: RETAINED_REPAIR_DECISION_RUN.RUNNING,
    mode: RETAINED_REPAIR_MODE.CONFIRM,
    promise: runningPromise,
  };
  const pendingReentry = repo.ensureRetainedOperationRow(reentryOp);
  // Finish the non-proposing CONFIRM without retiring the attempt so
  // answerRetainedRepairCaller re-enters repairRetainedOperation(op, options).
  reentryAttempt.decision = {state: RETAINED_REPAIR_DECISION_RUN.IDLE};
  resolveRunning(false);
  const reentryResult = await pendingReentry;
  assert.equal(
    reentryResult,
    true,
    're-entering from non-proposing CONFIRM preserves allowMonotonicForwardProgress',
  );
  assert.equal(reentryOp.workflowStep, WORKFLOW_STEP.SENDING);
}));
