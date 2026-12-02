/**
 * Bounded multi-node delegation reservation conservation contract for nested
 * Call Cell invocations.
 *
 * Enforces strict conservation across physical node hops with zero central
 * per-child mutation:
 *   - call budget: k + sum(carved_i) <= remainingCalls
 *   - partial bytes: sum(carvedBytes_i) <= remainingPartialBytes
 *   - concurrency slots: k + sum(carvedConcurrency_i) <= remainingConcurrency
 *   - ancestor signatures: immutable canonical chain for cross-node cycle refusal
 *   - usage reclamation: unused carved calls/bytes return to the parent on settle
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
  const filtered = raw.filter((entry) => typeof entry === 'string' && entry.length > 0);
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

function normalizeCallDelegation(raw) {
  if (!raw || typeof raw !== 'object' || raw.delegated !== true) {
    return null;
  }
  const nestedCallBudget = nonNegativeSafeInt(raw.nestedCallBudget);
  const maxNestedDepth = positiveSafeInt(raw.maxNestedDepth);
  const maxConcurrentChildren = nonNegativeSafeInt(raw.maxConcurrentChildren);
  const remainingPartialBytes = nonNegativeSafeInt(raw.remainingPartialBytes);
  return Object.freeze({
    ancestorSignatures: normalizeAncestorSignatures(raw.ancestorSignatures),
    delegated: true,
    ...(maxConcurrentChildren !== null ? {maxConcurrentChildren} : {}),
    ...(maxNestedDepth !== null ? {maxNestedDepth} : {}),
    ...(nestedCallBudget !== null ? {nestedCallBudget} : {}),
    parentNodeId: typeof raw.parentNodeId === 'string' ? raw.parentNodeId : null,
    parentPartitionId:
      typeof raw.parentPartitionId === 'string' ? raw.parentPartitionId : null,
    parentReplicaId:
      typeof raw.parentReplicaId === 'string' ? raw.parentReplicaId : null,
    ...(remainingPartialBytes !== null ? {remainingPartialBytes} : {}),
    rootInvocationId:
      typeof raw.rootInvocationId === 'string' ? raw.rootInvocationId : null,
  });
}

function carveSingleChildCalls(remainingCalls, canDescend, concurrencyBound) {
  if (!canDescend || remainingCalls <= 0) return 0;
  if (concurrencyBound <= 1) return remainingCalls;
  return Math.ceil(remainingCalls / 2);
}

function carveSingleChildConcurrency(freeConcurrency, carvedCalls) {
  if (carvedCalls <= 0 || freeConcurrency <= 0) return 0;
  if (freeConcurrency === 1) return 1;
  return Math.min(carvedCalls, Math.floor(freeConcurrency / 2));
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
    remainingConcurrency, carvedCalls,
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
  return callShares.map((carvedCalls, index) => Object.freeze({
    carvedCalls,
    carvedConcurrency: Math.min(carvedCalls, concShares[index]),
    carvedPartialBytes: byteShares === null ? undefined : byteShares[index],
  }));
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

function mergeDispatchedCallCell(baseBudgets, delegation) {
  if (!delegation) {
    return baseBudgets;
  }
  const baseNested = nonNegativeSafeInt(baseBudgets?.nestedCallBudget) ?? 0;
  const delegatedNested = nonNegativeSafeInt(delegation.nestedCallBudget);
  const effectiveNested = delegatedNested !== null ?
    Math.min(baseNested, delegatedNested) :
    baseNested;
  return Object.freeze({
    ...baseBudgets,
    ancestorSignatures: delegation.ancestorSignatures,
    delegated: true,
    ...(delegation.maxConcurrentChildren !== undefined ?
      {maxConcurrentChildren: delegation.maxConcurrentChildren} :
      {}),
    ...(delegation.maxNestedDepth !== undefined ?
      {maxNestedDepth: delegation.maxNestedDepth} :
      {}),
    nestedCallBudget: effectiveNested,
    parentNodeId: delegation.parentNodeId ?? null,
    parentPartitionId: delegation.parentPartitionId ?? null,
    parentReplicaId: delegation.parentReplicaId ?? null,
    ...(delegation.remainingPartialBytes !== undefined ?
      {remainingPartialBytes: delegation.remainingPartialBytes} :
      {}),
    rootInvocationId: delegation.rootInvocationId ?? null,
  });
}

function carveShardShare(remaining, divisor) {
  if (remaining <= 0) return 0;
  if (divisor <= 1) return remaining;
  return Math.ceil(remaining / divisor);
}

function createShardDelegationPool(rawDelegation, shardCount, maxConcurrent) {
  const delegation = normalizeCallDelegation(rawDelegation);
  if (!delegation) {
    return null;
  }
  const state = {
    consumedCalls: 0,
    consumedPartialBytes: 0,
    remainingBytes: delegation.remainingPartialBytes,
    remainingCalls: delegation.nestedCallBudget ?? 0,
    remainingConcurrency: delegation.maxConcurrentChildren ?? 0,
    remainingShards: Math.max(1, shardCount),
  };
  const maxParallel = Math.max(1, maxConcurrent);

  function acquireForShard(baseCallCell) {
    const divisor = Math.min(state.remainingShards, maxParallel);
    const shardCalls = carveShardShare(state.remainingCalls, divisor);
    const shardConcurrency = Math.min(
      shardCalls,
      carveShardShare(state.remainingConcurrency, divisor),
    );
    const shardBytes = state.remainingBytes !== undefined ?
      carveShardShare(state.remainingBytes, divisor) :
      undefined;
    state.remainingCalls -= shardCalls;
    state.remainingConcurrency -= shardConcurrency;
    if (shardBytes !== undefined) {
      state.remainingBytes -= shardBytes;
    }
    const slice = Object.freeze({
      ...delegation,
      maxConcurrentChildren: shardConcurrency,
      nestedCallBudget: shardCalls,
      ...(shardBytes !== undefined ? {remainingPartialBytes: shardBytes} : {}),
    });
    return {
      callCell: mergeDispatchedCallCell(baseCallCell, slice),
      shardBytes,
      shardCalls,
      shardConcurrency,
    };
  }

  function releaseFromShard(lease, rawUsage) {
    if (!lease) return;
    const usage = normalizeDelegationUsage(rawUsage);
    const billedCalls = Math.min(lease.shardCalls, usage.consumedCalls);
    state.consumedCalls += billedCalls;
    state.remainingCalls += lease.shardCalls - billedCalls;
    state.remainingConcurrency += lease.shardConcurrency;
    state.consumedPartialBytes += usage.consumedPartialBytes;
    if (lease.shardBytes !== undefined) {
      const billedBytes = Math.min(lease.shardBytes, usage.consumedPartialBytes);
      state.remainingBytes += lease.shardBytes - billedBytes;
    }
    state.remainingShards = Math.max(1, state.remainingShards - 1);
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

function resolveDelegatedShardLimit(rawDelegation, configuredLimit) {
  const delegation = normalizeCallDelegation(rawDelegation);
  if (!delegation) return configuredLimit;
  const calls = delegation.nestedCallBudget;
  const conc = delegation.maxConcurrentChildren;
  if (calls === undefined || conc === undefined || calls <= 0 || conc <= 0) {
    return configuredLimit;
  }
  return Math.max(1, Math.min(configuredLimit, calls, conc));
}

export {
  CALL_DELEGATION_USAGE_ZERO,
  buildWireCallDelegation,
  carveFanOutReservations,
  carveSingleChildReservation,
  createShardDelegationPool,
  mergeDispatchedCallCell,
  normalizeCallDelegation,
  normalizeDelegationUsage,
  resolveDelegatedShardLimit,
};
