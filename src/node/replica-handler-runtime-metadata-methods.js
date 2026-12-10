import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {TRANSPORT_EVENT} from '../constants/transport.js';
import {OWNER_FACT_STATE} from '../control-plane/control-plane-owner-fact-read.js';
import {CONTROL_PLANE_READINESS_DIMENSION} from
  '../control-plane/control-plane-readiness-constants.js';
import {COMMITTED_MEMBERSHIP_REFUSAL} from '../raft/raft-committed-membership-constants.js';
import {
  ownerFactEntityServiceRows,
  readEntityServiceRowsOwnerFact,
} from '../rebalancer/entity-service-row-read.js';
import {REPLICA_HANDLER_DEFAULT} from './replica-handler-constants.js';

const LOCAL_STR_CONSTRUCTOR = 'constructor';
const GENESIS_GROUP_DISCOVERY_AUTHORITY_UNAVAILABLE =
  'GENESIS_GROUP_DISCOVERY_AUTHORITY_UNAVAILABLE';
const REPLICA_CONTEXT_METADATA_WAIT = Object.freeze({
  wait: 'REPLICA_HANDLER_DEFAULT.SYNC_TIMEOUT_MS',
  awaited: 'partition/table metadata visible to resolve the replica context',
});

function createGenesisDiscoveryAuthorityUnavailableError(partitionId, reason, cause) {
  const error = new Error(
    `GENESIS group discovery authority unavailable for ${partitionId}: ${reason}`,
    {cause},
  );
  error.code = GENESIS_GROUP_DISCOVERY_AUTHORITY_UNAVAILABLE;
  error.errorCode = GENESIS_GROUP_DISCOVERY_AUTHORITY_UNAVAILABLE;
  error.reasonCode = reason;
  error.deferRetry = true;
  return error;
}

function shouldImmediatelyReevaluateHydratedMetadata(priorHydratedCount, hydratedRows, deadline) {
  return priorHydratedCount === 0 && hydratedRows > 0 && Date.now() <= deadline;
}

function waitForMetadataResolutionPoll(signal, intervalMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let onAbort = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (onAbort) signal?.removeEventListener(TRANSPORT_EVENT.ABORT, onAbort);
      resolve();
    };
    onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      finish();
    };
    timer = setTimeout(finish, intervalMs);
    signal?.addEventListener(TRANSPORT_EVENT.ABORT, onAbort, {once: true});
  });
}

/**
 * The replica-context metadata wait spent its bound: one wait_bound_spent
 * ERROR with the last transient resolution error and the hydration the
 * handler attempted.
 * @param {Object} handler - The ReplicaHandler.
 * @param {Object} spent - {partitionId, replicaId, startedAtMs, lastError,
 *   metadataHydrationCount, polls}.
 * @return {void}
 */
function reportReplicaContextMetadataSpent(handler, spent) {
  reportWaitBoundSpent(handler.logger, {
    ...REPLICA_CONTEXT_METADATA_WAIT,
    boundMs: handler.syncTimeoutMs,
    elapsedMs: Date.now() - spent.startedAtMs,
    lastObserved: {
      lastError: spent.lastError?.message ?? null,
      metadataHydratedRows: spent.metadataHydrationCount,
      polls: spent.polls,
    },
    scope: {
      nodeId: handler.nodeId,
      partitionId: spent.partitionId,
      replicaId: spent.replicaId,
    },
  });
}

