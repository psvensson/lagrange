/**
 * Request-Cell concurrent child fan-out contract: branch envelope validation,
 * bounded concurrency slot allocation, per-child/group deadline composition,
 * cancellation scope management, and overlapping execution trace assembly
 * for RequestCellCallBridge.
 */

import {
  HOST_CALL_ERROR_CODE,
} from '../runtime/cell-host-call-protocol.js';
import {
  RUNTIME_ACCESS_POLICY_BINDING_PATTERN,
} from '../control-plane/owners/runtime-access-policy-owner.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  normalizeCallArguments,
} from './call-cell-routing-contract.js';

const REQUEST_CALL_BRIDGE_DEFAULT_MAX_CONCURRENT_CALLS = 1;
const REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY = 16;
const REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME = 'lagrange--call--fan-out';
const REQUEST_CALL_BRIDGE_FANOUT_GROUP_INFIX = '#fanout-';
const ABORT_EVENT = 'abort';
const CROSS_HOST_CLOCK_UNCERTAINTY_NOTE =
  'Cross-host monotonic clocks are unsynchronized; producer and receiver ' +
  'timestamps cannot be compared directly without a causal barrier';

const CLOCK_DOMAIN = Object.freeze({
  CROSS_HOST_UNCERTAIN: 'cross-host-uncertain',
  SAME_HOST_MONOTONIC: 'same-host-monotonic',
});

const LIFECYCLE_STATE = Object.freeze({
  CANCELLED: 'cancelled',
  COMPLETED: 'completed',
  FAILED: 'failed',
  ISSUED: 'issued',
  QUEUED: 'queued',
  RUNNING: 'running',
});
const SETTLED_STATUS = Object.freeze({
  FULFILLED: 'fulfilled',
  REJECTED: 'rejected',
});
const TRACE_KEY_FIELD = Object.freeze({
  BRANCH_ID: 'childInvocationId',
  FANOUT_GROUP_ID: 'fanOutGroupId',
});
const CHILD_EXECUTION_TRACE_PROPERTY = '_childExecutionTrace';

const REQUEST_CALL_BRIDGE_TRACE_STATUS = Object.freeze({
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  SUCCEEDED: 'succeeded',
});

const REQUEST_CALL_BRIDGE_MESSAGE = Object.freeze({
  [HOST_CALL_ERROR_CODE.CALL_BRIDGE_UNAVAILABLE]:
    'Binding call refused: the request-call bridge is not fully composed',
  [HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED]:
    'Binding call deadline exhausted',
  [HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS]:
    'Binding call name or arguments are invalid',
  [HOST_CALL_ERROR_CODE.RECURSION_REFUSED]:
    'Binding call refused: nested binding-call depth exhausted',
  [HOST_CALL_ERROR_CODE.REQUEST_CLIENT_CLOSED]:
    'Binding call refused: the request-scoped client is closed',
  [HOST_CALL_ERROR_CODE.TARGET_FAILED]:
    'Binding call target failed',
  [HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED]:
    'Binding call target is not declared by the caller outbound-call ' +
    'policy',
  [HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE]:
    'Binding call target is not an invocable call Binding',
  [HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN]:
    'Binding call target outcome is uncertain',
  [HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE]:
    'Binding call target is currently unavailable',
  [HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK]:
    'Binding call refused: request returned with unfinished child work',
  [HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY]:
    'Binding call refused: concurrent host calls are not supported',
});

const CALL_CELL_TO_HOST_CALL_CODE = Object.freeze({
  [CALL_CELL_ROUTE_ERROR_CODE.AUTHENTICATION_FAILED]:
    HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED,
  [CALL_CELL_ROUTE_ERROR_CODE.AUTHORIZATION_FAILED]:
    HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED,
  [CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED]:
    HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
  [CALL_CELL_ROUTE_ERROR_CODE.HOST_CELL_UNAVAILABLE]:
    HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
  [CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS]:
    HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS,
  [CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS]:
    HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN,
  [CALL_CELL_ROUTE_ERROR_CODE.NOT_INVOCABLE]:
    HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE,
  [CALL_CELL_ROUTE_ERROR_CODE.REDUCE_INCOMPLETE]:
    HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
  [CALL_CELL_ROUTE_ERROR_CODE.ROUTE_NOT_FOUND]:
    HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE,
  [CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE]:
    HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
  [CALL_CELL_ROUTE_ERROR_CODE.SHUTTING_DOWN]:
    HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
  [CALL_CELL_ROUTE_ERROR_CODE.STATEMENT_INVALID]:
    HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS,
  [CALL_CELL_ROUTE_ERROR_CODE.TARGET_STALE]:
    HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
  [HOST_CALL_ERROR_CODE.RECURSION_REFUSED]:
    HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
  [HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY]:
    HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
});

