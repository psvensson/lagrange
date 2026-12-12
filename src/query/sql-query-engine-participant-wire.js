/**
 * The engine's wire to the participant transaction owner (TX1 design
 * revision 10, sections 2.2 and 4; seam items A, D, E and T/AD): what a
 * TRANSACTION request carries, and what each typed participant answer means
 * to the coordinator.
 *
 * Every request carries the transaction identity (transactionId,
 * participantId, commitMode, transactionEpoch) with the sessionId as routing
 * context only; a decision adds its binding (decision, preparedDigest,
 * decisionText, decisionDigest). A PREPARE and a decision are delivered
 * under the participant's deterministic entryId, so the delivery owner
 * re-delivers an unknown outcome as the same entry (the same bytes).
 *
 * Answers:
 * - a PREPARE is positive evidence only when it names the PREPARED state and
 *   its prepared digest; a COMMIT is done only when it names the COMMITTED
 *   outcome. `success` alone, an absent state or an UNKNOWN outcome is never
 *   taken as either.
 * - the write kernel's unknown outcome is UNKNOWN (retried under the same
 *   identity, never success and never definitive noncommitment);
 * - an answer that defers (a reservation, a decision reaching a PREPARE in
 *   flight, a cutover pause) or a retryable kernel refusal is DEFER: the
 *   same request is asked again, it is never PREPARED;
 * - an absent volatile session (NOT_ACTIVE, lost with its leader) and
 *   non-retryable topology or removal fences are definitive REFUSED,
 *   overriding deferRetry: never retried on volatile sessions, and the
 *   coordinator decides ROLLBACK;
 * - any other typed refusal is REFUSED: definitive, never retried (a durable
 *   PREPARE refusal and its cause, a terminal row, a doomed or refused
 *   session statement, an identity or binding refusal).
 *
 * @module query/sql-query-engine-participant-wire
 */

import {PARTICIPANT_COMMIT_OUTCOME} from '../constants/index.js';
import {
  isPartitionWriteFailureCode,
  isRetryableWriteFailureCode,
  isWriteOutcomeUnknown,
} from '../partition/partition-write-kernel.js';
import {
  PARTICIPANT_TRANSACTION_DECISION,
  PARTICIPANT_TRANSACTION_FAILURE_CODE,
  PARTICIPANT_TRANSACTION_STATE,
} from '../partition/partition-participant-transaction-constants.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
} from '../partition/partition-membership-recovery-constants.js';
import {
  beginEntryIdOf,
  decisionEntryIdOf,
  outcomeEntryIdOf,
  prepareEntryIdOf,
  unboundRollbackEntryIdOf,
} from '../partition/partition-participant-transaction-bytes.js';
import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_OPERATION,
} from './query-constants.js';
import {
  QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
} from './query-execution-budget.js';
import {
  PARTICIPANT_ANSWER_DISPOSITION,
  PARTICIPANT_ANSWER_DISPOSITION_FIELD,
} from './distributed/distributed-transaction-coordinator-constants.js';
import {completePrepareEvidenceOf} from
  './distributed/distributed-transaction-prepare-evidence.js';
import {copyStrictOwnDataRecord} from '../utils/strict-own-data.js';
import {deliveryTransportOf, deliveryAnswerOf, isDeliveredTransportDeliveryOutcome} from
  '../transport/transport-semantic-outcome.js';

