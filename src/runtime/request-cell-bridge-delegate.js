/**
 * Request-Cell call-bridge delegate seam for the WasmComponentDriver
 * (extracted, call-cell-driver-invoke precedent, to keep the driver
 * under the file-size cap).
 *
 * The driver stores one injected async bridge function (the future
 * RequestCellCallBridge owner's invoke) and, for every NON-call-cell
 * invocation, hands the component runtime a per-invocation delegate that
 * carries the replica context and invocation so the bridge can derive
 * identity, authority, and deadline parent-side.
 *
 * Delegate contract (what the bridge owner implements):
 *   bridgeInvoke({name, argumentsJson, invocation, replicaContext})
 *     -> Promise<string>            (the binding call's JSON result)
 *   Typed refusals throw an Error whose `code` is a member of
 *   HOST_CALL_ERROR_CODE (src/runtime/cell-host-call-protocol.js);
 *   retryability is derived from the protocol's canonical map. Any other
 *   throw is normalized to the fixed `target_failed` failure without
 *   leaking parent-side internals to the guest.
 */

import {createPreExecutionCancelledError} from './wasi-component-cell-drain.js';

const REQUEST_CALL_BRIDGE_REQUIRED =
  'request Cell call bridge must be a function';
const REQUEST_CANCELLED_BEFORE_EXECUTION =
  'Request Cell invocation cancelled before execution';

function assertRequestCallBridge(bridgeInvoke) {
  if (typeof bridgeInvoke !== 'function') {
    throw new TypeError(REQUEST_CALL_BRIDGE_REQUIRED);
  }
  return bridgeInvoke;
}

function resolveRequestCallBridgeCompletion(bridgeInvoke, lifecycle = null) {
  const target = lifecycle ?? bridgeInvoke;
  const completeFn = target ? target.completeInvocation : null;
  if (!completeFn) return null;
  return (invocationId, options) => completeFn(invocationId, options);
}

function deliverRequestCallExecutionTrace(
  trace,
  invocation,
  targetError = null,
) {
  invocation?.onExecutionTrace?.(trace);
  if (trace && targetError && typeof targetError === 'object') {
    targetError.executionTrace = trace;
  }
  return trace;
}

function completeRequestCallSafely(
  completeInvocation,
  invocationOrId,
  abortOnly,
  targetError = null,
) {
  const invocation =
    invocationOrId && typeof invocationOrId === 'object' ?
      invocationOrId :
      null;
  const invocationId = invocation ? invocation.invocationId : invocationOrId;
  if (!completeInvocation ||
      typeof invocationId !== 'string' ||
      invocationId.length === 0) {
    return null;
  }
  const completion = completeInvocation(
    invocationId,
    {throwOnUnfinished: !abortOnly},
  );
  deliverRequestCallExecutionTrace(
    completion?.executionTrace ?? null,
    invocation,
    targetError,
  );
  return completion;
}

function buildRequestCellBridgeDelegate(
  bridgeInvoke,
  replicaContext,
  invocation,
) {
  if (typeof bridgeInvoke !== 'function') return undefined;
  return (call) => bridgeInvoke({...call, invocation, replicaContext});
}

function attachExecutionTraceToError(targetError, cause) {
  if (cause?.executionTrace !== undefined) {
    targetError.executionTrace = cause.executionTrace;
  }
  return targetError;
}

function assertRequestInvocationNotAborted(invocation) {
  if (invocation?.signal?.aborted === true) {
    invocation.onPreExecutionAbortSettled?.();
    throw createPreExecutionCancelledError(
      REQUEST_CANCELLED_BEFORE_EXECUTION,
      invocation.signal.reason,
    );
  }
}

function buildRequestCellComponentInvokeOptions(
  bridgeInvoke,
  replicaContext,
  invocation,
  tables,
) {
  const options = {
    beforeComponentInvoke: invocation.assertCurrentTarget,
    bindingCallDelegate: buildRequestCellBridgeDelegate(
      bridgeInvoke, replicaContext, invocation,
    ),
    deadlineMs: invocation.deadlineMs,
    tables,
  };
  if (typeof invocation.invocationId === 'string' && invocation.invocationId.length > 0) {
    options.invocationId = invocation.invocationId;
  }
  if (invocation.signal instanceof globalThis.AbortSignal) {
    options.signal = invocation.signal;
  }
  const onPreExecutionAbortSettled = invocation.onPreExecutionAbortSettled ?? null;
  if (onPreExecutionAbortSettled !== null) {
    options.onPreExecutionAbortSettled = onPreExecutionAbortSettled;
  }
  return options;
}

export {
  assertRequestCallBridge,
  assertRequestInvocationNotAborted,
  attachExecutionTraceToError,
  buildRequestCellComponentInvokeOptions,
  completeRequestCallSafely,
  resolveRequestCallBridgeCompletion,
};
