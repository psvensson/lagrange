import {PRIORITY_RECOVERY_COMPLETION_STATE} from
  '../control-plane/priority-recovery-completion.js';
import {
  INITIAL_PARTITION_IDS,
  SYSTEM_TABLE_NAME,
} from '../bootstrap/system-table-schemas-constants.js';
import {isValidLeaderReadAuthorityWitness} from
  '../control-plane/control-plane-authoritative-read-witness.js';
import {REBALANCE_COORDINATOR_SHARED} from './rebalance-coordinator-shared.js';
import {
  REPLICA_INVENTORY_OBSERVATION_STATE,
} from './replica-inventory-constants.js';
import {
  ownerFactEntityServiceRows,
  readAuthoritativeEntityServiceRows,
  readEntityServiceRowsHint,
  readEntityServiceRowsOwnerFact,
} from './entity-service-row-read.js';
import {OWNER_FACT_STATE} from '../control-plane/control-plane-owner-fact-read.js';
import {OWNER_CONTRACT_NEXT_ACTION} from '../control-plane/owner-contract-outcome.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_OBJECT = 'object';

const {
  CONTROL_PLANE_QUERY_OPTIONS,
  CONTROL_PLANE_READ_LEADER_MODE,
  INCOMPLETE_OPERATION_OBSERVATION_STATE,
  REBALANCER_SKIP_REASON,
  REPLICA_OPERATION_VISIBILITY_READ_MODE,
  SERVICE_TYPE,
  getControlPlaneRetryAfterMs,
} = REBALANCE_COORDINATOR_SHARED;
const STRICT_READ_MODE_REQUIRED =
  'getAuthoritativeEntityServiceRowsObservation requires an explicit authoritativeReadMode';

// The repository owns this envelope. Validation precedes the recovery-pressure
// decision: an incomplete contract cannot become a synthetic deferred-empty read.
function isEntityDeferredOutcomeValid(outcome) {
  return outcome === null || Boolean(outcome &&
    outcome.completionState ===
      PRIORITY_RECOVERY_COMPLETION_STATE.AUTHORITATIVE_OPERATION_READ_DEFERRED &&
    typeof outcome.reasonCode === 'string' && outcome.reasonCode.length > 0 &&
    (outcome.retryAfterMs === null ||
      (Number.isFinite(outcome.retryAfterMs) && outcome.retryAfterMs >= 0)));
}

function isEntityOperationIdentityValid(operation, entityType, entityId) {
  return Boolean(operation && typeof operation === LOCAL_STR_OBJECT && !Array.isArray(operation) &&
    typeof operation.operationId === 'string' && operation.operationId.trim().length > 0 &&
    operation.entityType === entityType && operation.entityId === entityId);
}

function hasEntityOperationObservationShape(observation, entityType, entityId) {
  if (!observation || !Array.isArray(observation.operations) ||
      !Number.isSafeInteger(observation.operationCount) ||
      observation.operationCount !== observation.operations.length ||
      !isEntityDeferredOutcomeValid(observation.deferredOutcome)) return false;
  const expectedRetryAfterMs = observation.deferredOutcome?.retryAfterMs ?? null;
  if (observation.retryAfterMs !== expectedRetryAfterMs) return false;
  for (const [index, operation] of observation.operations.entries()) {
    if (!Object.hasOwn(observation.operations, index) ||
        !isEntityOperationIdentityValid(operation, entityType, entityId)) return false;
  }
  return true;
}

function isEntityOperationObservationValid(observation, entityType, entityId) {
  if (!hasEntityOperationObservationShape(observation, entityType, entityId)) return false;
  const deferred = observation.deferredOutcome;
  switch (observation.state) {
  case INCOMPLETE_OPERATION_OBSERVATION_STATE.PRESENT:
    return observation.operationCount > 0;
  case INCOMPLETE_OPERATION_OBSERVATION_STATE.EMPTY:
    return observation.operationCount === 0 && deferred === null;
  case INCOMPLETE_OPERATION_OBSERVATION_STATE.DEFERRED:
    return observation.operationCount === 0 && deferred !== null;
  default:
    return false;
  }
}

