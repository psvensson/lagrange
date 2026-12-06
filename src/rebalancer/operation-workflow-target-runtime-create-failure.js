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

const {
  EXECUTOR_OUTCOME_FIELD,
  EXECUTOR_OUTCOME_TYPE,
  OperationType,
  UNIFIED_SERVICE_TYPE,
  WORKFLOW_STEP,
} = OPERATION_WORKFLOW_OWNER_SHARED;

function isRuntimeServiceCreateFailure(outcome) {
  return outcome?.[EXECUTOR_OUTCOME_FIELD.OUTCOME_TYPE] ===
    EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_CREATE_FAILED;
}

function isRuntimeServiceCreateDeferral(outcome) {
  return isRuntimeServiceCreateFailure(outcome) &&
    outcome[EXECUTOR_OUTCOME_FIELD.DEFER_RETRY] === true;
}

/**
 * The owner wake options of a target's executor outcome: the hand-off mode,
 * and the target's own runtime CREATE failure when this node is the
 * operation's target (a received failure is never re-sent).
 * @param {Object} owner - The target's workflow owner.
 * @param {Object} operation - The operation the outcome answers.
 * @param {Object} outcome - The target executor's outcome.
 * @param {string} handoffMode - The hand-off mode of the wake.
 * @return {Object} The wake options.
 */
function buildTargetOutcomeWakeOptions(owner, operation, outcome, handoffMode) {
  return isRuntimeServiceCreateFailure(outcome) &&
    operation.targetNodeId === owner.nodeId ?
    {handoffMode, targetRuntimeCreateFailure:
      {...outcome, [FIELD.TARGET_NODE_ID]: owner.nodeId}} :
    {handoffMode};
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

function namesOperation(failure, operation) {
  return failure[EXECUTOR_OUTCOME_FIELD.REPLICA_ID] === operation.replicaId &&
    failure[FIELD.TARGET_NODE_ID] === operation.targetNodeId;
}

/**
 * Admit a carried target failure into the owner's executor-outcome lane.
 * @param {Object} owner - The owner's workflow owner.
 * @param {Object} failure - The carried failure.
 * @param {string} operationId - The woken operation.
 * @return {Promise<boolean>} Whether it was admitted (else: an ordinary wake).
 */
async function admitTargetRuntimeCreateFailure(owner, failure, operationId) {
  if (owner.isShuttingDown || !owner.isInitialized ||
      !isRuntimeServiceCreateFailure(failure) ||
      failure[EXECUTOR_OUTCOME_FIELD.OPERATION_ID] !== operationId) {
    return false;
  }
  const observation = await owner.repository.getOperationByIdVisibilityObservation(
    operationId, {allowPriorityRecoveryDeferredVisibility: true});
  const operation = observation?.operation;
  if (!operation || !isOwnCreatingRuntimeServiceAdd(owner, operation) ||
      !namesOperation(failure, operation)) {
    return false;
  }
  // The executor outcome as the target emitted it, without the carried node id.
  owner.handleExecutorOutcome(Object.fromEntries(Object.entries(failure)
    .filter(([key]) => key !== FIELD.TARGET_NODE_ID)));
  return true;
}

export {
  admitTargetRuntimeCreateFailure,
  buildTargetOutcomeWakeOptions,
  withRuntimeCreateDeferralReason,
};
