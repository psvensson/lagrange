import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';
import {SQLQueryEngineWriteFailureMethods} from './sql-query-engine-write-failure-methods.js';
import {
  buildControlPlaneWorkloadProfile,
  CONTROL_PLANE_WORKLOAD_CLASS,
} from '../control-plane/control-plane-workload-profile.js';
import {
  hasRecordedDecisionOrPostDecisionStatus,
  isSweepEligibleTransactionRow,
} from './distributed/distributed-transaction-recovery.js';
import {
  TERMINAL_TRANSACTION_STATUS,
  TRANSACTION_STATUS,
} from './distributed/distributed-transaction-coordinator-constants.js';
import {resolveEngineLocalSystemTableReplicas} from './sql-query-engine-local-replicas.js';
import {isTenureTermStartApplied} from '../raft/replica-leadership-state.js';

const LOCAL_STR_STRING = 'string';
const LOCAL_STR_FUNCTION = 'function';

const {
  CONTROL_PLANE_MUTATION_MERGE_POLICY,
  PRESSURE_WORK_CLASS,
  QUERY_LOG_MSG,
  TABLES,
  createEmptyTransactionRecoveryReplaySummary,
} = SQL_QUERY_ENGINE_SHARED;

const TRANSACTION_CONTROL_MUTATION_WORKLOAD_TABLES = new Set([
  TABLES.SQL_TRANSACTIONS,
  TABLES.SQL_TRANSACTION_PARTICIPANTS,
]);

// Recovery discovery reads the node's own replica of each sql_transactions
// partition, through the table's status index, one bounded page per replica
// per pass: the rows that are not terminal, never the history of ended ones.
const RECOVERY_DISCOVERY_PAGE_ROWS = 256;
const SQL_PARAMETER_PLACEHOLDER = '?';
const OPEN_TRANSACTION_STATUSES = Object.freeze(Object.values(TRANSACTION_STATUS)
  .filter((status) => !TERMINAL_TRANSACTION_STATUS.has(status)));
const OPEN_TRANSACTION_ROWS_SQL = `SELECT * FROM ${TABLES.SQL_TRANSACTIONS} ` +
  `WHERE status IN (${OPEN_TRANSACTION_STATUSES.map(() => SQL_PARAMETER_PLACEHOLDER)
    .join(', ')}) ` +
  'AND transaction_id > ? ORDER BY transaction_id ' +
  `LIMIT ${RECOVERY_DISCOVERY_PAGE_ROWS}`;
const DISCOVERY_CURSOR_START = '';

// A replica discovery may read now: open and initialized; a leading replica
// only once its own term start is applied (a follower's rows are a hint the
// owner re-read corrects, like any discovered row).
function isDiscoverableReplica(replica) {
  if (replica.isShutdown === true || replica.initialized !== true ||
      replica.db?.open !== true) {
    return false;
  }
  return replica.isLeader !== true || (replica.leadershipTenure !== null &&
    isTenureTermStartApplied(replica.raft.readStatus(), replica.leadershipTenure));
}

// One page of one replica's open rows after its cursor, with the id range it
// covers: after `after` up to `last`, or to the end when the page ends short
// (`last` null); the cursor then wraps to the start.
function readOpenTransactionPage(cursors, replica) {
  const cursor = cursors.get(replica) ?? DISCOVERY_CURSOR_START;
  const rows = replica.db.prepare(OPEN_TRANSACTION_ROWS_SQL)
    .all(...OPEN_TRANSACTION_STATUSES, cursor);
  const last = rows.length === RECOVERY_DISCOVERY_PAGE_ROWS ?
    rows[rows.length - 1].transaction_id : null;
  cursors.set(replica, last ?? DISCOVERY_CURSOR_START);
  return {rows, after: cursor, last};
}

// The takeover deferral of one replica's page: `firstSeen` maps a transaction
// id to the decision this node's periodic passes first saw open on the
// replica and the number of that pass. A decided row is handed over once
// `passes` more passes have run; the first observation never restarts while
// the same decision stays open, a different decision is observed anew, and
// an entry ends when a page covering its id no longer returns the row.
function deferDecidedRows(firstSeen, page, rows, pass, passes) {
  const seen = new Map();
  const handed = rows.filter((row) => {
    if (!hasRecordedDecisionOrPostDecisionStatus(row)) return true;
    const decision = row.decision_digest ?? null;
    const prior = firstSeen.get(row.transaction_id);
    const since = prior?.decision === decision ? prior.pass : pass;
    seen.set(row.transaction_id, {decision, pass: since});
    return pass - since >= passes;
  });
  for (const id of firstSeen.keys()) {
    if (id > page.after && (page.last === null || id <= page.last) && !seen.has(id)) {
      firstSeen.delete(id);
    }
  }
  for (const [id, entry] of seen) firstSeen.set(id, entry);
  return handed;
}

