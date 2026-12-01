/**
 * The decision protocol of the distributed transaction coordinator (TX1
 * design revision 10, sections 2.3, 2.4, 4 and 11.2; owner decisions
 * 2026-10-10: prepare-first, query retains persistence, decisions, wire
 * behaviour and recovery).
 *
 * Every coordinator-managed transaction prepares before its decision, a
 * single participant included (the ONE_PHASE_COMMIT fast path is retired).
 * Each participant's positive PREPARE answer (prepared digest, index, term)
 * is validated, and its prepared digest is held by this coordinator until
 * the decision record carries it: no other durable record retains it. The
 * decision is one insert-once record written before any decision fanout; a
 * coordinator that does not land it follows the decision recorded first,
 * and with neither it fans out nothing (in doubt). Only the coordinator that
 * received every PREPARE answer can therefore record COMMIT.
 *
 * After a COMMIT decision the transaction only moves forward: no budget,
 * lost answer or participant failure rolls it back, it never becomes FAILED
 * and it is never prepared again; the caller learns the commit point was
 * reached and recovery completes it. A ROLLBACK reaches a participant bound
 * to its recorded decision whenever a PREPARE may have been sent to the
 * transaction; an unbound ROLLBACK only discards volatile staging that no
 * PREPARE was sent for.
 *
 * @module query/distributed/distributed-transaction-decision-protocol
 */

import {
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_OPERATION,
} from '../query-constants.js';
import {
  PARTICIPANT_TRANSACTION_DECISION,
  PARTICIPANT_TRANSACTION_REFUSAL_CAUSE,
} from '../../partition/partition-participant-transaction-constants.js';
import {
  LOCKING_READ_ERROR_CODE,
  LOCKING_READ_ERROR_MSG,
  LOCKING_READ_SQL_STATE,
} from '../sql-locking-read-constants.js';
import {clearTransactionMemoryReservations} from
  '../../partition/partition-locking-read-reservation.js';
import {
  PARTICIPANT_STATUS,
  TRANSACTION_DECISION_LOG_MSG,
  TRANSACTION_DECISION_RECORDING,
  TRANSACTION_STATUS,
} from './distributed-transaction-coordinator-constants.js';
import {
  adoptRecordedTransactionDecision,
  canRecordExpiredUndecidedRollback,
  participantDecisionBindingOf,
  recordTransactionDecision,
} from './distributed-transaction-decision.js';
import {participantIdentityOf} from './distributed-transaction-identity.js';
import {buildFrozenTransactionDecision} from './distributed-transaction-commit-mode.js';
import {
  COMMIT_POINT_REACHED_FIELD,
  noteCommitPoint,
} from './distributed-transaction-commit-point.js';
import {reportTransactionBudgetSpent} from
  './distributed-transaction-protocol.js';
import {completePrepareEvidenceOf} from
  './distributed-transaction-prepare-evidence.js';
import {
  finalizeTransactionTelemetry,
  noteMetadataMutation,
  noteMetadataPersistElapsed,
  noteTransactionFailure,
  noteTransactionSubPhase,
} from './distributed-transaction-telemetry.js';
import {
  TRANSACTION_FAILURE_REFUSAL,
  TRANSACTION_METADATA_PERSIST_PURPOSE,
  TRANSACTION_SUB_PHASE,
} from '../../diagnostics/transaction-telemetry-collection.js';
import {readTelemetryClockMs} from '../../diagnostics/telemetry-histogram.js';

const {COMMIT, ROLLBACK} = PARTICIPANT_TRANSACTION_DECISION;
const NO_PARTICIPANT_FAILURES = Object.freeze([]);
const SETTLED_STATUS_FULFILLED = 'fulfilled';
const SETTLED_STATUS_REJECTED = 'rejected';
const PREPARE_SENT_TRANSACTION_STATUS = Object.freeze(new Set([
  TRANSACTION_STATUS.PREPARING,
  TRANSACTION_STATUS.PREPARED,
]));

async function settleAllOrThrow(promises) {
  const settled = await Promise.allSettled(promises);
  const rejected = settled.find(
    (entry) => entry.status === SETTLED_STATUS_REJECTED,
  );
  if (rejected) {
    throw rejected.reason;
  }
  return settled.map((entry) => entry.value);
}