class RebalanceCoordinatorOperationReadMethods {
  /**
   * Query an operation by ID using SQL engine.
   * Per system guidelines: all system information access via SQL engine.
   * @readModel COORDINATOR_OPERATION_DEDUP —
   *   READ_MODEL_SOURCE.AUTHORITATIVE_SQL
   * @param {string} operationId - Operation ID.
   * @return {Promise<Object|null>} Operation or null if not found.
   * @private
   */
  async queryOperationById(operationId) {
    return this.repository.queryOperationById(operationId);
  }

  /**
   * Resolve one operation's visibility from the authoritative owner path,
   * BYPASSING the cache-first read. Unlike queryOperationById (cache-first, so
   * it returns a leadership-handoff-frozen ghost verbatim), this issues the
   * strict owner-RPC read so a bookkeeping-lag ghost resolves to its true
   * terminal state.
   * @param {string} operationId
   * @param {Object} [options]
   * @return {Promise<{operation: (Object|null), deferredOutcome: (Object|null)}>}
   * @private
   */
  async queryAuthoritativeOperationVisibilityObservation(operationId, options = {}) {
    return this.repository.queryAuthoritativeOperationVisibilityObservation(
      operationId,
      options,
    );
  }

  /**
   * Query incomplete operations using SQL engine.
   * @readModel COORDINATOR_TIMEOUT_QUERY — READ_MODEL_SOURCE.RECOVERY_SQL
   * @param {Object} [options={}]
   * @param {string} [options.visibilityReadMode]
   * @return {Promise<Array<Object>>} Array of incomplete operations.
   * @private
   */
  async queryIncompleteOperations(options = {}) {
    const visibilityReadMode =
      this.resolveIncompleteOperationVisibilityReadMode(options);
    if (
      visibilityReadMode !==
        REPLICA_OPERATION_VISIBILITY_READ_MODE.OWNER_RPC_REQUIRED &&
      visibilityReadMode !==
        REPLICA_OPERATION_VISIBILITY_READ_MODE.OWNER_RPC_SINGLE_ATTEMPT &&
      this.shouldPauseAdmissionReadForLocalRouterPressure(options)
    ) {
      return this.queryCachedIncompleteOperations();
    }
    return this.repository.queryIncompleteOperations({
      visibilityReadMode,
    });
  }

  /**
   * Normalize coordinator-facing incomplete-operation visibility reads to one
   * named repository contract.
   *
   * Boolean adapters stay local here so hot rebalancer callers can move
   * incrementally without reopening the repository boolean bag.
   *
   * @param {Object} [options={}]
   * @return {string}
   * @private
   */
  resolveIncompleteOperationVisibilityReadMode(options = {}) {
    if (
      options?.visibilityReadMode ===
      REPLICA_OPERATION_VISIBILITY_READ_MODE.CACHE_ONLY
    ) {
      return REPLICA_OPERATION_VISIBILITY_READ_MODE.CACHE_ONLY;
    }
    if (
      options?.visibilityReadMode ===
      REPLICA_OPERATION_VISIBILITY_READ_MODE.OWNER_RPC_REQUIRED
    ) {
      return REPLICA_OPERATION_VISIBILITY_READ_MODE.OWNER_RPC_REQUIRED;
    }
    if (
      options?.visibilityReadMode ===
      REPLICA_OPERATION_VISIBILITY_READ_MODE.OWNER_RPC_SINGLE_ATTEMPT
    ) {
      return REPLICA_OPERATION_VISIBILITY_READ_MODE.OWNER_RPC_SINGLE_ATTEMPT;
    }
    return REPLICA_OPERATION_VISIBILITY_READ_MODE.CACHE_PREFERRED_SQL_FALLBACK;
  }

