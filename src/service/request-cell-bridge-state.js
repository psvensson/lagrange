/**
 * Active invocation-state custody, capacity backpressure, and bounded
 * delegation reservation accounting for RequestCellCallBridge.
 *
 * Canonical R11 path:
 *  - Every Call Cell shard (`<base>#slot-<N>`) has its OWN state keyed by its
 *    wire invocation id, bounded strictly by its received wire slice capped by
 *    local bridge config, and closed cleanly by `completeInvocation(wireId)`.
 *  - Request Cells are keyed by `rootInvocationId` and closed on completion.
 *  - Active entries (`!closed || inFlight > 0`) are NEVER evicted under
 *    capacity pressure; only closed/settled or parent-deadline-expired idle
 *    entries are reclaimed before returning typed TARGET_UNAVAILABLE.
 *  - Unverified failures (no authoritative `delegationUsage` and execution not
 *    proven absent) NEVER refund carved budget.
 */

import {HOST_CALL_ERROR_CODE} from '../runtime/cell-host-call-protocol.js';
import {
  callFailureProvesNoExecution,
} from './call-cell-routing-contract.js';
import {
  buildWireCallDelegation,
  carveFanOutReservations,
  carveSingleChildReservation,
  extractWireCallBudgetLimits,
  normalizeDelegationUsage,
} from './call-delegation-contract.js';
import {
  collectDelegatedAncestorSignatures,
} from './call-nested-invocation-custody.js';
import {
  acquireLowestFreeSlot,
} from './request-cell-fanout-contract.js';

const INITIAL_ORDINAL = 1;
const TRACE_KEY_FIELD = Object.freeze({
  BRANCH_ID: 'childInvocationId',
  FANOUT_GROUP_ID: 'fanOutGroupId',
});

function minOptionalBound(localBound, wireBound) {
  const hasLocal = Number.isSafeInteger(localBound) && localBound >= 0;
  const hasWire = Number.isSafeInteger(wireBound) && wireBound >= 0;
  if (hasLocal && hasWire) return Math.min(localBound, wireBound);
  if (hasWire) return wireBound;
  if (hasLocal) return localBound;
  return undefined;
}

function resolveBridgeStateLimits(config, rawCallCell) {
  const wireLimits = extractWireCallBudgetLimits(rawCallCell);
  if (!wireLimits) {
    return {
      callBudgetLimit: config.maxNestedCalls,
      concurrencyLimit: config.maxFanOutConcurrency,
      initialCallOrdinal: INITIAL_ORDINAL,
      maxNestedDepth: config.maxNestedDepth,
      partialByteLimit: config.maxTotalPartialBytes,
    };
  }
  const callBudgetLimit = wireLimits.nestedCallBudget !== undefined ?
    Math.min(config.maxNestedCalls, wireLimits.nestedCallBudget) :
    config.maxNestedCalls;
  const maxNestedDepth = wireLimits.maxNestedDepth !== undefined ?
    Math.min(config.maxNestedDepth, wireLimits.maxNestedDepth) :
    config.maxNestedDepth;
  const concurrencyLimit = wireLimits.maxConcurrentChildren !== undefined ?
    Math.min(config.maxFanOutConcurrency, wireLimits.maxConcurrentChildren) :
    config.maxFanOutConcurrency;
  const initialCallOrdinal = wireLimits.initialCallOrdinal !== undefined ?
    Math.max(INITIAL_ORDINAL, wireLimits.initialCallOrdinal) :
    INITIAL_ORDINAL;
  return {
    callBudgetLimit,
    concurrencyLimit,
    initialCallOrdinal,
    maxNestedDepth,
    partialByteLimit: minOptionalBound(
      config.maxTotalPartialBytes,
      wireLimits.remainingPartialBytes,
    ),
  };
}

