/**
 * Active invocation-state custody, capacity backpressure, and bounded
 * delegation reservation accounting for RequestCellCallBridge.
 *
 * Invariants:
 *  - Active entries (`!closed || inFlight > 0`) are NEVER evicted under
 *    capacity pressure; only closed/settled or deadline-expired idle entries
 *    are reclaimed before returning typed TARGET_UNAVAILABLE backpressure.
 *  - Every carved call, partial-byte, and concurrency reservation is conserved
 *    strictly (`spent + reserved <= limit`) and reclaimed on child settlement.
 */

import {HOST_CALL_ERROR_CODE} from '../runtime/cell-host-call-protocol.js';
import {
  buildWireCallDelegation,
  carveFanOutReservations,
  carveSingleChildReservation,
  normalizeCallDelegation,
  normalizeDelegationUsage,
} from './call-delegation-contract.js';
import {
  collectDelegatedAncestorSignatures,
} from './call-nested-invocation-custody.js';

const INITIAL_ORDINAL = 1;

function minOptionalBound(localBound, delegatedBound) {
  const hasLocal = Number.isSafeInteger(localBound) && localBound >= 0;
  const hasDelegated =
    Number.isSafeInteger(delegatedBound) && delegatedBound >= 0;
  if (hasLocal && hasDelegated) return Math.min(localBound, delegatedBound);
  if (hasDelegated) return delegatedBound;
  if (hasLocal) return localBound;
  return undefined;
}

function resolveBridgeStateLimits(config, rawCallCell) {
  const delegation = normalizeCallDelegation(rawCallCell);
  if (!delegation) {
    return {
      callBudgetLimit: config.maxNestedCalls,
      concurrencyLimit: config.maxFanOutConcurrency,
      delegatedSubtree: false,
      maxNestedDepth: config.maxNestedDepth,
      partialByteLimit: config.maxTotalPartialBytes,
    };
  }
  const callBudgetLimit = delegation.nestedCallBudget !== undefined ?
    Math.min(config.maxNestedCalls, delegation.nestedCallBudget) :
    config.maxNestedCalls;
  const maxNestedDepth = delegation.maxNestedDepth !== undefined ?
    Math.min(config.maxNestedDepth, delegation.maxNestedDepth) :
    config.maxNestedDepth;
  const concurrencyLimit = delegation.maxConcurrentChildren !== undefined ?
    Math.min(config.maxFanOutConcurrency, delegation.maxConcurrentChildren) :
    config.maxFanOutConcurrency;
  return {
    callBudgetLimit,
    concurrencyLimit,
    delegatedSubtree: true,
    maxNestedDepth,
    partialByteLimit: minOptionalBound(
      config.maxTotalPartialBytes,
      delegation.remainingPartialBytes,
    ),
  };
}

function createBridgeInvocationState(limits, deadlineMs) {
  return {
    activeControllers: new Map(),
    activeDelegations: new Map(),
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
    deadlineMs,
    delegatedSubtree: limits.delegatedSubtree,
    fanOutGroups: [],
    inFlight: 0,
    maxConcurrentObserved: 0,
    maxNestedDepth: limits.maxNestedDepth,
    nextFanOutGroupOrdinal: 1,
    nextOrdinal: INITIAL_ORDINAL,
    partialByteLimit: limits.partialByteLimit,
    reservedConcurrency: 0,
    totalEmittedPartialBytes: 0,
  };
}

function isStateReclaimable(state, nowMs) {
  if (state.inFlight > 0) return false;
  if (state.closed) return true;
  return Number.isFinite(state.deadlineMs) && nowMs >= state.deadlineMs;
}

function reclaimIdleBridgeStates(
  invocationStates,
  rememberCompleted,
  snapshotTrace,
  nowMs,
) {
  for (const [key, state] of invocationStates.entries()) {
    if (isStateReclaimable(state, nowMs)) {
      rememberCompleted(key, snapshotTrace(key, state));
      invocationStates.delete(key);
    }
  }
}

function admitBridgeInvocationState({
  createFailure,
  deadlineMs,
  invocationStates,
  limits,
  maxTrackedInvocations,
  nowMs,
  rememberCompleted,
  snapshotTrace,
  stateKey,
}) {
  const existing = invocationStates.get(stateKey);
  if (existing) {
    if (Number.isFinite(deadlineMs) &&
        (!Number.isFinite(existing.deadlineMs) ||
          deadlineMs < existing.deadlineMs)) {
      existing.deadlineMs = deadlineMs;
    }
    return existing;
  }
  if (invocationStates.size >= maxTrackedInvocations) {
    reclaimIdleBridgeStates(
      invocationStates, rememberCompleted, snapshotTrace, nowMs,
    );
  }
  if (invocationStates.size >= maxTrackedInvocations) {
    throw createFailure(HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE, true);
  }
  const state = createBridgeInvocationState(limits, deadlineMs);
  invocationStates.set(stateKey, state);
  return state;
}

