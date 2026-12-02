/**
 * RequestCellCallBridge — parent-side owner of bridged `call-binding` and
 * Call Cell `call-bounded` host imports: sequential and concurrent fan-out
 * child calls, outbound policy authorization, deadline/budget composition,
 * recursion/cycle refusal, failure translation, and custody trace assembly.
 */

import {
  DEFAULT_REQUEST_HOST_CALL_BUDGET,
  HOST_CALL_ERROR_CODE,
} from '../runtime/cell-host-call-protocol.js';
import {
  isOutboundCallAllowed,
} from '../control-plane/owners/runtime-access-policy-owner.js';
import {
  CALL_CELL_ROUTE_ERROR_CODE,
  createCallChildInvocationId,
  parseNestedCallLineage,
  publicCallOutcomeOf,
} from './call-cell-routing-contract.js';
import {
  DEFAULT_MAX_NESTED_DEPTH,
  assertCallModeOriginAndDepth,
  assertNoNestedCycleOrDuplicate,
  buildOutcomeBranchTrace,
  deriveChildInvocationIdentity,
  readInvokerExecutionCustody,
  recordSlotBranchSignature,
  registerChildAncestorLink,
  resolveBridgeInvocationLineage,
} from './call-nested-invocation-custody.js';
import {
  aggregateRootInvocationTrace,
  attachChildDelegation,
  detachRootCeilingShard,
  mergeRootTraceRollup,
  releaseChildReservation,
  reserveFanOutBudgets,
  reserveSingleChildBudget,
  resolveBridgeStateContext,
  rollbackSingleChildReservation,
} from './request-cell-bridge-state.js';
import {
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_CONCURRENT_CALLS,
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY,
  REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
  REQUEST_CALL_BRIDGE_FANOUT_GROUP_INFIX,
  REQUEST_CALL_BRIDGE_TRACE_STATUS,
  acquireLowestFreeSlot,
  createBranchExecutionScope,
  extractFanOutEnvelope,
  hasOverlappingBranchSpans,
  parseBranchResultValue,
  requireValidatedFanOutShape,
  requireValidatedTargetCall,
  resolveBridgeDeadline,
  resolveChildDeadline,
} from './request-cell-fanout-contract.js';

const REQUEST_CALL_BRIDGE_MAX_NESTED_CALLS_DEFAULT =
  DEFAULT_REQUEST_HOST_CALL_BUDGET;
const REQUEST_CALL_BRIDGE_INITIAL_ORDINAL = 1;
const REQUEST_CALL_BRIDGE_CHILD_DEPTH = 1;
const REQUEST_CALL_BRIDGE_MAX_TRACKED_INVOCATIONS = 1024;
const REQUEST_CALL_BRIDGE_DEADLINE_DEFAULT_MS = 30000; // ends-on: the host-call response arrives
const LOCAL_STR_CALLER_SERVICE_ID = 'callerServiceId';
const LOCAL_STR_SIGNAL = 'signal';
const LOCAL_STR_CHILD_CALL_METADATA = 'childCallMetadata';
const LOCAL_STR_CALL_CELL_DELEGATION = 'callCellDelegation';
const LOCAL_STR_COMPLETE_INVOCATION = 'completeInvocation';
const DEFAULT_SINGLE_BRANCH_ID = 'single-1';
const PROMISE_SETTLED_REJECTED = 'rejected';

const REQUEST_CALL_BRIDGE_CONTRACT_MESSAGE = Object.freeze({
  INVOKER_REQUIRED:
    'createRequestCellCallBridge requires a callCellInvoker with ' +
    'invoke(request)',
  POLICY_OWNER_REQUIRED:
    'createRequestCellCallBridge requires a runtimeAccessPolicyOwner ' +
    'with getOutboundCallPolicy(serviceId)',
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
});

const REQUEST_CALL_BRIDGE_DELEGATED_FAILURE_LOG =
  'request-call bridge: delegated call-cell invocation failed';