const REQUEST_IDENTITY_FIELDS = Object.freeze([
  'transactionId',
  'participantId',
  'commitMode',
  'transactionEpoch',
]);
const REQUEST_DECISION_FIELDS = Object.freeze([
  'decision',
  'preparedDigest',
  'decisionText',
  'decisionDigest',
]);
// The typed fields of a participant answer a failure carries on to the
// coordinator.
const ANSWER_FAILURE_FIELDS = Object.freeze([
  'failureCode',
  'refusalCause',
  'refusalLayer',
  'outcome',
  'state',
  'entryId',
  'transactionId',
  'participantId',
  'preparedDigest',
  'prepareIndex',
  'prepareTerm',
  'failureReason',
  'deadlockDetected',
  'deliveryDisposition',
  'errorCode',
  'partitionId',
]);
const OPERATION_FAILURE_MESSAGE = Object.freeze({
  [QUERY_OPERATION.BEGIN]: QUERY_ERROR_MSG.BEGIN_FAILED,
  [QUERY_OPERATION.PREPARE]: QUERY_ERROR_MSG.PREPARE_FAILED,
  [QUERY_OPERATION.COMMIT]: QUERY_ERROR_MSG.COMMIT_FAILED,
  [QUERY_OPERATION.ROLLBACK]: QUERY_ERROR_MSG.ROLLBACK_FAILED,
});
const NON_RETRYABLE_TOPOLOGY_PARTICIPANT_FAILURE_CODES = Object.freeze(new Set([
  PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE,
  PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_UNAVAILABLE,
  PARTICIPANT_TRANSACTION_FAILURE_CODE.REMOVAL_FENCED,
  PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED,
  QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
  QUERY_ERROR_CODE.TOPOLOGY_TRANSITION_ACTIVE,
]));

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isNonRetryableTopologyParticipantFailure(answer) {
  return Boolean(
    answer &&
    (NON_RETRYABLE_TOPOLOGY_PARTICIPANT_FAILURE_CODES.has(answer.failureCode) ||
      NON_RETRYABLE_TOPOLOGY_PARTICIPANT_FAILURE_CODES.has(answer.errorCode)),
  );
}

function isIrrecoverableActiveParticipantSessionFailure(answer) {
  return answer?.failureCode === PARTICIPANT_TRANSACTION_FAILURE_CODE.NOT_ACTIVE;
}

/**
 * The TRANSACTION request one participant operation sends.
 * @param {string} sessionId - Routing context.
 * @param {string} operation - The participant operation.
 * @param {Object} options - The identity, and a decision's binding.
 * @return {Object} The request.
 */
function participantTransactionRequestOf(sessionId, operation, options = {}) {
  const request = {type: QUERY_OPERATION.TRANSACTION, operation, sessionId};
  for (const field of [...REQUEST_IDENTITY_FIELDS,
    ...REQUEST_DECISION_FIELDS]) {
    if (options[field] !== undefined) {
      request[field] = options[field];
    }
  }
  return request;
}

/**
 * The participant's deterministic entryId of the command a request proposes
 * (a PREPARE, or a bound decision); null for a request that proposes none.
 * @param {string} operation - The participant operation.
 * @param {Object} request - The request.
 * @return {string|null} The entryId.
 */
function participantEntryIdOf(operation, request) {
  if (!isNonEmptyString(request.participantId)) {
    return null;
  }
  if (operation === QUERY_OPERATION.BEGIN) {
    return beginEntryIdOf(request.participantId);
  }
  if (operation === QUERY_OPERATION.PREPARE) {
    return prepareEntryIdOf(request.participantId);
  }
  if (operation === QUERY_OPERATION.TRANSACTION_OUTCOME) {
    return outcomeEntryIdOf(request.participantId);
  }
  if (operation === QUERY_OPERATION.COMMIT) {
    return isNonEmptyString(request.decisionDigest) ?
      decisionEntryIdOf(request.participantId, request.decisionDigest) : null;
  }
  if (operation === QUERY_OPERATION.ROLLBACK) {
    return isNonEmptyString(request.decisionDigest) ?
      decisionEntryIdOf(request.participantId, request.decisionDigest) :
      unboundRollbackEntryIdOf(request.participantId);
  }
  return null;
}

/**
 * The participant's answer as a strict own-data snapshot, bound to the
 * expected identity when one is given. Transport facts are not answer
 * fields: whether the answer was delivered is the delivery envelope's
 * (participantDeliveryAnswerOf).
 * @param {Object} response - The partition's answer.
 * @return {Object|null}
 */
