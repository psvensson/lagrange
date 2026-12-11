/**
 * Request-wide nested Call Cell invocation lineage, shared budget/depth/cycle/
 * duplicate-branch enforcement, and parent-to-child execution custody owner.
 */

import {createHash} from 'node:crypto';
import {HOST_CALL_ERROR_CODE} from '../runtime/cell-host-call-protocol.js';
import {
  isDrainTimeoutError,
  isTargetOutcomeUncertainError,
} from '../runtime/wasi-component-cell-drain.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallChildInvocationId,
  createCallInvocationIntentDigest,
  createNestedCallChildInvocationId,
  normalizeCallArguments,
  parseNestedCallLineage,
} from './call-cell-routing-contract.js';
import {
  normalizeDelegationUsage,
} from './call-delegation-contract.js';
import {
  CALL_SELECTOR_CALL_CONTEXT_KEY,
} from './call-selector-parameter-contract.js';

const NON_ROUTING_ERROR_CODE = Object.freeze({
  BUDGET_EXHAUSTED: 'request_cell_budget_exhausted',
  INVALID_ARGUMENT_DENY: 'invalid-argument',
});

const DIRECT_NON_ROUTING_ERROR_MAP = new Map([
  [
    CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
    CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  ],
  [
    HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
    CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  ],
  [
    NON_ROUTING_ERROR_CODE.INVALID_ARGUMENT_DENY,
    CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
  ],
  [
    HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS,
    CALL_CELL_ROUTE_ERROR_CODE.INVALID_ARGUMENTS,
  ],
  [
    HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
    HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
  ],
  [
    HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED,
    CALL_CELL_ROUTE_ERROR_CODE.AUTHORIZATION_FAILED,
  ],
  [
    HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE,
    CALL_CELL_ROUTE_ERROR_CODE.NOT_INVOCABLE,
  ],
  [
    HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN,
    CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS,
  ],
  [
    HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
    CALL_CELL_ROUTE_ERROR_CODE.ROUTE_UNAVAILABLE,
  ],
  [
    HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
    HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
  ],
]);

const MAX_NON_ROUTING_CAUSE_DEPTH = 4;

function resolveCodedNonRoutingError(error) {
  let cursor = error;
  for (let depth = 0; depth <= MAX_NON_ROUTING_CAUSE_DEPTH; depth += 1) {
    if (!cursor || typeof cursor !== 'object') break;
    if (cursor.code) return cursor;
    cursor = cursor.cause;
  }
  return error?.cause ?? error;
}

function isWallTimeBudgetExhausted(code, message) {
  return (
    code === NON_ROUTING_ERROR_CODE.BUDGET_EXHAUSTED &&
    /wall_time_ms|deadline/iu.test(message)
  );
}

function mapCallHandlerNonRoutingErrorCode(error) {
  if (isDrainTimeoutError(error) || isTargetOutcomeUncertainError(error)) {
    return CALL_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS;
  }
  const sourceError = resolveCodedNonRoutingError(error);
  const code = sourceError?.code;
  const mappedDirect = DIRECT_NON_ROUTING_ERROR_MAP.get(code);
  if (mappedDirect) {
    return mappedDirect;
  }
  const message = String(sourceError?.message || '');
  if (isWallTimeBudgetExhausted(code, message)) {
    return CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED;
  }
  return CALL_CELL_ROUTE_ERROR_CODE.COMPONENT_FAILED;
}

const CALL_ORIGIN_KIND = Object.freeze({
  CALL_CELL: 'call-cell',
  REQUEST_CELL: 'request-cell',
});
const DEFAULT_MAX_NESTED_DEPTH = 4;
const RUN_EXPORT_NAME = 'run';
const EMPTY_JSON_OBJECT = '{}';
const HASH_ALGORITHM = 'sha256';
const HASH_ENCODING = 'hex';
const BYTE_ENCODING = 'utf8';
const EXECUTION_CUSTODY_KEY = '_executionCustody';

function sha256Hex(value) {
  return createHash(HASH_ALGORITHM)
    .update(String(value ?? ''), BYTE_ENCODING)
    .digest(HASH_ENCODING);
}

function canonicalizeJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalizeJsonValue(value[key])]),
    );
  }
  return value;
}