function bridgeFailure(code, retryable = false) {
  const error = new Error(REQUEST_CALL_BRIDGE_MESSAGE[code]);
  error.code = code;
  error.retryable = retryable;
  return error;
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

const PASSTHROUGH_HOST_CALL_CODES = Object.freeze([
  HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
  HOST_CALL_ERROR_CODE.REQUEST_CLIENT_CLOSED,
  HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK,
  HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
]);

function isPassthroughHostCallError(error) {
  return Boolean(error && PASSTHROUGH_HOST_CALL_CODES.includes(error.code));
}

function logDelegatedFailure(logger, callChain, error) {
  logger?.warn?.(REQUEST_CALL_BRIDGE_DELEGATED_FAILURE_LOG, {
    callChain,
    code: error ? error.code : undefined,
    message: error ? error.message : undefined,
  });
}

function mapCallErrorCodeToHostCode(rawCode) {
  if (typeof rawCode === 'string' &&
      Object.hasOwn(CALL_CELL_TO_HOST_CALL_CODE, rawCode)) {
    return CALL_CELL_TO_HOST_CALL_CODE[rawCode];
  }
  return HOST_CALL_ERROR_CODE.TARGET_FAILED;
}

function resolveClockProvider(nowProvider = Date.now) {
  return nowProvider;
}

function createRequestCellCallBridge(options = {}) {
  const callCellInvoker = options.callCellInvoker;
  if (typeof callCellInvoker?.invoke !== 'function') {
    throw new TypeError(
      REQUEST_CALL_BRIDGE_CONTRACT_MESSAGE.INVOKER_REQUIRED);
  }
  const runtimeAccessPolicyOwner = options.runtimeAccessPolicyOwner;
  if (typeof runtimeAccessPolicyOwner?.getOutboundCallPolicy !==
      'function') {
    throw new TypeError(
      REQUEST_CALL_BRIDGE_CONTRACT_MESSAGE.POLICY_OWNER_REQUIRED);
  }
  const deadlineDefaultMs = positiveIntegerOr(
    options.deadlineDefaultMs, REQUEST_CALL_BRIDGE_DEADLINE_DEFAULT_MS);
  const maxNestedCalls = positiveIntegerOr(
    options.maxNestedCalls, REQUEST_CALL_BRIDGE_MAX_NESTED_CALLS_DEFAULT);
  const maxNestedDepth = positiveIntegerOr(
    options.maxNestedDepth, DEFAULT_MAX_NESTED_DEPTH);
  const maxTotalPartialBytes = positiveIntegerOr(
    options.maxTotalPartialBytes, undefined);
  const maxConcurrentCalls = positiveIntegerOr(
    options.maxConcurrentCalls,
    REQUEST_CALL_BRIDGE_DEFAULT_MAX_CONCURRENT_CALLS,
  );
  const maxFanOutConcurrency = positiveIntegerOr(
    options.maxFanOutConcurrency,
    Math.max(
      maxConcurrentCalls,
      REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY,
    ),
  );
  const maxTrackedInvocations = positiveIntegerOr(
    options.maxTrackedInvocations,
    REQUEST_CALL_BRIDGE_MAX_TRACKED_INVOCATIONS,
  );
  const bridgeConfig = Object.freeze({
    maxConcurrentCalls,
    maxFanOutConcurrency,
    maxNestedCalls,
    maxNestedDepth,
    maxTotalPartialBytes,
  });
  const now = resolveClockProvider(options.nowProvider);
  const onChildCallTrace = options.onChildCallTrace || null;
  const logger = options.logger || null;
  const invocationStates = new Map();
  const completedTraces = new Map();
  const rootRollups = new Map();
  const rootCeilings = new Map();

  function rememberCompletedTrace(stateKey, state, snapshot) {
    if (completedTraces.size >= maxTrackedInvocations) {
      const oldestKey = completedTraces.keys().next().value;
      completedTraces.delete(oldestKey);
    }
    completedTraces.set(stateKey, snapshot);
    if (state?.rootInvocationId && state.rootInvocationId !== stateKey) {
      mergeRootTraceRollup(
        rootRollups, maxTrackedInvocations, state.rootInvocationId, snapshot,
      );
    }
  }

  function snapshotInvocationTrace(outerInvocationId, state) {
    return Object.freeze({
      branchTraces: Object.freeze([...state.branchTraces]),
      closed: state.closed,
      concurrencyViolated: state.concurrencyViolated,
      fanOutGroups: Object.freeze([...state.fanOutGroups]),
      inFlight: state.inFlight,
      maxConcurrentObserved: state.maxConcurrentObserved,
      outerInvocationId,
      totalAllocatedCalls:
        state.nextOrdinal - REQUEST_CALL_BRIDGE_INITIAL_ORDINAL,
    });
  }

  function resolveStateForInvocation(invocation, lineage, parentDeadlineMs) {
    return resolveBridgeStateContext({
      config: bridgeConfig, createFailure: bridgeFailure, invocation,
      invocationStates, lineage, maxTrackedInvocations, nowMs: now(),
      parentDeadlineMs, rememberCompleted: rememberCompletedTrace,
      rootCeilings, snapshotTrace: snapshotInvocationTrace,
    });
  }

  function getInvocationTrace(outerInvocationId) {
    const exactLive = invocationStates.get(outerInvocationId);
    if (exactLive) return snapshotInvocationTrace(outerInvocationId, exactLive);
    const exactCompleted = completedTraces.get(outerInvocationId);
    if (exactCompleted) return exactCompleted;
    const rootId = parseNestedCallLineage(outerInvocationId).rootInvocationId;
    return aggregateRootInvocationTrace(
      invocationStates, completedTraces, rootRollups,
      rootId, snapshotInvocationTrace,
    );
  }

  function requireCanonicalInvocation(bridgeCall) {
    const invocation = bridgeCall?.invocation;
    if (!isCanonicalSecurityContext(invocation?.securityContext) ||
        typeof invocation?.invocationId !== 'string' ||
        invocation.invocationId.length === 0) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.CALL_BRIDGE_UNAVAILABLE);
    }
    return invocation;
  }

  function assertNotChainedChildId(outerInvocationId) {
    try {
      createCallChildInvocationId(
        outerInvocationId,
        REQUEST_CALL_BRIDGE_INITIAL_ORDINAL,
      );
    } catch (_error) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
    }
  }

  function allocateSingleChildInvocation(
    invocation, name, argumentsJson, parentDeadlineMs,
  ) {
    const lineage = resolveBridgeInvocationLineage(invocation);
    const {rootCeiling, state} = resolveStateForInvocation(
      invocation, lineage, parentDeadlineMs,
    );
    if (lineage.isCallMode) {
      assertCallModeOriginAndDepth(
        invocation, lineage, state.maxNestedDepth, bridgeFailure);
    } else {
      assertNotChainedChildId(lineage.parentInvocationId);
    }
    if (state.closed) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.REQUEST_CLIENT_CLOSED);
    }
    const targetSignature = assertNoNestedCycleOrDuplicate(
      state, invocation, lineage, name, argumentsJson, bridgeFailure);
    const canDescend = lineage.isCallMode ?
      lineage.nextNestedDepth < state.maxNestedDepth :
      state.maxNestedDepth > 0;
    const delegationRecord = reserveSingleChildBudget({
      canDescend, config: bridgeConfig, createFailure: bridgeFailure,
      lineage, rootCeiling, state,
    });
    let slotIndex = -1;
    try {
      slotIndex = acquireLowestFreeSlot(
        state.activeSlots, state.concurrencyLimit,
      );
      if (slotIndex < 0) {
        if (!lineage.isCallMode) state.concurrencyViolated = true;
        throw bridgeFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
      }
      const ordinal = state.nextOrdinal;
      const childInvocationId = deriveChildInvocationIdentity(
        lineage, ordinal, bridgeFailure);
      state.nextOrdinal += 1;
      state.inFlight += 1;
      state.maxConcurrentObserved = Math.max(
        state.maxConcurrentObserved, state.inFlight,
      );
      recordSlotBranchSignature(state, lineage, targetSignature);
      registerChildAncestorLink(
        state, lineage, childInvocationId, name, argumentsJson);
      const wireDelegation = attachChildDelegation({
        argumentsJson, delegationRecord, invocation, lineage, name, state,
      });
      return {
        branchId: DEFAULT_SINGLE_BRANCH_ID, branchIndex: 0,
        childInvocationId, delegationRecord, fanOutGroupId: null,
        inFlightAtStart: state.inFlight, lineage, ordinal,
        reservationReleased: false, slotIndex, state, wireDelegation,
      };
    } catch (error) {
      if (slotIndex >= 0) state.activeSlots.delete(slotIndex);
      rollbackSingleChildReservation(state, delegationRecord);
      throw error;
    }
  }

  function allocateFanOutChildInvocations(
    invocation,
    branches,
    requestedMaxConcurrency,
    parentDeadlineMs,
  ) {
    const outerInvocationId = invocation.invocationId;
    assertNotChainedChildId(outerInvocationId);
    const lineage = resolveBridgeInvocationLineage(invocation);
    const {rootCeiling, state} = resolveStateForInvocation(
      invocation, lineage, parentDeadlineMs,
    );
    if (state.closed) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.REQUEST_CLIENT_CLOSED);
    }
    if (requestedMaxConcurrency !== null &&
        requestedMaxConcurrency > state.concurrencyLimit) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
    }
    const effectiveBound = requestedMaxConcurrency !== null ?
      Math.min(requestedMaxConcurrency, state.concurrencyLimit) :
      state.concurrencyLimit;
    const delegationRecords = reserveFanOutBudgets({
      branchCount: branches.length,
      canDescend: state.maxNestedDepth > 0,
      createFailure: bridgeFailure,
      effectiveBound,
      rootCeiling,
      state,
    });
    const groupOrdinal = state.nextFanOutGroupOrdinal;
    state.nextFanOutGroupOrdinal += 1;
    const fanOutGroupId =
      `${outerInvocationId}${REQUEST_CALL_BRIDGE_FANOUT_GROUP_INFIX}` +
      `${groupOrdinal}`;
    const allocations = branches.map((branch, i) => {
      const slotIndex = acquireLowestFreeSlot(
        state.activeSlots, state.concurrencyLimit,
      );
      const ordinal = state.nextOrdinal;
      state.nextOrdinal += 1;
      state.inFlight += 1;
      state.maxConcurrentObserved = Math.max(
        state.maxConcurrentObserved, state.inFlight,
      );
      const childInvocationId = createCallChildInvocationId(
        outerInvocationId, ordinal,
      );
      const delegationRecord = delegationRecords[i];
      const wireDelegation = attachChildDelegation({
        argumentsJson: branch.argumentsJson, delegationRecord,
        invocation, lineage, name: branch.name, state,
      });
      return {
        branch, branchId: branch.branchId, branchIndex: i,
        childInvocationId, delegationRecord, fanOutGroupId,
        inFlightAtStart: state.inFlight, lineage, ordinal,
        reservationReleased: false, slotIndex, state, wireDelegation,
      };
    });
    return {allocations, effectiveBound, fanOutGroupId, state};
  }

  function completeInvocation(outerInvocationId, options = {}) {
    const state = invocationStates.get(outerInvocationId);
    if (!state) return null;
    state.closed = true;
    const usage = Object.freeze({
      consumedCalls: state.callsSpent + state.callsReserved,
      consumedPartialBytes: state.bytesSpent + state.bytesReserved,
    });
    const pendingCount = state.inFlight;
    if (pendingCount > 0) {
      const unfinishedError = bridgeFailure(
        HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK,
      );
      for (const entry of state.activeControllers.values()) {
        entry.abort(unfinishedError);
      }
    }
    rememberCompletedTrace(
      outerInvocationId,
      state,
      snapshotInvocationTrace(outerInvocationId, state),
    );
    invocationStates.delete(outerInvocationId);
    detachRootCeilingShard(rootCeilings, outerInvocationId, state, now());
    if (pendingCount > 0 && options.throwOnUnfinished !== false) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK);
    }
    return usage;
  }

  function buildDelegatedInvokeRequest({
    allocation, argumentsJson, deadlineMs, invocation, name, signal,
    sourceServiceId,
  }) {
    const invokeRequest = {
      argumentsJson, deadlineMs, invocationId: allocation.childInvocationId,
      name, securityContext: invocation.securityContext,
    };
    if (sourceServiceId) {
      attachNonEnumerable(
        invokeRequest, LOCAL_STR_CALLER_SERVICE_ID, sourceServiceId,
      );
    }
    if (signal) {
      attachNonEnumerable(invokeRequest, LOCAL_STR_SIGNAL, signal);
    }
    if (allocation.wireDelegation) {
      attachNonEnumerable(
        invokeRequest, LOCAL_STR_CALL_CELL_DELEGATION, allocation.wireDelegation,
      );
    }
    attachNonEnumerable(
      invokeRequest,
      LOCAL_STR_CHILD_CALL_METADATA,
      Object.freeze({
        branchId: allocation.branchId, branchIndex: allocation.branchIndex,
        childCallId: allocation.childInvocationId,
        fanOutGroupId: allocation.fanOutGroupId,
        ordinal: allocation.ordinal, slotIndex: allocation.slotIndex,
      }),
    );
    return invokeRequest;
  }

  function assertPostCallState(state) {
    if (state.concurrencyViolated) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY);
    }
    if (state.closed) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK);
    }
  }

  function translateDelegatedFailure(error, callChain) {
    if (isPassthroughHostCallError(error)) {
      return error;
    }
    logDelegatedFailure(logger, callChain, error);
    const rawCode = error ? error.code : undefined;
    return bridgeFailure(
      mapCallErrorCodeToHostCode(rawCode),
      publicCallOutcomeOf(error).retrySafe,
    );
  }

  function recordBranchTrace(state, traceRecord) {
    const frozen = Object.freeze(traceRecord);
    state.branchTraces.push(frozen);
    onChildCallTrace?.(frozen);
    return frozen;
  }

  async function executeAllocatedBranch({
    allocation,
    argumentsJson,
    deadlineMs,
    groupSignal,
    invocation,
    name,
    onFirstFailure,
    sourceServiceId,
  }) {
    const callChain = Object.freeze({
      branchId: allocation.branchId,
      branchIndex: allocation.branchIndex,
      depth: REQUEST_CALL_BRIDGE_CHILD_DEPTH,
      fanOutGroupId: allocation.fanOutGroupId,
      ordinal: allocation.ordinal,
      slotIndex: allocation.slotIndex,
      sourceServiceId,
      targetBindingName: name,
    });
    const scope = createBranchExecutionScope({
      allocation,
      createFailure: bridgeFailure,
      deadlineMs,
      groupSignal,
      now,
      outerSignal: invocation.signal,
    });
    const invokeRequest = buildDelegatedInvokeRequest({
      allocation,
      argumentsJson,
      deadlineMs,
      invocation,
      name,
      signal: scope.signal,
      sourceServiceId,
    });
    const startedAtMs = now();
    const lineage = allocation.lineage ||
      resolveBridgeInvocationLineage(invocation);
    let settledCustody = null;
    let settledError = null;
    let failed = false;
    try {
      const value = await scope.runWithCancellation(() =>
        callCellInvoker.invoke(invokeRequest));
      assertPostCallState(allocation.state);
      const completedAtMs = now();
      settledCustody = readInvokerExecutionCustody(invokeRequest);
      releaseChildReservation(allocation, {
        custody: settledCustody, error: null, failed: false,
      });
      const trace = recordBranchTrace(
        allocation.state,
        buildOutcomeBranchTrace({
          allocation, argumentsJson, cancelled: false, completedAtMs,
          custody: settledCustody, deadlineMs, errorCode: null, invocation,
          lineage, name, sourceServiceId, startedAtMs,
          status: REQUEST_CALL_BRIDGE_TRACE_STATUS.SUCCEEDED,
        }),
      );
      return {trace, value};
    } catch (error) {
      failed = true;
      settledError = error;
      const translated = translateDelegatedFailure(error, callChain);
      const wasCancelled = scope.getAbortedByGroup();
      if (!wasCancelled) {
        onFirstFailure?.(translated);
      }
      const completedAtMs = now();
      settledCustody = readInvokerExecutionCustody(invokeRequest);
      releaseChildReservation(allocation, {
        custody: settledCustody, error, failed: true,
      });
      recordBranchTrace(
        allocation.state,
        buildOutcomeBranchTrace({
          allocation, argumentsJson, cancelled: wasCancelled, completedAtMs,
          custody: settledCustody, deadlineMs,
          errorCode: translated.code, invocation, lineage, name,
          sourceServiceId, startedAtMs,
          status: wasCancelled ?
            REQUEST_CALL_BRIDGE_TRACE_STATUS.CANCELLED :
            REQUEST_CALL_BRIDGE_TRACE_STATUS.FAILED,
        }),
      );
      throw translated;
    } finally {
      releaseChildReservation(allocation, {
        custody: settledCustody, error: settledError, failed,
      });
      scope.release();
    }
  }

  async function executeFanOutEnvelope(validatedEnvelope, bridgeCall) {
    const invocation = requireCanonicalInvocation(bridgeCall);
    const sourceServiceId = invocation.invocationServiceId;
    const policy = await runtimeAccessPolicyOwner.getOutboundCallPolicy(
      sourceServiceId);
    for (const branch of validatedEnvelope.branches) {
      if (!isOutboundCallAllowed(policy, branch.name)) {
        throw bridgeFailure(HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED);
      }
    }
    const parentDeadlineMs = resolveBridgeDeadline(
      invocation.deadlineMs,
      deadlineDefaultMs,
      now(),
    );
    const groupDeadlineMs = resolveChildDeadline(
      validatedEnvelope.deadlineMs,
      parentDeadlineMs,
      bridgeFailure,
    );
    const branchDeadlines = validatedEnvelope.branches.map((branch) =>
      resolveChildDeadline(branch.deadlineMs, groupDeadlineMs, bridgeFailure));
    if (branchDeadlines.some((d) => d <= now())) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED);
    }

    const {allocations, effectiveBound, fanOutGroupId, state} =
      allocateFanOutChildInvocations(
        invocation,
        validatedEnvelope.branches,
        validatedEnvelope.maxConcurrency,
        parentDeadlineMs,
      );
    const groupAbortController = new AbortController();
    const groupFailure = {error: undefined, failed: false};
    const onFirstFailure = (translatedError) => {
      if (!groupFailure.failed) {
        groupFailure.failed = true;
        groupFailure.error = translatedError;
        groupAbortController.abort(translatedError);
      }
    };

    const groupStartedAtMs = now();
    const maxConcurrentInFlight = allocations.reduce(
      (maxVal, a) => Math.max(maxVal, a.inFlightAtStart),
      0,
    );
    const branchPromises = allocations.map((allocation, index) =>
      executeAllocatedBranch({
        allocation,
        argumentsJson: allocation.branch.argumentsJson,
        deadlineMs: branchDeadlines[index],
        groupSignal: groupAbortController.signal,
        invocation,
        name: allocation.branch.name,
        onFirstFailure,
        sourceServiceId,
      }));
    const settled = await Promise.allSettled(branchPromises);
    const groupCompletedAtMs = now();

    const groupBranchTraces = state.branchTraces.filter(
      (t) => t.fanOutGroupId === fanOutGroupId,
    );
    const groupTrace = Object.freeze({
      branchCount: allocations.length,
      branches: Object.freeze(groupBranchTraces),
      completedAtMs: groupCompletedAtMs,
      concurrencyLimit: effectiveBound,
      durationMs: Math.max(0, groupCompletedAtMs - groupStartedAtMs),
      fanOutGroupId,
      maxConcurrentInFlight,
      overlappingExecutionProven: hasOverlappingBranchSpans(
        groupBranchTraces,
        maxConcurrentInFlight,
      ),
      startedAtMs: groupStartedAtMs,
    });
    state.fanOutGroups.push(groupTrace);

    if (groupFailure.failed) {
      throw groupFailure.error;
    }
    const rejectedEntry = settled.find(
      (s) => s.status === PROMISE_SETTLED_REJECTED,
    );
    if (rejectedEntry) {
      throw rejectedEntry.reason;
    }
    assertPostCallState(state);

    const rawResults = settled.map((s) => s.value.value);
    const results = rawResults.map(parseBranchResultValue);
    return Object.freeze({
      fanOutGroupId,
      rawResults: Object.freeze(rawResults),
      results: Object.freeze(results),
      trace: groupTrace,
    });
  }

  async function invokeFanOut(fanOutCall) {
    const envelope = extractFanOutEnvelope({
      ...fanOutCall,
      branches: fanOutCall?.branches,
    }, bridgeFailure);
    const validated = requireValidatedFanOutShape(envelope, bridgeFailure);
    return executeFanOutEnvelope(validated, fanOutCall);
  }

  async function invoke(bridgeCall) {
    const fanOutEnvelope = extractFanOutEnvelope(bridgeCall, bridgeFailure);
    if (fanOutEnvelope !== null) {
      const validated = requireValidatedFanOutShape(
        fanOutEnvelope,
        bridgeFailure,
      );
      const outcome = await executeFanOutEnvelope(validated, bridgeCall);
      return JSON.stringify({
        fanOutGroupId: outcome.fanOutGroupId,
        results: outcome.results,
        trace: outcome.trace,
      });
    }
    const {argumentsJson, deadlineMs: callDeadlineMs, name} =
      requireValidatedTargetCall(bridgeCall, bridgeFailure, false);
    const invocation = requireCanonicalInvocation(bridgeCall);
    const sourceServiceId = invocation.invocationServiceId;
    const policy = await runtimeAccessPolicyOwner.getOutboundCallPolicy(
      sourceServiceId);
    if (!isOutboundCallAllowed(policy, name)) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED);
    }
    const parentDeadlineMs = resolveBridgeDeadline(
      invocation.deadlineMs, deadlineDefaultMs, now(),
    );
    const effectiveDeadlineMs = resolveChildDeadline(
      callDeadlineMs, parentDeadlineMs, bridgeFailure,
    );
    if (effectiveDeadlineMs <= now()) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED);
    }
    const allocation = allocateSingleChildInvocation(
      invocation, name, argumentsJson, parentDeadlineMs,
    );
    const {value} = await executeAllocatedBranch({
      allocation, argumentsJson, deadlineMs: effectiveDeadlineMs,
      groupSignal: null, invocation, name, onFirstFailure: null,
      sourceServiceId,
    });
    return value;
  }

  attachNonEnumerable(invoke, LOCAL_STR_COMPLETE_INVOCATION, completeInvocation);

  return Object.freeze({
    completeInvocation, getInvocationTrace, invoke, invokeFanOut,
  });
}

export {
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_CONCURRENT_CALLS,
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY,
  REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
  REQUEST_CALL_BRIDGE_TRACE_STATUS,
  createRequestCellCallBridge,
};
