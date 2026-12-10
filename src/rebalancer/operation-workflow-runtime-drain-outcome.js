/**
 * Canonical attribution & authenticated remote-owner handoff for interrupted
 * runtime-service replica drains (`timed_out` / `forced` / `aborted` with
 * `remainingInFlight > 0`).
 *
 * Physical invariant: once the runtime stopped the incumbent replica and
 * deleted its `SERVICES` row, the replica operation MUST terminate `REMOVED`
 * (never spin retrying a stopped replica), while preserving explicit non-null
 * `error_message`, explicit `steps_history` drain-timeout reason + summary,
 * explicit coordinator stats, and explicit terminal event attribution across
 * BOTH local-owner and remote-owner operations.
 *
 * @module rebalancer/operation-workflow-runtime-drain-outcome
 */

import {FIELD} from '../constants/fields.js';
import {UNIFIED_SERVICE_TYPE, WORKFLOW_STEP} from '../constants/index.js';
import {CELL_DRAIN_OUTCOME} from '../runtime/wasi-component-cell-drain.js';
import {
  EXECUTOR_OUTCOME_FIELD,
  EXECUTOR_OUTCOME_TYPE,
} from './executor-outcome-constants.js';
import {
  OPERATION_TRANSITION_REASON,
  REBALANCE_COORDINATOR_LOG_MSG,
} from './rebalancer-constants.js';
import {OperationType} from './replica-status.js';

const INTERRUPTED_DRAIN_OUTCOMES = Object.freeze(new Set([
  CELL_DRAIN_OUTCOME.ABORTED,
  CELL_DRAIN_OUTCOME.FORCED,
  CELL_DRAIN_OUTCOME.TIMED_OUT,
]));

const TARGET_REMOVE_DRAIN_WAKE_STEPS = Object.freeze(new Set([
  WORKFLOW_STEP.SENDING,
  WORKFLOW_STEP.ACTIVE,
  WORKFLOW_STEP.STOPPING,
]));

const DRAIN_OUTCOME_FIELDS = Object.freeze([
  'boundMs',
  'elapsedMs',
  'outcome',
  'remainingInFlight',
]);

const ABSENT_DRAIN_SUMMARY = Object.freeze({present: false});

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function parseDrainSummary(drainOutcome) {
  if (!drainOutcome || typeof drainOutcome !== 'object') {
    return ABSENT_DRAIN_SUMMARY;
  }
  const {boundMs, elapsedMs, outcome, remainingInFlight} = drainOutcome;
  if (!isNonEmptyString(outcome) ||
      !Number.isFinite(boundMs) ||
      !Number.isFinite(elapsedMs) ||
      !Number.isFinite(remainingInFlight)) {
    return ABSENT_DRAIN_SUMMARY;
  }
  return Object.freeze({
    present: true,
    summary: Object.freeze({boundMs, elapsedMs, outcome, remainingInFlight}),
  });
}

function isInterruptedDrainSummary(summary) {
  return summary.remainingInFlight > 0 &&
    INTERRUPTED_DRAIN_OUTCOMES.has(summary.outcome);
}

function isInterruptedRuntimeDrainOutcome(drainOutcome) {
  const parsed = parseDrainSummary(drainOutcome);
  return parsed.present && isInterruptedDrainSummary(parsed.summary);
}

function sameExecutorOutcomeFieldValue(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  return DRAIN_OUTCOME_FIELDS.every((key) => left[key] === right[key]);
}

function formatInterruptedRuntimeDrainError(summary) {
  const {boundMs, elapsedMs, outcome, remainingInFlight} = summary;
  return `runtime_drain_${outcome}: replica stopped with ${remainingInFlight} ` +
    `in-flight invocation(s) after ${elapsedMs}ms (bound=${boundMs}ms, outcome_uncertain)`;
}

function buildInterruptedDrainCompletionAttributes(drainOutcome) {
  const parsed = parseDrainSummary(drainOutcome);
  if (!parsed.present || !isInterruptedDrainSummary(parsed.summary)) return null;
  return Object.freeze({
    errorMessage: formatInterruptedRuntimeDrainError(parsed.summary),
    stepDrainOutcome: parsed.summary,
    transitionReason: OPERATION_TRANSITION_REASON.DRAIN_TIMED_OUT_FORCED_REMOVAL,
  });
}

function extractInterruptedDrainOutcomeFromOperation(operation) {
  const lastStep = Array.isArray(operation?.stepsHistory) ?
    operation.stepsHistory.at(-1) : null;
  const parsed = parseDrainSummary(lastStep?.drainOutcome);
  return parsed.present && isInterruptedDrainSummary(parsed.summary) ?
    parsed.summary : null;
}

function buildTerminalOperationEventPayload(operation) {
  if (operation?.workflowStep === WORKFLOW_STEP.FAILED) {
    return {operation, errorMessage: operation.errorMessage};
  }
  const drainOutcome = extractInterruptedDrainOutcomeFromOperation(operation);
  if (drainOutcome !== null) {
    return {
      operation,
      drainTimedOut: true,
      drainOutcome,
      errorMessage: operation.errorMessage,
    };
  }
  return {operation};
}

