import {createHash, randomUUID} from 'node:crypto';

import {TRANSPORT_EVENT} from '../constants/transport.js';
import {
  SERVICE_MESSAGE_FIELD,
  UNIFIED_SERVICE_TYPE,
} from '../constants/unified-service-lifecycle.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_ROUTE_MESSAGE_TYPE,
  CALL_CELL_ROUTE_OPERATION,
  CALL_CELL_STALE_KIND,
  CallCellRoutingError,
  createCallInvocationIdentity,
  createCallInvocationIntentDigest,
  createCallRoutingFailure,
  normalizeCallArguments,
  normalizeCallComponentResult,
} from './call-cell-routing-contract.js';
import {
  REQUEST_CELL_ROUTE_ERROR_CODE,
} from './request-cell-routing-contract.js';
import {
  CellIngressAdapterBase,
  createActiveRequest,
} from './cell-ingress-transport.js';
import {
  assertDispatchedSelectorParameters,
  normalizeCallSelectorInvocationParameters,
} from './call-selector-parameter-contract.js';
import {
  validateFusedReduceDeliveryOutcome,
  validateFusedReduceWireSpec,
} from './call-cell-fused-reduce-contract.js';
import {ServicePolicyViolationError} from
  './service-lifecycle-errors.js';

const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const BYTE_ENCODING = 'utf8';
const CALL_CELL_INVOKE_EXPORT_DEFAULT = 'run';
const CALL_STATEMENT_ADAPTER_MESSAGE = Object.freeze({
  DEADLINE_EXPIRED: 'Call Cell deadline expired',
  DEADLINE_INVALID: 'Call Cell deadlineMs must be a positive finite number',
  DISPATCH_FAILED: 'Call Cell dispatch failed',
  HANDLER_OUTCOME_MISSING:
    'Call Cell handler did not return a typed outcome',
  INGRESS_OVERLOADED:
    'Call Cell ingress is overloaded before dispatch',
  INVOCATION_FAILED: 'Call Cell invocation failed',
  REQUIRE_DISPATCHER:
    'CallCellStatementAdapter requires ServiceDispatcher',
  REQUIRE_RESOLVER:
    'CallCellStatementAdapter requires CallBindingRouteResolver',
  SECURITY_CONTEXT_INVALID:
    'Call Cell security context must be server-derived and frozen',
  SELECTED_REPLICA_MISMATCH:
    'Selected call Cell replica is no longer active or current',
  SHUTTING_DOWN: 'Call Cell ingress is shutting down',
});

function sha256Hex(value) {
  return createHash(HASH_ALGORITHM)
    .update(value, BYTE_ENCODING)
    .digest(HASH_ENCODING);
}

function freezeCallSecurityContext(context) {
  const valid =
    Object.isFrozen(context) &&
    Object.isFrozen(context?.roles) &&
    typeof context?.tenantId === 'string' &&
    context.tenantId.length > 0 &&
    typeof context?.principal === 'string' &&
    context.principal.length > 0;
  if (!valid) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.AUTHENTICATION_FAILED,
      CALL_STATEMENT_ADAPTER_MESSAGE.SECURITY_CONTEXT_INVALID,
    );
  }
  return context;
}

function extractUserCallArguments(callArguments) {
  try {
    const parsed = JSON.parse(callArguments);
    if (parsed && typeof parsed === 'object' && parsed.__lagrangePagedStep) {
      return JSON.stringify(parsed.arguments ?? {});
    }
  } catch {
    return callArguments;
  }
  return callArguments;
}

