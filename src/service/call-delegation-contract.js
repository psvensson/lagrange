/**
 * Bounded multi-node delegation reservation conservation contract for nested
 * Call Cell invocations.
 *
 * Enforces strict conservation across physical node hops and multi-shard plans
 * with zero central per-child mutation:
 *   - call budget: k + sum(carved_i) <= remainingCalls
 *   - partial bytes: sum(carvedBytes_i) <= remainingPartialBytes
 *   - concurrency slots: k + sum(carvedConcurrency_i) <= remainingConcurrency
 *   - ancestor signatures: immutable canonical chain for cross-node cycle refusal
 *   - usage reclamation: unused carved calls/bytes return ONLY when
 *     authoritative usage is reported or non-execution is proven; unverified
 *     failures never refund carved budget.
 */

const CALL_DELEGATION_USAGE_ZERO = Object.freeze({
  consumedCalls: 0,
  consumedPartialBytes: 0,
});
const EMPTY_ANCESTOR_SIGNATURES = Object.freeze([]);

function nonNegativeSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positiveSafeInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function normalizeAncestorSignatures(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return EMPTY_ANCESTOR_SIGNATURES;
  }
  const filtered = raw.filter(
    (entry) => typeof entry === 'string' && entry.length > 0,
  );
  return Object.freeze(filtered);
}

function normalizeDelegationUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return CALL_DELEGATION_USAGE_ZERO;
  }
  const consumedCalls = nonNegativeSafeInt(raw.consumedCalls) ?? 0;
  const consumedPartialBytes = nonNegativeSafeInt(raw.consumedPartialBytes) ?? 0;
  return Object.freeze({consumedCalls, consumedPartialBytes});
}

function readStringOrNull(value) {
  return typeof value === 'string' ? value : null;
}

function collectWireLimitFields(raw) {
  const fields = {};
  const initialCallOrdinal = positiveSafeInt(raw.initialCallOrdinal);
  const nestedCallBudget = nonNegativeSafeInt(raw.nestedCallBudget);
  const maxNestedDepth = positiveSafeInt(raw.maxNestedDepth);
  const maxConcurrentChildren = nonNegativeSafeInt(raw.maxConcurrentChildren);
  const remainingPartialBytes = nonNegativeSafeInt(raw.remainingPartialBytes);
  if (initialCallOrdinal !== null) {
    fields.initialCallOrdinal = initialCallOrdinal;
  }
  if (nestedCallBudget !== null) fields.nestedCallBudget = nestedCallBudget;
  if (maxNestedDepth !== null) fields.maxNestedDepth = maxNestedDepth;
  if (maxConcurrentChildren !== null) {
    fields.maxConcurrentChildren = maxConcurrentChildren;
  }
  if (remainingPartialBytes !== null) {
    fields.remainingPartialBytes = remainingPartialBytes;
  }
  return fields;
}

function extractWireCallBudgetLimits(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const limitFields = collectWireLimitFields(raw);
  const delegated = raw.delegated === true;
  if (!delegated && Object.keys(limitFields).length === 0) {
    return null;
  }
  return Object.freeze({
    ancestorSignatures: normalizeAncestorSignatures(raw.ancestorSignatures),
    delegated,
    ...limitFields,
    parentNodeId: readStringOrNull(raw.parentNodeId),
    parentPartitionId: readStringOrNull(raw.parentPartitionId),
    parentReplicaId: readStringOrNull(raw.parentReplicaId),
    rootInvocationId: readStringOrNull(raw.rootInvocationId),
  });
}

function buildRootCallDelegation(callCellBudgets) {
  const nestedCallBudget = nonNegativeSafeInt(callCellBudgets?.nestedCallBudget);
  const maxConcurrentChildren = nonNegativeSafeInt(
    callCellBudgets?.maxConcurrentChildren,
  );
  const remainingPartialBytes = nonNegativeSafeInt(
    callCellBudgets?.remainingPartialBytes,
  );
  const maxNestedDepth = positiveSafeInt(callCellBudgets?.maxNestedDepth);
  return Object.freeze({
    ancestorSignatures: EMPTY_ANCESTOR_SIGNATURES,
    delegated: false,
    ...(maxConcurrentChildren !== null ? {maxConcurrentChildren} : {}),
    ...(maxNestedDepth !== null ? {maxNestedDepth} : {}),
    ...(nestedCallBudget !== null ? {nestedCallBudget} : {}),
    ...(remainingPartialBytes !== null ? {remainingPartialBytes} : {}),
  });
}

function carveSingleChildCalls(remainingCalls, canDescend, concurrencyBound) {
  if (!canDescend || remainingCalls <= 0) return 0;
  if (concurrencyBound <= 1) return remainingCalls;
  return Math.ceil(remainingCalls / 2);
}