  /**
   * Query only the cache-visible incomplete operations.
   * This keeps cache-bound observation semantics explicit instead of exposing
   * cache-empty fallback tuning on the general repository API.
   *
   * @return {Promise<Array<Object>>}
   * @private
   */
  async queryCachedIncompleteOperations() {
    if (
      typeof this.repository?.queryCachedIncompleteOperations ===
        LOCAL_STR_FUNCTION
    ) {
      return this.repository.queryCachedIncompleteOperations();
    }
    return this.repository.queryIncompleteOperations({
      visibilityReadMode: REPLICA_OPERATION_VISIBILITY_READ_MODE.CACHE_ONLY,
    });
  }

  /**
   * Observe in-flight operations during shutdown from the cache boundary only.
   * Shutdown diagnostics must not reopen authoritative owner reads or retry
   * loops while the coordinator is tearing down.
   *
   * @return {Promise<Array<Object>>}
   * @private
   */
  async queryShutdownIncompleteOperations() {
    return this.queryCachedIncompleteOperations();
  }

  /**
   * Resolve the canonical incomplete-operation observation state from the
   * repository owner. Empty and deferred observations must stay distinct so
   * admission logic does not collapse a pressured owner read into true zero.
   *
   * @param {Array<Object>} [operations=[]]
   * @return {Object}
   * @private
   */
  getIncompleteOperationObservation(operations = []) {
    if (
      typeof this.repository?.resolveIncompleteOperationObservation ===
      LOCAL_STR_FUNCTION
    ) {
      return this.repository.resolveIncompleteOperationObservation(operations);
    }
    const operationCount = Array.isArray(operations) ? operations.length : 0;
    return Object.freeze({
      state:
        operationCount > 0 ?
          INCOMPLETE_OPERATION_OBSERVATION_STATE.PRESENT :
          INCOMPLETE_OPERATION_OBSERVATION_STATE.EMPTY,
      operationCount,
      deferredOutcome: null,
      retryAfterMs: null,
    });
  }

  /**
   * Resolve one canonical entity-scoped authoritative operation observation.
   * Callers must not collapse deferred owner visibility into true zero.
   *
   * @param {string} entityType
   * @param {string} entityId
   * @return {Promise<Object>}
   * @private
   */
  async getEntityAuthoritativeOperationObservation(entityType, entityId) {
    let observation;
    try {
      observation = await this.repository.getOperationsByEntityAuthoritativeObservation(
        entityType,
        entityId,
      );
    } catch (cause) {
      const error = this.createDeferredOperationVisibilityError(
        null, {deferredOutcome: cause}, {entityType, entityId},
      );
      error.cause = cause;
      throw error;
    }
    if (!isEntityOperationObservationValid(observation, entityType, entityId)) {
      throw this.createDeferredOperationVisibilityError(
        null, observation, {entityType, entityId},
      );
    }
    return observation;
  }

  // The strict facade consumes the authoritative observation; recovery identity
  // consumers may supply only the existing owner's explicit bounded-use answer.
  requireEntityOperationRows(observation, entityType, entityId) {
    if (observation.deferredOutcome &&
        observation.state !== REPLICA_INVENTORY_OBSERVATION_STATE.BOUNDED_USABLE) {
      throw this.createDeferredOperationVisibilityError(
        null, observation, {entityType, entityId},
      );
    }
    return observation.operations;
  }

  /**
   * Resolve the operation observation consumed by recovery topology and identity. Generic
   * deferral remains unusable. The existing recovery-pressure owner may emit
   * an explicit bounded-usable state only after proving its contained-pressure
   * exception and zero visible operations.
   * @param {string} entityType
   * @param {string} entityId
   * @return {Promise<Object>}
   */
  async getEntityRecoveryOperationObservation(entityType, entityId) {
    const observation = await this.getEntityAuthoritativeOperationObservation(
      entityType,
      entityId,
    );
    if (!this.shouldAllowPriorityRecoveryDeferredObservation(
      entityId,
      observation,
    )) {
      return observation;
    }
    return Object.freeze({
      ...observation,
      state: REPLICA_INVENTORY_OBSERVATION_STATE.BOUNDED_USABLE,
      boundedDeferredVisibility: true,
    });
  }

