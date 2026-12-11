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
  prepareFusedReduceInputs,
} from '../service/call-cell-fused-reduce-contract.js';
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

function buildCallComponentInvokeOptions(
  invocation,
  budgets,
  hasCallBounded,
  prepareFusedReduce,
) {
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
  if (prepareFusedReduce !== undefined) {
    options.prepareFusedReduce = prepareFusedReduce;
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

function attachUsageOnFailure(
  cause,
  deps,
  invocationId,
  bridgeCompleted,
  settledBridge,
) {
  const resolved = bridgeCompleted ?
    settledBridge :
    completeCallCellBridgeInvocation(deps, invocationId, false);
  if (!resolved || !cause || typeof cause !== 'object' || !Object.isExtensible(cause)) {
    return;
  }
  if (resolved.delegationUsage && cause.delegationUsage === undefined) {
    cause.delegationUsage = resolved.delegationUsage;
  }
  if (resolved.executionTrace && cause.executionTrace === undefined) {
    cause.executionTrace = resolved.executionTrace;
  }
}

function collectFormattedRunPartials(rawPartials, emits, host) {
  for (const [key, partial] of rawPartials) {
    host.emit(key, partial);
  }
  assertCallCellPartials(emits);
  return emits.map(([key, partial]) => Object.freeze({
    key: `${CALL_CELL_PARTIAL_KEY_PREFIX}${key}`,
    partial,
  }));
}

function buildFusedReducePreparer({deps, emits, host, invocation, state}) {
  const fused = invocation?.fusedReduce;
  if (!fused) return undefined;
  return (runResult) => {
    fused.onRunCompleted?.();
    state.bridgeCompleted = true;
    state.settledBridge = completeCallCellBridgeInvocation(
      deps, invocation.invocationId, true,
    );
    const {rawPartials, value} = unwrapCallCellComponentOutcome(runResult);
    const formattedPartials = collectFormattedRunPartials(rawPartials, emits, host);
    state.preparedRun = {formattedPartials, value};
    const prepared = prepareFusedReduceInputs({
      formattedPartials,
      invocationId: invocation.invocationId,
      pageMeta: fused.pageMeta,
      partitionId: invocation.executingPartitionId ?? null,
      rawRunResult: value,
      route: fused.route,
      spec: fused.spec,
      userArgumentsJson: fused.userArgumentsJson,
    });
    fused.onFusedReduceStarted?.();
    return {
      args: prepared.args,
      inputPartialsDigest: prepared.inputPartialsDigest,
      onFusedReduceInvoked: fused.onFusedReduceInvoked,
      onWorkerCpuDeltaUs: fused.onWorkerCpuDeltaUs,
      replicaId: prepared.replicaId,
    };
  };
}

async function runCallCellComponent(
  deps, invocation, serviceId, budgets, hasCallBounded, fusedState, prepareFusedReduce,
) {
  try {
    const result = await deps.invokeComponent(
      serviceId,
      invocation.args || [],
      readCallCellNoopContexts,
      writeCallCellNoopEffects,
      buildCallComponentInvokeOptions(
        invocation, budgets, hasCallBounded, prepareFusedReduce,
      ),
    );
    if (!fusedState.bridgeCompleted) {
      fusedState.bridgeCompleted = true;
      fusedState.settledBridge = completeCallCellBridgeInvocation(
        deps, invocation?.invocationId, true,
      );
    }
    return {
      delegationUsage: fusedState.settledBridge?.delegationUsage ?? null,
      executionTrace: fusedState.settledBridge?.executionTrace ?? null,
      result,
    };
  } catch (cause) {
    attachUsageOnFailure(
      cause, deps, invocation?.invocationId,
      fusedState.bridgeCompleted, fusedState.settledBridge,
    );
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
  const fusedState = {
    bridgeCompleted: false,
    preparedRun: null,
    settledBridge: null,
  };
  const prepareFusedReduce = buildFusedReducePreparer({
    deps, emits, host, invocation, state: fusedState,
  });
  const {delegationUsage, executionTrace, result} = await runCallCellComponent(
    deps, invocation, serviceId, budgets, hasCallBounded,
    fusedState, prepareFusedReduce,
  );
  let formattedPartials;
  let value;
  if (fusedState.preparedRun !== null) {
    formattedPartials = fusedState.preparedRun.formattedPartials;
    value = fusedState.preparedRun.value;
  } else {
    const unwrapped = unwrapCallCellComponentOutcome(result);
    formattedPartials = collectFormattedRunPartials(unwrapped.rawPartials, emits, host);
    value = unwrapped.value;
  }
  const outcome = {
    partials: formattedPartials,
    result: value,
  };
  if (result && typeof result === 'object' && result.fusedReduce !== undefined) {
    outcome.fusedReduce = result.fusedReduce;
  }
  if (delegationUsage) outcome.delegationUsage = delegationUsage;
  if (executionTrace) outcome.executionTrace = executionTrace;
  return outcome;
}

export {invokeCallCell, isCallCell};