function carveSingleChildConcurrency(
  freeConcurrency,
  carvedCalls,
  concurrencyBound,
) {
  if (carvedCalls <= 0 || freeConcurrency <= 0) return 0;
  if (concurrencyBound <= 1 || freeConcurrency === 1) {
    return Math.min(carvedCalls, freeConcurrency);
  }
  return Math.min(carvedCalls, Math.ceil(freeConcurrency / 2));
}

function carveSingleChildBytes(remainingPartialBytes, concurrencyBound) {
  if (remainingPartialBytes === undefined || remainingPartialBytes === null) {
    return undefined;
  }
  if (remainingPartialBytes <= 0) return 0;
  if (concurrencyBound <= 1) return remainingPartialBytes;
  return Math.ceil(remainingPartialBytes / 2);
}

function carveSingleChildReservation({
  canDescend,
  concurrencyBound,
  remainingCalls,
  remainingConcurrency,
  remainingPartialBytes,
}) {
  const carvedCalls = carveSingleChildCalls(
    remainingCalls, canDescend, concurrencyBound,
  );
  const carvedConcurrency = carveSingleChildConcurrency(
    remainingConcurrency, carvedCalls, concurrencyBound,
  );
  const carvedPartialBytes = carveSingleChildBytes(
    remainingPartialBytes, concurrencyBound,
  );
  return Object.freeze({
    carvedCalls,
    carvedConcurrency,
    carvedPartialBytes,
  });
}

function splitNonNegativeAcross(total, count) {
  const shares = [];
  const base = Math.floor(total / count);
  const remainder = total % count;
  for (let i = 0; i < count; i += 1) {
    shares.push(base + (i < remainder ? 1 : 0));
  }
  return shares;
}

function carveFanOutReservations({
  branchCount,
  canDescend,
  remainingCalls,
  remainingConcurrency,
  remainingPartialBytes,
}) {
  const callShares = canDescend && remainingCalls > 0 ?
    splitNonNegativeAcross(remainingCalls, branchCount) :
    new Array(branchCount).fill(0);
  const concShares = canDescend && remainingConcurrency > 0 ?
    splitNonNegativeAcross(remainingConcurrency, branchCount) :
    new Array(branchCount).fill(0);
  const byteShares =
    remainingPartialBytes !== undefined && remainingPartialBytes !== null ?
      splitNonNegativeAcross(Math.max(0, remainingPartialBytes), branchCount) :
      null;
  // A branch granted 0 concurrency slots cannot invoke descendants; keep its
  // unspendable call share unreserved in the parent instead of trapping it.
  return callShares.map((rawCalls, index) => {
    const carvedCalls = concShares[index] > 0 ? rawCalls : 0;
    return Object.freeze({
      carvedCalls,
      carvedConcurrency: Math.min(carvedCalls, concShares[index]),
      carvedPartialBytes: byteShares === null ? undefined : byteShares[index],
    });
  });
}

function buildWireCallDelegation({
  ancestorSignatures,
  carvedCalls,
  carvedConcurrency,
  carvedPartialBytes,
  maxNestedDepth,
  parentInvocation,
  rootInvocationId,
}) {
  return Object.freeze({
    ancestorSignatures: normalizeAncestorSignatures(ancestorSignatures),
    delegated: true,
    maxConcurrentChildren: Math.max(0, carvedConcurrency),
    maxNestedDepth,
    nestedCallBudget: Math.max(0, carvedCalls),
    parentNodeId: parentInvocation?.executingNodeId ?? null,
    parentPartitionId: parentInvocation?.executingPartitionId ?? null,
    parentReplicaId: parentInvocation?.executingReplicaId ?? null,
    ...(carvedPartialBytes !== undefined ?
      {remainingPartialBytes: Math.max(0, carvedPartialBytes)} :
      {}),
    rootInvocationId: rootInvocationId ?? null,
  });
}

function assignDefinedSliceLimits(target, slice) {
  if (slice.initialCallOrdinal !== undefined) {
    target.initialCallOrdinal = slice.initialCallOrdinal;
  }
  if (slice.maxConcurrentChildren !== undefined) {
    target.maxConcurrentChildren = slice.maxConcurrentChildren;
  }
  if (slice.maxNestedDepth !== undefined) {
    target.maxNestedDepth = slice.maxNestedDepth;
  }
  if (slice.remainingPartialBytes !== undefined) {
    target.remainingPartialBytes = slice.remainingPartialBytes;
  }
}