function stripNonSelectorCallContext(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return parsed;
  }
  if (!Object.hasOwn(parsed, CALL_SELECTOR_CALL_CONTEXT_KEY)) {
    return parsed;
  }
  const {[CALL_SELECTOR_CALL_CONTEXT_KEY]: _context, ...selectorArgs} = parsed;
  return selectorArgs;
}

function computeCanonicalCallArgumentsDigest(argumentsJson) {
  const normalized = normalizeCallArguments(argumentsJson);
  const parsed = stripNonSelectorCallContext(JSON.parse(normalized));
  return createCallInvocationIntentDigest(canonicalizeJsonValue(parsed));
}

function buildCallTargetSignature(bindingName, argumentsJson) {
  return `${bindingName}:${computeCanonicalCallArgumentsDigest(argumentsJson)}`;
}

function resolveBridgeInvocationLineage(invocation) {
  const isCallMode = Boolean(invocation?.callCell);
  const parsed = parseNestedCallLineage(invocation?.invocationId);
  return Object.freeze({
    currentNestedDepth: parsed.nestedCallDepth,
    isCallMode,
    nextNestedDepth: isCallMode ? parsed.nestedCallDepth + 1 : 0,
    originKind: isCallMode ?
      CALL_ORIGIN_KIND.CALL_CELL :
      CALL_ORIGIN_KIND.REQUEST_CELL,
    parentBaseInvocationId: parsed.baseInvocationId,
    parentInvocationId: invocation?.invocationId ?? '',
    parentSlotOrdinal: parsed.slotOrdinal,
    rootInvocationId: parsed.rootInvocationId,
  });
}