function createBridgeInvocationState(limits, parentDeadlineMs, lineage) {
  return {
    activeControllers: new Map(),
    activeSlots: new Set(),
    ancestorsByBaseId: new Map(),
    branchTraces: [],
    branchesByParentSlot: new Map(),
    bytesReserved: 0,
    bytesSpent: 0,
    callBudgetLimit: limits.callBudgetLimit,
    callsReserved: 0,
    callsSpent: 0,
    closed: false,
    concurrencyLimit: limits.concurrencyLimit,
    concurrencyViolated: false,
    deadlineMs: parentDeadlineMs,
    fanOutGroups: [],
    inFlight: 0,
    initialCallOrdinal: limits.initialCallOrdinal,
    isRootCallShard: lineage.isCallMode && lineage.currentNestedDepth === 0,
    maxConcurrentObserved: 0,
    maxNestedDepth: limits.maxNestedDepth,
    nextFanOutGroupOrdinal: 1,
    nextOrdinal: limits.initialCallOrdinal,
    partialByteLimit: limits.partialByteLimit,
    reservedConcurrency: 0,
    rootInvocationId: lineage.rootInvocationId,
    seenBranchIds: new Set(),
    seenFanOutGroupIds: new Set(),
    totalEmittedPartialBytes: 0,
  };
}

function isStateReclaimable(state, nowMs) {
  if (state.inFlight > 0) return false;
  if (state.closed) return true;
  return Number.isFinite(state.deadlineMs) && nowMs >= state.deadlineMs;
}

function pruneIdleRootCeilings(rootCeilings, maxTracked, nowMs) {
  for (const [rootId, ceiling] of rootCeilings.entries()) {
    if (ceiling.activeShards.size === 0 &&
        Number.isFinite(ceiling.deadlineMs) &&
        nowMs >= ceiling.deadlineMs) {
      rootCeilings.delete(rootId);
    }
  }
  if (rootCeilings.size < maxTracked) return;
  for (const [rootId, ceiling] of rootCeilings.entries()) {
    if (ceiling.activeShards.size === 0) {
      rootCeilings.delete(rootId);
      if (rootCeilings.size < maxTracked) return;
    }
  }
}

function detachRootCeilingShard(rootCeilings, stateKey, state, nowMs) {
  if (!state?.isRootCallShard) return;
  const ceiling = rootCeilings.get(state.rootInvocationId);
  if (!ceiling) return;
  ceiling.activeShards.delete(stateKey);
  if (ceiling.activeShards.size === 0 &&
      Number.isFinite(ceiling.deadlineMs) &&
      nowMs >= ceiling.deadlineMs) {
    rootCeilings.delete(state.rootInvocationId);
  }
}

function reclaimIdleBridgeStates(
  invocationStates,
  rootCeilings,
  rememberCompleted,
  snapshotTrace,
  nowMs,
) {
  for (const [key, state] of invocationStates.entries()) {
    if (isStateReclaimable(state, nowMs)) {
      rememberCompleted(key, state, snapshotTrace(key, state));
      invocationStates.delete(key);
      detachRootCeilingShard(rootCeilings, key, state, nowMs);
    }
  }
}

function getOrCreateRootCeiling(
  rootCeilings,
  stateKey,
  state,
  config,
  maxTracked,
  nowMs,
) {
  if (!state.isRootCallShard) return null;
  let ceiling = rootCeilings.get(state.rootInvocationId);
  if (!ceiling) {
    pruneIdleRootCeilings(rootCeilings, maxTracked, nowMs);
    ceiling = {
      activeShards: new Set(),
      bytesReserved: 0,
      bytesSpent: 0,
      callBudgetLimit: config.maxNestedCalls,
      callsReserved: 0,
      callsSpent: 0,
      deadlineMs: state.deadlineMs,
      partialByteLimit: config.maxTotalPartialBytes,
    };
    rootCeilings.set(state.rootInvocationId, ceiling);
  }
  ceiling.activeShards.add(stateKey);
  return ceiling;
}