  /**
   * @param {Object|null} observation
   * @return {void}
   * @private
   */
  reconcileIncompleteOperationEmptyQueryDelay(observation = null) {
    if (observation?.state === INCOMPLETE_OPERATION_OBSERVATION_STATE.EMPTY) {
      this.markEmptyIncompleteOperationQueryAt();
      return;
    }
    this.clearEmptyIncompleteOperationQueryDelay();
  }

  /**
   * @param {Object|null} observation
   * @return {boolean}
   * @private
   */
  shouldBlockOperationAdmissionOnIncompleteOperationObservation(
    observation = null,
  ) {
    return (
      observation?.state === INCOMPLETE_OPERATION_OBSERVATION_STATE.DEFERRED
    );
  }

  /**
   * Check for existing in-flight operation for entity/node combination.
   * Prevents duplicate operations (deduplication).
   * @readModel COORDINATOR_OPERATION_DEDUP —
   *   READ_MODEL_SOURCE.AUTHORITATIVE_SQL
   * @param {string} partitionId - Partition ID compatibility key.
   * @param {string} targetNodeId - Target node ID.
   * @param {string} entityType - Entity type (partition/message_group).
   * @param {string} entityId - Entity ID.
   * @return {Promise<Object|null>} Existing operation or null.
   * @private
   */
  async queryExistingInFlightOperation(
    partitionId,
    targetNodeId,
    entityType,
    entityId,
    move,
    options = {},
  ) {
    const matchesMove = options.requireCompleteRows === true ?
      (operation, requestedMove) => this.operationMatchesCreationRequest(operation, requestedMove) :
      this.operationMatchesMoveIntent.bind(this);
    return this.repository.queryExistingInFlightOperation(
      partitionId,
      targetNodeId,
      entityType,
      entityId,
      move,
      matchesMove,
      options,
    );
  }

  /**
   * Convert database row to Operation object.
   * @param {Object} row - Database row.
   * @return {Object} Operation object.
   * @private
   */
  rowToOperation(row) {
    return this.repository.rowToOperation(row);
  }

  /**
   * Determine whether an operation has reached its terminal workflow step.
   * Falls back to status when workflow data is incomplete.
   * @param {Object} operation - Operation row or payload.
   * @return {boolean} True when terminal.
   * @private
   */
  isOperationTerminal(operation) {
    return this.repository.isOperationTerminal(operation);
  }

  /**
   * Resolve the canonical owner node for one operation lifecycle.
   * Source node owns operation progression. Older rows may use to
   * target node ownership when source is unavailable.
   * @param {Object} operation
   * @return {string|null}
   * @private
   */
  resolveOperationOwnerNodeId(operation) {
    return this.repository.resolveOperationOwnerNodeId(operation);
  }

  /**
   * Return true when this coordinator owns operation lifecycle progression.
   * @param {Object} operation
   * @return {boolean}
   * @private
   */
  isOperationLocallyOwned(operation) {
    return this.repository.isOperationLocallyOwned(operation);
  }

  /**
   * Resolve source replica ID for REPLACE operations.
   * @param {Object} operation - Operation payload.
   * @return {string|null} Source replica ID or null.
   * @private
   */
  getReplaceSourceReplicaId(operation) {
    return this.repository.getReplaceSourceReplicaId(operation);
  }

  /**
   * Check whether a REPLACE operation is in source-removal phase.
   * @param {Object} operation - Operation payload.
   * @return {boolean} True when REPLACE should remove the source replica.
   * @private
   */
  isReplaceRemovePhase(operation) {
    return this.repository.isReplaceRemovePhase(operation);
  }

  /**
   * Check whether a REPLACE operation is dispatching/reconciling source
   * removal (ACTIVE/STOPPING).
   * @param {Object} operation - Operation payload.
   * @return {boolean} True when REPLACE is in source-removal dispatch phase.
   * @private
   */
  isReplaceRemoveDispatchPhase(operation) {
    return this.repository.isReplaceRemoveDispatchPhase(operation);
  }

