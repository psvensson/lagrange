/**
 * Call-cell invocation retry authority, abortable waiting, deadline/cancellation
 * guards, and bounded invocation parameter fence helpers.
 *
 * Every retry decision is grounded in the canonical `callFailureProvesNoExecution`
 * predicate: partition-fence TARGET_STALE never retries the same fence mid-slot
 * (leader-only moves at equal routing epoch perform at most one bounded outer
 * per-slot re-plan from the dispatcher's own canonical view, while epoch or
 * state moves stop immediately with a typed refusal), and any execution
 * evidence, ambiguity, terminal failure, or abort signal refuses immediately
 * with zero retry.
 */

import {TRANSPORT_EVENT} from '../constants/transport.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  collectActiveHostReplicaIds,
  waitForActivationRetryOrServiceWake,
} from './call-activation-cdc-wake.js';
import {
  encodeCanonicalGroupKey,
  encodeCanonicalPartialValue,
} from './call-canonical-partial-codec.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CALL_CELL_STALE_KIND,
  CallCellRoutingError,
  callFailureProvesNoExecution,
  createCallReduceInvocationId,
  createCallRoutingFailure,
  createCallSlotInvocationId,
  normalizeCallComponentResult,
} from './call-cell-routing-contract.js';
import {
  tryReplanPartitionFenceShard,
} from './call-invoker-partition-fence-replan.js';

const RETRY_POLICY_MESSAGE = Object.freeze({
  DEADLINE_EXPIRED: 'Call Cell invocation deadline expired before dispatch',
  INVALID_ACTIVATION_LEASE_EXPIRY:
    'Call activation lease owner returned a missing or non-finite leaseExpiresAt',
  INVOCATION_ABORTED: 'Call Cell invocation cancelled before dispatch',
  REDUCE_LEASE_HOLDER_MOVED:
    'Call Cell reduce executed on a replica that does not hold the ' +
    'reduce lease',
});
const RETRY_POLICY_LOG = Object.freeze({
  ACTIVATION_LEASE_RENEWAL_FAILED:
    'call-cell activation lease half-life renewal failed (will retry on ' +
    'next healthy shard hit)',
});
const DEFAULT_PARAMETER_FENCE_MAX_ENTRIES = 4096;
const DEFAULT_PARAMETER_FENCE_RETENTION_MS = 60000;
const RUN_EXPORT = 'run';
const REDUCE_EXPORT = 'reduce';
const CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT = Object.freeze({
  MAX_RETRIES: 5,
  RETRY_INTERVAL_MS: 250,
});
const CALL_INVOKER_REPLICA_STALE_RETRY_DEFAULT = Object.freeze({
  MAX_RETRIES: 10,
  RETRY_INTERVAL_MS: 50,
});
const CALL_INVOKER_REDUCE_FAILOVER_DEFAULT = Object.freeze({
  ALL_EXCLUDED_DELAY_MS: 60,
  MAX_ATTEMPTS: 3,
});
const ACTIVATION_WAIT = Object.freeze({
  wait: 'CALL_INVOKER_ACTIVATION_DEFAULT.WAIT_MS',
  awaited: 'ready Call Cell on the shard host after an activation lease',
});

function createAbortOrDeadlineError(signal) {
  const reason = signal?.reason;
  if (reason instanceof CallCellRoutingError) {
    return reason;
  }
  const message = reason instanceof Error ?
    reason.message :
    RETRY_POLICY_MESSAGE.INVOCATION_ABORTED;
  return createCallRoutingFailure(
    CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
    message,
    {cause: reason instanceof Error ? reason : undefined},
  );
}

function assertNotExpiredOrAborted(deadlineMs, signal, now = Date.now) {
  if (signal?.aborted) {
    throw createAbortOrDeadlineError(signal);
  }
  if (Number.isFinite(deadlineMs) && now() >= deadlineMs) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
      RETRY_POLICY_MESSAGE.DEADLINE_EXPIRED,
    );
  }
}

function sleepAbortable(delayMs, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortOrDeadlineError(signal));
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer !== null) clearTimeout(timer);
      reject(createAbortOrDeadlineError(signal));
    };
    timer = setTimeout(() => {
      signal?.removeEventListener?.(TRANSPORT_EVENT.ABORT, onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener?.(TRANSPORT_EVENT.ABORT, onAbort, {once: true});
  });
}