function progressStatusForDecision(decision) {
  return decision === COMMIT ?
    TRANSACTION_STATUS.COMMITTING :
    TRANSACTION_STATUS.ROLLING_BACK;
}

function resolveAppliedDecisionStatus(tx, decision) {
  if (decision === COMMIT && tx.participants.size === 0) {
    return tx.decisionReadState === undefined ?
      TRANSACTION_STATUS.COMMITTED :
      tx.status;
  }
  if (
    tx.status === TRANSACTION_STATUS.COMMITTED ||
    tx.status === TRANSACTION_STATUS.ROLLED_BACK
  ) {
    return tx.status;
  }
  return progressStatusForDecision(decision);
}

function applyDecisionProgressState(coordinator, tx) {
  const decision = tx?.decision?.decision;
  if (decision !== COMMIT && decision !== ROLLBACK) {
    return;
  }
  const targetStatus = resolveAppliedDecisionStatus(tx, decision);
  if (decision !== COMMIT || tx.participants.size > 0) {
    noteCommitPoint(tx, targetStatus);
  }
  if (targetStatus !== tx.status) {
    tx.status = targetStatus;
    tx.updatedAt = coordinator.now();
  }
}

/**
 * Retain the prepared digest a participant's validated PREPARE answer
 * carried on its in-memory participant record: the entry the decision
 * record will name for it.
 * @param {Object} participant - The participant record.
 * @param {*} answer - The participant's PREPARE evidence.
 */
function retainPrepareEvidence(participant, answer) {
  const evidence = completePrepareEvidenceOf(answer);
  if (evidence === null) {
    const error = new Error(QUERY_ERROR_MSG.PARTICIPANT_ANSWER_UNTYPED);
    error.errorCode = QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE;
    throw error;
  }
  participant.preparedDigest = evidence.preparedDigest;
}

function rolledBackCommitFailure(preparation) {
  if (preparation?.timedOut === true) {
    return {errorCode: QUERY_ERROR_CODE.TIMEOUT,
      error: QUERY_ERROR_MSG.QUERY_TIMEOUT};
  }
  const failed = preparation?.failedParticipants || [];
  const lockEntry = failed.find((entry) =>
    entry.refusalCause === PARTICIPANT_TRANSACTION_REFUSAL_CAUSE.LOCK_CONFLICT);
  if (lockEntry) {
    return {
      errorCode: LOCKING_READ_ERROR_CODE.LOCK_NOT_AVAILABLE,
      code: LOCKING_READ_ERROR_CODE.LOCK_NOT_AVAILABLE,
      sqlState: LOCKING_READ_SQL_STATE.LOCK_NOT_AVAILABLE,
      conflict: true,
      retryable: true,
      error: LOCKING_READ_ERROR_MSG.LOCK_CONFLICT,
    };
  }
  const conflicted = failed.some((entry) =>
    entry.refusalCause === PARTICIPANT_TRANSACTION_REFUSAL_CAUSE.CONFLICT);
  return conflicted ?
    {errorCode: QUERY_ERROR_CODE.TRANSACTION_CONFLICT,
      error: QUERY_ERROR_MSG.TRANSACTION_CONFLICT} :
    {errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      error: QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE};
}

// The first refusal cause a failed participant named (telemetry, D11).
function firstRefusalCauseOf(failedParticipants) {
  for (const entry of failedParticipants) {
    if (typeof entry.refusalCause === 'string') return entry.refusalCause;
  }
  return TRANSACTION_FAILURE_REFUSAL.NOT_REFUSED;
}

// Telemetry reads what the answer will name before the rollback fan-out can
// end the transaction; the answer's own fields stay where they are computed,
// after the rollback. The stage recorded is the one the failure was decided
// in: the stage a preparing drive reached, or, for a drive of a decision
// recorded earlier (preparation null), the transaction's stage now.
function noteRolledBackCommitFailure(tx, preparation) {
  const prepared = preparation !== null;
  noteTransactionFailure(tx, {
    stage: prepared ? preparation.stage : tx.status,
    refusalCause: prepared ? firstRefusalCauseOf(preparation.failedParticipants) :
      TRANSACTION_FAILURE_REFUSAL.NOT_REFUSED,
    errorCode: rolledBackCommitFailure(preparation).errorCode,
  });
}

