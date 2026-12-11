/**
 * Call-cell invocation path for the WasmComponentDriver (extracted to keep
 * the driver under the file-size cap). Owns: call-cell identification, the
 * call-context host wiring, bounded emit partial collection, and the
 * component invoke for call/pushdown lineage cells.
 */

import {
  CALL_DELEGATION_USAGE_ZERO,
} from '../service/call-delegation-contract.js';
import {
  DEPLOYMENT_BINDING_SOURCE_KIND,
} from '../control-plane/owners/deployment-binding-contract.js';
import {createCallContextHost} from './call-cell-context-host.js';
import {
  DEFAULT_CELL_EMIT_BUFFER_BYTES,
} from './wasi-component-cell-pressure-tracker.js';

const CALL_CELL_PARTIAL_KEY_PREFIX = 'partial:';
const CALL_CELL_REDUCE_EXPORT = 'reduce';
const CALL_CELL_EMIT_TUPLE_LENGTH = 2;
const CALL_CELL_INVOKE_OPTION_DEFAULTS = Object.freeze({
  EMIT_BUDGET: 0,
  NESTED_CALL_BUDGET: 0,
});
const CALL_CELL_RESULT_FIELD = Object.freeze({
  VALUE: 'value',
  PARTIALS: 'partials',
});
const CALL_CELL_DRIVER_MESSAGE = Object.freeze({
  PARTIALS_INVALID:
    'Call Cell component returned partials outside the emit tuple contract',
});
const CALL_CELL_DRIVER_ERROR_NAME = 'CallCellDriverError';
const CALL_CELL_DRIVER_ERROR_CODE = 'call_cell_driver_invoke_failed';

class CallCellDriverError extends Error {
  constructor(message, options = {}) {
    super(message, {cause: options.cause});
    this.name = CALL_CELL_DRIVER_ERROR_NAME;
    this.code = CALL_CELL_DRIVER_ERROR_CODE;
  }
}

function isCallCell(cell) {
  return cell?.sourceKind === DEPLOYMENT_BINDING_SOURCE_KIND.CALL ||
    cell?.sourceKind === DEPLOYMENT_BINDING_SOURCE_KIND.PUSHDOWN;
}

function isCallCellComponentResult(result) {
  return result !== null &&
    typeof result === 'object' &&
    CALL_CELL_RESULT_FIELD.VALUE in result &&
    CALL_CELL_RESULT_FIELD.PARTIALS in result;
}

function assertCallCellPartials(partials) {
  const valid = Array.isArray(partials) && partials.every(
    (entry) => Array.isArray(entry) &&
      entry.length === CALL_CELL_EMIT_TUPLE_LENGTH &&
      typeof entry[0] === 'string' &&
      typeof entry[1] === 'string',
  );
  if (!valid) {
    throw new CallCellDriverError(CALL_CELL_DRIVER_MESSAGE.PARTIALS_INVALID);
  }
}

function resolveCallCellEmitBufferBytes(options, cell) {
  const explicitBytes = options.emitBufferBytes;
  if (Number.isSafeInteger(explicitBytes) && explicitBytes > 0) {
    return Math.min(explicitBytes, DEFAULT_CELL_EMIT_BUFFER_BYTES);
  }
  const contextBytes = cell?.budgets?.context_bytes;
  if (Number.isSafeInteger(contextBytes) && contextBytes > 0) {
    return Math.min(contextBytes, DEFAULT_CELL_EMIT_BUFFER_BYTES);
  }
  return undefined;
}

function resolveCallBoundedDelegate(options, deps, invocation) {
  const explicitHandler = options.onCallBounded;
  if (explicitHandler === false) {
    return undefined;
  }
  if (explicitHandler) {
    return explicitHandler;
  }
  const bridge = deps?.requestCallBridge;
  const budget = options.nestedCallBudget;
  const isDelegatedZeroBudget =
    options.delegated === true && budget === 0;
  if (!bridge ||
      invocation?.exportName === CALL_CELL_REDUCE_EXPORT ||
      !Number.isSafeInteger(budget) ||
      (budget <= 0 && !isDelegatedZeroBudget)) {
    return undefined;
  }
  const replicaContext = deps.replicaContext;
  return (name, argumentsJson) =>
    bridge({argumentsJson, invocation, name, replicaContext});
}

function callCellInvokeOptions(invocation, cell, deps) {
  const options = invocation?.callCell || {};
  return Object.freeze({
    emitBudget: Number.isSafeInteger(options.emitBudget) ?
      options.emitBudget :
      CALL_CELL_INVOKE_OPTION_DEFAULTS.EMIT_BUDGET,
    emitBufferBytes: resolveCallCellEmitBufferBytes(options, cell),
    nestedCallBudget: Number.isSafeInteger(options.nestedCallBudget) ?
      options.nestedCallBudget :
      CALL_CELL_INVOKE_OPTION_DEFAULTS.NESTED_CALL_BUDGET,
    onCallBounded: resolveCallBoundedDelegate(options, deps, invocation),
  });
}

function readCallCellNoopContexts() {
  return [];
}

function writeCallCellNoopEffects() {}

