const BYTES_PER_KIB = 1024;
const KIB_PER_MIB = 1024;
const DEFAULT_EMIT_BUFFER_MIB = 16;
const DEFAULT_MAX_AGGREGATE_EMIT_BUFFER_MIB = 64;
const DEFAULT_CELL_EMIT_BUFFER_BYTES =
  DEFAULT_EMIT_BUFFER_MIB * KIB_PER_MIB * BYTES_PER_KIB;
const DEFAULT_MAX_AGGREGATE_EMIT_BUFFER_BYTES =
  DEFAULT_MAX_AGGREGATE_EMIT_BUFFER_MIB * KIB_PER_MIB * BYTES_PER_KIB;
const CELL_EMIT_BUFFER_META_SLOTS = 2;
const CELL_EMIT_BUFFER_HEADER_BYTES =
  CELL_EMIT_BUFFER_META_SLOTS * Int32Array.BYTES_PER_ELEMENT;
const DEFAULT_MEMORY_PRESSURE_RATIO = 0.85;
const ZERO = 0;
const ONE = 1;
const UNSET_TIMESTAMP = null;
const UNSET_INVOCATION_ID = null;
const MEMORY_PRESSURE_EXCEEDED_CODE =
  'request_cell_runtime_memory_pressure_exceeded';

function defaultCreatePressureError(projectedBytes, limitBytes) {
  const error = new Error(
    `Runtime aggregate emit buffer bytes (${projectedBytes}) exceeded ` +
      `limit (${limitBytes})`,
  );
  error.code = MEMORY_PRESSURE_EXCEEDED_CODE;
  return error;
}

function resolvePositiveSafeInteger(candidate, fallback) {
  return Number.isSafeInteger(candidate) && candidate > ZERO ?
    candidate :
    fallback;
}

function resetEmitBufferHeader(emitBuffer) {
  if (!(emitBuffer instanceof SharedArrayBuffer)) return;
  if (emitBuffer.byteLength < CELL_EMIT_BUFFER_HEADER_BYTES) return;
  const meta = new Int32Array(emitBuffer, 0, CELL_EMIT_BUFFER_META_SLOTS);
  Atomics.store(meta, 0, 0);
  Atomics.store(meta, 1, 0);
}

function acquireSlotEmitBuffer(state, emitBufferBytes) {
  if (!state || typeof state !== 'object') {
    return new SharedArrayBuffer(emitBufferBytes);
  }
  if (!(state.reusableEmitBuffer instanceof SharedArrayBuffer) ||
      state.reusableEmitBuffer.byteLength < emitBufferBytes) {
    state.reusableEmitBuffer = new SharedArrayBuffer(emitBufferBytes);
  }
  resetEmitBufferHeader(state.reusableEmitBuffer);
  return state.reusableEmitBuffer;
}

function markCellBusy(
  state,
  deadlineMs,
  nowMs = Date.now(),
  activeInvocationId = UNSET_INVOCATION_ID,
) {
  state.busy = true;
  state.busySinceMs = nowMs;
  state.activeDeadlineMs = deadlineMs;
  state.activeInvocationId =
    typeof activeInvocationId === 'string' && activeInvocationId.length > 0 ?
      activeInvocationId :
      UNSET_INVOCATION_ID;
}

function clearCellBusy(state) {
  state.busy = false;
  state.busySinceMs = UNSET_TIMESTAMP;
  state.activeDeadlineMs = UNSET_TIMESTAMP;
  state.activeInvocationId = UNSET_INVOCATION_ID;
}

function isCellBusyWithinDeadline(state, nowMs = Date.now()) {
  return state?.busy === true &&
    Number.isFinite(state.activeDeadlineMs) &&
    nowMs <= state.activeDeadlineMs;
}

function countEntryBusySlots(entry) {
  if (Array.isArray(entry?.slots)) {
    let busySlots = ZERO;
    for (const slot of entry.slots) {
      if (slot?.busy === true) {
        busySlots += ONE;
      }
    }
    return busySlots;
  }
  return entry?.busy === true ? ONE : ZERO;
}

