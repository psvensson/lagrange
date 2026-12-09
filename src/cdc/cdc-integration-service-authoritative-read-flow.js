import {types} from 'node:util';
import {CDC_INTEGRATION_SERVICE_SHARED} from './cdc-integration-service-shared.js';
import {
  buildLocalAuthoritativeObservation,
  executeLocalSystemTableRead,
  isLocalPartitionServiceLeader,
  resolveLocalSystemTableServices,
  resolveSystemTablePartitionIds,
  selectLocalPartitionWitness,
} from './cdc-integration-service-local-system-table-routing.js';
import {
  resolveSystemCacheRowMergeKey,
} from '../cache/system-cache-key-descriptor.js';
import {
  buildOwnerRpcSqlFallbackQueryOptions,
  executeAuthoritativeOwnerRpcRead,
  executeAuthoritativeSqlFallbackRead,
  executeInProcessLeaderRead,
  getLocalQueryTransportReadiness,
  maybeReseedBootstrapOverlay,
  normalizeAuthoritativeReadLocalQueryTransport,
  shouldRetryOwnerRpcReadViaSqlFallback,
} from './cdc-integration-service-owner-rpc-read-execution.js';
import {
  resolveAuthoritativeReadModeContract,
} from '../control-plane/control-plane-system-table-gateway-read-contracts.js';
import {
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../control-plane/control-plane-system-table-gateway-constants.js';
import {CDC_ERROR_CODE} from './cdc-constants.js';
import {
  executeAuthoritativeReadWithPagination,
  parseUnpaginatedSystemTableFullRead,
} from '../control-plane/control-plane-system-table-gateway-paginated-read.js';
const {
  AUTHORITATIVE_READ_SOURCE,
  AUTHORITATIVE_ROW_VERSION_FIELD_CANDIDATES,
  CDC_INTEGRATION_SERVICE_ERROR,
  CDC_INTEGRATION_SERVICE_LITERAL,
  CONTROL_PLANE_READINESS_DIMENSION,
  INITIAL_PARTITION_IDS,
  LOCAL_SYSTEM_TABLE_QUERY_CONSISTENCY,
  QUERY_TRANSPORT_NOT_READY_ERROR_CODE,
  SERVICE_STATUS,
  SERVICE_TYPE,
  SYSTEM_TABLE_NAME,
} = CDC_INTEGRATION_SERVICE_SHARED;

const arrayIsArray = Array.isArray;
const canonicalObjectPrototype = Object.prototype;
const isProxy = types.isProxy.bind(types);
const objectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const objectGetPrototypeOf = Object.getPrototypeOf;
const objectHasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const JSON_SERIALIZATION_HOOK_PROPERTY = 'toJSON';
const DATA_DESCRIPTOR_VALUE_PROPERTY = 'value';
const ABSENT_WITNESS_VALUE = null;
const EMPTY_WITNESS_ARRAY = Object.freeze([]);
const ABSENT_OBSERVATION_VALUE = null;
const EMPTY_ROW_ARRAY = Object.freeze([]);
const SINGLE_ROW_SET_COUNT = 1;
function resolveExpectedMinimumRowCount(options) {
  const candidate = options?.queryOptions?.expectedUniqueKeyCount;
  return Number.isSafeInteger(candidate) && candidate > 0 ?
    candidate :
    SINGLE_ROW_SET_COUNT;
}
const UNAVAILABLE_LOCAL_READ_SNAPSHOT = Object.freeze({
  available: false,
  servedByLocalFollower: false,
  rows: EMPTY_ROW_ARRAY,
  rowSetComplete: false,
  readAuthorityWitness: ABSENT_WITNESS_VALUE,
  readAuthorityWitnesses: EMPTY_WITNESS_ARRAY,
  authoritativeObservation: ABSENT_OBSERVATION_VALUE,
});

function isFlatJsonValue(value) {
  return value === null || value === undefined ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean';
}

function hasJsonHook(value, prototype) {
  if (objectGetOwnPropertyDescriptor(
    value,
    JSON_SERIALIZATION_HOOK_PROPERTY,
  )) {
    return true;
  }
  return prototype === canonicalObjectPrototype &&
    objectGetOwnPropertyDescriptor(
      canonicalObjectPrototype,
      JSON_SERIALIZATION_HOOK_PROPERTY,
    ) !== undefined;
}

function isInspectableFlatJsonRecord(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    arrayIsArray(value) ||
    isProxy(value)
  ) {
    return false;
  }
  const prototype = objectGetPrototypeOf(value);
  return (
    prototype === canonicalObjectPrototype || prototype === null
  ) && !hasJsonHook(value, prototype);
}

