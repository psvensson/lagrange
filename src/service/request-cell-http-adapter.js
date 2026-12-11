import {randomUUID} from 'node:crypto';

import {SERVICE_MESSAGE_FIELD, UNIFIED_SERVICE_TYPE} from
  '../constants/unified-service-lifecycle.js';
import {
  CellIngressAdapterBase, createActiveRequest, createRequestCancellationAwaiter,
} from './cell-ingress-transport.js';
import {
  DEFAULT_INVOCATION_RETENTION_WINDOW_MS,
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  REQUEST_CELL_ROUTE_MESSAGE_TYPE,
  REQUEST_CELL_ROUTE_OPERATION,
  RequestCellRoutingError,
  createInvocationIdentity,
  createInvocationIntentDigest,
  createRequestDigest,
  createRoutingFailure,
  createSemanticInvocationIntentDigest,
  freezeSecurityContext,
} from './request-cell-routing-contract.js';
import {
  DEFAULT_MAX_REQUEST_INPUT_BYTES,
  applyResponseHeadersToReply,
  applyResponseMethodAndStatusRules,
  isFetchMountRoute,
  normalizeFetchHttpRequest,
  normalizeHttpRequest,
  rejectAuthorityHeaders,
  requestPath,
  selectReplyBodyPayload,
} from './request-cell-http-normalization.js';
import {
  DEFAULT_MAX_KEYED_PIN_ENTRIES,
  KEY_SCOPE_DELIMITER,
  resolveScopedInvocationIdBounded,
  trimKeyedPinMapsToCap,
  validateOrRecordPinnedKeyBounded,
} from './request-cell-keyed-pin-store.js';
import {ServicePolicyViolationError} from './service-lifecycle-errors.js';

const IDEMPOTENCY_HEADER = 'idempotency-key';
const RESPONSE_CONTENT_TYPE = 'content-type';
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const FETCH_ENVELOPE_MODE = 'fetch';
const ABORT_EVENT = 'abort';
const HTTP_STATUS_CLIENT_CLOSED_REQUEST = 499;
const REQUEST_CELL_ADAPTER_MESSAGE = Object.freeze({
  CANCELLED: 'Request Cell invocation was cancelled',
  DEADLINE_EXPIRED: 'Request Cell deadline expired',
  DISPATCH_FAILED: 'Request Cell dispatch failed',
  HANDLER_OUTCOME_MISSING: 'Request Cell handler did not return a typed outcome',
  INGRESS_OVERLOADED: 'Request Cell ingress is overloaded before dispatch',
  INTENT_CONFLICT: 'Invocation identity is already bound to different request intent',
  INVOCATION_EXPIRED: 'Retained Request Cell invocation record has expired',
  INVOCATION_FAILED: 'Request Cell invocation failed',
  OUTCOME_AMBIGUOUS: 'Invocation outcome is ambiguous; effects will not be repeated',
  REQUIRE_AUTHENTICATOR: 'RequestCellHttpAdapter requires authenticateRequest',
  REQUIRE_DISPATCHER: 'RequestCellHttpAdapter requires ServiceDispatcher',
  REQUIRE_RESOLVER: 'RequestCellHttpAdapter requires RequestBindingRouteResolver',
  SHUTTING_DOWN: 'Request Cell ingress is shutting down',
});

function buildEnvelopeInvocationPayload(fields) {
  if (!fields.fetchMode) {
    return Object.freeze({
      deadlineMs: fields.deadlineMs,
      id: fields.invocationId,
      intentDigest: fields.intentDigest,
    });
  }
  return Object.freeze({
    deadlineMs: fields.deadlineMs,
    explicitBindingVersionId: fields.explicitBindingVersionId || null,
    id: fields.invocationId,
    intentDigest: fields.intentDigest,
    pinnedBindingVersionId: fields.pinnedBindingVersionId || null,
    retentionWindowMs: fields.retentionWindowMs,
    semanticIntentDigest: fields.semanticIntentDigest || null,
  });
}

