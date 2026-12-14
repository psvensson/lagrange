/**
 * Measured RED -> GREEN witness for Bug A:
 * OperationWorkflowRecoveryDrain must NOT treat ReplicaStatus.FAILED as
 * REMOVAL_CONFIRMED. A SERVICES row with status='failed' still exists in
 * SERVICES, on disk, and potentially in Raft confState.voters; mapping
 * FAILED -> REMOVAL_CONFIRMED caused REMOVE and REPLACE operations targeting
 * failed replicas to complete without removing them (infinite REMOVE loop).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {
  OperationWorkflowRecoveryDrain,
} from '../../src/rebalancer/operation-workflow-recovery-drain.js';
import {
  OPERATION_WORKFLOW_OWNER_SEGMENT_7_STAGE_SHARED as SHARED,
} from '../../src/rebalancer/operation-workflow-recovery-reconcile-shared.js';

const {
  OPERATION_LIFECYCLE_ACTION,
  PRIORITY_RECOVERY_COMPLETION_STATE,
  PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE,
  STOPPING_REPLICA_OBSERVATION_STATE,
  WORKFLOW_STEP,
} = SHARED;

const PARTITION_ID = 'sql_transaction_participants-p1';
const SOURCE_REPLICA_ID = 'replace-replica-49bd9c9d';
const TARGET_REPLICA_ID = 'replace-replica-a0bc88ac';
const OWNER_NODE_ID = 'node-owner';
const SOURCE_NODE_ID = 'node-source';
const TARGET_NODE_ID = 'node-target';

function createDrainOwner(sourceObservation) {
  const owner = Object.create(OperationWorkflowRecoveryDrain.prototype);
  owner.nodeId = OWNER_NODE_ID;
  owner.logger = {debug() {}, info() {}, warn() {}, error() {}};
  owner.repository = {
    isOperationLocallyOwned: () => true,
    resolveOperationOwnerNodeId: () => OWNER_NODE_ID,
    getReplaceSourceReplicaId: (op) => op.sourceReplicaId ?? null,
    getActualReplicaObservation: async () => sourceObservation,
  };
  owner.isPriorityRecoveryOperationDrainCandidate = () => true;
  owner.readAvailablePriorityRecoveryPlanningSnapshot = async () => ({available: true});
  owner.buildPriorityRecoveryAssessmentContextForOperation = () => ({
    completion: {state: PRIORITY_RECOVERY_COMPLETION_STATE.CONVERGED},
    decisionSnapshot: {blockerReasons: []},
    effectiveEligibleNodeIds: [OWNER_NODE_ID, TARGET_NODE_ID],
  });
  owner.buildPriorityRecoveryCompletionForOperation = () => ({
    state: PRIORITY_RECOVERY_COMPLETION_STATE.CONVERGED,
  });
  owner.isPreSyncStep = (step) =>
    step === WORKFLOW_STEP.PENDING ||
    step === WORKFLOW_STEP.SENDING ||
    step === WORKFLOW_STEP.CREATING;
  owner.resolvePriorityRecoveryPreSyncReplaceDrainSourceState = async () => 'no_override';
  owner.observeStoppingReplicaProgress = async () => sourceObservation;
  owner.buildPriorityRecoveryOperationDrainReleaseEvidence = () => ({
    targetHealthy: true,
    stepStale: false,
    dispatchParked: false,
  });
  owner.resolvePriorityRecoveryOperationDrainSnapshotState = async ({
    completionState,
    sourceSnapshot,
  }) => {
    const resolved = OperationWorkflowRecoveryDrain.prototype
      .resolvePriorityRecoveryOperationDrainSnapshotState;
    if (typeof resolved === 'function') {
      return resolved.call(owner, {
        operation: {workflowStep: WORKFLOW_STEP.STOPPING},
        completion: {state: completionState},
        completionState,
        sourceSnapshot,
        releaseEvidence: {targetHealthy: true, stepStale: false, dispatchParked: false},
        supersededTargetState: null,
      });
    }
    return null;
  };
  return owner;
}

function makeFailedObservation() {
  return Object.freeze({
    state: STOPPING_REPLICA_OBSERVATION_STATE.OBSERVED,
    lifecycleStatus: ReplicaStatus.FAILED,
  });
}

test('REMOVE targeting a SERVICES status=failed replica maps to REMOVAL_REQUIRED ' +
  'and never emits COMPLETE_PRIORITY_RECOVERY_DRAIN', async () => {
  const failedObservation = makeFailedObservation();
  const owner = createDrainOwner(failedObservation);
  // Restore real resolvePriorityRecoveryOperationDrainSnapshotState so full
  // drain snapshot resolution executes production logic.
  delete owner.resolvePriorityRecoveryOperationDrainSnapshotState;
  owner.isPriorityRecoveryOperationStepStale = () => false;
  owner.readLocalOperationDispatchParkEvidence = () => null;
  owner.hasLocalOperationDispatchParkEvidence = () => false;
  owner.isOperationWaitingForIncumbent = () => false;
  owner.readPriorityRecoveryOperationDispatchParkEvidence = () => ({state: 'absent'});

  for (const workflowStep of [
    WORKFLOW_STEP.PENDING,
    WORKFLOW_STEP.SENDING,
    WORKFLOW_STEP.STOPPING,
  ]) {
    const removeOp = {
      operationId: `pl-${PARTITION_ID}-${workflowStep}`,
      type: OperationType.REMOVE,
      partitionId: PARTITION_ID,
      replicaId: SOURCE_REPLICA_ID,
      targetNodeId: SOURCE_NODE_ID,
      workflowStep,
    };
    const sourceState = owner.resolvePriorityRecoveryOperationDrainSourceState(
      failedObservation,
      removeOp,
    );
    assert.equal(
      sourceState,
      PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.REMOVAL_REQUIRED,
      `REMOVE at ${workflowStep} with failed source must require removal (not confirm removal)`,
    );

    const snapshot = await owner.buildPriorityRecoveryOperationDrainSnapshot(removeOp);
    assert.equal(
      snapshot.sourceState,
      PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.REMOVAL_REQUIRED,
    );
    assert.notEqual(
      snapshot.action,
      OPERATION_LIFECYCLE_ACTION.COMPLETE_PRIORITY_RECOVERY_DRAIN,
      `REMOVE at ${workflowStep} with status=failed must NEVER complete without removing replica`,
    );
  }
});

test('REPLACE targeting a SERVICES status=failed source maps to REMOVAL_REQUIRED ' +
  'and never emits COMPLETE_PRIORITY_RECOVERY_DRAIN until source is REMOVED or ' +
  'ABSENT after STOPPING', async () => {
  const failedObservation = makeFailedObservation();
  const owner = createDrainOwner(failedObservation);
  delete owner.resolvePriorityRecoveryOperationDrainSnapshotState;
  owner.isPriorityRecoveryOperationStepStale = () => false;
  owner.readPriorityRecoveryOperationDispatchParkEvidence = () => ({state: 'absent'});

  for (const workflowStep of [
    WORKFLOW_STEP.PENDING,
    WORKFLOW_STEP.SYNCING,
    WORKFLOW_STEP.ACTIVE,
    WORKFLOW_STEP.STOPPING,
  ]) {
    const replaceOp = {
      operationId: `pl-replace-${workflowStep}`,
      type: OperationType.REPLACE,
      partitionId: PARTITION_ID,
      replicaId: TARGET_REPLICA_ID,
      sourceReplicaId: SOURCE_REPLICA_ID,
      sourceNodeId: SOURCE_NODE_ID,
      targetNodeId: TARGET_NODE_ID,
      workflowStep,
    };
    const sourceState = owner.resolvePriorityRecoveryOperationDrainSourceState(
      failedObservation,
      replaceOp,
    );
    assert.equal(
      sourceState,
      PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.REMOVAL_REQUIRED,
      `REPLACE at ${workflowStep} with failed source must require removal`,
    );

    const snapshot = await owner.buildPriorityRecoveryOperationDrainSnapshot(replaceOp);
    assert.equal(
      snapshot.sourceState,
      PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.REMOVAL_REQUIRED,
    );
    assert.notEqual(
      snapshot.action,
      OPERATION_LIFECYCLE_ACTION.COMPLETE_PRIORITY_RECOVERY_DRAIN,
      `REPLACE at ${workflowStep} with status=failed source must NEVER complete prematurely`,
    );
  }
});

test('positive controls: REMOVED, ABSENT@STOPPING, pre-STOPPING ABSENT, REMOVING, ' +
  'ACTIVE, and UNAVAILABLE retain exact canonical drain source states', () => {
  const owner = Object.create(OperationWorkflowRecoveryDrain.prototype);

  assert.equal(
    owner.resolvePriorityRecoveryOperationDrainSourceState(
      {state: STOPPING_REPLICA_OBSERVATION_STATE.OBSERVED, lifecycleStatus: ReplicaStatus.REMOVED},
      {type: OperationType.REMOVE, workflowStep: WORKFLOW_STEP.STOPPING},
    ),
    PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.REMOVAL_CONFIRMED,
    'status=removed confirms removal',
  );
  assert.equal(
    owner.resolvePriorityRecoveryOperationDrainSourceState(
      {state: STOPPING_REPLICA_OBSERVATION_STATE.ABSENT, lifecycleStatus: null},
      {type: OperationType.REMOVE, workflowStep: WORKFLOW_STEP.STOPPING},
    ),
    PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.REMOVAL_CONFIRMED,
    'ABSENT at STOPPING confirms removal',
  );
  for (const preStoppingStep of [
    WORKFLOW_STEP.PENDING,
    WORKFLOW_STEP.SENDING,
    WORKFLOW_STEP.SYNCING,
    WORKFLOW_STEP.ACTIVE,
  ]) {
    assert.equal(
      owner.resolvePriorityRecoveryOperationDrainSourceState(
        {state: STOPPING_REPLICA_OBSERVATION_STATE.ABSENT, lifecycleStatus: null},
        {type: OperationType.REPLACE, workflowStep: preStoppingStep},
      ),
      PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.EVIDENCE_UNAVAILABLE,
      `ABSENT at ${preStoppingStep} before STOPPING stays EVIDENCE_UNAVAILABLE`,
    );
  }
  assert.equal(
    owner.resolvePriorityRecoveryOperationDrainSourceState(
      {state: STOPPING_REPLICA_OBSERVATION_STATE.OBSERVED, lifecycleStatus: ReplicaStatus.REMOVING},
      {type: OperationType.REMOVE, workflowStep: WORKFLOW_STEP.STOPPING},
    ),
    PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.REMOVAL_IN_FLIGHT,
    'status=removing maps to REMOVAL_IN_FLIGHT',
  );
  assert.equal(
    owner.resolvePriorityRecoveryOperationDrainSourceState(
      {state: STOPPING_REPLICA_OBSERVATION_STATE.OBSERVED, lifecycleStatus: ReplicaStatus.ACTIVE},
      {type: OperationType.REMOVE, workflowStep: WORKFLOW_STEP.PENDING},
    ),
    PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.REMOVAL_REQUIRED,
    'status=active maps to REMOVAL_REQUIRED',
  );
  assert.equal(
    owner.resolvePriorityRecoveryOperationDrainSourceState(
      {state: STOPPING_REPLICA_OBSERVATION_STATE.UNAVAILABLE, lifecycleStatus: null},
      {type: OperationType.REMOVE, workflowStep: WORKFLOW_STEP.STOPPING},
    ),
    PRIORITY_RECOVERY_OPERATION_DRAIN_SOURCE_STATE.EVIDENCE_UNAVAILABLE,
    'UNAVAILABLE maps to EVIDENCE_UNAVAILABLE',
  );
});
