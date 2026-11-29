import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {SERVICE_PARTITION_ACCESS_KIND} from '../constants/index.js';
import {HEALTH_STATUS} from '../runtime/runtime-driver.js';
import {SYSTEM_TABLE_NAME} from
  '../bootstrap/system-table-schemas-constants.js';
import {
  resolveLocalPartitionServicesForPartition,
} from '../cdc/cdc-integration-service-local-system-table-routing.js';
import {QUERY_RESULT_BUDGET_ERROR_CODE} from
  '../query/query-result-budget.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  CallCellValueError,
  toCellBatch,
} from '../runtime/call-cell-value-mapping.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CallCellRoutingError,
  normalizeCallComponentResult,
  parseCallInvocationIdentity,
} from '../service/call-cell-routing-contract.js';
import {
  assertDispatchedSelectorParameters,
  parseSelectorStatementAst,
} from '../service/call-selector-parameter-contract.js';
import {
  executeLocalShardPageRead,
  extractUserArgumentsJson,
  stampPagedCallArguments,
} from '../service/call-shard-paged-execution.js';

const CALL_CELL_RUNTIME_MESSAGE = Object.freeze({
  ACTUAL_NOT_ACTIVE:
    'Call Cell actual is not active in the local runtime owner',
  ACTUAL_NOT_HEALTHY: 'Call Cell actual is not healthy',
  DEADLINE_EXPIRED:
    'Call Cell invocation deadline expired before execution',
  INVOCATION_FAILED: 'Call Cell invocation failed',
  LOCAL_BATCH_BOUND_INVALID:
    'Call Cell data-local dispatch carries no positive batch row bound',
  LOCAL_BATCH_BYTE_BOUND_INVALID:
    'Call Cell data-local dispatch carries no positive batch byte bound',
  LOCAL_ENGINE_UNAVAILABLE:
    'Call Cell data-local dispatch found no local SQL engine to render ' +
    'the declared statement',
  LOCAL_PARTITION_UNAVAILABLE:
    'Call Cell shard partition has no usable local replica on this node',
  LOCAL_STATEMENT_INVALID:
    'Call Cell declared statement is not a partition-local SELECT',
  LOCAL_SHARD_READ_FAILED:
    'Call Cell shard partition read failed on the local replica',
  PARTITION_FENCE_STALE:
    'Call Cell shard partition ownership or topology epoch moved after ' +
    'dispatch',
  OWNER_UNAVAILABLE:
    'Call Cell runtime invocation owner is unavailable',
  PARAMETER_RETRY_CONFLICT:
    'Call Cell retry or slot dispatch changed selector parameters under an existing invocation identity',
  PAYLOAD_INVALID: 'Call Cell Service_Message payload is invalid',
  ROUTE_TENANT_MISMATCH:
    'Call Cell route tenant does not match authenticated tenant',
  SECURITY_CONTEXT_INVALID:
    'Call Cell Service_Message security context is invalid',
  TARGET_MOVED: 'Call Cell actual moved to another node',
});
const PARTITION_STATE_NORMAL = 'NORMAL';
const DEFAULT_BATCH_BYTE_BOUND = 8388608;
const CALL_CELL_INVOCATION_EXPORT_NAME = Object.freeze({
  RUN: 'run',
  REDUCE: 'reduce',
});
const CALL_CELL_INVOCATION_EXPORT_DEFAULT = CALL_CELL_INVOCATION_EXPORT_NAME.RUN;

const CALL_CELL_DEADLINE_WAIT = Object.freeze({
  wait: 'Call Cell invocation deadlineMs',
  awaited: 'Call Cell invocation reached its local actual before its deadline',
});

/**
 * A Call Cell invocation arrived (or was re-checked) after its deadline:
 * one wait_bound_spent ERROR with how far past the deadline it was and the
 * route it was bound to. An invocation without a finite deadline is a
 * malformed request, not a spent wait, and is not reported.
 * @param {Object} handler - The runtime service handler (its logger).
 * @param {Object} route - The selected route.
 * @param {Object} invocation - The invocation (id, deadlineMs).
 * @return {void}
 */