function buildEnvelope(fields) {
  return Object.freeze({
    [SERVICE_MESSAGE_FIELD.MESSAGE_ID]:
      `${fields.invocationId}:delivery:${fields.dispatchId}:` +
        `attempt:${fields.attempt}`,
    [SERVICE_MESSAGE_FIELD.SERVICE_ID]: fields.route.serviceId,
    [SERVICE_MESSAGE_FIELD.SERVICE_TYPE]:
      UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    [SERVICE_MESSAGE_FIELD.OPERATION]: CALL_CELL_ROUTE_OPERATION,
    [SERVICE_MESSAGE_FIELD.PAYLOAD]: Object.freeze({
      batch: fields.batch,
      call: Object.freeze({
        arguments: fields.callArguments,
        name: fields.name,
        ...(fields.parameters !== undefined ?
          {parameters: fields.parameters} :
          {}),
        ...(fields.parametersDigest !== undefined &&
            fields.parametersDigest !== null ?
          {parametersDigest: fields.parametersDigest} :
          {}),
      }),
      invocation: Object.freeze({
        callCell: fields.callCell,
        deadlineMs: fields.deadlineMs,
        exportName: fields.exportName,
        id: fields.invocationId,
        intentDigest: fields.intentDigest,
        ...(fields.signal !== undefined ? {signal: fields.signal} : {}),
      }),
      ...(fields.fusedReduce !== undefined ?
        {fusedReduce: fields.fusedReduce} :
        {}),
      ...(fields.pageRequest !== undefined ?
        {pageRequest: fields.pageRequest} :
        {}),
      partitionFence: fields.partitionFence,
      partitionId: fields.partitionId,
      partials: fields.partials,
      route: fields.route,
      type: CALL_CELL_ROUTE_MESSAGE_TYPE,
    }),
    [SERVICE_MESSAGE_FIELD.METADATA]: Object.freeze({
      roles: fields.securityContext.roles,
    }),
    [SERVICE_MESSAGE_FIELD.TENANT_ID]: fields.securityContext.tenantId,
    [SERVICE_MESSAGE_FIELD.PRINCIPAL]: fields.securityContext.principal,
    [SERVICE_MESSAGE_FIELD.TRACE_ID]: fields.traceId,
    [SERVICE_MESSAGE_FIELD.TIMESTAMP]: Date.now(),
  });
}

function normalizeDispatchError(error) {
  if (error instanceof CallCellRoutingError) return error;
  if (error instanceof ServicePolicyViolationError) {
    return createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.AUTHORIZATION_FAILED,
      error.message,
      {cause: error},
    );
  }
  if (error?.code === REQUEST_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED ||
      error?.code === CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED) {
    const expiredMessage = error.message ?
      error.message :
      CALL_STATEMENT_ADAPTER_MESSAGE.DEADLINE_EXPIRED;
    return createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      expiredMessage,
      {
        cause: error,
        classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      },
    );
  }
  const dispatchMessage = error?.message ?
    error.message :
    CALL_STATEMENT_ADAPTER_MESSAGE.DISPATCH_FAILED;
  return createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.HANDLER_FAILED,
    dispatchMessage,
    {
      cause: error,
      classification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
    },
  );
}

function createShutdownFailure(activeRequest = {}) {
  const invoked = activeRequest.dispatchStarted === true;
  return createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.SHUTTING_DOWN,
    CALL_STATEMENT_ADAPTER_MESSAGE.SHUTTING_DOWN,
    {
      classification: invoked ?
        CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS :
        CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      invoked,
    },
  );
}

function resolveOutcomeStaleKind(outcome) {
  return outcome.staleKind === CALL_CELL_STALE_KIND.PARTITION_FENCE ||
    outcome.staleKind === CALL_CELL_STALE_KIND.REPLICA ?
    outcome.staleKind :
    undefined;
}

function attachDeliveryFailureMetadata(failure, outcome, delivery) {
  if (typeof outcome.reason === 'string' && outcome.reason.length > 0) {
    failure.reason = outcome.reason;
  }
  if (typeof outcome.pagedCode === 'string' && outcome.pagedCode.length > 0) {
    failure.pagedCode = outcome.pagedCode;
  }
  if (delivery?.delegationUsage !== undefined) {
    failure.delegationUsage = delivery.delegationUsage;
  }
  if (delivery?.executionTrace !== undefined) {
    failure.executionTrace = delivery.executionTrace;
  }
  return failure;
}

