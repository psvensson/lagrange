import {UNIFIED_SERVICE_TYPE} from '../constants/index.js';
import {WORKFLOW_STEP} from '../constants/workflow.js';
import {CREATE_ADMISSION_STATE} from '../node/replica-create-admission-state.js';
import {readLowerStateField, readUpperStateField} from
  '../utils/state-field-read.js';
import {ReplicaOperationField} from './replica-operation-constants.js';
import {ReplicaStatus} from './replica-status.js';

const LOCAL_STR_STRING = 'string';
const FAILED_CREATE_CLEANUP_TOKEN_PREFIX = 'failed-create:';
const FAILED_CREATE_REMOVE_TOKEN_PREFIX = 'failed-create-remove:';
const NEVER_OPENED_FAILED_CREATE_SOURCES = Object.freeze(new Set([
  ReplicaStatus.PENDING,
  ReplicaStatus.CREATING,
]));
const ORPHANED_PRE_ACTIVE_CREATE_STATUSES = Object.freeze(new Set([
  ReplicaStatus.PENDING,
  ReplicaStatus.CREATING,
  ReplicaStatus.SYNCING,
]));

function isOrphanedPreActiveCreateStatus(status) {
  return ORPHANED_PRE_ACTIVE_CREATE_STATUSES.has(readLowerStateField(status));
}
// Admission states that can legitimately carry a non-null previous attempt
// token after an attempt rotation was interrupted by terminal operation
// failure: ROTATING (pre-settlement), FAILED (after markProgress(ROTATING ->
// FAILED), which preserves previous_attempt_token), and CLOSED (after
// closeForLifecycle during retry/revalidation).
const ABANDONED_ROTATION_ADMISSION_STATES = Object.freeze(new Set([
  CREATE_ADMISSION_STATE.ROTATING,
  CREATE_ADMISSION_STATE.FAILED,
  CREATE_ADMISSION_STATE.CLOSED,
]));
// The owner's answer on a terminal failed create's target
// (decideFailedCreateTargetCleanup). OUTSIDE_CLAIM_SCOPE: the target's
// lifecycle row carries no cleanup claim (a runtime-service row has no
// cleanup or attempt token), so no claim protects it and its FAILED row is
// the planner's ordinary FAILED replica cure.
const CREATE_TARGET_CLEANUP_DECISION = Object.freeze({
  ELIGIBLE: 'eligible',
  INELIGIBLE: 'ineligible',
  OUTSIDE_CLAIM_SCOPE: 'outside_claim_scope',
});
const REMOVE_PRECONDITION = ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION;
const CREATE_TARGET_LIFECYCLE_PRECONDITION_FIELDS = Object.freeze([
  'service_id',
  'replica_id',
  'group_id',
  'partition_id',
  'node_id',
  'service_type',
  'status',
  'created_at',
  'state_entered_at',
  'cleanup_token',
  'create_attempt_token',
]);
// Statuses of a replica a REMOVE has already admitted: its retirement, not a
// live generation, so a duplicate of that REMOVE answers as before.
const RETIRING_REPLICA_STATUSES = Object.freeze(new Set([
  ReplicaStatus.REMOVING,
  ReplicaStatus.REMOVED,
]));

/**
 * The cure REMOVE of a FAILED runtime-service row, carrying that exact row
 * (its replica id, status FAILED) as its lifecycle precondition: a runtime
 * row has no cleanup claim. Any other move, and one that already carries the
 * owner's precondition, is returned unchanged.
 * @param {Object} move - The planner's REMOVE move of `row`.
 * @param {Object} row - The planner's services row.
 * @return {Object} The move to plan.
 */
function withRuntimeFailedRowPrecondition(move, row) {
  if (row?.service_type !== UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE ||
      row.status !== ReplicaStatus.FAILED || move[REMOVE_PRECONDITION] !== undefined) {
    return move;
  }
  return {...move,
    [REMOVE_PRECONDITION]: {service_id: move.replicaId, status: ReplicaStatus.FAILED}};
}

/**
 * Whether a REMOVE may stop the replica it names: it carries no lifecycle
 * precondition, or the precondition names this replica and the replica is
 * still that row (or already retiring). A replica a late CREATE made live
 * again fails it.
 * @param {Object|undefined} precondition - The REMOVE's lifecycle precondition.
 * @param {string} replicaId - The replica the REMOVE names.
 * @param {string} status - The replica's current status at the REMOVE owner.
 * @return {boolean}
 */