function admitBridgeInvocationState({
  createFailure,
  invocationStates,
  limits,
  lineage,
  maxTrackedInvocations,
  nowMs,
  parentDeadlineMs,
  rememberCompleted,
  rootCeilings,
  snapshotTrace,
  stateKey,
}) {
  const existing = invocationStates.get(stateKey);
  if (existing) {
    return existing;
  }
  if (invocationStates.size >= maxTrackedInvocations) {
    reclaimIdleBridgeStates(
      invocationStates, rootCeilings, rememberCompleted, snapshotTrace, nowMs,
    );
  }
  if (invocationStates.size >= maxTrackedInvocations) {
    throw createFailure(HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE, true);
  }
  const state = createBridgeInvocationState(limits, parentDeadlineMs, lineage);
  invocationStates.set(stateKey, state);
  return state;
}

function resolveBridgeStateContext({
  config,
  createFailure,
  invocation,
  invocationStates,
  lineage,
  maxTrackedInvocations,
  nowMs,
  parentDeadlineMs,
  rememberCompleted,
  rootCeilings,
  snapshotTrace,
}) {
  const limits = resolveBridgeStateLimits(config, invocation?.callCell);
  const stateKey = lineage.isCallMode ?
    lineage.parentInvocationId :
    lineage.rootInvocationId;
  const state = admitBridgeInvocationState({
    createFailure,
    invocationStates,
    limits,
    lineage,
    maxTrackedInvocations,
    nowMs,
    parentDeadlineMs,
    rememberCompleted,
    rootCeilings,
    snapshotTrace,
    stateKey,
  });
  const rootCeiling = getOrCreateRootCeiling(
    rootCeilings, stateKey, state, config, maxTrackedInvocations, nowMs,
  );
  return {rootCeiling, state, stateKey};
}

function assertSingleCallConcurrency(state, lineage, config, createFailure) {
  const directBound = lineage.isCallMode ?
    state.concurrencyLimit :
    Math.min(config.maxConcurrentCalls, state.concurrencyLimit);
  const exceeded = state.concurrencyViolated ||
    state.inFlight >= directBound ||
    state.reservedConcurrency + 1 > state.concurrencyLimit;
  if (!exceeded) return;
  if (!lineage.isCallMode) {
    state.concurrencyViolated = true;
    for (const entry of state.activeControllers.values()) {
      entry.abort(createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY));
    }
  }
  throw createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
}

function checkByteBudgetAvailable(holder, createFailure) {
  if (holder &&
      holder.partialByteLimit !== undefined &&
      holder.bytesSpent + holder.bytesReserved >= holder.partialByteLimit) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
}

function checkCallBudgetAvailable(holder, needed, createFailure) {
  if (holder &&
      holder.callsSpent + holder.callsReserved + needed >
        holder.callBudgetLimit) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
}

function computeRemainingOptionalBytes(state, rootCeiling) {
  const stateRem = state.partialByteLimit !== undefined ?
    Math.max(0, state.partialByteLimit - state.bytesSpent - state.bytesReserved) :
    undefined;
  const ceilingRem = rootCeiling && rootCeiling.partialByteLimit !== undefined ?
    Math.max(
      0,
      rootCeiling.partialByteLimit -
        rootCeiling.bytesSpent -
        rootCeiling.bytesReserved,
    ) :
    undefined;
  return minOptionalBound(stateRem, ceilingRem);
}

function computeRemainingCalls(state, rootCeiling) {
  const stateRem =
    state.callBudgetLimit - state.callsSpent - state.callsReserved;
  if (!rootCeiling) return stateRem;
  const ceilingRem = rootCeiling.callBudgetLimit -
    rootCeiling.callsSpent -
    rootCeiling.callsReserved;
  return Math.min(stateRem, ceilingRem);
}

