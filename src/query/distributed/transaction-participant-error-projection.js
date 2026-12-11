import {PARTICIPANT_COMMIT_OUTCOME} from '../../constants/index.js';
import {
  PARTICIPANT_TRANSACTION_FAILURE_CODE,
  PARTICIPANT_TRANSACTION_REFUSAL_CAUSE,
} from '../../partition/partition-participant-transaction-constants.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
} from '../../partition/partition-membership-recovery-constants.js';
import {PARTITION_SERVICE_ERROR_MSG} from
  '../../partition/partition-service-constants.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
} from '../query-constants.js';
import {isStatementWriteOutcomeUnknown} from '../query-execution-budget.js';
import {COMMIT_POINT_REACHED_FIELD} from
  './distributed-transaction-commit-point.js';
import {readTransactionSettlement} from
  './distributed-transaction-settlement-outcome.js';

const LOCAL_STR_WRITE_WRITE_CONFLICT = 'Write-write conflict detected';
const STALE_PARTITION_EPOCH_MSG = 'Stale partition epoch';
const TOPOLOGY_TRANSITION_ACTIVE_MSG = 'Partition topology transition active';
const TX1_CONFLICT_FAILURE_CODES = new Set([
  PARTICIPANT_TRANSACTION_FAILURE_CODE.ALREADY_ACTIVE,
  PARTICIPANT_TRANSACTION_FAILURE_CODE.PREPARING,
  PARTICIPANT_TRANSACTION_FAILURE_CODE.PREPARE_CONTENT_CONFLICT,
  PARTICIPANT_TRANSACTION_FAILURE_CODE.REPLAY_DIVERGED,
  PARTICIPANT_TRANSACTION_FAILURE_CODE.STALE_READ,
]);

function isTypedTx1ConflictFailure(entry) {
  if (!entry || typeof entry !== 'object') {
    return false;
  }
  if (TX1_CONFLICT_FAILURE_CODES.has(entry.failureCode)) {
    return true;
  }
  return (
    entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.PREPARE_REFUSED &&
    entry.refusalCause === PARTICIPANT_TRANSACTION_REFUSAL_CAUSE.CONFLICT
  );
}

function isPrepareWriteConflictFailure(entry) {
  const errStr = String(entry?.error || entry?.message || '');
  return (
    isTypedTx1ConflictFailure(entry) ||
    entry?.error === PARTITION_SERVICE_ERROR_MSG.PREPARE_CONFLICT ||
    entry?.error === PARTITION_SERVICE_ERROR_MSG.TRANSACTION_ALREADY_ACTIVE ||
    entry?.errorCode === QUERY_ERROR_CODE.WRITE_CONFLICT ||
    entry?.errorCode === QUERY_ERROR_CODE.TRANSACTION_CONFLICT ||
    errStr.includes(PARTITION_SERVICE_ERROR_MSG.PREPARE_CONFLICT) ||
    errStr.includes(PARTITION_SERVICE_ERROR_MSG.TRANSACTION_ALREADY_ACTIVE) ||
    errStr.includes(LOCAL_STR_WRITE_WRITE_CONFLICT) ||
    errStr.includes(QUERY_ERROR_MSG.WRITE_CONFLICT)
  );
}

function extractCycleConflictOverlay(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.deadlockDetected !== true &&
      typeof entry.failureReason !== 'string') {
    return null;
  }
  return {
    ...(typeof entry.failureReason === 'string' ?
      {failureReason: entry.failureReason} : {}),
    ...(entry.deadlockDetected === true ? {deadlockDetected: true} : {}),
    ...(typeof entry.sqlState === 'string' ? {sqlState: entry.sqlState} : {}),
    ...(entry.conflict === true ? {conflict: true} : {}),
    ...(typeof entry.retryable === 'boolean' ? {retryable: entry.retryable} : {}),
  };
}

function resolveParticipantCycleOverlay(result) {
  const direct = extractCycleConflictOverlay(result) ??
    extractCycleConflictOverlay(result?.firstFailedParticipant);
  if (direct !== null) return direct;
  if (Array.isArray(result?.participantFailures)) {
    for (const entry of result.participantFailures) {
      const matched = extractCycleConflictOverlay(entry);
      if (matched !== null) return matched;
    }
  }
  return {};
}

function isTopologyTransitionFailure(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return (
    entry.failureCode ===
      PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE ||
    entry.errorCode === QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE
  );
}

function isStaleEpochOrFencedFailure(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return (
    entry.errorCode === QUERY_ERROR_CODE.STALE_PARTITION_EPOCH ||
    entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.REMOVAL_FENCED ||
    entry.failureCode ===
      PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED ||
    entry.errorCode ===
      PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED
  );
}

function isVolatileSessionLostFailure(entry) {
  return Boolean(
    entry &&
    typeof entry === 'object' &&
    entry.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.NOT_ACTIVE,
  );
}

function hasUnknownTransactionOutcome(result) {
  if (isStatementWriteOutcomeUnknown(result)) return true;
  if (result?.errorCode === QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT) {
    return true;
  }
  if (result?.[COMMIT_POINT_REACHED_FIELD] === true) return true;
  const settlement = readTransactionSettlement(result);
  return settlement !== null &&
    settlement.outcome === PARTICIPANT_COMMIT_OUTCOME.UNKNOWN;
}

function matchesAnyParticipantFailure(result, predicate) {
  if (predicate(result) || predicate(result?.firstFailedParticipant)) {
    return true;
  }
  return Array.isArray(result?.participantFailures) &&
    result.participantFailures.some(predicate);
}

function projectTransactionParticipantFailure(result) {
  if (!result || result.success !== false) {
    return result;
  }
  if (hasUnknownTransactionOutcome(result)) {
    return result;
  }
  const cycleOverlay = resolveParticipantCycleOverlay(result);
  if (result.errorCode === QUERY_ERROR_CODE.WRITE_CONFLICT) {
    return {...result, ...cycleOverlay};
  }
  if (matchesAnyParticipantFailure(result, isPrepareWriteConflictFailure)) {
    return {
      ...result,
      ...cycleOverlay,
      errorCode: QUERY_ERROR_CODE.WRITE_CONFLICT,
      error: QUERY_ERROR_MSG.WRITE_CONFLICT,
    };
  }
  if (matchesAnyParticipantFailure(result, isTopologyTransitionFailure)) {
    return {
      ...result,
      ...cycleOverlay,
      errorCode: QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE,
      error: result.error || TOPOLOGY_TRANSITION_ACTIVE_MSG,
    };
  }
  if (matchesAnyParticipantFailure(result, isStaleEpochOrFencedFailure)) {
    return {
      ...result,
      ...cycleOverlay,
      errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
      error: result.error || STALE_PARTITION_EPOCH_MSG,
    };
  }
  if (matchesAnyParticipantFailure(result, isVolatileSessionLostFailure)) {
    return {
      ...result,
      ...cycleOverlay,
      errorCode: QUERY_ERROR_CODE.TRANSACTION_CONFLICT,
      error: QUERY_ERROR_MSG.TRANSACTION_CONFLICT,
      volatileSessionLost: true,
    };
  }
  return result;
}

export {
  isPrepareWriteConflictFailure,
  projectTransactionParticipantFailure,
};
