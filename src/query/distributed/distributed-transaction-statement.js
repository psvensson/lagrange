/**
 * Statement execution and serialization on the existing transaction owner.
 * Requests and recovery use one session FIFO; statement callbacks hold it
 * through participant enlistment, execution and durable write outcome.
 */
import {PARTICIPANT_SET_STATE} from '../../constants/index.js';
import {QUERY_ERROR_CODE, QUERY_ERROR_MSG, QUERY_OPERATION} from
  '../query-constants.js';
import {admitExpectedTransaction, STATEMENT_ADMISSION} from
  '../sql-query-engine-statement-admission.js';
import {
  participantIdentityOf,
  statementTransactionIdentityOf,
} from './distributed-transaction-identity.js';
import {
  PARTICIPANT_ENLISTMENT_MODE,
  PARTICIPANT_STATUS,
} from './distributed-transaction-coordinator-constants.js';
import {
  queueTransactionOperation,
  settleTransactionOperation,
  startTransactionOperation,
} from './distributed-transaction-telemetry.js';
import {TRANSACTION_OPERATION_KIND} from
  '../../diagnostics/transaction-telemetry-collection.js';

const LOCAL_STR_TYPED_CANCELLED = 'typed_transaction_cancelled';
const LOCAL_STR_READ_ONLY_CLEANUP_FAILED =
  'Volatile read-only participant attempt cleanup failed';
const ROW_KEY_WAIT_CYCLE_DETECTED = 'ROW_KEY_WAIT_CYCLE_DETECTED';

function settledCycleRollbacksOf(coordinator) {
  if (coordinator.settledCycleRollbacksBySession === undefined) {
    coordinator.settledCycleRollbacksBySession = new Map();
  }
  return coordinator.settledCycleRollbacksBySession;
}

function entryHasWaitCycleFailure(entry) {
  return Boolean(entry && typeof entry === 'object' &&
    (entry.deadlockDetected === true ||
      entry.failureReason === ROW_KEY_WAIT_CYCLE_DETECTED));
}

function isRowKeyWaitCycleFailure(result) {
  if (!result || result.success !== false) return false;
  if (entryHasWaitCycleFailure(result) ||
      entryHasWaitCycleFailure(result.firstFailedParticipant)) {
    return true;
  }
  return (Array.isArray(result.participantFailures) &&
    result.participantFailures.some(entryHasWaitCycleFailure)) ||
    (Array.isArray(result.participantResults) &&
      result.participantResults.some(entryHasWaitCycleFailure));
}

async function settleCycleVictimTransaction(coordinator, sessionId, tx, result) {
  if (!tx || !isRowKeyWaitCycleFailure(result)) return result;
  const manifestParticipants = coordinator.getOrderedParticipantIds(tx);
  const manifestParticipantDetails = coordinator.getOrderedParticipantDetails(tx);
  const rawRollback = await coordinator.runRollbackProtocol(tx);
  const rollbackResult = {
    ...rawRollback,
    transactionId: tx.transactionId,
    transactionEpoch: tx.transactionEpoch,
    participants: rawRollback?.participants ?? manifestParticipants,
    participantDetails: manifestParticipantDetails,
    failureReason: ROW_KEY_WAIT_CYCLE_DETECTED,
    deadlockDetected: true,
  };
  if (rawRollback?.success === true &&
      !coordinator.transactionsBySession.has(sessionId)) {
    settledCycleRollbacksOf(coordinator).set(sessionId, rollbackResult);
  }
  return {
    ...result,
    failureReason: ROW_KEY_WAIT_CYCLE_DETECTED,
    deadlockDetected: true,
    transactionId: tx.transactionId,
    transactionEpoch: tx.transactionEpoch,
    participants: rollbackResult.participants,
    participantDetails: manifestParticipantDetails,
    rollback: rollbackResult,
  };
}

function isTransactionPristineBeforeRead(tx) {
  const readOnlySize = tx.readOnlyParticipants instanceof Map ?
    tx.readOnlyParticipants.size : 0;
  return tx.participants.size === 0 &&
    readOnlySize === 0 &&
    tx.writeOperations.length === 0 &&
    tx.transactionRowInserted !== true &&
    tx.participantSetState === PARTICIPANT_SET_STATE.OPEN;
}