function buildOutcomeRoutedEventPayload(operationId, outcomeType, action, outcome) {
  const drainOutcome = outcome?.[EXECUTOR_OUTCOME_FIELD.DRAIN_OUTCOME];
  return {
    operationId,
    outcomeType,
    action,
    ...(isInterruptedRuntimeDrainOutcome(drainOutcome) ?
      {drainTimedOut: true, drainOutcome} : {}),
  };
}

function buildStopResponseCompletionOptions(response) {
  return response?.drainOutcome ? {drainOutcome: response.drainOutcome} : undefined;
}

function resolveRuntimeRemoveExecutorNodeId(operation) {
  return operation?.type === OperationType.REPLACE ?
    operation.sourceNodeId :
    operation?.targetNodeId;
}

function resolveRuntimeRemoveReplicaId(owner, operation) {
  return operation?.type === OperationType.REPLACE ?
    owner.repository.getReplaceSourceReplicaId(operation) :
    operation?.replicaId;
}

function isRuntimeRemoveDrainOperationEligible(operation) {
  return operation?.entityType === UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE &&
    (operation?.type === OperationType.REMOVE ||
      operation?.type === OperationType.REPLACE) &&
    TARGET_REMOVE_DRAIN_WAKE_STEPS.has(operation?.workflowStep);
}

function isRuntimeRemoveDrainOutcomeWakeEligible(operation, outcome) {
  return outcome?.[EXECUTOR_OUTCOME_FIELD.OUTCOME_TYPE] ===
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED &&
    outcome?.[EXECUTOR_OUTCOME_FIELD.WORKFLOW_STEP] === WORKFLOW_STEP.REMOVED &&
    isRuntimeRemoveDrainOperationEligible(operation) &&
    isInterruptedRuntimeDrainOutcome(outcome?.[EXECUTOR_OUTCOME_FIELD.DRAIN_OUTCOME]);
}

function buildTargetRuntimeRemoveDrainWakePayload(owner, operation, outcome) {
  if (!isRuntimeRemoveDrainOutcomeWakeEligible(operation, outcome)) return null;
  const executorNodeId = resolveRuntimeRemoveExecutorNodeId(operation);
  if (!isNonEmptyString(executorNodeId) || executorNodeId !== owner.nodeId) {
    return null;
  }
  const parsed = parseDrainSummary(outcome[EXECUTOR_OUTCOME_FIELD.DRAIN_OUTCOME]);
  return {
    ...outcome,
    [EXECUTOR_OUTCOME_FIELD.DRAIN_OUTCOME]: parsed.summary,
    [FIELD.SOURCE_NODE_ID]: owner.nodeId,
  };
}

function isAuthenticatedExecutorDelivery(delivery, expectedNodeId) {
  return Boolean(
    delivery &&
    delivery.isCurrent() === true &&
    isNonEmptyString(delivery.senderNodeId) &&
    delivery.senderNodeId === expectedNodeId,
  );
}

function matchesRemoveDrainPayload(owner, payload, operation) {
  const executorNodeId = resolveRuntimeRemoveExecutorNodeId(operation);
  const replicaId = resolveRuntimeRemoveReplicaId(owner, operation);
  return payload[FIELD.SOURCE_NODE_ID] === executorNodeId &&
    payload[EXECUTOR_OUTCOME_FIELD.REPLICA_ID] === replicaId;
}

function isValidRemoveDrainWakePayload(payload, operationId) {
  return payload?.[EXECUTOR_OUTCOME_FIELD.OPERATION_ID] === operationId &&
    payload?.[EXECUTOR_OUTCOME_FIELD.OUTCOME_TYPE] ===
      EXECUTOR_OUTCOME_TYPE.RUNTIME_SERVICE_REMOVE_COMPLETED &&
    payload?.[EXECUTOR_OUTCOME_FIELD.WORKFLOW_STEP] === WORKFLOW_STEP.REMOVED;
}

function isEligibleLocalRemoveDrainOperation(owner, operation) {
  return Boolean(
    operation &&
    owner.repository.isOperationLocallyOwned(operation) &&
    !owner.repository.isOperationTerminal(operation) &&
    isRuntimeRemoveDrainOperationEligible(operation),
  );
}

function retainDrainSummary(owner, operationId, summary) {
  if (!owner.retainedRuntimeRemoveDrainOutcomeByOperationId) {
    owner.retainedRuntimeRemoveDrainOutcomeByOperationId = new Map();
  }
  owner.retainedRuntimeRemoveDrainOutcomeByOperationId.set(operationId, summary);
}