function isShardFailurePreExecutionRetryable(error, executionEvidence, signal) {
  return callFailureProvesNoExecution(error) === true &&
    error.classification === CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE &&
    !executionEvidence?.failed &&
    !signal?.aborted;
}

function isRetryablePreExecutionFailure(error, executionEvidence, signal) {
  return isShardFailurePreExecutionRetryable(error, executionEvidence, signal) &&
    !executionEvidence?.started;
}

function canRetryPreExecutionRouteUnavailable(error, context) {
  if (error?.code !== CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE) {
    return false;
  }
  if (!isRetryablePreExecutionFailure(
    error, context.executionEvidence, context.signal,
  )) {
    return false;
  }
  const nowMs = context.now ? context.now() : Date.now();
  return context.retryCount < context.maxRetries &&
    nowMs + context.retryIntervalMs <= context.activationDeadline;
}

// Demand-driven host-Cell activation (`HOST_CELL_UNAVAILABLE`) retries this
// cold shard host independently of sibling shards that already ran on other
// nodes: `callFailureProvesNoExecution(error)` proves this shard never entered
// its component, and retrying this shard never re-executes sibling shards.
// Mid-shard paged turns (`pageIndex > 0`) and invocations where a concurrent
// sibling shard has already failed (`executionEvidence.failed`) refuse
// activation immediately so a pinned reduce lease or doomed invocation never
// waits or launches fresh guest work.
function canRetryHostCellActivation(error, context) {
  if (error?.code !== CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE) {
    return false;
  }
  if (Number.isInteger(context.pageIndex) && context.pageIndex > 0) {
    return false;
  }
  if (!isShardFailurePreExecutionRetryable(
    error, context.executionEvidence, context.signal,
  )) {
    return false;
  }
  return Boolean(context.activationLeases) && Boolean(context.hostNodeId);
}

// Replica-stale pre-execution refusal (`TARGET_STALE` with explicit
// `staleKind === REPLICA`, never partition-fence or untagged `TARGET_STALE`):
// a CDC-lagged REMOVING replica on the shard host refused before component
// entry. Re-resolving after a short bounded backoff lets CDC deliver REMOVING
// so the next attempt transitions cleanly into `HOST_CELL_UNAVAILABLE` ->
// activation lease -> fresh replica, independently of sibling shards that
// already ran.
function canRetryHostCellReplicaStale(error, context) {
  if (error?.code !== CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE ||
      error?.staleKind !== CALL_CELL_STALE_KIND.REPLICA) {
    return false;
  }
  if (Number.isInteger(context.pageIndex) && context.pageIndex > 0) {
    return false;
  }
  if (!isShardFailurePreExecutionRetryable(
    error, context.executionEvidence, context.signal,
  )) {
    return false;
  }
  if (!context.hostNodeId) {
    return false;
  }
  const nowMs = context.now ? context.now() : Date.now();
  return context.retryCount < context.maxRetries &&
    nowMs + context.retryIntervalMs <= context.activationDeadline;
}

function pruneBoundedFenceEntries(entries, maxEntries, nowMs) {
  if (entries.size < maxEntries) return;
  for (const [key, record] of entries.entries()) {
    if (record.activeCount <= 0 && record.expiresAtMs <= nowMs) {
      entries.delete(key);
    }
  }
  if (entries.size < maxEntries) return;
  for (const [key, record] of entries.entries()) {
    if (record.activeCount <= 0) {
      entries.delete(key);
      if (entries.size < maxEntries) return;
    }
  }
}

function createBoundedParameterFence({
  maxEntries = DEFAULT_PARAMETER_FENCE_MAX_ENTRIES,
  nowProvider = Date.now,
  retentionMs = DEFAULT_PARAMETER_FENCE_RETENTION_MS,
} = {}) {
  const entries = new Map();

  function acquire(key, current, isEqual, createConflictError) {
    const nowMs = nowProvider();
    const existing = entries.get(key);
    if (existing) {
      if (!isEqual(existing.value, current)) {
        throw createConflictError();
      }
      existing.activeCount += 1;
      existing.expiresAtMs = nowMs + retentionMs;
      return () => release(key);
    }
    pruneBoundedFenceEntries(entries, maxEntries, nowMs);
    entries.set(key, {
      activeCount: 1,
      expiresAtMs: nowMs + retentionMs,
      value: Object.freeze(current),
    });
    return () => release(key);
  }

  function release(key) {
    const record = entries.get(key);
    if (!record) return;
    record.activeCount = Math.max(0, record.activeCount - 1);
    record.expiresAtMs = nowProvider() + retentionMs;
  }

  function size() {
    return entries.size;
  }

  return Object.freeze({acquire, release, size});
}

