import {CDC_INTEGRATION_SERVICE_SHARED} from './cdc-integration-service-shared.js';
import {resolveControlPlaneSystemTableDeliverySource} from '../control-plane/control-plane-system-table-gateway-shared.js';
import {resolveAuthoritativeReadModeContract} from
  '../control-plane/control-plane-system-table-gateway-read-contracts.js';
import {
  OWNER_FACT_UNAVAILABLE_REASON,
  leaderReadRequestOf,
  leaderReadWitnessRefusal,
} from '../control-plane/control-plane-owner-fact-read-contract.js';
import {resolvePartitionExecutionBuilders} from
  '../query/query-executor-partition-request-builders.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {hostedPartitionReplicasOf} from './cdc-hosted-replica-owner.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../control-plane/control-plane-system-table-gateway-constants.js';
import {CDC_TERMINAL_STAGE} from './cdc-constants.js';
import {issueAuthoritativeReadStage} from './cdc-terminal-gate.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_ERROR,
} from '../partition/partition-membership-recovery-constants.js';
import {
  isLocalReplicaExcludedFenced,
} from '../partition/partition-membership-recovery-store.js';

const {
  ADDRESS,
  AUTHORITATIVE_READ_SOURCE,
  CDC_INTEGRATION_SERVICE_LITERAL,
  CDC_LOG_MSG,
  CONTROL_PLANE_READINESS_DIMENSION,
  ENTITY_TYPE,
  INITIAL_PARTITION_IDS,
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_TRANSPORT_NOT_READY_ERROR_CODE,
  SERVICE_STATUS,
  SERVICE_TYPE,
  normalizeLocalQueryTransportReadiness,
} = CDC_INTEGRATION_SERVICE_SHARED;

const AUTHORITATIVE_SQL_FALLBACK_SOURCE = 'sql_query_engine';
const AUTHORITATIVE_SQL_FALLBACK_SESSION_SUFFIX = ':owner-rpc-recovery';
const AUTHORITATIVE_SQL_FALLBACK_PREFER_LEADER = false;
const AUTHORITATIVE_SQL_FALLBACK_RETRYABLE_ERROR_CODES = Object.freeze([
  QUERY_ERROR_CODE.ROUTER_CONNECTION_CLOSED,
  QUERY_ERROR_CODE.ROUTER_MESSAGE_TIMEOUT,
]);
const AUTHORITATIVE_SQL_FALLBACK_QUERY_TIMEOUT_ERROR_MESSAGES = Object.freeze([
  QUERY_ERROR_MSG.QUERY_TIMEOUT,
]);
const AUTHORITATIVE_OWNER_RPC_READ_PREFER_LEADER = false;
const AUTHORITATIVE_LEADER_WITNESS_FAILURE =
  'authoritative_owner_leader_witness_required';

function extractReadAuthorityWitness(result) {
  const candidate = result?.readAuthorityWitness;
  return candidate && typeof candidate === 'object' && !Array.isArray(candidate) ?
    candidate :
    null;
}

function extractReadAuthorityWitnesses(result, readAuthorityWitness) {
  if (Array.isArray(result?.readAuthorityWitnesses)) {
    return result.readAuthorityWitnesses;
  }
  return readAuthorityWitness ? [readAuthorityWitness] : [];
}

function isNormalizedRowSetComplete(result, success) {
  return Boolean(
    success &&
      result?.partial !== true &&
      result?.rowSetComplete === true,
  );
}

function normalizeAuthoritativeQueryRowSet(queryResult) {
  const result = queryResult || {
    success: false,
    error: CDC_INTEGRATION_SERVICE_LITERAL.AUTHORITATIVE_QUERY_FAILED,
    rows: [],
  };
  const rowsValid = Array.isArray(result.rows);
  const rows = rowsValid ? result.rows : [];
  const success = result.success === true && rowsValid;
  const readAuthorityWitness = extractReadAuthorityWitness(result);
  return {
    ...result,
    success,
    error: result.success === true && !rowsValid ?
      CDC_INTEGRATION_SERVICE_LITERAL.AUTHORITATIVE_QUERY_FAILED :
      result.error,
    rows,
    count: rows.length,
    rowCount: rows.length,
    rowSetComplete: isNormalizedRowSetComplete(result, success, rows.length),
    readAuthorityWitness,
    readAuthorityWitnesses: extractReadAuthorityWitnesses(
      result,
      readAuthorityWitness,
    ),
  };
}