function countBusyCells(cells) {
  if (!cells || typeof cells.values !== 'function') {
    return ZERO;
  }
  let count = ZERO;
  for (const entry of cells.values()) {
    count += countEntryBusySlots(entry);
  }
  return count;
}

class WasiComponentCellPressureTracker {
  constructor(options = {}) {
    this.maxAggregateEmitBufferBytes = resolvePositiveSafeInteger(
      options.maxAggregateEmitBufferBytes,
      DEFAULT_MAX_AGGREGATE_EMIT_BUFFER_BYTES,
    );
    this.defaultEmitBufferBytes = resolvePositiveSafeInteger(
      options.emitBufferBytes,
      DEFAULT_CELL_EMIT_BUFFER_BYTES,
    );
    const ratio = Number.isFinite(options.memoryPressureRatio) &&
        options.memoryPressureRatio > ZERO &&
        options.memoryPressureRatio <= ONE ?
      options.memoryPressureRatio :
      DEFAULT_MEMORY_PRESSURE_RATIO;
    this.pressureThresholdBytes = Math.floor(
      this.maxAggregateEmitBufferBytes * ratio,
    );
    this.activeEmitBufferBytes = ZERO;
    this.activeEmitBufferCount = ZERO;
    this.peakEmitBufferBytes = ZERO;
    this.rejectedPressureCount = ZERO;
    this.totalAcquiredCount = ZERO;
    this.totalReleasedCount = ZERO;
  }

  isMemoryPressured(additionalBytes = ZERO) {
    if (this.activeEmitBufferBytes + additionalBytes >
        this.maxAggregateEmitBufferBytes) {
      return true;
    }
    return this.activeEmitBufferBytes > ZERO &&
      this.activeEmitBufferBytes >= this.pressureThresholdBytes;
  }

  resolveEmitBufferBytes(callContextOptions, cell) {
    const explicitBytes = callContextOptions?.emitBufferBytes;
    if (Number.isSafeInteger(explicitBytes) && explicitBytes > ZERO) {
      return explicitBytes;
    }
    const contextBytes = cell?.budgets?.context_bytes;
    if (Number.isSafeInteger(contextBytes) && contextBytes > ZERO) {
      return Math.min(contextBytes, this.defaultEmitBufferBytes);
    }
    return this.defaultEmitBufferBytes;
  }

  acquireEmitBuffer(
    byteLength,
    createPressureError = defaultCreatePressureError,
  ) {
    const requestedBytes = resolvePositiveSafeInteger(
      byteLength,
      this.defaultEmitBufferBytes,
    );
    const projectedBytes = this.activeEmitBufferBytes + requestedBytes;
    if (projectedBytes > this.maxAggregateEmitBufferBytes) {
      this.rejectedPressureCount += ONE;
      throw createPressureError(
        projectedBytes,
        this.maxAggregateEmitBufferBytes,
      );
    }
    this.activeEmitBufferBytes = projectedBytes;
    this.activeEmitBufferCount += ONE;
    this.totalAcquiredCount += ONE;
    if (projectedBytes > this.peakEmitBufferBytes) {
      this.peakEmitBufferBytes = projectedBytes;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseEmitBuffer(requestedBytes);
    };
  }

  releaseEmitBuffer(releaseFnOrByteLength) {
    if (typeof releaseFnOrByteLength === 'function') {
      releaseFnOrByteLength();
      return;
    }
    const byteLength = Number.isSafeInteger(releaseFnOrByteLength) ?
      releaseFnOrByteLength :
      ZERO;
    this.activeEmitBufferBytes = Math.max(
      ZERO,
      this.activeEmitBufferBytes - byteLength,
    );
    this.activeEmitBufferCount = Math.max(
      ZERO,
      this.activeEmitBufferCount - ONE,
    );
    this.totalReleasedCount += ONE;
  }

  getTelemetry(cells) {
    const instanceCount = Number.isSafeInteger(cells?.size) ?
      cells.size :
      ZERO;
    return Object.freeze({
      activeEmitBufferBytes: this.activeEmitBufferBytes,
      activeEmitBufferCount: this.activeEmitBufferCount,
      activeEmitBuffers: this.activeEmitBufferCount,
      busyCellCount: countBusyCells(cells),
      instanceCount,
      maxAggregateEmitBufferBytes: this.maxAggregateEmitBufferBytes,
      peakEmitBufferBytes: this.peakEmitBufferBytes,
      rejectedAllocations: this.rejectedPressureCount,
      rejectedPressureCount: this.rejectedPressureCount,
      totalAcquiredCount: this.totalAcquiredCount,
      totalReleasedCount: this.totalReleasedCount,
    });
  }
}

