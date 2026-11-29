/** A discovered ID is an obligation, not an execution snapshot. Restore its
 * authority from the existing transaction row under the request FIFO. */
import {isCanonicalTransactionEpoch, PARTICIPANT_SET_STATE} from
  '../../constants/transactions.js';
import {participantSetTextOf, readParticipantSet} from
  './distributed-transaction-participant-set.js';
import {decisionRecordOfRow, RECORDED_DECISION_STATE, isRecordedDecision} from
  './distributed-transaction-decision.js';
import {validateRecoveredTransactionDecision} from
  './distributed-transaction-recovery-validation.js';
import {PARTICIPANT_STATUS, TRANSACTION_STATUS, TRANSACTION_DECISION_RECORDING} from
  './distributed-transaction-coordinator-constants.js';
import {PARTICIPANT_TRANSACTION_DECISION as DECISION} from
  '../../partition/partition-participant-transaction-constants.js';
import {QUERY_OPERATION} from '../query-constants.js';

const RECOVERY_AUTHORITY_LOG_MSG = Object.freeze({
  READ_UNAVAILABLE: 'Transaction authority read unavailable',
  FREEZE_UNRESOLVED: 'Transaction recovery freeze unresolved',
});

const TRANSACTION_AUTHORITY_STATE = Object.freeze({
  AVAILABLE: 'available', MISSING: 'missing', UNAVAILABLE: 'unavailable',
  INVALID: 'invalid', LEGACY: 'legacy_participant_set',
  // No authoritative read has answered for this obligation yet.
  NOT_READ: 'not_read',
});

const NOT_TERMINAL_SETTLED = Object.freeze({settled: false});

function invalidAuthorityRefusal(refused, error) {
  const dimension = error?.decisionDimension;
  return typeof dimension === 'string' && dimension.length > 0 ?
    {...refused, decisionDimension: dimension} :
    refused;
}

function terminalSettledStatusOf(row, pairs, record, participantRows) {
  if (row?.participant_set_state !== PARTICIPANT_SET_STATE.FROZEN ||
      !isRecordedDecision(record) || !Array.isArray(pairs) ||
      !Array.isArray(participantRows)) {
    return NOT_TERMINAL_SETTLED;
  }
  const frozenCount = Number(row.frozen_participant_count);
  if (frozenCount !== pairs.length ||
      record.participants.length !== pairs.length ||
      !record.participants.every(([id], index) => id === pairs[index][0])) {
    return NOT_TERMINAL_SETTLED;
  }
  const commitTerminal = row.status === TRANSACTION_STATUS.COMMITTED &&
    record.decision === DECISION.COMMIT;
  const rollbackTerminal = row.status === TRANSACTION_STATUS.ROLLED_BACK &&
    record.decision === DECISION.ROLLBACK;
  if (!commitTerminal && !rollbackTerminal) {
    return NOT_TERMINAL_SETTLED;
  }
  const participantStatus = commitTerminal ?
    PARTICIPANT_STATUS.COMMITTED :
    PARTICIPANT_STATUS.ROLLED_BACK;
  const txId = row.transaction_id;
  const byId = new Map();
  for (const participant of participantRows) {
    if (participant.transaction_id !== txId ||
        !participant.participant_id ||
        byId.has(participant.participant_id)) {
      return NOT_TERMINAL_SETTLED;
    }
    byId.set(participant.participant_id, participant);
  }
  const allTerminal = pairs.every(([participantId, partitionId]) => {
    const participant = byId.get(participantId);
    return participant && participant.partition_id === partitionId &&
      participant.status === participantStatus;
  });
  return allTerminal ?
    {settled: true, transactionStatus: row.status, participantStatus} :
    NOT_TERMINAL_SETTLED;
}

function isFullyTerminalTransactionRow(row, participantRows) {
  const txId = row?.transaction_id;
  if (typeof txId !== 'string' || txId.length === 0) return false;
  const pairs = readParticipantSet(txId, row.participant_set_text);
  if (!pairs) return false;
  const record = decisionRecordOfRow(row, txId);
  return terminalSettledStatusOf(row, pairs, record, participantRows).settled;
}