class SQLQueryEngineTransactionRecoveryMethods
  extends SQLQueryEngineWriteFailureMethods {
  /**
   * Replay recovered in-flight distributed transactions, if supported.
   * @return {Promise<Object>} Replay summary.
   * @private
   */
  resumeRecoveredDistributedTransactions() {
    if (
      typeof this.transactionCoordinator.resumeRecoveredTransactions !==
      LOCAL_STR_FUNCTION
    ) {
      const summary = createEmptyTransactionRecoveryReplaySummary();
      this.lastTransactionRecoveryReplayResult = summary;
      return Promise.resolve(summary);
    }
    if (this.transactionRecoveryReplayPromise) {
      return this.transactionRecoveryReplayPromise;
    }

    this.transactionRecoveryReplayPromise = this.transactionCoordinator
      .resumeRecoveredTransactions()
      .then((summary) => {
        const normalizedSummary =
          summary || createEmptyTransactionRecoveryReplaySummary();
        this.lastTransactionRecoveryReplayResult = normalizedSummary;
        return normalizedSummary;
      })
      .catch((error) => {
        this.logger.warn(QUERY_LOG_MSG.DISTRIBUTED_TX_RECOVERY_REPLAY_FAILED, {
          error: error.message,
        });
        const summary = {
          totalRecovered: 0,
          resumed: 0,
          failed: 1,
          results: [],
          error: error.message,
          errorCode:
            typeof error?.errorCode === LOCAL_STR_STRING ?
              error.errorCode :
              null,
          decisionDimension:
            typeof error?.decisionDimension === LOCAL_STR_STRING ?
              error.decisionDimension :
              null,
        };
        this.lastTransactionRecoveryReplayResult = summary;
        return summary;
      })
      .finally(() => {
        this.transactionRecoveryReplayPromise = null;
      });

    return this.transactionRecoveryReplayPromise;
  }

  /**
   * Await currently running transaction recovery replay, if any.
   * @return {Promise<Object>} Replay summary.
   */
  async waitForDistributedTransactionRecoveryReplay() {
    await this.transactionRecoveryActivationReplay;
    if (!this.transactionRecoveryReplayPromise) {
      return this.lastTransactionRecoveryReplayResult;
    }
    return this.transactionRecoveryReplayPromise;
  }

  /**
   * Recovery discovery: the open sql_transactions rows of this node's own
   * replicas (leader or follower), one page each, that the sweep may act on
   * now (decided, or past their deadline). A periodic pass hands a decided
   * row over only `decidedPasses` passes after this node first observed its
   * decision (deferDecidedRows). A hint only: every re-drive re-reads the
   * owner before any stage. A node holding no replica of the table discovers
   * nothing.
   * @param {{decidedPasses: number}} [options] - The passes a decided row
   *   waits; 0 (the activation pass) takes it at once.
   * @return {{transactions: Object[], participants: Object[], writeOperations: Object[]}}
   *   The discovery payload.
   */
  loadDistributedTransactionRecoveryState({decidedPasses = 0} = {}) {
    const now = this.transactionCoordinator.now();
    this.recoveryDiscoveryCursors ??= new WeakMap();
    this.recoveryDecidedFirstSeen ??= new WeakMap();
    if (decidedPasses > 0) this.recoveryDiscoveryPass = (this.recoveryDiscoveryPass ?? 0) + 1;
    const transactions = [];
    for (const replica of resolveEngineLocalSystemTableReplicas(
      this, TABLES.SQL_TRANSACTIONS)) {
      if (!isDiscoverableReplica(replica)) continue;
      const page = readOpenTransactionPage(this.recoveryDiscoveryCursors, replica);
      const rows = page.rows.filter((row) => isSweepEligibleTransactionRow(row, now));
      if (decidedPasses === 0) {
        transactions.push(...rows);
        continue;
      }
      if (!this.recoveryDecidedFirstSeen.has(replica)) {
        this.recoveryDecidedFirstSeen.set(replica, new Map());
      }
      transactions.push(...deferDecidedRows(this.recoveryDecidedFirstSeen.get(replica),
        page, rows, this.recoveryDiscoveryPass, decidedPasses));
    }
    return {transactions, participants: [], writeOperations: []};
  }

  /**
   * Check whether distributed transaction metadata can be persisted through the
   * canonical control-plane mutation ingress.
   * @return {boolean}
   * @private
   */
  canPersistDistributedTransactionState() {
    const gateway = this.getControlPlaneSystemTableGateway();
    if (typeof gateway?.supportsMutationSubmission === LOCAL_STR_FUNCTION) {
      return gateway.supportsMutationSubmission();
    }
    return Boolean(this.cdcIntegrationService);
  }

  /**
   * Build canonical mutation options for distributed transaction metadata.
   * Transaction state writes are durable-control-plane metadata and must not
   * fail on read-model cache lag under pressure.
   *
   * @param {string} tableName
   * @param {Object} [options={}]
   * @param {string|null} [options.coalescingKey]
   * @param {string} [options.workClass]
   * @return {Object}
   * @private
   */
  buildDistributedTransactionMutationOptions(tableName, options = {}) {
    const requestedWorkClass =
      options?.workClass || PRESSURE_WORK_CLASS.CRITICAL;
    const workloadClass =
      typeof options?.workloadClass === LOCAL_STR_STRING &&
      options.workloadClass.length > 0 ?
        options.workloadClass :
        TRANSACTION_CONTROL_MUTATION_WORKLOAD_TABLES.has(tableName) ?
          CONTROL_PLANE_WORKLOAD_CLASS.TRANSACTION_CONTROL_MUTATION :
          null;
    const workloadProfile = workloadClass ?
      buildControlPlaneWorkloadProfile(workloadClass, {
        workClass: requestedWorkClass,
      }) :
      null;
    const workClass = workloadProfile?.workClass || requestedWorkClass;
    const mutationOptions = {
      workClass,
      deliveryPriority:
        workClass === PRESSURE_WORK_CLASS.CRITICAL ?
          'critical' :
          this.resolveRoutedDeliveryPriority(tableName),
      mergePolicy: CONTROL_PLANE_MUTATION_MERGE_POLICY.REPLACE_PENDING,
    };
    if (workloadProfile) {
      mutationOptions.workloadClass = workloadProfile.workloadClass;
    }
    const coalescingKey =
      typeof options?.coalescingKey === LOCAL_STR_STRING ?
        options.coalescingKey :
        '';
    if (coalescingKey.length > 0) {
      mutationOptions.coalescingKey = coalescingKey;
    }
    return mutationOptions;
  }
}

export {SQLQueryEngineTransactionRecoveryMethods};
