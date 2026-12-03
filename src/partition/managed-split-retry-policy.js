import {
  CONTROL_PLANE_FAILURE_REASON,
  isControlPlaneWriterShutDown,
  isRetryableControlPlaneError,
} from '../control-plane/control-plane-error-classification.js';
import {
  CONTROL_PLANE_READINESS_REASON,
} from '../control-plane/control-plane-readiness-constants.js';
import {
  TIMEOUT_BUDGET_CLASSIFICATION,
} from '../control-plane/timeout-budget.js';
import {
  REPLICA_OPERATION_REPOSITORY_ERROR_CODE,
} from '../rebalancer/replica-operation-repository-constants.js';
import {
  PLACEMENT_CLEARING_TRIGGER,
  PLACEMENT_OUTCOME,
} from '../rebalancer/replica-placement-owner-constants.js';
import {
  STORAGE_ADMISSION_DECISION_TYPE,
  STORAGE_ADMISSION_REASON,
} from '../rebalancer/storage-admission-constants.js';
import {
  QUERY_ERROR_MSG,
} from '../query/query-constants.js';
import {
  RETAINED_PLACEMENT_ATTEMPT,
} from './partition-placement-admission-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  isRetryablePartitionTransitionState,
} from './partition-constants.js';

const LOCAL_STR_OBJECT = 'object';

const RETRYABLE_MANAGED_SPLIT_TIMEOUT_CLASSIFICATION_SET = new Set([
  TIMEOUT_BUDGET_CLASSIFICATION.CACHE_VISIBILITY_TIMEOUT,
  TIMEOUT_BUDGET_CLASSIFICATION.PUBLICATION_WAIT_TIMEOUT,
  TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
]);
const ABANDONABLE_PRE_CUTOVER_STATES = Object.freeze(new Set([
  PARTITION_TRANSITION_STATE.ADMISSION_PENDING,
  PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
  PARTITION_TRANSITION_STATE.MERGE_PREPARING,
]));
const RETRYABLE_MANAGED_SPLIT_MESSAGE_FRAGMENTS = Object.freeze([
  QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_INSUFFICIENT_TARGETS_PREFIX
    .toLowerCase(),
  QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_DEADLINE_EXHAUSTED.toLowerCase(),
  QUERY_ERROR_MSG.TABLE_PARTITION_SERVICE_METADATA_TIMEOUT_PREFIX.toLowerCase(),
  QUERY_ERROR_MSG.TABLE_PARTITION_ROUTING_TIMEOUT_PREFIX.toLowerCase(),
  QUERY_ERROR_MSG.TABLE_PARTITION_LEADER_TIMEOUT_PREFIX.toLowerCase(),
  CONTROL_PLANE_FAILURE_REASON.AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE,
  STORAGE_ADMISSION_REASON.CONTROL_PLANE_WRITE_UNHEALTHY,
  CONTROL_PLANE_READINESS_REASON.CLUSTER_MEMBER_UNHEALTHY,
  STORAGE_ADMISSION_REASON.METADATA_PUBLICATION_DEGRADED,
  STORAGE_ADMISSION_REASON.METADATA_PUBLICATION_REPAIR_ONLY,
]);

function normalizeManagedSplitExecutionFailureMessage(errorOrFailure) {
  return String(errorOrFailure?.message || '').toLowerCase();
}

function resolveManagedSplitRetryableTimeoutClassification(
  timeoutClassification,
) {
  if (!timeoutClassification ||
      typeof timeoutClassification !== LOCAL_STR_OBJECT) {
    return null;
  }
  const classification = String(
    timeoutClassification.classification || '',
  );
  const originalClassification = String(
    timeoutClassification.originalClassification || '',
  );
  if (RETRYABLE_MANAGED_SPLIT_TIMEOUT_CLASSIFICATION_SET.has(
    classification,
  )) {
    return classification;
  }
  if (classification === TIMEOUT_BUDGET_CLASSIFICATION.EXACT_BOUNDARY_HIT &&
      RETRYABLE_MANAGED_SPLIT_TIMEOUT_CLASSIFICATION_SET.has(
        originalClassification,
      )) {
    return originalClassification;
  }
  return null;
}

function hasClearingTriggerReason(reason) {
  return Boolean(
    reason &&
    Object.hasOwn(PLACEMENT_CLEARING_TRIGGER, reason) &&
    PLACEMENT_CLEARING_TRIGGER[reason],
  );
}

function isRetryablePlacementAdmissionFailure(errorOrFailure) {
  if (errorOrFailure.admissionAnswer?.[RETAINED_PLACEMENT_ATTEMPT] === true) {
    return true;
  }
  const placementReason =
    errorOrFailure.placementResult?.outcome === PLACEMENT_OUTCOME.REFUSED ?
      errorOrFailure.placementResult.reason :
      null;
  if (hasClearingTriggerReason(placementReason)) {
    return true;
  }
  return hasClearingTriggerReason(
    errorOrFailure.code || errorOrFailure.failureCode || null,
  );
}

