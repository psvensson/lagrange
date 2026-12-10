// The target's runtime-service CREATE failure on its TARGET_EXECUTOR_OUTCOME
// hand-off to the operation's remote owner. Only the target node attaches it,
// from its own executor; the owner admits it into its executor-outcome lane
// (one classification: a deferral arms the paced transition retry, any other
// runtime CREATE failure fails the ADD with the executor's reason) only for
// its own non-terminal runtime-service ADD in CREATING that the failure names.
// Every other wake is an ordinary wake, and a received failure is never
// re-sent.
import {FIELD} from '../constants/fields.js';
import {OPERATION_WORKFLOW_OWNER_SHARED} from './operation-workflow-owner-shared.js';
import {
  buildReplicaCreateAdmissionToken,
  buildReplicaCreateAttemptToken,
} from './replica-create-admission-token.js';
import {ReplicaOperationField} from './replica-operation-constants.js';
import {
  buildTargetRuntimeRemoveDrainWakePayload,
} from './operation-workflow-runtime-drain-outcome.js';

const {
  EXECUTOR_OUTCOME_FIELD,
  EXECUTOR_OUTCOME_TYPE,
  OperationType,
  UNIFIED_SERVICE_TYPE,
  WORKFLOW_STEP,
} = OPERATION_WORKFLOW_OWNER_SHARED;

const ATTEMPT_TOKEN_FIELD = ReplicaOperationField.CREATE_ADMISSION_ATTEMPT_TOKEN;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isRuntimeServiceCreateFailure(outcome) {
  return outcome?.[EXECUTOR_OUTCOME_FIELD.OUTCOME_TYPE] ===
    EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED;
}

function isRuntimeServiceCreateDeferral(outcome) {
  return isRuntimeServiceCreateFailure(outcome) &&
    outcome[EXECUTOR_OUTCOME_FIELD.DEFER_RETRY] === true;
}

// Canonical CREATE attempt token derivation (same authority as CREATE_REPLICA
// dispatch in operation-workflow-dispatch-response-reconcile.js): returns the
// persisted attempt token when present, else derives the attempt-1 token bound
// to the operation's current workflowUpdatedAt.
function expectedCreateAttemptTokenOf(operation) {
  if (!operation || typeof operation !== 'object') return null;
  if (isNonEmptyString(operation.createAdmissionAttemptToken)) {
    return operation.createAdmissionAttemptToken;
  }
  const workflowUpdatedAt =
    operation.createAdmissionWorkflowUpdatedAt ?? operation.updatedAt;
  const admissionToken = operation.createAdmissionToken ||
    buildReplicaCreateAdmissionToken({
      operationId: operation.operationId,
      replicaId: operation.replicaId,
      targetNodeId: operation.targetNodeId,
      workflowUpdatedAt,
    });
  if (!isNonEmptyString(admissionToken)) return null;
  return buildReplicaCreateAttemptToken(
    admissionToken,
    operation.createAdmissionAttemptSeq || 1,
  );
}

/**
 * The owner wake options of a target's executor outcome: the hand-off mode,
 * and the target's own runtime CREATE failure bound to the attempt token when
 * this node is the operation's target (a received failure is never re-sent).
 * @param {Object} owner - The target's workflow owner.
 * @param {Object} operation - The operation the outcome answers.
 * @param {Object} outcome - The target executor's outcome.
 * @param {string} handoffMode - The hand-off mode of the wake.
 * @return {Object} The wake options.
 */
function buildTargetOutcomeWakeOptions(owner, operation, outcome, handoffMode) {
  const removeDrainOutcome = buildTargetRuntimeRemoveDrainWakePayload(
    owner, operation, outcome,
  );
  if (removeDrainOutcome) {
    return {handoffMode, targetRuntimeRemoveDrainOutcome: removeDrainOutcome};
  }
  if (!isRuntimeServiceCreateFailure(outcome) ||
      operation.targetNodeId !== owner.nodeId) {
    return {handoffMode};
  }
  const attemptToken = isNonEmptyString(outcome[ATTEMPT_TOKEN_FIELD]) ?
    outcome[ATTEMPT_TOKEN_FIELD] :
    null;
  return {
    handoffMode,
    targetRuntimeCreateFailure: {
      ...outcome,
      [FIELD.TARGET_NODE_ID]: owner.nodeId,
      ...(attemptToken !== null ?
        {[ATTEMPT_TOKEN_FIELD]: attemptToken} :
        {}),
    },
  };
}