function buildCallComponentInvokeOptions(invocation, budgets, hasCallBounded) {
  const options = {
    beforeComponentInvoke: invocation.assertCurrentTarget,
    callContext: {
      emitBudget: budgets.emitBudget,
      nestedCallBudget: budgets.nestedCallBudget,
      onCallBounded: hasCallBounded,
    },
    deadlineMs: invocation.deadlineMs,
    exportName: invocation.exportName,
    ...(typeof invocation.invocationId === 'string' && invocation.invocationId.length > 0 ?
      {invocationId: invocation.invocationId} :
      {}),
    tables: [],
  };
  if (budgets.emitBufferBytes !== undefined) {
    options.callContext.emitBufferBytes = budgets.emitBufferBytes;
  }
  if (hasCallBounded) {
    options.bindingCallDelegate = ({argumentsJson, name}) =>
      budgets.onCallBounded(name, argumentsJson);
    options.maxHostCalls = budgets.nestedCallBudget;
  }
  if (invocation.signal instanceof globalThis.AbortSignal) {
    options.signal = invocation.signal;
  }
  if (invocation.onWorkerCpuDeltaUs !== undefined) {
    options.onWorkerCpuDeltaUs = invocation.onWorkerCpuDeltaUs;
  }
  return options;
}

function unwrapCallCellComponentOutcome(result) {
  if (isCallCellComponentResult(result)) {
    return {rawPartials: result.partials, value: result.value};
  }
  return {rawPartials: [], value: result};
}

/**
 * Invoke a call/pushdown cell's run or reduce export, collecting bounded
 * emitted partials. The component runtime and lifecycle-error mapping are
 * injected by the driver so this module stays free of driver internals.
 *
 * @param {object} deps
 * @param {(serviceId, args, read, write, cancel, options) => Promise}
 *   deps.invokeComponent the component runtime invoke bound by the driver
 * @param {(serviceId) => Promise} deps.stopComponent stop on failure
 * @param {(cause) => never} deps.failLifecycle map a cause to a lifecycle error
 */
function completeCallCellBridgeInvocation(
  deps,
  invocationId,
  throwOnUnfinished,
) {
  const completeFn = deps?.completeInvocation;
  if (!completeFn || typeof invocationId !== 'string') {
    return {delegationUsage: null, executionTrace: null};
  }
  const usage = completeFn(invocationId, {throwOnUnfinished});
  return {
    delegationUsage: usage || CALL_DELEGATION_USAGE_ZERO,
    executionTrace: usage?.executionTrace ?? null,
  };
}

function attachUsageOnFailure(cause, deps, invocationId, bridgeCompleted) {
  if (bridgeCompleted) return;
  const {delegationUsage, executionTrace} = completeCallCellBridgeInvocation(
    deps, invocationId, false,
  );
  if (cause && typeof cause === 'object') {
    if (delegationUsage) cause.delegationUsage = delegationUsage;
    if (executionTrace) cause.executionTrace = executionTrace;
  }
}

async function runCallCellComponent(deps, invocation, serviceId, budgets, hasCallBounded) {
  let bridgeCompleted = false;
  try {
    const result = await deps.invokeComponent(
      serviceId,
      invocation.args || [],
      readCallCellNoopContexts,
      writeCallCellNoopEffects,
      buildCallComponentInvokeOptions(invocation, budgets, hasCallBounded),
    );
    bridgeCompleted = true;
    const {delegationUsage, executionTrace} = completeCallCellBridgeInvocation(
      deps, invocation?.invocationId, true,
    );
    return {delegationUsage, executionTrace, result};
  } catch (cause) {
    attachUsageOnFailure(cause, deps, invocation?.invocationId, bridgeCompleted);
    if (cause?.preserveReplicaState === true) throw cause;
    await deps.stopComponent(serviceId);
    deps.failLifecycle(cause);
  }
}

async function invokeCallCell(deps, invocation, serviceId, cell) {
  const resolvedCell = cell === undefined ? deps?.cell : cell;
  const budgets = callCellInvokeOptions(invocation, resolvedCell, deps);
  const hasCallBounded = typeof budgets.onCallBounded === 'function';
  const {emits, host} = createCallContextHost({
    emitBudget: budgets.emitBudget,
    nestedCallBudget: budgets.nestedCallBudget,
    onCallBounded: budgets.onCallBounded,
  });
  const {delegationUsage, executionTrace, result} = await runCallCellComponent(
    deps, invocation, serviceId, budgets, hasCallBounded,
  );
  const {rawPartials, value} = unwrapCallCellComponentOutcome(result);
  for (const [key, partial] of rawPartials) {
    host.emit(key, partial);
  }
  assertCallCellPartials(emits);
  const outcome = {
    partials: emits.map(([key, partial]) => Object.freeze({
      key: `${CALL_CELL_PARTIAL_KEY_PREFIX}${key}`,
      partial,
    })),
    result: value,
  };
  if (delegationUsage) outcome.delegationUsage = delegationUsage;
  if (executionTrace) outcome.executionTrace = executionTrace;
  return outcome;
}

export {invokeCallCell, isCallCell};