function buildShardDispatchPayload(
  request, defaultCallCell, executionEvidence, excludedReplicaIds = null,
) {
  const hostTopology = request.shard.hostTopology;
  return {
    argumentsJson: request.argumentsJson,
    bindingVersionId: request.resolution.bindingVersionId,
    callCell: request.callCell || defaultCallCell,
    callerServiceId: request.callerServiceId,
    canRetry: () => !executionEvidence?.started && !executionEvidence?.failed,
    deadlineMs: request.deadlineMs,
    ...(excludedReplicaIds && excludedReplicaIds.size > 0 ?
      {excludeReplicaIds: new Set(excludedReplicaIds.keys())} : {}),
    exportName: RUN_EXPORT,
    ...(request.fusedReduce !== undefined ? {fusedReduce: request.fusedReduce} : {}),
    hostNodeId: hostTopology?.hostNodeId,
    invocationId: createCallSlotInvocationId(request.invocationId, request.slotId),
    name: request.name,
    ...(request.pageRequest !== undefined ? {pageRequest: request.pageRequest} : {}),
    ...(request.parametersDigest !== null && request.parametersDigest !== undefined ?
      {parameters: request.parameters, parametersDigest: request.parametersDigest} : {}),
    partitionFence: hostTopology,
    partitionId: request.shard.partitionId,
    securityContext: request.securityContext,
    ...(request.signal ? {signal: request.signal} : {}),
    slotId: request.slotId,
  };
}

function resolveNextLeaseRefreshAtMs(lease, nowMs) {
  const leaseExpiresAt = lease?.leaseExpiresAt;
  if (typeof leaseExpiresAt !== 'number' || !Number.isFinite(leaseExpiresAt)) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE,
      RETRY_POLICY_MESSAGE.INVALID_ACTIVATION_LEASE_EXPIRY,
      {
        classification: CALL_CELL_ROUTE_CLASSIFICATION.TERMINAL,
        invoked: false,
      },
    );
  }
  const remainingMs = leaseExpiresAt - nowMs;
  if (remainingMs <= 0) {
    return nowMs;
  }
  return nowMs + Math.max(1, Math.floor(remainingMs / 2));
}

async function publishAndRecordActivationLease(request, hostNodeId, loopState, deps) {
  const publishedLease = await deps.activationLeases.publishActivationLease(
    request.resolution.serviceId, hostNodeId,
  );
  loopState.publishedActivationLease = true;
  loopState.nextLeaseRefreshAtMs = resolveNextLeaseRefreshAtMs(publishedLease, deps.now());
  if (loopState.telemetry) loopState.telemetry.activationLeasesPublished += 1;
}

function resolveExhaustedHostUnavailableError(error, loopState, executionEvidence) {
  const causedByStaleExclusion =
    error?.code === CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE &&
    loopState.excludedReplicaErrors.size > 0 &&
    !executionEvidence?.started && !executionEvidence?.failed;
  if (!causedByStaleExclusion) return error;
  let lastStaleError = error;
  for (const staleError of loopState.excludedReplicaErrors.values()) {
    lastStaleError = staleError;
  }
  return lastStaleError;
}