function participantAnswerSnapshotOf(response, expected = null) {
  const answer = copyStrictOwnDataRecord(response);
  if (answer === null) {
    return null;
  }
  if (expected !== null &&
      (answer.operation !== expected.operation ||
       answer.partitionId !== expected.partitionId ||
       answer.transactionId !== expected.transactionId ||
       answer.participantId !== expected.participantId)) {
    return null;
  }
  return answer;
}

// The delivered participant answer of one delivery envelope, or null when the
// transport did not deliver it (a no-handler reply is never an answer).
function participantDeliveryAnswerOf(delivery, expected = null) {
  const transport = deliveryTransportOf(delivery);
  const answer = deliveryAnswerOf(delivery);
  return isDeliveredTransportDeliveryOutcome(transport) ?
    participantAnswerSnapshotOf(answer, expected) : null;
}

/**
 * Whether a delivered answer is the participant's own (a success or a typed
 * participant refusal) rather than one the delivery owner routes again (the
 * write kernel's leadership, backpressure and unknown-outcome answers).
 * @param {Object} response - The partition's answer.
 * @return {boolean}
 */
function isParticipantTransactionAnswer(response, expected = null) {
  const answer = participantAnswerSnapshotOf(response, expected);
  if (answer === null) {
    return false;
  }
  return answer.success === true ||
    (isNonEmptyString(answer.failureCode) &&
      !isPartitionWriteFailureCode(answer.failureCode));
}

function dispositionOf(answer) {
  if (isWriteOutcomeUnknown(answer)) {
    return PARTICIPANT_ANSWER_DISPOSITION.UNKNOWN;
  }
  if (isIrrecoverableActiveParticipantSessionFailure(answer) ||
      isNonRetryableTopologyParticipantFailure(answer)) {
    return PARTICIPANT_ANSWER_DISPOSITION.REFUSED;
  }
  if (answer?.deliveryDisposition ===
      QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE) {
    return null;
  }
  if (answer?.deferRetry === true ||
      isRetryableWriteFailureCode(answer?.failureCode)) {
    return PARTICIPANT_ANSWER_DISPOSITION.DEFER;
  }
  if (!isNonEmptyString(answer?.failureCode)) {
    return null;
  }
  return PARTICIPANT_ANSWER_DISPOSITION.REFUSED;
}

function resolveFailureDeferRetry(resolved, captured) {
  return resolved === PARTICIPANT_ANSWER_DISPOSITION.REFUSED ?
    false :
    captured.deferRetry === true;
}

/**
 * The typed failure a participant operation throws for an answer that did
 * not succeed.
 * @param {string} operation - The participant operation.
 * @param {Object} answer - The answer (or the delivery owner's failure).
 * @param {string} [disposition] - Overrides the answer's own disposition.
 * @return {Error} The failure, carrying the answer's typed fields.
 */
function participantFailureOf(operation, answer, disposition = undefined) {
  const captured = copyStrictOwnDataRecord(answer) || Object.create(null);
  const failure = new Error(captured.error ||
    OPERATION_FAILURE_MESSAGE[operation] ||
    QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE);
  for (const field of ANSWER_FAILURE_FIELDS) {
    if (captured[field] !== undefined && captured[field] !== null) {
      failure[field] = captured[field];
    }
  }
  if (isNonEmptyString(captured.errorCode)) {
    failure.errorCode = captured.errorCode;
  }
  const resolved = disposition === undefined ? dispositionOf(captured) :
    disposition;
  failure.deferRetry = resolveFailureDeferRetry(resolved, captured);
  if (resolved !== null) {
    failure[PARTICIPANT_ANSWER_DISPOSITION_FIELD] = resolved;
  }
  return failure;
}

/**
 * The PREPARE evidence of a successful PREPARE answer: it must name the
 * PREPARED state and the prepared digest (design 2.2, seam E).
 * @param {Object} answer - The PREPARE answer.
 * @return {Object} {preparedDigest, prepareIndex, prepareTerm}.
 */