function failureFromDelivery(delivery) {
  const outcome = delivery?.invocationOutcome;
  if (!outcome || typeof outcome.code !== 'string') {
    return createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.ACK_ONLY,
      CALL_STATEMENT_ADAPTER_MESSAGE.HANDLER_OUTCOME_MISSING,
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS},
    );
  }
  const staleKind = resolveOutcomeStaleKind(outcome);
  const failure = createCallRoutingFailure(
    outcome.code,
    outcome.message || CALL_STATEMENT_ADAPTER_MESSAGE.INVOCATION_FAILED,
    {
      classification:
        outcome.classification ||
        CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      invocationExecutionStarted: outcome.invocationExecutionStarted === true,
      invoked: outcome.invoked === true,
      ...(staleKind !== undefined ? {staleKind} : {}),
    },
  );
  return attachDeliveryFailureMetadata(failure, outcome, delivery);
}

const CALL_CELL_INGRESS_KIT = Object.freeze({
  buildEnvelope,
  createOverloadFailure: () => createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
    CALL_STATEMENT_ADAPTER_MESSAGE.INGRESS_OVERLOADED,
    {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
  ),
  createShutdownFailure,
  failureFromDelivery,
  isReplicaExclusionFailure: (failure) =>
    (failure?.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      failure?.staleKind === CALL_CELL_STALE_KIND.REPLICA) ||
    failure?.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
  mapProcessedDelivery: (delivery, fields) => Object.freeze({
    componentResult: normalizeCallComponentResult(
      delivery.componentResult,
    ),
    ...(delivery.delegationUsage !== undefined ?
      {delegationUsage: delivery.delegationUsage} :
      {}),
    ...(delivery.executionTrace !== undefined ?
      {executionTrace: delivery.executionTrace} :
      {}),
    ...(fields.fusedReduce !== undefined ? {
      fusedReduce: validateFusedReduceDeliveryOutcome(
        delivery.fusedReduce,
        delivery.pageMeta,
      ),
    } : {}),
    ...(delivery.pageMeta !== undefined ? {pageMeta: delivery.pageMeta} : {}),
    partials: Array.isArray(delivery.partials) ?
      delivery.partials :
      [],
    replicaId: delivery.replicaId ?? fields.route.replicaId,
  }),
  normalizeDispatchError,
});

function resolveAbsoluteDeadlineMs(deadlineMs, defaultWindowMs, nowMs) {
  if (deadlineMs === undefined || deadlineMs === null) {
    return nowMs + defaultWindowMs;
  }
  if (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs) ||
      deadlineMs <= 0) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
      CALL_STATEMENT_ADAPTER_MESSAGE.DEADLINE_INVALID,
    );
  }
  if (deadlineMs <= nowMs) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      CALL_STATEMENT_ADAPTER_MESSAGE.DEADLINE_EXPIRED,
    );
  }
  return deadlineMs;
}

function normalizeAbortReason(reason, activeRequest) {
  if (reason instanceof CallCellRoutingError) {
    return reason;
  }
  const invoked = activeRequest.dispatchStarted === true;
  const message = reason instanceof Error && reason.message ?
    reason.message :
    CALL_STATEMENT_ADAPTER_MESSAGE.DEADLINE_EXPIRED;
  return createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
    message,
    {
      cause: reason instanceof Error ? reason : undefined,
      classification: invoked ?
        CALL_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS :
        CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      invoked,
    },
  );
}

function linkCallerSignal(signal, activeRequest) {
  if (!(signal instanceof globalThis.AbortSignal)) {
    return () => {};
  }
  const abortActive = () => {
    if (activeRequest.abortController.signal.aborted) return;
    activeRequest.abortController.abort(
      normalizeAbortReason(signal.reason, activeRequest),
    );
  };
  if (signal.aborted) {
    abortActive();
    return () => {};
  }
  signal.addEventListener(TRANSPORT_EVENT.ABORT, abortActive, {once: true});
  return () => {
    signal.removeEventListener(TRANSPORT_EVENT.ABORT, abortActive);
  };
}

