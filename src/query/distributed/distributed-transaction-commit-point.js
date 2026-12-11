/**
 * The commit point of a distributed transaction, as a typed fact on every
 * failed COMMIT answer.
 *
 * A transaction reaches its commit point when the coordinator moves it to
 * COMMITTING: from then on participant commits may be sent, and some may
 * have applied even when the COMMIT fails (a budget abort between two
 * participant commits, a participant whose commit answer was lost). Before
 * it, no participant has been asked to commit, so a failed COMMIT committed
 * nothing.
 *
 * A failed COMMIT carries `commitPointReached`:
 * - false: the engine establishes that nothing was committed;
 * - true: the transaction reached its commit point, some changes may have
 *   been committed (the outcome is unknown to the caller).
 * A failure that does not carry the field is unknown, never "not committed".
 *
 * A COMMIT that finds no transaction for its session (the budget sweep or
 * an abort ended it) reads the fact from the ended-transaction record the
 * coordinator keeps for the session's last ended transaction.
 *
 * @module query/distributed/distributed-transaction-commit-point
 */

import {PARTICIPANT_COMMIT_OUTCOME} from '../../constants/index.js';
import {TRANSACTION_STATUS} from
  './distributed-transaction-coordinator-constants.js';
import {TRANSACTION_SETTLEMENT_STATE} from
  './distributed-transaction-settlement-outcome.js';

const COMMIT_POINT_REACHED_FIELD = 'commitPointReached';
// Ended-transaction records kept (oldest dropped first; a dropped record
// answers unknown, never "not committed").
const ENDED_TRANSACTION_RECORD_LIMIT = 4096;

/**
 * Note a status transition on the transaction: entering (or leaving)
 * COMMITTING marks the commit point reached, for good.
 * @param {Object} tx - Transaction state.
 * @param {string} status - The status being set.
 */
function noteCommitPoint(tx, status) {
  if (status === TRANSACTION_STATUS.COMMITTING ||
      tx.status === TRANSACTION_STATUS.COMMITTING) {
    tx[COMMIT_POINT_REACHED_FIELD] = true;
  }
}

/**
 * Whether the transaction reached its commit point.
 * @param {Object} tx - Transaction state.
 * @return {boolean}
 */
function commitPointReached(tx) {
  return tx?.[COMMIT_POINT_REACHED_FIELD] === true ||
    tx?.status === TRANSACTION_STATUS.COMMITTING ||
    tx?.status === TRANSACTION_STATUS.COMMITTED;
}

const ENDED_SETTLEMENT_UNKNOWN = Object.freeze({
  settledOutcome: PARTICIPANT_COMMIT_OUTCOME.UNKNOWN,
  settlement: TRANSACTION_SETTLEMENT_STATE.UNRESOLVED,
});
const ENDED_SETTLEMENT_ROLLED_BACK = Object.freeze({
  settledOutcome: PARTICIPANT_COMMIT_OUTCOME.NOT_COMMITTED,
  settlement: TRANSACTION_SETTLEMENT_STATE.ROLLED_BACK,
});
const ENDED_SETTLEMENT_COMMITTED = Object.freeze({
  settledOutcome: PARTICIPANT_COMMIT_OUTCOME.COMMITTED,
  settlement: TRANSACTION_SETTLEMENT_STATE.COMMITTED,
});

function resolveEndedSettlement(tx) {
  let settled = ENDED_SETTLEMENT_UNKNOWN;
  if (tx?.recoveryDiscovered === true) {
    settled = ENDED_SETTLEMENT_UNKNOWN;
  } else if (
    tx?.status === TRANSACTION_STATUS.ROLLED_BACK &&
    !commitPointReached(tx)
  ) {
    settled = ENDED_SETTLEMENT_ROLLED_BACK;
  } else if (tx?.status === TRANSACTION_STATUS.COMMITTED) {
    settled = ENDED_SETTLEMENT_COMMITTED;
  }
  return settled;
}

function hasUncertainRecoveredCommitPoint(tx, reached = commitPointReached(tx)) {
  return tx?.recoveredFromPersistedState === true && !reached;
}

/**
 * Stamp a failed COMMIT answer with the transaction's commit point.
 * When `tx.recoveredFromPersistedState === true` and the commit point is not
 * known to have been reached, omit `commitPointReached` rather than stamping
 * `false` so consumers fail closed to UNKNOWN (E3).
 * @param {Object} result - The commit protocol result.
 * @param {Object} tx - Transaction state.
 * @return {Object} The result (stamped when failed).
 */
function withCommitPoint(result, tx) {
  if (result?.success !== false) return result;
  const reached = commitPointReached(tx);
  if (hasUncertainRecoveredCommitPoint(tx, reached)) {
    return result;
  }
  return {...result, [COMMIT_POINT_REACHED_FIELD]: reached};
}

/**
 * Stamp an error thrown out of the commit protocol with the transaction's
 * commit point, so its failed answer still carries the fact.
 * Never stamps `commitPointReached: false` on a `recoveredFromPersistedState`
 * transaction (E3).
 * @param {Error} error - The thrown error.
 * @param {Object} tx - Transaction state.
 * @return {Error} The error.
 */
function stampThrownCommitPoint(error, tx) {
  if (error && typeof error === 'object') {
    const reached = commitPointReached(tx);
    if (!hasUncertainRecoveredCommitPoint(tx, reached)) {
      error[COMMIT_POINT_REACHED_FIELD] = reached;
    }
  }
  return error;
}

/**
 * The coordinator's record of each session's last ended transaction.
 * @return {{record: Function, commitPointFor: Function}}
 */
function createEndedTransactionRecords() {
  const bySession = new Map();
  return Object.freeze({
    /**
     * Record a transaction the coordinator no longer holds.
     * @param {Object} tx - The ended transaction.
     */
    record(tx) {
      const reached = commitPointReached(tx);
      const endedSettlement = resolveEndedSettlement(tx);
      const entry = {
        transactionId: tx.transactionId,
        settledOutcome: endedSettlement.settledOutcome,
        settlement: endedSettlement.settlement,
      };
      if (!hasUncertainRecoveredCommitPoint(tx, reached)) {
        entry[COMMIT_POINT_REACHED_FIELD] = reached;
      }
      bySession.delete(tx.sessionId);
      bySession.set(tx.sessionId, Object.freeze(entry));
      if (bySession.size > ENDED_TRANSACTION_RECORD_LIMIT) {
        bySession.delete(bySession.keys().next().value);
      }
    },
    /**
     * The commit-point fields for a COMMIT/ROLLBACK that found no transaction.
     * @param {string} sessionId - Session ID.
     * @param {?string} [transactionId] - The operation's own transaction, when
     *   known: another transaction's record never answers for it.
     * @return {Object} {commitPointReached, transactionId, settledOutcome,
     *   settlement} from the record, or {} when absent or mismatched.
     */
    commitPointFor(sessionId, transactionId = undefined) {
      const ended = bySession.get(sessionId);
      if (!ended) {
        return {};
      }
      if (transactionId !== undefined && transactionId !== null) {
        if (typeof transactionId !== 'string' ||
            ended.transactionId !== transactionId) {
          return {};
        }
      }
      return {...ended};
    },
  });
}

export {
  COMMIT_POINT_REACHED_FIELD,
  createEndedTransactionRecords,
  noteCommitPoint,
  stampThrownCommitPoint,
  withCommitPoint,
};