function isRequiredLeaderReadSuccess(queryResult, readAuthority) {
  return queryResult?.success === true &&
    readAuthority?.leaderMode === CONTROL_PLANE_READ_LEADER_MODE.REQUIRED;
}

// The verification of what was received: the receiver's own leader-read
// predicate, applied again to the witness that came back (a coalesced answer
// or a receiver that never saw the request's leaderRead field is still
// refused). A refused answer keeps none of the served rows.
function enforceRequiredLeaderReadAuthority(
  queryResult,
  partitionId,
  readAuthority,
  ownerFactFloor,
) {
  if (!isRequiredLeaderReadSuccess(queryResult, readAuthority)) {
    return queryResult;
  }
  const refusal = leaderReadWitnessRefusal(queryResult?.readAuthorityWitness,
    {partitionId, read: leaderReadRequestOf(ownerFactFloor)});
  if (refusal === null) {
    return queryResult;
  }
  const {rowSet: _rowSet, rawRows: _rawRows, columns: _columns,
    ...withoutRows} = queryResult;
  return {
    ...withoutRows,
    success: false,
    rows: [],
    error: CDC_INTEGRATION_SERVICE_LITERAL.AUTHORITATIVE_QUERY_FAILED,
    authorityFailureReason: AUTHORITATIVE_LEADER_WITNESS_FAILURE,
    failureCode: refusal,
  };
}

function isAuthoritativeSqlFallbackQueryTimeoutMessage(errorMessage) {
  if (typeof errorMessage !== 'string') {
    return false;
  }

  const normalizedMessage = errorMessage.trim();
  if (
    AUTHORITATIVE_SQL_FALLBACK_QUERY_TIMEOUT_ERROR_MESSAGES.includes(
      normalizedMessage,
    )
  ) {
    return true;
  }

  if (
    !normalizedMessage.startsWith(QUERY_ERROR_MSG.QUERY_TIMEOUT_AFTER_PREFIX) ||
    !normalizedMessage.endsWith(QUERY_ERROR_MSG.QUERY_TIMEOUT_AFTER_SUFFIX)
  ) {
    return false;
  }

  const timeoutValue = Number(
    normalizedMessage.slice(
      QUERY_ERROR_MSG.QUERY_TIMEOUT_AFTER_PREFIX.length,
      normalizedMessage.length -
        QUERY_ERROR_MSG.QUERY_TIMEOUT_AFTER_SUFFIX.length,
    ),
  );

  return Number.isInteger(timeoutValue) && timeoutValue > 0;
}

function normalizeAuthoritativeReadLocalQueryTransport(
  localQueryTransportReadiness = null,
) {
  return localQueryTransportReadiness &&
    typeof localQueryTransportReadiness === 'object' ?
    {
      state: localQueryTransportReadiness.state || null,
      ready: localQueryTransportReadiness.ready === true,
      reason: localQueryTransportReadiness.reason || null,
      retryAfterMs: localQueryTransportReadiness.retryAfterMs || 0,
    } :
    null;
}

function shouldRetryOwnerRpcReadViaSqlFallback(
  ownerRpcResult,
  options = {},
  localQueryTransportReadiness = null,
) {
  const authoritativeReadModeContract =
    resolveAuthoritativeReadModeContract(options?.readAuthority);
  if (
    ownerRpcResult?.success === true ||
    authoritativeReadModeContract.allowSqlFallback !== true
  ) {
    return false;
  }

  if (authoritativeReadModeContract.requireOwnerRpcRead === true) {
    return false;
  }

  if (localQueryTransportReadiness?.ready === false) {
    return false;
  }

  const errorCode = String(
    ownerRpcResult?.errorCode || ownerRpcResult?.code || '',
  ).toUpperCase();

  const errorMessage =
    typeof ownerRpcResult?.error === 'string' ?
      ownerRpcResult.error :
      ownerRpcResult?.error?.message || ownerRpcResult?.message;

  return (
    AUTHORITATIVE_SQL_FALLBACK_RETRYABLE_ERROR_CODES.includes(errorCode) ||
    isAuthoritativeSqlFallbackQueryTimeoutMessage(errorMessage) ||
    ownerRpcResult?.deferRetry === true ||
    (
      Number.isFinite(ownerRpcResult?.retryAfterMs) &&
      ownerRpcResult.retryAfterMs > 0
    )
  );
}

