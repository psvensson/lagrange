import {UNIFIED_SERVICE_TYPE} from '../constants/index.js';
import {readLowerStateField} from '../utils/state-field-read.js';
import {ReplicaOperationField} from './replica-operation-constants.js';
import {ReplicaStatus} from './replica-status.js';

const FAILED_CREATE_CLEANUP_TOKEN_PREFIX = 'failed-create:';
const FAILED_CREATE_REMOVE_TOKEN_PREFIX = 'failed-create-remove:';
const NEVER_OPENED_FAILED_CREATE_SOURCES = Object.freeze(new Set([
  ReplicaStatus.PENDING,
  ReplicaStatus.CREATING,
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

export {
  CREATE_TARGET_CLEANUP_DECISION,
  buildFailedCreateCleanupToken,
  buildFailedCreateRemoveToken,
  holdsReplicaRemovePrecondition,
  isFailedCreateCleanupToken,
  isFailedCreateRemoveToken,
  isUnclaimedPreRuntimeFailedCreateRow,
  parseFailedCreateRemoveOperationId,
  withRuntimeFailedRowPrecondition,
};