/**
 * Admit an authenticated executor's interrupted runtime-remove drain outcome
 * into the remote owner's executor-outcome lane and retain it for the
 * operation's terminal completion transition.
 * @param {Object} owner - Owner's workflow owner.
 * @param {Object} payload - Carried targetRuntimeRemoveDrainOutcome payload.
 * @param {string} operationId - Woken operation identifier.
 * @param {Object|null} [delivery=null] - Connection-authority delivery capture.
 * @return {Promise<boolean>} True if admitted, false for ordinary wake handling.
 */
async function admitTargetRuntimeRemoveDrainOutcome(
  owner,
  payload,
  operationId,
  delivery = null,
) {
  if (owner.isShuttingDown || !owner.isInitialized ||
      !isValidRemoveDrainWakePayload(payload, operationId)) {
    return false;
  }
  const parsed = parseDrainSummary(payload[EXECUTOR_OUTCOME_FIELD.DRAIN_OUTCOME]);
  if (!parsed.present || !isInterruptedDrainSummary(parsed.summary)) return false;
  const observation = await owner.repository.getOperationByIdVisibilityObservation(
    operationId, {allowPriorityRecoveryDeferredVisibility: true},
  );
  const operation = observation?.operation;
  if (!isEligibleLocalRemoveDrainOperation(owner, operation)) return false;
  const executorNodeId = resolveRuntimeRemoveExecutorNodeId(operation);
  if (!isAuthenticatedExecutorDelivery(delivery, executorNodeId) ||
      !matchesRemoveDrainPayload(owner, payload, operation)) {
    return false;
  }
  retainDrainSummary(owner, operationId, parsed.summary);
  const cleanedOutcome = Object.fromEntries(
    Object.entries(payload).filter(([key]) => key !== FIELD.SOURCE_NODE_ID),
  );
  cleanedOutcome[EXECUTOR_OUTCOME_FIELD.DRAIN_OUTCOME] = parsed.summary;
  owner.handleExecutorOutcome(cleanedOutcome);
  return true;
}

function retainCompletionDrainOutcome(owner, operation, completionOptions) {
  const operationId = operation?.operationId;
  const parsed = parseDrainSummary(completionOptions?.drainOutcome);
  if (!owner || !isNonEmptyString(operationId) ||
      !parsed.present || !isInterruptedDrainSummary(parsed.summary)) {
    return;
  }
  retainDrainSummary(owner, operationId, parsed.summary);
}

function prepareOperationCompletion(owner, operation, completionOptions = {}) {
  const parsed = parseDrainSummary(completionOptions.drainOutcome);
  const candidate = parsed.present ?
    parsed.summary :
    owner?.retainedRuntimeRemoveDrainOutcomeByOperationId?.get(operation.operationId);
  const drainAttribution = buildInterruptedDrainCompletionAttributes(candidate);
  return Object.freeze({
    drainAttribution,
    terminalErrorMessage: drainAttribution ? drainAttribution.errorMessage : null,
    transitionReason: drainAttribution ?
      drainAttribution.transitionReason :
      OPERATION_TRANSITION_REASON.OPERATION_COMPLETED,
  });
}

function buildCompletedOperationProjection(
  operation, finalStep, status, stepEntry, now, completion,
) {
  if (completion.drainAttribution) {
    stepEntry.drainOutcome = completion.drainAttribution.stepDrainOutcome;
  }
  return {
    ...operation,
    workflowStep: finalStep,
    status,
    updatedAt: now,
    completedAt: now,
    errorMessage: completion.terminalErrorMessage,
    stepsHistory: [
      ...(Array.isArray(operation.stepsHistory) ? operation.stepsHistory : []),
      stepEntry,
    ],
  };
}

function logCompletedOperation(logger, operation, drainAttribution) {
  const baseFields = {
    operationId: operation.operationId,
    type: operation.type,
    partitionId: operation.partitionId,
    targetNodeId: operation.targetNodeId,
  };
  if (drainAttribution) {
    logger.warn(REBALANCE_COORDINATOR_LOG_MSG.OPERATION_COMPLETED_DRAIN_TIMED_OUT, {
      ...baseFields,
      drainTimedOut: true,
      drainOutcome: drainAttribution.stepDrainOutcome,
      errorMessage: drainAttribution.errorMessage,
    });
    return;
  }
  logger.info(REBALANCE_COORDINATOR_LOG_MSG.OPERATION_COMPLETED, baseFields);
}

export {
  admitTargetRuntimeRemoveDrainOutcome,
  buildCompletedOperationProjection,
  buildOutcomeRoutedEventPayload,
  buildStopResponseCompletionOptions,
  buildTargetRuntimeRemoveDrainWakePayload,
  buildTerminalOperationEventPayload,
  extractInterruptedDrainOutcomeFromOperation,
  isRuntimeRemoveDrainOperationEligible,
  isRuntimeRemoveDrainOutcomeWakeEligible,
  logCompletedOperation,
  prepareOperationCompletion,
  retainCompletionDrainOutcome,
  sameExecutorOutcomeFieldValue,
};