function isRetryableManagedSplitExecutionFailure(errorOrFailure) {
  if (!errorOrFailure || typeof errorOrFailure !== LOCAL_STR_OBJECT) {
    return false;
  }
  if (isControlPlaneWriterShutDown(errorOrFailure)) {
    return false;
  }
  if (errorOrFailure.retryable === true ||
      errorOrFailure.cause?.retryable === true ||
      errorOrFailure.reasonCode ===
        REPLICA_OPERATION_REPOSITORY_ERROR_CODE.ENTITY_OPERATION_OBSERVATION_INCOMPLETE ||
      isRetryablePlacementAdmissionFailure(errorOrFailure) ||
      isRetryableControlPlaneError(errorOrFailure)) {
    return true;
  }
  if (resolveManagedSplitRetryableTimeoutClassification(
    errorOrFailure.timeoutClassification,
  )) {
    return true;
  }

  const message = normalizeManagedSplitExecutionFailureMessage(
    errorOrFailure,
  );
  if (!message) {
    return false;
  }

  return RETRYABLE_MANAGED_SPLIT_MESSAGE_FRAGMENTS.some(
    (fragment) => message.includes(fragment),
  );
}

function resolveRetryableManagedSplitExecutionDecisionType(errorOrFailure) {
  const message = normalizeManagedSplitExecutionFailureMessage(
    errorOrFailure,
  );
  if (resolveManagedSplitRetryableTimeoutClassification(
    errorOrFailure?.timeoutClassification,
  )) {
    return STORAGE_ADMISSION_DECISION_TYPE.DEFERRED;
  }
  if (message.includes(STORAGE_ADMISSION_REASON.CONTROL_PLANE_WRITE_UNHEALTHY) ||
      message.includes(CONTROL_PLANE_READINESS_REASON.CLUSTER_MEMBER_UNHEALTHY) ||
      message.includes(STORAGE_ADMISSION_REASON.METADATA_PUBLICATION_DEGRADED) ||
      message.includes(STORAGE_ADMISSION_REASON.METADATA_PUBLICATION_REPAIR_ONLY) ||
      message.includes(
        QUERY_ERROR_MSG.TABLE_PARTITION_SERVICE_METADATA_TIMEOUT_PREFIX
          .toLowerCase(),
      ) ||
      message.includes(
        QUERY_ERROR_MSG.TABLE_PARTITION_ROUTING_TIMEOUT_PREFIX.toLowerCase(),
      ) ||
      message.includes(
        QUERY_ERROR_MSG.TABLE_PARTITION_LEADER_TIMEOUT_PREFIX.toLowerCase(),
      )) {
    return STORAGE_ADMISSION_DECISION_TYPE.DEFERRED;
  }
  if (message.includes(
    STORAGE_ADMISSION_REASON.INSUFFICIENT_PLACEMENT_ELIGIBLE_NODES,
  )) {
    return STORAGE_ADMISSION_DECISION_TYPE.BLOCKED;
  }
  return STORAGE_ADMISSION_DECISION_TYPE.DEFERRED;
}

function isExpiredPreCutoverTransition(state, metadata, nowMs) {
  if (!Number.isFinite(nowMs) || !ABANDONABLE_PRE_CUTOVER_STATES.has(state)) {
    return false;
  }
  if (metadata?.splitSourceFailure) {
    return false;
  }
  const leaseExpiresAt = Number(
    metadata?.[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT],
  );
  return Number.isFinite(leaseExpiresAt) && leaseExpiresAt <= nowMs;
}

function isRetryableManagedSplitTransition(transition, nowMs = null) {
  if (!transition || typeof transition !== LOCAL_STR_OBJECT) {
    return false;
  }
  const state = String(
    transition.state ||
      transition.transitionState ||
      '',
  );
  if (isRetryablePartitionTransitionState(state)) {
    return true;
  }
  const metadata =
    transition.metadata && typeof transition.metadata === 'object' ?
      transition.metadata :
      {};
  if (isExpiredPreCutoverTransition(state, metadata, nowMs)) {
    return true;
  }
  if (state !== PARTITION_TRANSITION_STATE.FAILED) {
    return false;
  }
  return isRetryableManagedSplitExecutionFailure(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.FAILURE],
  );
}

function isAbsoluteDeadlineExhaustedTimeout(errorOrFailure) {
  const resolved = resolveManagedSplitRetryableTimeoutClassification(
    errorOrFailure?.timeoutClassification,
  );
  if (resolved === TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED) {
    return true;
  }
  return normalizeManagedSplitExecutionFailureMessage(errorOrFailure)
    .includes(QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_DEADLINE_EXHAUSTED.toLowerCase());
}

export {
  isAbsoluteDeadlineExhaustedTimeout,
  isRetryableManagedSplitExecutionFailure,
  isRetryableManagedSplitTransition,
  resolveRetryableManagedSplitExecutionDecisionType,
};