function resolveAdapterRouteParameters(
  route,
  callArguments,
  parameters,
  parametersDigest,
) {
  if (parameters !== undefined || parametersDigest !== undefined) {
    const verified = assertDispatchedSelectorParameters({
      argumentsJson: callArguments,
      dispatchedParameters: parameters,
      dispatchedParametersDigest: parametersDigest,
      parameterSchema: route.parameters,
      statement: route.statement,
    });
    return {
      parameters: verified.boundParameters,
      parametersDigest: verified.parametersDigest,
    };
  }
  if (Array.isArray(route.parameters)) {
    const normalized = normalizeCallSelectorInvocationParameters({
      argumentsJson: callArguments,
      parameterSchema: route.parameters,
      statement: route.statement,
    });
    return {
      parameters: normalized.boundParameters,
      parametersDigest: normalized.parametersDigest,
    };
  }
  return {parameters: undefined, parametersDigest: null};
}

function mergeExcludedReplicaIds(callerExcluded, attemptExcluded) {
  const hasCaller = callerExcluded && (
    (callerExcluded instanceof Set && callerExcluded.size > 0) ||
    (Array.isArray(callerExcluded) && callerExcluded.length > 0)
  );
  const hasAttempt = attemptExcluded && attemptExcluded.size > 0;
  if (!hasCaller && !hasAttempt) return null;
  const merged = new Set();
  if (hasCaller) {
    for (const id of callerExcluded) merged.add(id);
  }
  if (hasAttempt) {
    for (const id of attemptExcluded) merged.add(id);
  }
  return merged;
}

function attachStaleReplicaAttribution(error, replicaId) {
  if (
    error?.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
    error?.staleKind === CALL_CELL_STALE_KIND.REPLICA &&
    !error.staleReplicaId &&
    typeof replicaId === 'string' &&
    replicaId.length > 0
  ) {
    error.staleReplicaId = replicaId;
  }
  return error;
}

class CallCellStatementAdapter extends CellIngressAdapterBase {
  constructor(options = {}) {
    if (!options.routeResolver ||
        typeof options.routeResolver.resolve !== 'function') {
      throw new TypeError(
        CALL_STATEMENT_ADAPTER_MESSAGE.REQUIRE_RESOLVER,
      );
    }
    if (!options.serviceDispatcher ||
        typeof options.serviceDispatcher.dispatch !== 'function') {
      throw new TypeError(
        CALL_STATEMENT_ADAPTER_MESSAGE.REQUIRE_DISPATCHER,
      );
    }
    super(options, CALL_CELL_INGRESS_KIT);
  }