function resolveEffectiveMaxEmitPayloadBytes(
  callContext,
  emitBuffer,
  requestedBytes,
) {
  if (Number.isSafeInteger(callContext.maxEmitPayloadBytes)) {
    return callContext.maxEmitPayloadBytes;
  }
  if (emitBuffer.byteLength > requestedBytes) {
    return Math.max(ZERO, requestedBytes - CELL_EMIT_BUFFER_HEADER_BYTES);
  }
  return undefined;
}

function buildCallContextPayload(callContext, emitBuffer, emitBufferBytes) {
  return {
    emitBudget: Number.isSafeInteger(callContext.emitBudget) ?
      callContext.emitBudget :
      ZERO,
    emitBuffer,
    maxEmitPayloadBytes: resolveEffectiveMaxEmitPayloadBytes(
      callContext,
      emitBuffer,
      emitBufferBytes,
    ),
    nestedCallBudget:
      Number.isSafeInteger(callContext.nestedCallBudget) ?
        callContext.nestedCallBudget :
        ZERO,
    onCallBounded: callContext.onCallBounded === true,
  };
}

function acquireHeldCallEmitBuffer(
  tracker,
  callContext,
  state,
  createPressureError,
) {
  if (callContext === undefined) {
    return {
      emitBuffer: undefined,
      emitBufferBytes: ZERO,
      releaseEmitBuffer: () => {},
    };
  }
  const emitBufferBytes = tracker.resolveEmitBufferBytes(
    callContext,
    state?.cell,
  );
  const releaseEmitBuffer = tracker.acquireEmitBuffer(
    emitBufferBytes,
    createPressureError,
  );
  let emitBuffer;
  try {
    emitBuffer = acquireSlotEmitBuffer(state, emitBufferBytes);
  } catch (error) {
    releaseEmitBuffer();
    throw error;
  }
  return {emitBuffer, emitBufferBytes, releaseEmitBuffer};
}

function prepareCallEmitPayload(
  tracker,
  payload,
  options,
  createPressureError,
  state,
) {
  const noop = () => {};
  if (options.callContext === undefined) {
    return {
      abortReleaseEmitBuffer: noop,
      emitBuffer: undefined,
      releaseEmitBuffer: noop,
    };
  }
  if (options.heldEmitBuffer instanceof SharedArrayBuffer) {
    resetEmitBufferHeader(options.heldEmitBuffer);
    const emitBufferBytes = Number.isSafeInteger(options.heldEmitBufferBytes) &&
        options.heldEmitBufferBytes > ZERO ?
      options.heldEmitBufferBytes :
      tracker.resolveEmitBufferBytes(options.callContext, state?.cell);
    payload.callContext = buildCallContextPayload(
      options.callContext,
      options.heldEmitBuffer,
      emitBufferBytes,
    );
    const abortReleaseEmitBuffer = options.releaseHeldEmitBuffer === undefined ?
      noop :
      options.releaseHeldEmitBuffer;
    return {
      abortReleaseEmitBuffer,
      emitBuffer: options.heldEmitBuffer,
      releaseEmitBuffer: noop,
    };
  }
  const {emitBuffer, emitBufferBytes, releaseEmitBuffer} =
    acquireHeldCallEmitBuffer(
      tracker,
      options.callContext,
      state,
      createPressureError,
    );
  payload.callContext = buildCallContextPayload(
    options.callContext,
    emitBuffer,
    emitBufferBytes,
  );
  return {
    abortReleaseEmitBuffer: releaseEmitBuffer,
    emitBuffer,
    releaseEmitBuffer,
  };
}

function normalizeCallInvokeOptions(options = {}) {
  return {
    ...options,
    callContext: options.callContext || {
      emitBudget: options.emitBudget,
      emitBufferBytes: options.emitBufferBytes,
      maxEmitPayloadBytes: options.maxEmitPayloadBytes,
      nestedCallBudget: options.nestedCallBudget,
      onCallBounded: options.onCallBounded === true,
    },
  };
}

