/**
 * Coordinator-side piggybacked PARTICIPANT_BEGIN (implicitBegin: true) gate.
 *
 * Enforces the TX1 begin gate when participant enlistment defers BEGIN onto
 * the first statement QUERY reaching each newly enlisted partition:
 * - At most one in-flight implicitBegin request per (transaction, partition);
 *   concurrent first-touch requests await the in-flight begin and re-check
 *   participant state so two implicitBegin RPCs never race.
 * - Once a participant is ACTIVE or beginDeliveryMayHaveReached is true
 *   (including after lost response, timeout, or statement failure following
 *   session open), no subsequent request ever sends implicitBegin: true.
 * - Proven pre-submission failures leave beginDeliveryMayHaveReached false
 *   and mark authoritative participants beginPreSubmissionUnreached (or
 *   remove failed volatile read-only entries per the canonical owner rule).
 */
import {
  PARTICIPANT_IMPLICIT_BEGIN_APPLIED_FIELD,
  PARTICIPANT_IMPLICIT_BEGIN_FIELD,
  PARTICIPANT_TRANSACTION_FAILURE_CODE,
} from '../../partition/partition-participant-transaction-constants.js';
import {PARTICIPANT_STATUS} from './distributed-transaction-coordinator-constants.js';
import {
  isProvenPreSubmissionBeginFailure,
  isSafeToRemoveFailedVolatileParticipant,
} from './distributed-transaction-participant-set.js';
import {
  readStatementImplicitBeginController,
} from './distributed-transaction-identity.js';

