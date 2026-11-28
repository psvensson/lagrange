/**
 * Restoring what one recovery discovery pass found (lever 1, 2026-11-28:
 * discovery reads the node's own replicas of sql_transactions, never a
 * cache). A discovered row is a hint: restoring it only enrols the
 * obligation, and every re-drive re-reads the owner before any stage
 * (distributed-transaction-recovery-authority.js).
 *
 * Each transaction row is restored on its own, through the one restore path
 * (recoverFromSystemTables), so a row that cannot be restored is refused and
 * reported with its identity while every other discovered row still becomes
 * its obligation. The report repeats on every pass that discovers the row
 * again (once per sweep interval) until the row is repaired at its owner.
 * @module query/distributed/distributed-transaction-recovery-discovery
 */
import {RECOVERY_SWEEP_LOG_MSG} from './distributed-transaction-coordinator-constants.js';

/**
 * The one report of a discovery the recovery owner could not restore: the
 * refusal stays attributable (transaction, session, dimension).
 * @param {Object} coordinator - The DistributedTransactionCoordinator.
 * @param {Error} error - The typed refusal.
 */
function reportRecoveryDiscoveryRefusal(coordinator, error) {
  coordinator.logger?.warn?.(RECOVERY_SWEEP_LOG_MSG, {
    error: error?.message || String(error),
    errorCode: error?.errorCode,
    transactionId: error?.transactionId,
    sessionId: error?.sessionId,
    decisionDimension: error?.decisionDimension,
    retainedTransactions: coordinator.recoveredTransactionIds.size,
  });
}

function rowsOfTransaction(rows, transactionId) {
  return Array.isArray(rows) ?
    rows.filter((row) => row?.transaction_id === transactionId) : [];
}

/**
 * Restore one discovery payload, transaction by transaction.
 * @param {Object} coordinator - The DistributedTransactionCoordinator.
 * @param {Object} payload - {transactions, participants, writeOperations}.
 */
function restoreDiscoveredRows(coordinator, payload) {
  const transactions = Array.isArray(payload.transactions) ? payload.transactions : [];
  for (const row of transactions) {
    const transactionId = row?.transaction_id;
    try {
      coordinator.recoverFromSystemTables({
        transactions: [row],
        participants: rowsOfTransaction(payload.participants, transactionId),
        writeOperations: rowsOfTransaction(payload.writeOperations, transactionId),
      });
    } catch (error) {
      reportRecoveryDiscoveryRefusal(coordinator, error);
    }
  }
}

export {reportRecoveryDiscoveryRefusal, restoreDiscoveredRows};