function assignReplicaHandlerRuntimeMetadataMethods(
  ReplicaHandler,
  options = {},
) {
  const {
    METADATA_RESOLUTION_POLL_INTERVAL_MS,
    PRESSURE_WORK_CLASS,
    PARTITION_METADATA_MISSING_PREFIX,
    PartitionServiceRowOwner,
    ReplicaCleanupTombstoneOwner,
    ReplicaCreateAdmissionOwner,
    REPLICA_HANDLER_ERROR_MSG,
    REPLICA_HANDLER_LITERAL,
    REPLICA_HANDLER_LOG_MSG,
    REPLICA_HANDLER_SERVICE,
    REPLICA_HANDLER_TYPEOF,
    SYSTEM_TABLE_HYDRATION_SQL,
    SYSTEM_TABLE_NAME,
    TABLE_METADATA_MISSING_PREFIX,
    createControlPlaneRuntimeBundle,
    createSystemMetadataGatewayRequiredError,
    partitionMetadataMissingError,
  } = options;
  class ReplicaHandlerRuntimeMetadataMethods {
    async resolveReplicaContextWithRetry(partitionId, replicaId, options = {}) {
      this.throwIfShuttingDown();
      const startedAtMs = Date.now();
      const deadline = startedAtMs + this.syncTimeoutMs;
      let metadataWaitLogged = false;
      let lastError = null;
      let metadataHydrationCount = 0;
      let polls = 0;
      while (Date.now() <= deadline) {
        this.throwIfShuttingDown();
        polls += 1;
        try {
          const context = this.resolveReplicaContext(
            partitionId,
            replicaId,
            options,
          );
          this.clearHydratedMetadataSnapshot(partitionId);
          return context;
        } catch (error) {
          const verifiedContext = await this.tryResolveAuthoritativeGenesisContext(
            error, partitionId, replicaId, options,
          );
          if (verifiedContext) return verifiedContext;
          if (!this.isTransientMetadataResolutionError(error)) {
            this.clearHydratedMetadataSnapshot(partitionId);
            throw error;
          }
          lastError = error;
          const priorHydratedCount = metadataHydrationCount;
          const hydratedRows =
            await this.hydrateMetadataFromAuthority(partitionId);
          metadataHydrationCount += hydratedRows;
          if (!metadataWaitLogged) {
            this.logger.info(
              REPLICA_HANDLER_LOG_MSG.WAITING_METADATA_PROPAGATION,
              {
                partitionId,
                replicaId,
                timeoutMs: this.syncTimeoutMs,
                hydratedRows: metadataHydrationCount,
                nodeId: this.nodeId,
              },
            );
            metadataWaitLogged = true;
          }
          if (shouldImmediatelyReevaluateHydratedMetadata(
            priorHydratedCount, hydratedRows, deadline,
          )) {
            continue;
          }
        }
        this.throwIfShuttingDown();
        await waitForMetadataResolutionPoll(
          this.shutdownAbortController?.signal || null,
          METADATA_RESOLUTION_POLL_INTERVAL_MS,
        );
        this.throwIfShuttingDown();
      }
      reportReplicaContextMetadataSpent(this, {
        partitionId,
        replicaId,
        startedAtMs,
        lastError,
        metadataHydrationCount,
        polls,
      });
      this.clearHydratedMetadataSnapshot(partitionId);
      throw lastError || new Error(partitionMetadataMissingError(partitionId));
    }
    /**
     * Check whether replica context resolution error can be retried.
     * @param {Error} error - Resolution error.
     * @return {boolean} True when error is a transient metadata visibility miss.
     * @private
     */
    isTransientMetadataResolutionError(error) {
      const message =
        typeof error?.message === REPLICA_HANDLER_TYPEOF.STRING ?
          error.message :
          '';
      return (
        message.startsWith(PARTITION_METADATA_MISSING_PREFIX) ||
        message.startsWith(TABLE_METADATA_MISSING_PREFIX)
      );
    }
    /**
     * Resolve replica metadata from the system table cache.
     * @param {string} partitionId - Partition ID.
     * @param {string} replicaId - Replica ID.
     * @return {Object} Resolved metadata.
     * @private
     */
    resolveReplicaContext(partitionId, replicaId, options = {}) {
      if (!this.systemTableCache) {
        throw new Error(REPLICA_HANDLER_ERROR_MSG.CACHE_NOT_AVAILABLE);
      }
      if (
        typeof this.systemTableCache.filter !== REPLICA_HANDLER_TYPEOF.FUNCTION
      ) {
        throw new Error(REPLICA_HANDLER_ERROR_MSG.CACHE_MISSING_FILTER);
      }
      const payloadPartition = this.normalizeBootstrapPartitionMetadata(
        partitionId,
        options.bootstrapPartitionMetadata,
      );
      const payloadTable = this.normalizeBootstrapTableMetadata(
        payloadPartition?.table_id || null,
        options.bootstrapTableMetadata,
      );
      const hydratedMetadata = this.getHydratedMetadataSnapshot(partitionId);
      const partition =
        this.systemTableCache.get(SYSTEM_TABLE_NAME.PARTITIONS, partitionId) ||
        payloadPartition ||
        hydratedMetadata?.partitionRow ||
        null;
      if (!partition) {
        const partitionMetadataMissing =
          REPLICA_HANDLER_ERROR_MSG.PARTITION_METADATA_MISSING;
        throw new Error(partitionMetadataMissing(partitionId));
      }
      const table =
        this.systemTableCache.get(
          SYSTEM_TABLE_NAME.TABLES,
          partition.table_id,
        ) ||
        payloadTable ||
        hydratedMetadata?.tableRow ||
        null;
      if (!table) {
        const tableMetadataMissing =
          REPLICA_HANDLER_ERROR_MSG.TABLE_METADATA_MISSING;
        throw new Error(tableMetadataMissing(partition.table_id));
      }
      let schema = null;
      try {
        schema =
          typeof table.schema_definition === REPLICA_HANDLER_TYPEOF.STRING ?
            JSON.parse(table.schema_definition) :
            table.schema_definition;
      } catch (error) {
        const schemaParseFailed = REPLICA_HANDLER_ERROR_MSG.SCHEMA_PARSE_FAILED;
        throw new Error(schemaParseFailed(error.message));
      }
      const keyRange = {
        start: partition.partition_key_start ?? null,
        end: partition.partition_key_end ?? null,
      };
      const observedServices = this.resolveObservedPartitionServices(
        partitionId,
        hydratedMetadata,
        options,
      );
      // The new replica's membership is its validated committed-membership
      // stamp alone (owner decision O1): the dispatched replica ids and this
      // node's services rows are an address book, never membership, and the
      // stamp kind - not a row count - decides the join mode.
      const stamped = this.resolveStampedBootstrapMembership({
        partitionId,
        replicaId,
        bootstrapMembership: options.bootstrapMembership,
        observedServices,
      });
      return {
        tableId: partition.table_id,
        tableName: table.table_name,
        schema,
        keyRange,
        replicaIds: stamped.replicaIds,
        existingReplicaCount: stamped.existingReplicaCount,
        bootstrapMembership: stamped.bootstrapMembership,
      };
    }
    /**
     * Resolve observed SERVICES rows for bootstrap discovery: authoritative
     * rows when explicitly provided, otherwise cached merged with hydrated.
     * @param {string} partitionId - Partition ID.
     * @param {Object|null} hydratedMetadata - Hydrated metadata snapshot.
     * @param {Object} options - Resolution options.
     * @return {Array<Object>} Partition service rows.
     * @private
     */
    resolveObservedPartitionServices(partitionId, hydratedMetadata, options) {
      if (Array.isArray(options.authoritativeServiceRows)) {
        return options.authoritativeServiceRows;
      }
      return this.mergeHydratedServices(
        this.systemTableCache.filter(
          SYSTEM_TABLE_NAME.SERVICES,
          (service) =>
            service.partition_id === partitionId &&
            service.service_type === REPLICA_HANDLER_SERVICE.TYPE,
        ),
        hydratedMetadata?.serviceRows || [],
      );
    }
    /**
     * Whether this handler has an authoritative control-plane read collaborator
     * capable of leader-qualified SERVICES reads.
     * @return {boolean} True when an authoritative read collaborator is wired.
     * @private
     */
    hasAuthoritativeGenesisDiscoveryGateway() {
      if (this.controlPlaneSystemTableGateway) {
        return true;
      }
      return Boolean(this.cdcIntegrationService?.executeAuthoritativeSystemTableRead);
    }
    /**
     * On a cached GENESIS_REFUSED_GROUP_EXISTS hit with an authoritative
     * control-plane gateway available, re-verify against the services-p1 leader.
     * @param {Error} error - Caught resolution error.
     * @param {string} partitionId - Partition ID.
     * @param {string} replicaId - Replica ID.
     * @param {Object} options - Original resolveReplicaContext options.
     * @return {Promise<Object|null>} Verified context or null when not applicable.
     * @private
     */
    async tryResolveAuthoritativeGenesisContext(error, partitionId, replicaId, options) {
      if (error?.code !== COMMITTED_MEMBERSHIP_REFUSAL.GENESIS_REFUSED_GROUP_EXISTS ||
          !this.hasAuthoritativeGenesisDiscoveryGateway()) {
        return null;
      }
      const gateway = this.getControlPlaneSystemTableGateway();
      const authoritativeServiceRows =
        await this.readAuthoritativeGenesisDiscoveryServices(gateway, partitionId, error);
      this.throwIfShuttingDown();
      try {
        return this.resolveReplicaContext(partitionId, replicaId, {
          ...options,
          authoritativeServiceRows,
        });
      } finally {
        this.clearHydratedMetadataSnapshot(partitionId);
      }
    }
    /**
     * Authoritatively verify partition SERVICES rows via the services-p1 leader
     * owner-fact read after a cached GENESIS_REFUSED_GROUP_EXISTS hit. Never
     * bypasses O1: an unavailable or incomplete authoritative read fails closed
     * with a typed retryable deferral.
     * @param {string} partitionId - Partition ID.
     * @param {Error} refusalError - Original GENESIS_REFUSED_GROUP_EXISTS error.
     * @return {Promise<Array<Object>>} Complete authoritative partition service rows.
     * @private
     */
    async readAuthoritativeGenesisDiscoveryServices(gateway, partitionId, refusalError) {
      const timeoutMs = Number.isSafeInteger(this.syncTimeoutMs) && this.syncTimeoutMs > 0 ?
        this.syncTimeoutMs :
        REPLICA_HANDLER_DEFAULT.SYNC_TIMEOUT_MS;
      const identity = {
        entityType: REPLICA_HANDLER_SERVICE.TYPE,
        entityId: partitionId,
      };
      const fact = await readEntityServiceRowsOwnerFact(gateway, identity, {
        timeoutMs,
        routingReadinessDimension:
          CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
      });
      if (fact.state !== OWNER_FACT_STATE.READY) {
        this.clearHydratedMetadataSnapshot(partitionId);
        throw createGenesisDiscoveryAuthorityUnavailableError(
          partitionId,
          fact.reason,
          refusalError,
        );
      }
      return ownerFactEntityServiceRows(fact, identity);
    }
    /**
     * Hydrate replica metadata from authoritative system-table SQL queries.
     * This covers cases where local cache propagation lags behind the operation.
     * @param {string} partitionId - Partition ID.
     * @return {Promise<number>} Number of hydrated rows.
     * @private
     */
    async hydrateMetadataFromAuthority(partitionId) {
      if (
        !partitionId ||
        typeof partitionId !== REPLICA_HANDLER_TYPEOF.STRING ||
        partitionId.length === 0
      ) {
        return 0;
      }
      const gateway = this.getControlPlaneSystemTableGateway();
      if (!gateway) {
        return 0;
      }
      let hydratedRows = 0;
      try {
        const partitionRows = await this.querySystemTableRows(
          gateway,
          SYSTEM_TABLE_NAME.PARTITIONS,
          SYSTEM_TABLE_HYDRATION_SQL.PARTITION_BY_ID,
          [partitionId],
        );
        const partitionRow = partitionRows[0] || null;
        const tableId = partitionRow?.table_id || null;
        let tableRow = null;
        if (
          typeof tableId === REPLICA_HANDLER_TYPEOF.STRING &&
          tableId.length > 0
        ) {
          const tableRows = await this.querySystemTableRows(
            gateway,
            SYSTEM_TABLE_NAME.TABLES,
            SYSTEM_TABLE_HYDRATION_SQL.TABLE_BY_ID,
            [tableId],
          );
          tableRow = tableRows[0] || null;
        }
        const serviceRows = await this.querySystemTableRows(
          gateway,
          SYSTEM_TABLE_NAME.SERVICES,
          SYSTEM_TABLE_HYDRATION_SQL.PARTITION_SERVICES,
          [partitionId, REPLICA_HANDLER_SERVICE.TYPE],
        );
        this.setHydratedMetadataSnapshot(partitionId, {
          partitionRow,
          tableRow,
          serviceRows,
        });
        hydratedRows += partitionRow ? 1 : 0;
        hydratedRows += tableRow ? 1 : 0;
        hydratedRows += serviceRows.length;
        if (hydratedRows > 0) {
          this.logger.debug(
            REPLICA_HANDLER_LOG_MSG.HYDRATED_METADATA_FROM_QUERY,
            {
              partitionId,
              hydratedRows,
              nodeId: this.nodeId,
            },
          );
        }
        return hydratedRows;
      } catch (error) {
        this.logger.debug(
          REPLICA_HANDLER_LOG_MSG.METADATA_HYDRATION_QUERY_FAILED,
          {
            partitionId,
            error: error.message,
            nodeId: this.nodeId,
          },
        );
        return 0;
      }
    }
    /**
     * Apply bootstrap metadata payload rows into the local cache before context
     * resolution retries. This avoids waiting for eventual CDC visibility when
     * the coordinator already knows the canonical rows.
     * @param {Object} options
     * @param {string} options.partitionId
     * @param {Object|null} options.bootstrapTableMetadata
     * @param {Object|null} options.bootstrapPartitionMetadata
     * @return {void}
     * @private
     */
    applyBootstrapMetadataPayload(options = {}) {
      const partitionRow = this.normalizeBootstrapPartitionMetadata(
        options.partitionId,
        options.bootstrapPartitionMetadata,
      );
      const tableRow = this.normalizeBootstrapTableMetadata(
        partitionRow?.table_id || null,
        options.bootstrapTableMetadata,
      );
      this.setHydratedMetadataSnapshot(options.partitionId, {
        partitionRow,
        tableRow,
      });
    }
    /**
     * Normalize bootstrap table metadata from a CREATE_REPLICA payload.
     * @param {string|null} expectedTableId
     * @param {Object|null} tableRow
     * @return {Object|null}
     * @private
     */
    normalizeBootstrapTableMetadata(expectedTableId, tableRow) {
      if (!tableRow || typeof tableRow !== REPLICA_HANDLER_TYPEOF.OBJECT) {
        return null;
      }
      const tableId = tableRow.table_id || tableRow.tableId || null;
      if (
        typeof tableId !== REPLICA_HANDLER_TYPEOF.STRING ||
        tableId.length === 0
      ) {
        return null;
      }
      if (expectedTableId && tableId !== expectedTableId) {
        return null;
      }
      return {
        ...tableRow,
        table_id: tableId,
      };
    }
    /**
     * Normalize bootstrap partition metadata from a CREATE_REPLICA payload.
     * @param {string} expectedPartitionId
     * @param {Object|null} partitionRow
     * @return {Object|null}
     * @private
     */
    normalizeBootstrapPartitionMetadata(expectedPartitionId, partitionRow) {
      if (
        !partitionRow ||
        typeof partitionRow !== REPLICA_HANDLER_TYPEOF.OBJECT
      ) {
        return null;
      }
      const partitionId =
        partitionRow.partition_id || partitionRow.partitionId || null;
      const tableId = partitionRow.table_id || partitionRow.tableId || null;
      if (
        partitionId !== expectedPartitionId ||
        typeof tableId !== REPLICA_HANDLER_TYPEOF.STRING ||
        tableId.length === 0
      ) {
        return null;
      }
      return {
        ...partitionRow,
        partition_id: partitionId,
        table_id: tableId,
      };
    }
    /**
     * Execute a system-table query and normalize result to row array.
     * @param {ControlPlaneSystemTableGateway} gateway - Canonical read ingress.
     * @param {string} tableName - System table name.
     * @param {string} sql - Query text.
     * @param {Array<*>} params - Positional params.
     * @return {Promise<Array<Object>>}
     * @private
     */
    async querySystemTableRows(gateway, tableName, sql, params = []) {
      if (!gateway) {
        throw createSystemMetadataGatewayRequiredError({
          serviceName: REPLICA_HANDLER_LITERAL.REPLICAHANDLER,
          tableName,
          operation: REPLICA_HANDLER_LITERAL.READ,
        });
      }
      const result = await gateway.readRows(tableName, sql, params, {
        workClass: PRESSURE_WORK_CLASS.CRITICAL,
      });
      if (result.success === false) {
        throw new Error(
          result.error || REPLICA_HANDLER_LITERAL.SYSTEM_TABLE_QUERY_FAILED,
        );
      }
      return Array.isArray(result.rows) ? result.rows : [];
    }
    getControlPlaneSystemTableGateway() {
      if (this.controlPlaneSystemTableGateway) {
        return this.controlPlaneSystemTableGateway;
      }
      this.controlPlaneSystemTableGateway = createControlPlaneRuntimeBundle({
        nodeId: this.nodeId,
        getSqlQueryEngine: () => this.getMetadataSqlQueryEngine(),
        getCdcIntegrationService: () => this.cdcIntegrationService,
        getSystemTableCache: () => this.systemTableCache,
      }).controlPlaneSystemTableGateway;
      return this.controlPlaneSystemTableGateway;
    }
    getPartitionServiceRowOwner() {
      if (this.partitionServiceRowOwner) {
        return this.partitionServiceRowOwner;
      }
      this.partitionServiceRowOwner = new PartitionServiceRowOwner({
        systemTableWriter: this.getControlPlaneSystemTableGateway(),
      });
      return this.partitionServiceRowOwner;
    }
    getReplicaCleanupTombstoneOwner() {
      if (this.replicaCleanupTombstoneOwner) {
        return this.replicaCleanupTombstoneOwner;
      }
      this.replicaCleanupTombstoneOwner = new ReplicaCleanupTombstoneOwner({
        gateway: this.getControlPlaneSystemTableGateway(),
        logger: this.logger,
      });
      return this.replicaCleanupTombstoneOwner;
    }
    getReplicaCreateAdmissionOwner() {
      if (this.replicaCreateAdmissionOwner) {
        return this.replicaCreateAdmissionOwner;
      }
      this.replicaCreateAdmissionOwner = ReplicaCreateAdmissionOwner.acquire({
        gateway: this.getControlPlaneSystemTableGateway(),
        nodeId: this.nodeId,
        ownerIncarnation: this.ownerIncarnation,
        now: () => this.replicaStateMachine?.now?.() ?? Date.now(),
      });
      return this.replicaCreateAdmissionOwner;
    }
    /**
     * @return {Object|null}
     * @private
     */
    getMetadataSqlQueryEngine() {
      if (this.cdcIntegrationService?.sqlQueryEngine) {
        return this.cdcIntegrationService.sqlQueryEngine;
      }
      if (
        typeof this.cdcIntegrationService?.executeSQL ===
        REPLICA_HANDLER_TYPEOF.FUNCTION
      ) {
        return {
          executeQuery: (sql, params = []) => {
            return this.cdcIntegrationService.executeSQL(sql, params);
          },
        };
      }
      return null;
    }
    /**
     * @param {string} partitionId
     * @return {Object|null}
     * @private
     */
    getHydratedMetadataSnapshot(partitionId) {
      if (
        typeof partitionId !== REPLICA_HANDLER_TYPEOF.STRING ||
        partitionId.length === 0
      ) {
        return null;
      }
      return this.hydratedMetadataByPartitionId.get(partitionId) || null;
    }
    /**
     * @param {string} partitionId
     * @param {Object} snapshot
     * @return {void}
     * @private
     */
    setHydratedMetadataSnapshot(partitionId, snapshot = {}) {
      if (
        typeof partitionId !== REPLICA_HANDLER_TYPEOF.STRING ||
        partitionId.length === 0
      ) {
        return;
      }
      const existingSnapshot =
        this.getHydratedMetadataSnapshot(partitionId) || {};
      const serviceRows = Array.isArray(snapshot.serviceRows) ?
        snapshot.serviceRows.filter(
          (row) => row && typeof row === REPLICA_HANDLER_TYPEOF.OBJECT,
        ) :
        existingSnapshot.serviceRows || [];
      this.hydratedMetadataByPartitionId.set(partitionId, {
        partitionRow:
          snapshot.partitionRow || existingSnapshot.partitionRow || null,
        tableRow: snapshot.tableRow || existingSnapshot.tableRow || null,
        serviceRows,
      });
    }
    /**
     * @param {string} partitionId
     * @return {void}
     * @private
     */
    clearHydratedMetadataSnapshot(partitionId) {
      if (
        typeof partitionId !== REPLICA_HANDLER_TYPEOF.STRING ||
        partitionId.length === 0
      ) {
        return;
      }
      this.hydratedMetadataByPartitionId.delete(partitionId);
    }
    /**
     * @param {Array<Object>} cachedRows
     * @param {Array<Object>} hydratedRows
     * @return {Array<Object>}
     * @private
     */
    mergeHydratedServices(cachedRows = [], hydratedRows = []) {
      const mergedRows = new Map();
      for (const row of Array.isArray(cachedRows) ? cachedRows : []) {
        const serviceId = row?.service_id || row?.replica_id;
        if (
          typeof serviceId === REPLICA_HANDLER_TYPEOF.STRING &&
          serviceId.length > 0
        ) {
          mergedRows.set(serviceId, row);
        }
      }
      for (const row of Array.isArray(hydratedRows) ? hydratedRows : []) {
        const serviceId = row?.service_id || row?.replica_id;
        if (
          typeof serviceId === REPLICA_HANDLER_TYPEOF.STRING &&
          serviceId.length > 0
        ) {
          mergedRows.set(serviceId, row);
        }
      }
      return Array.from(mergedRows.values());
    }
  }
  for (const methodName of Object.getOwnPropertyNames(
    ReplicaHandlerRuntimeMetadataMethods.prototype,
  )) {
    if (methodName === LOCAL_STR_CONSTRUCTOR) {
      continue;
    }
    Object.defineProperty(
      ReplicaHandler.prototype,
      methodName,
      Object.getOwnPropertyDescriptor(
        ReplicaHandlerRuntimeMetadataMethods.prototype,
        methodName,
      ),
    );
  }
}

export {assignReplicaHandlerRuntimeMetadataMethods};