function hasEquivalentFlatJsonOwnValue(candidate, existing, key) {
  const candidateDescriptor = objectGetOwnPropertyDescriptor(candidate, key);
  const existingDescriptor = objectGetOwnPropertyDescriptor(existing, key);
  return Boolean(
    candidateDescriptor &&
    existingDescriptor &&
    objectHasOwn(candidateDescriptor, DATA_DESCRIPTOR_VALUE_PROPERTY) &&
    objectHasOwn(existingDescriptor, DATA_DESCRIPTOR_VALUE_PROPERTY) &&
    isFlatJsonValue(candidateDescriptor.value) &&
    candidateDescriptor.value === existingDescriptor.value,
  );
}

function areEquivalentFlatJsonRows(candidate, existing) {
  if (
    !isInspectableFlatJsonRecord(candidate) ||
    !isInspectableFlatJsonRecord(existing)
  ) return false;
  const candidateKeys = objectKeys(candidate);
  const existingKeys = objectKeys(existing);
  if (candidateKeys.length !== existingKeys.length) {
    return false;
  }
  for (const key of candidateKeys) {
    if (!hasEquivalentFlatJsonOwnValue(candidate, existing, key)) {
      return false;
    }
  }
  return true;
}

function resolveAuthoritativeRowVersion(service, row) {
  if (!row || typeof row !== 'object') {
    return null;
  }

  for (const fieldName of AUTHORITATIVE_ROW_VERSION_FIELD_CANDIDATES) {
    const value = row[fieldName];
    if (value === undefined || value === null) {
      continue;
    }

    const comparable = service.normalizeComparableCacheFieldValue(value);
    if (comparable !== null) {
      return comparable;
    }

    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }

  return null;
}

function getAuthoritativeRepairRowRank(service, row, rowRanks) {
  const existingRank = rowRanks?.get(row);
  if (existingRank) return existingRank;
  const rank = {
    row,
    serializedLength: null,
    version: resolveAuthoritativeRowVersion(service, row),
  };
  rowRanks?.set(row, rank);
  return rank;
}

function getAuthoritativeRepairRowSerializedLength(rank) {
  if (rank.serializedLength === null) {
    rank.serializedLength = JSON.stringify(rank.row).length;
  }
  return rank.serializedLength;
}

function compareAuthoritativeRepairRows(
  service,
  candidate,
  existing,
  rowRanks = null,
) {
  const candidateRank = getAuthoritativeRepairRowRank(
    service,
    candidate,
    rowRanks,
  );
  const existingRank = getAuthoritativeRepairRowRank(
    service,
    existing,
    rowRanks,
  );
  const candidateVersion = candidateRank.version;
  const existingVersion = existingRank.version;

  if (candidateVersion !== null && existingVersion !== null) {
    if (candidateVersion === existingVersion) {
      if (areEquivalentFlatJsonRows(candidate, existing)) {
        return false;
      }
      return getAuthoritativeRepairRowSerializedLength(candidateRank) >
        getAuthoritativeRepairRowSerializedLength(existingRank);
    }
    return candidateVersion > existingVersion;
  }

  if (candidateVersion !== null) {
    return true;
  }

  if (existingVersion !== null) {
    return false;
  }

  if (areEquivalentFlatJsonRows(candidate, existing)) {
    return false;
  }

  return getAuthoritativeRepairRowSerializedLength(candidateRank) >
    getAuthoritativeRepairRowSerializedLength(existingRank);
}