/**
 * The transition retry context of an executor failure: a runtime CREATE
 * deferral also gives the armed retry its typed reason.
 * @param {Object} retryContext - The retry context.
 * @param {Object} outcome - The executor outcome.
 * @param {Error} errorLike - The outcome's failure.
 * @return {Object} The retry context.
 */
function withRuntimeCreateDeferralReason(retryContext, outcome, errorLike) {
  return isRuntimeServiceCreateDeferral(outcome) ?
    {...retryContext, deferralReason: errorLike.message} :
    retryContext;
}

function isOwnCreatingRuntimeServiceAdd(owner, operation) {
  return owner.repository.isOperationLocallyOwned(operation) &&
    !owner.repository.isOperationTerminal(operation) &&
    operation.entityType === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE &&
    operation.type === OperationType.ADD &&
    operation.workflowStep === WORKFLOW_STEP.CREATING &&
    owner.isDispatchRetryableWorkflowStep(operation);
}

function isAuthenticatedTargetDelivery(delivery, operation) {
  return Boolean(
    delivery &&
    delivery.isCurrent() === true &&
    isNonEmptyString(delivery.senderNodeId) &&
    delivery.senderNodeId === operation.targetNodeId,
  );
}

function matchesCurrentCreateAttempt(failure, operation) {
  const expectedToken = expectedCreateAttemptTokenOf(operation);
  return isNonEmptyString(expectedToken) &&
    failure[ATTEMPT_TOKEN_FIELD] === expectedToken;
}

function namesOperation(failure, operation) {
  return failure[EXECUTOR_OUTCOME_FIELD.REPLICA_ID] === operation.replicaId &&
    failure[FIELD.TARGET_NODE_ID] === operation.targetNodeId &&
    matchesCurrentCreateAttempt(failure, operation);
}

/**
 * Admit a carried target failure into the owner's executor-outcome lane.
 * Validates the existing connection-authenticated sender identity (`delivery`)
 * and current `createAdmissionAttemptToken` applicability before admission.
 * @param {Object} owner - The owner's workflow owner.
 * @param {Object} failure - The carried failure.
 * @param {string} operationId - The woken operation.
 * @param {Object|null} [delivery=null] - Connection-authority delivery capture.
 * @return {Promise<boolean>} Whether it was admitted (else: an ordinary wake).
 */
async function admitTargetRuntimeCreateFailure(owner, failure, operationId, delivery = null) {
  if (owner.isShuttingDown || !owner.isInitialized ||
      !isRuntimeServiceCreateFailure(failure) ||
      failure[EXECUTOR_OUTCOME_FIELD.OPERATION_ID] !== operationId) {
    return false;
  }
  const observation = await owner.repository.getOperationByIdVisibilityObservation(
    operationId, {allowPriorityRecoveryDeferredVisibility: true});
  const operation = observation?.operation;
  if (!operation || !isOwnCreatingRuntimeServiceAdd(owner, operation) ||
      !isAuthenticatedTargetDelivery(delivery, operation) ||
      !namesOperation(failure, operation)) {
    return false;
  }
  // The executor outcome as the target emitted it, without carried routing/attempt fields.
  owner.handleExecutorOutcome(Object.fromEntries(Object.entries(failure)
    .filter(([key]) => key !== FIELD.TARGET_NODE_ID && key !== ATTEMPT_TOKEN_FIELD)));
  return true;
}

export {
  admitTargetRuntimeCreateFailure,
  buildTargetOutcomeWakeOptions,
  expectedCreateAttemptTokenOf,
  withRuntimeCreateDeferralReason,
};
