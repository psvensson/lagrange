/**
 * RequestCellCallBridge — parent-side owner of bridged `call-binding` and
 * Call Cell `call-bounded` host imports: sequential and concurrent fan-out
 * child calls, outbound policy authorization, deadline/budget composition,
 * recursion/cycle refusal, failure translation, and custody trace assembly.
 */

import {performance} from 'node:perf_hooks';
import {
  HOST_CALL_ERROR_CODE,
} from '../runtime/cell-host-call-protocol.js';
import {
  authorizeEphemeralNestedRequest,
} from '../runtime/call-cell-ephemeral-reduce-store.js';
import {
  isOutboundCallAllowed,
} from '../control-plane/owners/runtime-access-policy-owner.js';
import {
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
} from './request-cell-bridge-state.js';
import {
  LIFECYCLE_STATE,
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_CONCURRENT_CALLS,
  REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY,
  REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME,
  REQUEST_CALL_BRIDGE_FANOUT_GROUP_INFIX,
  REQUEST_CALL_BRIDGE_TRACE_STATUS,
  acquireLowestFreeSlot,
  attachNonEnumerable,
  buildCancelledQueuedBranchTrace,
  createBranchExecutionScope,
  createBridgeFailure as bridgeFailure,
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
} from './request-cell-fanout-contract.js';

const REQUEST_CALL_BRIDGE_MAX_NESTED_CALLS_DEFAULT = 64;
const REQUEST_CALL_BRIDGE_INITIAL_ORDINAL = 1;
const REQUEST_CALL_BRIDGE_CHILD_DEPTH = 1;
const REQUEST_CALL_BRIDGE_MAX_TRACKED_INVOCATIONS = 1024;
const REQUEST_CALL_BRIDGE_DEADLINE_DEFAULT_MS = 30000; // ends-on: the host-call response arrives
const LOCAL_STR_CALLER_SERVICE_ID = 'callerServiceId';
const LOCAL_STR_SIGNAL = 'signal';
const LOCAL_STR_CHILD_CALL_METADATA = 'childCallMetadata';
const LOCAL_STR_CALL_CELL_DELEGATION = 'callCellDelegation';
const LOCAL_STR_COMPLETE_INVOCATION = 'completeInvocation';
const LOCAL_STR_EXECUTION_TRACE = 'executionTrace';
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

const REQUEST_CALL_BRIDGE_DELEGATED_FAILURE_LOG =
  'request-call bridge: delegated call-cell invocation failed';

function logDelegatedFailure(logger, callChain, error) {
  logger?.warn?.(REQUEST_CALL_BRIDGE_DELEGATED_FAILURE_LOG, {
    callChain,
    code: error ? error.code : undefined,
    message: error ? error.message : undefined,
  });
}

function resolveClockProvider(nowProvider = Date.now) {
  return nowProvider;
}