async function waitActivationLeaseOrThrow(error, request, loopState, executionEvidence, deps) {
  const hostNodeId = request.shard.hostTopology?.hostNodeId;
  const serviceId = request.resolution?.serviceId;
  const systemTableCache = deps.routeResolver?.getSystemTableCache?.() ?? null;
  const priorActiveIds = collectActiveHostReplicaIds(systemTableCache, serviceId, hostNodeId);
  for (const staleId of loopState.excludedReplicaErrors.keys()) priorActiveIds.add(staleId);
  const nowMs = deps.now();
  const deadlineExceeded = nowMs + deps.activationRetryIntervalMs > loopState.activationDeadline;
  if (!loopState.publishedActivationLease ||
      (!deadlineExceeded && nowMs >= loopState.nextLeaseRefreshAtMs)) {
    await publishAndRecordActivationLease(request, hostNodeId, loopState, deps);
  }
  if (deps.now() + deps.activationRetryIntervalMs > loopState.activationDeadline) {
    reportWaitBoundSpent(deps.logger, {
      ...ACTIVATION_WAIT,
      boundMs: loopState.activationDeadline - loopState.startedAtMs,
      startedAtMs: loopState.startedAtMs,
      lastObserved: {
        lastErrorCode: error.code,
        publishedActivationLease: true,
      },
      scope: () => ({
        hostNodeId,
        invocationId: request.invocationId,
        partitionId: request.shard.partitionId,
      }),
    });
    throw resolveExhaustedHostUnavailableError(error, loopState, executionEvidence);
  }
  await waitForActivationRetryOrServiceWake(deps.activationRetryIntervalMs, {
    createAbortOrDeadlineError, hostNodeId, priorActiveIds, serviceId,
    signal: request.signal, sleepAbortable, systemTableCache,
  });
}

async function tryRetryRouteUnavailableShard(
  error, request, loopState, executionEvidence, deps,
) {
  const retryMs = CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT.RETRY_INTERVAL_MS;
  if (!canRetryPreExecutionRouteUnavailable(error, {
    activationDeadline: loopState.activationDeadline,
    executionEvidence,
    maxRetries: CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT.MAX_RETRIES,
    now: deps.now,
    retryCount: loopState.routeRetries,
    retryIntervalMs: retryMs,
    signal: request.signal,
  })) {
    return false;
  }
  loopState.routeRetries += 1;
  await sleepAbortable(retryMs, request.signal);
  if (executionEvidence?.started || executionEvidence?.failed) throw error;
  assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
  return true;
}

async function tryRetryReplicaStaleShard(
  error, request, loopState, executionEvidence, deps,
) {
  const staleRetryMs = CALL_INVOKER_REPLICA_STALE_RETRY_DEFAULT.RETRY_INTERVAL_MS;
  if (!canRetryHostCellReplicaStale(error, {
    activationDeadline: loopState.activationDeadline,
    executionEvidence,
    hostNodeId: request.shard.hostTopology?.hostNodeId,
    maxRetries: CALL_INVOKER_REPLICA_STALE_RETRY_DEFAULT.MAX_RETRIES,
    now: deps.now,
    pageIndex: request.pageRequest?.pageIndex,
    retryCount: loopState.replicaStaleRetries,
    retryIntervalMs: staleRetryMs,
    signal: request.signal,
  })) {
    return false;
  }
  loopState.replicaStaleRetries += 1;
  await sleepAbortable(staleRetryMs, request.signal);
  if (executionEvidence?.failed) throw error;
  assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
  return true;
}

const PARTITION_FENCE_REPLAN_POLICY = Object.freeze({
  assertNotExpiredOrAborted,
  isShardFailurePreExecutionRetryable,
  maxWaits: CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT.MAX_RETRIES,
  retryIntervalMs: CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT.RETRY_INTERVAL_MS,
  sleepAbortable,
});

function extractExcludableStaleReplicaId(error, excludedReplicaIds) {
  const isReplicaStale = error?.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
    error?.staleKind === CALL_CELL_STALE_KIND.REPLICA;
  const staleId = error?.staleReplicaId;
  if (!isReplicaStale || typeof staleId !== 'string' || staleId.length === 0 ||
      excludedReplicaIds.has(staleId)) {
    return null;
  }
  return staleId;
}

function canExcludeStaleReplicaOnShard(error, request, loopState, executionEvidence, deps) {
  const pageIndex = request.pageRequest?.pageIndex;
  const isMidPage = Number.isInteger(pageIndex) && pageIndex > 0;
  return !isMidPage &&
    Boolean(request.shard.hostTopology?.hostNodeId) &&
    isShardFailurePreExecutionRetryable(error, executionEvidence, request.signal) &&
    deps.now() < loopState.activationDeadline;
}

