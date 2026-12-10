/**
 * Canonical bounded drain coordinator for WASI component Cell runtime pools
 * and raw slots.
 *
 * Contract:
 *   1. Closing local admission (`beginEntryDrain`) marks the pool/slot as
 *      draining, fails queued unstarted waiters pre-execution (`preExecution:
 *      true`, `preserveReplicaState: true`), and aborts unready startup slots,
 *      while keeping active in-flight workers and their host-call responders
 *      alive.
 *   2. `waitForEntryDrain` settles as soon as all active busy slots finish, a
 *      forced stop (`abortEntryDrain`) preempts the drain, or `drainTimeoutMs`
 *      expires.
 *   3. Forced stops (`force: true` or `drainTimeoutMs === 0`, including whole-
 *      node shutdown) never wait on in-flight work.
 *
 * @module runtime/wasi-component-cell-drain
 */

import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  WASI_COMPONENT_CELL_ERROR_CODE,
  WASI_COMPONENT_CELL_ERROR_MESSAGE,
  WasiComponentCellError,
} from './wasi-component-cell-errors.js';

// ends-on: all in-flight component invocations settle or forced shutdown preempts drain
const DEFAULT_CELL_DRAIN_TIMEOUT_MS = 15_000;
const MAX_ERROR_CAUSE_DEPTH = 4;
const CELL_DRAIN_OUTCOME = Object.freeze({
  ABORTED: 'aborted',
  DRAINED: 'drained',
  FORCED: 'forced',
  TIMED_OUT: 'timed_out',
});
const CELL_DRAIN_WAIT = Object.freeze({
  awaited: 'all in-flight component invocations settle before worker termination',
  wait: 'CELL_DRAIN_TIMEOUT_MS',
});
const CELL_DRAIN_ERROR_MESSAGE = Object.freeze({
  DRAINING: 'Component instance is draining',
  DRAIN_TIMED_OUT: 'Component instance drain timed out',
});

function isPoolEntry(entry) {
  return entry?.isSlotPool === true && Array.isArray(entry.slots);
}

function resolveNonNegativeMs(candidate) {
  return typeof candidate === 'number' &&
    Number.isFinite(candidate) &&
    candidate >= 0 ?
    candidate :
    null;
}

function resolveCellStopOptions(
  options = {},
  defaultDrainTimeoutMs = DEFAULT_CELL_DRAIN_TIMEOUT_MS,
) {
  const forceFlag = options?.force === true;
  const explicitMs = resolveNonNegativeMs(options?.drainTimeoutMs);
  if (forceFlag || explicitMs === 0) {
    return Object.freeze({drainTimeoutMs: 0, force: true});
  }
  const configuredDefaultMs = resolveNonNegativeMs(defaultDrainTimeoutMs) ??
    DEFAULT_CELL_DRAIN_TIMEOUT_MS;
  return Object.freeze({
    drainTimeoutMs: explicitMs ?? configuredDefaultMs,
    force: false,
  });
}

function createPreExecutionDrainingError() {
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    CELL_DRAIN_ERROR_MESSAGE.DRAINING,
    {
      detail: {draining: true, preExecution: true},
      preserveReplicaState: true,
    },
  );
}

function createPreExecutionStoppedError() {
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    WASI_COMPONENT_CELL_ERROR_MESSAGE.STOPPED,
    {
      detail: {preExecution: true},
      preserveReplicaState: true,
    },
  );
}

function createDrainTimeoutError() {
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    CELL_DRAIN_ERROR_MESSAGE.DRAIN_TIMED_OUT,
    {detail: {drainTimedOut: true}},
  );
}

function countBusyEntrySlots(entry) {
  if (!entry) return 0;
  if (isPoolEntry(entry)) {
    let busyCount = 0;
    for (const slot of entry.slots) {
      if (slot?.busy === true) busyCount += 1;
    }
    return busyCount;
  }
  return entry.busy === true ? 1 : 0;
}

function isPreExecutionDrainError(error) {
  let cursor = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH && cursor; depth += 1) {
    if (cursor.preExecution === true) {
      return true;
    }
    cursor = cursor.cause;
  }
  return false;
}

function hasBusyEntrySlots(entry) {
  if (!entry) return false;
  if (isPoolEntry(entry)) {
    return entry.slots.some((slot) => slot?.busy === true);
  }
  return entry.busy === true;
}