function applyCarvedReservation(holder, carved) {
  if (!holder) return;
  holder.callsReserved += carved.carvedCalls;
  if (carved.carvedPartialBytes !== undefined &&
      holder.partialByteLimit !== undefined) {
    holder.bytesReserved += carved.carvedPartialBytes;
  }
}

function reserveSingleChildBudget({
  canDescend,
  config,
  createFailure,
  lineage,
  rootCeiling,
  state,
}) {
  assertSingleCallConcurrency(state, lineage, config, createFailure);
  checkByteBudgetAvailable(state, createFailure);
  checkByteBudgetAvailable(rootCeiling, createFailure);
  checkCallBudgetAvailable(state, 1, createFailure);
  checkCallBudgetAvailable(rootCeiling, 1, createFailure);
  state.callsSpent += 1;
  state.reservedConcurrency += 1;
  if (rootCeiling) rootCeiling.callsSpent += 1;
  const remainingCalls = computeRemainingCalls(state, rootCeiling);
  const remainingConcurrency =
    state.concurrencyLimit - state.reservedConcurrency;
  const remainingPartialBytes =
    computeRemainingOptionalBytes(state, rootCeiling);
  const rawCarved = carveSingleChildReservation({
    canDescend,
    concurrencyBound: lineage.isCallMode ?
      state.concurrencyLimit :
      config.maxConcurrentCalls,
    remainingCalls,
    remainingConcurrency,
    remainingPartialBytes,
  });
  // A single-call Request Cell (directBound === 1) cannot start a second
  // sibling call while this call is in flight, so it may delegate all
  // remaining concurrency slots while conserving 1 + carved <= limit.
  const carvedConcurrency =
    !lineage.isCallMode && config.maxConcurrentCalls <= 1 &&
      canDescend && rawCarved.carvedCalls > 0 ?
      Math.min(rawCarved.carvedCalls, Math.max(0, remainingConcurrency)) :
      rawCarved.carvedConcurrency;
  const carved = {
    carvedCalls: rawCarved.carvedCalls,
    carvedConcurrency,
    carvedPartialBytes: rawCarved.carvedPartialBytes,
  };
  applyCarvedReservation(state, carved);
  applyCarvedReservation(rootCeiling, carved);
  state.reservedConcurrency += carved.carvedConcurrency;
  return {
    carvedCalls: carved.carvedCalls,
    carvedConcurrency: carved.carvedConcurrency,
    carvedPartialBytes: carved.carvedPartialBytes,
    rootCeiling,
  };
}

function rollbackSingleChildReservation(state, record) {
  if (!record) return;
  state.callsSpent = Math.max(0, state.callsSpent - 1);
  state.callsReserved = Math.max(0, state.callsReserved - record.carvedCalls);
  state.reservedConcurrency = Math.max(
    0, state.reservedConcurrency - (1 + record.carvedConcurrency),
  );
  if (record.carvedPartialBytes !== undefined &&
      state.partialByteLimit !== undefined) {
    state.bytesReserved = Math.max(
      0, state.bytesReserved - record.carvedPartialBytes,
    );
  }
  const rootCeiling = record.rootCeiling;
  if (rootCeiling) {
    rootCeiling.callsSpent = Math.max(0, rootCeiling.callsSpent - 1);
    rootCeiling.callsReserved = Math.max(
      0, rootCeiling.callsReserved - record.carvedCalls,
    );
    if (record.carvedPartialBytes !== undefined &&
        rootCeiling.partialByteLimit !== undefined) {
      rootCeiling.bytesReserved = Math.max(
        0, rootCeiling.bytesReserved - record.carvedPartialBytes,
      );
    }
  }
}