function resolveBridgeStateContext({
  config,
  createFailure,
  deadlineMs,
  invocation,
  invocationStates,
  lineage,
  maxTrackedInvocations,
  nowMs,
  rememberCompleted,
  snapshotTrace,
}) {
  const existingRoot = invocationStates.get(lineage.rootInvocationId);
  const parentDelegation = existingRoot?.activeDelegations.get(
    lineage.parentBaseInvocationId,
  ) || null;
  if (existingRoot && parentDelegation) {
    return {
      parentDelegation,
      state: existingRoot,
      stateKey: lineage.rootInvocationId,
    };
  }
  const limits = resolveBridgeStateLimits(config, invocation?.callCell);
  const stateKey = limits.delegatedSubtree ?
    lineage.parentInvocationId :
    lineage.rootInvocationId;
  const state = admitBridgeInvocationState({
    createFailure,
    deadlineMs,
    invocationStates,
    limits,
    maxTrackedInvocations,
    nowMs,
    rememberCompleted,
    snapshotTrace,
    stateKey,
  });
  return {parentDelegation: null, state, stateKey};
}

function createDelegationRecord(carved, parentDelegation) {
  return {
    activeConcurrency: 0,
    carvedCalls: carved.carvedCalls,
    carvedConcurrency: carved.carvedConcurrency,
    carvedPartialBytes: carved.carvedPartialBytes,
    consumedCalls: 0,
    consumedPartialBytes: 0,
    parentDelegation,
    reservedCalls: 0,
    reservedPartialBytes: 0,
    usedLocally: false,
  };
}