function tryExcludeStaleReplicaShard(error, request, loopState, executionEvidence, deps) {
  const staleId = extractExcludableStaleReplicaId(error, loopState.excludedReplicaErrors);
  const canExclude = staleId !== null &&
    canExcludeStaleReplicaOnShard(error, request, loopState, executionEvidence, deps);
  if (!canExclude) return false;
  loopState.excludedReplicaErrors.set(staleId, error);
  assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
  return true;
}

async function handleShardDispatchFailure(error, request, loopState, executionEvidence, deps) {
  if (await tryRetryRouteUnavailableShard(error, request, loopState, executionEvidence, deps)) {
    return false;
  }
  if (tryExcludeStaleReplicaShard(error, request, loopState, executionEvidence, deps)) {
    return true;
  }
  if (await tryRetryReplicaStaleShard(error, request, loopState, executionEvidence, deps)) {
    return false;
  }
  if (await tryReplanPartitionFenceShard(
    error, request, loopState, executionEvidence, deps, PARTITION_FENCE_REPLAN_POLICY,
  )) {
    loopState.excludedReplicaErrors.clear();
    return true;
  }
  if (canRetryHostCellActivation(error, {
    activationLeases: deps.activationLeases,
    executionEvidence,
    hostNodeId: request.shard.hostTopology?.hostNodeId,
    pageIndex: request.pageRequest?.pageIndex,
    signal: request.signal,
  })) {
    await waitActivationLeaseOrThrow(error, request, loopState, executionEvidence, deps);
    if (executionEvidence?.failed) throw error;
    assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
    return false;
  }
  throw resolveExhaustedHostUnavailableError(error, loopState, executionEvidence);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function logActivationLeaseRenewalFailure(deps, serviceId, hostNodeId, error) {
  deps.logger?.debug?.(RETRY_POLICY_LOG.ACTIVATION_LEASE_RENEWAL_FAILED, {
    hostNodeId,
    message: error?.message,
    serviceId,
  });
}

function renewActivationLeaseOnHealthyHit(request, loopState, deps) {
  const leaseOwner = deps.activationLeases;
  if (loopState.publishedActivationLease ||
      !leaseOwner?.renewActivationLeaseIfApproachingExpiry) {
    return;
  }
  const serviceId = request.resolution?.serviceId;
  const hostNodeId = request.shard?.hostTopology?.hostNodeId;
  if (!isNonEmptyString(serviceId) || !isNonEmptyString(hostNodeId)) {
    return;
  }
  const systemTableCache = deps.routeResolver?.getSystemTableCache?.() ?? null;
  Promise.resolve(
    leaseOwner.renewActivationLeaseIfApproachingExpiry(
      serviceId,
      hostNodeId,
      {systemTableCache},
    ),
  ).catch((renewalError) => {
    logActivationLeaseRenewalFailure(deps, serviceId, hostNodeId, renewalError);
  });
}

async function dispatchShardRunWithRetry(
  request, telemetry, executionEvidence, deps,
) {
  const startedAtMs = deps.now();
  const activationDeadline = Math.min(
    startedAtMs + deps.activationWaitMs,
    Number.isFinite(request.deadlineMs) ?
      request.deadlineMs :
      Number.POSITIVE_INFINITY,
  );
  const loopState = {
    activationDeadline,
    excludedReplicaErrors: new Map(),
    nextLeaseRefreshAtMs: Number.NEGATIVE_INFINITY,
    partitionFenceReplans: 0,
    publishedActivationLease: false,
    replicaStaleRetries: 0,
    routeRetries: 0,
    startedAtMs,
    telemetry,
  };
  let payload = buildShardDispatchPayload(
    request, deps.callCellBudgets, executionEvidence, loopState.excludedReplicaErrors,
  );
  for (;;) {
    assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
    try {
      const delivery = await deps.statementAdapter.invoke(payload);
      if (telemetry && !loopState.publishedActivationLease) {
        telemetry.readyCellHits += 1;
      }
      renewActivationLeaseOnHealthyHit(request, loopState, deps);
      return delivery;
    } catch (error) {
      const rebuildPayload = await handleShardDispatchFailure(
        error, request, loopState, executionEvidence, deps,
      );
      if (rebuildPayload) {
        payload = buildShardDispatchPayload(
          request, deps.callCellBudgets, executionEvidence, loopState.excludedReplicaErrors,
        );
      }
    }
  }
}

function isPreExecutionReduceFailoverError(error, signal) {
  if (signal?.aborted) {
    return false;
  }
  const isRetryableCode =
    (error?.code === CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE &&
      error?.staleKind === CALL_CELL_STALE_KIND.REPLICA) ||
    error?.code === CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE;
  return isRetryableCode &&
    callFailureProvesNoExecution(error) === true &&
    error.classification === CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE;
}

async function sleepReduceBackoffOrThrow(
  baseDelayMs, deadlineMs, signal, now, error,
) {
  if (Number.isFinite(deadlineMs)) {
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) {
      throw error;
    }
    await sleepAbortable(Math.min(baseDelayMs, remainingMs), signal);
    return;
  }
  await sleepAbortable(baseDelayMs, signal);
}

