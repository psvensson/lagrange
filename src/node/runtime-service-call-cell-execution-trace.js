/**
 * What a Call Cell receiver reports about one invocation's execution: the
 * delegation usage and execution trace carried on a result or along an error's
 * cause chain, and the frozen receiver-side execution trace it returns.
 */

const MAX_ERROR_CAUSE_DEPTH = 4;

function extractFailureDelegationUsage(error, bridgeUsage) {
  let cursor = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH && cursor; depth += 1) {
    if (cursor.delegationUsage) {
      return {present: true, usage: cursor.delegationUsage};
    }
    cursor = cursor.cause;
  }
  if (bridgeUsage) {
    return {present: true, usage: bridgeUsage};
  }
  return {present: false};
}

function safeIntOrZero(value) {
  return Number.isSafeInteger(value) ? value : 0;
}

function frozenListOrEmpty(value) {
  return Object.freeze(Array.isArray(value) ? [...value] : []);
}

function extractExecutionTrace(source, bridgeUsage) {
  let cursor = source;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH && cursor; depth += 1) {
    if (cursor.executionTrace) return cursor.executionTrace;
    cursor = cursor.cause;
  }
  return (bridgeUsage && bridgeUsage.executionTrace) || null;
}

function buildHandlerExecutionTrace({handler, partitionId, route, trace}) {
  const t = trace || {};
  const r = route || {};
  const h = handler || {};
  return Object.freeze({
    bindingVersionId: r.bindingVersionId || null,
    branchTraces: frozenListOrEmpty(t.branchTraces),
    fanOutGroups: frozenListOrEmpty(t.fanOutGroups),
    maxConcurrentObserved: safeIntOrZero(t.maxConcurrentObserved),
    receiverNodeId: h.nodeId || null,
    receiverPartitionId: partitionId || null,
    receiverReplicaId: r.replicaId || null,
    totalAllocatedCalls: safeIntOrZero(t.totalAllocatedCalls),
  });
}

export {
  buildHandlerExecutionTrace,
  extractExecutionTrace,
  extractFailureDelegationUsage,
};