function reserveFanOutGroupAdmission({
  branchCount,
  createFailure,
  isCallMode,
  requestedMaxConcurrency,
  rootCeiling,
  state,
}) {
  if (state.concurrencyViolated ||
      (requestedMaxConcurrency !== null &&
        requestedMaxConcurrency > state.concurrencyLimit)) {
    throw createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  }
  const effectiveBound = requestedMaxConcurrency !== null ?
    Math.min(requestedMaxConcurrency, state.concurrencyLimit) :
    state.concurrencyLimit;
  const availableConcurrency =
    state.concurrencyLimit - state.reservedConcurrency;
  if (effectiveBound < 1 || availableConcurrency < 1) {
    throw createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  }
  if (!isCallMode &&
      requestedMaxConcurrency === null &&
      branchCount > availableConcurrency) {
    throw createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  }
  const poolWidth = Math.min(branchCount, effectiveBound, availableConcurrency);
  checkByteBudgetAvailable(state, createFailure);
  checkByteBudgetAvailable(rootCeiling, createFailure);
  checkCallBudgetAvailable(state, branchCount, createFailure);
  checkCallBudgetAvailable(rootCeiling, branchCount, createFailure);
  state.callsReserved += branchCount;
  if (rootCeiling) rootCeiling.callsReserved += branchCount;
  return {effectiveBound, poolWidth};
}

function releaseQueuedFanOutBranch(entry, rootCeiling) {
  if (!entry || entry.reservedDirectCall !== true) return;
  entry.reservedDirectCall = false;
  entry.reservationReleased = true;
  entry.state.callsReserved = Math.max(0, entry.state.callsReserved - 1);
  if (rootCeiling) {
    rootCeiling.callsReserved = Math.max(0, rootCeiling.callsReserved - 1);
  }
}

function activateQueuedFanOutBranch({
  canDescend,
  createFailure,
  entry,
  invocation,
  remainingSlotsToFill,
  rootCeiling,
}) {
  const state = entry.state;
  if (state.reservedConcurrency + 1 > state.concurrencyLimit) {
    throw createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  }
  const slotIndex = acquireLowestFreeSlot(
    state.activeSlots, state.concurrencyLimit,
  );
  if (slotIndex < 0) {
    throw createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  }
  entry.reservedDirectCall = false;
  state.callsReserved = Math.max(0, state.callsReserved - 1);
  state.callsSpent += 1;
  if (rootCeiling) {
    rootCeiling.callsReserved = Math.max(0, rootCeiling.callsReserved - 1);
    rootCeiling.callsSpent += 1;
  }
  state.reservedConcurrency += 1;
  const remainingCalls = computeRemainingCalls(state, rootCeiling);
  const directReserveForWave = Math.max(0, remainingSlotsToFill - 1);
  const freeConcurrency = Math.max(
    0, state.concurrencyLimit - state.reservedConcurrency - directReserveForWave,
  );
  const remainingPartialBytes =
    computeRemainingOptionalBytes(state, rootCeiling);
  const carved = carveFanOutReservations({
    branchCount: Math.max(1, remainingSlotsToFill),
    canDescend,
    remainingCalls,
    remainingConcurrency: freeConcurrency,
    remainingPartialBytes,
  })[0];
  applyCarvedReservation(state, carved);
  applyCarvedReservation(rootCeiling, carved);
  state.reservedConcurrency += carved.carvedConcurrency;
  state.inFlight += 1;
  state.maxConcurrentObserved = Math.max(
    state.maxConcurrentObserved, state.inFlight,
  );
  const delegationRecord = {
    carvedCalls: carved.carvedCalls,
    carvedConcurrency: carved.carvedConcurrency,
    carvedPartialBytes: carved.carvedPartialBytes,
    rootCeiling,
  };
  entry.slotIndex = slotIndex;
  entry.inFlightAtStart = state.inFlight;
  entry.delegationRecord = delegationRecord;
  entry.wireDelegation = attachChildDelegation({
    argumentsJson: entry.branch.argumentsJson,
    delegationRecord,
    invocation,
    lineage: entry.lineage,
    name: entry.branch.name,
    state,
  });
}