function resolveDrainWaiters(entry) {
  if (!Array.isArray(entry?.drainWaiters) || entry.drainWaiters.length === 0) {
    return;
  }
  const waiters = entry.drainWaiters.splice(0, entry.drainWaiters.length);
  for (const resolve of waiters) {
    resolve();
  }
}

function notifyEntryDrainProgress(entry) {
  if (!entry || entry.draining !== true) return;
  if (!hasBusyEntrySlots(entry)) {
    resolveDrainWaiters(entry);
  }
}

function abortEntryDrain(entry) {
  if (!entry) return;
  entry.draining = true;
  entry.drainAborted = true;
  resolveDrainWaiters(entry);
}

function abortUnreadyStartingSlots(entry, createAbortError) {
  for (const startingSlot of [...entry.startingSlots]) {
    if (startingSlot.readySettled === false) {
      startingSlot.ready = false;
      startingSlot.readyReject?.(createAbortError());
      void startingSlot.worker.terminate();
    }
  }
}

function beginEntryDrain(
  runtime,
  serviceId,
  clearIdleTimer,
  rejectWaiters,
  createAbortError,
) {
  const entry = runtime.cells.get(serviceId);
  if (!entry) return;
  entry.draining = true;
  if (!isPoolEntry(entry)) {
    clearIdleTimer(entry);
    if (entry.readySettled === false) {
      runtime.cells.delete(serviceId);
      entry.ready = false;
      entry.readyReject?.(createAbortError());
      void entry.worker.terminate();
    }
    notifyEntryDrainProgress(entry);
    return;
  }
  rejectWaiters(entry, createPreExecutionDrainingError());
  for (const slot of entry.slots) {
    clearIdleTimer(slot);
  }
  if (entry.readySettled === false) {
    runtime.cells.delete(serviceId);
  }
  abortUnreadyStartingSlots(entry, createAbortError);
  notifyEntryDrainProgress(entry);
}

function waitForEntryDrain(entry, drainTimeoutMs) {
  const startedAtMs = Date.now();
  if (!entry || !hasBusyEntrySlots(entry)) {
    return Promise.resolve(Object.freeze({
      boundMs: drainTimeoutMs,
      elapsedMs: 0,
      outcome: CELL_DRAIN_OUTCOME.DRAINED,
      remainingInFlight: 0,
    }));
  }
  if (entry.drainAborted === true) {
    return Promise.resolve(Object.freeze({
      boundMs: drainTimeoutMs,
      elapsedMs: 0,
      outcome: CELL_DRAIN_OUTCOME.ABORTED,
      remainingInFlight: countBusyEntrySlots(entry),
    }));
  }
  if (drainTimeoutMs <= 0) {
    return Promise.resolve(Object.freeze({
      boundMs: 0,
      elapsedMs: 0,
      outcome: CELL_DRAIN_OUTCOME.FORCED,
      remainingInFlight: countBusyEntrySlots(entry),
    }));
  }
  entry.drainWaiters ||= [];
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (timedOut = false) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const index = entry.drainWaiters.indexOf(finish);
      if (index !== -1) {
        entry.drainWaiters.splice(index, 1);
      }
      const remainingInFlight = countBusyEntrySlots(entry);
      const outcome = remainingInFlight === 0 ?
        CELL_DRAIN_OUTCOME.DRAINED :
        entry.drainAborted === true ?
          CELL_DRAIN_OUTCOME.ABORTED :
          timedOut ? CELL_DRAIN_OUTCOME.TIMED_OUT : CELL_DRAIN_OUTCOME.ABORTED;
      resolve(Object.freeze({
        boundMs: drainTimeoutMs,
        elapsedMs: Math.max(0, Date.now() - startedAtMs),
        outcome,
        remainingInFlight,
      }));
    };
    entry.drainWaiters.push(finish);
    timer = setTimeout(() => finish(true), drainTimeoutMs);
    if (!hasBusyEntrySlots(entry) || entry.drainAborted === true) {
      finish(false);
    }
  });
}

function resolveLifecycleStopOptions(stopConfig) {
  const drainTimeoutMs = stopConfig?.drainTimeoutMs;
  const force = stopConfig?.force === true;
  if (!force && drainTimeoutMs === undefined) {
    return Object.freeze({explicit: false, options: null});
  }
  return Object.freeze({
    explicit: true,
    options: resolveCellStopOptions({drainTimeoutMs, force}),
  });
}