function resolveTraceClockProvider(nowProvider = () => performance.now()) {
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
  const traceNow = resolveTraceClockProvider(options.nowProvider);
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
        state.nextOrdinal -
        (state.initialCallOrdinal ?? REQUEST_CALL_BRIDGE_INITIAL_ORDINAL),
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
      const issuedAtMs = traceNow();
      return {
        branchId: DEFAULT_SINGLE_BRANCH_ID, branchIndex: 0,
        childInvocationId, delegationRecord, fanOutGroupId: null,
        inFlightAtStart: state.inFlight, issuedAtMs,
        lifecycleStates: [LIFECYCLE_STATE.ISSUED, LIFECYCLE_STATE.QUEUED],
        lineage, ordinal, queuedAtMs: issuedAtMs,
        reservationReleased: false, runningAtMs: null,
        slotIndex, state, wireDelegation,
      };
    } catch (error) {
      if (slotIndex >= 0) state.activeSlots.delete(slotIndex);
      rollbackSingleChildReservation(state, delegationRecord);
      throw error;
    }
  }

  function validateFanOutBranches(state, invocation, lineage, branches) {
    const signatures = [];
    const seen = new Set();
    for (const branch of branches) {
      const sig = assertNoNestedCycleOrDuplicate(
        state, invocation, lineage, branch.name, branch.argumentsJson,
        bridgeFailure,
      );
      if (sig) {
        if (seen.has(sig)) {
          throw bridgeFailure(HOST_CALL_ERROR_CODE.RECURSION_REFUSED);
        }
        seen.add(sig);
      }
      signatures.push(sig);
    }
    return signatures;
  }

  function allocateFanOutChildInvocations(
    invocation, branches, branchDeadlines, requestedMaxConcurrency,
    parentDeadlineMs,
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
    const targetSignatures = validateFanOutBranches(
      state, invocation, lineage, branches,
    );
    const {effectiveBound, poolWidth} = reserveFanOutGroupAdmission({
      branchCount: branches.length,
      createFailure: bridgeFailure,
      isCallMode: lineage.isCallMode,
      requestedMaxConcurrency,
      rootCeiling,
      state,
    });
    const canDescend = lineage.isCallMode ?
      lineage.nextNestedDepth < state.maxNestedDepth :
      state.maxNestedDepth > 0;
    const savedOrdinal = state.nextOrdinal;
    const savedGroupOrdinal = state.nextFanOutGroupOrdinal;
    const groupOrdinal = state.nextFanOutGroupOrdinal;
    state.nextFanOutGroupOrdinal += 1;
    const fanOutGroupId =
      `${lineage.parentInvocationId}${REQUEST_CALL_BRIDGE_FANOUT_GROUP_INFIX}` +
      `${groupOrdinal}`;
    const issuedAtMs = traceNow();
    const queuedAtMs = traceNow();
    let childIds;
    try {
      childIds = branches.map((_, i) => deriveChildInvocationIdentity(
        lineage, savedOrdinal + i, bridgeFailure,
      ));
    } catch (error) {
      state.callsReserved = Math.max(0, state.callsReserved - branches.length);
      if (rootCeiling) {
        rootCeiling.callsReserved = Math.max(
          0, rootCeiling.callsReserved - branches.length,
        );
      }
      state.nextOrdinal = savedOrdinal;
      state.nextFanOutGroupOrdinal = savedGroupOrdinal;
      throw error;
    }
    state.nextOrdinal = savedOrdinal + branches.length;
    const allocations = branches.map((branch, i) => {
      const ordinal = savedOrdinal + i;
      const childInvocationId = childIds[i];
      recordSlotBranchSignature(state, lineage, targetSignatures[i]);
      registerChildAncestorLink(
        state, lineage, childInvocationId, branch.name, branch.argumentsJson,
      );
      return {
        branch, branchId: branch.branchId, branchIndex: i,
        childInvocationId, deadlineMs: branchDeadlines[i],
        delegationRecord: null, fanOutGroupId, inFlightAtStart: 0, issuedAtMs,
        lifecycleStates: [LIFECYCLE_STATE.ISSUED, LIFECYCLE_STATE.QUEUED],
        lineage, ordinal, queuedAtMs, reservationReleased: false,
        reservedDirectCall: true, runningAtMs: null, slotIndex: -1,
        state, wireDelegation: null,
      };
    });
    return {
      allocations, canDescend, effectiveBound, fanOutGroupId,
      poolWidth, rootCeiling, state,
    };
  }

  function completeInvocation(outerInvocationId, options = {}) {
    const state = invocationStates.get(outerInvocationId);
    if (!state) return null;
    state.closed = true;
    const pendingCount = state.inFlight;
    if (pendingCount > 0) {
      const unfinishedError = bridgeFailure(
        HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK,
      );
      for (const entry of state.activeControllers.values()) {
        entry.abort(unfinishedError);
      }
    }
    const snapshot = snapshotInvocationTrace(outerInvocationId, state);
    const usage = {
      consumedCalls: state.callsSpent + state.callsReserved,
      consumedPartialBytes: state.bytesSpent + state.bytesReserved,
    };
    attachNonEnumerable(usage, LOCAL_STR_EXECUTION_TRACE, snapshot);
    Object.freeze(usage);
    rememberCompletedTrace(outerInvocationId, state, snapshot);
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
    authorizeEphemeralNestedRequest(invokeRequest, allocation.childInvocationId);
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
    if (typeof frozen.childInvocationId === 'string' &&
        frozen.childInvocationId.length > 0) {
      state.seenBranchIds.add(frozen.childInvocationId);
    }
    state.branchTraces.push(frozen);
    onChildCallTrace?.(frozen);
    return frozen;
  }

  function settleBranchTrace({
    allocation, argumentsJson, baseStates, cancelled, custody, deadlineMs,
    error, errorCode, failed, invocation, invokeRequest, lineage, name,
    runningAtMs, sourceServiceId, status, terminalState,
  }) {
    const endedAtMs = traceNow();
    const childTrace = invokeRequest._childExecutionTrace ?? null;
    releaseChildReservation(allocation, {custody, error, failed});
    const baseTrace = buildOutcomeBranchTrace({
      allocation, argumentsJson, cancelled, completedAtMs: endedAtMs, custody,
      deadlineMs, errorCode, invocation, lineage, name, sourceServiceId,
      startedAtMs: runningAtMs, status,
    });
    const trace = recordBranchTrace(
      allocation.state,
      enrichCausalBranchTrace({
        baseTrace, childTrace, custody, endedAtMs, invocation,
        issuedAtMs: allocation.issuedAtMs ?? runningAtMs,
        lifecycleStates: [...baseStates, terminalState],
        lineage, queuedAtMs: allocation.queuedAtMs ?? runningAtMs,
        runningAtMs, terminalState,
      }),
    );
    mergeChildExecutionTrace(allocation.state, childTrace);
    return trace;
  }

  async function executeAllocatedBranch({
    allocation, argumentsJson, deadlineMs, groupSignal,
    invocation, name, onFirstFailure, sourceServiceId,
  }) {
    const lineage = allocation.lineage ||
      resolveBridgeInvocationLineage(invocation);
    const callChain = Object.freeze({
      branchId: allocation.branchId, branchIndex: allocation.branchIndex,
      depth: lineage.isCallMode ?
        lineage.nextNestedDepth : REQUEST_CALL_BRIDGE_CHILD_DEPTH,
      fanOutGroupId: allocation.fanOutGroupId, ordinal: allocation.ordinal,
      slotIndex: allocation.slotIndex, sourceServiceId, targetBindingName: name,
    });
    const scope = createBranchExecutionScope({
      allocation, createFailure: bridgeFailure, deadlineMs,
      groupSignal, now, outerSignal: invocation.signal,
    });
    const invokeRequest = buildDelegatedInvokeRequest({
      allocation, argumentsJson, deadlineMs, invocation, name,
      signal: scope.signal, sourceServiceId,
    });
    const runningAtMs = traceNow();
    allocation.runningAtMs = runningAtMs;
    const baseStates = [
      ...(allocation.lifecycleStates ||
        [LIFECYCLE_STATE.ISSUED, LIFECYCLE_STATE.QUEUED]),
      LIFECYCLE_STATE.RUNNING,
    ];
    let settledCustody = null;
    let settledError = null;
    let failed = false;
    try {
      const value = await scope.runWithCancellation(() =>
        callCellInvoker.invoke(invokeRequest));
      assertPostCallState(allocation.state);
      settledCustody = readInvokerExecutionCustody(invokeRequest);
      const trace = settleBranchTrace({
        allocation, argumentsJson, baseStates, cancelled: false,
        custody: settledCustody, deadlineMs, error: null, errorCode: null,
        failed: false, invocation, invokeRequest, lineage, name, runningAtMs,
        sourceServiceId, status: REQUEST_CALL_BRIDGE_TRACE_STATUS.SUCCEEDED,
        terminalState: LIFECYCLE_STATE.COMPLETED,
      });
      return {trace, value};
    } catch (error) {
      failed = true;
      settledError = error;
      const translated = translateDelegatedFailure(error, callChain);
      const cancelled =
        scope.getAbortedByGroup() || Boolean(invocation.signal?.aborted);
      if (!cancelled) onFirstFailure?.(translated);
      settledCustody = readInvokerExecutionCustody(invokeRequest);
      settleBranchTrace({
        allocation, argumentsJson, baseStates, cancelled,
        custody: settledCustody, deadlineMs, error, errorCode: translated.code,
        failed: true, invocation, invokeRequest, lineage, name, runningAtMs,
        sourceServiceId,
        status: cancelled ?
          REQUEST_CALL_BRIDGE_TRACE_STATUS.CANCELLED :
          REQUEST_CALL_BRIDGE_TRACE_STATUS.FAILED,
        terminalState: cancelled ?
          LIFECYCLE_STATE.CANCELLED : LIFECYCLE_STATE.FAILED,
      });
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
      invocation.deadlineMs, deadlineDefaultMs, now(),
    );
    const groupDeadlineMs = resolveChildDeadline(
      validatedEnvelope.deadlineMs, parentDeadlineMs, bridgeFailure,
    );
    const branchDeadlines = validatedEnvelope.branches.map((branch) =>
      resolveChildDeadline(branch.deadlineMs, groupDeadlineMs, bridgeFailure));
    if (branchDeadlines.some((d) => d <= now()) || invocation.signal?.aborted) {
      throw bridgeFailure(HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED);
    }

    const {
      allocations, canDescend, effectiveBound, fanOutGroupId,
      poolWidth, rootCeiling, state,
    } = allocateFanOutChildInvocations(
      invocation, validatedEnvelope.branches, branchDeadlines,
      validatedEnvelope.maxConcurrency, parentDeadlineMs,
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

    const groupStartedAtMs = traceNow();
    const {maxConcurrentInFlight, settled} = await executeBoundedFanOutPool({
      createFailure: bridgeFailure,
      entries: allocations,
      groupAbortController,
      groupFailure,
      invocation,
      now,
      onCancelQueuedEntry: (entry, reason) => {
        releaseQueuedFanOutBranch(entry, rootCeiling);
        recordBranchTrace(
          state,
          buildCancelledQueuedBranchTrace({
            allocation: entry,
            argumentsJson: entry.branch.argumentsJson,
            buildOutcome: buildOutcomeBranchTrace,
            deadlineMs: entry.deadlineMs,
            endedAtMs: traceNow(),
            errorCode: reason.code,
            invocation,
            lineage: entry.lineage,
            name: entry.branch.name,
            sourceServiceId,
          }),
        );
      },
      onFirstFailure,
      onRunEntry: async (entry, remainingSlotsToFill) => {
        try {
          activateQueuedFanOutBranch({
            canDescend, createFailure: bridgeFailure, entry, invocation,
            remainingSlotsToFill, rootCeiling,
          });
        } catch (activationError) {
          releaseQueuedFanOutBranch(entry, rootCeiling);
          const translated = isPassthroughHostCallError(activationError) ?
            activationError :
            bridgeFailure(HOST_CALL_ERROR_CODE.TARGET_FAILED);
          const groupAborted = groupAbortController.signal.aborted;
          const parentAborted = Boolean(invocation.signal?.aborted);
          const cancelled = groupAborted || parentAborted;
          if (!cancelled) onFirstFailure(translated);
          recordBranchTrace(state, buildCancelledQueuedBranchTrace({
            allocation: entry, argumentsJson: entry.branch.argumentsJson,
            buildOutcome: buildOutcomeBranchTrace, cancelled,
            deadlineMs: entry.deadlineMs, endedAtMs: traceNow(),
            errorCode: translated.code, invocation, lineage: entry.lineage,
            name: entry.branch.name, sourceServiceId,
          }));
          throw translated;
        }
        return executeAllocatedBranch({
          allocation: entry, argumentsJson: entry.branch.argumentsJson,
          deadlineMs: entry.deadlineMs, groupSignal: groupAbortController.signal,
          invocation, name: entry.branch.name, onFirstFailure, sourceServiceId,
        });
      },
      poolWidth,
      state,
    });
    const groupCompletedAtMs = traceNow();

    const groupBranchTraces = state.branchTraces
      .filter((t) => t.fanOutGroupId === fanOutGroupId)
      .sort((a, b) => a.branchIndex - b.branchIndex);
    const groupTrace = Object.freeze({
      branchCount: allocations.length,
      branches: Object.freeze(groupBranchTraces),
      completedAtMs: groupCompletedAtMs,
      concurrencyLimit: effectiveBound,
      durationMs: Math.max(0, groupCompletedAtMs - groupStartedAtMs),
      fanOutGroupId,
      maxConcurrentInFlight,
      overlappingExecutionProven: hasOverlappingBranchSpans(
        groupBranchTraces, maxConcurrentInFlight,
      ),
      startedAtMs: groupStartedAtMs,
    });
    state.seenFanOutGroupIds.add(fanOutGroupId);
    state.fanOutGroups.push(groupTrace);

    if (groupFailure.failed) throw groupFailure.error;
    const rejectedEntry = settled.find(
      (s) => s.status === PROMISE_SETTLED_REJECTED,
    );
    if (rejectedEntry) throw rejectedEntry.reason;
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
