/**
 * Call-cell invocation retry authority, abortable waiting, deadline/cancellation
 * guards, and bounded invocation parameter fence helpers.
 *
 * Every retry decision is grounded in the canonical `callFailureProvesNoExecution`
 * predicate: partition-fence TARGET_STALE never retries mid-slot (the outer
 * invocation must re-plan all shards cleanly on a coherent topology epoch), and
 * any execution evidence, ambiguity, terminal failure, or abort signal refuses
 * immediately with zero retry.
 */

import {TRANSPORT_EVENT} from '../constants/transport.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  CALL_CELL_ROUTE_CLASSIFICATION,
  CALL_CELL_ROUTE_ERROR_CODE,
  CallCellRoutingError,
  callFailureProvesNoExecution,
  createCallRoutingFailure,
  createCallSlotInvocationId,
} from './call-cell-routing-contract.js';

const RETRY_POLICY_MESSAGE = Object.freeze({
  DEADLINE_EXPIRED: 'Call Cell invocation deadline expired before dispatch',
  INVALID_ACTIVATION_LEASE_EXPIRY:
    'Call activation lease owner returned a missing or non-finite leaseExpiresAt',
  INVOCATION_ABORTED: 'Call Cell invocation cancelled before dispatch',
});
const DEFAULT_PARAMETER_FENCE_MAX_ENTRIES = 4096;
const DEFAULT_PARAMETER_FENCE_RETENTION_MS = 60000;
const RUN_EXPORT = 'run';
const CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT = Object.freeze({
  MAX_RETRIES: 5,
  RETRY_INTERVAL_MS: 250,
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

function buildShardDispatchPayload(request, defaultCallCell, executionEvidence) {
  const hostTopology = request.shard.hostTopology;
  return {
    argumentsJson: request.argumentsJson,
    bindingVersionId: request.resolution.bindingVersionId,
    callCell: request.callCell || defaultCallCell,
    callerServiceId: request.callerServiceId,
    canRetry: () => !executionEvidence?.started && !executionEvidence?.failed,
    deadlineMs: request.deadlineMs,
    exportName: RUN_EXPORT,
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

async function publishAndRecordActivationLease(
  request, hostNodeId, loopState, deps,
) {
  const publishedLease = await deps.activationLeases.publishActivationLease(
    request.resolution.serviceId, hostNodeId,
  );
  const nowAfterPublishMs = deps.now();
  loopState.publishedActivationLease = true;
  loopState.nextLeaseRefreshAtMs = resolveNextLeaseRefreshAtMs(
    publishedLease, nowAfterPublishMs,
  );
  if (loopState.telemetry) {
    loopState.telemetry.activationLeasesPublished += 1;
  }
}

async function waitActivationLeaseOrThrow(error, request, loopState, deps) {
  const hostNodeId = request.shard.hostTopology?.hostNodeId;
  const nowMs = deps.now();
  const deadlineExceeded =
    nowMs + deps.activationRetryIntervalMs > loopState.activationDeadline;
  if (!loopState.publishedActivationLease ||
      (!deadlineExceeded && nowMs >= loopState.nextLeaseRefreshAtMs)) {
    await publishAndRecordActivationLease(
      request, hostNodeId, loopState, deps,
    );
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
    throw error;
  }
  await sleepAbortable(deps.activationRetryIntervalMs, request.signal);
}

async function handleShardDispatchFailure(
  error, request, loopState, executionEvidence, deps,
) {
  const retryMs = CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT.RETRY_INTERVAL_MS;
  if (canRetryPreExecutionRouteUnavailable(error, {
    activationDeadline: loopState.activationDeadline,
    executionEvidence,
    maxRetries: CALL_INVOKER_TOPOLOGY_RETRY_DEFAULT.MAX_RETRIES,
    now: deps.now,
    retryCount: loopState.routeRetries,
    retryIntervalMs: retryMs,
    signal: request.signal,
  })) {
    loopState.routeRetries += 1;
    await sleepAbortable(retryMs, request.signal);
    if (executionEvidence?.started || executionEvidence?.failed) throw error;
    assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
    return;
  }
  if (canRetryHostCellActivation(error, {
    activationLeases: deps.activationLeases,
    executionEvidence,
    hostNodeId: request.shard.hostTopology?.hostNodeId,
    pageIndex: request.pageRequest?.pageIndex,
    signal: request.signal,
  })) {
    await waitActivationLeaseOrThrow(error, request, loopState, deps);
    if (executionEvidence?.failed) throw error;
    assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
    return;
  }
  throw error;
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
    nextLeaseRefreshAtMs: Number.NEGATIVE_INFINITY,
    publishedActivationLease: false,
    routeRetries: 0,
    startedAtMs,
    telemetry,
  };
  const payload = buildShardDispatchPayload(
    request, deps.callCellBudgets, executionEvidence,
  );
  for (;;) {
    assertNotExpiredOrAborted(request.deadlineMs, request.signal, deps.now);
    try {
      const delivery = await deps.statementAdapter.invoke(payload);
      if (telemetry && !loopState.publishedActivationLease) {
        telemetry.readyCellHits += 1;
      }
      return delivery;
    } catch (error) {
      await handleShardDispatchFailure(
        error, request, loopState, executionEvidence, deps,
      );
    }
  }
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
  planInvocationShardsWithRetry,
};