function buildEnvelope(fields) {
  return Object.freeze({
    [SERVICE_MESSAGE_FIELD.MESSAGE_ID]:
      `${fields.invocationId}:delivery:${fields.dispatchId}:attempt:${fields.attempt}`,
    [SERVICE_MESSAGE_FIELD.SERVICE_ID]: fields.route.serviceId,
    [SERVICE_MESSAGE_FIELD.SERVICE_TYPE]: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE,
    [SERVICE_MESSAGE_FIELD.OPERATION]: REQUEST_CELL_ROUTE_OPERATION,
    [SERVICE_MESSAGE_FIELD.PAYLOAD]: Object.freeze({
      invocation: buildEnvelopeInvocationPayload(fields),
      request: fields.normalizedRequest,
      route: fields.route,
      type: REQUEST_CELL_ROUTE_MESSAGE_TYPE,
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
  if (error instanceof RequestCellRoutingError) return error;
  if (error instanceof ServicePolicyViolationError) {
    return createRoutingFailure(
      REQUEST_CELL_ROUTE_ERROR_CODE.AUTHORIZATION_FAILED, error.message, {cause: error},
    );
  }
  return createRoutingFailure(
    REQUEST_CELL_ROUTE_ERROR_CODE.HANDLER_FAILED,
    error?.message || REQUEST_CELL_ADAPTER_MESSAGE.DISPATCH_FAILED,
    {cause: error, classification: REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS},
  );
}

function createShutdownFailure(activeRequest = {}) {
  const invoked = activeRequest.dispatchStarted === true;
  return createRoutingFailure(
    REQUEST_CELL_ROUTE_ERROR_CODE.SHUTTING_DOWN,
    REQUEST_CELL_ADAPTER_MESSAGE.SHUTTING_DOWN,
    {
      classification: invoked ?
        REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS :
        REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
      invoked,
    },
  );
}

function createCancelledFailure(activeRequest = {}) {
  const invoked = activeRequest.dispatchStarted === true;
  return createRoutingFailure(
    REQUEST_CELL_ROUTE_ERROR_CODE.CANCELLED,
    REQUEST_CELL_ADAPTER_MESSAGE.CANCELLED,
    {
      classification: invoked ?
        REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS :
        REQUEST_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      httpStatus: HTTP_STATUS_CLIENT_CLOSED_REQUEST,
      invoked,
    },
  );
}

const awaitWithRequestCancellation = createRequestCancellationAwaiter(createShutdownFailure);

function failureFromDelivery(delivery) {
  const outcome = delivery?.invocationOutcome;
  if (!outcome || typeof outcome.code !== 'string') {
    return createRoutingFailure(
      REQUEST_CELL_ROUTE_ERROR_CODE.ACK_ONLY,
      REQUEST_CELL_ADAPTER_MESSAGE.HANDLER_OUTCOME_MISSING,
      {classification: REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS},
    );
  }
  return createRoutingFailure(
    outcome.code,
    outcome.message || REQUEST_CELL_ADAPTER_MESSAGE.INVOCATION_FAILED,
    {
      classification: outcome.classification || REQUEST_CELL_ROUTE_CLASSIFICATION.TERMINAL,
      invoked: outcome.invoked === true,
    },
  );
}

const REQUEST_CELL_INGRESS_KIT = Object.freeze({
  buildEnvelope,
  createOverloadFailure: () => createRoutingFailure(
    REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
    REQUEST_CELL_ADAPTER_MESSAGE.INGRESS_OVERLOADED,
    {classification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
  ),
  createShutdownFailure,
  failureFromDelivery,
  isReplicaExclusionFailure: (failure) =>
    failure?.code === REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE ||
    failure?.code === REQUEST_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE ||
    failure?.code === REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
  mapProcessedDelivery: (delivery) => delivery.componentResponse,
  normalizeDispatchError,
});

function assertAdapterDependencies(options) {
  if (typeof options.authenticateRequest !== 'function') {
    throw new TypeError(REQUEST_CELL_ADAPTER_MESSAGE.REQUIRE_AUTHENTICATOR);
  }
  if (typeof options.routeResolver?.resolve !== 'function') {
    throw new TypeError(REQUEST_CELL_ADAPTER_MESSAGE.REQUIRE_RESOLVER);
  }
  if (typeof options.serviceDispatcher?.dispatch !== 'function') {
    throw new TypeError(REQUEST_CELL_ADAPTER_MESSAGE.REQUIRE_DISPATCHER);
  }
}

function resolvePositiveNumber(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

class RequestCellHttpAdapter extends CellIngressAdapterBase {
  constructor(options = {}) {
    assertAdapterDependencies(options);
    super(options, REQUEST_CELL_INGRESS_KIT);
    this._authenticateRequest = options.authenticateRequest;
    this._cancelRuntimeInvocation =
      typeof options.cancelRuntimeInvocation === 'function' ?
        options.cancelRuntimeInvocation : null;
    this._envelopeMode = options.envelopeMode || null;
    this._maxInputBytes = resolvePositiveNumber(
      options.maxInputBytes, DEFAULT_MAX_REQUEST_INPUT_BYTES,
    );
    this._retentionWindowMs = resolvePositiveNumber(
      options.retentionWindowMs, DEFAULT_INVOCATION_RETENTION_WINDOW_MS,
    );
    this._now = typeof options.now === 'function' ? options.now : Date.now;
    this._localNodeIdProvider = options.localNodeIdProvider || null;
    this._maxKeyedPinEntries =
      Number.isSafeInteger(options.maxKeyedPinEntries) &&
      options.maxKeyedPinEntries > 0 ?
        options.maxKeyedPinEntries :
        DEFAULT_MAX_KEYED_PIN_ENTRIES;
    this._pinnedRevisionsByKeyScope = new Map();
    this._inFlightKeyedWaiters = new Map();
    this._primaryKeyScopeByTenantKey = new Map();
  }

  _resolveLocalNodeId() {
    const configured = this._localNodeIdProvider?.();
    return typeof configured === 'string' && configured.length > 0 ?
      configured : null;
  }

  _resolvePreferredHostOpt() {
    const localNodeId = this._resolveLocalNodeId();
    return localNodeId ? {preferredHostNodeId: localNodeId} : {};
  }

  _normalizeRequestForRoute(request, method, path, route) {
    const fetchMode =
      this._envelopeMode === FETCH_ENVELOPE_MODE || isFetchMountRoute(route);
    const normalizedRequest = fetchMode ?
      normalizeFetchHttpRequest(request, method, path, route, this._maxInputBytes) :
      normalizeHttpRequest(request, method, path);
    const requestDigest = createRequestDigest(normalizedRequest);
    const intentPath = fetchMode ? normalizedRequest.url : path;
    const semanticIntentDigest = createSemanticInvocationIntentDigest({
      method, path: intentPath, requestDigest, tenantId: route.tenantId,
    });
    return {fetchMode, intentPath, normalizedRequest, requestDigest, semanticIntentDigest};
  }

  _resolveScopedInvocationId(securityContext, rawKey, bindingScope, baseInvocationId = null) {
    return resolveScopedInvocationIdBounded({
      baseInvocationId,
      bindingScope,
      inFlightKeyedWaiters: this._inFlightKeyedWaiters,
      maxEntries: this._maxKeyedPinEntries,
      pinnedRevisionsByKeyScope: this._pinnedRevisionsByKeyScope,
      primaryKeyScopeByTenantKey: this._primaryKeyScopeByTenantKey,
      rawKey,
      securityContext,
    });
  }

  _resolvePinnedRoute(request, method, path, securityContext, invocationId,
    initialRoute, pinned, excludeReplicaIds = null, preferredHostOpt = {}) {
    if (!pinned || initialRoute.bindingVersionId === pinned.bindingVersionId) {
      return initialRoute;
    }
    try {
      return this._routeResolver.resolve({
        bindingVersionId: pinned.bindingVersionId,
        ...(excludeReplicaIds?.size ? {excludeReplicaIds} : {}),
        ...preferredHostOpt,
        headers: request.headers, invocationId, method, path,
        securityContext, url: request.url,
      });
    } catch {
      return initialRoute;
    }
  }

  _validateOrRecordPinnedKey(keyScope, route, semanticIntentDigest,
    explicitBindingVersionId, invocationId, tenantId) {
    return validateOrRecordPinnedKeyBounded({
      explicitBindingVersionId,
      inFlightKeyedWaiters: this._inFlightKeyedWaiters,
      invocationId,
      keyScope,
      maxEntries: this._maxKeyedPinEntries,
      messages: REQUEST_CELL_ADAPTER_MESSAGE,
      nowMs: this._now(),
      pinnedRevisionsByKeyScope: this._pinnedRevisionsByKeyScope,
      retentionWindowMs: this._retentionWindowMs,
      route,
      semanticIntentDigest,
      tenantId,
    });
  }

  _prepareAttemptContext(request, method, path, securityContext, rawKey,
    excludeReplicaIds = null) {
    const excludeOpt = excludeReplicaIds?.size ? {excludeReplicaIds} : {};
    const preferredHostOpt = this._resolvePreferredHostOpt();
    const baseInvocationId = createInvocationIdentity(securityContext.tenantId, rawKey);
    const probeRoute = this._routeResolver.resolve({
      ...excludeOpt, ...preferredHostOpt,
      headers: request.headers, invocationId: baseInvocationId,
      method, path, securityContext, url: request.url,
    });
    const bindingScope = probeRoute.bindingId || probeRoute.serviceId;
    const {invocationId: scopedInvocationId, keyScope, tenantKey} =
      this._resolveScopedInvocationId(securityContext, rawKey, bindingScope, baseInvocationId);
    const existingPin = keyScope ? this._pinnedRevisionsByKeyScope.get(keyScope) : null;
    const invocationId = existingPin ? existingPin.invocationId : scopedInvocationId;
    const initialRoute = invocationId === baseInvocationId ?
      probeRoute :
      this._routeResolver.resolve({
        ...excludeOpt, ...preferredHostOpt,
        headers: request.headers, invocationId,
        method, path, securityContext, url: request.url,
      });
    const route = this._resolvePinnedRoute(
      request, method, path, securityContext, invocationId,
      initialRoute, existingPin, excludeReplicaIds, preferredHostOpt,
    );
    const normalized = this._normalizeRequestForRoute(
      request, method, path, {...route, tenantId: securityContext.tenantId},
    );
    const pinnedRecord = this._validateOrRecordPinnedKey(
      keyScope, route, normalized.semanticIntentDigest,
      request.bindingVersionId, invocationId, securityContext.tenantId,
    );
    const effectiveBindingVersionId =
      pinnedRecord?.bindingVersionId || route.bindingVersionId;
    const intentDigest = createInvocationIntentDigest({
      bindingVersionId: effectiveBindingVersionId, method,
      path: normalized.intentPath, requestDigest: normalized.requestDigest,
      tenantId: securityContext.tenantId,
    });
    return {
      explicitBindingVersionId: request.bindingVersionId || null,
      fetchMode: normalized.fetchMode, intentDigest, invocationId, keyScope,
      normalizedRequest: normalized.normalizedRequest,
      pinnedBindingVersionId: effectiveBindingVersionId, pinnedRecord,
      route, semanticIntentDigest: normalized.semanticIntentDigest, tenantKey,
    };
  }

  _attachWaiterToKeyedEntry(entry, waiterSignal, waiterActiveRequest) {
    if (waiterSignal?.aborted) {
      return Promise.reject(createCancelledFailure(entry.invocationActiveRequest));
    }
    const waiter = {signal: waiterSignal || null};
    entry.waiters.add(waiter);
    const shutdownSignal = waiterActiveRequest?.abortController?.signal;
    return new Promise((resolve, reject) => {
      let finished = false;
      function onShutdownAbort() {
        if (!entry.settled) {
          entry.invocationActiveRequest.abortController.abort(
            createShutdownFailure(entry.invocationActiveRequest),
          );
        }
      }
      const self = this;
      function onAbort() {
        const cancelError = createCancelledFailure(entry.invocationActiveRequest);
        if (finished) return;
        finished = true;
        entry.waiters.delete(waiter);
        waiterSignal?.removeEventListener(ABORT_EVENT, onAbort);
        shutdownSignal?.removeEventListener(ABORT_EVENT, onShutdownAbort);
        if (entry.waiters.size === 0 && !entry.settled) {
          self._abortKeyedEntry(entry, cancelError);
        }
        reject(cancelError);
      }
      const settle = (fn, arg) => {
        if (finished) return;
        finished = true;
        entry.waiters.delete(waiter);
        waiterSignal?.removeEventListener(ABORT_EVENT, onAbort);
        shutdownSignal?.removeEventListener(ABORT_EVENT, onShutdownAbort);
        fn(arg);
      };
      waiterSignal?.addEventListener(ABORT_EVENT, onAbort, {once: true});
      shutdownSignal?.addEventListener(ABORT_EVENT, onShutdownAbort, {once: true});
      entry.promise.then((v) => settle(resolve, v), (e) => settle(reject, e));
    });
  }

  _abortKeyedEntry(entry, cancelError) {
    if (entry.settled) return;
    if (entry.invocationActiveRequest.dispatchStarted && entry.pinnedRecord) {
      entry.pinnedRecord.uncertainOutcome = true;
    }
    this._cancelRuntimeInvocation?.(entry.tenantId, entry.invocationId);
    entry.invocationActiveRequest.abortController.abort(cancelError);
  }

  cancelInvocation(options = {}) {
    for (const [keyScope, entry] of this._inFlightKeyedWaiters.entries()) {
      const matchesKey = options.invocationId === entry.invocationId ||
        (typeof options.idempotencyKey === 'string' &&
          keyScope.endsWith(`${KEY_SCOPE_DELIMITER}${options.idempotencyKey}`));
      const matchesTenant = !options.tenantId || options.tenantId === entry.tenantId;
      if (matchesKey && matchesTenant && !entry.settled) {
        this._abortKeyedEntry(entry, createCancelledFailure(entry.invocationActiveRequest));
        return true;
      }
    }
    return false;
  }

  _executeSingleAttemptLoop(request, method, path, securityContext, rawKey,
    deadlineMs, dispatchId, executionActiveRequest, initialPrepared = null) {
    const attemptOptions = {
      deadlineMs,
      onPreExecutionRetry: () => {
        executionActiveRequest.dispatchStarted = false;
      },
      signal: executionActiveRequest.abortController.signal,
    };
    const ingressNodeId = this._resolveLocalNodeId();
    return this._attemptOwner.run(async (attempt, attemptContext) => {
      this._assertOpen(executionActiveRequest);
      if (this._now() >= deadlineMs) {
        throw createRoutingFailure(
          REQUEST_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
          REQUEST_CELL_ADAPTER_MESSAGE.DEADLINE_EXPIRED,
        );
      }
      const prepared =
        attempt === 1 &&
        initialPrepared !== null &&
        attemptContext.excludeReplicaIds.size === 0 ?
          initialPrepared :
          this._prepareAttemptContext(
            request, method, path, securityContext, rawKey,
            attemptContext.excludeReplicaIds,
          );
      return this._dispatchAttempt({
        activeRequest: executionActiveRequest, attempt, attemptContext,
        deadlineMs, dispatchId,
        explicitBindingVersionId: prepared.explicitBindingVersionId,
        fetchMode: prepared.fetchMode,
        ingressNodeId,
        intentDigest: prepared.intentDigest, invocationId: prepared.invocationId,
        normalizedRequest: prepared.normalizedRequest,
        pinnedBindingVersionId: prepared.pinnedBindingVersionId,
        retentionWindowMs: this._retentionWindowMs,
        route: prepared.route, securityContext,
        semanticIntentDigest: prepared.semanticIntentDigest,
        traceId: request.id || prepared.invocationId,
      });
    }, attemptOptions);
  }

  _invokeKeyedWithWaiters(request, method, path, securityContext, rawKey,
    deadlineMs, dispatchId, waiterActiveRequest) {
    const initialPrepared = this._prepareAttemptContext(
      request, method, path, securityContext, rawKey,
    );
    const {keyScope} = initialPrepared;
    const existing = this._inFlightKeyedWaiters.get(keyScope);
    if (existing) {
      return this._attachWaiterToKeyedEntry(existing, request.signal, waiterActiveRequest);
    }
    const invocationActiveRequest = createActiveRequest();
    const entry = {
      invocationActiveRequest, invocationId: initialPrepared.invocationId,
      keyScope, pinnedRecord: initialPrepared.pinnedRecord, promise: null,
      semanticIntentDigest: initialPrepared.semanticIntentDigest,
      settled: false, tenantId: securityContext.tenantId,
      tenantKey: initialPrepared.tenantKey, waiters: new Set(),
    };
    entry.promise = this._executeSingleAttemptLoop(
      request, method, path, securityContext, rawKey,
      deadlineMs, dispatchId, invocationActiveRequest, initialPrepared,
    ).finally(() => {
      entry.settled = true;
      if (this._inFlightKeyedWaiters.get(keyScope) === entry) {
        this._inFlightKeyedWaiters.delete(keyScope);
      }
      trimKeyedPinMapsToCap(
        this._pinnedRevisionsByKeyScope,
        this._primaryKeyScopeByTenantKey,
        this._inFlightKeyedWaiters,
        this._maxKeyedPinEntries,
      );
      invocationActiveRequest.resolveSettled();
    });
    this._inFlightKeyedWaiters.set(keyScope, entry);
    return this._attachWaiterToKeyedEntry(entry, request.signal, waiterActiveRequest);
  }

  async invoke(request) {
    if (this._shuttingDown) throw createShutdownFailure();
    const activeRequest = createActiveRequest();
    this._activeRequests.add(activeRequest);
    const onRequestSignalAbort = () => {
      activeRequest.abortController.abort(createCancelledFailure(activeRequest));
    };
    try {
      this._assertOpen(activeRequest);
      rejectAuthorityHeaders(request.headers);
      const securityContext = freezeSecurityContext(
        await awaitWithRequestCancellation(this._authenticateRequest(request), activeRequest),
      );
      const method = String(request.method || '').toUpperCase();
      const path = requestPath(request);
      const rawKey = request.headers?.[IDEMPOTENCY_HEADER];
      const deadlineMs = this._now() + this._deadlineMs;
      const dispatchId = randomUUID();
      let response;
      if (typeof rawKey === 'string' && rawKey.length > 0) {
        response = await this._invokeKeyedWithWaiters(
          request, method, path, securityContext, rawKey,
          deadlineMs, dispatchId, activeRequest,
        );
      } else {
        if (request.signal?.aborted) throw createCancelledFailure(activeRequest);
        request.signal?.addEventListener(ABORT_EVENT, onRequestSignalAbort, {once: true});
        response = await this._executeSingleAttemptLoop(
          request, method, path, securityContext, rawKey,
          deadlineMs, dispatchId, activeRequest,
        );
      }
      return applyResponseMethodAndStatusRules(response, method);
    } finally {
      request.signal?.removeEventListener(ABORT_EVENT, onRequestSignalAbort);
      this._activeRequests.delete(activeRequest);
      activeRequest.resolveSettled();
    }
  }

  async handle(request, reply) {
    try {
      const response = await this.invoke(request);
      applyResponseHeadersToReply(response.headers, reply);
      reply.code(response.status);
      return selectReplyBodyPayload(response);
    } catch (error) {
      const failure = normalizeDispatchError(error);
      reply.code(failure.httpStatus);
      reply.header(RESPONSE_CONTENT_TYPE, JSON_CONTENT_TYPE);
      return {
        classification: failure.classification, code: failure.code,
        error: failure.message, invoked: failure.invoked,
      };
    }
  }
}

export {
  RequestCellHttpAdapter,
};