function mergeAuthoritativeRowSetsWithKeyAudit(service, tableName, rowSets) {
  const mergedRows = new Map();
  const rowRanks = new Map();
  let unkeyedRowCount = 0;
  for (const rowSet of rowSets) {
    const rows = arrayIsArray(rowSet) ? rowSet : EMPTY_ROW_ARRAY;
    for (const row of rows) {
      const key = resolveSystemCacheRowMergeKey(tableName, row);
      if (key === undefined) {
        unkeyedRowCount += 1;
        continue;
      }
      const existing = mergedRows.get(key);
      if (!existing || compareAuthoritativeRepairRows(service, row, existing, rowRanks)) {
        mergedRows.set(key, row);
      }
    }
  }
  return {rows: [...mergedRows.values()], unkeyedRowCount};
}

function mergeAuthoritativeSystemTableRowSets(service, tableName, rowSets) {
  return mergeAuthoritativeRowSetsWithKeyAudit(service, tableName, rowSets).rows;
}

function resolveLocalAuthoritativeMergedRows(service, tableName, rowSets) {
  if (rowSets.length === 0) return {usable: true, rows: EMPTY_ROW_ARRAY};
  if (rowSets.length === SINGLE_ROW_SET_COUNT) return {usable: true, rows: [...rowSets[0]]};
  const merged = mergeAuthoritativeRowSetsWithKeyAudit(service, tableName, rowSets);
  return merged.unkeyedRowCount > 0 ?
    {usable: false, rows: EMPTY_ROW_ARRAY} :
    {usable: true, rows: merged.rows};
}

function hasLocalAuthoritativeReadFailureEvidence(result) {
  return [
    result?.failedPartitions,
    result?.partitionErrors,
    result?.participantFailures,
  ].some((collection) => Array.isArray(collection) && collection.length > 0);
}

function localAuthoritativeReadRowsAreUsable(result) {
  return (
    result?.success === true &&
    result?.partial !== true &&
    result?.rowSetComplete !== false &&
    !hasLocalAuthoritativeReadFailureEvidence(result) &&
    Array.isArray(result.rows)
  );
}

function isLocalPartitionRowSetComplete(result) {
  return (
    localAuthoritativeReadRowsAreUsable(result) &&
    result?.rowSetComplete === true
  );
}

function haveAllExpectedSystemTablePartitions(
  tableName,
  expectedPartitionIds,
  witnessList,
) {
  const canonicalPartitionId = INITIAL_PARTITION_IDS[tableName] || null;
  if (
    !canonicalPartitionId ||
    !Array.isArray(expectedPartitionIds) ||
    expectedPartitionIds.length !== 1 ||
    expectedPartitionIds[0] !== canonicalPartitionId
  ) {
    return false;
  }
  const witnessedPartitionIds = new Set(
    witnessList
      .map((witness) => witness?.partitionId)
      .filter((partitionId) => typeof partitionId === 'string' && partitionId.length > 0),
  );
  return (
    witnessedPartitionIds.size === 1 &&
    witnessedPartitionIds.has(canonicalPartitionId)
  );
}