const SIGNAL_ABORT_EVENT = 'abort';
const DEFAULT_SIGNAL_ABORT_MESSAGE = 'Call Cell invocation aborted';
const CALLER_SIGNAL_ABORT_MARKER = Symbol('caller_invocation_signal_abort');
const PRESERVE_REPLICA_STATE_PROP = 'preserveReplicaState';

function isCallerSignalAbortError(error) {
  return Boolean(error) &&
    typeof error === 'object' &&
    error[CALLER_SIGNAL_ABORT_MARKER] === true;
}

function canWritePreserveReplicaState(error) {
  if (!error || typeof error !== 'object') return false;
  const descriptor = Object.getOwnPropertyDescriptor(
    error,
    PRESERVE_REPLICA_STATE_PROP,
  );
  if (descriptor) return descriptor.writable === true;
  return Object.isExtensible(error);
}

function copyPreservableErrorFields(wrapped, error) {
  if (!error || typeof error !== 'object') return;
  if (typeof error.name === 'string' && error.name.length > 0) {
    wrapped.name = error.name;
  }
  if (error.code !== undefined) wrapped.code = error.code;
  if (error.classification !== undefined) {
    wrapped.classification = error.classification;
  }
  if (error.invoked === true) wrapped.invoked = true;
}

function wrapPreservableError(error) {
  const message = typeof error?.message === 'string' && error.message.length > 0 ?
    error.message :
    DEFAULT_SIGNAL_ABORT_MESSAGE;
  const wrapped = new Error(
    message,
    error !== undefined ? {cause: error} : undefined,
  );
  copyPreservableErrorFields(wrapped, error);
  return wrapped;
}

function markPreserveReplicaState(error) {
  if (error?.preserveReplicaState === true) return error;
  if (canWritePreserveReplicaState(error)) {
    error.preserveReplicaState = true;
    return error;
  }
  const wrapped = wrapPreservableError(error);
  wrapped.preserveReplicaState = true;
  return wrapped;
}

function tagCallerSignalAbortError(reason) {
  const wrapped = wrapPreservableError(reason);
  Object.defineProperty(wrapped, CALLER_SIGNAL_ABORT_MARKER, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  });
  return wrapped;
}

function assertInvocationSignalNotAborted(signal) {
  if (signal instanceof globalThis.AbortSignal && signal.aborted) {
    const wrapped = wrapPreservableError(signal.reason);
    wrapped.preserveReplicaState = true;
    throw wrapped;
  }
}

function createInvocationSignalWatcher(signal, onAbortCleanup) {
  if (!(signal instanceof globalThis.AbortSignal)) {
    return {cancel: () => {}, promise: null};
  }
  const abortError = () => tagCallerSignalAbortError(signal.reason);
  if (signal.aborted) {
    onAbortCleanup();
    const rejected = Promise.reject(abortError());
    rejected.catch(() => {});
    return {cancel: () => {}, promise: rejected};
  }
  let onAbort = null;
  const promise = new Promise((_resolve, reject) => {
    onAbort = () => {
      onAbortCleanup();
      reject(abortError());
    };
    signal.addEventListener(SIGNAL_ABORT_EVENT, onAbort, {once: true});
  });
  promise.catch(() => {});
  return {
    cancel: () => {
      if (onAbort) {
        signal.removeEventListener(SIGNAL_ABORT_EVENT, onAbort);
      }
    },
    promise,
  };
}

export {
  CELL_EMIT_BUFFER_META_SLOTS,
  DEFAULT_CELL_EMIT_BUFFER_BYTES,
  WasiComponentCellPressureTracker,
  acquireHeldCallEmitBuffer,
  assertInvocationSignalNotAborted,
  clearCellBusy,
  createInvocationSignalWatcher,
  isCallerSignalAbortError,
  isCellBusyWithinDeadline,
  markCellBusy,
  markPreserveReplicaState,
  normalizeCallInvokeOptions,
  prepareCallEmitPayload,
  resetEmitBufferHeader,
};
