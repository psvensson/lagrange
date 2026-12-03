import {assertOperationUpdateRecord} from './replica-operation-update-outcome.js';
import {
  assignReplicaOperationRepositoryEntityReadMethods,
} from './replica-operation-repository-entity-read-methods.js';
import {CONTROL_PLANE_READ_LEADER_MODE} from
  '../control-plane/control-plane-system-table-gateway-constants.js';
import {
  assignReplicaOperationRepositoryIncompleteReadMethods,
} from './replica-operation-repository-incomplete-read-methods.js';
import {stableSerialize} from
  '../control-plane/control-plane-system-table-gateway-normalizers.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';

const LOCAL_STR_CONSTRUCTOR = 'constructor';
const REPLICA_OPERATION_READ_COALESCING_KEY_SEPARATOR = ':';
const REPLICA_OPERATION_READ_BY_ID_COALESCING_KEY_PREFIX =
  'replica-operation';
const REPLICA_OPERATION_OWNER_READ_COALESCING_KEY_PREFIX =
  'replica-operation-owner';
const REPLICA_OPERATION_ENTITY_READ_COALESCING_KEY_PREFIX =
  'replica-operation-entity';
const REPLICA_OPERATION_ENTITY_NODE_READ_COALESCING_KEY_PREFIX =
  'replica-operation-entity-node';
const REPLICA_OPERATION_MEMBERSHIP_LANE_READ_COALESCING_KEY_PREFIX =
  'replica-operation-membership-lane';
const REPLICA_OPERATION_READ_DELIVERY_SOURCE_PREFIX = 'control-plane:read';
const REPLICA_OPERATION_READ_RETRY_WAIT = Object.freeze({
  wait: 'REPLICA_OPERATION_READ_RETRY_TIMEOUT_MS',
  awaited: 'authoritative replica_operations read without a retryable failure',
});

/**
 * The authoritative read retry window is spent with the read still failing
 * retryably: one wait_bound_spent ERROR; the caller still gets the failure.
 * @param {Object} repository
 * @param {Object} result - The last retryable failure.
 * @param {Object} spent - {boundMs, elapsedMs, attempts, coalescingKey}
 * @return {void}
 */
function reportReplicaOperationReadRetrySpent(repository, result, spent) {
  reportWaitBoundSpent(repository.logger, {
    ...REPLICA_OPERATION_READ_RETRY_WAIT,
    boundMs: spent.boundMs,
    elapsedMs: spent.elapsedMs,
    lastObserved: {
      errorCode: result?.errorCode || result?.code || null,
      error: result?.error || result?.message || null,
      attempts: spent.attempts,
      coalescingKey: spent.coalescingKey || null,
    },
    scope: {nodeId: repository.nodeId || null},
  });
}