async function queryLocalAuthoritativeSystemTableRows(
  service, tableName, sql, params = [], options = {},
) {
  const expectedPartitionIds = resolveSystemTablePartitionIds(service, tableName);
  const localServices = resolveLocalSystemTableServices(service, tableName, {
    consistency: options.consistency,
  });
  if (localServices.length === 0) return UNAVAILABLE_LOCAL_READ_SNAPSHOT;

  const rowSets = [];
  const collectedWitnesses = [];
  let completePartitionCount = 0;
  let leaderReadCount = 0;
  let available = false;

  for (const partitionService of localServices) {
    try {
      const result = await executeLocalSystemTableRead(
        service, partitionService, sql, params,
      );
      if (!localAuthoritativeReadRowsAreUsable(result)) continue;
      rowSets.push(result.rows);
      const witness = selectLocalPartitionWitness(service, partitionService, result);
      if (witness) {
        collectedWitnesses.push(witness);
        if (isLocalPartitionRowSetComplete(result)) completePartitionCount += 1;
      }
      leaderReadCount += Number(isLocalPartitionServiceLeader(partitionService));
      available = true;
    } catch (error) {
      service.logger.warn(
        CDC_INTEGRATION_SERVICE_LITERAL.FAILED_TO_READ_AUTHORITATIVE_SYSTEM_TABLE_ROWS_FROM_LOCAL +
          CDC_INTEGRATION_SERVICE_LITERAL.PARTITION_REPLICA,
        {
          nodeId: service.nodeId,
          tableName,
          partitionId: partitionService?.partitionId || null,
          replicaId: partitionService?.replicaId || null,
          error: error?.message || String(error),
        },
      );
    }
  }

  if (!available) return UNAVAILABLE_LOCAL_READ_SNAPSHOT;
  const mergedResult = resolveLocalAuthoritativeMergedRows(service, tableName, rowSets);
  if (!mergedResult.usable) return UNAVAILABLE_LOCAL_READ_SNAPSHOT;

  const rowSetComplete =
    completePartitionCount === localServices.length &&
    rowSets.length === localServices.length &&
    collectedWitnesses.length === localServices.length &&
    haveAllExpectedSystemTablePartitions(tableName, expectedPartitionIds, collectedWitnesses);
  const primaryWitness = collectedWitnesses[0] || ABSENT_WITNESS_VALUE;
  const authoritativeObservation = buildLocalAuthoritativeObservation(
    tableName, rowSetComplete, collectedWitnesses, sql, params,
  );

  return {
    available: true,
    servedByLocalFollower: leaderReadCount < rowSets.length,
    rows: mergedResult.rows,
    rowSetComplete,
    readAuthorityWitness: primaryWitness,
    readAuthorityWitnesses: collectedWitnesses,
    authoritativeObservation,
  };
}

function buildSystemTableOperationDiagnostics(service, tableName, options = {}) {
  const queryOptions =
    options?.queryOptions && typeof options.queryOptions === 'object' ?
      options.queryOptions :
      {};

  const routingReadinessDimension =
    queryOptions.routingReadinessDimension ||
    CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE;

  const partitionIds = resolveSystemTablePartitionIds(service, tableName);
  const partitionId = partitionIds[0] || null;

  // CL-012: these diagnostics are built on EVERY authoritative read, and a
  // partition routing snapshot evaluates full node readiness per service
  // row — the inclusive-time profile pinned this eager enrichment inside
  // the seed's 20-95s event-loop gaps. The routing-snapshot-derived fields
  // are informational only and every consumer already falls back to the
  // cache-derived values below, so the snapshot is no longer built here.
  const routingSnapshot = null;

  let partitionRow = null;
  let serviceRows = [];
  if (
    service.systemTableCache &&
    typeof service.systemTableCache.filter === 'function'
  ) {
    const partitionRows =
      service.systemTableCache.filter(SYSTEM_TABLE_NAME.PARTITIONS, (row) => {
        const rowPartitionId =
          row?.partition_id || row?.partitionId || row?.id || null;

        if (partitionId && rowPartitionId === partitionId) {
          return true;
        }

        return row?.table_name === tableName || row?.tableName === tableName;
      }) || [];

    partitionRow = partitionRows[0] || null;

    if (partitionId) {
      serviceRows =
        service.systemTableCache.filter(SYSTEM_TABLE_NAME.SERVICES, (row) => {
          return (
            row?.partition_id === partitionId &&
            row?.service_type === SERVICE_TYPE.PARTITION
          );
        }) || [];
    }
  }

  const leaderNodeId =
    routingSnapshot?.canonicalLeaderNodeId ||
    partitionRow?.leader_node_id ||
    partitionRow?.leaderNodeId ||
    null;

  const serviceRowCount =
    Number.isFinite(routingSnapshot?.serviceRowCount) ?
      routingSnapshot.serviceRowCount :
      serviceRows.length;

  const routableServiceCount = Number.isFinite(
    routingSnapshot?.routableServiceCount,
  ) ?
    routingSnapshot.routableServiceCount :
    serviceRows.filter((row) => {
      return (
        row?.status === SERVICE_STATUS.ACTIVE &&
        typeof row?.address === 'string' &&
        row.address.length > 0
      );
    }).length;

  return Object.freeze({
    partitionId,
    leaderNodeId:
      typeof leaderNodeId === 'string' && leaderNodeId.length > 0 ?
        leaderNodeId :
        null,
    serviceRowCount,
    routableServiceCount,
    queryTimeoutMs:
      Number.isFinite(queryOptions.timeoutMs) &&
      queryOptions.timeoutMs > 0 ?
        Math.floor(queryOptions.timeoutMs) :
        null,
    routingReadinessDimension,
    deniedByReadiness:
      routingSnapshot &&
      typeof routingSnapshot.deniedByNodeId === 'object' ?
        Object.keys(routingSnapshot.deniedByNodeId).length > 0 :
        false,
  });
}