function reportCallCellDeadlineSpent(handler, route, invocation) {
  if (!Number.isFinite(invocation?.deadlineMs)) {
    return;
  }
  reportWaitBoundSpent(handler?.logger ?? null, {
    ...CALL_CELL_DEADLINE_WAIT,
    boundMs: null,
    elapsedMs: null,
    lastObserved: {
      overdueMs: Date.now() - invocation.deadlineMs,
      hostNodeId: route?.hostNodeId ?? null,
      serviceId: route?.serviceId ?? null,
    },
    scope: {
      nodeId: handler?.nodeId ?? null,
      invocationId: invocation.id ?? null,
    },
  });
}
function valueOrFallback(value, fallback) {
  return value === undefined ? fallback : value;
}

function buildInvocationFailure(error, overrides = {}) {
  const routingError = error instanceof CallCellRoutingError ?
    error :
    {};
  return {
    handlerProcessed: true,
    invocationOutcome: {
      classification: valueOrFallback(
        overrides.classification,
        valueOrFallback(
          routingError.classification,
          CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
        ),
      ),
      code: valueOrFallback(
        overrides.code,
        valueOrFallback(
          routingError.code,
          CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED,
        ),
      ),
      invoked: valueOrFallback(
        overrides.invoked,
        valueOrFallback(routingError.invoked, false),
      ),
      message: valueOrFallback(
        error?.message,
        CALL_CELL_RUNTIME_MESSAGE.INVOCATION_FAILED,
      ),
    },
    partials: [],
    processed: false,
  };
}

// A typed failure raised after the runtime invocation started is not
// proof that the component did not run: either fact marks it invoked.
function resolveInvocationFailureStarted(error, invocationStarted) {
  if (error instanceof CallCellRoutingError) {
    return error.invoked || invocationStarted;
  }
  return invocationStarted;
}

function assertCallCellRuntimeOwner(serviceRuntimeLifecycle) {
  if (
    serviceRuntimeLifecycle &&
    typeof serviceRuntimeLifecycle.health === 'function' &&
    typeof serviceRuntimeLifecycle.invoke === 'function'
  ) {
    return;
  }
  throw new CallCellRoutingError(
    CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    CALL_CELL_RUNTIME_MESSAGE.OWNER_UNAVAILABLE,
    {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
  );
}

function resolveCallCellExportName(invocation) {
  const exportName = invocation?.exportName;
  if (exportName === undefined) return CALL_CELL_INVOCATION_EXPORT_DEFAULT;
  if (exportName === CALL_CELL_INVOCATION_EXPORT_NAME.RUN ||
      exportName === CALL_CELL_INVOCATION_EXPORT_NAME.REDUCE) {
    return exportName;
  }
  throw new CallCellRoutingError(
    CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
    CALL_CELL_RUNTIME_MESSAGE.PAYLOAD_INVALID,
  );
}

function assertCallCellInvocationPayload(
  invocation, route, call, batch, partials, partitionId,
) {
  const exportName = resolveCallCellExportName(invocation);
  const fields = [
    invocation?.id,
    invocation?.intentDigest,
    call?.name,
    call?.arguments,
    route?.replicaId,
  ];
  // A run dispatch carries EITHER a pre-built batch or a shard partition
  // for the data-local build on this node — never neither.
  const inputValid = exportName === CALL_CELL_INVOCATION_EXPORT_NAME.REDUCE ?
    Array.isArray(partials) :
    (Array.isArray(batch) ||
      (typeof partitionId === 'string' && partitionId.length > 0 &&
        batch === undefined));
  if (fields.every((value) => typeof value === 'string') && inputValid) {
    return;
  }
  throw new CallCellRoutingError(
    CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
    CALL_CELL_RUNTIME_MESSAGE.PAYLOAD_INVALID,
  );
}

// Topology fence re-assert: the dispatch carried the CDC-visible tokens
// the invoker resolved from the canonical routing snapshot; THIS node
// re-reads its own cache rows and refuses typed TARGET_STALE (retryable,
// nothing invoked) when partition ownership or the topology epoch moved
// after dispatch — the same predicate shape the partition write guard
// and the descriptor-epoch contract apply. Absent fence = a non-data-
// local dispatch; nothing to re-assert.
function readFenceTableRow(cache, partitionRow) {
  if (!partitionRow?.table_name) return null;
  return cache?.get?.(SYSTEM_TABLE_NAME.TABLES, partitionRow.table_name) ||
    cache?.get?.(SYSTEM_TABLE_NAME.TABLES, partitionRow.table_id) ||
    null;
}

function currentFenceShape(partitionRow, tableRow, fence) {
  return {
    activePartitionVersion: Number(
      tableRow?.active_partition_version ??
        fence.activePartitionVersion ?? 1),
    hostNodeId: partitionRow?.leader_node_id ?? null,
    partitionRow,
    partitionState: partitionRow?.state ?? PARTITION_STATE_NORMAL,
    partitionVersion: Number(partitionRow?.partition_version ?? 1),
  };
}

function readCurrentPartitionFence(handler, payload, fence) {
  const cache = handler.systemTableCache;
  const partitionRow = cache?.get?.(
    SYSTEM_TABLE_NAME.PARTITIONS, payload.partitionId) || null;
  return currentFenceShape(
    partitionRow, readFenceTableRow(cache, partitionRow), fence);
}

function partitionFenceIsStale(handler, fence, current) {
  return !current.partitionRow ||
    current.hostNodeId !== fence.hostNodeId ||
    fence.hostNodeId !== handler.nodeId ||
    current.partitionState !== PARTITION_STATE_NORMAL ||
    current.partitionVersion !== Number(fence.partitionVersion ?? 1) ||
    current.activePartitionVersion !==
      Number(fence.activePartitionVersion ?? 1);
}

function assertPartitionFenceCurrent(handler, payload) {
  const fence = payload?.partitionFence;
  if (!fence || typeof fence !== 'object') return;
  const current = readCurrentPartitionFence(handler, payload, fence);
  if (partitionFenceIsStale(handler, fence, current)) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      `${CALL_CELL_RUNTIME_MESSAGE.PARTITION_FENCE_STALE}: ` +
        `${payload.partitionId}`,
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        preserveReplicaState: true,
      },
    );
  }
}