function assignReplicaOperationRepositoryReadMethods(ReplicaOperationRepository, options = {}) {
  const {
    CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
    CONTROL_PLANE_PARTICIPATION_KIND,
    INITIAL_PARTITION_IDS,
    REPLICA_OPERATION_LOCAL_VISIBILITY_READ_QUERY_OPTIONS,
    REPLICA_OPERATION_LOCAL_OWNER_READ_QUERY_OPTIONS,
    REPLICA_OPERATION_OWNER_PREFERRED_READ_QUERY_OPTIONS,
    REPLICA_OPERATION_READ_RETRY_TIMEOUT_MS,
    REPLICA_OPERATION_READINESS_DIMENSION,
    REPLICA_OPERATION_REPOSITORY_LITERAL,
    REPLICA_OPERATION_STRICT_VISIBILITY_QUERY_OPTIONS,
    REPLICA_OPERATION_VISIBILITY_OUTCOME_SOURCE,
    REPLICA_OPERATION_VISIBILITY_READ_QUERY_OPTIONS,
    SQL,
    SYSTEM_TABLE_NAME,
    getControlPlaneRetryAfterMs,
    getRemainingBudgetMs,
    isCoordinatorOwnedOperationType,
    isRetryableControlPlaneError,
    readAuthoritativeControlPlaneRows,
    resolveAuthoritativeReadModeContract,
    shouldDeferReplicaOperationOwnerRead,
  } = options;

  class ReplicaOperationRepositoryReadMethods {
  /**
   * Execute a read query against the replica_operations table.
   * @param {string} sql
   * @param {Array} params
   * @return {Promise<object>}
   */
    async executeReplicaOperationsRead(sql, params = [], readOptions = null) {
      const participationFailure = this.buildReplicaOperationReadParticipationFailure();
      if (participationFailure) {
        return participationFailure;
      }

      const retryOnRetryableFailure = Boolean(
        readOptions &&
      typeof readOptions === 'object' &&
      readOptions.retryOnRetryableFailure === true,
      );
      const queryOptions =
      readOptions && typeof readOptions === 'object' ?
        {
          ...REPLICA_OPERATION_LOCAL_OWNER_READ_QUERY_OPTIONS,
          ...readOptions,
        } :
        {
          ...REPLICA_OPERATION_LOCAL_OWNER_READ_QUERY_OPTIONS,
        };
      const coalescingKey =
        this.resolveReplicaOperationReadCoalescingKey(sql, params);
      if (
        !queryOptions.coalescingKey &&
        typeof coalescingKey === 'string' &&
        coalescingKey.length > 0
      ) {
        queryOptions.coalescingKey = coalescingKey;
      }
      if (
        !queryOptions.deliverySource &&
        typeof queryOptions.coalescingKey === 'string' &&
        queryOptions.coalescingKey.length > 0
      ) {
        queryOptions.deliverySource =
          this.buildReplicaOperationReadDeliverySource(
            queryOptions.coalescingKey,
          );
      }

      delete queryOptions.retryOnRetryableFailure;
      if (queryOptions.authoritativeReadMode === undefined) {
        delete queryOptions.authoritativeReadMode;
      }

      const executeRead = async () => {
        return readAuthoritativeControlPlaneRows(
          this.controlPlaneSystemTableGateway,
          SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
          sql,
          params,
          queryOptions,
        );
      };

      if (!retryOnRetryableFailure) {
        return executeRead();
      }

      const startedAtMs = this.timeSource.now();
      const configuredReadRetryTimeoutMs =
        this.replicaOperationReadRetryTimeoutMs ??
        REPLICA_OPERATION_READ_RETRY_TIMEOUT_MS;
      const enclosingRemainingMs = queryOptions.timeoutBudget &&
        typeof queryOptions.timeoutBudget === 'object' ?
        getRemainingBudgetMs(queryOptions.timeoutBudget, {
          now: () => this.timeSource.now(),
        }) :
        configuredReadRetryTimeoutMs;
      const retryBoundMs = Math.min(
        configuredReadRetryTimeoutMs,
        enclosingRemainingMs,
      );
      const deadlineAtMs = startedAtMs + retryBoundMs;
      let attempts = 0;
      while (true) {
        const result = await executeRead();
        attempts += 1;
        if (result?.success !== false || !isRetryableControlPlaneError(result)) {
          return result;
        }

        const remainingMs = deadlineAtMs - this.timeSource.now();
        if (remainingMs <= 0) {
          reportReplicaOperationReadRetrySpent(this, result, {
            boundMs: retryBoundMs,
            elapsedMs: this.timeSource.now() - startedAtMs,
            attempts,
            coalescingKey: queryOptions.coalescingKey,
          });
          return result;
        }
        // Stop re-arming the backoff once the owning coordinator is shutting
        // down (otherwise this retry timer keeps the event loop alive).
        if (typeof this.isShuttingDownRequested === 'function' &&
            this.isShuttingDownRequested()) {
          return result;
        }

        await this.waitForReplicaOperationReadRetry(
          Math.min(this.getRetryableReplicaOperationReadRetryDelayMs(result), remainingMs),
        );
      }
    }

    /**
   * Return a bounded deferred result when the canonical readiness owner says
   * the local replica_operations owner path should not issue a routed read yet.
   * @return {Object|null}
   * @private
   */
    buildReplicaOperationReadParticipationFailure() {
      if (
        !this.controlPlaneReadinessService ||
      typeof this.controlPlaneReadinessService.getControlPlaneParticipationSync !== 'function'
      ) {
        return null;
      }

      const participation = this.controlPlaneReadinessService.getControlPlaneParticipationSync(
        this.nodeId,
        {
          participationKind: CONTROL_PLANE_PARTICIPATION_KIND.REPLICA_OPERATION_OWNER_READ,
          decisionDimension: REPLICA_OPERATION_READINESS_DIMENSION,
          tableName: SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
          partitionId: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.REPLICA_OPERATIONS] || null,
        },
      );
      if (!participation || participation.eligible === true) {
        return null;
      }
      if (participation.localExecutionAllowed === true) {
        return null;
      }
      if (!shouldDeferReplicaOperationOwnerRead(participation)) {
        return null;
      }
      return {
        success: false,
        tableName: SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
        error:
        participation.error ||
        REPLICA_OPERATION_REPOSITORY_LITERAL
          .CONTROL_PLANE_PARTICIPATION_DEFERRED_BY_CANONICAL_READINESS,
        errorCode: participation.errorCode || null,
        code: participation.errorCode || null,
        reasonCode: participation.reasonCode || null,
        participationKind: participation.participationKind || null,
        retryAfterMs: getControlPlaneRetryAfterMs(participation) || null,
        deferRetry: participation.deferRetry === true,
        rows: [],
      };
    }

    /**
   * Resolve a fairness key for replica_operations reads from the declared
   * statement and complete parameter tuple. Explicit gateway keys replace
   * the SQL and parameters in the gateway request identity.
   * @param {string} sql
   * @param {Array} params
   * @return {string|null}
   * @private
   */
    resolveReplicaOperationReadCoalescingKey(sql, params = []) {
      if (sql === SQL.SELECT_OPERATION_BY_ID) {
        return this.buildReplicaOperationReadCoalescingKey(
          REPLICA_OPERATION_READ_BY_ID_COALESCING_KEY_PREFIX,
          params,
        );
      }
      if (sql === SQL.SELECT_INCOMPLETE_OPERATIONS) {
        return this.buildReplicaOperationReadCoalescingKey(
          REPLICA_OPERATION_OWNER_READ_COALESCING_KEY_PREFIX,
          params,
        );
      }
      if (sql === SQL.SELECT_OPERATIONS_BY_ENTITY) {
        return this.buildReplicaOperationReadCoalescingKey(
          REPLICA_OPERATION_ENTITY_READ_COALESCING_KEY_PREFIX,
          params,
        );
      }
      if (sql === SQL.SELECT_IN_FLIGHT_FOR_ENTITY_NODE) {
        return this.buildReplicaOperationReadCoalescingKey(
          REPLICA_OPERATION_ENTITY_NODE_READ_COALESCING_KEY_PREFIX,
          params,
        );
      }
      if (sql === SQL.SELECT_OPERATION_BY_MESSAGE_GROUP_MEMBERSHIP_LANE) {
        return this.buildReplicaOperationReadCoalescingKey(
          REPLICA_OPERATION_MEMBERSHIP_LANE_READ_COALESCING_KEY_PREFIX,
          params,
        );
      }
      return null;
    }

    /**
   * @param {string} prefix
   * @param {Array} params
   * @return {string}
   * @private
   */
    buildReplicaOperationReadCoalescingKey(prefix, params) {
      return [
        prefix,
        stableSerialize(params),
      ].join(REPLICA_OPERATION_READ_COALESCING_KEY_SEPARATOR);
    }

    /**
   * @param {string} coalescingKey
   * @return {string}
   * @private
   */
    buildReplicaOperationReadDeliverySource(coalescingKey) {
      return [
        REPLICA_OPERATION_READ_DELIVERY_SOURCE_PREFIX,
        SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
        coalescingKey,
      ].join(REPLICA_OPERATION_READ_COALESCING_KEY_SEPARATOR);
    }

    /**
   * Query a single operation by ID (cache-first, SQL fallback).
   * @param {string} operationId
   * @return {Promise<object|null>}
   */
    async queryOperationById(operationId) {
      const cachedRow = this.getReplicaOperationRowFromCache(operationId);
      if (cachedRow) {
        return this.rowToOperation(cachedRow);
      }

      const result = await this.executeReplicaOperationsRead(
        SQL.SELECT_OPERATION_BY_ID,
        [operationId],
        REPLICA_OPERATION_OWNER_PREFERRED_READ_QUERY_OPTIONS,
      );
      if (!result.success || !result.rows || result.rows.length === 0) {
        return null;
      }

      const operation = this.rowToOperation(result.rows[0]);
      return isCoordinatorOwnedOperationType(operation?.type) ?
        operation :
        null;
    }

    /**
   * Query a single operation by ID from the authoritative owner path only.
   * @param {string} operationId
   * @param {object} [options]
   * @param {string} [options.authoritativeReadMode]
   * @return {Promise<object|null>}
   */
    async queryAuthoritativeOperationVisibilityObservation(operationId, options = {}) {
      const allowPriorityRecoveryDeferredVisibility =
      options?.allowPriorityRecoveryDeferredVisibility === true;
      const allowOwnerPersistedTransitionDeferredVisibility =
      options?.allowOwnerPersistedTransitionDeferredVisibility === true;
      const expectedOperation =
      options?.expectedOperation ||
      (allowOwnerPersistedTransitionDeferredVisibility ?
        this.getOwnerPersistedTransitionVisibilityFallbackOperation(operationId) :
        null);
      const ownerPersistedTransitionWitness = allowOwnerPersistedTransitionDeferredVisibility ?
        this.getOwnerPersistedTransitionVisibilityWitness(
          operationId,
          expectedOperation,
        ) :
        null;
      let readQueryOptions = REPLICA_OPERATION_VISIBILITY_READ_QUERY_OPTIONS;
      if (
        options?.authoritativeReadMode ===
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY
      ) {
        readQueryOptions = REPLICA_OPERATION_LOCAL_VISIBILITY_READ_QUERY_OPTIONS;
      } else if (
        options?.authoritativeReadMode ===
          CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED
      ) {
        readQueryOptions = REPLICA_OPERATION_STRICT_VISIBILITY_QUERY_OPTIONS;
      }
      const queryStartedAtMs = this.timeSource.now();
      const result = await this.dispatchOperationVisibilityRead(
        operationId,
        readQueryOptions,
        options,
      );
      const queryDurationMs = this.timeSource.now() - queryStartedAtMs;
      if (options.requireCompleteExactKey === true) {
        const defer = () => Object.freeze({
          operation: null,
          deferredOutcome: this.buildUnconfirmedAbsenceVisibilityOutcome({
            operationId,
            queryDurationMs,
            retryAfterMs: this.getRetryableReplicaOperationReadRetryDelayMs(result),
          }),
        });
        if (result?.success !== true || result.rowSetComplete !== true ||
            !Array.isArray(result.rows) || result.rows.length > 1) {
          return defer();
        }
        if (result.rows.length === 0) {
          return Object.freeze({operation: null, deferredOutcome: null});
        }
        if (result.rows[0]?.operation_id !== operationId) return defer();
        try {
          const row = result.rows[0];
          const operation = this.rowToOperation(row);
          assertOperationUpdateRecord(operation);
          return Object.freeze({
            operation,
            deferredOutcome: null,
            persistedCasFields: Object.freeze({
              source_replica_id: row.source_replica_id,
              steps_history: row.steps_history,
            }),
          });
        } catch {
          return defer();
        }
      }


      if (!result.success || !Array.isArray(result.rows) || result.rows.length === 0) {
        const isEmptyRead =
        result.success === true && Array.isArray(result.rows) && result.rows.length === 0;
        const isRetryableAuthoritativeFailure =
          result.success === false && isRetryableControlPlaneError(result);
        let deferredOutcome = null;
        if (ownerPersistedTransitionWitness && (isEmptyRead || isRetryableAuthoritativeFailure)) {
          deferredOutcome = this.buildOwnerPersistedTransitionDeferredVisibilityOutcome({
            retryAfterMs:
              isEmptyRead ?
                this.replicaOperationAuthoritativeVisibilityRetryDelayMs :
                this.getRetryableReplicaOperationReadRetryDelayMs(result),
            queryDurationMs,
            operationId,
            source:
              isEmptyRead ?
                REPLICA_OPERATION_VISIBILITY_OUTCOME_SOURCE
                  .OWNER_PERSISTED_TRANSITION_EMPTY_READ :
                REPLICA_OPERATION_VISIBILITY_OUTCOME_SOURCE
                  .OWNER_PERSISTED_TRANSITION_RETRYABLE_FAILURE,
          });
        }
        if (!deferredOutcome) {
          const planningSnapshot = allowPriorityRecoveryDeferredVisibility ?
            this.resolvePriorityRecoveryPlanningSnapshotForOwnerRead() :
            null;
          const priorityRecoveryActive = !result.success ?
            this.shouldDeferIncompleteOperationReadFailure(result, planningSnapshot) :
            this.isPriorityRecoveryOwnerReadActive(planningSnapshot);
          const source = !result.success ?
            REPLICA_OPERATION_VISIBILITY_OUTCOME_SOURCE
              .PRIORITY_RECOVERY_AUTHORITATIVE_OPERATION_FAILURE :
            REPLICA_OPERATION_VISIBILITY_OUTCOME_SOURCE
              .PRIORITY_RECOVERY_AUTHORITATIVE_OPERATION_EMPTY_READ;
          deferredOutcome = this.buildDeferredAuthoritativeOperationVisibilityOutcome({
            priorityRecoveryActive,
            retryAfterMs: this.getRetryableReplicaOperationReadRetryDelayMs(result),
            queryDurationMs,
            operationId,
            source,
          });
        }
        if (
          !deferredOutcome &&
          options?.requireAbsenceConfirmation === true &&
          !isEmptyRead
        ) {
          // The read FAILED rather than returning an empty row set: absence
          // is unconfirmed, and a caller that demanded confirmation must see
          // an explicit deferral, never a silent null it cannot distinguish
          // from a confirmed-empty authoritative read.
          deferredOutcome = this.buildUnconfirmedAbsenceVisibilityOutcome({
            retryAfterMs: this.getRetryableReplicaOperationReadRetryDelayMs(result),
            queryDurationMs,
            operationId,
          });
        }

        return Object.freeze({
          operation: null,
          deferredOutcome,
        });
      }

      const matchingRow =
      result.rows.find((row) => {
        return row?.operation_id === operationId;
      }) || result.rows[0];
      const operation = this.rowToOperation(matchingRow);
      if (
        allowOwnerPersistedTransitionDeferredVisibility &&
      ownerPersistedTransitionWitness &&
      this.isOwnerPersistedTransitionVisibilityLagCandidate(
        expectedOperation,
        operation,
        ownerPersistedTransitionWitness,
      )
      ) {
        return Object.freeze({
          operation: null,
          deferredOutcome: this.buildOwnerPersistedTransitionDeferredVisibilityOutcome({
            retryAfterMs: this.replicaOperationAuthoritativeVisibilityRetryDelayMs,
            queryDurationMs,
            operationId,
            source:
            REPLICA_OPERATION_VISIBILITY_OUTCOME_SOURCE
              .OWNER_PERSISTED_TRANSITION_STALE_READ,
          }),
        });
      }
      if (
        ownerPersistedTransitionWitness &&
      this.isAppliedReplicaOperationWriteVisible(
        ownerPersistedTransitionWitness.operation,
        operation,
      )
      ) {
        this.clearOwnerPersistedTransitionVisibilityWitness(operationId);
      }
      return Object.freeze({
        operation: isCoordinatorOwnedOperationType(operation?.type) ? operation : null,
        deferredOutcome: null,
      });
    }

    dispatchOperationVisibilityRead(operationId, readQueryOptions, options = {}) {
      const retryOnRetryableFailure =
        options?.authoritativeReadMode !==
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY;
      if (options?.ownerFact === true) {
        return this.executeReplicaOperationsOwnerFactRead(
          SQL.SELECT_OPERATION_BY_ID,
          [operationId],
          readQueryOptions,
          {
            ...readQueryOptions,
            retryOnRetryableFailure,
            timeoutBudget: options?.timeoutBudget,
          },
        );
      }
      return this.executeReplicaOperationsRead(
        SQL.SELECT_OPERATION_BY_ID,
        [operationId],
        {
          ...readQueryOptions,
          leaderMode: options?.leaderMode,
          retryOnRetryableFailure,
          timeoutBudget: options?.timeoutBudget,
        },
      );
    }

    async queryAuthoritativeOperationById(operationId, options = {}) {
      const observation = await this.queryAuthoritativeOperationVisibilityObservation(operationId, {
        authoritativeReadMode: options?.authoritativeReadMode,
        leaderMode: options?.leaderMode,
        ownerFact: options?.ownerFact === true,
        allowPriorityRecoveryDeferredVisibility: false,
      });
      return observation.operation;
    }

    /**
     * Query the authoritative operation holding one durable runtime target
     * identity claim.
     * @param {string} targetClaimKey
     * @return {Promise<object|null>}
     */
    async queryAuthoritativeOperationByTargetClaimKey(targetClaimKey) {
      if (
        typeof targetClaimKey !== 'string' ||
        targetClaimKey.length === 0
      ) {
        return null;
      }
      const result = await this.executeReplicaOperationsRead(
        SQL.SELECT_OPERATION_BY_TARGET_CLAIM,
        [targetClaimKey],
        {
          ...REPLICA_OPERATION_STRICT_VISIBILITY_QUERY_OPTIONS,
          leaderMode: CONTROL_PLANE_READ_LEADER_MODE.PREFERRED,
          retryOnRetryableFailure: true,
        },
      );
      if (
        result?.success !== true ||
        !Array.isArray(result.rows) ||
        result.rows.length === 0
      ) {
        return null;
      }
      const operation = this.rowToOperation(result.rows[0]);
      return isCoordinatorOwnedOperationType(operation?.type) ?
        operation :
        null;
    }

    /**
     * Query the authoritative operation retaining one message-group
     * membership lane. The nullable unique key is released only by the
     * membership owner after it proves definitive non-admission or a fresh
     * committed absence.
     * @param {string} laneKey
     * @return {Promise<object|null>}
     */
    async queryAuthoritativeOperationByMessageGroupMembershipLane(laneKey) {
      if (typeof laneKey !== 'string' || laneKey.length === 0) {
        return null;
      }
      const result = await this.executeReplicaOperationsRead(
        SQL.SELECT_OPERATION_BY_MESSAGE_GROUP_MEMBERSHIP_LANE,
        [laneKey],
        {
          ...REPLICA_OPERATION_STRICT_VISIBILITY_QUERY_OPTIONS,
          leaderMode: CONTROL_PLANE_READ_LEADER_MODE.PREFERRED,
          retryOnRetryableFailure: true,
        },
      );
      if (
        result?.success !== true ||
        !Array.isArray(result.rows) ||
        result.rows.length === 0
      ) {
        return null;
      }
      const operation = this.rowToOperation(result.rows[0]);
      return isCoordinatorOwnedOperationType(operation?.type) ?
        operation :
        null;
    }

    async getOperationByIdVisibilityObservation(operationId, options = {}) {
      const readOptions = options || {};
      const allowOwnerPersistedTransitionDeferredVisibility =
        readOptions.allowOwnerPersistedTransitionDeferredVisibility !== false;
      const authoritativeObservation = await this.queryAuthoritativeOperationVisibilityObservation(
        operationId,
        {
          authoritativeReadMode: readOptions.authoritativeReadMode,
          leaderMode: readOptions.leaderMode,
          ownerFact: readOptions.ownerFact === true,
          allowPriorityRecoveryDeferredVisibility:
            readOptions.allowPriorityRecoveryDeferredVisibility === true,
          allowOwnerPersistedTransitionDeferredVisibility,
          requireAbsenceConfirmation:
            readOptions.requireAbsenceConfirmation === true,
        },
      );
      if (authoritativeObservation?.operation) {
        return this.buildOperationVisibilityObservation(authoritativeObservation.operation, null);
      }
      const deferredOutcome = authoritativeObservation?.deferredOutcome || null;
      const ownerPersistedFallbackOperation =
        allowOwnerPersistedTransitionDeferredVisibility && deferredOutcome ?
          this.getOwnerPersistedTransitionVisibilityFallbackOperation(operationId) :
          null;
      return this.buildOperationVisibilityObservation(
        ownerPersistedFallbackOperation,
        deferredOutcome,
      );
    }

    /**
   * Query for an existing in-flight operation matching a move intent.
   * @param {string} partitionId
   * @param {string} targetNodeId
   * @param {string} entityType
   * @param {string} entityId
   * @param {object} move
   * @param {Function} operationMatchesMoveIntent
   * @return {Promise<object|null>}
   */
    async queryExistingInFlightOperation(
      partitionId,
      targetNodeId,
      entityType,
      entityId,
      move,
      operationMatchesMoveIntent,
      options = {},
    ) {
      const readOptions =
      options?.readOptions && typeof options.readOptions === 'object' ? options.readOptions : null;
      const authoritativeReadContract = resolveAuthoritativeReadModeContract(readOptions || {});
      const allowCacheFallbackOnReadFailure =
      options?.allowCacheFallbackOnReadFailure === false ?
        false :
        authoritativeReadContract.authoritativeReadMode !==
          CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED;
      const result = await this.executeReplicaOperationsRead(
        SQL.SELECT_IN_FLIGHT_FOR_ENTITY_NODE,
        [partitionId, targetNodeId, entityType, entityId],
        readOptions,
      );
      if (options.requireCompleteRows === true && result.rowSetComplete !== true) {
        return null;
      }
      if (result.success && Array.isArray(result.rows)) {
        if (result.rows.length === 0) {
          return null;
        }
        const operations = result.rows.map((row) => this.rowToOperation(row));
        return (
          operations.find((operation) => {
            return (
              !this.isOperationTerminal(operation) &&
            operationMatchesMoveIntent(operation, move, entityType, entityId)
            );
          }) || null
        );
      }
      if (!allowCacheFallbackOnReadFailure) {
        return null;
      } // Fallback path for degraded SQL-read conditions.
      const cachedRows = this.filterReplicaOperationRowsFromCache((row) => {
        if (!row || row.partition_id !== partitionId || row.target_node_id !== targetNodeId) {
          return false;
        }
        return row.entity_type === entityType && row.entity_id === entityId;
      });
      if (cachedRows === null) {
        return null;
      }
      const cachedOperations = cachedRows.map((row) => this.rowToOperation(row));
      return (
        cachedOperations.find((operation) => {
          return (
            !this.isOperationTerminal(operation) &&
          operationMatchesMoveIntent(operation, move, entityType, entityId)
          );
        }) || null
      );
    }
  }

  for (
    const methodName of Object.getOwnPropertyNames(
      ReplicaOperationRepositoryReadMethods.prototype,
    )
  ) {
    if (methodName === LOCAL_STR_CONSTRUCTOR) {
      continue;
    }
    Object.defineProperty(
      ReplicaOperationRepository.prototype,
      methodName,
      Object.getOwnPropertyDescriptor(ReplicaOperationRepositoryReadMethods.prototype, methodName),
    );
  }
  assignReplicaOperationRepositoryIncompleteReadMethods(
    ReplicaOperationRepository,
    options,
  );
  assignReplicaOperationRepositoryEntityReadMethods(
    ReplicaOperationRepository,
    options,
  );
}

export {assignReplicaOperationRepositoryReadMethods};