  async invoke({
    name,
    argumentsJson,
    bindingVersionId,
    callerServiceId,
    securityContext,
    deadlineMs,
    batch,
    partials,
    callCell,
    canRetry,
    parameters,
    parametersDigest,
    fusedReduce,
    pageRequest,
    partitionId,
    partitionFence,
    hostNodeId,
    preferredHostNodeId,
    expectedNodeId,
    expectedReplicaId,
    excludeReplicaIds,
    signal,
    exportName = CALL_CELL_INVOKE_EXPORT_DEFAULT,
    invocationId: providedInvocationId,
  }) {
    if (this._shuttingDown) {
      throw createShutdownFailure();
    }
    const activeRequest = createActiveRequest();
    const unlinkSignal = linkCallerSignal(signal, activeRequest);
    this._activeRequests.add(activeRequest);
    try {
      this._assertOpen(activeRequest);
      const frozenContext = freezeCallSecurityContext(securityContext);
      const validatedFusedReduce = validateFusedReduceWireSpec(
        fusedReduce, exportName,
      );
      const callArguments = normalizeCallArguments(argumentsJson);
      const userCallArguments = extractUserCallArguments(callArguments);
      const argumentsDigest = sha256Hex(userCallArguments);
      const invocationId = typeof providedInvocationId === 'string' &&
        providedInvocationId.length > 0 ?
        providedInvocationId :
        createCallInvocationIdentity().invocationId;
      const absoluteDeadlineMs = resolveAbsoluteDeadlineMs(
        deadlineMs,
        this._deadlineMs,
        Date.now(),
      );
      const dispatchId = randomUUID();
      const attemptOptions = {
        canRetry: (failure) => !(
          failure.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE && (
            Boolean(partitionFence) ||
            failure.staleKind !== CALL_CELL_STALE_KIND.REPLICA
          )
        ) && (canRetry ? canRetry(failure) === true : true),
        deadlineMs: absoluteDeadlineMs,
        onPreExecutionRetry: () => {
          activeRequest.dispatchStarted = false;
        },
        signal: activeRequest.abortController.signal,
      };
      return await this._attemptOwner.run(async (attempt, attemptContext) => {
        this._assertOpen(activeRequest);
        if (Date.now() >= absoluteDeadlineMs) {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
            CALL_STATEMENT_ADAPTER_MESSAGE.DEADLINE_EXPIRED,
          );
        }
        const effectiveExcludeReplicaIds = mergeExcludedReplicaIds(
          excludeReplicaIds,
          attemptContext.excludeReplicaIds,
        );
        const route = this._routeResolver.resolve({
          bindingVersionId,
          callerServiceId,
          ...(effectiveExcludeReplicaIds ?
            {excludeReplicaIds: effectiveExcludeReplicaIds} :
            {}),
          ...(expectedNodeId ? {expectedNodeId} : {}),
          ...(expectedReplicaId ? {expectedReplicaId} : {}),
          hostNodeId,
          ...(preferredHostNodeId ? {preferredHostNodeId} : {}),
          invocationId,
          name,
          securityContext: frozenContext,
        });
        if (expectedReplicaId && route.replicaId !== expectedReplicaId) {
          throw createCallRoutingFailure(
            CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
            CALL_STATEMENT_ADAPTER_MESSAGE.SELECTED_REPLICA_MISMATCH,
            {
              classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
              preserveReplicaState: true,
              staleKind: CALL_CELL_STALE_KIND.REPLICA,
            },
          );
        }
        const resolvedParams = resolveAdapterRouteParameters(
          route,
          userCallArguments,
          parameters,
          parametersDigest,
        );
        const intentDigest = createCallInvocationIntentDigest({
          argumentsDigest,
          bindingVersionId: route.bindingVersionId,
          name,
          ...(resolvedParams.parametersDigest ?
            {parametersDigest: resolvedParams.parametersDigest} :
            {}),
          tenantId: frozenContext.tenantId,
        });
        try {
          return await this._dispatchAttempt({
            activeRequest,
            attempt,
            attemptContext,
            batch,
            callArguments,
            callCell,
            deadlineMs: absoluteDeadlineMs,
            dispatchId,
            exportName,
            ...(validatedFusedReduce !== null ? {fusedReduce: validatedFusedReduce} : {}),
            ingressNodeId: null,
            intentDigest,
            invocationId,
            name,
            pageRequest,
            parameters: resolvedParams.parameters,
            parametersDigest: resolvedParams.parametersDigest,
            partials,
            partitionFence,
            partitionId,
            route,
            securityContext: frozenContext,
            ...(signal !== undefined ? {signal: activeRequest.abortController.signal} : {}),
            traceId: invocationId,
          });
        } catch (error) {
          throw attachStaleReplicaAttribution(error, route.replicaId);
        }
      }, attemptOptions);
    } finally {
      unlinkSignal();
      this._activeRequests.delete(activeRequest);
      activeRequest.resolveSettled();
    }
  }
}

export {
  CallCellStatementAdapter,
};