// Data-local shard batch: execute the (re-verified) Binding-declared
// statement against THIS node's replica of the shard partition and build
// the typed batch here — raw shard rows never cross the network. Bounded
// by the dispatched batchRowBound through the partition read budget and
// again through toCellBatch; every refusal is typed and invoked=false.
function isCallCellLocalPartitionServiceUsable(partitionService) {
  return Boolean(
    partitionService &&
    partitionService.initialized !== false &&
    partitionService.executeQuery,
  );
}

function resolveUsableLocalPartitionService(handler, partitionId) {
  const services = handler.partitionServicesProvider?.() || null;
  const localServices =
    resolveLocalPartitionServicesForPartition(services, partitionId);
  const partitionService = (localServices || [])
    .find((candidate) => isCallCellLocalPartitionServiceUsable(candidate));
  if (!partitionService) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
      `${CALL_CELL_RUNTIME_MESSAGE.LOCAL_PARTITION_UNAVAILABLE}: ` +
        `${partitionId}`,
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    );
  }
  return partitionService;
}

function resolveLocalRenderEngine(handler) {
  const engine = handler.cdcIntegrationService?.sqlQueryEngine || null;
  if (typeof engine?.parse !== 'function' ||
      typeof engine?.queryExecutor?.buildSelectSQL !== 'function') {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
      CALL_CELL_RUNTIME_MESSAGE.LOCAL_ENGINE_UNAVAILABLE,
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    );
  }
  return engine;
}

function parseLocalShardStatement(engine, statement) {
  try {
    return parseSelectorStatementAst(engine, statement).ast;
  } catch {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.STATEMENT_INVALID,
      CALL_CELL_RUNTIME_MESSAGE.LOCAL_STATEMENT_INVALID,
    );
  }
}

function localShardReadFailure(error) {
  if (error?.code === QUERY_RESULT_BUDGET_ERROR_CODE.ROWS_EXHAUSTED ||
      error?.code === QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED) {
    return new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.BATCH_BOUND_EXCEEDED,
      error.message,
      {cause: error},
    );
  }
  if (error?.code === QUERY_RESULT_BUDGET_ERROR_CODE.WALL_TIME_EXHAUSTED) {
    return new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      error.message,
      {cause: error},
    );
  }
  return new CallCellRoutingError(
    CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    `${CALL_CELL_RUNTIME_MESSAGE.LOCAL_SHARD_READ_FAILED}: ` +
      `${error?.message}`,
    {
      cause: error,
      classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
    },
  );
}