  /**
   * Resolve target replica ID for REPLACE operations.
   * @param {Object} operation - Operation record.
   * @return {string|null} Target replacement replica ID.
   * @private
   */
  getReplaceTargetReplicaId(operation) {
    return this.repository.getReplaceTargetReplicaId(operation);
  }

  /**
   * Get service rows for an entity.
   * @readModel COORDINATOR_ENTITY_SERVICES —
   *   READ_MODEL_SOURCE.SYSTEM_TABLE_CACHE
   * @param {Object} params - Lookup parameters.
   * @param {string} params.partitionId - Partition ID.
   * @param {string} params.entityType - Entity type.
   * @param {string} params.entityId - Entity ID.
   * @return {Array<Object>} Matching services rows.
   * @private
   */
  getEntityServiceRows({partitionId, entityType, entityId}) {
    return this.repository.getEntityServiceRows({
      partitionId,
      entityType,
      entityId,
    });
  }

  /**
   * The SERVICES rows of one entity as an owner fact of the services-p1
   * leader: the coordinator's one adapter for the inventory consumers that
   * decide from those rows (topology guard, replica-id allocator, over-target
   * hold, retired REPLACE-source check). READY or UNAVAILABLE; rows only
   * through ownerFactEntityServiceRows.
   * @param {Object} identity - {entityType, entityId}.
   * @param {boolean} [requireQuorum] - Fresh placement effect check.
   * @return {Promise<Object>} The readOwnerFact answer.
   */
  readEntityServiceOwnerFact({entityType, entityId}, requireQuorum = false) {
    return readEntityServiceRowsOwnerFact(this.controlPlaneSystemTableGateway,
      {entityType, entityId}, {...CONTROL_PLANE_QUERY_OPTIONS, requireQuorum});
  }

  /**
   * The entity's rows of a READY SERVICES owner fact; an UNAVAILABLE one is
   * the typed refusal of buildServicesInventoryUnavailableError (no decision).
   * @param {Object} identity - {entityType, entityId}.
   * @return {Promise<Array<Object>>} The owner's rows of the entity.
   */
  async readEntityServiceOwnerRows(identity) {
    const fact = await this.readEntityServiceOwnerFact(identity);
    if (fact.state !== OWNER_FACT_STATE.READY) {
      throw this.buildServicesInventoryUnavailableError(fact, identity);
    }
    return ownerFactEntityServiceRows(fact, identity);
  }

  /**
   * The SERVICES rows of one entity in this node's projection: a hint, for
   * discovery only (the partition bootstrap address book).
   * @param {Object} identity - {entityType, entityId}.
   * @return {Promise<Object>} The readHint answer.
   */
  readEntityServiceHint({entityType, entityId}) {
    return readEntityServiceRowsHint(() => this.repository.getEntityServiceRows(
      {partitionId: entityId, entityType, entityId}));
  }

  /**
   * No decision: the typed refusal of a consumer whose SERVICES owner fact is
   * UNAVAILABLE. The caller's existing continuation (the planner's scheduled
   * turn, the workflow's deferred dispatch retry) brings the turn back.
   * @param {Object} answer - The UNAVAILABLE owner fact or hint.
   * @param {Object} identity - {entityType, entityId}.
   * @return {Error} The typed refusal.
   */
  buildServicesInventoryUnavailableError(answer, {entityType, entityId}) {
    const error = new Error(`SERVICES inventory of ${entityType} ${entityId} ` +
      `unavailable: ${answer.reason}`);
    error.rebalanceSkipReason = REBALANCER_SKIP_REASON.SERVICES_INVENTORY_UNAVAILABLE;
    error.reasonCode = answer.reason;
    error.nextAction = OWNER_CONTRACT_NEXT_ACTION.RETRY;
    error.deferRetry = true;
    if (Number.isSafeInteger(answer.retryAfterMs)) error.retryAfterMs = answer.retryAfterMs;
    return error;
  }