const PASSTHROUGH_HOST_CALL_CODES = Object.freeze([
  HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
  HOST_CALL_ERROR_CODE.REQUEST_CLIENT_CLOSED,
  HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN,
  HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK,
  HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
]);

function createBridgeFailure(code, retryable = false) {
  const error = new Error(REQUEST_CALL_BRIDGE_MESSAGE[code]);
  error.code = code;
  error.retryable = retryable;
  return error;
}

function isPassthroughHostCallError(error) {
  return Boolean(error && PASSTHROUGH_HOST_CALL_CODES.includes(error.code));
}

function mapCallErrorCodeToHostCode(rawCode) {
  if (typeof rawCode === 'string' &&
      Object.hasOwn(CALL_CELL_TO_HOST_CALL_CODE, rawCode)) {
    return CALL_CELL_TO_HOST_CALL_CODE[rawCode];
  }
  return HOST_CALL_ERROR_CODE.TARGET_FAILED;
}

function isCanonicalSecurityContext(context) {
  return Object.isFrozen(context) &&
    Array.isArray(context?.roles) &&
    Object.isFrozen(context.roles) &&
    typeof context?.tenantId === 'string' &&
    context.tenantId.length > 0 &&
    typeof context?.principal === 'string' &&
    context.principal.length > 0;
}

function positiveIntegerOr(value, defaultVal) {
  return Number.isSafeInteger(value) && value > 0 ? value : defaultVal;
}

function attachNonEnumerable(target, key, value) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: false,
    value,
    writable: true,
  });
}

function acquireLowestFreeSlot(activeSlots, maxSlots) {
  for (let slot = 0; slot < maxSlots; slot += 1) {
    if (!activeSlots.has(slot)) {
      activeSlots.add(slot);
      return slot;
    }
  }
  return -1;
}

function resolveBridgeDeadline(outerDeadlineMs, deadlineDefaultMs, nowMs) {
  const defaultDeadlineMs = nowMs + deadlineDefaultMs;
  return Number.isFinite(outerDeadlineMs) ?
    Math.min(outerDeadlineMs, defaultDeadlineMs) :
    defaultDeadlineMs;
}