async function releaseNewReadOnlyParticipants(coordinator, tx, beforeKeys) {
  if (!(tx.readOnlyParticipants instanceof Map) || tx.readOnlyParticipants.size === 0) {
    return;
  }
  const toRelease = [];
  for (const [partitionId, participant] of tx.readOnlyParticipants.entries()) {
    if (beforeKeys.has(partitionId)) continue;
    tx.readOnlyParticipants.delete(partitionId);
    if (
      participant?.status === PARTICIPANT_STATUS.ACTIVE ||
      participant?.beginDeliveryMayHaveReached === true
    ) {
      toRelease.push(partitionId);
    }
  }
  await Promise.allSettled(toRelease.map(async (partitionId) => {
    try {
      await coordinator.rollbackParticipant(
        tx.sessionId,
        partitionId,
        participantIdentityOf(tx, partitionId),
      );
    } catch (error) {
      coordinator.logger?.debug?.(
        LOCAL_STR_READ_ONLY_CLEANUP_FAILED,
        {transactionId: tx.transactionId, partitionId, error: error?.message || String(error)},
      );
    }
  }));
}

const distributedTransactionStatementMethods = {
  consumeSettledCycleRollback(sessionId, expectedTransactionId = null) {
    const map = this.settledCycleRollbacksBySession;
    const settled = map?.get(sessionId) ?? null;
    if (!settled) return null;
    if (expectedTransactionId !== null &&
        expectedTransactionId !== undefined &&
        settled.transactionId !== expectedTransactionId) {
      map.delete(sessionId);
      return null;
    }
    map.delete(sessionId);
    return settled;
  },

  clearSettledCycleRollback(sessionId) {
    this.settledCycleRollbacksBySession?.delete(sessionId);
  },

  recordSettledRecoveryRollback(tx) {
    if (!tx || typeof tx.sessionId !== 'string' || tx.sessionId.length === 0) {
      return;
    }
    settledCycleRollbacksOf(this).set(tx.sessionId, {
      success: true,
      operation: QUERY_OPERATION.ROLLBACK,
      transactionId: tx.transactionId,
      transactionEpoch: tx.transactionEpoch,
      participants: this.getOrderedParticipantIds(tx),
      failedParticipants: [],
      participantFailures: [],
      firstFailedParticipant: null,
    });
  },

  async rollbackTransaction(sessionId, options = {}) {
    return this.rollback(sessionId, options);
  },

  /**
   * Queue transaction operations in FIFO order for one session.
   * Unlike workflow single-flight, distinct calls never share a result.
   * The operation is stamped at the call, when the lane starts it and when it
   * settles, inside the continuations the lane already has (telemetry, B2
   * and B4).
   * @param {string} sessionId
   * @param {string} kind - A TRANSACTION_OPERATION_KIND.
   * @param {Function} operation
   * @return {Promise<*>}
   * @private
   */
  runTransactionOperation(sessionId, kind, operation) {
    const observed = queueTransactionOperation(this, kind);
    const previous = this.transactionOperationTailBySession.get(sessionId) ||
      Promise.resolve();
    const execution = previous
      .catch(() => {})
      .then(() => {
        startTransactionOperation(this, sessionId, observed);
        return operation();
      });
    this.transactionOperationTailBySession.set(sessionId, execution);
    return execution.finally(() => {
      settleTransactionOperation(this, sessionId, observed);
      if (this.transactionOperationTailBySession.get(sessionId) === execution) {
        this.transactionOperationTailBySession.delete(sessionId);
      }
    });
  },

  /**
   * Execute one complete transactional write while the session FIFO lane is
   * held, so commit cannot freeze between enlistment and statement outcome.
   * The write receives the identity its statement carries to every
   * participant it reaches (TX1 seam A).
   * @param {string} sessionId
   * @param {Object} operation
   * @param {Function} executeWrite - (statementIdentity) => result.
   * @return {Promise<Object>}
   */
  async executeWriteStatement(sessionId, operation, executeWrite,
    expectedTransactionId = this.transactionsBySession.get(sessionId)?.transactionId,
    options = {}) {
    return this.runTransactionOperation(sessionId, TRANSACTION_OPERATION_KIND.WRITE, async () => {
      const admission = admitExpectedTransaction(this, sessionId,
        expectedTransactionId);
      if (admission.state === STATEMENT_ADMISSION.REFUSED) {
        return admission.failure;
      }
      const deferBeginToStatement = options?.deferBeginToStatement === true;
      const enlistResult = await this.enlistParticipantsOwned(
        sessionId,
        operation.partitionIds,
        PARTICIPANT_ENLISTMENT_MODE.AUTHORITATIVE,
        deferBeginToStatement ? {deferBeginToStatement: true} : {},
      );
      if (enlistResult.success !== true) {
        return enlistResult;
      }
      await this.recordWriteOperation(sessionId, operation);
      const tx = this.transactionsBySession.get(sessionId);
      const statementIdentity = tx ?
        statementTransactionIdentityOf(
          tx, deferBeginToStatement ? {coordinator: this, tx} : null,
        ) : null;
      const result = await executeWrite(statementIdentity);
      await this.markWriteOperationResult(
        sessionId,
        operation.operationId,
        result,
      );
      return settleCycleVictimTransaction(this, sessionId, tx, result);
    });
  },

  /**
   * Hold the request lane through read planning, enlistment and execution.
   * The callback enlists its complete plan before issuing any QUERY. Reads
   * without a held transaction retain their ordinary routing semantics.
   * @param {string} sessionId
   * @param {?string} expectedTransactionId
   * @param {Function} executeRead - ({identity, enlist}|null) => result.
   * @return {Promise<Object>}
   */
  async executeReadStatement(sessionId, expectedTransactionId, executeRead) {
    return this.runTransactionOperation(sessionId, TRANSACTION_OPERATION_KIND.READ, async () => {
      const admission = admitExpectedTransaction(this, sessionId,
        expectedTransactionId);
      if (admission.state === STATEMENT_ADMISSION.REFUSED) {
        return admission.failure;
      }
      const tx = this.transactionsBySession.get(sessionId);
      if (!tx) return executeRead(null);
      if (this.isTransactionBudgetExceeded(tx)) {
        return {success: false, operation: QUERY_OPERATION.SELECT,
          errorCode: QUERY_ERROR_CODE.TIMEOUT, error: QUERY_ERROR_MSG.QUERY_TIMEOUT};
      }
      const identity = statementTransactionIdentityOf(tx, {coordinator: this, tx});
      return executeRead({
        identity,
        enlist: (
          partitionIds,
          enlistmentMode = PARTICIPANT_ENLISTMENT_MODE.VOLATILE_READ,
          options = {},
        ) => this.enlistParticipantsOwned(sessionId, partitionIds, enlistmentMode, options),
        isPristineBeforeRead: () => isTransactionPristineBeforeRead(tx),
        snapshotReadOnlyParticipantKeys: () => new Set(
          tx.readOnlyParticipants instanceof Map ? tx.readOnlyParticipants.keys() : [],
        ),
        releaseAttemptReadOnlyParticipants: (beforeKeys) =>
          releaseNewReadOnlyParticipants(this, tx, beforeKeys),
      });
    });
  },

  /**
   * Cancel an active transaction explicitly: rolls back across all enlisted
   * participants and releases all reservations.
   * @param {string} sessionId
   * @return {Promise<Object>}
   */
  async cancel(sessionId) {
    const tx = this.transactionsBySession.get(sessionId);
    if (!tx) {
      return {
        success: false,
        error: QUERY_ERROR_MSG.NO_ACTIVE_TRANSACTION,
        errorCode: QUERY_ERROR_CODE.NO_TRANSACTION,
      };
    }
    const rollbackResult = await this.rollback(sessionId);
    return {
      ...rollbackResult,
      outcome: LOCAL_STR_TYPED_CANCELLED,
      cancellation: true,
    };
  },
};

export {distributedTransactionStatementMethods};