function reserveUnderParentDelegation(
  parentDelegation,
  canDescend,
  createFailure,
) {
  parentDelegation.usedLocally = true;
  if (parentDelegation.activeConcurrency + 1 >
      parentDelegation.carvedConcurrency) {
    throw createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  }
  if (parentDelegation.carvedPartialBytes !== undefined &&
      parentDelegation.consumedPartialBytes +
        parentDelegation.reservedPartialBytes >=
        parentDelegation.carvedPartialBytes) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
  if (parentDelegation.consumedCalls + parentDelegation.reservedCalls + 1 >
      parentDelegation.carvedCalls) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
  parentDelegation.consumedCalls += 1;
  parentDelegation.activeConcurrency += 1;
  const remainingCalls = parentDelegation.carvedCalls -
    parentDelegation.consumedCalls -
    parentDelegation.reservedCalls;
  const remainingConcurrency = parentDelegation.carvedConcurrency -
    parentDelegation.activeConcurrency;
  const remainingPartialBytes =
    parentDelegation.carvedPartialBytes !== undefined ?
      Math.max(
        0,
        parentDelegation.carvedPartialBytes -
          parentDelegation.consumedPartialBytes -
          parentDelegation.reservedPartialBytes,
      ) :
      undefined;
  const carved = carveSingleChildReservation({
    canDescend,
    concurrencyBound: parentDelegation.carvedConcurrency,
    remainingCalls,
    remainingConcurrency,
    remainingPartialBytes,
  });
  parentDelegation.reservedCalls += carved.carvedCalls;
  parentDelegation.activeConcurrency += carved.carvedConcurrency;
  if (carved.carvedPartialBytes !== undefined) {
    parentDelegation.reservedPartialBytes += carved.carvedPartialBytes;
  }
  return createDelegationRecord(carved, parentDelegation);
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

function reserveSingleChildBudget({
  canDescend,
  config,
  createFailure,
  lineage,
  parentDelegation,
  state,
}) {
  if (parentDelegation) {
    return reserveUnderParentDelegation(
      parentDelegation, canDescend, createFailure,
    );
  }
  assertSingleCallConcurrency(state, lineage, config, createFailure);
  if (state.partialByteLimit !== undefined &&
      state.bytesSpent + state.bytesReserved >= state.partialByteLimit) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
  if (state.callsSpent + state.callsReserved + 1 > state.callBudgetLimit) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
  state.callsSpent += 1;
  state.reservedConcurrency += 1;
  const remainingCalls =
    state.callBudgetLimit - state.callsSpent - state.callsReserved;
  const remainingConcurrency =
    state.concurrencyLimit - state.reservedConcurrency;
  const remainingPartialBytes = state.partialByteLimit !== undefined ?
    Math.max(0, state.partialByteLimit - state.bytesSpent - state.bytesReserved) :
    undefined;
  const carved = carveSingleChildReservation({
    canDescend,
    concurrencyBound: lineage.isCallMode ?
      state.concurrencyLimit :
      config.maxConcurrentCalls,
    remainingCalls,
    remainingConcurrency,
    remainingPartialBytes,
  });
  state.callsReserved += carved.carvedCalls;
  state.reservedConcurrency += carved.carvedConcurrency;
  if (carved.carvedPartialBytes !== undefined) {
    state.bytesReserved += carved.carvedPartialBytes;
  }
  return createDelegationRecord(carved, null);
}

function reserveFanOutBudgets({
  branchCount,
  canDescend,
  createFailure,
  effectiveBound,
  state,
}) {
  if (state.concurrencyViolated ||
      branchCount > effectiveBound ||
      state.inFlight + branchCount > state.concurrencyLimit ||
      state.reservedConcurrency + branchCount > state.concurrencyLimit) {
    throw createFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
  }
  if (state.partialByteLimit !== undefined &&
      state.bytesSpent + state.bytesReserved >= state.partialByteLimit) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
  if (state.callsSpent + state.callsReserved + branchCount >
      state.callBudgetLimit) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
  state.callsSpent += branchCount;
  state.reservedConcurrency += branchCount;
  const remainingCalls =
    state.callBudgetLimit - state.callsSpent - state.callsReserved;
  const remainingConcurrency =
    state.concurrencyLimit - state.reservedConcurrency;
  const remainingPartialBytes = state.partialByteLimit !== undefined ?
    Math.max(0, state.partialByteLimit - state.bytesSpent - state.bytesReserved) :
    undefined;
  const carvedList = carveFanOutReservations({
    branchCount,
    canDescend,
    remainingCalls,
    remainingConcurrency,
    remainingPartialBytes,
  });
  return carvedList.map((carved) => {
    state.callsReserved += carved.carvedCalls;
    state.reservedConcurrency += carved.carvedConcurrency;
    if (carved.carvedPartialBytes !== undefined) {
      state.bytesReserved += carved.carvedPartialBytes;
    }
    return createDelegationRecord(carved, null);
  });
}

function resolveSettledDescendantUsage(record, custody) {
  if (record.usedLocally) {
    return {
      descendantBytes: record.consumedPartialBytes,
      descendantCalls: record.consumedCalls,
    };
  }
  const usage = normalizeDelegationUsage(custody?.delegationUsage);
  return {
    descendantBytes: usage.consumedPartialBytes,
    descendantCalls: Math.min(record.carvedCalls, usage.consumedCalls),
  };
}

function releaseChildReservation(allocation, custody) {
  if (allocation.reservationReleased || !allocation.delegationRecord) {
    return;
  }
  allocation.reservationReleased = true;
  const record = allocation.delegationRecord;
  const directBytes = Number.isSafeInteger(custody?.emittedPartialBytes) ?
    custody.emittedPartialBytes :
    0;
  const {descendantBytes, descendantCalls} =
    resolveSettledDescendantUsage(record, custody);
  const totalBytes = directBytes + descendantBytes;
  allocation.state.activeDelegations.delete(allocation.childInvocationId);
  const parent = record.parentDelegation;
  if (parent) {
    parent.reservedCalls = Math.max(0, parent.reservedCalls - record.carvedCalls);
    parent.consumedCalls += descendantCalls;
    parent.activeConcurrency = Math.max(
      0, parent.activeConcurrency - (1 + record.carvedConcurrency),
    );
    if (record.carvedPartialBytes !== undefined) {
      parent.reservedPartialBytes = Math.max(
        0, parent.reservedPartialBytes - record.carvedPartialBytes,
      );
    }
    parent.consumedPartialBytes += totalBytes;
    return;
  }
  const state = allocation.state;
  state.callsReserved = Math.max(0, state.callsReserved - record.carvedCalls);
  state.callsSpent += descendantCalls;
  state.reservedConcurrency = Math.max(
    0, state.reservedConcurrency - (1 + record.carvedConcurrency),
  );
  if (record.carvedPartialBytes !== undefined) {
    state.bytesReserved = Math.max(
      0, state.bytesReserved - record.carvedPartialBytes,
    );
  }
  state.bytesSpent += totalBytes;
  state.totalEmittedPartialBytes = state.bytesSpent;
}

function attachChildDelegation({
  argumentsJson,
  childInvocationId,
  delegationRecord,
  invocation,
  lineage,
  name,
  state,
}) {
  state.activeDelegations.set(childInvocationId, delegationRecord);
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

export {
  attachChildDelegation,
  releaseChildReservation,
  reserveFanOutBudgets,
  reserveSingleChildBudget,
  resolveBridgeStateContext,
};