function resolveChildDeadline(requestedDeadlineMs, parentDeadlineMs, createFailure) {
  if (requestedDeadlineMs === undefined || requestedDeadlineMs === null) {
    return parentDeadlineMs;
  }
  if (!Number.isFinite(requestedDeadlineMs) || requestedDeadlineMs <= 0) {
    throw createFailure(HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
  return Math.min(requestedDeadlineMs, parentDeadlineMs);
}

function normalizeArgumentsInput(rawArgs) {
  if (rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return normalizeCallArguments(JSON.stringify(rawArgs));
  }
  return normalizeCallArguments(rawArgs);
}

function resolveTargetName(rawTarget) {
  if (typeof rawTarget?.name === 'string') return rawTarget.name;
  if (typeof rawTarget?.binding === 'string') return rawTarget.binding;
  if (typeof rawTarget?.target === 'string') return rawTarget.target;
  return null;
}

function isValidTargetBindingName(name) {
  return typeof name === 'string' &&
    name !== REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME &&
    RUNTIME_ACCESS_POLICY_BINDING_PATTERN.test(name);
}

function selectRawTargetArguments(rawTarget, allowObjectArgs) {
  if (!allowObjectArgs) {
    return rawTarget ? rawTarget.argumentsJson : undefined;
  }
  if (rawTarget && rawTarget.argumentsJson !== undefined) {
    return rawTarget.argumentsJson;
  }
  return rawTarget ? rawTarget.arguments : undefined;
}

function normalizeBranchId(rawBranchId) {
  return typeof rawBranchId === 'string' && rawBranchId.length > 0 ?
    rawBranchId :
    null;
}

function requireValidatedTargetCall(
  rawTarget,
  createFailure,
  allowObjectArgs = false,
) {
  const name = resolveTargetName(rawTarget);
  if (!isValidTargetBindingName(name)) {
    throw createFailure(HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
  const rawArgs = selectRawTargetArguments(rawTarget, allowObjectArgs);
  try {
    const argumentsJson = allowObjectArgs ?
      normalizeArgumentsInput(rawArgs) :
      normalizeCallArguments(rawArgs);
    return {
      argumentsJson,
      branchId: normalizeBranchId(rawTarget.branchId),
      deadlineMs: rawTarget.deadlineMs,
      name,
    };
  } catch (_error) {
    throw createFailure(HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
}

function extractFanOutEnvelope(bridgeCall, createFailure) {
  if (Array.isArray(bridgeCall?.branches)) {
    return {
      branches: bridgeCall.branches,
      deadlineMs: bridgeCall.deadlineMs,
      fromWireEnvelope: false,
      maxConcurrency: bridgeCall.maxConcurrency,
    };
  }
  if (bridgeCall?.name !== REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME) {
    return null;
  }
  if (typeof bridgeCall?.argumentsJson !== 'string') {
    throw createFailure(HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
  let parsed;
  try {
    parsed = JSON.parse(bridgeCall.argumentsJson);
  } catch (_error) {
    throw createFailure(HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      !Array.isArray(parsed.branches)) {
    throw createFailure(HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
  return {
    branches: parsed.branches,
    deadlineMs: parsed.deadlineMs,
    fromWireEnvelope: true,
    maxConcurrency: parsed.maxConcurrency,
  };
}

function requireValidatedFanOutShape(envelope, createFailure) {
  if (!Array.isArray(envelope?.branches) || envelope.branches.length === 0) {
    throw createFailure(HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
  if (envelope.maxConcurrency !== undefined &&
      envelope.maxConcurrency !== null &&
      (!Number.isSafeInteger(envelope.maxConcurrency) ||
        envelope.maxConcurrency <= 0)) {
    throw createFailure(HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS);
  }
  const branches = envelope.branches.map((branch, index) => {
    const validated = requireValidatedTargetCall(branch, createFailure, true);
    return Object.freeze({
      ...validated,
      branchId: validated.branchId ?? `branch-${index + 1}`,
      branchIndex: index,
    });
  });
  return Object.freeze({
    branches: Object.freeze(branches),
    deadlineMs: envelope.deadlineMs,
    fromWireEnvelope: Boolean(envelope.fromWireEnvelope),
    maxConcurrency: envelope.maxConcurrency ?? null,
  });
}

function hasOverlappingBranchSpans(branchTraces, maxConcurrentInFlight) {
  const started = branchTraces.filter(
    (t) => t?.runningAtMs !== null &&
      Number.isFinite(t?.startedAtMs) &&
      Number.isFinite(t?.completedAtMs),
  );
  if (branchTraces.length <= 1) {
    return branchTraces.length === 1 && started.length === 1;
  }
  if (maxConcurrentInFlight < 2 || started.length < 2) {
    return false;
  }
  const events = [];
  for (const span of started) {
    events.push([span.startedAtMs, 1], [span.completedAtMs, -1]);
  }
  events.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  let active = 0;
  let peak = 0;
  for (const [, delta] of events) {
    active += delta;
    if (active > peak) peak = active;
  }
  return peak >= 2;
}

function resolveTraceClockDomain(producerNodeId, receiverNodeId) {
  const sameHost = typeof producerNodeId === 'string' &&
    producerNodeId.length > 0 &&
    producerNodeId === receiverNodeId;
  return sameHost ?
    {clockDomain: CLOCK_DOMAIN.SAME_HOST_MONOTONIC, clockUncertaintyNote: null} :
    {
      clockDomain: CLOCK_DOMAIN.CROSS_HOST_UNCERTAIN,
      clockUncertaintyNote: CROSS_HOST_CLOCK_UNCERTAINTY_NOTE,
    };
}

function firstNonNull(candidates) {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) return candidate;
  }
  return null;
}

function resolveReceiverPlacement(childTrace, custody) {
  const cTrace = childTrace || {};
  const cCustody = custody || {};
  const nodes = Array.isArray(cCustody.childExecutingNodes) ?
    cCustody.childExecutingNodes : [];
  const parts = Array.isArray(cCustody.childExecutingPartitions) ?
    cCustody.childExecutingPartitions : [];
  return {
    bindingVersionId: firstNonNull([
      cTrace.bindingVersionId, cCustody.bindingVersionId,
    ]),
    receiverNodeId: firstNonNull([cTrace.receiverNodeId, nodes[0]]),
    receiverPartitionId: firstNonNull([cTrace.receiverPartitionId, parts[0]]),
    receiverReplicaId: firstNonNull([cTrace.receiverReplicaId]),
  };
}

function enrichCausalBranchTrace({
  baseTrace,
  childTrace,
  custody,
  endedAtMs,
  invocation,
  issuedAtMs,
  lifecycleStates,
  lineage,
  queuedAtMs,
  runningAtMs,
  terminalState,
}) {
  const producerNodeId = invocation?.executingNodeId ?? null;
  const placement = resolveReceiverPlacement(childTrace, custody);
  const clockMeta = resolveTraceClockDomain(
    producerNodeId, placement.receiverNodeId,
  );
  return Object.freeze({
    ...baseTrace,
    ...placement,
    ...clockMeta,
    endedAtMs,
    issuedAtMs,
    lifecycleStates: Object.freeze([...lifecycleStates]),
    originCellWorld: lineage.originKind,
    producerNodeId,
    producerPartitionId: invocation?.executingPartitionId ?? null,
    producerReplicaId: invocation?.executingReplicaId ?? null,
    queuedAtMs,
    runningAtMs,
    terminalState,
  });
}

function buildCancelledQueuedBranchTrace({
  allocation,
  argumentsJson,
  buildOutcome,
  cancelled = true,
  deadlineMs,
  endedAtMs,
  errorCode,
  invocation,
  lineage,
  name,
  sourceServiceId,
}) {
  const terminalState = cancelled ?
    LIFECYCLE_STATE.CANCELLED :
    LIFECYCLE_STATE.FAILED;
  const status = cancelled ?
    REQUEST_CALL_BRIDGE_TRACE_STATUS.CANCELLED :
    REQUEST_CALL_BRIDGE_TRACE_STATUS.FAILED;
  const baseTrace = buildOutcome({
    allocation,
    argumentsJson,
    cancelled,
    completedAtMs: endedAtMs,
    custody: null,
    deadlineMs,
    errorCode,
    invocation,
    lineage,
    name,
    sourceServiceId,
    startedAtMs: endedAtMs,
    status,
  });
  return enrichCausalBranchTrace({
    baseTrace: {...baseTrace, durationMs: 0, startedAtMs: null},
    childTrace: null,
    custody: null,
    endedAtMs,
    invocation,
    issuedAtMs: allocation.issuedAtMs,
    lifecycleStates: [
      LIFECYCLE_STATE.ISSUED,
      LIFECYCLE_STATE.QUEUED,
      terminalState,
    ],
    lineage,
    queuedAtMs: allocation.queuedAtMs,
    runningAtMs: null,
    terminalState,
  });
}

function resolvePreStartCancellationError(
  groupFailure, groupAbortController, invocation, state, createFailure,
) {
  if (groupFailure.failed) return groupFailure.error;
  if (groupAbortController.signal.aborted) {
    const reason = groupAbortController.signal.reason;
    return isPassthroughHostCallError(reason) ?
      reason :
      createFailure(HOST_CALL_ERROR_CODE.TARGET_FAILED);
  }
  if (invocation.signal && invocation.signal.aborted) {
    return createFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED);
  }
  if (state.closed) {
    return createFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED);
  }
  return null;
}

async function executeBoundedFanOutPool({
  createFailure,
  entries,
  groupAbortController,
  groupFailure,
  invocation,
  now,
  onCancelQueuedEntry,
  onFirstFailure,
  onRunEntry,
  poolWidth,
  state,
}) {
  const resultsByIndex = new Array(entries.length);
  let nextIndex = 0;
  let groupInFlight = 0;
  let maxConcurrentInFlight = 0;

  async function runWorker() {
    while (nextIndex < entries.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const entry = entries[idx];
      const cancelReason = resolvePreStartCancellationError(
        groupFailure, groupAbortController, invocation, state, createFailure,
      );
      if (cancelReason !== null) {
        onCancelQueuedEntry(entry, cancelReason);
        resultsByIndex[idx] = {
          reason: cancelReason, status: SETTLED_STATUS.REJECTED,
        };
        continue;
      }
      if (entry.deadlineMs <= now()) {
        const dlErr = createFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED);
        onFirstFailure(dlErr);
        onCancelQueuedEntry(entry, dlErr);
        resultsByIndex[idx] = {reason: dlErr, status: SETTLED_STATUS.REJECTED};
        continue;
      }
      const remainingSlotsToFill = Math.max(
        1,
        Math.min(poolWidth - groupInFlight, entries.length - idx),
      );
      groupInFlight += 1;
      if (groupInFlight > maxConcurrentInFlight) {
        maxConcurrentInFlight = groupInFlight;
      }
      try {
        const value = await onRunEntry(entry, remainingSlotsToFill);
        resultsByIndex[idx] = {status: SETTLED_STATUS.FULFILLED, value};
      } catch (reason) {
        resultsByIndex[idx] = {reason, status: SETTLED_STATUS.REJECTED};
      } finally {
        groupInFlight -= 1;
      }
    }
  }

  const workerCount = Math.min(poolWidth, entries.length);
  await Promise.all(Array.from({length: workerCount}, () => runWorker()));
  return {maxConcurrentInFlight, settled: resultsByIndex};
}

function parseBranchResultValue(rawValue) {
  if (typeof rawValue !== 'string') {
    return rawValue;
  }
  try {
    return JSON.parse(rawValue);
  } catch (_error) {
    return rawValue;
  }
}

function createBranchExecutionScope({
  allocation,
  createFailure,
  deadlineMs,
  groupSignal,
  now,
  outerSignal,
}) {
  const controller = new AbortController();
  let released = false;
  let deadlineTimer = null;
  let abortedByGroup = false;
  let abortCause = null;

  const triggerAbort = (reason, fromGroup = false) => {
    if (controller.signal.aborted) return;
    if (fromGroup) abortedByGroup = true;
    abortCause = reason;
    controller.abort(reason);
  };

  const onOuterAbort = () => {
    const reason = outerSignal?.reason;
    triggerAbort(
      isPassthroughHostCallError(reason) ?
        reason :
        createFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED),
      false,
    );
  };
  const onGroupAbort = () => {
    triggerAbort(
      groupSignal?.reason ??
        createFailure(HOST_CALL_ERROR_CODE.TARGET_FAILED),
      true,
    );
  };

  if (outerSignal) {
    if (outerSignal.aborted) onOuterAbort();
    else outerSignal.addEventListener(ABORT_EVENT, onOuterAbort, {once: true});
  }
  if (groupSignal) {
    if (groupSignal.aborted) onGroupAbort();
    else groupSignal.addEventListener(ABORT_EVENT, onGroupAbort, {once: true});
  }

  const remainingMs = deadlineMs - now();
  if (Number.isFinite(remainingMs)) {
    if (remainingMs <= 0) {
      triggerAbort(
        createFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED),
        false,
      );
    } else {
      deadlineTimer = setTimeout(() => {
        triggerAbort(
          createFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED),
          false,
        );
      }, remainingMs);
    }
  }

  allocation.state.activeControllers.set(allocation.childInvocationId, {
    abort: (reason) => triggerAbort(reason, true),
    slotIndex: allocation.slotIndex,
  });

  function release() {
    if (released) return;
    released = true;
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    outerSignal?.removeEventListener?.(ABORT_EVENT, onOuterAbort);
    groupSignal?.removeEventListener?.(ABORT_EVENT, onGroupAbort);
    allocation.state.activeControllers.delete(allocation.childInvocationId);
    allocation.state.activeSlots.delete(allocation.slotIndex);
    allocation.state.inFlight -= 1;
  }

  function runWithCancellation(operationFn) {
    if (controller.signal.aborted) {
      return Promise.reject(
        abortCause ??
          createFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED),
      );
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        reject(
          abortCause ??
            createFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED),
        );
      };
      controller.signal.addEventListener(ABORT_EVENT, onAbort, {once: true});
      Promise.resolve()
        .then(operationFn)
        .then(
          (val) => {
            controller.signal.removeEventListener(ABORT_EVENT, onAbort);
            resolve(val);
          },
          (err) => {
            controller.signal.removeEventListener(ABORT_EVENT, onAbort);
            reject(err);
          },
        );
    });
  }

  return {
    getAbortedByGroup: () => abortedByGroup,
    release,
    runWithCancellation,
    signal: controller.signal,
  };
}

function collectUniqueTraceItems(target, seen, items, keyField) {
  for (const item of items || []) {
    const key = item?.[keyField];
    if (typeof key === 'string' && key.length > 0) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    target.push(item);
  }
}

function mergeShardTraceIntoAcc(acc, trace) {
  if (!trace || typeof trace !== 'object') return;
  collectUniqueTraceItems(
    acc.branchTraces, acc.seenBranches, trace.branchTraces,
    TRACE_KEY_FIELD.BRANCH_ID,
  );
  collectUniqueTraceItems(
    acc.fanOutGroups, acc.seenGroups, trace.fanOutGroups,
    TRACE_KEY_FIELD.FANOUT_GROUP_ID,
  );
  if (Number.isSafeInteger(trace.maxConcurrentObserved)) {
    acc.maxConcurrentObserved = Math.max(
      acc.maxConcurrentObserved, trace.maxConcurrentObserved,
    );
  }
  if (Number.isSafeInteger(trace.totalAllocatedCalls)) {
    acc.totalAllocatedCalls += trace.totalAllocatedCalls;
  }
}

function attachAggregatedChildExecutionTrace(
  request,
  shardTraces,
  batches,
  resolution,
) {
  if (!request || typeof request !== 'object') return;
  const traces = Array.isArray(shardTraces) ? shardTraces : [];
  const acc = {
    branchTraces: [],
    fanOutGroups: [],
    maxConcurrentObserved: 0,
    seenBranches: new Set(),
    seenGroups: new Set(),
    totalAllocatedCalls: 0,
  };
  for (const trace of traces) mergeShardTraceIntoAcc(acc, trace);
  const primary = traces[0] || {};
  const firstBatch = (Array.isArray(batches) ? batches[0] : null) || {};
  const hostTopo = firstBatch.hostTopology || {};
  const res = resolution || {};
  attachNonEnumerable(request, CHILD_EXECUTION_TRACE_PROPERTY, Object.freeze({
    bindingVersionId: firstNonNull([
      primary.bindingVersionId, res.bindingVersionId,
    ]),
    branchTraces: Object.freeze(acc.branchTraces),
    fanOutGroups: Object.freeze(acc.fanOutGroups),
    maxConcurrentObserved: acc.maxConcurrentObserved,
    receiverNodeId: firstNonNull([primary.receiverNodeId, hostTopo.hostNodeId]),
    receiverPartitionId: firstNonNull([
      primary.receiverPartitionId, firstBatch.partitionId,
    ]),
    receiverReplicaId: firstNonNull([primary.receiverReplicaId, res.replicaId]),
    totalAllocatedCalls: acc.totalAllocatedCalls,
  }));
}

export {
  LIFECYCLE_STATE,
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_CONCURRENT_CALLS,
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY,
  REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
  REQUEST_CALL_BRIDGE_FANOUT_GROUP_INFIX,
  REQUEST_CALL_BRIDGE_TRACE_STATUS,
  acquireLowestFreeSlot,
  attachAggregatedChildExecutionTrace,
  attachNonEnumerable,
  buildCancelledQueuedBranchTrace,
  createBranchExecutionScope,
  createBridgeFailure,
  enrichCausalBranchTrace,
  executeBoundedFanOutPool,
  extractFanOutEnvelope,
  hasOverlappingBranchSpans,
  isCanonicalSecurityContext,
  isPassthroughHostCallError,
  mapCallErrorCodeToHostCode,
  parseBranchResultValue,
  positiveIntegerOr,
  requireValidatedFanOutShape,
  requireValidatedTargetCall,
  resolveBridgeDeadline,
  resolveChildDeadline,
};
