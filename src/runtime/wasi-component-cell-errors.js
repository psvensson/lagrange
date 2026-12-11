/**
 * Typed error vocabulary of the WASI component Cell runtime and its
 * derivation owner: one error class and one closed code set for both.
 *
 * @module runtime/wasi-component-cell-errors
 */
const WASI_COMPONENT_CELL_ERROR_NAME = 'WasiComponentCellError';
const WASI_COMPONENT_CELL_ERROR_MESSAGE = Object.freeze({
  ALREADY_INVOKING: 'Component instance already has an active invocation',
  INVOCATION_FAILED: 'Component invocation failed',
  NOT_READY: 'Component instance is not ready',
  START_FAILED: 'Component startup failed',
  STOPPED: 'Component instance stopped',
});

const WASI_COMPONENT_CELL_ERROR_CODE = Object.freeze({
  BUDGET_EXHAUSTED: 'request_cell_budget_exhausted',
  COMPONENT_FAILED: 'request_cell_component_failed',
  COMPONENT_DERIVATION_EXHAUSTED:
    'request_cell_component_derivation_exhausted',
  COMPONENT_DERIVATION_FAILED: 'request_cell_component_derivation_failed',
  COMPONENT_UNAVAILABLE: 'request_cell_component_unavailable',
  CONCURRENT_INVOCATION: 'request_cell_concurrent_invocation',
  CONTEXT_BUDGET_EXCEEDED: 'request_cell_context_budget_exceeded',
  EMIT_BUFFER_OVERFLOW: 'request_cell_emit_buffer_overflow',
  RUNTIME_MEMORY_PRESSURE_EXCEEDED:
    'request_cell_runtime_memory_pressure_exceeded',
  START_FAILED: 'request_cell_start_failed',
});

const WALL_BUDGET_FIELD = 'wall_time_ms';
const WALL_BUDGET_EXHAUSTED_OFFSET_MS = 1;
const PRE_EXECUTION_REASON = Object.freeze({
  CANCELLED: 'cancelled',
  DEADLINE_EXHAUSTED: 'deadline_exhausted',
  DRAINING: 'draining',
  GENERATION_STALE: 'generation_stale',
  MEMORY_PRESSURE: 'memory_pressure',
  NONE: 'none',
  NOT_READY: 'not_ready',
  OVERLOADED: 'overloaded',
  PARENT_HOLD_RESERVE_EXHAUSTED: 'parent_hold_reserve_exhausted',
  STOPPED: 'stopped',
});
const PRE_EXECUTION_ERROR_MESSAGE = Object.freeze({
  DRAINING: 'Component instance is draining',
  GENERATION_STALE: 'Component slot pool generation is stale',
  MEMORY_PRESSURE:
    'Binding slot pool scale-up blocked by runtime memory pressure (emit buffer budget)',
  OVERLOADED: 'Binding slot wait queue depth exhausted',
  PARENT_HOLD_RESERVE_EXHAUSTED: 'Binding slot pool parent-hold reserve exhausted',
  WAIT_CANCELLED: 'Component invocation cancelled while waiting for a slot',
});

class WasiComponentCellError extends Error {
  constructor(code, message, options = {}) {
    super(message, {cause: options.cause});
    this.name = WASI_COMPONENT_CELL_ERROR_NAME;
    this.code = code;
    if (options.preserveReplicaState === true) {
      this.preserveReplicaState = true;
    }
    Object.assign(this, options.detail);
  }
}

function createPreExecutionCellError(code, message, preExecutionReason, extra = {}) {
  const {cause, detail} = extra;
  return new WasiComponentCellError(code, message, {
    ...(cause !== undefined ? {cause} : {}),
    detail: {preExecution: true, preExecutionReason, ...detail},
    preserveReplicaState: true,
  });
}

function createPreExecutionDrainingError() {
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    PRE_EXECUTION_ERROR_MESSAGE.DRAINING,
    PRE_EXECUTION_REASON.DRAINING,
    {detail: {draining: true}},
  );
}

function createPreExecutionStoppedError() {
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    WASI_COMPONENT_CELL_ERROR_MESSAGE.STOPPED,
    PRE_EXECUTION_REASON.STOPPED,
  );
}

function createPreExecutionNotReadyError() {
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    WASI_COMPONENT_CELL_ERROR_MESSAGE.NOT_READY,
    PRE_EXECUTION_REASON.NOT_READY,
  );
}

function createPreExecutionGenerationStaleError(message) {
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    message || PRE_EXECUTION_ERROR_MESSAGE.GENERATION_STALE,
    PRE_EXECUTION_REASON.GENERATION_STALE,
  );
}

function createPreExecutionOverloadedError(message) {
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED,
    message || PRE_EXECUTION_ERROR_MESSAGE.OVERLOADED,
    PRE_EXECUTION_REASON.OVERLOADED,
  );
}

function createPreExecutionDeadlineError(limitMs, customMessage) {
  const actualMs = limitMs + WALL_BUDGET_EXHAUSTED_OFFSET_MS;
  const message = customMessage ||
    `Binding ${WALL_BUDGET_FIELD} budget exhausted (${actualMs} > ${limitMs})`;
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED,
    message,
    PRE_EXECUTION_REASON.DEADLINE_EXHAUSTED,
  );
}

function createPreExecutionCancelledError(customMessage, cause) {
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED,
    customMessage || PRE_EXECUTION_ERROR_MESSAGE.WAIT_CANCELLED,
    PRE_EXECUTION_REASON.CANCELLED,
    cause !== undefined ? {cause} : {},
  );
}

function createPreExecutionMemoryPressureError(message) {
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED,
    message || PRE_EXECUTION_ERROR_MESSAGE.MEMORY_PRESSURE,
    PRE_EXECUTION_REASON.MEMORY_PRESSURE,
  );
}

function createPreExecutionReserveExhaustedError(message) {
  return createPreExecutionCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED,
    message || PRE_EXECUTION_ERROR_MESSAGE.PARENT_HOLD_RESERVE_EXHAUSTED,
    PRE_EXECUTION_REASON.PARENT_HOLD_RESERVE_EXHAUSTED,
  );
}

export {
  PRE_EXECUTION_REASON,
  WASI_COMPONENT_CELL_ERROR_CODE,
  WASI_COMPONENT_CELL_ERROR_MESSAGE,
  WasiComponentCellError,
  createPreExecutionCancelledError,
  createPreExecutionDeadlineError,
  createPreExecutionDrainingError,
  createPreExecutionGenerationStaleError,
  createPreExecutionMemoryPressureError,
  createPreExecutionNotReadyError,
  createPreExecutionOverloadedError,
  createPreExecutionReserveExhaustedError,
  createPreExecutionStoppedError,
};