  /**
   * The strict readers' observation of an entity's SERVICES rows (the
   * priority surplus REMOVE fence, the ledger quorum-spread confirmation):
   * the read mode is the caller's and has no default.
   * @param {Object} params
   * @param {string} params.partitionId
   * @param {string} params.entityType
   * @param {string} params.entityId
   * @param {Object} params.readOptions - With an explicit authoritativeReadMode.
   * @return {Promise<Object>}
   * @private
   */
  async getAuthoritativeEntityServiceRowsObservation({
    partitionId,
    entityType,
    entityId,
    readOptions,
  }) {
    if (typeof readOptions?.authoritativeReadMode !== 'string') {
      throw new TypeError(STRICT_READ_MODE_REQUIRED);
    }
    const result = await readAuthoritativeEntityServiceRows(
      this.controlPlaneSystemTableGateway,
      {
        partitionId,
        entityType: entityType || SERVICE_TYPE.PARTITION,
        entityId,
      },
      {...CONTROL_PLANE_QUERY_OPTIONS, ...readOptions},
    );
    const requireLeaderWitness =
      readOptions?.leaderMode === CONTROL_PLANE_READ_LEADER_MODE?.REQUIRED;
    const hasUsableRows =
      result?.success === true &&
      result?.partial !== true &&
      result?.rowSetComplete === true &&
      Array.isArray(result?.rows);
    const hasCompleteLeaderProvenance =
      hasUsableRows &&
      result?.rowSetComplete === true &&
      isValidLeaderReadAuthorityWitness(
        result?.readAuthorityWitness,
        INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.SERVICES],
      );
    const available = requireLeaderWitness ?
      hasCompleteLeaderProvenance :
      hasUsableRows;
    return Object.freeze({
      available,
      rows: available ? result.rows : [],
      rowSetComplete:
        result?.rowSetComplete === true && result?.partial !== true,
      partial: result?.partial === true,
      readAuthorityWitness: result?.readAuthorityWitness || null,
      error: result?.error || null,
      reasonCode: result?.reasonCode || null,
      source: result?.source || null,
      retryAfterMs: getControlPlaneRetryAfterMs(result),
      snapshotVersion: result?.snapshotVersion ?? null,
      observedAtMs:
        Number.isFinite(result?.observedAtMs) ? result.observedAtMs : null,
    });
  }

  /**
   * Merge cache-visible and authoritative entity service rows into one node
   * occupancy snapshot so create-time invariants are adjudicated once.
   * @param {Array<Object>} cacheServiceRows
   * @param {Array<Object>} authoritativeServiceRows
   * @return {Array<Object>}
   * @private
   */
  mergeEntityServiceRows(cacheServiceRows = [], authoritativeServiceRows = []) {
    const mergedRowsByTopologyKey = new Map();
    const allRows = [
      ...(Array.isArray(cacheServiceRows) ? cacheServiceRows : []),
      ...(Array.isArray(authoritativeServiceRows) ?
        authoritativeServiceRows :
        []),
    ];
    for (const row of allRows) {
      if (!row || typeof row !== LOCAL_STR_OBJECT) {
        continue;
      }
      const serviceId = String(
        row.service_id ||
          row.serviceId ||
          row.replica_id ||
          row.replicaId ||
          '',
      ).trim();
      const partitionKey = String(
        row.partition_id || row.partitionId || '',
      ).trim();
      const nodeId = String(row.node_id || row.nodeId || '').trim();
      const topologyKey =
        serviceId.length > 0 ?
          serviceId :
          [partitionKey, nodeId].join(':');
      if (topologyKey.length === 0) {
        continue;
      }
      mergedRowsByTopologyKey.set(topologyKey, row);
    }
    return [...mergedRowsByTopologyKey.values()];
  }
}

function applyRebalanceCoordinatorOperationReadMethods(targetClass) {
  const sourcePrototype = RebalanceCoordinatorOperationReadMethods.prototype;
  for (const methodName of Object.getOwnPropertyNames(sourcePrototype)) {
    if (methodName === 'constructor') {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      sourcePrototype,
      methodName,
    );
    Object.defineProperty(targetClass.prototype, methodName, descriptor);
  }
}

export {applyRebalanceCoordinatorOperationReadMethods};