function deriveChildInvocationIdentity(lineage, ordinal, createFailure) {
  try {
    return lineage.isCallMode ?
      createNestedCallChildInvocationId(lineage.parentInvocationId, ordinal) :
      createCallChildInvocationId(lineage.parentInvocationId, ordinal);
  } catch {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
}

function assertCallModeOriginAndDepth(
  invocation,
  lineage,
  maxNestedDepth,
  createFailure,
) {
  if (!lineage.isCallMode) {
    return;
  }
  if (invocation.exportName !== undefined &&
      invocation.exportName !== RUN_EXPORT_NAME) {
    throw createFailure(HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED);
  }
  const cellMaxDepth = invocation.callCell?.maxNestedDepth;
  const effectiveMaxDepth =
    Number.isSafeInteger(cellMaxDepth) && cellMaxDepth > 0 ?
      Math.min(maxNestedDepth, cellMaxDepth) :
      maxNestedDepth;
  if (lineage.nextNestedDepth > effectiveMaxDepth) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
}

function ensureParentAncestorSeeded(rootState, invocation, lineage) {
  if (typeof invocation?.invocationBindingName !== 'string' ||
      invocation.invocationBindingName.length === 0) {
    return;
  }
  const existing = rootState.ancestorsByBaseId.get(
    lineage.parentBaseInvocationId,
  );
  if (existing) {
    return;
  }
  const selfSignature = buildCallTargetSignature(
    invocation.invocationBindingName,
    invocation.invocationArgumentsJson ?? EMPTY_JSON_OBJECT,
  );
  rootState.ancestorsByBaseId.set(lineage.parentBaseInvocationId, {
    parentBaseInvocationId: null,
    selfSignature,
  });
}

function hasActiveCycleOnAncestorChain(rootState, startBaseId, targetSignature) {
  let cursorBaseId = startBaseId;
  const visited = new Set();
  while (typeof cursorBaseId === 'string' &&
      cursorBaseId.length > 0 &&
      !visited.has(cursorBaseId)) {
    visited.add(cursorBaseId);
    const node = rootState.ancestorsByBaseId.get(cursorBaseId);
    if (!node) break;
    if (node.selfSignature === targetSignature) {
      return true;
    }
    cursorBaseId = node.parentBaseInvocationId;
  }
  return false;
}

function hasWireAncestorCycle(invocation, targetSignature) {
  const wireAncestors = invocation?.callCell?.ancestorSignatures;
  return Array.isArray(wireAncestors) &&
    wireAncestors.includes(targetSignature);
}

function collectAncestorChainSignatures(rootState, startBaseId) {
  const chain = [];
  const visited = new Set();
  let cursor = startBaseId;
  while (typeof cursor === 'string' &&
      cursor.length > 0 &&
      !visited.has(cursor)) {
    visited.add(cursor);
    const node = rootState.ancestorsByBaseId.get(cursor);
    if (!node) break;
    if (typeof node.selfSignature === 'string' &&
        node.selfSignature.length > 0) {
      chain.unshift(node.selfSignature);
    }
    cursor = node.parentBaseInvocationId;
  }
  return chain;
}

function collectDelegatedAncestorSignatures(
  rootState,
  invocation,
  lineage,
  targetBindingName,
  argumentsJson,
) {
  const signatures = [];
  const wireAncestors = invocation?.callCell?.ancestorSignatures;
  if (Array.isArray(wireAncestors)) {
    for (const sig of wireAncestors) {
      appendUniqueString(signatures, sig);
    }
  }
  ensureParentAncestorSeeded(rootState, invocation, lineage);
  for (const sig of collectAncestorChainSignatures(
    rootState, lineage.parentBaseInvocationId,
  )) {
    appendUniqueString(signatures, sig);
  }
  appendUniqueString(
    signatures,
    buildCallTargetSignature(targetBindingName, argumentsJson),
  );
  return Object.freeze(signatures);
}

function assertNoNestedCycleOrDuplicate(
  rootState,
  invocation,
  lineage,
  targetBindingName,
  argumentsJson,
  createFailure,
) {
  if (!lineage.isCallMode) {
    return null;
  }
  ensureParentAncestorSeeded(rootState, invocation, lineage);
  const targetSignature = buildCallTargetSignature(
    targetBindingName,
    argumentsJson,
  );
  if (hasWireAncestorCycle(invocation, targetSignature) ||
      hasActiveCycleOnAncestorChain(
        rootState,
        lineage.parentBaseInvocationId,
        targetSignature,
      )) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
  const slotBranches = rootState.branchesByParentSlot.get(
    lineage.parentInvocationId,
  );
  if (slotBranches && slotBranches.has(targetSignature)) {
    throw createFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
  }
  return targetSignature;
}

function recordSlotBranchSignature(rootState, lineage, targetSignature) {
  if (!lineage.isCallMode || !targetSignature) {
    return;
  }
  let slotBranches = rootState.branchesByParentSlot.get(
    lineage.parentInvocationId,
  );
  if (!slotBranches) {
    slotBranches = new Set();
    rootState.branchesByParentSlot.set(
      lineage.parentInvocationId,
      slotBranches,
    );
  }
  slotBranches.add(targetSignature);
}

function registerChildAncestorLink(
  rootState,
  lineage,
  childInvocationId,
  targetBindingName,
  argumentsJson,
) {
  if (!lineage.isCallMode) {
    return;
  }
  rootState.ancestorsByBaseId.set(childInvocationId, {
    parentBaseInvocationId: lineage.parentBaseInvocationId,
    selfSignature: buildCallTargetSignature(targetBindingName, argumentsJson),
  });
}

const EMPTY_FROZEN_LIST = Object.freeze([]);

function extractParentExecutionCustodyFields(invocation) {
  if (!invocation) {
    return {
      parentExecutingNodeId: null,
      parentExecutingPartitionId: null,
      parentExecutingReplicaId: null,
    };
  }
  return {
    parentExecutingNodeId: invocation.executingNodeId ?? null,
    parentExecutingPartitionId: invocation.executingPartitionId ?? null,
    parentExecutingReplicaId: invocation.executingReplicaId ?? null,
  };
}

function extractChildExecutionCustodyFields(custody, argumentsJson) {
  if (!custody) {
    return {
      childExecutingNodes: EMPTY_FROZEN_LIST,
      childExecutingPartitions: EMPTY_FROZEN_LIST,
      emittedPartialBytes: 0,
      reducedResultDigest: null,
      selectedKeyDigest: computeCanonicalCallArgumentsDigest(argumentsJson),
      targetBindingVersionId: null,
      targetServiceId: null,
    };
  }
  return {
    childExecutingNodes: custody.childExecutingNodes,
    childExecutingPartitions: custody.childExecutingPartitions,
    emittedPartialBytes: custody.emittedPartialBytes,
    reducedResultDigest: custody.reducedResultDigest,
    selectedKeyDigest:
      custody.parametersDigest ??
      computeCanonicalCallArgumentsDigest(argumentsJson),
    targetBindingVersionId: custody.bindingVersionId,
    targetServiceId: custody.targetServiceId,
  };
}

function buildEnrichedBranchTraceRecord({
  argumentsJson,
  baseTrace,
  custody,
  invocation,
  lineage,
  sourceServiceId,
}) {
  return Object.freeze({
    ...baseTrace,
    callerServiceId: sourceServiceId ?? null,
    ...extractChildExecutionCustodyFields(custody, argumentsJson),
    childInvocationId: baseTrace.childCallId,
    depth: lineage.isCallMode ? lineage.nextNestedDepth : 1,
    originKind: lineage.originKind,
    parentBaseInvocationId: lineage.parentBaseInvocationId,
    ...extractParentExecutionCustodyFields(invocation),
    parentInvocationId: lineage.parentInvocationId,
    rootInvocationId: lineage.rootInvocationId,
  });
}

function appendUniqueString(targetList, candidate) {
  if (typeof candidate === 'string' && !targetList.includes(candidate)) {
    targetList.push(candidate);
  }
}

function collectExecutedShardTopology(batches, resolution) {
  const partitions = [];
  const nodes = [];
  if (Array.isArray(batches)) {
    for (const shard of batches) {
      appendUniqueString(partitions, shard?.partitionId);
      appendUniqueString(nodes, shard?.hostTopology?.hostNodeId);
    }
  }
  if (nodes.length === 0) {
    appendUniqueString(nodes, resolution?.nodeId);
  }
  return {
    childExecutingNodes: Object.freeze(nodes),
    childExecutingPartitions: Object.freeze(partitions),
  };
}

function buildInvokerCustodyValue({
  batches,
  delegationUsage,
  normalizedParams,
  resolution,
  resultJson,
  telemetry,
}) {
  const {childExecutingNodes, childExecutingPartitions} =
    collectExecutedShardTopology(batches, resolution);
  return Object.freeze({
    bindingVersionId: resolution ? (resolution.bindingVersionId ?? null) : null,
    childExecutingNodes,
    childExecutingPartitions,
    delegationUsage: delegationUsage ?
      normalizeDelegationUsage(delegationUsage) :
      null,
    emittedPartialBytes: telemetry ? (telemetry.bytesEmittedAsPartials ?? 0) : 0,
    parametersDigest: normalizedParams ?
      (normalizedParams.parametersDigest ?? null) :
      null,
    reducedResultDigest: sha256Hex(resultJson),
    targetServiceId: resolution ? (resolution.serviceId ?? null) : null,
  });
}

function recordInvokerExecutionCustody(options) {
  const {request} = options;
  if (!request || typeof request !== 'object') {
    return;
  }
  Object.defineProperty(request, EXECUTION_CUSTODY_KEY, {
    configurable: true,
    enumerable: false,
    value: buildInvokerCustodyValue(options),
    writable: true,
  });
}

function readInvokerExecutionCustody(invokeRequest) {
  return invokeRequest?.[EXECUTION_CUSTODY_KEY] ?? null;
}

function buildOutcomeBranchTrace({
  allocation,
  argumentsJson,
  cancelled,
  completedAtMs,
  custody,
  deadlineMs,
  errorCode,
  invocation,
  lineage,
  name,
  sourceServiceId,
  startedAtMs,
  status,
}) {
  return buildEnrichedBranchTraceRecord({
    argumentsJson,
    baseTrace: {
      branchId: allocation.branchId,
      branchIndex: allocation.branchIndex,
      cancelled,
      childCallId: allocation.childInvocationId,
      completedAtMs,
      deadlineMs,
      durationMs: Math.max(0, completedAtMs - startedAtMs),
      errorCode,
      fanOutGroupId: allocation.fanOutGroupId,
      inFlightAtStart: allocation.inFlightAtStart,
      ordinal: allocation.ordinal,
      slotIndex: allocation.slotIndex,
      startedAtMs,
      status,
      targetBindingName: name,
    },
    custody,
    invocation,
    lineage,
    sourceServiceId,
  });
}

export {
  DEFAULT_MAX_NESTED_DEPTH,
  assertCallModeOriginAndDepth,
  assertNoNestedCycleOrDuplicate,
  buildOutcomeBranchTrace,
  collectDelegatedAncestorSignatures,
  deriveChildInvocationIdentity,
  mapCallHandlerNonRoutingErrorCode,
  readInvokerExecutionCustody,
  recordInvokerExecutionCustody,
  recordSlotBranchSignature,
  registerChildAncestorLink,
  resolveBridgeInvocationLineage,
};
