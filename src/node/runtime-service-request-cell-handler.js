import {Buffer} from 'node:buffer';
import {constants as zlibConstants, deflateRawSync} from 'node:zlib';

import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {HEALTH_CHECK_MODE, HEALTH_STATUS} from '../runtime/runtime-driver.js';
import {
  isDrainTimeoutError,
  isTargetOutcomeUncertainError,
  translateRequestCellDrainFailure,
} from '../runtime/wasi-component-cell-drain.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  createRequestCellJournalTelemetrySink,
} from '../diagnostics/request-cell-journal-telemetry.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  RequestCellRoutingError,
  canonicalJson,
  normalizeComponentResponse,
} from '../service/request-cell-routing-contract.js';

const REQUEST_CELL_RUNTIME_MESSAGE = Object.freeze({
  ACTUAL_NOT_ACTIVE:
    'Request Cell actual is not active in the local runtime owner',
  ACTUAL_NOT_HEALTHY: 'Request Cell actual is not healthy',
  DEADLINE_EXPIRED:
    'Request Cell invocation deadline expired before execution',
  INVOCATION_FAILED: 'Request Cell invocation failed',
  OWNER_UNAVAILABLE:
    'Request Cell runtime invocation owner is unavailable',
  PAYLOAD_INVALID: 'Request Cell Service_Message payload is invalid',
  ROUTE_TENANT_MISMATCH:
    'Request Cell route tenant does not match authenticated tenant',
  SECURITY_CONTEXT_INVALID:
    'Request Cell Service_Message security context is invalid',
  TARGET_MOVED: 'Request Cell actual moved to another node',
});

const FETCH_HANDLER_ID = 'fetch';
const UNFINISHED_CHILD_WORK_CODE =
  REQUEST_CELL_ROUTE_ERROR_CODE.UNFINISHED_CHILD_WORK;
const TARGET_UNAVAILABLE_CODE = 'target_unavailable';
const MAX_FAILURE_CAUSE_DEPTH = 8;
const RUNTIME_EXECUTION_TRACE_HEADER = 'x-lagrange-runtime-execution-trace';
const RUNTIME_EXECUTION_TRACE_ENCODING_PREFIX = 'z1:';
const RUNTIME_TRACE_BODY_BYTES_PROP = 'bodyBytes';
const COMPACT_KEY_DIGEST_HEX_LEN = 16;
const DEFLATE_LEVEL_FAST = zlibConstants.Z_BEST_SPEED;
const UTF8_ENCODING = 'utf8';
const BASE64_ENCODING = 'base64';
const REQUEST_CELL_DEADLINE_WAIT = Object.freeze({
  wait: 'Request Cell invocation deadlineMs',
  awaited: 'Request Cell invocation reached its local actual before its deadline',
});

/**
 * A Request Cell invocation arrived (or was re-checked) after its deadline:
 * one wait_bound_spent ERROR with how far past the deadline it was and the
 * route it was bound to. An invocation without a finite deadline is a
 * malformed request, not a spent wait, and is not reported.
 * @param {Object} handler - The runtime service handler (its logger).
 * @param {Object} route - The selected route.
 * @param {Object} invocation - The invocation (id, deadlineMs).
 * @return {void}
 */