function buildOwnerRpcSqlFallbackQueryOptions(
  queryOptions = {},
  baseDiagnostics = {},
) {
  const resolvedQueryOptions =
    queryOptions && typeof queryOptions === 'object' ? queryOptions : {};

  const sessionId =
    typeof resolvedQueryOptions.sessionId === 'string' &&
    resolvedQueryOptions.sessionId.length > 0 ?
      `${resolvedQueryOptions.sessionId}${AUTHORITATIVE_SQL_FALLBACK_SESSION_SUFFIX}` :
      null;

  return {
    ...resolvedQueryOptions,
    routingReadinessDimension:
      resolvedQueryOptions.routingReadinessDimension ||
      baseDiagnostics.routingReadinessDimension ||
      CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
    preferLeader: AUTHORITATIVE_SQL_FALLBACK_PREFER_LEADER,
    ...(sessionId ? {sessionId} : {}),
  };
}

async function executeAuthoritativeSqlFallbackRead(
  service,
  _tableName,
  statement,
  params,
  options,
  baseDiagnostics,
  localQueryTransportReadiness = null,
) {
  if (typeof service.sqlQueryEngine?.executeQuery !== 'function') {
    return null;
  }

  const queryResult = await issueAuthoritativeReadStage(service,
    CDC_TERMINAL_STAGE.SQL_FALLBACK_READ,
    () => service.sqlQueryEngine.executeQuery(
      statement,
      params,
      buildOwnerRpcSqlFallbackQueryOptions(
        options?.queryOptions,
        baseDiagnostics,
      ),
    ));

  return {
    ...normalizeAuthoritativeQueryRowSet(queryResult),
    source: AUTHORITATIVE_SQL_FALLBACK_SOURCE,
    usedSqlFallback: true,
    localReadHit: false,
    localReplicaFallbackHit: false,
    queryTimeoutMs: baseDiagnostics.queryTimeoutMs,
    localQueryTransport: normalizeAuthoritativeReadLocalQueryTransport(
      localQueryTransportReadiness,
    ),
    systemTableDiagnostics: {
      ...baseDiagnostics,
      localReadHit: false,
      localReplicaFallbackHit: false,
      routedToNode: baseDiagnostics.leaderNodeId || null,
      deniedByReadiness: baseDiagnostics.deniedByReadiness === true,
    },
  };
}

function getLocalQueryTransportReadiness(service) {
  if (
    !service.messageRouter ||
    typeof service.messageRouter.getQueryDataPlaneTransportReadiness !==
      'function'
  ) {
    return null;
  }

  return normalizeLocalQueryTransportReadiness(
    service.messageRouter.getQueryDataPlaneTransportReadiness(),
  );
}

function maybeReseedBootstrapOverlay(service, tableName, queryResult) {
  const errorCode = queryResult?.errorCode || null;

  if (
    errorCode !== QUERY_ERROR_CODE.TABLE_NOT_FOUND &&
    errorCode !== QUERY_ERROR_CODE.PARTITION_NOT_FOUND
  ) {
    return {
      reseeded: false,
    };
  }

  if (
    !service.sqlQueryEngine ||
    typeof service.sqlQueryEngine.installRecoveryRoutingOverlayEntry !==
      'function'
  ) {
    return {
      reseeded: false,
    };
  }

  const partitionId = INITIAL_PARTITION_IDS[tableName] || null;
  if (!partitionId) {
    return {
      reseeded: false,
    };
  }

  const connectedNodes = service.messageRouter ?
    service.messageRouter.getConnectedNodes() :
    [];
  if (connectedNodes.length === 0) {
    return {
      reseeded: false,
    };
  }

  service.logger.info(CDC_LOG_MSG.OVERLAY_RESEED_ON_TABLE_NOT_FOUND, {
    nodeId: service.nodeId,
    tableName,
    partitionId,
    connectedNodeCount: connectedNodes.length,
    originalError: queryResult?.error || null,
  });

  const serviceRows = connectedNodes.map((nodeId) => ({
    partition_id: partitionId,
    service_type: SERVICE_TYPE.PARTITION,
    status: SERVICE_STATUS.ACTIVE,
    node_id: nodeId,
    address:
      `${nodeId}${ADDRESS.SEPARATOR}` +
      `${ENTITY_TYPE.PARTITION}${ADDRESS.SEPARATOR}` +
      `${partitionId}`,
  }));

  // The reseed is the owner-RPC read's retry stage: it passes the gate too.
  const installed = issueAuthoritativeReadStage(service,
    CDC_TERMINAL_STAGE.OVERLAY_RESEED,
    () => service.sqlQueryEngine.installRecoveryRoutingOverlayEntry(
      partitionId,
      tableName,
      serviceRows,
    ));

  return {
    reseeded: installed === true,
  };
}