function preparedEvidenceOf(value) {
  const answer = participantAnswerSnapshotOf(value);
  const evidence = answer === null ? null : completePrepareEvidenceOf(answer);
  if (answer?.success !== true ||
      answer.durable !== true ||
      answer.state !== PARTICIPANT_TRANSACTION_STATE.PREPARED ||
      answer.outcome !== PARTICIPANT_COMMIT_OUTCOME.UNKNOWN ||
      evidence === null) {
    throw participantFailureOf(QUERY_OPERATION.PREPARE,
      {...(answer || {}), error: QUERY_ERROR_MSG.PARTICIPANT_ANSWER_UNTYPED},
      PARTICIPANT_ANSWER_DISPOSITION.REFUSED);
  }
  return evidence;
}

function isValidCommittedAnswer(answer) {
  return answer?.success === true &&
    answer.durable === true &&
    answer.state === PARTICIPANT_TRANSACTION_STATE.COMMITTED &&
    answer.outcome === PARTICIPANT_COMMIT_OUTCOME.COMMITTED;
}

/**
 * A COMMIT answer is done only when it proves durable COMMITTED state and
 * COMMITTED outcome.
 * @param {Object} value - The COMMIT answer.
 * @return {Object} The answer.
 */
function committedAnswerOf(value) {
  const answer = participantAnswerSnapshotOf(value);
  if (!isValidCommittedAnswer(answer)) {
    throw participantFailureOf(QUERY_OPERATION.COMMIT,
      {...(answer || {}), error: QUERY_ERROR_MSG.PARTICIPANT_ANSWER_UNTYPED},
      PARTICIPANT_ANSWER_DISPOSITION.REFUSED);
  }
  return answer;
}

function beginAnswerOf(value) {
  const answer = participantAnswerSnapshotOf(value);
  if (answer?.success !== true || answer.durable !== false ||
      answer.state !== PARTICIPANT_TRANSACTION_STATE.ACTIVE ||
      answer.outcome !== PARTICIPANT_COMMIT_OUTCOME.UNKNOWN) {
    throw participantFailureOf(QUERY_OPERATION.BEGIN,
      {...(answer || {}), error: QUERY_ERROR_MSG.PARTICIPANT_ANSWER_UNTYPED},
      PARTICIPANT_ANSWER_DISPOSITION.REFUSED);
  }
  return answer;
}

/**
 * Whether a durable participant state satisfies a bound ROLLBACK decision
 * (either ROLLED_BACK or a durably REFUSED PREPARE row, which never mutates
 * to ROLLED_BACK and carries outcome NOT_COMMITTED).
 * @param {string|undefined|null} state - Participant state.
 * @return {boolean}
 */
function isBoundRollbackParticipantState(state) {
  return state === PARTICIPANT_TRANSACTION_STATE.ROLLED_BACK ||
    state === PARTICIPANT_TRANSACTION_STATE.REFUSED;
}

function isValidBoundRollbackAnswer(answer) {
  return answer?.success === true &&
    answer.durable === true &&
    isBoundRollbackParticipantState(answer.state) &&
    answer.outcome === PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED;
}

function isValidUnboundRollbackAnswer(answer) {
  return answer?.success === true &&
    answer.durable === false &&
    answer.state === PARTICIPANT_TRANSACTION_STATE.ABSENT &&
    answer.outcome === PARTICIPANT_COMMIT_OUTCOME.UNKNOWN;
}

function rolledBackAnswerOf(value, bound = true) {
  const answer = participantAnswerSnapshotOf(value);
  const valid = bound ?
    isValidBoundRollbackAnswer(answer) :
    isValidUnboundRollbackAnswer(answer);
  if (!valid) {
    throw participantFailureOf(QUERY_OPERATION.ROLLBACK,
      {...(answer || {}), error: QUERY_ERROR_MSG.PARTICIPANT_ANSWER_UNTYPED},
      PARTICIPANT_ANSWER_DISPOSITION.REFUSED);
  }
  return answer;
}