async function executeBoundedShardRead(
  partitionService, sql, boundParameters, invocation, bounds, partitionId,
) {
  let result = null;
  try {
    result = await partitionService.executeQuery(sql, boundParameters, {
      resultDeadlineMs: invocation.deadlineMs,
      resultMaxRows: bounds.batchRowBound,
      resultMaxBytes: bounds.batchByteBound,
    });
  } catch (error) {
    throw localShardReadFailure(error);
  }
  if (result?.success === false) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
      `${CALL_CELL_RUNTIME_MESSAGE.LOCAL_SHARD_READ_FAILED}: ` +
        `${result?.error || partitionId}`,
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    );
  }
  return result?.rows || [];
}

function resolveLocalShardBounds(invocation) {
  const batchRowBound = invocation?.callCell?.batchRowBound;
  if (!Number.isSafeInteger(batchRowBound) || batchRowBound <= 0) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      CALL_CELL_RUNTIME_MESSAGE.LOCAL_BATCH_BOUND_INVALID,
    );
  }
  const rawByteBound = invocation?.callCell?.batchByteBound;
  const batchByteBound = rawByteBound === undefined ?
    DEFAULT_BATCH_BYTE_BOUND :
    rawByteBound;
  if (!Number.isSafeInteger(batchByteBound) || batchByteBound <= 0) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      CALL_CELL_RUNTIME_MESSAGE.LOCAL_BATCH_BYTE_BOUND_INVALID,
    );
  }
  return {batchRowBound, batchByteBound};
}

async function buildLocalShardBatch(
  handler,
  payload,
  route,
  invocation,
  boundParameters,
) {
  const partitionService =
    resolveUsableLocalPartitionService(handler, payload.partitionId);
  const engine = resolveLocalRenderEngine(handler);
  const sql = engine.queryExecutor.buildSelectSQL(
    parseLocalShardStatement(engine, route.statement),
  );
  const bounds = resolveLocalShardBounds(invocation);
  const rows = await executeBoundedShardRead(
    partitionService,
    sql,
    boundParameters,
    invocation,
    bounds,
    payload.partitionId,
  );
  if (typeof engine.recordServicePartitionAccess === 'function') {
    engine.recordServicePartitionAccess(
      {issuingServiceId: route.serviceId},
      [payload.partitionId],
      SERVICE_PARTITION_ACCESS_KIND.READ,
    );
  }
  try {
    return toCellBatch(rows, bounds.batchRowBound);
  } catch (error) {
    if (error instanceof CallCellValueError) {
      throw new CallCellRoutingError(
        CALL_CELL_ROUTE_ERROR_CODE.BATCH_BOUND_EXCEEDED,
        error.message,
        {cause: error},
      );
    }
    throw error;
  }
}

function assertCallCellRouteTenant(route, securityContext) {
  if (route.tenantId === securityContext.tenantId) return;
  throw new CallCellRoutingError(
    CALL_CELL_ROUTE_ERROR_CODE.AUTHORIZATION_FAILED,
    CALL_CELL_RUNTIME_MESSAGE.ROUTE_TENANT_MISMATCH,
    {preserveReplicaState: true},
  );
}

function assertHealthyCallCellActual(health) {
  if (health?.status === HEALTH_STATUS.HEALTHY) return;
  throw new CallCellRoutingError(
    CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    CALL_CELL_RUNTIME_MESSAGE.ACTUAL_NOT_HEALTHY,
    {
      classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      preserveReplicaState: true,
    },
  );
}

function assertCurrentCallCellTarget(handler, call, route, invocation) {
  if (
    !Number.isFinite(invocation?.deadlineMs) ||
    Date.now() >= invocation.deadlineMs
  ) {
    reportCallCellDeadlineSpent(handler, route, invocation);
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      CALL_CELL_RUNTIME_MESSAGE.DEADLINE_EXPIRED,
      {preserveReplicaState: true},
    );
  }
  const current = handler.callBindingRouteResolver.assertSelectedRoute({
    hostNodeId: route.hostNodeId ?? null,
    invocationId: invocation.id,
    name: call.name,
    securityContext: call.securityContext,
  }, route);
  if (current.nodeId !== handler.nodeId) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      CALL_CELL_RUNTIME_MESSAGE.TARGET_MOVED,
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        preserveReplicaState: true,
      },
    );
  }
  const localReplica = handler.localReplicas.get(route.replicaId);
  if (
    localReplica?.status !== ReplicaStatus.ACTIVE ||
    localReplica?.entityId !== route.serviceId ||
    !localReplica.replicaHandle
  ) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      CALL_CELL_RUNTIME_MESSAGE.ACTUAL_NOT_ACTIVE,
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        preserveReplicaState: true,
      },
    );
  }
  return localReplica;
}

