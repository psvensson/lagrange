import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {SERVICE_PARTITION_ACCESS_KIND} from '../constants/index.js';
import {HEALTH_CHECK_MODE, HEALTH_STATUS} from '../runtime/runtime-driver.js';
import {translateDrainFailureError} from '../runtime/wasi-component-cell-drain.js';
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
  CALL_CELL_STALE_KIND,
  CallCellRoutingError,
  normalizeCallComponentResult,
} from '../service/call-cell-routing-contract.js';
import {
  CALL_DELEGATION_USAGE_ZERO,
} from '../service/call-delegation-contract.js';
import {
  mapCallHandlerNonRoutingErrorCode,
} from '../service/call-nested-invocation-custody.js';
import {
  acquireHandlerInvocationParameterFence,
  assertPartitionFenceCurrent,
} from './runtime-service-call-cell-fence.js';
import {
  assertDispatchedSelectorParameters,
  parseSelectorStatementAst,
} from '../service/call-selector-parameter-contract.js';
import {
  executeLocalShardPageRead,
  extractUserArgumentsJson,
  stampPagedCallArguments,
} from '../service/call-shard-paged-execution.js';
import {
  buildHandlerExecutionTrace,
  extractExecutionTrace,
  extractFailureDelegationUsage,
} from './runtime-service-call-cell-execution-trace.js';
import {
  CALL_CELL_FUSED_REDUCE_STATUS,
  validateFusedReduceDeliveryOutcome,
  validateFusedReduceWireSpec,
} from '../service/call-cell-fused-reduce-contract.js';
import {
  CALL_CELL_RECEIVER_PHASE,
  callCellReceiverFusedReduceHooks,
  callCellReceiverWorkerCpuSink,
  finishCallCellReceiverPhases,
  markCallCellReceiverFailed,
  markCallCellReceiverPhase,
  startCallCellReceiverPhases,
} from '../diagnostics/call-cell-receiver-phase-telemetry.js';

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
  OWNER_UNAVAILABLE:
    'Call Cell runtime invocation owner is unavailable',
  PAYLOAD_INVALID: 'Call Cell Service_Message payload is invalid',
  ROUTE_TENANT_MISMATCH:
    'Call Cell route tenant does not match authenticated tenant',
  SECURITY_CONTEXT_INVALID:
    'Call Cell Service_Message security context is invalid',
  TARGET_MOVED: 'Call Cell actual moved to another node',
});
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

// A Call Cell invocation arrived (or was re-checked) after its deadline:
// emit wait_bound_spent with overdueMs and the bound route.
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
function resolveDefinedValue(value, defaultValue) {
  return value === undefined ? defaultValue : value;
}

function optionalNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function buildInvocationFailure(error, overrides = {}) {
  const routingError = error instanceof CallCellRoutingError ? error : {};
  const staleKind = resolveDefinedValue(overrides.staleKind, routingError.staleKind);
  const reason = optionalNonEmptyString(routingError.reason);
  const pagedCode = optionalNonEmptyString(routingError.pagedCode);
  const failure = {
    handlerProcessed: true,
    invocationOutcome: {
      classification: resolveDefinedValue(
        overrides.classification,
        resolveDefinedValue(
          routingError.classification, CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
        ),
      ),
      code: resolveDefinedValue(
        overrides.code,
        resolveDefinedValue(routingError.code, mapCallHandlerNonRoutingErrorCode(error)),
      ),
      invoked: resolveDefinedValue(
        overrides.invoked, resolveDefinedValue(routingError.invoked, false),
      ),
      message: resolveDefinedValue(
        error?.message, CALL_CELL_RUNTIME_MESSAGE.INVOCATION_FAILED,
      ),
      ...(pagedCode !== undefined ? {pagedCode} : {}),
      ...(reason !== undefined ? {reason} : {}),
      ...(staleKind !== undefined ? {staleKind} : {}),
    },
    partials: [],
    processed: false,
  };
  if (overrides.delegationUsage !== undefined) {
    failure.delegationUsage = overrides.delegationUsage;
  }
  if (overrides.executionTrace) {
    failure.executionTrace = overrides.executionTrace;
  }
  return failure;
}