/**
 * Canonical terminal participant-answer validator shared across ordinary
 * transaction completion and release settlement:
 * - COMMIT requires success, durable, state=COMMITTED, outcome=COMMITTED
 *   and matching expected identity when provided.
 * - ROLLBACK requires success, durable, bound rollback state
 *   (ROLLED_BACK or REFUSED), outcome=NOT_COMMITTED and matching identity.
 * @param {string} decision - PARTICIPANT_TRANSACTION_DECISION.COMMIT or ROLLBACK.
 * @param {Object} value - Participant answer payload.
 * @param {Object|null} [expected=null] - Expected {operation, partitionId,
 *   transactionId, participantId}.
 * @return {boolean}
 */
function isTerminalParticipantDecisionAnswer(decision, value, expected = null) {
  const answer = participantAnswerSnapshotOf(value, expected);
  if (answer === null) {
    return false;
  }
  if (decision === PARTICIPANT_TRANSACTION_DECISION.COMMIT) {
    return isValidCommittedAnswer(answer);
  }
  if (decision === PARTICIPANT_TRANSACTION_DECISION.ROLLBACK) {
    return isValidBoundRollbackAnswer(answer);
  }
  return false;
}

const DURABLE_OUTCOME_OF_STATE = Object.freeze({
  [PARTICIPANT_TRANSACTION_STATE.PREPARED]:
    PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
  [PARTICIPANT_TRANSACTION_STATE.COMMITTED]:
    PARTICIPANT_COMMIT_OUTCOME.COMMITTED,
  [PARTICIPANT_TRANSACTION_STATE.ROLLED_BACK]:
    PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
  [PARTICIPANT_TRANSACTION_STATE.REFUSED]:
    PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
});
const VOLATILE_OUTCOME_STATES = Object.freeze(new Set([
  PARTICIPANT_TRANSACTION_STATE.ABSENT,
  PARTICIPANT_TRANSACTION_STATE.ACTIVE,
  PARTICIPANT_TRANSACTION_STATE.PREPARING,
]));

function transactionOutcomeAnswerOf(value) {
  const answer = participantAnswerSnapshotOf(value);
  const durableOutcome = DURABLE_OUTCOME_OF_STATE[answer?.state];
  const valid = answer?.success === true &&
    (answer.durable === true && durableOutcome === answer.outcome ||
      answer.durable === false && VOLATILE_OUTCOME_STATES.has(answer.state) &&
        answer.outcome === PARTICIPANT_COMMIT_OUTCOME.UNKNOWN);
  if (!valid) {
    throw participantFailureOf(QUERY_OPERATION.TRANSACTION_OUTCOME,
      {...(answer || {}), error: QUERY_ERROR_MSG.PARTICIPANT_ANSWER_UNTYPED},
      PARTICIPANT_ANSWER_DISPOSITION.REFUSED);
  }
  return answer;
}

/**
 * The delivery identity of one transaction-control message on a priority
 * control-plane partition: bound to the exact transaction and operation
 * (seam A), never to the session.
 * @param {Object} identity - {transactionId, partitionId, operation}.
 * @return {string|null} The delivery key, or null when incomplete.
 */
function participantDeliveryKeyOf({transactionId, partitionId, operation}) {
  const parts = [partitionId, transactionId, operation].map((part) =>
    (typeof part === 'string' ? part.trim() : ''));
  return parts.every((part) => part.length > 0) ? parts : null;
}

export {
  NON_RETRYABLE_TOPOLOGY_PARTICIPANT_FAILURE_CODES,
  beginAnswerOf,
  committedAnswerOf,
  dispositionOf,
  isIrrecoverableActiveParticipantSessionFailure,
  isNonRetryableTopologyParticipantFailure,
  isParticipantTransactionAnswer,
  isTerminalParticipantDecisionAnswer,
  participantDeliveryAnswerOf,
  participantDeliveryKeyOf,
  participantEntryIdOf,
  participantFailureOf,
  participantTransactionRequestOf,
  preparedEvidenceOf,
  rolledBackAnswerOf,
  transactionOutcomeAnswerOf,
};
