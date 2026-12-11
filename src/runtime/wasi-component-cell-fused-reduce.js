/**
 * Held-slot two-turn execution owner for single-shard ephemeral Call Cell
 * reduce fusion. Executes the guest's `reduce(partials, userArgumentsJson)`
 * export immediately after `run` completes on the same already-acquired
 * WasiComponentCellRuntime worker slot and before `releasePoolSlot`.
 */

import {
  CALL_CELL_FUSED_REDUCE_STATUS,
  normalizeFusedComponentResult,
} from '../service/call-cell-fused-reduce-contract.js';
import {
  WASI_COMPONENT_CELL_ERROR_CODE,
  WasiComponentCellError,
} from './wasi-component-cell-errors.js';
import {
  acquireHeldCallEmitBuffer,
  assertInvocationSignalNotAborted,
} from './wasi-component-cell-pressure-tracker.js';
import {computeInvocationWallBudget} from './wasi-component-cell-slot-pool.js';

const FUSED_REDUCE_EXPORT = 'reduce';
const ZERO = 0;

function createEmitBufferPressureError(actual, limit) {
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.RUNTIME_MEMORY_PRESSURE_EXCEEDED,
    `Runtime aggregate emit buffer bytes exceeded (${actual} > ${limit})`,
    {preserveReplicaState: true},
  );
}

function buildFusedReduceInvokeOptions(options, prepared, held) {
  return {
    beforeComponentInvoke: undefined,
    bindingCallDelegate: undefined,
    callContext: {
      emitBudget: ZERO,
      nestedCallBudget: ZERO,
      onCallBounded: false,
    },
    deadlineMs: options.deadlineMs,
    exportName: FUSED_REDUCE_EXPORT,
    ...(held.emitBuffer !== undefined ? {
      heldEmitBuffer: held.emitBuffer,
      heldEmitBufferBytes: held.emitBufferBytes,
      releaseHeldEmitBuffer: held.releaseEmitBuffer,
    } : {}),
    ...(prepared.onWorkerCpuDeltaUs !== undefined ?
      {onWorkerCpuDeltaUs: prepared.onWorkerCpuDeltaUs} :
      {}),
    ...(options.signal !== undefined ? {signal: options.signal} : {}),
    tables: [],
  };
}

async function executeHeldSlotFusedReduce({
  held,
  options,
  runOutput,
  runtime,
  serviceId,
  state,
}) {
  const prepared = await options.prepareFusedReduce(runOutput);
  if (!prepared) {
    return null;
  }
  assertInvocationSignalNotAborted(options.signal);
  const reduceWallBudget = computeInvocationWallBudget(state.cell, {
    deadlineMs: options.deadlineMs,
  });
  state.activeDeadlineMs = reduceWallBudget.deadlineMs;
  runtime.remainingWallBudgetMs(
    reduceWallBudget.deadlineMs,
    reduceWallBudget.configuredBudgetMs,
  );
  await runtime.requireInputBudget(serviceId, state, prepared.args);
  const reduceOptions = buildFusedReduceInvokeOptions(options, prepared, held);
  const reduceResult = await runtime.invokeComponent(
    state,
    prepared.args,
    [],
    reduceWallBudget,
    reduceOptions,
  );
  runtime.requireResultBudgets(state, reduceResult, []);
  prepared.onFusedReduceInvoked?.();
  const componentResult = normalizeFusedComponentResult(
    reduceResult.value,
    {preserveReplicaState: true},
  );
  return Object.freeze({
    componentResult,
    inputPartialsDigest: prepared.inputPartialsDigest,
    replicaId: prepared.replicaId,
    status: CALL_CELL_FUSED_REDUCE_STATUS.COMPLETED,
  });
}

async function executeSingleTurnOnSlot({
  args,
  cancelOperation,
  invocationAbort,
  options,
  runtime,
  state,
  tableReads,
  wallBudget,
  writeEffects,
}) {
  const result = await runtime.invokeComponent(
    state, args, tableReads, wallBudget, options,
  );
  runtime.requireResultBudgets(state, result, tableReads);
  await runtime.runWithinWallBudget(
    () => writeEffects(result.effects, wallBudget),
    wallBudget.deadlineMs,
    wallBudget.configuredBudgetMs,
    cancelOperation,
    invocationAbort.signal,
  );
  return result;
}

async function invokeOnAcquiredSlot({
  args,
  cancelOperation,
  invocationAbort,
  options,
  readContexts,
  runtime,
  serviceId,
  state,
  wallBudget,
  writeEffects,
}) {
  await runtime.requireInputBudget(serviceId, state, args);
  const tableReads = await runtime.readInvocationContexts(
    state,
    readContexts,
    wallBudget,
    cancelOperation,
    invocationAbort.signal,
  );
  if (!options.prepareFusedReduce) {
    const result = await executeSingleTurnOnSlot({
      args, cancelOperation, invocationAbort, options,
      runtime, state, tableReads, wallBudget, writeEffects,
    });
    return result.partials !== undefined ?
      {partials: result.partials, value: result.value} :
      result.value;
  }
  const held = acquireHeldCallEmitBuffer(
    runtime.pressureTracker,
    options.callContext,
    state,
    createEmitBufferPressureError,
  );
  try {
    const turnOneOptions = held.emitBuffer !== undefined ? {
      ...options,
      heldEmitBuffer: held.emitBuffer,
      heldEmitBufferBytes: held.emitBufferBytes,
      releaseHeldEmitBuffer: held.releaseEmitBuffer,
    } : options;
    const result = await executeSingleTurnOnSlot({
      args, cancelOperation, invocationAbort, options: turnOneOptions,
      runtime, state, tableReads, wallBudget, writeEffects,
    });
    const runOutput = result.partials !== undefined ?
      {partials: result.partials, value: result.value} :
      {partials: [], value: result.value};
    const fusedReduce = await executeHeldSlotFusedReduce({
      held, options, runOutput, runtime, serviceId, state,
    });
    return fusedReduce ? {...runOutput, fusedReduce} : runOutput;
  } finally {
    held.releaseEmitBuffer();
  }
}

export {
  invokeOnAcquiredSlot,
};