function mergeDispatchedCallCell(baseBudgets, slice) {
  if (!slice) {
    return baseBudgets;
  }
  const baseNested = nonNegativeSafeInt(baseBudgets?.nestedCallBudget) ?? 0;
  const sliceNested = nonNegativeSafeInt(slice.nestedCallBudget);
  const effectiveNested = sliceNested !== null ?
    Math.min(baseNested, sliceNested) :
    baseNested;
  const merged = {...baseBudgets, nestedCallBudget: effectiveNested};
  assignDefinedSliceLimits(merged, slice);
  if (slice.delegated === true) {
    merged.ancestorSignatures = slice.ancestorSignatures;
    merged.delegated = true;
    merged.parentNodeId = slice.parentNodeId ?? null;
    merged.parentPartitionId = slice.parentPartitionId ?? null;
    merged.parentReplicaId = slice.parentReplicaId ?? null;
    merged.rootInvocationId = slice.rootInvocationId ?? null;
  }
  return Object.freeze(merged);
}

function carveShardShare(remaining, divisor) {
  if (remaining <= 0) return 0;
  if (divisor <= 1) return remaining;
  return Math.ceil(remaining / divisor);
}

function resolveShardSliceUsage(lease, rawUsage, outcome) {
  if (outcome.hasAuthoritativeUsage) {
    return normalizeDelegationUsage(rawUsage);
  }
  if (outcome.executionProvenAbsent) {
    return CALL_DELEGATION_USAGE_ZERO;
  }
  return Object.freeze({
    consumedCalls: lease.shardCalls,
    consumedPartialBytes: lease.shardBytes !== undefined ? lease.shardBytes : 0,
  });
}

function createShardDelegationPool(
  rawDelegation,
  shardCount,
  maxConcurrentShards = shardCount,
) {
  const delegation = extractWireCallBudgetLimits(rawDelegation);
  if (!delegation) {
    return null;
  }
  const hasConcurrencyCap = delegation.maxConcurrentChildren !== undefined;
  const boundedShardCount = Math.max(1, shardCount);
  const configuredWave =
    positiveSafeInt(maxConcurrentShards) ?? boundedShardCount;
  const maxParallelShards = resolveDelegatedShardLimit(
    delegation,
    Math.min(boundedShardCount, configuredWave),
  );
  const state = {
    activeShards: 0,
    consumedCalls: 0,
    consumedPartialBytes: 0,
    remainingBytes: delegation.remainingPartialBytes,
    remainingCalls: delegation.nestedCallBudget ?? 0,
    remainingConcurrency: hasConcurrencyCap ?
      delegation.maxConcurrentChildren :
      undefined,
    unadmittedShards: boundedShardCount,
  };

  function acquireForShard(baseCallCell) {
    const remainingParallelSlots = Math.max(
      1, maxParallelShards - state.activeShards,
    );
    const divisor = Math.max(
      1, Math.min(state.unadmittedShards, remainingParallelSlots),
    );
    state.unadmittedShards = Math.max(0, state.unadmittedShards - 1);
    state.activeShards += 1;
    const rawShardConcurrency = hasConcurrencyCap ?
      carveShardShare(state.remainingConcurrency, divisor) :
      undefined;
    const shardCalls = hasConcurrencyCap && rawShardConcurrency === 0 ?
      0 :
      carveShardShare(state.remainingCalls, divisor);
    const shardConcurrency = hasConcurrencyCap ?
      Math.min(shardCalls, rawShardConcurrency) :
      undefined;
    const shardBytes = state.remainingBytes !== undefined ?
      carveShardShare(state.remainingBytes, divisor) :
      undefined;
    state.remainingCalls -= shardCalls;
    if (hasConcurrencyCap) {
      state.remainingConcurrency -= shardConcurrency;
    }
    if (shardBytes !== undefined) {
      state.remainingBytes -= shardBytes;
    }
    const slice = Object.freeze({
      ...delegation,
      ...(hasConcurrencyCap ? {maxConcurrentChildren: shardConcurrency} : {}),
      nestedCallBudget: shardCalls,
      ...(shardBytes !== undefined ? {remainingPartialBytes: shardBytes} : {}),
    });
    return {
      callCell: mergeDispatchedCallCell(baseCallCell, slice),
      shardBytes,
      shardCalls,
      shardConcurrency,
      slice,
    };
  }

  function releaseFromShard(lease, rawUsage, outcome = {}) {
    if (!lease) return;
    state.activeShards = Math.max(0, state.activeShards - 1);
    const usage = resolveShardSliceUsage(lease, rawUsage, outcome);
    state.consumedCalls += usage.consumedCalls;
    state.remainingCalls = Math.max(
      0, state.remainingCalls + lease.shardCalls - usage.consumedCalls,
    );
    if (hasConcurrencyCap) {
      state.remainingConcurrency += lease.shardConcurrency;
    }
    state.consumedPartialBytes += usage.consumedPartialBytes;
    if (lease.shardBytes !== undefined) {
      state.remainingBytes = Math.max(
        0,
        state.remainingBytes + lease.shardBytes - usage.consumedPartialBytes,
      );
    }
  }

  function getTotalUsage() {
    return Object.freeze({
      consumedCalls: state.consumedCalls,
      consumedPartialBytes: state.consumedPartialBytes,
    });
  }

  return Object.freeze({
    acquireForShard,
    getTotalUsage,
    releaseFromShard,
  });
}