function buildCallCellInvocation(
  handler,
  call,
  batch,
  partials,
  route,
  invocation,
  securityContext,
) {
  const exportName = resolveCallCellExportName(invocation);
  const input = exportName === CALL_CELL_INVOCATION_EXPORT_NAME.REDUCE ?
    partials :
    batch;
  // v3 handler-aware invocation: the fixed run/reduce exports take the
  // resolved operation id (the Binding's handler_id) as their first
  // argument — operation identity travels as the ABI's operation
  // argument, never encoded inside the arguments JSON (epic sealed
  // decision / quest no-hidden-operation-tag). v1-interface bindings
  // keep the two-argument shape.
  const args = typeof route.handlerId === 'string' ?
    [route.handlerId, input, call.arguments] :
    [input, call.arguments];
  return {
    args,
    assertCurrentTarget: () =>
      assertCurrentCallCellTarget(handler, call, route, invocation),
    callCell: invocation.callCell,
    deadlineMs: invocation.deadlineMs,
    exportName,
    intentDigest: invocation.intentDigest,
    invocationId: invocation.id,
    invocationServiceId: route.serviceId,
    tenantId: securityContext.tenantId,
  };
}

const EMPTY_JSON_OBJECT = '{}';

function buildSuccessfulInvocationResponse(result, route, pageMeta = null) {
  const value = result?.journaled === true ? result.value : result;
  const componentResult =
    value && typeof value === 'object' && 'result' in value ?
      value :
      {partials: [], result: value};
  return {
    componentResult: normalizeCallComponentResult(componentResult.result),
    handlerProcessed: true,
    invocationOutcome: {
      classification: null,
      code: null,
      invoked: result?.replayed !== true,
      replayed: result?.replayed === true,
    },
    ...(pageMeta ? {pageMeta} : {}),
    partials: componentResult.partials,
    processed: true,
    // Receiver truth for lease bookkeeping: the replica that actually
    // executed, echoed so the dispatcher never has to fall back to its
    // own (possibly drifted) route resolution.
    replicaId: route?.replicaId ?? null,
  };
}

function resolveEnvelopeSecurityContext(envelope) {
  const roles = envelope?.metadata?.roles;
  if (
    typeof envelope?.tenantId !== 'string' ||
    envelope.tenantId.length === 0 ||
    typeof envelope?.principal !== 'string' ||
    envelope.principal.length === 0 ||
    !Array.isArray(roles) ||
    roles.some((role) => typeof role !== 'string')
  ) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.AUTHENTICATION_FAILED,
      CALL_CELL_RUNTIME_MESSAGE.SECURITY_CONTEXT_INVALID,
    );
  }
  return Object.freeze({
    principal: envelope.principal,
    roles: Object.freeze([...roles]),
    tenantId: envelope.tenantId,
  });
}

const HANDLER_PARAMETER_FENCES = new WeakMap();

function getHandlerParameterFenceMap(handler) {
  let map = HANDLER_PARAMETER_FENCES.get(handler);
  if (!map) {
    map = new Map();
    HANDLER_PARAMETER_FENCES.set(handler, map);
  }
  return map;
}

function assertHandlerInvocationParameterFence(
  handler,
  securityContext,
  invocation,
  route,
  userArgumentsJson,
  verifiedParameters,
) {
  const fenceMap = getHandlerParameterFenceMap(handler);
  const {baseInvocationId} = parseCallInvocationIdentity(invocation.id);
  const key = `${securityContext.tenantId}:${baseInvocationId}`;
  const current = {
    arguments: userArgumentsJson,
    bindingVersionId: route.bindingVersionId ?? null,
    intentDigest: invocation.intentDigest,
    parametersDigest: verifiedParameters.parametersDigest,
  };
  const existing = fenceMap.get(key);
  if (!existing) {
    fenceMap.set(key, Object.freeze(current));
    return;
  }
  if (existing.arguments !== current.arguments ||
      existing.bindingVersionId !== current.bindingVersionId ||
      existing.intentDigest !== current.intentDigest ||
      existing.parametersDigest !== current.parametersDigest) {
    throw new CallCellRoutingError(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      CALL_CELL_RUNTIME_MESSAGE.PARAMETER_RETRY_CONFLICT,
    );
  }
}