function resolveSettledDescendantUsage(record, custody, error, failed) {
  if (custody?.delegationUsage) {
    const usage = normalizeDelegationUsage(custody.delegationUsage);
    return {
      descendantBytes: usage.consumedPartialBytes,
      descendantCalls: usage.consumedCalls,
    };
  }
  if (!failed) {
    return {descendantBytes: 0, descendantCalls: 0};
  }
  if (callFailureProvesNoExecution(error) === true) {
    return {descendantBytes: 0, descendantCalls: 0};
  }
  return {
    descendantBytes: record.carvedPartialBytes ?? 0,
    descendantCalls: record.carvedCalls,
  };
}

function applySettledUsageToHolder(
  holder, record, descendantCalls, totalBytes,
) {
  if (!holder) return;
  holder.callsReserved = Math.max(0, holder.callsReserved - record.carvedCalls);
  holder.callsSpent += descendantCalls;
  if (record.carvedPartialBytes !== undefined &&
      holder.partialByteLimit !== undefined) {
    holder.bytesReserved = Math.max(
      0, holder.bytesReserved - record.carvedPartialBytes,
    );
  }
  holder.bytesSpent += totalBytes;
}

function releaseChildReservation(allocation, settlement = {}) {
  if (allocation.reservationReleased || !allocation.delegationRecord) {
    return;
  }
  allocation.reservationReleased = true;
  const record = allocation.delegationRecord;
  const custody = settlement.custody ?? null;
  const directBytes = Number.isSafeInteger(custody?.emittedPartialBytes) ?
    custody.emittedPartialBytes :
    0;
  const {descendantBytes, descendantCalls} = resolveSettledDescendantUsage(
    record, custody, settlement.error ?? null, settlement.failed === true,
  );
  const totalBytes = directBytes + descendantBytes;
  const state = allocation.state;
  state.reservedConcurrency = Math.max(
    0, state.reservedConcurrency - (1 + record.carvedConcurrency),
  );
  applySettledUsageToHolder(state, record, descendantCalls, totalBytes);
  state.totalEmittedPartialBytes = state.bytesSpent;
  applySettledUsageToHolder(
    record.rootCeiling, record, descendantCalls, totalBytes,
  );
}

function attachChildDelegation({
  argumentsJson,
  delegationRecord,
  invocation,
  lineage,
  name,
  state,
}) {
  const ancestorSignatures = collectDelegatedAncestorSignatures(
    state, invocation, lineage, name, argumentsJson,
  );
  return buildWireCallDelegation({
    ancestorSignatures,
    carvedCalls: delegationRecord.carvedCalls,
    carvedConcurrency: delegationRecord.carvedConcurrency,
    carvedPartialBytes: delegationRecord.carvedPartialBytes,
    maxNestedDepth: state.maxNestedDepth,
    parentInvocation: invocation,
    rootInvocationId: lineage.rootInvocationId,
  });
}

function appendUniqueByKey(targetList, seenKeys, items, keyField) {
  for (const item of items || []) {
    const key = item?.[keyField];
    if (typeof key === 'string' && key.length > 0) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    targetList.push(item);
  }
}

function deduplicateByKey(items, keyField) {
  const seen = new Set();
  const out = [];
  appendUniqueByKey(out, seen, items, keyField);
  return out;
}

function mergeChildExecutionTrace(state, childTrace) {
  if (!state || !childTrace || typeof childTrace !== 'object') return;
  appendUniqueByKey(
    state.branchTraces,
    state.seenBranchIds,
    childTrace.branchTraces,
    TRACE_KEY_FIELD.BRANCH_ID,
  );
  appendUniqueByKey(
    state.fanOutGroups,
    state.seenFanOutGroupIds,
    childTrace.fanOutGroups,
    TRACE_KEY_FIELD.FANOUT_GROUP_ID,
  );
  if (Number.isSafeInteger(childTrace.maxConcurrentObserved)) {
    state.maxConcurrentObserved = Math.max(
      state.maxConcurrentObserved,
      childTrace.maxConcurrentObserved,
    );
  }
}

