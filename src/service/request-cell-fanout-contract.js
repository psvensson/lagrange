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
  normalizeCallArguments,
} from './call-cell-routing-contract.js';

const REQUEST_CALL_BRIDGE_DEFAULT_MAX_CONCURRENT_CALLS = 1;
const REQUEST_CALL_BRIDGE_DEFAULT_MAX_FANOUT_CONCURRENCY = 4;
const REQUEST_CALL_BRIDGE_FANOUT_BINDING_NAME = 'lagrange--call--fan-out';
const REQUEST_CALL_BRIDGE_FANOUT_GROUP_INFIX = '#fanout-';
const ABORT_EVENT = 'abort';

const REQUEST_CALL_BRIDGE_TRACE_STATUS = Object.freeze({
  CANCELLED: 'cancelled',
  FAILED: 'failed',
  SUCCEEDED: 'succeeded',
});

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
  if (branchTraces.length <= 1) {
    return branchTraces.length === 1;
  }
  if (maxConcurrentInFlight < 2) {
    return false;
  }
  let latestStart = branchTraces[0].startedAtMs;
  let earliestEnd = branchTraces[0].completedAtMs;
  for (let i = 1; i < branchTraces.length; i += 1) {
    if (branchTraces[i].startedAtMs > latestStart) {
      latestStart = branchTraces[i].startedAtMs;
    }
    if (branchTraces[i].completedAtMs < earliestEnd) {
      earliestEnd = branchTraces[i].completedAtMs;
    }
  }
  return latestStart <= earliestEnd;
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
    triggerAbort(
      outerSignal?.reason ??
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

export {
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
};
