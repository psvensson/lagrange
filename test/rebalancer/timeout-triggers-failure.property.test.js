/**
 * Property Test: Timeout Triggers Failure
 *
 * Property 7: For any operation that remains in a transitional state
 * (PENDING, SENDING, CREATING, SYNCING) longer than the configured timeout,
 * the RebalanceCoordinator SHALL transition it to FAILED status. REMOVE
 * operations already in STOPPING remain externally tracked as removing.
 *
 * Validates: Requirements 6.2
 *
 * Feature: simplified-rebalancing-architecture, Property 7: Timeout Triggers
 * Failure
 */

import {test} from '../../src/test-helpers/tap.js';
import fc from 'fast-check';
import {
  OperationType,
  ReplicaStatus,
  isTerminalStep,
} from '../../src/rebalancer/replica-status.js';
import {
  buildReplicaCreateAdmissionToken,
  buildReplicaCreateAttemptToken,
} from '../../src/rebalancer/replica-create-admission-token.js';
import {committedVoterWorld, createPlacementBoundTimeoutTestCoordinator} from
  './placement-bound-coordinator-fixture.js';
import {TIMEOUT_BUDGET_DEFAULT} from '../../src/control-plane/timeout-budget.js';

// A partition ADD is admitted by placement admission; at PENDING and SENDING it
// awaits its bootstrap authority, and its deadline is the operation budget
// from its creation (isPlacementBootstrapAwaitingAuthority), not the step
// timeout: these cases backdate the creation past that budget.
const ADMITTED_CREATE_EXPIRED_MS = TIMEOUT_BUDGET_DEFAULT.REBALANCE_OPERATION_BUDGET_MS + 100;