function buildOwnerRpcReadResult({
  baseDiagnostics,
  localQueryTransportReadiness,
  queryResult,
}) {
  return {
    ...normalizeAuthoritativeQueryRowSet(queryResult),
    source: AUTHORITATIVE_READ_SOURCE.OWNER_RPC_LANE,
    localReadHit: false,
    localReplicaFallbackHit: false,
    queryTimeoutMs: baseDiagnostics.queryTimeoutMs,
    localQueryTransport: normalizeAuthoritativeReadLocalQueryTransport(
      localQueryTransportReadiness,
    ),
    systemTableDiagnostics: {
      ...baseDiagnostics,
      localReadHit: false,
      localReplicaFallbackHit: false,
      routedToNode:
        queryResult?.participantNodeId ||
        baseDiagnostics.leaderNodeId ||
        null,
      deniedByReadiness:
        baseDiagnostics.deniedByReadiness === true ||
        queryResult?.errorCode === QUERY_TRANSPORT_NOT_READY_ERROR_CODE,
    },
  };
}

function shouldPreferLeaderForOwnerRpcRead(readAuthority) {
  return readAuthority.leaderMode !== CONTROL_PLANE_READ_LEADER_MODE.ANY ||
    readAuthority.authoritativeReadMode ===
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE
        .OWNER_LOCAL_CONFIRM_EMPTY_WITH_OWNER_RPC ?
    true :
    AUTHORITATIVE_OWNER_RPC_READ_PREFER_LEADER;
}

async function executeAuthoritativeOwnerRpcRead(
  service,
  tableName,
  statement,
  params,
  options,
  baseDiagnostics,
  localQueryTransportReadiness = null,
) {
  const queryExecutor = service.sqlQueryEngine?.queryExecutor || null;
  if (
    !queryExecutor ||
    typeof queryExecutor.executeOnPartition !== 'function'
  ) {
    return null;
  }

  const partitionId = INITIAL_PARTITION_IDS[tableName] || null;
  if (!partitionId) {
    return null;
  }

  const readAuthority = options?.readAuthority;
  if (!readAuthority || typeof readAuthority !== 'object') {
    return null;
  }
  const routingReadinessDimension =
    readAuthority?.routingReadinessDimension ||
    options?.queryOptions?.routingReadinessDimension ||
    CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE;

  const deliverySource = resolveControlPlaneSystemTableDeliverySource({
    deliverySource: options?.queryOptions?.deliverySource || null,
    tableName,
    sql: statement,
  });

  const executionOptions = {
    ...(options.queryOptions && typeof options.queryOptions === 'object' ?
      options.queryOptions :
      {}),
    routingReadinessDimension,
    workClass:
      options?.queryOptions?.workClass || options?.workClass || undefined,
    deliveryPriority:
      options?.queryOptions?.deliveryPriority ||
      options?.deliveryPriority ||
      undefined,
    deliverySource,
    allowReadinessAuthoritativeRefresh:
      options?.queryOptions?.allowReadinessAuthoritativeRefresh !== false,
    readAuthority,
  };

  // Default owner-RPC reads route to "an owner" replica (preferLeader=false),
  // which can be served by the caller's OWN local replica. Leader preference
  // changes ordering for compatibility callers. A required-leader token is
  // stronger: query routing excludes followers and this owner boundary rejects
  // a success without the serving replica's current leader witness. The routing
  // readiness dimension remains CONTROL_PLANE_RECOVERY_ELIGIBLE, so a
  // recovery-pending leader can still serve the readiness-owned interaction.
  const preferLeader = shouldPreferLeaderForOwnerRpcRead(readAuthority);

  const issueOwnerRpcRead = () => issueAuthoritativeReadStage(service,
    CDC_TERMINAL_STAGE.OWNER_RPC_READ,
    () => queryExecutor.executeOnPartition(
      partitionId,
      statement,
      params,
      true,
      preferLeader,
      false,
      executionOptions,
    ));
  const queryResult = await issueOwnerRpcRead();

  if (!queryResult?.success) {
    const reseedResult = maybeReseedBootstrapOverlay(
      service,
      tableName,
      queryResult,
    );

    if (reseedResult.reseeded) {
      const retryResult = await issueOwnerRpcRead();

      service.logger.info(CDC_LOG_MSG.OVERLAY_RESEED_RETRY_RESULT, {
        nodeId: service.nodeId,
        tableName,
        retrySuccess: retryResult?.success ?? false,
      });

      return buildOwnerRpcReadResult({
        baseDiagnostics,
        localQueryTransportReadiness,
        queryResult: enforceRequiredLeaderReadAuthority(
          retryResult?.success ? retryResult : retryResult || queryResult,
          partitionId,
          readAuthority,
          options?.queryOptions?.ownerFactFloor,
        ),
      });
    }
  }

  return buildOwnerRpcReadResult({
    baseDiagnostics,
    localQueryTransportReadiness,
    queryResult: enforceRequiredLeaderReadAuthority(
      queryResult,
      partitionId,
      readAuthority,
      options?.queryOptions?.ownerFactFloor,
    ),
  });
}

