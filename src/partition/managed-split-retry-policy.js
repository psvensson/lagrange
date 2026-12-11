import {
  CONTROL_PLANE_FAILURE_REASON,
  isControlPlaneWriterShutDown,
  isRetryableControlPlaneError,
  isTerminalTypedDistributedFailure,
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
import {splitCleanupRefusal} from './managed-split-descriptor-cleanup.js';
import {mergeTargetCleanupRefusal} from './managed-merge-target-cleanup.js';
import {
  RECORD_CHANGE_OUTCOME,
  RECORD_CHANGE_REFUSAL,
} from './managed-workflow-record-store.js';
import {WORKFLOW_CLAIM_RESULT} from '../workflow/workflow-constants.js';

const LOCAL_STR_OBJECT = 'object';
const MANAGED_TRANSITION_DEFERRAL_BACKOFF_MS = 5000;
const NO_CLEANUP_DEFERRAL = Object.freeze({deferred: false, reason: null});

const RETRYABLE_MANAGED_SPLIT_TIMEOUT_CLASSIFICATION_SET = new Set([
  TIMEOUT_BUDGET_CLASSIFICATION.CACHE_VISIBILITY_TIMEOUT,
  TIMEOUT_BUDGET_CLASSIFICATION.PUBLICATION_WAIT_TIMEOUT,
  TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
]);
const ABANDONABLE_PRE_CUTOVER_SPLIT_STATES = Object.freeze(new Set([
  PARTITION_TRANSITION_STATE.ADMISSION_PENDING,
  PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
]));
const ABANDONABLE_PRE_CUTOVER_STATES = Object.freeze(new Set([
  ...ABANDONABLE_PRE_CUTOVER_SPLIT_STATES,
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
const DEFERRED_MANAGED_SPLIT_MESSAGE_FRAGMENTS = Object.freeze([
  STORAGE_ADMISSION_REASON.CONTROL_PLANE_WRITE_UNHEALTHY,
  CONTROL_PLANE_READINESS_REASON.CLUSTER_MEMBER_UNHEALTHY,
  STORAGE_ADMISSION_REASON.METADATA_PUBLICATION_DEGRADED,
  STORAGE_ADMISSION_REASON.METADATA_PUBLICATION_REPAIR_ONLY,
  QUERY_ERROR_MSG.TABLE_PARTITION_SERVICE_METADATA_TIMEOUT_PREFIX.toLowerCase(),
  QUERY_ERROR_MSG.TABLE_PARTITION_ROUTING_TIMEOUT_PREFIX.toLowerCase(),
  QUERY_ERROR_MSG.TABLE_PARTITION_LEADER_TIMEOUT_PREFIX.toLowerCase(),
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

const NON_RETRYABLE_RECORD_CHANGE_OUTCOMES = Object.freeze(new Set([
  RECORD_CHANGE_OUTCOME.REFUSED,
  RECORD_CHANGE_OUTCOME.SUPERSEDED,
]));

function isNativeProgrammingError(value) {
  return value instanceof TypeError ||
    value instanceof ReferenceError ||
    value instanceof RangeError ||
    value instanceof SyntaxError;
}

function isNonRetryableDescriptorCleanupPayload(payload) {
  return Boolean(
    payload &&
    (isControlPlaneWriterShutDown(payload) ||
      payload.retryable === false ||
      isNativeProgrammingError(payload) ||
      isNativeProgrammingError(payload.cause) ||
      isTerminalTypedDistributedFailure(payload)),
  );
}

/**
 * Determine whether a failed or unconfirmed descriptor cleanup or dissolution
 * mutation result should remain retryable under GroupRetirementRedrive.
 * Only explicit terminal results (shut-down writer, retryable=false, native
 * programming error, or terminal typed distributed failure) refuse retry.
 * @param {*} result - Gateway mutation result, partitionResult, or null/undefined.
 * @return {boolean}
 */
function isRetryableDescriptorCleanupResult(result) {
  return !isNonRetryableDescriptorCleanupPayload(result) &&
    !isNonRetryableDescriptorCleanupPayload(result?.partitionResult);
}

function isExplicitlyNonRetryableManagedSplitFailure(errorOrFailure) {
  return isControlPlaneWriterShutDown(errorOrFailure) ||
    isNativeProgrammingError(errorOrFailure) ||
    isNativeProgrammingError(errorOrFailure.cause) ||
    isTerminalTypedDistributedFailure(errorOrFailure) ||
    errorOrFailure.retryable === false ||
    (errorOrFailure.retryable === undefined &&
      errorOrFailure.cause?.retryable === false) ||
    NON_RETRYABLE_RECORD_CHANGE_OUTCOMES.has(errorOrFailure.recordChangeOutcome);
}

function hasStructuredRetryableManagedSplitSignal(errorOrFailure) {
  return errorOrFailure.retryable === true ||
    errorOrFailure.cause?.retryable === true ||
    errorOrFailure.recordChangeOutcome === RECORD_CHANGE_OUTCOME.UNCONFIRMED ||
    errorOrFailure.reasonCode ===
      REPLICA_OPERATION_REPOSITORY_ERROR_CODE.ENTITY_OPERATION_OBSERVATION_INCOMPLETE ||
    isRetryablePlacementAdmissionFailure(errorOrFailure) ||
    isRetryableControlPlaneError(errorOrFailure);
}

function isRetryableManagedSplitExecutionFailure(errorOrFailure) {
  if (!errorOrFailure || typeof errorOrFailure !== LOCAL_STR_OBJECT) {
    return false;
  }
  if (isExplicitlyNonRetryableManagedSplitFailure(errorOrFailure)) {
    return false;
  }
  if (hasStructuredRetryableManagedSplitSignal(errorOrFailure) ||
      resolveManagedSplitRetryableTimeoutClassification(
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
  if (DEFERRED_MANAGED_SPLIT_MESSAGE_FRAGMENTS.some(
    (fragment) => message.includes(fragment),
  )) {
    return STORAGE_ADMISSION_DECISION_TYPE.DEFERRED;
  }
  if (errorOrFailure?.decisionType === STORAGE_ADMISSION_DECISION_TYPE.BLOCKED ||
      message.includes(
        STORAGE_ADMISSION_REASON.INSUFFICIENT_PLACEMENT_ELIGIBLE_NODES,
      )) {
    return STORAGE_ADMISSION_DECISION_TYPE.BLOCKED;
  }
  return STORAGE_ADMISSION_DECISION_TYPE.DEFERRED;
}

function isAbandonablePreCutoverMetadata(metadata) {
  if (!metadata || typeof metadata !== LOCAL_STR_OBJECT) {
    return false;
  }
  if (metadata.splitSourceFailure) {
    return false;
  }
  return !(Array.isArray(metadata.mirrorCustodyGrants) &&
    metadata.mirrorCustodyGrants.length > 0);
}

function isExpiredPreCutoverTransition(state, metadata, nowMs) {
  if (!Number.isFinite(nowMs) || !ABANDONABLE_PRE_CUTOVER_STATES.has(state) ||
      !isAbandonablePreCutoverMetadata(metadata)) {
    return false;
  }
  const leaseExpiresAt = Number(
    metadata?.[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT],
  );
  return Number.isFinite(leaseExpiresAt) && leaseExpiresAt <= nowMs;
}

function parseOptionalFiniteNumber(value) {
  if (value === null || value === undefined) return NaN;
  return Number(value);
}

function parseRetryNextAttemptAtMs(metadata) {
  const retry = metadata?.[PARTITION_TRANSITION_METADATA_FIELD.RETRY];
  return Date.parse(String(retry?.nextAttemptAt || ''));
}

function resolveDeferredNextAttemptAt(metadata, nowMs, preferredExpiresAtMs = null) {
  const preferred = parseOptionalFiniteNumber(preferredExpiresAtMs);
  const retryNextAtMs = parseRetryNextAttemptAtMs(metadata);
  if (Number.isFinite(nowMs)) {
    if (Number.isFinite(preferred) && preferred > nowMs) {
      return new Date(preferred).toISOString();
    }
    if (Number.isFinite(retryNextAtMs) && retryNextAtMs > nowMs) {
      return new Date(retryNextAtMs).toISOString();
    }
    return new Date(nowMs + MANAGED_TRANSITION_DEFERRAL_BACKOFF_MS).toISOString();
  }
  const scheduledMs = Number.isFinite(preferred) && preferred > 0 ? preferred : retryNextAtMs;
  return Number.isFinite(scheduledMs) && scheduledMs > 0 ?
    new Date(scheduledMs).toISOString() : null;
}

function resolveSplitPendingCleanupRefusal(state, metadata, tableId) {
  if (!metadata.sourcePartitionId) return null;
  if (state !== PARTITION_TRANSITION_STATE.FAILED) {
    return splitCleanupRefusal(state, metadata, tableId);
  }
  if (!metadata.splitDescriptorCleanup) return null;
  const cleanupTableId = tableId ?? metadata.splitDescriptorCleanup.tableId ?? null;
  return splitCleanupRefusal(state, metadata, cleanupTableId);
}

function resolveMergePendingCleanupRefusal(state, metadata, tableId) {
  if (state !== PARTITION_TRANSITION_STATE.FAILED || !metadata.mergeTargetCleanup) {
    return null;
  }
  const cleanupTableId = tableId ?? metadata.mergeTargetCleanup.tableId ?? null;
  return mergeTargetCleanupRefusal(state, metadata, cleanupTableId);
}

function resolvePendingCleanupDeferral(state, metadata, tableId) {
  if (Array.isArray(metadata.mirrorCustodyGrants) &&
      metadata.mirrorCustodyGrants.length > 0) {
    return Object.freeze({
      deferred: true,
      reason: RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING,
    });
  }
  const refusal = resolveSplitPendingCleanupRefusal(state, metadata, tableId) ??
    resolveMergePendingCleanupRefusal(state, metadata, tableId);
  return refusal ?
    Object.freeze({deferred: true, reason: refusal}) :
    NO_CLEANUP_DEFERRAL;
}

function resolveForeignLeaseDeferral(metadata, nowMs, localWorkflowOwnerId) {
  if (!Number.isFinite(nowMs) || !localWorkflowOwnerId) return null;
  const recordOwnerId = String(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_OWNER_ID] || '',
  );
  if (!recordOwnerId || recordOwnerId === localWorkflowOwnerId) return null;
  const leaseExpiresAt = parseOptionalFiniteNumber(
    metadata[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_LEASE_EXPIRES_AT],
  );
  if (!Number.isFinite(leaseExpiresAt) || leaseExpiresAt <= nowMs) return null;
  return Object.freeze({
    reason: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
    nextAttemptAt: new Date(leaseExpiresAt).toISOString(),
  });
}

function normalizeTransitionMetadata(transition) {
  const metadata = transition.metadata;
  return metadata && typeof metadata === LOCAL_STR_OBJECT ? metadata : {};
}

function resolveTransitionStateString(transition) {
  return String(transition.state || transition.transitionState || '');
}

/**
 * Determine whether a persisted split or merge transition cannot be started
 * or redriven yet because teardown/mirror release is still pending or another
 * owner holds a live workflow lease.
 * @param {Object|null} transition - Parsed {state, metadata}.
 * @param {Object} [context={}] - {nowMs, tableId, localWorkflowOwnerId}.
 * @return {Object|null} Frozen {reason, nextAttemptAt} or null when clear.
 */
function resolveManagedTransitionDeferral(transition, context = {}) {
  if (!transition || typeof transition !== LOCAL_STR_OBJECT) return null;
  const state = resolveTransitionStateString(transition);
  const metadata = normalizeTransitionMetadata(transition);
  const nowMs = Number.isFinite(context?.nowMs) ? context.nowMs : null;
  const cleanup = resolvePendingCleanupDeferral(state, metadata, context?.tableId ?? null);
  if (cleanup.deferred) {
    return Object.freeze({
      reason: cleanup.reason,
      nextAttemptAt: resolveDeferredNextAttemptAt(metadata, nowMs),
    });
  }
  return resolveForeignLeaseDeferral(
    metadata, nowMs, String(context?.localWorkflowOwnerId || ''),
  );
}

/**
 * Shape the canonical deferred execution outcome when a split or merge start
 * is refused at claim/precondition check time.
 * @param {Object} params - {nowMs, registration}.
 * @return {Object} Outcome fields merged into the workflow's start refusal.
 */
function buildManagedOwnershipRefusalOutcome({nowMs, registration}) {
  const leaseExpiresAt = parseOptionalFiniteNumber(registration?.recordLeaseExpiresAt);
  const validLease = Number.isFinite(leaseExpiresAt) ? leaseExpiresAt : null;
  const nextAttemptAt = resolveDeferredNextAttemptAt(
    null, Number.isFinite(nowMs) ? nowMs : null, validLease,
  );
  const ownership = registration?.refusal ?? null;
  return {
    state: PARTITION_TRANSITION_STATE.DEFERRED,
    ownership,
    reason: registration?.reason ?? ownership,
    retryScheduled: Boolean(nextAttemptAt),
    nextAttemptAt,
    retry: nextAttemptAt ? {nextAttemptAt} : null,
    recordOwnerId: registration?.recordOwnerId ?? null,
    recordLeaseExpiresAt: validLease,
  };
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

/**
 * Resolve foreign-owner deferral for an abandonable pre-cutover split
 * transition (ADMISSION_PENDING / SPLIT_PREPARING). Requires an explicit
 * localWorkflowOwnerId so callers without owner identity (such as cache wake
 * listeners) never misclassify an owning leader's own live split as foreign.
 * @param {Object|null} transition - Parsed {state, metadata}.
 * @param {Object} [context={}] - {nowMs, localWorkflowOwnerId}.
 * @return {Object|null} Frozen {reason, nextAttemptAt} or null.
 */
function resolveForeignPreCutoverSplitDeferral(transition, context = {}) {
  if (!transition || typeof transition !== LOCAL_STR_OBJECT) return null;
  const state = resolveTransitionStateString(transition);
  const metadata = normalizeTransitionMetadata(transition);
  if (!ABANDONABLE_PRE_CUTOVER_SPLIT_STATES.has(state) ||
      !isAbandonablePreCutoverMetadata(metadata)) {
    return null;
  }
  const nowMs = Number.isFinite(context?.nowMs) ? context.nowMs : null;
  return resolveForeignLeaseDeferral(
    metadata, nowMs, String(context?.localWorkflowOwnerId || ''),
  );
}

function extractTypedFailureDiagnosticFields(error) {
  const fields = {};
  if (typeof error?.code === 'string' && error.code.length > 0) {
    fields.code = error.code;
  }
  if (typeof error?.reasonCode === 'string' && error.reasonCode.length > 0) {
    fields.reasonCode = error.reasonCode;
  }
  if (typeof error?.recordChangeOutcome === 'string' &&
      error.recordChangeOutcome.length > 0) {
    fields.recordChangeOutcome = error.recordChangeOutcome;
  }
  return fields;
}

const PERSISTED_FAILURE_RETRYABLE_FIELD = Object.freeze({
  RETRYABLE: Object.freeze({retryable: true}),
  NON_RETRYABLE: Object.freeze({retryable: false}),
  UNSPECIFIED: Object.freeze({}),
});

function isNonRetryablePersistedFailure(error) {
  if (!error || typeof error !== LOCAL_STR_OBJECT) {
    return false;
  }
  return isExplicitlyNonRetryableManagedSplitFailure(error) ||
    error.recordChangeOutcome === RECORD_CHANGE_OUTCOME.UNCONFIRMED;
}

function resolvePersistedFailureRetryableField(error) {
  if (isRetryableManagedSplitExecutionFailure(error)) {
    return PERSISTED_FAILURE_RETRYABLE_FIELD.RETRYABLE;
  }
  return isNonRetryablePersistedFailure(error) ?
    PERSISTED_FAILURE_RETRYABLE_FIELD.NON_RETRYABLE :
    PERSISTED_FAILURE_RETRYABLE_FIELD.UNSPECIFIED;
}

export {
  buildManagedOwnershipRefusalOutcome,
  extractTypedFailureDiagnosticFields,
  isAbsoluteDeadlineExhaustedTimeout,
  isRetryableDescriptorCleanupResult,
  isRetryableManagedSplitExecutionFailure,
  isRetryableManagedSplitTransition,
  resolveForeignPreCutoverSplitDeferral,
  resolveManagedTransitionDeferral,
  resolvePersistedFailureRetryableField,
  resolveRetryableManagedSplitExecutionDecisionType,
};