function commitSuccessResult(coordinator, tx) {
  return {
    success: true,
    operation: QUERY_OPERATION.COMMIT,
    transactionId: tx.transactionId,
    participants: coordinator.getOrderedParticipantIds(tx),
    transactionMode: tx.transactionMode,
    commitMode: tx.commitMode,
    decisionTrace: tx.decisionTrace.map((entry) => ({...entry})),
  };
}

function isUnregisteredReadOnlyTransaction(tx) {
  return Boolean(
    tx &&
    tx.recoveryDiscovered !== true &&
    tx.transactionRowInserted !== true &&
    tx.participants.size === 0,
  );
}

function endTransaction(coordinator, tx, options = {}) {
  finalizeTransactionTelemetry(coordinator, tx, tx.status);
  if (coordinator.transactionsBySession.get(tx.sessionId) === tx) {
    if (tx.recoveryDiscovered === true &&
        tx.status === TRANSACTION_STATUS.ROLLED_BACK) {
      coordinator.recordSettledRecoveryRollback?.(tx);
    }
    coordinator.transactionsBySession.delete(tx.sessionId);
    if (options.recordEnded !== false) {
      coordinator.endedTransactions?.record(tx);
    }
  }
  if (tx.transactionRowInserted !== true &&
      coordinator.workflowCoordinator.getWorkflowById(tx.workflowId) === tx) {
    coordinator.workflowCoordinator.removeWorkflow(tx.workflowId);
  }
  clearTransactionMemoryReservations(tx.transactionId);
}

function zeroRollbackResult(coordinator, tx) {
  return {
    success: true,
    operation: QUERY_OPERATION.ROLLBACK,
    transactionId: tx.transactionId,
    participants: coordinator.getOrderedParticipantIds(tx),
    failedParticipants: NO_PARTICIPANT_FAILURES,
    participantFailures: NO_PARTICIPANT_FAILURES,
    firstFailedParticipant: null,
  };
}

async function completeUnregisteredReadOnlyRollback(coordinator, tx) {
  const settlementStartedAtMs = readTelemetryClockMs();
  await coordinator.releaseReadOnlyParticipants(tx);
  tx.status = TRANSACTION_STATUS.ROLLED_BACK;
  tx.updatedAt = coordinator.now();
  tx[COMMIT_POINT_REACHED_FIELD] = false;
  noteTransactionSubPhase(coordinator, tx, TRANSACTION_SUB_PHASE.SETTLEMENT, settlementStartedAtMs);
  endTransaction(coordinator, tx);
  return zeroRollbackResult(coordinator, tx);
}

function resolveRollbackDecision(coordinator, tx) {
  if (tx.decision?.decision === COMMIT) {
    return coordinator.completeCommitDecision(tx).then(() => ({
      ...zeroRollbackResult(coordinator, tx),
      success: false,
      errorCode: QUERY_ERROR_CODE.TRANSACTION_COMMIT_DECIDED,
      error: QUERY_ERROR_MSG.TRANSACTION_COMMIT_DECIDED,
    }));
  }
  return tx.decision ?
    coordinator.completeRollbackDecision(tx) :
    coordinator.runRollbackStage(tx, (partitionId) =>
      participantIdentityOf(tx, partitionId));
}

async function settleInDoubtRollback(coordinator, tx) {
  await coordinator.releaseReadOnlyParticipants(tx);
  if (tx.participants.size === 0) {
    endTransaction(coordinator, tx);
    return zeroRollbackResult(coordinator, tx);
  }
  return {
    ...coordinator.buildDecisionInDoubtResult(tx),
    operation: QUERY_OPERATION.ROLLBACK,
  };
}

async function prepareEnlistedParticipantsForDecision(coordinator, tx,
  timedOut) {
  if (!PREPARE_SENT_TRANSACTION_STATUS.has(tx.status)) {
    await coordinator.setTransactionStatus(tx, TRANSACTION_STATUS.PREPARING,
      TRANSACTION_METADATA_PERSIST_PURPOSE.PREPARING);
  }
  const failedParticipants = await coordinator.runPrepareStage(tx);
  if (failedParticipants.length > 0) {
    return {decision: ROLLBACK, stage: TRANSACTION_STATUS.PREPARING,
      failedParticipants,
      timedOut: coordinator.hasTimeoutFailure(failedParticipants)};
  }
  if (coordinator.isTransactionBudgetExceeded(tx)) {
    return timedOut();
  }
  return {decision: COMMIT, stage: TRANSACTION_STATUS.PREPARED,
    failedParticipants: [], timedOut: false};
}