function restoredParticipants(tx, pairs, rows, terminalParticipantStatus = null) {
  if (!Array.isArray(rows)) return null;
  const byId = new Map();
  for (const row of rows) {
    if (row.transaction_id !== tx.transactionId || byId.has(row.participant_id) ||
        !pairs.some(([id, partition]) => id === row.participant_id &&
          partition === row.partition_id)) return null;
    byId.set(row.participant_id, row);
  }
  return new Map(pairs.map(([participantId, partitionId]) => {
    const row = byId.get(participantId);
    return [partitionId, {workflowId: tx.workflowId, transactionId: tx.transactionId,
      participantId, partitionKey: partitionId, participantKey: partitionId, partitionId,
      // A progress hint never suppresses an exact decision re-drive; only a
      // verified terminal row with all participants already terminal stays
      // terminal. No row is PREPARE evidence: the decision record alone
      // carries the digests a decision binds.
      status: terminalParticipantStatus ?? PARTICIPANT_STATUS.FAILED,
      createdAt: row?.created_at ?? tx.createdAt, updatedAt: row?.updated_at ?? tx.updatedAt}];
  }));
}

function resolveEffectiveAuthorityPairs(tx, row, durablePairs, frozen) {
  if (frozen || !(tx.participants instanceof Map) || tx.participants.size === 0) {
    if (frozen && tx.participants instanceof Map && tx.readOnlyParticipants instanceof Map) {
      for (const [partitionId, participant] of tx.participants.entries()) {
        if (!durablePairs.some(([, p]) => p === partitionId) &&
            !tx.readOnlyParticipants.has(partitionId)) {
          tx.readOnlyParticipants.set(partitionId, {
            ...participant,
            readOnly: true,
            status: PARTICIPANT_STATUS.ACTIVE,
          });
        }
      }
    }
    return {pairs: durablePairs, participantSetText: row.participant_set_text};
  }
  const participantSetText = participantSetTextOf(tx.transactionId, [
    ...durablePairs.map((pair) => pair[1]),
    ...tx.participants.keys(),
  ]);
  return {
    pairs: readParticipantSet(tx.transactionId, participantSetText),
    participantSetText,
  };
}

// What an AVAILABLE authoritative read establishes: the restored candidate,
// or the named state that holds it (a row without the admitted-set column is
// legacy authority, any other refusal is invalid).
function authorityCandidate(tx, payload) {
  const row = payload.transaction;
  const refused = {state: row?.participant_set_text == null ?
    TRANSACTION_AUTHORITY_STATE.LEGACY : TRANSACTION_AUTHORITY_STATE.INVALID};
  if (row?.transaction_id !== tx.transactionId || row.session_id !== tx.sessionId ||
      !isCanonicalTransactionEpoch(row.transaction_epoch) ||
      !Number.isFinite(row.timeout_deadline) || row.timeout_deadline < 0) return refused;
  const durablePairs = readParticipantSet(tx.transactionId, row.participant_set_text);
  const frozen = row.participant_set_state === PARTICIPANT_SET_STATE.FROZEN;
  const record = decisionRecordOfRow(row, tx.transactionId);
  if (!durablePairs || record.state === RECORDED_DECISION_STATE.INVALID ||
      (isRecordedDecision(record) && !frozen) || (tx.decision &&
        (!isRecordedDecision(record) || tx.decision.decisionText !== record.decisionText ||
          tx.decision.decisionDigest !== record.decisionDigest))) return refused;
  const {pairs, participantSetText} = resolveEffectiveAuthorityPairs(
    tx, row, durablePairs, frozen);
  const terminalSettled = terminalSettledStatusOf(
    row,
    pairs,
    record,
    payload.participants,
  );
  const participants = restoredParticipants(
    tx,
    pairs,
    payload.participants,
    terminalSettled.settled ? terminalSettled.participantStatus : null,
  );
  if (!participants) return refused;
  const candidate = {...tx, participants, transactionEpoch: row.transaction_epoch,
    transactionMode: row.transaction_mode, timeoutDeadline: row.timeout_deadline,
    participantSetState: row.participant_set_state, participantSetText,
    persistedParticipantSetText: row.participant_set_text,
    commitMode: row.commit_mode, frozenParticipantCount: row.frozen_participant_count,
    decision: isRecordedDecision(record) ? record : null, decisionReadState: record.state,
    status: terminalSettled.settled ?
      terminalSettled.transactionStatus :
      (frozen ? TRANSACTION_STATUS.PREPARING : TRANSACTION_STATUS.ACTIVE)};
  try {
    validateRecoveredTransactionDecision(candidate, row);
  } catch (error) {
    // The one recovered-decision validator refuses the restored state.
    return invalidAuthorityRefusal(refused, error);
  }
  return {state: TRANSACTION_AUTHORITY_STATE.AVAILABLE, candidate};
}