function buildPageCallCell(baseCallCell, lease, consumedCalls, consumedBytes) {
  const initialCallOrdinal = 1 + Math.max(0, consumedCalls);
  if (!lease) {
    return Object.freeze({...baseCallCell, initialCallOrdinal});
  }
  const remainingCalls = Math.max(0, lease.shardCalls - consumedCalls);
  const remainingBytes = lease.shardBytes !== undefined ?
    Math.max(0, lease.shardBytes - consumedBytes) :
    undefined;
  const remainingConcurrency = lease.shardConcurrency !== undefined ?
    Math.min(remainingCalls, lease.shardConcurrency) :
    undefined;
  const pageSlice = Object.freeze({
    ...lease.slice,
    initialCallOrdinal,
    ...(remainingConcurrency !== undefined ?
      {maxConcurrentChildren: remainingConcurrency} :
      {}),
    nestedCallBudget: remainingCalls,
    ...(remainingBytes !== undefined ?
      {remainingPartialBytes: remainingBytes} :
      {}),
  });
  return mergeDispatchedCallCell(baseCallCell, pageSlice);
}

function resolveDelegatedShardLimit(rawDelegation, configuredLimit) {
  const delegation = extractWireCallBudgetLimits(rawDelegation);
  if (!delegation || delegation.delegated !== true) return configuredLimit;
  const calls = delegation.nestedCallBudget;
  const conc = delegation.maxConcurrentChildren;
  if (calls === 0 || conc === 0) {
    return configuredLimit;
  }
  let limit = configuredLimit;
  if (calls !== undefined && calls > 0) {
    limit = Math.min(limit, calls);
  }
  if (conc !== undefined && conc > 0) {
    limit = Math.min(limit, conc);
  }
  return Math.max(1, limit);
}

function createPagedShardUsageTracker() {
  return {
    consumedCalls: 0,
    consumedPartialBytes: 0,
    hasAuthoritativeUsage: false,
    lastError: null,
    unverifiedFailure: false,
  };
}

function recordPagedDeliveryUsage(tracker, delivery) {
  if (delivery?.delegationUsage !== undefined) {
    const usage = normalizeDelegationUsage(delivery.delegationUsage);
    tracker.consumedCalls += usage.consumedCalls;
    tracker.consumedPartialBytes += usage.consumedPartialBytes;
    tracker.hasAuthoritativeUsage = true;
    return;
  }
  tracker.unverifiedFailure = true;
}

function recordPagedErrorUsage(tracker, pageError, executionProvenAbsent) {
  tracker.lastError = pageError;
  if (pageError?.delegationUsage !== undefined) {
    const usage = normalizeDelegationUsage(pageError.delegationUsage);
    tracker.consumedCalls += usage.consumedCalls;
    tracker.consumedPartialBytes += usage.consumedPartialBytes;
    tracker.hasAuthoritativeUsage = true;
  } else if (!executionProvenAbsent) {
    tracker.unverifiedFailure = true;
  }
}

function releasePagedShardLease(
  delegationPool,
  lease,
  tracker,
  provesNoExecution,
) {
  if (!delegationPool || !lease) return;
  if (tracker.unverifiedFailure) {
    const billedBytes = lease.shardBytes !== undefined ?
      Math.max(tracker.consumedPartialBytes, lease.shardBytes) :
      tracker.consumedPartialBytes;
    delegationPool.releaseFromShard(
      lease,
      {
        consumedCalls: Math.max(tracker.consumedCalls, lease.shardCalls),
        consumedPartialBytes: billedBytes,
      },
      {hasAuthoritativeUsage: true},
    );
    return;
  }
  const executionProvenAbsent = tracker.lastError !== null &&
    provesNoExecution(tracker.lastError);
  delegationPool.releaseFromShard(
    lease,
    {
      consumedCalls: tracker.consumedCalls,
      consumedPartialBytes: tracker.consumedPartialBytes,
    },
    {
      executionProvenAbsent,
      hasAuthoritativeUsage: tracker.hasAuthoritativeUsage,
    },
  );
}

export {
  CALL_DELEGATION_USAGE_ZERO,
  buildPageCallCell,
  buildRootCallDelegation,
  buildWireCallDelegation,
  carveFanOutReservations,
  carveSingleChildReservation,
  createPagedShardUsageTracker,
  createShardDelegationPool,
  extractWireCallBudgetLimits,
  normalizeDelegationUsage,
  recordPagedDeliveryUsage,
  recordPagedErrorUsage,
  releasePagedShardLease,
  resolveDelegatedShardLimit,
};