// A typed routing refusal raised before component code enters (specifically
// preInvokeRefused from beforeComponentInvoke) proves non-execution; any
// other post-start failure stays invoked=true.
function resolveInvocationFailureStarted(
  error,
  invocationStarted,
  preInvokeRefused = false,
) {
  if (error instanceof CallCellRoutingError) {
    if (error.invoked) return true;
    if (preInvokeRefused) return false;
    return invocationStarted;
  }
  return invocationStarted && !preInvokeRefused;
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

const MAX_RENDERED_SHARD_SQL_ENTRIES = 512;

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

function renderLocalShardSql(engine, statement) {
  let memo = engine._renderedShardSqlByStatement;
  if (memo?.has(statement)) return memo.get(statement);
  const rendered = engine.queryExecutor.buildSelectSQL(parseLocalShardStatement(engine, statement));
  if (!memo) {
    memo = new Map();
    engine._renderedShardSqlByStatement = memo;
  }
  if (memo.size >= MAX_RENDERED_SHARD_SQL_ENTRIES) memo.delete(memo.keys().next().value);
  memo.set(statement, rendered);
  return rendered;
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
  const sql = renderLocalShardSql(engine, route.statement);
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
        staleKind: CALL_CELL_STALE_KIND.REPLICA,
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
        staleKind: CALL_CELL_STALE_KIND.REPLICA,
      },
    );
  }
  return localReplica;
}

const EMPTY_JSON_OBJECT = '{}';

function createTrackedTargetAssert(
  handler, call, route, invocation, preInvokeState,
) {
  return () => {
    try {
      return assertCurrentCallCellTarget(handler, call, route, invocation);
    } catch (error) {
      if (preInvokeState) preInvokeState.refused = true;
      throw error;
    }
  };
}

function buildCallCellInvocationArgs(route, exportName, batch, partials, callArgs) {
  const input = exportName === CALL_CELL_INVOCATION_EXPORT_NAME.REDUCE ?
    partials :
    batch;
  return typeof route.handlerId === 'string' ?
    [route.handlerId, input, callArgs] :
    [input, callArgs];
}

function resolveAbortSignalOrNull(signal) {
  return signal instanceof globalThis.AbortSignal ? signal : null;
}

function buildHandlerFusedReduceOptions(admitted, pageMeta, receiverPhases) {
  if (!admitted?.fusedReduceSpec || pageMeta?.hasMore === true) return undefined;
  return Object.freeze({
    ...callCellReceiverFusedReduceHooks(receiverPhases),
    pageMeta,
    route: admitted.route,
    spec: admitted.fusedReduceSpec,
    userArgumentsJson: admitted.userArgumentsJson,
  });
}

function buildCallCellInvocation(
  handler, call, batch, partials, route, invocation, securityContext,
  partitionId, preInvokeState, receiverPhases, fusedReduce,
) {
  const exportName = resolveCallCellExportName(invocation);
  const rawArguments = call.arguments ?? EMPTY_JSON_OBJECT;
  const onWorkerCpuDeltaUs = callCellReceiverWorkerCpuSink(receiverPhases);
  return {
    args: buildCallCellInvocationArgs(route, exportName, batch, partials, call.arguments),
    assertCurrentTarget: createTrackedTargetAssert(
      handler, call, route, invocation, preInvokeState,
    ),
    bindingId: route.bindingId || null,
    bindingVersionId: route.bindingVersionId || null,
    callCell: invocation.callCell,
    deadlineMs: invocation.deadlineMs,
    // CallCellInvoker owns Call Cell durability via call_cell_reduce_slots /
    // call_cell_reduce_results; skip the Request Cell wasm_operations fence.
    durableFence: false,
    executingNodeId: handler?.nodeId ?? null,
    executingPartitionId: partitionId,
    executingReplicaId: route?.replicaId ?? null,
    exportName,
    ...(fusedReduce !== undefined ? {fusedReduce} : {}),
    intentDigest: invocation.intentDigest,
    invocationArgumentsJson: extractUserArgumentsJson(rawArguments),
    invocationBindingName: call.name,
    invocationId: invocation.id,
    invocationServiceId: route.serviceId,
    ...(onWorkerCpuDeltaUs ? {onWorkerCpuDeltaUs} : {}),
    securityContext,
    signal: resolveAbortSignalOrNull(invocation.signal),
    tenantId: securityContext.tenantId,
  };
}

function unwrapInvocationComponentResult(result) {
  const value = result?.journaled === true ? result.value : result;
  if (value && typeof value === 'object' && 'result' in value) {
    return value;
  }
  return {partials: [], result: value};
}

function resolveResponseDelegationUsage(componentResult, bridgeUsage) {
  if (componentResult.delegationUsage) return componentResult.delegationUsage;
  if (bridgeUsage) return bridgeUsage;
  return null;
}