function normalizeLocalSystemTableWriteResult(result) {
  if (!result || typeof result !== 'object') {
    return result;
  }

  if (
    typeof result.affectedRows === 'number' ||
    typeof result.changes !== 'number'
  ) {
    return result;
  }

  return {
    ...result,
    affectedRows: result.changes,
  };
}

function buildAuthoritativeReadDeliveryOptions(options, readAuthority) {
  return {
    readAuthority,
    cacheFallbackPredicate: options?.cacheFallbackPredicate,
    workClass: options?.workClass,
    deliveryPriority: options?.deliveryPriority,
  };
}

function attachAuthoritativeReadQueryOptions(deliveryOptions, options) {
  return {
    ...deliveryOptions,
    queryOptions:
      options?.queryOptions && typeof options.queryOptions === 'object' ?
        options.queryOptions :
        {},
  };
}

function isShutDownAuthoritativeReadResult(result) {
  return result?.code === CDC_ERROR_CODE.SHUT_DOWN ||
    result?.errorCode === CDC_ERROR_CODE.SHUT_DOWN;
}

function canUsePreferredLocalReadAfterOwnerRpc(ownerRpcResult, canServePreferredLocalRead) {
  return ownerRpcResult.success !== true && canServePreferredLocalRead;
}

async function executeAuthoritativeSystemTableRead(
  service,
  tableName,
  sql,
  params = [],
  options = {},
) {
  const readAuthority = options?.readAuthority || null;
  if (!readAuthority || Object.isFrozen(readAuthority) !== true) {
    return {
      success: false,
      error: CDC_INTEGRATION_SERVICE_ERROR.READ_AUTHORITY_REQUIRED,
      rows: [],
    };
  }
  const authoritativeReadModeContract =
    resolveAuthoritativeReadModeContract(readAuthority);
  const canonicalOptions = attachAuthoritativeReadQueryOptions(
    buildAuthoritativeReadDeliveryOptions(options, readAuthority),
    options,
  );
  const statement = sql || `SELECT * FROM ${tableName}`;
  const fullTablePlan = parseUnpaginatedSystemTableFullRead(tableName, statement, params);
  const requireOwnerRpcRead =
    authoritativeReadModeContract.requireOwnerRpcRead;
  const leaderRequired =
    readAuthority.leaderMode === CONTROL_PLANE_READ_LEADER_MODE.REQUIRED;
  const preferredConsistency = leaderRequired ?
    LOCAL_SYSTEM_TABLE_QUERY_CONSISTENCY.LOCAL_LEADER :
    readAuthority.localReadConsistency;
  const preferOwnerRpcRead = authoritativeReadModeContract.preferOwnerRpcRead;
  const allowOwnerRpcFallback = authoritativeReadModeContract.allowOwnerRpcFallback;
  const baseDiagnostics = buildSystemTableOperationDiagnostics(
    service, tableName, canonicalOptions,
  );
  let localRead = UNAVAILABLE_LOCAL_READ_SNAPSHOT;
  let localReplicaFallbackHit = false;
  const readLocalAuthoritativeRows = async () => {
    localRead = await queryLocalAuthoritativeSystemTableRows(
      service, tableName, statement, params,
      {consistency: preferredConsistency},
    );
    if (
      !leaderRequired && !localRead.available &&
      readAuthority.replicaFallbackConsistency &&
      readAuthority.replicaFallbackConsistency !== preferredConsistency
    ) {
      localRead = await queryLocalAuthoritativeSystemTableRows(
        service, tableName, statement, params,
        {consistency: readAuthority.replicaFallbackConsistency},
      );
      localReplicaFallbackHit = localRead.available;
    }
  };

  const buildLocalReadResult = () => ({
    success: true,
    rows: localRead.rows,
    count: localRead.rows.length,
    rowCount: localRead.rows.length,
    rowSetComplete: localRead.rowSetComplete === true,
    readAuthorityWitness: localRead.readAuthorityWitness || ABSENT_WITNESS_VALUE,
    readAuthorityWitnesses: Array.isArray(localRead.readAuthorityWitnesses) ?
      localRead.readAuthorityWitnesses :
      EMPTY_WITNESS_ARRAY,
    authoritativeObservation:
      localRead.authoritativeObservation || ABSENT_OBSERVATION_VALUE,
    source: AUTHORITATIVE_READ_SOURCE.LOCAL_PARTITION_REPLICA,
    localReadHit: true,
    localReplicaFallbackHit,
    queryTimeoutMs: baseDiagnostics.queryTimeoutMs,
    systemTableDiagnostics: {
      ...baseDiagnostics,
      localReadHit: true,
      localReplicaFallbackHit,
      routedToNode: null,
      deniedByReadiness: false,
    },
  });

  if (!requireOwnerRpcRead) {
    await readLocalAuthoritativeRows();
  }

  const canServePreferredLocalRead =
    preferOwnerRpcRead && localRead.available && !requireOwnerRpcRead;
  const localReadSatisfiesAuthority =
    localRead.available &&
    (!leaderRequired ||
      (localRead.rowSetComplete === true && Boolean(localRead.readAuthorityWitness)));
  const expectedMinimumRowCount = resolveExpectedMinimumRowCount(options);
  const shouldConfirmEmptyLocalReadWithOwnerRpc =
    authoritativeReadModeContract.confirmEmptyLocalReadWithOwnerRpc === true &&
    allowOwnerRpcFallback &&
    localReadSatisfiesAuthority && localRead.servedByLocalFollower &&
    localRead.rows.length < expectedMinimumRowCount &&
    !preferOwnerRpcRead &&
    !requireOwnerRpcRead;

  if (
    localReadSatisfiesAuthority &&
    !preferOwnerRpcRead &&
    !requireOwnerRpcRead &&
    !shouldConfirmEmptyLocalReadWithOwnerRpc
  ) {
    return buildLocalReadResult();
  }

  // A leader-REQUIRED read on the node hosting the leader asks it in process
  // (the same receiver entry), before needing a transport or a query engine.
  const inProcessLeaderRead = (requireOwnerRpcRead || leaderRequired) ?
    await executeAuthoritativeReadWithPagination(
      fullTablePlan, statement, params, canonicalOptions,
      (pageSql, pageParams, pageOptions) => executeInProcessLeaderRead(
        service, tableName, pageSql, pageParams, pageOptions, baseDiagnostics,
      ),
    ) : null;
  if (inProcessLeaderRead !== null) return inProcessLeaderRead;

  const localQueryTransportReadiness = getLocalQueryTransportReadiness(service);

  if (
    localQueryTransportReadiness?.ready === false &&
    !allowOwnerRpcFallback
  ) {
    return {
      success: false,
      error:
        localQueryTransportReadiness.reason ||
        CDC_INTEGRATION_SERVICE_LITERAL.QUERY_DATA_PLANE_TRANSPORT_NOT_READY,
      errorCode: QUERY_TRANSPORT_NOT_READY_ERROR_CODE,
      deferRetry: true,
      retryAfterMs: localQueryTransportReadiness.retryAfterMs,
      localQueryTransport: {
        state:
          localQueryTransportReadiness.state ||
          CDC_INTEGRATION_SERVICE_LITERAL.DEFERRED,
        ready: false,
        reason: localQueryTransportReadiness.reason || null,
        retryAfterMs: localQueryTransportReadiness.retryAfterMs,
      },
      rows: [],
      source: AUTHORITATIVE_READ_SOURCE.QUERY_TRANSPORT_PREFLIGHT,
      localReadHit: false,
      localReplicaFallbackHit: false,
      queryTimeoutMs: baseDiagnostics.queryTimeoutMs,
      systemTableDiagnostics: {
        ...baseDiagnostics,
        localReadHit: false,
        localReplicaFallbackHit: false,
        routedToNode: null,
        deniedByReadiness: true,
      },
    };
  }

  if (
    localQueryTransportReadiness?.ready === false &&
    canServePreferredLocalRead
  ) {
    return buildLocalReadResult();
  }

  if (!allowOwnerRpcFallback) {
    if (canServePreferredLocalRead) {
      return buildLocalReadResult();
    }

    return {
      success: false,
      error:
        CDC_INTEGRATION_SERVICE_LITERAL.AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE,
      rows: [],
      rowSetComplete: false,
      authoritativeObservation: ABSENT_OBSERVATION_VALUE,
      localReadHit: false,
      localReplicaFallbackHit: false,
      queryTimeoutMs: baseDiagnostics.queryTimeoutMs,
      systemTableDiagnostics: {
        ...baseDiagnostics,
        localReadHit: false,
        localReplicaFallbackHit: false,
        routedToNode: null,
      },
    };
  }

  const ownerRpcResult = await executeAuthoritativeReadWithPagination(
    fullTablePlan, statement, params, canonicalOptions,
    (pageSql, pageParams, pageOptions) => executeAuthoritativeOwnerRpcRead(
      service, tableName, pageSql, pageParams, pageOptions,
      baseDiagnostics, localQueryTransportReadiness,
    ),
  );

  if (ownerRpcResult !== null) {
    if (isShutDownAuthoritativeReadResult(ownerRpcResult)) {
      return ownerRpcResult;
    }

    if (canUsePreferredLocalReadAfterOwnerRpc(ownerRpcResult, canServePreferredLocalRead)) {
      return buildLocalReadResult();
    }

    if (
      shouldRetryOwnerRpcReadViaSqlFallback(
        ownerRpcResult,
        canonicalOptions,
        localQueryTransportReadiness,
      )
    ) {
      const executeSecondarySqlRead = executeAuthoritativeSqlFallbackRead;
      const sqlFallbackResult = await executeAuthoritativeReadWithPagination(
        fullTablePlan, statement, params, options,
        (pageSql, pageParams, pageOptions) => executeSecondarySqlRead(
          service, tableName, pageSql, pageParams, pageOptions,
          baseDiagnostics, localQueryTransportReadiness,
        ),
      );

      if (sqlFallbackResult !== null) {
        return sqlFallbackResult;
      }
    }

    return ownerRpcResult;
  }

  if (canServePreferredLocalRead) {
    return buildLocalReadResult();
  }

  return {
    success: false,
    error:
      CDC_INTEGRATION_SERVICE_LITERAL.AUTHORITATIVE_ROW_SOURCE_UNAVAILABLE,
    rows: [],
    rowSetComplete: false,
    authoritativeObservation: ABSENT_OBSERVATION_VALUE,
    localReadHit: false,
    localReplicaFallbackHit: false,
    queryTimeoutMs: baseDiagnostics.queryTimeoutMs,
    systemTableDiagnostics: {
      ...baseDiagnostics,
      localReadHit: false,
      localReplicaFallbackHit: false,
      routedToNode: null,
    },
  };
}

export {
  buildOwnerRpcSqlFallbackQueryOptions,
  buildSystemTableOperationDiagnostics,
  executeAuthoritativeOwnerRpcRead,
  executeAuthoritativeSqlFallbackRead,
  executeAuthoritativeSystemTableRead,
  getLocalQueryTransportReadiness,
  maybeReseedBootstrapOverlay,
  mergeAuthoritativeSystemTableRowSets,
  normalizeAuthoritativeReadLocalQueryTransport,
  normalizeLocalSystemTableWriteResult,
  queryLocalAuthoritativeSystemTableRows,
  shouldRetryOwnerRpcReadViaSqlFallback,
};

export const extractAuthoritativeRowVersion = resolveAuthoritativeRowVersion;
export const isAuthoritativeRepairRowNewer = compareAuthoritativeRepairRows;