function hasPagedBatchRequest(pageRequest) {
  if (!pageRequest) return false;
  return (
    pageRequest.readViewId !== undefined ||
    pageRequest.pageCursor !== undefined ||
    pageRequest.pageIndex !== undefined
  );
}

function recordLocalShardReadAccess(handler, route, partitionId) {
  const engine = handler.cdcIntegrationService?.sqlQueryEngine || null;
  if (typeof engine?.recordServicePartitionAccess === 'function') {
    engine.recordServicePartitionAccess(
      {issuingServiceId: route.serviceId},
      [partitionId],
      SERVICE_PARTITION_ACCESS_KIND.READ,
    );
  }
}

async function resolveRunInputBatch(
  handler,
  payload,
  route,
  invocation,
  boundParameters,
) {
  const dataLocal = payload?.batch === undefined &&
    typeof payload?.partitionId === 'string' &&
    resolveCallCellExportName(invocation) ===
      CALL_CELL_INVOCATION_EXPORT_NAME.RUN;
  if (!dataLocal) {
    return {batch: payload?.batch, pageMeta: null};
  }
  if (hasPagedBatchRequest(payload.pageRequest)) {
    const partitionService =
      resolveUsableLocalPartitionService(handler, payload.partitionId);
    recordLocalShardReadAccess(handler, route, payload.partitionId);
    return executeLocalShardPageRead({
      boundParameters,
      handler,
      invocation,
      partitionService,
      payload,
      route,
    });
  }
  const batch = await buildLocalShardBatch(
    handler, payload, route, invocation, boundParameters);
  return {batch, pageMeta: null};
}

async function handleCallCellInvocation(handler, envelope) {
  const payload = envelope?.payload;
  const invocation = payload?.invocation;
  const route = payload?.route;
  const call = payload?.call;
  const partials = payload?.partials;
  let invocationStarted = false;
  try {
    assertCallCellRuntimeOwner(handler.serviceRuntimeLifecycle);
    assertCallCellInvocationPayload(
      invocation, route, call, payload?.batch, partials,
      payload?.partitionId,
    );
    const securityContext = resolveEnvelopeSecurityContext(envelope);
    assertCallCellRouteTenant(route, securityContext);
    const admittedCall = {
      ...call,
      securityContext,
    };
    let localReplica = assertCurrentCallCellTarget(
      handler,
      admittedCall,
      route,
      invocation,
    );
    const health = await handler.serviceRuntimeLifecycle.health(
      localReplica.replicaHandle,
    );
    assertHealthyCallCellActual(health);
    localReplica = assertCurrentCallCellTarget(
      handler,
      admittedCall,
      route,
      invocation,
    );
    assertPartitionFenceCurrent(handler, payload);
    const userArgumentsJson = extractUserArgumentsJson(
      call.arguments ?? EMPTY_JSON_OBJECT,
    );
    const verifiedParameters = assertDispatchedSelectorParameters({
      argumentsJson: userArgumentsJson,
      dispatchedParameters: call.parameters,
      dispatchedParametersDigest: call.parametersDigest,
      parameterSchema: route.parameters,
      statement: route.statement,
    });
    assertHandlerInvocationParameterFence(
      handler,
      securityContext,
      invocation,
      route,
      userArgumentsJson,
      verifiedParameters,
    );
    const {batch, pageMeta} = await resolveRunInputBatch(
      handler,
      payload,
      route,
      invocation,
      verifiedParameters.boundParameters,
    );
    const invokeCall = stampPagedCallArguments(admittedCall, pageMeta);
    invocationStarted = true;
    const result = await handler.serviceRuntimeLifecycle.invoke(
      localReplica.replicaHandle,
      buildCallCellInvocation(
        handler,
        invokeCall,
        batch,
        partials,
        route,
        invocation,
        securityContext,
      ),
    );
    return buildSuccessfulInvocationResponse(result, route, pageMeta);
  } catch (error) {
    return buildInvocationFailure(error, {
      invoked: resolveInvocationFailureStarted(
        error,
        invocationStarted,
      ),
    });
  }
}

export {
  assertCurrentCallCellTarget,
  handleCallCellInvocation,
};