function holdsReplicaRemovePrecondition(precondition, replicaId, status) {
  if (precondition === undefined) return true;
  return precondition?.service_id === replicaId &&
    (status === precondition.status || RETIRING_REPLICA_STATUSES.has(status));
}

function buildFailedCreateCleanupToken(operationId) {
  return typeof operationId === 'string' && operationId.length > 0 ?
    `${FAILED_CREATE_CLEANUP_TOKEN_PREFIX}${operationId}` : null;
}

function buildFailedCreateRemoveToken(operationId) {
  return typeof operationId === 'string' && operationId.length > 0 ?
    `${FAILED_CREATE_REMOVE_TOKEN_PREFIX}${operationId}` : null;
}

function isFailedCreateCleanupToken(value) {
  return typeof value === 'string' &&
    value.startsWith(FAILED_CREATE_CLEANUP_TOKEN_PREFIX);
}

function isFailedCreateRemoveToken(value) {
  return typeof value === 'string' &&
    value.startsWith(FAILED_CREATE_REMOVE_TOKEN_PREFIX);
}

function parseFailedCreateCleanupOperationId(value) {
  if (!isFailedCreateCleanupToken(value)) return null;
  const opId = value.slice(FAILED_CREATE_CLEANUP_TOKEN_PREFIX.length);
  return opId.length > 0 ? opId : null;
}

function parseFailedCreateRemoveOperationId(value) {
  return isFailedCreateRemoveToken(value) ?
    value.slice(FAILED_CREATE_REMOVE_TOKEN_PREFIX.length) : null;
}

function isUnclaimedPreRuntimeFailedCreateRow(row) {
  if (!row || typeof row !== 'object') {
    return false;
  }
  if (readLowerStateField(row.status) !== ReplicaStatus.FAILED) {
    return false;
  }
  if (row.cleanup_token !== null && row.cleanup_token !== undefined) {
    return false;
  }
  // The raw row's previous_state, else a decoded record's previousState
  // (spelling pair routed to system-table-row-decoders); STATE_ABSENT is no
  // never-opened source.
  const previousState =
    readLowerStateField(row.previous_state, row.previousState);
  return NEVER_OPENED_FAILED_CREATE_SOURCES.has(previousState);
}

function isNonEmptyTokenString(value) {
  return typeof value === LOCAL_STR_STRING && value.length > 0;
}

function isTerminalFailedCreateOperationState({
  completedAt,
  workflowStep,
  status,
} = {}) {
  return Number.isFinite(completedAt) &&
    readUpperStateField(workflowStep) === WORKFLOW_STEP.FAILED &&
    readLowerStateField(status) === ReplicaStatus.FAILED;
}

function isAbandonedRotationTerminalFailedAttempt({
  terminalFailed,
  admissionState,
  previousAttemptToken,
} = {}, candidateAttemptToken) {
  return terminalFailed === true &&
    ABANDONED_ROTATION_ADMISSION_STATES.has(admissionState) &&
    isNonEmptyTokenString(previousAttemptToken) &&
    candidateAttemptToken === previousAttemptToken;
}

function matchesTerminalFailedCreateAttemptToken({
  terminalFailed,
  admissionState,
  attemptToken,
  previousAttemptToken,
} = {}, candidateAttemptToken) {
  if (!isNonEmptyTokenString(candidateAttemptToken)) {
    return false;
  }
  if (isNonEmptyTokenString(attemptToken) &&
      candidateAttemptToken === attemptToken) {
    return true;
  }
  return isAbandonedRotationTerminalFailedAttempt(
    {terminalFailed, admissionState, previousAttemptToken},
    candidateAttemptToken,
  );
}

export {
  CREATE_TARGET_CLEANUP_DECISION,
  CREATE_TARGET_LIFECYCLE_PRECONDITION_FIELDS,
  ORPHANED_PRE_ACTIVE_CREATE_STATUSES,
  buildFailedCreateCleanupToken,
  buildFailedCreateRemoveToken,
  holdsReplicaRemovePrecondition,
  isAbandonedRotationTerminalFailedAttempt,
  isFailedCreateCleanupToken,
  isFailedCreateRemoveToken,
  isOrphanedPreActiveCreateStatus,
  isTerminalFailedCreateOperationState,
  isUnclaimedPreRuntimeFailedCreateRow,
  matchesTerminalFailedCreateAttemptToken,
  parseFailedCreateCleanupOperationId,
  parseFailedCreateRemoveOperationId,
  withRuntimeFailedRowPrecondition,
};