function mergeRootTraceRollup(rootRollups, maxTracked, rootId, snapshot) {
  const existing = rootRollups.get(rootId);
  const branchTraces = deduplicateByKey(
    existing ?
      [...existing.branchTraces, ...snapshot.branchTraces] :
      snapshot.branchTraces,
    TRACE_KEY_FIELD.BRANCH_ID,
  );
  const fanOutGroups = deduplicateByKey(
    existing ?
      [...existing.fanOutGroups, ...snapshot.fanOutGroups] :
      snapshot.fanOutGroups,
    TRACE_KEY_FIELD.FANOUT_GROUP_ID,
  );
  const totalAllocatedCalls =
    (existing ? existing.totalAllocatedCalls : 0) + snapshot.totalAllocatedCalls;
  const maxConcurrentObserved = Math.max(
    existing ? existing.maxConcurrentObserved : 0,
    snapshot.maxConcurrentObserved,
  );
  if (!existing && rootRollups.size >= maxTracked) {
    const oldestKey = rootRollups.keys().next().value;
    rootRollups.delete(oldestKey);
  }
  const hadViolation = existing ? existing.concurrencyViolated : false;
  rootRollups.set(rootId, Object.freeze({
    branchTraces: Object.freeze(branchTraces),
    closed: snapshot.closed,
    concurrencyViolated: hadViolation || snapshot.concurrencyViolated,
    fanOutGroups: Object.freeze(fanOutGroups),
    inFlight: 0,
    maxConcurrentObserved,
    outerInvocationId: rootId,
    totalAllocatedCalls,
  }));
}

function aggregateRootInvocationTrace(
  invocationStates,
  completedTraces,
  rootRollups,
  rootId,
  snapshotTrace,
) {
  const activeSnapshots = [];
  for (const [key, state] of invocationStates.entries()) {
    if (state.rootInvocationId === rootId) {
      activeSnapshots.push(snapshotTrace(key, state));
    }
  }
  const rollup = rootRollups.get(rootId) || completedTraces.get(rootId) || null;
  if (activeSnapshots.length === 0) return rollup;
  if (!rollup && activeSnapshots.length === 1) return activeSnapshots[0];
  const parts = rollup ? [rollup, ...activeSnapshots] : activeSnapshots;
  return Object.freeze({
    branchTraces: Object.freeze(
      deduplicateByKey(
        parts.flatMap((p) => p.branchTraces), TRACE_KEY_FIELD.BRANCH_ID,
      ),
    ),
    closed: activeSnapshots.every((s) => s.closed),
    concurrencyViolated: parts.some((p) => p.concurrencyViolated),
    fanOutGroups: Object.freeze(
      deduplicateByKey(
        parts.flatMap((p) => p.fanOutGroups), TRACE_KEY_FIELD.FANOUT_GROUP_ID,
      ),
    ),
    inFlight: activeSnapshots.reduce((sum, s) => sum + s.inFlight, 0),
    maxConcurrentObserved: parts.reduce(
      (maxVal, p) => Math.max(maxVal, p.maxConcurrentObserved), 0,
    ),
    outerInvocationId: rootId,
    totalAllocatedCalls: parts.reduce(
      (sum, p) => sum + p.totalAllocatedCalls, 0,
    ),
  });
}

export {
  activateQueuedFanOutBranch,
  aggregateRootInvocationTrace,
  attachChildDelegation,
  detachRootCeilingShard,
  mergeChildExecutionTrace,
  mergeRootTraceRollup,
  releaseChildReservation,
  releaseQueuedFanOutBranch,
  reserveFanOutGroupAdmission,
  reserveSingleChildBudget,
  resolveBridgeStateContext,
  rollbackSingleChildReservation,
};