test('Property 7: Timeout Triggers Failure', async (t) => {
  await t.test('operation in PENDING times out and fails', async (t) => {
    const {coordinator, backdateOperationCreation, getTrackedOperation} =
      await createPlacementBoundTimeoutTestCoordinator({pendingTimeoutMs: 1});

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition',
        nodeId: 'test-node',
      });

      // Verify initial state
      t.equal(operation.workflowStep, 'PENDING', 'Initial step is PENDING');
      t.equal(operation.status, ReplicaStatus.PENDING, 'Initial status is pending');

      // Backdate the operation in the tracked store
      backdateOperationCreation(operation.operationId, ADMITTED_CREATE_EXPIRED_MS);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      // Get the updated operation from the tracked store
      const updatedOp = getTrackedOperation(operation.operationId);

      // Verify operation failed
      t.equal(updatedOp.status, ReplicaStatus.FAILED, 'Status is failed after timeout');
      t.equal(updatedOp.workflow_step, 'FAILED', 'Workflow step is FAILED');
      t.ok(updatedOp.error_message.includes('Timeout'),
        'Error message mentions timeout');
    } finally {
      await coordinator.shutdown();
    }
  });

  await t.test('operation in SENDING times out and fails', async (t) => {
    const {coordinator, backdateOperationCreation, getTrackedOperation} =
      await createPlacementBoundTimeoutTestCoordinator({pendingTimeoutMs: 1});

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition',
        nodeId: 'test-node',
      });

      // Move to SENDING
      await coordinator.updateStep(operation, 'SENDING');
      t.equal(operation.workflowStep, 'SENDING', 'Step is SENDING');

      // Backdate the operation
      backdateOperationCreation(operation.operationId, ADMITTED_CREATE_EXPIRED_MS);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      // Get the updated operation
      const updatedOp = getTrackedOperation(operation.operationId);

      // Verify operation failed
      t.equal(updatedOp.status, ReplicaStatus.FAILED, 'Status is failed after timeout');
      t.ok(updatedOp.error_message.includes('SENDING'),
        'Error message mentions SENDING step');
    } finally {
      await coordinator.shutdown();
    }
  });

  await t.test('operation in CREATING times out and fails', async (t) => {
    const {coordinator, backdateOperation, getTrackedOperation} =
      await createPlacementBoundTimeoutTestCoordinator({creatingTimeoutMs: 1});

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition',
        nodeId: 'test-node',
      });

      // Move to SENDING, grant target create admission, then move to CREATING
      await coordinator.updateStep(operation, 'SENDING');
      const admissionToken = buildReplicaCreateAdmissionToken(operation);
      const attemptToken = buildReplicaCreateAttemptToken(admissionToken, 1);
      Object.assign(operation, {
        createAdmissionState: 'ADMITTED',
        createAdmissionToken: admissionToken,
        createAdmissionReplicaCreatedAt: operation.updatedAt,
        createAdmissionAttemptToken: attemptToken,
        createAdmissionAttemptSeq: 1,
        createAdmissionWorkflowUpdatedAt: operation.updatedAt,
        createAdmissionOwnerIncarnation: 1,
      });
      const tracked = getTrackedOperation(operation.operationId);
      if (tracked) {
        Object.assign(tracked, {
          create_admission_state: 'ADMITTED',
          create_admission_token: admissionToken,
          create_admission_replica_created_at: operation.updatedAt,
          create_admission_attempt_token: attemptToken,
          create_admission_attempt_seq: 1,
          create_admission_workflow_updated_at: operation.updatedAt,
          create_admission_owner_incarnation: 1,
        });
      }
      await coordinator.updateStep(operation, 'CREATING');
      t.equal(operation.workflowStep, 'CREATING', 'Step is CREATING');

      // Backdate the operation
      backdateOperation(operation.operationId, 100);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      // Get the updated operation
      const updatedOp = getTrackedOperation(operation.operationId);

      // Verify operation failed
      t.equal(updatedOp.status, ReplicaStatus.FAILED, 'Status is failed after timeout');
      t.ok(updatedOp.error_message.includes('CREATING'),
        'Error message mentions CREATING step');
    } finally {
      await coordinator.shutdown();
    }
  });

  await t.test('operation in SYNCING times out and fails', async (t) => {
    const {coordinator, backdateOperation, getTrackedOperation} =
      await createPlacementBoundTimeoutTestCoordinator({syncingTimeoutMs: 1});

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition',
        nodeId: 'test-node',
      });

      // Move to SYNCING
      await coordinator.updateStep(operation, 'SYNCING');
      t.equal(operation.workflowStep, 'SYNCING', 'Step is SYNCING');

      // Backdate the operation
      backdateOperation(operation.operationId, 100);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      // Get the updated operation
      const updatedOp = getTrackedOperation(operation.operationId);

      // Verify operation failed
      t.equal(updatedOp.status, ReplicaStatus.FAILED, 'Status is failed after timeout');
      t.ok(updatedOp.error_message.includes('SYNCING'),
        'Error message mentions SYNCING step');
    } finally {
      await coordinator.shutdown();
    }
  });

  function removalWorld(status) {
    const world = committedVoterWorld({partitionId: 'test-partition',
      replicaId: 'test-replica', nodeId: 'test-node', status});
    return {services: world.services, readinessFixture: {readNodeRows: () => world.nodes}};
  }

  async function checkStoppingRemoval(status) {
    const {coordinator, setOperationUpdatedAt, getTrackedOperation} =
      await createPlacementBoundTimeoutTestCoordinator({
        removingTimeoutMs: 1,
        // The removed replica as production holds it: its registered SERVICES
        // row (at the case's status) and its node's committed row, which
        // scope the REMOVE's admission.
        ...removalWorld(status),
      });

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.REMOVE,
        partitionId: 'test-partition',
        nodeId: 'test-node',
        replicaId: 'test-replica',
      });
      await coordinator.updateStep(operation, 'STOPPING');
      // Rebase the step entry as well as the row timestamp so the owner
      // checks a genuinely expired STOPPING step.
      const stepBeforeCheck = operation.workflowStep;
      setOperationUpdatedAt(operation.operationId, Date.now() - 100);
      await coordinator.checkTimeouts();
      return {stepBeforeCheck,
        durable: structuredClone(getTrackedOperation(operation.operationId))};
    } finally {
      await coordinator.shutdown();
    }
  }

  await t.test('operation in STOPPING remains removing during timeout checks', async (t) => {
    const {stepBeforeCheck, durable} = await checkStoppingRemoval(ReplicaStatus.REMOVING);
    t.equal(stepBeforeCheck, 'STOPPING', 'Step is STOPPING');
    t.equal(durable.status, ReplicaStatus.REMOVING,
      'Status remains removing while waiting on external removal');
    t.equal(durable.workflow_step, 'STOPPING', 'Workflow step remains STOPPING');
    t.equal(durable.error_message, null, 'No timeout error is recorded for STOPPING REMOVE');
  });

  await t.test('acknowledged redrive without observed removal cannot suppress timeout', async (t) => {
    const {durable} = await checkStoppingRemoval(ReplicaStatus.ACTIVE);
    t.equal(durable.status, ReplicaStatus.FAILED, 'the expired removal failed');
    t.match(durable.error_message, /Timeout in STOPPING/u,
      'the failure comes from the normal STOPPING deadline');
  });

  await t.test('completed operation does not timeout', async (t) => {
    const {coordinator, backdateOperation, getTrackedOperation} =
      await createPlacementBoundTimeoutTestCoordinator({pendingTimeoutMs: 1});

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition',
        nodeId: 'test-node',
      });

      // Complete the operation
      await coordinator.completeOperation(operation);
      t.equal(operation.workflowStep, 'ACTIVE', 'Step is ACTIVE');

      // Backdate the operation
      backdateOperation(operation.operationId, 100);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      // Get the operation
      const updatedOp = getTrackedOperation(operation.operationId);

      // Verify operation is still completed (not failed)
      t.equal(updatedOp.status, ReplicaStatus.ACTIVE,
        'Status is still active after timeout check');
      t.equal(updatedOp.workflow_step, 'ACTIVE',
        'Workflow step is still ACTIVE');
    } finally {
      await coordinator.shutdown();
    }
  });

  await t.test('failed operation does not timeout again', async (t) => {
    const {coordinator, backdateOperation, getTrackedOperation} =
      await createPlacementBoundTimeoutTestCoordinator({pendingTimeoutMs: 1});

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition',
        nodeId: 'test-node',
      });

      // Fail the operation
      await coordinator.failOperation(operation, 'Initial failure');
      const initialOp = getTrackedOperation(operation.operationId);
      const initialErrorMessage = initialOp.error_message;

      // Backdate the operation
      backdateOperation(operation.operationId, 100);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      // Get the operation
      const updatedOp = getTrackedOperation(operation.operationId);

      // Verify error message hasn't changed
      t.equal(updatedOp.error_message, initialErrorMessage,
        'Error message unchanged after timeout check');
    } finally {
      await coordinator.shutdown();
    }
  });

  await t.test('timeout increments statistics', async (t) => {
    const {coordinator, backdateOperationCreation} =
      await createPlacementBoundTimeoutTestCoordinator({pendingTimeoutMs: 1});

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition',
        nodeId: 'test-node',
      });

      const initialStats = await coordinator.getStats();
      t.equal(initialStats.operationsTimedOut, 0, 'Initial timeout count is 0');

      // Backdate the operation
      backdateOperationCreation(operation.operationId, ADMITTED_CREATE_EXPIRED_MS);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      const afterStats = await coordinator.getStats();
      t.equal(afterStats.operationsTimedOut, 1, 'Timeout count is 1 after timeout');
    } finally {
      await coordinator.shutdown();
    }
  });

  await t.test('multiple operations can timeout in same check', async (t) => {
    const {coordinator, backdateOperationCreation, getTrackedOperation, trackedOperations} =
      await createPlacementBoundTimeoutTestCoordinator({pendingTimeoutMs: 1});

    try {
      const op1 = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition-1',
        nodeId: 'test-node-1',
      });

      const op2 = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition-2',
        nodeId: 'test-node-2',
      });

      // Verify both operations were created
      t.equal(trackedOperations.size, 2, 'Two operations tracked');

      // Backdate both operations
      backdateOperationCreation(op1.operationId, ADMITTED_CREATE_EXPIRED_MS);
      backdateOperationCreation(op2.operationId, ADMITTED_CREATE_EXPIRED_MS);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      // Get the updated operations
      const updatedOp1 = getTrackedOperation(op1.operationId);
      const updatedOp2 = getTrackedOperation(op2.operationId);

      // Verify both operations failed
      t.equal(updatedOp1.status, ReplicaStatus.FAILED, 'Op1 status is failed');
      t.equal(updatedOp2.status, ReplicaStatus.FAILED, 'Op2 status is failed');

      const stats = await coordinator.getStats();
      t.equal(stats.operationsTimedOut, 2, 'Two operations timed out');
    } finally {
      await coordinator.shutdown();
    }
  });

  await t.test('operation within timeout does not fail', async (t) => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          partitionId: fc.uuid(),
          nodeId: fc.uuid(),
        }),
        async (move) => {
          const {coordinator, getTrackedOperation} =
            await createPlacementBoundTimeoutTestCoordinator({pendingTimeoutMs: 10000});

          try {
            const operation = await coordinator.createOperation({
              type: OperationType.ADD,
              ...move,
            });

            // Don't backdate - operation is fresh
            // Trigger timeout check
            await coordinator.checkTimeouts();

            // Get the operation
            const updatedOp = getTrackedOperation(operation.operationId);

            // Operation should still be pending
            return updatedOp.status === ReplicaStatus.PENDING &&
              !isTerminalStep(operation.type, updatedOp.workflow_step);
          } finally {
            await coordinator.shutdown();
          }
        },
      ),
      {numRuns: 10},
    );

    t.pass('Operations within timeout do not fail');
  });

  await t.test('operationFailed event is emitted on timeout', async (t) => {
    const {coordinator, backdateOperationCreation} =
      await createPlacementBoundTimeoutTestCoordinator({pendingTimeoutMs: 1});
    let failedEvent = null;

    coordinator.on('operationFailed', (event) => {
      failedEvent = event;
    });

    try {
      const operation = await coordinator.createOperation({
        type: OperationType.ADD,
        partitionId: 'test-partition',
        nodeId: 'test-node',
      });

      // Backdate the operation
      backdateOperationCreation(operation.operationId, ADMITTED_CREATE_EXPIRED_MS);

      // Trigger timeout check
      await coordinator.checkTimeouts();

      // Verify event was emitted
      t.ok(failedEvent !== null, 'operationFailed event was emitted');
      t.equal(failedEvent.operation.operationId, operation.operationId,
        'Event contains correct operation');
      t.ok(failedEvent.errorMessage.includes('Timeout'),
        'Event error message mentions timeout');
    } finally {
      await coordinator.shutdown();
    }
  });
});