function isHostedCoreLeader(replica) {
  return replica?.isShutdown !== true &&
    !isLocalReplicaExcludedFenced(replica) &&
    replica.readOwnRaftStatus()?.role === RAFT_ROLE.LEADER;
}

function inProcessReadResult(answer, builders, nodeId) {
  return answer?.success === true ?
    {...builders.buildSuccessResult(answer), participantNodeId: nodeId} :
    {...answer, rows: [], participantNodeId: nodeId};
}

/**
 * The owner RPC arm's in-process transport. On a node that hosts a replica of
 * the partition whose consensus core leads, a leader-REQUIRED read asks that
 * replica's receiver entry (handleRemoteQuery, the entry the query transport
 * reaches) with the request the routed arm sends: no routing projection, no
 * query engine, no transport. The receiver decides as it does for a routed
 * request, and the answer is verified here exactly as a routed one is. A
 * replica that stopped leading refuses typed and the read goes to the owner
 * over the transport (null); any other answer is the leader's own.
 * @param {Object} service - The CDC service.
 * @param {string} tableName - A single-partition system table.
 * @param {string} statement - The SQL.
 * @param {Array} params - Its parameters.
 * @param {Object} options - {readAuthority, queryOptions}.
 * @param {Object} baseDiagnostics - The read's diagnostics.
 * @return {Promise<Object|null>} The read result, or null to route.
 */
function buildInProcessExecutionOptions(options, readAuthority) {
  const queryOptions =
    options?.queryOptions && typeof options.queryOptions === 'object' ?
      options.queryOptions : {};
  return {...queryOptions, readAuthority};
}

function isInProcessLeaderReadRefusedToRoute(answer) {
  const code = answer?.failureCode;
  return code === OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER ||
    code === PARTITION_MEMBERSHIP_RECOVERY_ERROR.RETIRED_MEMBER_FENCED;
}

async function executeInProcessLeaderRead(
  service,
  tableName,
  statement,
  params,
  options,
  baseDiagnostics,
) {
  const readAuthority = options?.readAuthority;
  const partitionId = INITIAL_PARTITION_IDS[tableName] || null;
  if (readAuthority?.leaderMode !== CONTROL_PLANE_READ_LEADER_MODE.REQUIRED ||
      partitionId === null) {
    return null;
  }
  const replica = hostedPartitionReplicasOf(service, partitionId)
    .find(isHostedCoreLeader);
  if (replica === undefined) return null;
  const executionOptions = buildInProcessExecutionOptions(options, readAuthority);
  const builders = resolvePartitionExecutionBuilders({
    executionOptions, forRead: true, params, partitionId, sql: statement});
  const answer = await issueAuthoritativeReadStage(service,
    CDC_TERMINAL_STAGE.OWNER_RPC_READ,
    () => replica.handleRemoteQuery(builders.buildRequest({partitionId,
      address: replica.unifiedAddress, sql: statement, params, executionOptions})));
  if (isInProcessLeaderReadRefusedToRoute(answer)) {
    return null;
  }
  return buildOwnerRpcReadResult({
    baseDiagnostics,
    localQueryTransportReadiness: null,
    queryResult: enforceRequiredLeaderReadAuthority(
      inProcessReadResult(answer, builders, service.nodeId),
      partitionId, readAuthority, executionOptions.ownerFactFloor),
  });
}

export {
  buildOwnerRpcSqlFallbackQueryOptions,
  executeAuthoritativeOwnerRpcRead,
  executeInProcessLeaderRead,
  executeAuthoritativeSqlFallbackRead,
  getLocalQueryTransportReadiness,
  maybeReseedBootstrapOverlay,
  normalizeAuthoritativeReadLocalQueryTransport,
  shouldRetryOwnerRpcReadViaSqlFallback,
};