async function releaseUnusedReduceLease(
  deps, invocationId, replicaId, reduceLeaseSlotId, coordinationOptions,
) {
  if (!deps.reduceCoordinator.releaseReduceLease) {
    return;
  }
  await deps.reduceCoordinator.releaseReduceLease(
    invocationId,
    replicaId,
    reduceLeaseSlotId,
    ...(coordinationOptions ? [coordinationOptions] : []),
  );
}

function buildReduceDispatchRequest({
  argumentsJson, callerServiceId, deadlineMs, name, normalizedParams,
  partials, preferredHostOption, reduceInvocationId, reduceRoute,
  resolution, securityContext, signal,
}, callCellBudgets) {
  return {
    argumentsJson,
    bindingVersionId: resolution.bindingVersionId,
    callCell: callCellBudgets,
    callerServiceId,
    canRetry: () => false,
    deadlineMs,
    expectedNodeId: reduceRoute.nodeId,
    expectedReplicaId: reduceRoute.replicaId,
    exportName: REDUCE_EXPORT,
    invocationId: reduceInvocationId,
    name,
    ...preferredHostOption,
    ...(normalizedParams.parametersDigest !== null &&
        normalizedParams.parametersDigest !== undefined ?
      {
        parameters: normalizedParams.boundParameters,
        parametersDigest: normalizedParams.parametersDigest,
      } :
      {}),
    partials: partials.map(([groupKey, aggValue]) => [
      encodeCanonicalGroupKey(groupKey),
      encodeCanonicalPartialValue(aggValue),
    ]),
    securityContext,
    ...(signal ? {signal} : {}),
  };
}

async function resolveReduceRouteOrRetry(state, attempt, maxAttempts, backoffMs) {
  const {deps, excludeReplicaIds, params, preferredHostOption, reduceInvocationId} = state;
  try {
    return {
      resolved: true,
      route: deps.routeResolver.resolve({
        bindingVersionId: params.resolution.bindingVersionId,
        callerServiceId: params.callerServiceId,
        ...(excludeReplicaIds.size > 0 ? {excludeReplicaIds} : {}),
        invocationId: reduceInvocationId,
        name: params.name,
        ...preferredHostOption,
        securityContext: params.securityContext,
      }),
    };
  } catch (resolveError) {
    if (attempt < maxAttempts &&
        excludeReplicaIds.size > 0 &&
        isPreExecutionReduceFailoverError(resolveError, params.signal)) {
      await sleepReduceBackoffOrThrow(
        backoffMs, params.deadlineMs, params.signal, deps.now, resolveError,
      );
      excludeReplicaIds.clear();
      return {resolved: false};
    }
    throw resolveError;
  }
}

async function handleReduceDispatchFailure(
  dispatchError, state, reduceRoute, attempt, maxAttempts, backoffMs,
) {
  const {deps, excludeReplicaIds, params} = state;
  if (callFailureProvesNoExecution(dispatchError) === true) {
    await releaseUnusedReduceLease(
      deps, params.invocationId, reduceRoute.replicaId, params.reduceLeaseSlotId,
      params.coordinationOptions,
    );
  }
  if (attempt >= maxAttempts ||
      !isPreExecutionReduceFailoverError(dispatchError, params.signal)) {
    throw dispatchError;
  }
  if (excludeReplicaIds.has(reduceRoute.replicaId)) {
    await sleepReduceBackoffOrThrow(
      backoffMs, params.deadlineMs, params.signal, deps.now, dispatchError,
    );
  } else {
    excludeReplicaIds.add(reduceRoute.replicaId);
  }
}