const distributedTransactionDecisionProtocolMethods = {
  /**
   * Record the transaction's decision once (see
   * distributed-transaction-decision.js).
   * @param {Object} tx - Transaction state.
   * @param {string} decision - COMMIT or ROLLBACK.
   * @return {Promise<string>} A TRANSACTION_DECISION_RECORDING state.
   */
  async recordTransactionDecision(tx, decision) {
    const startedAtMs = readTelemetryClockMs();
    noteMetadataMutation(tx, TRANSACTION_METADATA_PERSIST_PURPOSE.DECISION_AND_COMMITTING);
    try {
      const outcome = await recordTransactionDecision(this, tx, decision);
      if (outcome === TRANSACTION_DECISION_RECORDING.RECORDED) {
        applyDecisionProgressState(this, tx);
      }
      return outcome;
    } finally {
      noteMetadataPersistElapsed(this, tx,
        TRANSACTION_METADATA_PERSIST_PURPOSE.DECISION_AND_COMMITTING,
        readTelemetryClockMs() - startedAtMs);
      noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.DECISION, startedAtMs);
    }
  },

  /**
   * Run the prepare stage over every participant this coordinator does not
   * hold PREPARED, retaining the digest each answered.
   * @param {Object} tx - Transaction state.
   * @param {Object} options - {skipBudgetEnforcement}.
   * @return {Promise<Object[]>} Failed participant entries.
   */
  async runPrepareStage(tx, options = {}) {
    const participantKeys = this.getPrepareParticipantKeys(tx);
    if (participantKeys.length === 0 && tx.participants.size > 0) {
      return [];
    }
    const startedAtMs = readTelemetryClockMs();
    try {
      return await this.executeParticipantStage(
        tx,
        PARTICIPANT_STATUS.PREPARING,
        PARTICIPANT_STATUS.PREPARED,
        async (partitionId, participant) => retainPrepareEvidence(participant,
          await this.prepareParticipant(tx.sessionId, partitionId,
            participantIdentityOf(tx, partitionId))),
        {
          participantKeys,
          skipBudgetEnforcement: options.skipBudgetEnforcement === true,
          persistPurpose: TRANSACTION_METADATA_PERSIST_PURPOSE.PREPARING,
        },
      );
    } finally {
      noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.PREPARE_FANOUT, startedAtMs);
    }
  },

  async releaseReadOnlyParticipants(tx) {
    if (!tx) return;
    if (tx.inFlightReadOnlyReleasePromise) {
      await tx.inFlightReadOnlyReleasePromise;
      return;
    }
    const entries = tx.readOnlyParticipants instanceof Map ?
      Array.from(tx.readOnlyParticipants.values()).filter(
        (participant) => participant.status !== PARTICIPANT_STATUS.ROLLED_BACK,
      ) :
      [];
    if (entries.length === 0) return;
    const releasePromise = (async () => {
      const settled = await Promise.allSettled(
        entries.map((participant) =>
          this.executeParticipantOperationWithRetry(
            tx,
            PARTICIPANT_STATUS.ROLLING_BACK,
            participant.partitionId,
            () => this.rollbackParticipant(
              tx.sessionId,
              participant.partitionId,
              participantIdentityOf(tx, participant.partitionId),
            ),
            {skipBudgetEnforcement: true},
          ),
        ),
      );
      for (let index = 0; index < settled.length; index += 1) {
        if (settled[index].status === SETTLED_STATUS_FULFILLED) {
          entries[index].status = PARTICIPANT_STATUS.ROLLED_BACK;
          entries[index].updatedAt = this.now();
        } else {
          this.logger?.warn?.(
            TRANSACTION_DECISION_LOG_MSG.VOLATILE_READ_CLEANUP_FAILED,
            {
              transactionId: tx.transactionId,
              partitionId: entries[index].partitionId,
              error: settled[index].reason?.message ??
                String(settled[index].reason),
            },
          );
        }
      }
    })();
    tx.inFlightReadOnlyReleasePromise = releasePromise;
    try {
      await releasePromise;
    } finally {
      if (tx.inFlightReadOnlyReleasePromise === releasePromise) {
        tx.inFlightReadOnlyReleasePromise = null;
      }
    }
  },

  /**
   * Prepare every participant and say which decision the evidence allows:
   * COMMIT only when every participant's PREPARE resolved, ROLLBACK when any
   * failed or the budget is spent before the decision.
   * @param {Object} tx - Transaction state.
   * @return {Promise<Object>} {decision, stage, failedParticipants,
   *   timedOut}.
   */
  async prepareForDecision(tx) {
    const timedOut = () => {
      reportTransactionBudgetSpent(this, tx, tx.status);
      return {decision: ROLLBACK, stage: tx.status, failedParticipants: [],
        timedOut: true};
    };
    if (this.isTransactionBudgetExceeded(tx)) {
      return timedOut();
    }
    if (tx.participants.size === 0) {
      return {decision: COMMIT, stage: tx.status, failedParticipants: [],
        timedOut: false};
    }
    return prepareEnlistedParticipantsForDecision(this, tx, timedOut);
  },

  /**
   * Drive one transaction through the commit protocol: prepare-first, the
   * insert-once decision, then the decision's fanout. A transaction that
   * already holds a recorded decision only drives it.
   * @param {Object} tx - Transaction state.
   * @return {Promise<Object>} Commit result.
   */
  async runCommitProtocol(tx) {
    if (!tx.decision && (tx.status === TRANSACTION_STATUS.COMMITTING ||
        tx[COMMIT_POINT_REACHED_FIELD])) {
      // COMMITTING proves a decision may exist, never what it contains.
      if (await adoptRecordedTransactionDecision(this, tx) !==
          TRANSACTION_DECISION_RECORDING.RECORDED) {
        await this.releaseReadOnlyParticipants(tx);
        return this.buildDecisionInDoubtResult(tx);
      }
      applyDecisionProgressState(this, tx);
    }
    if (tx.decision) {
      return this.driveTransactionDecision(tx, null);
    }
    const preparation = await this.prepareForDecision(tx);
    if (await this.recordTransactionDecision(tx, preparation.decision) !==
        TRANSACTION_DECISION_RECORDING.RECORDED) {
      await this.releaseReadOnlyParticipants(tx);
      return this.buildDecisionInDoubtResult(tx);
    }
    return this.driveTransactionDecision(tx, preparation);
  },

  /**
   * Fan out the recorded decision.
   * @param {Object} tx - Transaction state (its recorded decision).
   * @param {Object|null} preparation - What prepareForDecision found, when
   *   this coordinator prepared the transaction.
   * @return {Promise<Object>} Commit result.
   */
  async driveTransactionDecision(tx, preparation) {
    if (tx.decision.decision === COMMIT) {
      return this.completeCommitDecision(tx);
    }
    noteRolledBackCommitFailure(tx, preparation);
    const rollback = await this.completeRollbackDecision(tx);
    const failedParticipants = preparation?.failedParticipants || [];
    return {
      success: false,
      operation: QUERY_OPERATION.COMMIT,
      transactionId: tx.transactionId,
      participants: this.getOrderedParticipantIds(tx),
      failedParticipants,
      participantFailures: failedParticipants,
      firstFailedParticipant: failedParticipants[0] ?? null,
      rollbackFailedParticipants: rollback.failedParticipants || [],
      stage: preparation?.stage ?? tx.status,
      ...rolledBackCommitFailure(preparation),
    };
  },

  async completeUnregisteredReadOnlyCommit(tx) {
    const settlementStartedAtMs = readTelemetryClockMs();
    if (this.isTransactionBudgetExceeded(tx)) {
      const stage = tx.status;
      reportTransactionBudgetSpent(this, tx, stage);
      noteTransactionFailure(tx, {
        stage,
        refusalCause: TRANSACTION_FAILURE_REFUSAL.NOT_REFUSED,
        errorCode: QUERY_ERROR_CODE.TIMEOUT,
      });
      await this.releaseReadOnlyParticipants(tx);
      noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.SETTLEMENT, settlementStartedAtMs);
      tx.status = TRANSACTION_STATUS.ROLLED_BACK;
      tx.updatedAt = this.now();
      tx[COMMIT_POINT_REACHED_FIELD] = false;
      endTransaction(this, tx);
      return {
        success: false, operation: QUERY_OPERATION.COMMIT, transactionId: tx.transactionId,
        participants: this.getOrderedParticipantIds(tx),
        failedParticipants: NO_PARTICIPANT_FAILURES,
        participantFailures: NO_PARTICIPANT_FAILURES,
        firstFailedParticipant: null, rollbackFailedParticipants: NO_PARTICIPANT_FAILURES,
        stage, errorCode: QUERY_ERROR_CODE.TIMEOUT, error: QUERY_ERROR_MSG.QUERY_TIMEOUT,
      };
    }
    Object.assign(tx, buildFrozenTransactionDecision({
      transactionMode: tx.transactionMode, participantCount: 0, decidedAt: this.now(),
    }));
    tx[COMMIT_POINT_REACHED_FIELD] = false;
    await this.releaseReadOnlyParticipants(tx);
    tx.status = TRANSACTION_STATUS.COMMITTED;
    tx.updatedAt = this.now();
    noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.SETTLEMENT, settlementStartedAtMs);
    endTransaction(this, tx);
    return commitSuccessResult(this, tx);
  },

  /**
   * Complete a recorded COMMIT: the commit point is reached, every
   * participant not yet COMMITTED is sent the COMMIT bound to the decision,
   * and a failure leaves the transaction COMMITTING for recovery.
   * @param {Object} tx - Transaction state.
   * @return {Promise<Object>} Commit result.
   */
  async completeCommitDecision(tx) {
    if (tx.participants.size === 0) {
      const settlementStartedAtMs = readTelemetryClockMs();
      tx[COMMIT_POINT_REACHED_FIELD] = false;
      const pendingZeroCommit = [
        this.releaseReadOnlyParticipants(tx),
      ];
      if (tx.status !== TRANSACTION_STATUS.COMMITTED) {
        pendingZeroCommit.push(this.setTransactionStatus(tx, TRANSACTION_STATUS.COMMITTED,
          TRANSACTION_METADATA_PERSIST_PURPOSE.SETTLEMENT));
      }
      await settleAllOrThrow(pendingZeroCommit);
      noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.SETTLEMENT, settlementStartedAtMs);
      endTransaction(this, tx);
      return commitSuccessResult(this, tx);
    }
    if (
      tx.status !== TRANSACTION_STATUS.COMMITTING &&
      tx.status !== TRANSACTION_STATUS.COMMITTED
    ) {
      await this.setTransactionStatus(tx, TRANSACTION_STATUS.COMMITTING,
        TRANSACTION_METADATA_PERSIST_PURPOSE.DECISION_AND_COMMITTING);
    }
    const participantKeys = this.getCommitParticipantKeys(tx);
    const startedAtMs = readTelemetryClockMs();
    const failedParticipants =
      participantKeys.length === 0 && tx.participants.size > 0 ? [] :
        await this.executeParticipantStage(
          tx,
          PARTICIPANT_STATUS.COMMITTING,
          PARTICIPANT_STATUS.COMMITTED,
          (partitionId) => this.commitParticipant(tx.sessionId, partitionId, {
            ...participantIdentityOf(tx, partitionId),
            ...participantDecisionBindingOf(tx, partitionId),
          }),
          {participantKeys, skipBudgetEnforcement: true,
            batchParticipantPersistence: true,
            persistPurpose: TRANSACTION_METADATA_PERSIST_PURPOSE.SETTLEMENT},
        );
    noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.COMMIT_FANOUT, startedAtMs);
    if (failedParticipants.length > 0) {
      this.reportRefusedCommitDecision(tx, failedParticipants);
      await this.releaseReadOnlyParticipants(tx);
      return {
        ...this.buildParticipantFailureResult(
          tx,
          QUERY_OPERATION.COMMIT,
          TRANSACTION_STATUS.COMMITTING,
          failedParticipants,
        ),
        deferred: true,
        commitMode: tx.commitMode,
      };
    }
    const settlementStartedAtMs = readTelemetryClockMs();
    const pendingCommit = [
      this.releaseReadOnlyParticipants(tx),
    ];
    if (tx.status !== TRANSACTION_STATUS.COMMITTED) {
      pendingCommit.push(this.setTransactionStatus(tx, TRANSACTION_STATUS.COMMITTED,
        TRANSACTION_METADATA_PERSIST_PURPOSE.SETTLEMENT));
    }
    await settleAllOrThrow(pendingCommit);
    noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.SETTLEMENT, settlementStartedAtMs);
    endTransaction(this, tx);
    return commitSuccessResult(this, tx);
  },

  /**
   * A participant that answered a recorded COMMIT with a definitive refusal
   * is an atomicity alarm: it is reported, and the transaction stays
   * COMMITTING (the decision stands).
   * @param {Object} tx - Transaction state.
   * @param {Object[]} failedParticipants - The commit stage's failures.
   */
  reportRefusedCommitDecision(tx, failedParticipants) {
    const refused = failedParticipants.filter((entry) =>
      typeof entry.failureCode === 'string' && entry.failureCode.length > 0);
    if (refused.length > 0) {
      this.logger?.error?.(
        TRANSACTION_DECISION_LOG_MSG.COMMIT_REFUSED_BY_PARTICIPANT, {
          transactionId: tx.transactionId,
          refused,
        });
    }
  },

  /**
   * Complete a recorded ROLLBACK: every participant not yet ROLLED_BACK is
   * sent the ROLLBACK bound to the decision.
   * @param {Object} tx - Transaction state.
   * @return {Promise<Object>} Rollback result.
   */
  async completeRollbackDecision(tx) {
    return this.runRollbackStage(tx, (partitionId) => ({
      ...participantIdentityOf(tx, partitionId),
      ...participantDecisionBindingOf(tx, partitionId),
    }));
  },

  /**
   * Roll back across every participant not yet ROLLED_BACK.
   * @param {Object} tx - Transaction state.
   * @param {Function} requestOf - The request one participant's ROLLBACK
   *   carries.
   * @return {Promise<Object>} Rollback result.
   */
  async runRollbackStage(tx, requestOf) {
    if (tx.participants.size === 0) {
      const settlementStartedAtMs = readTelemetryClockMs();
      const pendingZeroRollback = [
        this.releaseReadOnlyParticipants(tx),
      ];
      if (tx.status !== TRANSACTION_STATUS.ROLLED_BACK) {
        pendingZeroRollback.push(this.setTransactionStatus(tx, TRANSACTION_STATUS.ROLLED_BACK,
          TRANSACTION_METADATA_PERSIST_PURPOSE.SETTLEMENT));
      }
      await settleAllOrThrow(pendingZeroRollback);
      noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.SETTLEMENT, settlementStartedAtMs);
      endTransaction(this, tx);
      return zeroRollbackResult(this, tx);
    }
    if (
      tx.status !== TRANSACTION_STATUS.ROLLING_BACK &&
      tx.status !== TRANSACTION_STATUS.ROLLED_BACK
    ) {
      await this.setTransactionStatus(tx, TRANSACTION_STATUS.ROLLING_BACK,
        TRANSACTION_METADATA_PERSIST_PURPOSE.DECISION_AND_COMMITTING);
    }
    const rollbackParticipantKeys = this.getRollbackParticipantKeys(tx);
    const startedAtMs = readTelemetryClockMs();
    const rollbackFailures =
      rollbackParticipantKeys.length === 0 && tx.participants.size > 0 ? [] :
        await this.executeParticipantStage(
          tx,
          PARTICIPANT_STATUS.ROLLING_BACK,
          PARTICIPANT_STATUS.ROLLED_BACK,
          (partitionId) => this.rollbackParticipant(tx.sessionId, partitionId,
            requestOf(partitionId)),
          {participantKeys: rollbackParticipantKeys,
            batchParticipantPersistence: true,
            persistPurpose: TRANSACTION_METADATA_PERSIST_PURPOSE.SETTLEMENT},
        );
    noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.ROLLBACK_FANOUT, startedAtMs);
    if (rollbackFailures.length > 0) {
      await this.releaseReadOnlyParticipants(tx);
      if (
        tx.status !== TRANSACTION_STATUS.ROLLING_BACK &&
        tx.status !== TRANSACTION_STATUS.ROLLED_BACK
      ) {
        await this.setTransactionStatus(tx, TRANSACTION_STATUS.ROLLING_BACK,
          TRANSACTION_METADATA_PERSIST_PURPOSE.DECISION_AND_COMMITTING);
      }
    } else {
      const settlementStartedAtMs = readTelemetryClockMs();
      const pendingRollback = [
        this.releaseReadOnlyParticipants(tx),
      ];
      if (tx.status !== TRANSACTION_STATUS.ROLLED_BACK) {
        pendingRollback.push(this.setTransactionStatus(tx, TRANSACTION_STATUS.ROLLED_BACK,
          TRANSACTION_METADATA_PERSIST_PURPOSE.SETTLEMENT));
      }
      await settleAllOrThrow(pendingRollback);
      noteTransactionSubPhase(this, tx, TRANSACTION_SUB_PHASE.SETTLEMENT,
        settlementStartedAtMs);
      endTransaction(this, tx);
    }
    return {
      success: rollbackFailures.length === 0,
      operation: QUERY_OPERATION.ROLLBACK,
      transactionId: tx.transactionId,
      participants: this.getOrderedParticipantIds(tx),
      failedParticipants: rollbackFailures,
      participantFailures: rollbackFailures,
      firstFailedParticipant: rollbackFailures[0] ?? null,
      errorCode:
        rollbackFailures.length > 0 ?
          QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE :
          undefined,
      error:
        rollbackFailures.length > 0 ?
          QUERY_ERROR_MSG.DISTRIBUTED_PARTICIPANT_FAILURE :
          undefined,
    };
  },

  /**
   * Roll one transaction back. A transaction whose COMMIT is decided is
   * never rolled back. The exact admitted set is frozen and ROLLBACK is
   * recorded insert-once before its fanout (a COMMIT recorded first is
   * followed instead). Bound rollback tombstones late admitted requests.
   * @param {Object} tx - Transaction state.
   * @return {Promise<Object>} Rollback result.
   */
  async runRollbackProtocol(tx) {
    if (isUnregisteredReadOnlyTransaction(tx)) {
      return completeUnregisteredReadOnlyRollback(this, tx);
    }
    if (!tx.decision && (tx.status === TRANSACTION_STATUS.COMMITTING ||
        tx[COMMIT_POINT_REACHED_FIELD])) {
      if (await adoptRecordedTransactionDecision(this, tx) !==
          TRANSACTION_DECISION_RECORDING.RECORDED &&
          !canRecordExpiredUndecidedRollback(this, tx)) {
        return settleInDoubtRollback(this, tx);
      }
      applyDecisionProgressState(this, tx);
    }
    if (!tx.decision) {
      await this.freezeParticipantSet(tx, {advanceToPreparing: false});
    }
    if (!tx.decision &&
        await this.recordTransactionDecision(tx, ROLLBACK) !==
          TRANSACTION_DECISION_RECORDING.RECORDED) {
      return settleInDoubtRollback(this, tx);
    }
    return resolveRollbackDecision(this, tx);
  },

  /**
   * The answer when no decision could be established: nothing was fanned
   * out, the transaction keeps its status for recovery, and the caller
   * cannot be told it did not commit.
   * @param {Object} tx - Transaction state.
   * @return {Object} The failure result.
   */
  buildDecisionInDoubtResult(tx) {
    return {
      success: false,
      operation: QUERY_OPERATION.COMMIT,
      transactionId: tx.transactionId,
      participants: this.getOrderedParticipantIds(tx),
      failedParticipants: NO_PARTICIPANT_FAILURES,
      participantFailures: NO_PARTICIPANT_FAILURES,
      firstFailedParticipant: null,
      stage: tx.status,
      deferred: true,
      decisionReadState: tx.decisionReadState,
      errorCode: QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT,
      error: QUERY_ERROR_MSG.TRANSACTION_DECISION_IN_DOUBT,
    };
  },
};

export {
  distributedTransactionDecisionProtocolMethods,
  endTransaction,
  isUnregisteredReadOnlyTransaction,
};
