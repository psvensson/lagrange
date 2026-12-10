import {PARTITION_SERVICE_ERROR_MSG} from './partition-service-constants.js';
import {WORKFLOW_FAMILY} from './partition-constants.js';

const REPLICATION_FAILURE_REASON = Object.freeze({
  SERVICE_SHUTTING_DOWN: 'service_shutting_down',
  LEADERSHIP_LOST: 'leadership_lost',
  WORKFLOW_TERMINAL_OR_QUIESCED: 'workflow_terminal_or_quiesced',
  HANDLE_SUPERSEDED: 'handle_superseded',
  TRANSITION_METADATA_MISSING: 'transition_metadata_missing',
  CUTOVER_NOT_APPLIED: 'cutover_not_applied',
  CLEANUP_ACK_REJECTED: 'cleanup_ack_rejected',
  CONFLICTING_REPLICATION_ACTIVE: 'conflicting_replication_active',
  CUSTODY_RESERVATION_REFUSED: 'custody_reservation_refused',
  START_AUTHORIZATION_REFUSED: 'start_authorization_refused',
  REPLAY_WATERMARK_UNAVAILABLE: 'replay_watermark_unavailable',
  STOPPED_WORKER_UNRESUMABLE: 'stopped_worker_unresumable',
  PRIOR_CUSTODY_ABORTED: 'prior_custody_aborted',
  PRIOR_CUSTODY_DEFERRED: 'prior_custody_deferred',
});

const REPLICATION_REASON_SUFFIX = Object.freeze({
  [REPLICATION_FAILURE_REASON.SERVICE_SHUTTING_DOWN]:
    'replication aborted: service is shutting down',
  [REPLICATION_FAILURE_REASON.LEADERSHIP_LOST]:
    'replication aborted: partition replica lost leadership',
  [REPLICATION_FAILURE_REASON.WORKFLOW_TERMINAL_OR_QUIESCED]:
    'replication aborted: workflow handle is terminal or quiesced',
  [REPLICATION_FAILURE_REASON.HANDLE_SUPERSEDED]:
    'replication aborted: replication handle was superseded',
  [REPLICATION_FAILURE_REASON.CUTOVER_NOT_APPLIED]:
    'catch-up acknowledgement did not apply cutover',
  [REPLICATION_FAILURE_REASON.CLEANUP_ACK_REJECTED]:
    'cleanup acknowledgement was rejected by workflow owner',
  [REPLICATION_FAILURE_REASON.CONFLICTING_REPLICATION_ACTIVE]:
    'replication start refused: conflicting replication is active',
  [REPLICATION_FAILURE_REASON.CUSTODY_RESERVATION_REFUSED]:
    'replication start refused: mirror custody reservation denied',
  [REPLICATION_FAILURE_REASON.START_AUTHORIZATION_REFUSED]:
    'replication start refused: snapshot start authorization denied',
  [REPLICATION_FAILURE_REASON.REPLAY_WATERMARK_UNAVAILABLE]:
    'replication recovery failed: durable replay watermark unavailable',
  [REPLICATION_FAILURE_REASON.STOPPED_WORKER_UNRESUMABLE]:
    'replication resume failed: stopped worker could not be resumed from durable state',
  [REPLICATION_FAILURE_REASON.PRIOR_CUSTODY_ABORTED]:
    'replication start refused: prior backfill custody aborted',
  [REPLICATION_FAILURE_REASON.PRIOR_CUSTODY_DEFERRED]:
    'replication start deferred: prior backfill custody release pending',
});

function formatReplicationErrorMessage(family, reasonCode) {
  if (reasonCode === REPLICATION_FAILURE_REASON.TRANSITION_METADATA_MISSING) {
    return family === WORKFLOW_FAMILY.MERGE ?
      PARTITION_SERVICE_ERROR_MSG.MERGE_REPLICATION_STATE_REQUIRED :
      PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_STATE_REQUIRED;
  }
  const label = family === WORKFLOW_FAMILY.MERGE ?
    WORKFLOW_FAMILY.MERGE :
    WORKFLOW_FAMILY.SPLIT;
  const suffix = REPLICATION_REASON_SUFFIX[reasonCode] ||
    REPLICATION_REASON_SUFFIX[REPLICATION_FAILURE_REASON.WORKFLOW_TERMINAL_OR_QUIESCED];
  return `Partition ${label} ${suffix}`;
}

function createReplicationError(family, reasonCode, details = null) {
  const message = formatReplicationErrorMessage(family, reasonCode);
  return Object.assign(new Error(message), {
    reasonCode,
    family,
    ...(details || {}),
  });
}

const RETRYABLE_REPLICATION_REJECTION_REASONS = Object.freeze(new Set([
  REPLICATION_FAILURE_REASON.PRIOR_CUSTODY_DEFERRED,
  REPLICATION_FAILURE_REASON.LEADERSHIP_LOST,
  REPLICATION_FAILURE_REASON.SERVICE_SHUTTING_DOWN,
  REPLICATION_FAILURE_REASON.CONFLICTING_REPLICATION_ACTIVE,
]));

function createReplicationRejection(family, reasonCode, details = null) {
  const retryable = RETRYABLE_REPLICATION_REJECTION_REASONS.has(reasonCode);
  return {
    success: false,
    error: formatReplicationErrorMessage(family, reasonCode),
    reasonCode,
    ...(retryable ? {retryable: true, deferRetry: true} : {}),
    ...(details || {}),
  };
}

function assertSourceReplicationActive(service, handle, family, leaderRole) {
  if (service.isShutdown === true) {
    throw createReplicationError(family, REPLICATION_FAILURE_REASON.SERVICE_SHUTTING_DOWN);
  }
  if (service.initialized === true && service.role !== leaderRole) {
    throw createReplicationError(family, REPLICATION_FAILURE_REASON.LEADERSHIP_LOST);
  }
  if (handle && (handle.quiesced === true || handle.terminal === true)) {
    throw createReplicationError(
      family,
      REPLICATION_FAILURE_REASON.WORKFLOW_TERMINAL_OR_QUIESCED,
    );
  }
}

const START_ABORT_CLEAR = Object.freeze({aborted: false, reasonCode: null});

function startAborted(reasonCode) {
  return Object.freeze({aborted: true, reasonCode});
}

function isHandleStoppedForStart(handle, requireLive, acceptsWork) {
  if (!handle) return false;
  return handle.quiesced === true || handle.terminal === true ||
    (requireLive && !acceptsWork);
}

function evaluateSourceStartAbort({
  service,
  handle,
  activeHandle,
  leaderRole,
  started = true,
  requireLive = false,
  acceptsWork = true,
}) {
  if (service.isShutdown === true) {
    return startAborted(REPLICATION_FAILURE_REASON.SERVICE_SHUTTING_DOWN);
  }
  if (service.role !== leaderRole) {
    return startAborted(REPLICATION_FAILURE_REASON.LEADERSHIP_LOST);
  }
  if (activeHandle !== handle) {
    return startAborted(REPLICATION_FAILURE_REASON.HANDLE_SUPERSEDED);
  }
  if (!started) {
    return startAborted(REPLICATION_FAILURE_REASON.START_AUTHORIZATION_REFUSED);
  }
  if (isHandleStoppedForStart(handle, requireLive, acceptsWork)) {
    return startAborted(REPLICATION_FAILURE_REASON.WORKFLOW_TERMINAL_OR_QUIESCED);
  }
  return START_ABORT_CLEAR;
}

export {
  REPLICATION_FAILURE_REASON,
  assertSourceReplicationActive,
  createReplicationError,
  createReplicationRejection,
  evaluateSourceStartAbort,
};