async function runReduceFailoverAttempt(state, attempt, maxAttempts, backoffMs) {
  const {deps, params, preferredHostOption, reduceInvocationId} = state;
  assertNotExpiredOrAborted(params.deadlineMs, params.signal, deps.now);
  const routeOutcome = await resolveReduceRouteOrRetry(
    state, attempt, maxAttempts, backoffMs,
  );
  if (!routeOutcome.resolved) {
    return runReduceFailoverAttempt(state, attempt + 1, maxAttempts, backoffMs);
  }
  const reduceRoute = routeOutcome.route;
  await deps.reduceCoordinator.acquireReduceLease(
    params.invocationId, reduceRoute.replicaId, params.reduceLeaseSlotId,
    ...(params.coordinationOptions ? [params.coordinationOptions] : []),
  );
  try {
    assertNotExpiredOrAborted(params.deadlineMs, params.signal, deps.now);
  } catch (abortError) {
    await releaseUnusedReduceLease(
      deps, params.invocationId, reduceRoute.replicaId, params.reduceLeaseSlotId,
      params.coordinationOptions,
    );
    throw abortError;
  }
  let reduceDelivery;
  try {
    reduceDelivery = await deps.statementAdapter.invoke(
      buildReduceDispatchRequest(
        {...params, preferredHostOption, reduceInvocationId, reduceRoute},
        deps.callCellBudgets,
      ),
    );
  } catch (dispatchError) {
    await handleReduceDispatchFailure(
      dispatchError, state, reduceRoute, attempt, maxAttempts, backoffMs,
    );
    return runReduceFailoverAttempt(state, attempt + 1, maxAttempts, backoffMs);
  }
  if (reduceDelivery.replicaId !== undefined &&
      reduceDelivery.replicaId !== reduceRoute.replicaId) {
    throw createCallRoutingFailure(
      CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
      RETRY_POLICY_MESSAGE.REDUCE_LEASE_HOLDER_MOVED,
      {classification: CALL_CELL_ROUTE_CLASSIFICATION.RETRYABLE},
    );
  }
  return normalizeCallComponentResult(reduceDelivery.componentResult);
}

async function executeReducePhaseWithFailover(params, deps) {
  const state = {
    deps,
    excludeReplicaIds: new Set(),
    params,
    preferredHostOption: deps.localNodeId ?
      {preferredHostNodeId: deps.localNodeId} :
      {},
    reduceInvocationId: createCallReduceInvocationId(params.invocationId),
  };
  return runReduceFailoverAttempt(
    state,
    1,
    CALL_INVOKER_REDUCE_FAILOVER_DEFAULT.MAX_ATTEMPTS,
    CALL_INVOKER_REDUCE_FAILOVER_DEFAULT.ALL_EXCLUDED_DELAY_MS,
  );
}

async function runShardPlanningAttempt(
  planOnce, request, executionEvidence, deps, retryCount, planDeadline,
) {
  assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
  try {
    return planOnce();
  } catch (error) {
    const retryMs = CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT.RETRY_INTERVAL_MS;
    if (!canRetryPreExecutionRouteUnavailable(error, {
      activationDeadline: planDeadline,
      executionEvidence,
      maxRetries: CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT.MAX_RETRIES,
      now: deps.now,
      retryCount,
      retryIntervalMs: retryMs,
      signal: request.signal,
    })) {
      throw error;
    }
    await sleepAbortable(retryMs, request.signal);
    return runShardPlanningAttempt(
      planOnce, request, executionEvidence, deps, retryCount + 1, planDeadline,
    );
  }
}

async function planInvocationShardsWithRetry(
  planOnce, request, executionEvidence, deps,
) {
  const planDeadline = Number.isFinite(request.deadlineMs) ?
    request.deadlineMs :
    Number.POSITIVE_INFINITY;
  return runShardPlanningAttempt(
    planOnce, request, executionEvidence, deps, 0, planDeadline,
  );
}

export {
  assertNotExpiredOrAborted,
  createBoundedParameterFence,
  dispatchShardRunWithRetry,
  executeReducePhaseWithFailover,
  planInvocationShardsWithRetry,
};