function reportRequestCellDeadlineSpent(handler, route, invocation) {
  if (!Number.isFinite(invocation?.deadlineMs)) {
    return;
  }
  reportWaitBoundSpent(handler?.logger ?? null, {
    ...REQUEST_CELL_DEADLINE_WAIT,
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

function hasCauseChainErrorCode(error, expectedCode) {
  const visited = new Set();
  let cursor = error;
  for (let depth = 0; depth < MAX_FAILURE_CAUSE_DEPTH && cursor; depth += 1) {
    if (visited.has(cursor)) {
      return false;
    }
    visited.add(cursor);
    if (cursor.code === expectedCode) {
      return true;
    }
    cursor = cursor.cause;
  }
  return false;
}

function isTransientTargetUnavailable(error) {
  return hasCauseChainErrorCode(error, TARGET_UNAVAILABLE_CODE);
}

function resolveFailureCode(error, routingError, overrides) {
  if (overrides.code !== undefined) return overrides.code;
  if (routingError.code !== undefined) return routingError.code;
  if (hasCauseChainErrorCode(error, UNFINISHED_CHILD_WORK_CODE)) {
    return UNFINISHED_CHILD_WORK_CODE;
  }
  if (isDrainTimeoutError(error) || isTargetOutcomeUncertainError(error)) {
    return REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS;
  }
  if (isTransientTargetUnavailable(error)) {
    return REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE;
  }
  return REQUEST_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED;
}

function buildInvocationFailure(error, overrides = {}) {
  const routingError = error instanceof RequestCellRoutingError ?
    error :
    {};
  const defaultClassification =
    isDrainTimeoutError(error) || isTargetOutcomeUncertainError(error) ?
      REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS :
      isTransientTargetUnavailable(error) ?
        REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE :
        REQUEST_CELL_ROUTE_CLASSIFICATION.TERMINAL;
  return {
    ...(overrides.executionTrace ? {executionTrace: overrides.executionTrace} : {}),
    handlerProcessed: true,
    invocationOutcome: {
      classification: valueOrFallback(
        overrides.classification,
        valueOrFallback(
          routingError.classification,
          defaultClassification,
        ),
      ),
      code: resolveFailureCode(error, routingError, overrides),
      invoked: valueOrFallback(
        overrides.invoked,
        valueOrFallback(routingError.invoked, false),
      ),
      message: valueOrFallback(
        error?.message,
        REQUEST_CELL_RUNTIME_MESSAGE.INVOCATION_FAILED,
      ),
    },
    processed: false,
  };
}

function resolveInvocationFailureStarted(error, invocationStarted) {
  if (error instanceof RequestCellRoutingError) return error.invoked;
  return invocationStarted;
}

function assertRequestCellRuntimeOwner(serviceRuntimeLifecycle) {
  if (
    serviceRuntimeLifecycle &&
    typeof serviceRuntimeLifecycle.health === 'function' &&
    typeof serviceRuntimeLifecycle.invoke === 'function'
  ) {
    return;
  }
  throw new RequestCellRoutingError(
    REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    REQUEST_CELL_RUNTIME_MESSAGE.OWNER_UNAVAILABLE,
    {classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
  );
}

function assertRequestCellInvocationPayload(invocation, route, request) {
  const fields = [
    invocation?.id,
    invocation?.intentDigest,
    request?.method,
    request?.path,
    route?.replicaId,
  ];
  if (fields.every((value) => typeof value === 'string')) return;
  throw new RequestCellRoutingError(
    REQUEST_CELL_ROUTE_ERROR_CODE.INVALID_REQUEST,
    REQUEST_CELL_RUNTIME_MESSAGE.PAYLOAD_INVALID,
  );
}

function assertRequestCellRouteTenant(route, securityContext) {
  if (route.tenantId === securityContext.tenantId) return;
  throw new RequestCellRoutingError(
    REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
    REQUEST_CELL_RUNTIME_MESSAGE.ROUTE_TENANT_MISMATCH,
    {preserveReplicaState: true},
  );
}

function assertHealthyRequestCellActual(health) {
  if (health?.status === HEALTH_STATUS.HEALTHY) return;
  throw new RequestCellRoutingError(
    REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    REQUEST_CELL_RUNTIME_MESSAGE.ACTUAL_NOT_HEALTHY,
    {
      classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      preserveReplicaState: true,
    },
  );
}

function assertCurrentRequestCellTarget(
  handler,
  request,
  route,
  invocation,
) {
  if (
    !Number.isFinite(invocation?.deadlineMs) ||
    Date.now() >= invocation.deadlineMs
  ) {
    reportRequestCellDeadlineSpent(handler, route, invocation);
    throw new RequestCellRoutingError(
      REQUEST_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      REQUEST_CELL_RUNTIME_MESSAGE.DEADLINE_EXPIRED,
      {preserveReplicaState: true},
    );
  }
  const current = handler.requestBindingRouteResolver.assertSelectedRoute({
    invocationId: invocation.id,
    method: request.method,
    path: request.path,
    securityContext: request.securityContext,
    url: request.url || request.path,
  }, route);
  if (current.nodeId !== handler.nodeId) {
    throw new RequestCellRoutingError(
      REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      REQUEST_CELL_RUNTIME_MESSAGE.TARGET_MOVED,
      {
        classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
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
    throw new RequestCellRoutingError(
      REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      REQUEST_CELL_RUNTIME_MESSAGE.ACTUAL_NOT_ACTIVE,
      {
        classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
        preserveReplicaState: true,
      },
    );
  }
  return localReplica;
}

function isFetchRoute(route) {
  return route?.handlerId === FETCH_HANDLER_ID ||
    typeof route?.mountPath === 'string';
}

function buildGuestRequestEnvelope(request, route, invocation, securityContext) {
  if (!isFetchRoute(route)) {
    return request;
  }
  return {
    ...request,
    deadlineMs: invocation.deadlineMs,
    invocationId: invocation.id,
    principal: securityContext.principal,
    roles: securityContext.roles,
    tenantId: securityContext.tenantId,
    url: request.url || route.admittedUrl || request.path,
  };
}

function buildOptionalInvocationHooks(onExecutionTrace, onInvocationJournalTelemetry) {
  return {
    ...(onExecutionTrace ? {onExecutionTrace} : {}),
    ...(onInvocationJournalTelemetry ? {onInvocationJournalTelemetry} : {}),
  };
}

function buildRequestCellInvocation(
  handler,
  request,
  admittedRequest,
  route,
  invocation,
  securityContext,
  onExecutionTrace = null,
  onInvocationJournalTelemetry = null,
) {
  // v3 handler-aware invocation: the fixed handle-request export takes
  // the bound handler id as its first argument (the sealed v2 ABI's
  // `handler` parameter); v1-interface bindings keep the request-only
  // argument shape. Operation identity never travels inside the
  // request JSON — it is the ABI argument.
  const guestRequest = buildGuestRequestEnvelope(
    request,
    route,
    invocation,
    securityContext,
  );
  const args = typeof route.handlerId === 'string' ?
    [route.handlerId, canonicalJson(guestRequest)] :
    [canonicalJson(guestRequest)];
  return {
    args,
    assertCurrentTarget: () =>
      assertCurrentRequestCellTarget(
        handler,
        admittedRequest,
        route,
        invocation,
      ),
    bindingId: route.bindingId || null,
    bindingVersionId: route.bindingVersionId || null,
    deadlineMs: invocation.deadlineMs,
    explicitBindingVersionId: invocation.explicitBindingVersionId || null,
    fetchMode: isFetchRoute(route),
    intentDigest: invocation.intentDigest,
    invocationId: invocation.id,
    invocationServiceId: route.serviceId,
    ...buildOptionalInvocationHooks(onExecutionTrace, onInvocationJournalTelemetry),
    pinnedBindingVersionId:
      invocation.pinnedBindingVersionId || route.bindingVersionId || null,
    retentionWindowMs: invocation.retentionWindowMs,
    // The full frozen server-derived security context rides with the
    // invocation so the request-call bridge can authorize a bridged
    // binding call as the same principal; tenantId stays for existing
    // consumers.
    securityContext,
    semanticIntentDigest: invocation.semanticIntentDigest || null,
    signal: invocation.signal instanceof globalThis.AbortSignal ?
      invocation.signal :
      null,
    tenantId: securityContext.tenantId,
  };
}

const COMPACT_TRACE_FIELD = Object.freeze({
  CHILD_INVOCATION_ID: 'childInvocationId',
  COMPLETED_AT_MS: 'completedAtMs',
  ENDED_AT_MS: 'endedAtMs',
  FAN_OUT_GROUP_ID: 'fanOutGroupId',
  ORIGIN_CELL_WORLD: 'originCellWorld',
  RUNNING_AT_MS: 'runningAtMs',
  STARTED_AT_MS: 'startedAtMs',
});
const COMPACT_BRANCH_TRACE_FIELDS = Object.freeze([
  'bindingVersionId', 'clockDomain', 'depth',
  'fanOutGroupId', 'issuedAtMs', 'parentInvocationId', 'producerNodeId',
  'producerPartitionId', 'producerReplicaId', 'queuedAtMs', 'receiverNodeId',
  'receiverPartitionId', 'receiverReplicaId',
  'targetBindingName', 'terminalState',
]);

function setDefinedField(target, key, value) {
  if (value !== undefined && value !== null) {
    target[key] = value;
  }
}

function firstDefinedValue(primary, secondary) {
  if (primary !== undefined && primary !== null) return primary;
  if (secondary !== undefined && secondary !== null) return secondary;
  return undefined;
}

function resolveSharedClockUncertaintyNote(branchTraces) {
  for (const branch of branchTraces) {
    if (typeof branch?.clockUncertaintyNote === 'string' &&
        branch.clockUncertaintyNote.length > 0) {
      return branch.clockUncertaintyNote;
    }
  }
  return null;
}

function compactRuntimeBranchTrace(branch, sharedClockNote) {
  const b = branch || {};
  const compact = {};
  setDefinedField(
    compact, COMPACT_TRACE_FIELD.CHILD_INVOCATION_ID,
    firstDefinedValue(b.childInvocationId, b.childCallId),
  );
  setDefinedField(
    compact, COMPACT_TRACE_FIELD.ENDED_AT_MS,
    firstDefinedValue(b.endedAtMs, b.completedAtMs),
  );
  setDefinedField(
    compact, COMPACT_TRACE_FIELD.ORIGIN_CELL_WORLD,
    firstDefinedValue(b.originCellWorld, b.originKind),
  );
  setDefinedField(
    compact, COMPACT_TRACE_FIELD.RUNNING_AT_MS,
    firstDefinedValue(b.runningAtMs, b.startedAtMs),
  );
  if (Array.isArray(b.lifecycleStates) && b.lifecycleStates.length > 0) {
    compact.lifecycleStates = [...b.lifecycleStates];
  }
  if (Number.isInteger(b.slotIndex)) {
    compact.slotIndex = b.slotIndex;
  }
  for (const field of COMPACT_BRANCH_TRACE_FIELDS) {
    setDefinedField(compact, field, b[field]);
  }
  if (typeof b.selectedKeyDigest === 'string' && b.selectedKeyDigest.length > 0) {
    compact.selectedKeyDigest = b.selectedKeyDigest.slice(0, COMPACT_KEY_DIGEST_HEX_LEN);
  }
  if (typeof b.clockUncertaintyNote === 'string' &&
      b.clockUncertaintyNote.length > 0 &&
      b.clockUncertaintyNote !== sharedClockNote) {
    compact.clockUncertaintyNote = b.clockUncertaintyNote;
  }
  return compact;
}

function compactRuntimeFanOutGroup(group) {
  const g = group || {};
  const compact = {
    branchCount: g.branchCount ?? 0,
    maxConcurrentInFlight: g.maxConcurrentInFlight ?? 0,
    overlappingExecutionProven: Boolean(g.overlappingExecutionProven === true),
  };
  setDefinedField(compact, COMPACT_TRACE_FIELD.COMPLETED_AT_MS, g.completedAtMs);
  setDefinedField(compact, COMPACT_TRACE_FIELD.FAN_OUT_GROUP_ID, g.fanOutGroupId);
  setDefinedField(compact, COMPACT_TRACE_FIELD.STARTED_AT_MS, g.startedAtMs);
  return compact;
}

function buildRuntimeExecutionTraceHeaderValue(trace) {
  const rawBranches = Array.isArray(trace.branchTraces) ? trace.branchTraces : [];
  const sharedClockNote = resolveSharedClockUncertaintyNote(rawBranches);
  const branchTraces = rawBranches.map((b) => compactRuntimeBranchTrace(b, sharedClockNote));
  const fanOutGroups = Array.isArray(trace.fanOutGroups) ?
    trace.fanOutGroups.map(compactRuntimeFanOutGroup) : [];
  const payload = {
    branchTraces,
    ...(sharedClockNote ? {clockUncertaintyNote: sharedClockNote} : {}),
    fanOutGroups,
    maxConcurrentObserved: trace.maxConcurrentObserved ?? 0,
    totalAllocatedCalls: trace.totalAllocatedCalls ?? 0,
  };
  const deflated = deflateRawSync(
    Buffer.from(JSON.stringify(payload), UTF8_ENCODING),
    {level: DEFLATE_LEVEL_FAST},
  );
  return `${RUNTIME_EXECUTION_TRACE_ENCODING_PREFIX}${deflated.toString(BASE64_ENCODING)}`;
}

function applyRuntimeTraceHeader(componentResponse, executionTrace) {
  const rawHeaders = Array.isArray(componentResponse.headers) ?
    componentResponse.headers : [];
  const sanitized = rawHeaders.filter(
    (entry) => String(entry?.[0] || '').toLowerCase() !== RUNTIME_EXECUTION_TRACE_HEADER,
  );
  const hasTraceActivity = Boolean(
    executionTrace &&
    ((Array.isArray(executionTrace.branchTraces) && executionTrace.branchTraces.length > 0) ||
      (Array.isArray(executionTrace.fanOutGroups) && executionTrace.fanOutGroups.length > 0)),
  );
  if (!hasTraceActivity && sanitized.length === rawHeaders.length) {
    return componentResponse;
  }
  const nextHeaders = hasTraceActivity ?
    [
      ...sanitized,
      Object.freeze([
        RUNTIME_EXECUTION_TRACE_HEADER,
        buildRuntimeExecutionTraceHeaderValue(executionTrace),
      ]),
    ] :
    sanitized;
  const updated = {
    ...componentResponse,
    headers: Object.freeze(nextHeaders),
  };
  if (Buffer.isBuffer(componentResponse.bodyBytes)) {
    Object.defineProperty(updated, RUNTIME_TRACE_BODY_BYTES_PROP, {
      configurable: false,
      enumerable: false,
      value: componentResponse.bodyBytes,
      writable: false,
    });
  }
  return Object.freeze(updated);
}

function buildSuccessfulInvocationResponse(result, executionTrace = null) {
  const value = result?.journaled === true ? result.value : result;
  const normalized = normalizeComponentResponse(value);
  return {
    componentResponse: applyRuntimeTraceHeader(normalized, executionTrace),
    ...(executionTrace ? {executionTrace} : {}),
    handlerProcessed: true,
    invocationOutcome: {
      classification: null,
      code: null,
      invoked: result?.replayed !== true,
      replayed: result?.replayed === true,
    },
    processed: true,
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
    throw new RequestCellRoutingError(
      REQUEST_CELL_ROUTE_ERROR_CODE.AUTHENTICATION_FAILED,
      REQUEST_CELL_RUNTIME_MESSAGE.SECURITY_CONTEXT_INVALID,
    );
  }
  return Object.freeze({
    principal: envelope.principal,
    roles: Object.freeze([...roles]),
    tenantId: envelope.tenantId,
  });
}

function completeRequestHandlerBridgeInvocation(
  handler,
  invocationId,
  throwOnUnfinished,
) {
  const bridge = handler?.requestCallBridge;
  const completeFn = bridge?.completeInvocation;
  if (!completeFn || typeof invocationId !== 'string') {
    return null;
  }
  const completion = completeFn(invocationId, {throwOnUnfinished});
  if (completion?.executionTrace) {
    return completion.executionTrace;
  }
  const getTraceFn = bridge?.getInvocationTrace;
  return getTraceFn ? (getTraceFn(invocationId) || null) : null;
}

const MAX_TRACE_ERROR_CAUSE_DEPTH = 4;

function extractErrorExecutionTrace(error) {
  let cursor = error;
  for (let depth = 0; depth < MAX_TRACE_ERROR_CAUSE_DEPTH && cursor; depth += 1) {
    if (cursor.executionTrace) return cursor.executionTrace;
    cursor = cursor.cause;
  }
  return null;
}

function resolveSuccessfulExecutionTrace(
  handler,
  invocationId,
  result,
  driverTraceState,
) {
  // Replayed durable outcomes did not execute the component or bridge;
  // never fabricate or duplicate an execution trace from a prior run.
  if (result?.replayed === true) {
    return null;
  }
  if (driverTraceState.completed) {
    return driverTraceState.trace;
  }
  return completeRequestHandlerBridgeInvocation(handler, invocationId, true);
}

function resolveFailedExecutionTrace(
  handler,
  invocationId,
  error,
  bridgeCompleted,
  driverTraceState,
) {
  if (driverTraceState.trace) return driverTraceState.trace;
  const errorTrace = extractErrorExecutionTrace(error);
  if (errorTrace) return errorTrace;
  if (bridgeCompleted || driverTraceState.completed) return null;
  return completeRequestHandlerBridgeInvocation(handler, invocationId, false);
}

/**
 * @param {Object} handler - The RuntimeServiceHandler.
 * @param {Object} envelope - The request Cell service envelope.
 * @param {string|null} [sourceNodeId] - The node the delivery came from,
 *   recorded as telemetry only.
 * @return {Promise<Object>}
 */
async function handleRequestCellInvocation(handler, envelope, sourceNodeId = null) {
  const payload = envelope?.payload;
  const invocation = payload?.invocation;
  const route = payload?.route;
  const request = payload?.request;
  let invocationStarted = false;
  let bridgeCompleted = false;
  const driverTraceState = {completed: false, trace: null};
  const onExecutionTrace = (trace) => {
    driverTraceState.completed = true;
    driverTraceState.trace = trace || null;
  };
  try {
    assertRequestCellRuntimeOwner(handler.serviceRuntimeLifecycle);
    assertRequestCellInvocationPayload(invocation, route, request);
    const securityContext = resolveEnvelopeSecurityContext(envelope);
    assertRequestCellRouteTenant(route, securityContext);
    const admittedRequest = {
      ...request,
      securityContext,
    };
    let localReplica = assertCurrentRequestCellTarget(
      handler,
      admittedRequest,
      route,
      invocation,
    );
    const health = await handler.serviceRuntimeLifecycle.health(
      localReplica.replicaHandle,
      {mode: HEALTH_CHECK_MODE.ADMISSION},
    );
    localReplica = assertCurrentRequestCellTarget(
      handler,
      admittedRequest,
      route,
      invocation,
    );
    assertHealthyRequestCellActual(health);
    invocationStarted = true;
    const result = await handler.serviceRuntimeLifecycle.invoke(
      localReplica.replicaHandle,
      buildRequestCellInvocation(
        handler,
        request,
        admittedRequest,
        route,
        invocation,
        securityContext,
        onExecutionTrace,
        createRequestCellJournalTelemetrySink(
          handler.cdcIntegrationService?.sqlQueryEngine?.callCellTelemetry,
          handler.nodeId,
          sourceNodeId,
        ),
      ),
    );
    bridgeCompleted = true;
    const executionTrace = resolveSuccessfulExecutionTrace(
      handler, invocation?.id, result, driverTraceState,
    );
    return buildSuccessfulInvocationResponse(result, executionTrace);
  } catch (error) {
    const {error: effectiveError} = translateRequestCellDrainFailure(error);
    const executionTrace = resolveFailedExecutionTrace(
      handler, invocation?.id, effectiveError, bridgeCompleted, driverTraceState,
    );
    return buildInvocationFailure(effectiveError, {
      ...(executionTrace ? {executionTrace} : {}),
      invoked: resolveInvocationFailureStarted(
        effectiveError,
        invocationStarted,
      ),
    });
  }
}

export {
  assertCurrentRequestCellTarget,
  handleRequestCellInvocation,
};
