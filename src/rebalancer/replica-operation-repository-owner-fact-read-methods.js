// The repository's owner-fact read of the replica operation ledger: the
// canonical readOwnerFact (control-plane-owner-fact-read.js) over the
// repository's one ledger read ingress, so the participation deferral and
// the coalescing key of executeReplicaOperationsRead apply to it unchanged.
// The table is the ledger's; the request is otherwise the caller's draft.
import {
  INITIAL_PARTITION_IDS,
  SYSTEM_TABLE_NAME,
} from '../bootstrap/system-table-schemas-constants.js';
import {
  OWNER_FACT_STATE,
  ownerFactRows,
  readOwnerFact,
} from '../control-plane/control-plane-owner-fact-read.js';
import {
  resolveControlPlaneQueryTimeoutMs,
} from '../control-plane/timeout-budget.js';

const NO_REPLICA_OPERATIONS_POSITION = Object.freeze({
  partitionId: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS],
  index: 0,
  term: 0,
});

function assignReplicaOperationOwnerFactReadMethods(Repository) {
  Object.assign(Repository.prototype, {
    /**
     * Read an owner fact of the replica operation ledger.
     * @param {Object} draft - {sql, params, floor, deadline,
     *   routingReadinessDimension, expectedReplica?} (readOwnerFact's request
     *   without its table).
     * @param {Object|null} [executionOptions] - Optional repository execution
     *   options (e.g. retryOnRetryableFailure, timeoutBudget) applied beneath
     *   readOwnerFact's canonical leader read options.
     * @return {Promise<Object>} The readOwnerFact answer.
     */
    readOwnerFact(draft, executionOptions = null) {
      return readOwnerFact(
        (_tableName, sql, params, readOptions) =>
          this.executeReplicaOperationsRead(
            sql,
            params,
            executionOptions ? {...executionOptions, ...readOptions} : readOptions,
          ),
        {...draft, tableName: SYSTEM_TABLE_NAME.REPLICA_OPERATIONS});
    },

    /**
     * Execute a replica_operations SELECT through readOwnerFact and translate
     * the branded READY/UNAVAILABLE answer to the repository read result shape.
     * @param {string} sql
     * @param {Array} params
     * @param {Object} readQueryOptions
     * @param {Object|null} [executionOptions]
     * @return {Promise<Object>}
     */
    async executeReplicaOperationsOwnerFactRead(
      sql,
      params,
      readQueryOptions,
      executionOptions = null,
    ) {
      const timeoutMs = resolveControlPlaneQueryTimeoutMs({
        requestedTimeoutMs: readQueryOptions.timeoutMs,
        timeoutBudget: executionOptions?.timeoutBudget,
        now: this.timeSource ? () => this.timeSource.now() : undefined,
      });
      const answer = await this.readOwnerFact({
        sql,
        params,
        floor: NO_REPLICA_OPERATIONS_POSITION,
        deadline: {timeoutMs},
        routingReadinessDimension: readQueryOptions.routingReadinessDimension,
      }, executionOptions);
      if (answer.state === OWNER_FACT_STATE.READY) {
        return {
          success: true,
          rows: ownerFactRows(answer),
          rowSetComplete: true,
          readAuthorityWitness: answer.witness,
        };
      }
      return {
        success: false,
        error: answer.reason,
        errorCode: answer.reason,
        failureCode: answer.reason,
        deferRetry: true,
        retryable: true,
        retryAfterMs: answer.retryAfterMs ?? null,
      };
    },
  });
}

export {assignReplicaOperationOwnerFactReadMethods};