function copyPreExecutionErrorMetadata(target, source) {
  if (source?.preExecution === true) target.preExecution = true;
  if (source?.draining === true) target.draining = true;
  if (source?.preserveReplicaState === true) target.preserveReplicaState = true;
  return target;
}

function translatePreExecutionDrainError(
  error,
  RoutingErrorClass,
  errorCode,
  retryableClassification,
) {
  if (error instanceof RoutingErrorClass || !isPreExecutionDrainError(error)) {
    return {error, translated: false};
  }
  return {
    error: new RoutingErrorClass(errorCode, error.message, {
      cause: error,
      classification: retryableClassification,
      invoked: false,
      preserveReplicaState: true,
    }),
    translated: true,
  };
}

function createDriverPreExecutionError(
  DriverErrorClass,
  kind,
  action,
  message,
  draining,
) {
  const error = new DriverErrorClass(kind, action, message);
  error.preExecution = true;
  error.preserveReplicaState = true;
  if (draining) error.draining = true;
  return error;
}

function markEntryDrainTimedOut(entry, serviceId, drainOutcome) {
  entry.drainTimedOut = true;
  if (isPoolEntry(entry)) {
    for (const slot of entry.slots) {
      if (slot?.busy === true) slot.drainTimedOut = true;
    }
  }
  reportWaitBoundSpent(null, {
    ...CELL_DRAIN_WAIT,
    boundMs: drainOutcome.boundMs,
    elapsedMs: drainOutcome.elapsedMs,
    lastObserved: {remainingInFlight: drainOutcome.remainingInFlight},
    scope: {serviceId},
  });
}

function scheduleRuntimeCellStop(
  runtime,
  serviceId,
  options,
  {abortUnready, beginDrain, stopOperationType, terminateEntry},
) {
  const stopOptions = resolveCellStopOptions(
    options, runtime.defaultDrainTimeoutMs,
  );
  const onDrainOutcome = options?.onDrainOutcome;
  runtime.advanceServiceGeneration(serviceId);
  runtime.derivations.release(serviceId);
  if (stopOptions.force) {
    abortEntryDrain(runtime.cells.get(serviceId));
    abortUnready();
  } else {
    beginDrain();
  }
  return runtime.scheduleOperation(
    serviceId,
    stopOperationType,
    () => executeRuntimeCellStop(
      runtime, serviceId, {...stopOptions, onDrainOutcome}, terminateEntry,
    ),
  );
}

async function executeRuntimeCellStop(
  runtime,
  serviceId,
  options,
  terminateEntry,
) {
  const stopOptions = resolveCellStopOptions(
    options, runtime.defaultDrainTimeoutMs,
  );
  const entry = runtime.cells.get(serviceId);
  let drainOutcome = Object.freeze({
    boundMs: stopOptions.drainTimeoutMs,
    elapsedMs: 0,
    outcome: stopOptions.force ?
      CELL_DRAIN_OUTCOME.FORCED : CELL_DRAIN_OUTCOME.DRAINED,
    remainingInFlight: countBusyEntrySlots(entry),
  });
  if (entry) {
    if (!stopOptions.force && stopOptions.drainTimeoutMs > 0) {
      drainOutcome = await waitForEntryDrain(entry, stopOptions.drainTimeoutMs);
      if (drainOutcome.outcome === CELL_DRAIN_OUTCOME.TIMED_OUT) {
        markEntryDrainTimedOut(entry, serviceId, drainOutcome);
      }
    }
    await terminateEntry(entry);
  }
  runtime.derivations.release(serviceId);
  options?.onDrainOutcome?.(drainOutcome);
}

export {
  CELL_DRAIN_ERROR_MESSAGE,
  CELL_DRAIN_OUTCOME,
  DEFAULT_CELL_DRAIN_TIMEOUT_MS,
  abortEntryDrain,
  beginEntryDrain,
  copyPreExecutionErrorMetadata,
  countBusyEntrySlots,
  createDrainTimeoutError,
  createDriverPreExecutionError,
  createPreExecutionDrainingError,
  createPreExecutionStoppedError,
  executeRuntimeCellStop,
  hasBusyEntrySlots,
  isPreExecutionDrainError,
  notifyEntryDrainProgress,
  resolveCellStopOptions,
  resolveLifecycleStopOptions,
  scheduleRuntimeCellStop,
  translatePreExecutionDrainError,
  waitForEntryDrain,
};