async function readRecoveryAuthority(coordinator, tx) {
  let payload;
  try {
    payload = await coordinator.readTransactionRecoveryState?.(tx.transactionId);
  } catch (error) {
    coordinator.logger?.warn?.(RECOVERY_AUTHORITY_LOG_MSG.READ_UNAVAILABLE, {
      transactionId: tx.transactionId, error: error?.message});
  }
  return payload?.state === TRANSACTION_AUTHORITY_STATE.AVAILABLE ?
    authorityCandidate(tx, payload) :
    {state: payload?.state ?? TRANSACTION_AUTHORITY_STATE.UNAVAILABLE};
}

async function refreshRecoveryAuthority(coordinator, tx) {
  const authority = await readRecoveryAuthority(coordinator, tx);
  if (authority.state !== TRANSACTION_AUTHORITY_STATE.AVAILABLE) {
    tx.decisionReadState = authority.state;
    if (typeof authority.decisionDimension === 'string') {
      tx.decisionReadDimension = authority.decisionDimension;
    } else {
      delete tx.decisionReadDimension;
    }
    return false;
  }
  delete tx.decisionReadDimension;
  Object.assign(tx, authority.candidate);
  return true;
}

// An undecided transaction is rolled back once its own live session asks for
// it or its persisted deadline has passed; before that it is held.
function canRollBackUndecidedRecovery(coordinator, tx, options) {
  return options?.allowLiveSessionRollback === true ||
    Boolean(coordinator.isTransactionBudgetExceeded(tx));
}

// Recovery never commits an undecided transaction: the PREPARE digests a
// COMMIT binds are durable only in a decision record, which only the
// coordinator that received every PREPARE answer writes. An undecided row is
// rolled back (freezing it first when OPEN); a decided one is driven forward.
async function redriveAuthoritativeRecovery(coordinator, tx, options = {}) {
  const held = () => ({path: null, result: coordinator.buildDecisionInDoubtResult(tx)});
  if (!await refreshRecoveryAuthority(coordinator, tx)) return held();
  if (!tx.decision) {
    if (!canRollBackUndecidedRecovery(coordinator, tx, options)) {
      return held();
    }
    try {
      await coordinator.freezeParticipantSet(tx);
    } catch (error) {
      coordinator.logger?.warn?.(RECOVERY_AUTHORITY_LOG_MSG.FREEZE_UNRESOLVED, {
        transactionId: tx.transactionId, error: error?.message});
      return held();
    }
    if (await coordinator.recordTransactionDecision(tx, DECISION.ROLLBACK) !==
      TRANSACTION_DECISION_RECORDING.RECORDED) return held();
  }
  const commit = tx.decision.decision === DECISION.COMMIT;
  const result = commit ? await coordinator.completeCommitDecision(tx) :
    await coordinator.completeRollbackDecision(tx);
  if (result.success === true) {
    tx.recoveryDiscovered = false;
    coordinator.recoveredTransactionIds.delete(tx.transactionId);
  }
  return {path: commit ? QUERY_OPERATION.COMMIT : QUERY_OPERATION.ROLLBACK, result};
}

export {
  TRANSACTION_AUTHORITY_STATE,
  isFullyTerminalTransactionRow,
  redriveAuthoritativeRecovery,
};