function buildSuccessfulInvocationResponse(
  result, componentResult, route, pageMeta, delegationUsage, executionTrace, fusedReduceSpec,
) {
  const replayed = result?.replayed === true;
  const response = {
    componentResult: normalizeCallComponentResult(componentResult.result),
    handlerProcessed: true,
    invocationOutcome: {
      classification: null,
      code: null,
      invoked: !replayed,
      replayed,
    },
    partials: componentResult.partials,
    processed: true,
    replicaId: route?.replicaId ?? null,
  };
  if (fusedReduceSpec) {
    response.fusedReduce = pageMeta?.hasMore === true ?
      Object.freeze({status: CALL_CELL_FUSED_REDUCE_STATUS.DEFERRED_NON_FINAL_PAGE}) :
      validateFusedReduceDeliveryOutcome(componentResult.fusedReduce, pageMeta);
  }
  if (delegationUsage) response.delegationUsage = delegationUsage;
  if (executionTrace) response.executionTrace = executionTrace;
  if (pageMeta) response.pageMeta = pageMeta;
  return response;
}

function resolveEnvelopeSecurityContext(envelope) {
  const roles = envelope?.metadata?.roles;
  if (typeof envelope?.tenantId !== 'string' || envelope.tenantId.length === 0 ||
      typeof envelope?.principal !== 'string' || envelope.principal.length === 0 ||
      !Array.isArray(roles) || roles.some((role) => typeof role !== 'string')) {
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

function completeHandlerBridgeInvocation(
  handler,
  invocationId,
  throwOnUnfinished,
) {
  const completeFn = handler?.requestCallBridge?.completeInvocation;
  if (!completeFn || typeof invocationId !== 'string') {
    return null;
  }
  const usage = completeFn(invocationId, {throwOnUnfinished});
  return usage || CALL_DELEGATION_USAGE_ZERO;
}

function hasPagedBatchRequest(pageRequest) {
  if (!pageRequest) return false;
  return pageRequest.readViewId !== undefined ||
    pageRequest.pageCursor !== undefined ||
    pageRequest.pageIndex !== undefined;
}

function recordLocalShardReadAccess(handler, route, partitionId) {
  const engine = handler.cdcIntegrationService?.sqlQueryEngine || null;
  if (typeof engine?.recordServicePartitionAccess === 'function') {
    engine.recordServicePartitionAccess(
      {issuingServiceId: route.serviceId}, [partitionId], SERVICE_PARTITION_ACCESS_KIND.READ,
    );
  }
}

async function resolveRunInputBatch(handler, payload, route, invocation, boundParameters) {
  const dataLocal = payload?.batch === undefined &&
    typeof payload?.partitionId === 'string' &&
    resolveCallCellExportName(invocation) === CALL_CELL_INVOCATION_EXPORT_NAME.RUN;
  if (!dataLocal) return {batch: payload?.batch, pageMeta: null};
  if (hasPagedBatchRequest(payload.pageRequest)) {
    const partitionService = resolveUsableLocalPartitionService(handler, payload.partitionId);
    recordLocalShardReadAccess(handler, route, payload.partitionId);
    return executeLocalShardPageRead({
      boundParameters, handler, invocation, partitionService, payload, route,
    });
  }
  const batch = await buildLocalShardBatch(handler, payload, route, invocation, boundParameters);
  return {batch, pageMeta: null};
}

async function admitCallCellInvocation(handler, envelope, receiverPhases) {
  const payload = envelope?.payload || {};
  const {batch, call, invocation, partials, partitionId, route} = payload;
  assertCallCellRuntimeOwner(handler.serviceRuntimeLifecycle);
  assertCallCellInvocationPayload(invocation, route, call, batch, partials, partitionId);
  const fusedReduceSpec = validateFusedReduceWireSpec(
    payload.fusedReduce, resolveCallCellExportName(invocation),
  );
  const securityContext = resolveEnvelopeSecurityContext(envelope);
  assertCallCellRouteTenant(route, securityContext);
  const admittedCall = {...call, securityContext};
  let localReplica = assertCurrentCallCellTarget(handler, admittedCall, route, invocation);
  markCallCellReceiverPhase(receiverPhases, CALL_CELL_RECEIVER_PHASE.HEALTH_STARTED);
  const health = await handler.serviceRuntimeLifecycle.health(
    localReplica.replicaHandle,
    {mode: HEALTH_CHECK_MODE.ADMISSION},
  );
  markCallCellReceiverPhase(receiverPhases, CALL_CELL_RECEIVER_PHASE.HEALTH_ENDED);
  localReplica = assertCurrentCallCellTarget(handler, admittedCall, route, invocation);
  assertHealthyCallCellActual(health);
  assertPartitionFenceCurrent(handler, payload);
  const userArgumentsJson = extractUserArgumentsJson(call.arguments ?? EMPTY_JSON_OBJECT);
  const verifiedParameters = assertDispatchedSelectorParameters({
    argumentsJson: userArgumentsJson,
    dispatchedParameters: call.parameters,
    dispatchedParametersDigest: call.parametersDigest,
    parameterSchema: route.parameters,
    statement: route.statement,
  });
  const releaseParameterFence = acquireHandlerInvocationParameterFence(
    handler, securityContext, invocation, route, userArgumentsJson, verifiedParameters);
  return {
    admittedCall, fusedReduceSpec, invocation, localReplica, partials,
    partitionId: partitionId ?? null, payload, releaseParameterFence, route,
    securityContext, userArgumentsJson, verifiedParameters,
  };
}

function finalizeHandlerFailure({
  error, handler, invocationId, invocationStarted,
  partitionId, preInvokeRefused, route, settledBridge,
}) {
  const {error: effectiveError, preExecution: preExecDrain} =
    translateDrainFailureError(error, CallCellRoutingError, {
      ambiguousClassification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
      ambiguousCode: CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS,
      cancelledCode: CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      deadlineCode: CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      retryableClassification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      staleCode: CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      staleKind: CALL_CELL_STALE_KIND.REPLICA,
      terminalClassification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
    });
  const bridgeUsage = settledBridge ?
    settledBridge.delegationUsage :
    completeHandlerBridgeInvocation(handler, invocationId, false);
  const usageResolution = extractFailureDelegationUsage(effectiveError, bridgeUsage);
  const rawTrace = extractExecutionTrace(effectiveError, settledBridge || bridgeUsage);
  const executionTrace = (invocationStarted && !preExecDrain) || rawTrace ?
    buildHandlerExecutionTrace({handler, partitionId, route, trace: rawTrace}) : null;
  return buildInvocationFailure(effectiveError, {
    ...(usageResolution.present ? {delegationUsage: usageResolution.usage} : {}),
    ...(executionTrace ? {executionTrace} : {}),
    invoked: resolveInvocationFailureStarted(
      effectiveError, invocationStarted, preInvokeRefused || preExecDrain,
    ),
  });
}

async function handleCallCellInvocation(handler, envelope) {
  const payload = (envelope && envelope.payload) || {};
  const invocationId = payload.invocation && payload.invocation.id;
  let invocationStarted = false;
  let settledBridge = null;
  const preInvokeState = {refused: false};
  let releaseParameterFence = null;
  const phases = startCallCellReceiverPhases(
    handler?.cdcIntegrationService?.sqlQueryEngine?.callCellTelemetry,
    payload.invocation?.exportName,
  );
  try {
    const admitted = await admitCallCellInvocation(handler, envelope, phases);
    releaseParameterFence = admitted.releaseParameterFence;
    markCallCellReceiverPhase(phases, CALL_CELL_RECEIVER_PHASE.ADMITTED);
    const {batch, pageMeta} = await resolveRunInputBatch(
      handler, admitted.payload, admitted.route, admitted.invocation,
      admitted.verifiedParameters.boundParameters,
    );
    markCallCellReceiverPhase(phases, CALL_CELL_RECEIVER_PHASE.INPUT_READ);
    const invokeCall = stampPagedCallArguments(admitted.admittedCall, pageMeta);
    const fusedReduce = buildHandlerFusedReduceOptions(admitted, pageMeta, phases);
    invocationStarted = true;
    const result = await handler.serviceRuntimeLifecycle.invoke(
      admitted.localReplica.replicaHandle,
      buildCallCellInvocation(
        handler, invokeCall, batch, admitted.partials, admitted.route,
        admitted.invocation, admitted.securityContext, admitted.partitionId,
        preInvokeState, phases, fusedReduce,
      ),
    );
    markCallCellReceiverPhase(phases, CALL_CELL_RECEIVER_PHASE.INVOKED);
    const componentResult = unwrapInvocationComponentResult(result);
    const bridgeUsage = completeHandlerBridgeInvocation(handler, invocationId, true);
    const delegationUsage = resolveResponseDelegationUsage(componentResult, bridgeUsage);
    const rawTrace = extractExecutionTrace(componentResult, bridgeUsage);
    settledBridge = {delegationUsage, executionTrace: rawTrace};
    const executionTrace = buildHandlerExecutionTrace({
      handler, partitionId: admitted.partitionId, route: admitted.route, trace: rawTrace,
    });
    return buildSuccessfulInvocationResponse(
      result, componentResult, admitted.route, pageMeta,
      delegationUsage, executionTrace, admitted.fusedReduceSpec,
    );
  } catch (error) {
    markCallCellReceiverFailed(phases);
    return finalizeHandlerFailure({
      error, handler, invocationId, invocationStarted,
      partitionId: payload.partitionId || null,
      preInvokeRefused: preInvokeState.refused, route: payload.route || null, settledBridge,
    });
  } finally {
    if (releaseParameterFence) releaseParameterFence();
    finishCallCellReceiverPhases(phases);
  }
}

export {assertCurrentCallCellTarget, handleCallCellInvocation};