const NOOP_IMPLICIT_BEGIN_LEASE = Object.freeze({
  [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: false,
  applyToOptions(deliveryOptions) {
    return deliveryOptions;
  },
  settle() {},
  settleThrown() {},
  releaseIfUnsettled() {},
});

function findTrackedParticipant(tx, partitionId) {
  if (!tx) return null;
  if (tx.participants instanceof Map && tx.participants.has(partitionId)) {
    return {
      participant: tx.participants.get(partitionId),
      isVolatileReadOnly: false,
    };
  }
  if (tx.readOnlyParticipants instanceof Map && tx.readOnlyParticipants.has(partitionId)) {
    return {
      participant: tx.readOnlyParticipants.get(partitionId),
      isVolatileReadOnly: true,
    };
  }
  return null;
}

function markParticipantActiveFromImplicitBegin(coordinator, tx, participant) {
  const now = coordinator.now();
  participant.status = PARTICIPANT_STATUS.ACTIVE;
  participant.beginDeliveryMayHaveReached = true;
  participant.beginPreSubmissionUnreached = false;
  participant.lastError = null;
  participant.updatedAt = now;
  tx.updatedAt = now;
}

function applyImplicitBeginFailureOutcome(
  tx,
  partitionId,
  tracked,
  failureLike,
  deliveryMayHaveReachedHandler,
) {
  const {participant, isVolatileReadOnly} = tracked;
  const provenPreSubmission = deliveryMayHaveReachedHandler !== true &&
    isProvenPreSubmissionBeginFailure(failureLike);
  if (deliveryMayHaveReachedHandler === true && !provenPreSubmission) {
    participant.beginDeliveryMayHaveReached = true;
    participant.beginPreSubmissionUnreached = false;
  } else if (!isVolatileReadOnly &&
      participant.status === PARTICIPANT_STATUS.FAILED &&
      participant.beginDeliveryMayHaveReached !== true &&
      provenPreSubmission) {
    participant.beginPreSubmissionUnreached = true;
  }
  if (isVolatileReadOnly &&
      isSafeToRemoveFailedVolatileParticipant(participant, failureLike)) {
    tx.readOnlyParticipants.delete(partitionId);
  }
}

function clearInFlightBarrier(participant, inFlight) {
  if (participant && participant.inFlightImplicitBegin === inFlight) {
    participant.inFlightImplicitBegin = null;
  }
  inFlight.resolve();
}

function createImplicitBeginLease(coordinator, tx, partitionId, initialParticipant, inFlight) {
  let settled = false;
  const releaseBarrier = (currentParticipant) => {
    clearInFlightBarrier(initialParticipant, inFlight);
    if (currentParticipant && currentParticipant !== initialParticipant) {
      clearInFlightBarrier(currentParticipant, inFlight);
    }
  };
  return Object.freeze({
    [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
    applyToOptions(deliveryOptions) {
      return {...deliveryOptions, [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true};
    },
    settle(result, {deliveryMayHaveReachedHandler = false} = {}) {
      if (settled) return;
      settled = true;
      const tracked = findTrackedParticipant(tx, partitionId);
      if (tracked) {
        if (result?.success === true ||
            result?.[PARTICIPANT_IMPLICIT_BEGIN_APPLIED_FIELD] === true) {
          markParticipantActiveFromImplicitBegin(coordinator, tx, tracked.participant);
        } else {
          applyImplicitBeginFailureOutcome(
            tx, partitionId, tracked, result, deliveryMayHaveReachedHandler,
          );
        }
      }
      releaseBarrier(tracked?.participant ?? null);
    },
    settleThrown(error, {deliveryMayHaveReachedHandler = false} = {}) {
      if (settled) return;
      settled = true;
      const tracked = findTrackedParticipant(tx, partitionId);
      if (tracked) {
        applyImplicitBeginFailureOutcome(
          tx, partitionId, tracked, error, deliveryMayHaveReachedHandler,
        );
      }
      releaseBarrier(tracked?.participant ?? null);
    },
    releaseIfUnsettled() {
      if (settled) return;
      settled = true;
      const tracked = findTrackedParticipant(tx, partitionId);
      releaseBarrier(tracked?.participant ?? null);
    },
  });
}

/**
 * Acquire the single-flight implicitBegin lease for one (statementIdentity,
 * partitionId) delivery. Concurrent first-touch deliveries to the same
 * partition await the in-flight begin and re-evaluate participant state.
 * Returns null when the participant is already ACTIVE, already uncertain
 * (beginDeliveryMayHaveReached === true), untracked, or not using piggybacked
 * begin.
 * @param {Object|null} statementIdentity - executionOptions.transactionIdentity.
 * @param {string} partitionId - Target partition ID.
 * @return {Promise<Object|null>} Implicit-begin lease, or null.
 */
async function acquireParticipantImplicitBegin(statementIdentity, partitionId) {
  if (typeof partitionId !== 'string' || partitionId.length === 0) {
    return null;
  }
  const controller = readStatementImplicitBeginController(statementIdentity);
  if (!controller) return null;
  const {coordinator, tx} = controller;
  while (true) {
    const tracked = findTrackedParticipant(tx, partitionId);
    if (!tracked) return null;
    const {participant} = tracked;
    if (participant.inFlightImplicitBegin) {
      await participant.inFlightImplicitBegin.promise;
      continue;
    }
    if (participant.status === PARTICIPANT_STATUS.ACTIVE ||
        participant.beginDeliveryMayHaveReached === true) {
      return null;
    }
    let resolveInFlight;
    const promise = new Promise((resolve) => {
      resolveInFlight = resolve;
    });
    const inFlight = {promise, resolve: resolveInFlight};
    participant.inFlightImplicitBegin = inFlight;
    participant.beginPreSubmissionUnreached = false;
    return createImplicitBeginLease(coordinator, tx, partitionId, participant, inFlight);
  }
}

/**
 * Always-defined wrapper over acquireParticipantImplicitBegin returning either
 * an active single-flight lease or NOOP_IMPLICIT_BEGIN_LEASE.
 * @param {Object|null} deliveryOptions - Partition delivery options.
 * @param {string} partitionId - Target partition ID.
 * @return {Promise<Object>} Lease object (never null).
 */
async function acquireParticipantImplicitBeginLease(deliveryOptions, partitionId) {
  return (await acquireParticipantImplicitBegin(
    deliveryOptions?.transactionIdentity, partitionId,
  )) ?? NOOP_IMPLICIT_BEGIN_LEASE;
}

/**
 * Whether a participant response is a retryable CUTOVER_PAUSED deferral on an
 * implicit-begin QUERY request (must be retried within the execution budget,
 * matching explicit PARTICIPANT_BEGIN cutover-pause deferral semantics).
 * @param {Object|null} executionOptions - Partition delivery options.
 * @param {Object|null} response - Delivered participant answer.
 * @return {boolean}
 */
function isDeferredImplicitBeginCutoverPause(executionOptions, response) {
  return executionOptions?.[PARTICIPANT_IMPLICIT_BEGIN_FIELD] === true &&
    response?.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.CUTOVER_PAUSED &&
    response?.deferRetry === true;
}

function resolveDeliveryResponseRetryDecision(
  executor, partitionId, response, errorMessage, forRead, transport, executionOptions, deferState,
) {
  if (isDeferredImplicitBeginCutoverPause(executionOptions, response)) {
    return {state: deferState, extendReadAttempts: forRead === true};
  }
  return executor.resolveControlPlaneWriteRetryDecision(
    partitionId,
    {
      error: errorMessage, errorCode: response?.errorCode,
      failureCode: response?.failureCode, retryAfterMs: response?.retryAfterMs,
      deferRetry: response?.deferRetry,
    },
    forRead,
    transport,
  );
}

function resolveNextReadAttemptLimit(currentMaxAttempts, attempt, retryDecision) {
  return retryDecision.extendReadAttempts === true && currentMaxAttempts <= attempt ?
    attempt + 1 : currentMaxAttempts;
}

export {
  NOOP_IMPLICIT_BEGIN_LEASE,
  acquireParticipantImplicitBegin,
  acquireParticipantImplicitBeginLease,
  isDeferredImplicitBeginCutoverPause,
  resolveDeliveryResponseRetryDecision,
  resolveNextReadAttemptLimit,
};
