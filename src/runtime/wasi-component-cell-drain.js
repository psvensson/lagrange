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
 *      forced stop (`abortEntryDrain`) preempts the drain, or the bounded
 *      drain timeout expires. When no explicit override is supplied, the
 *      default bound stretches to cover active invocations' remaining
 *      `activeDeadlineMs` / `wall_time_ms` (capped at the canonical binding
 *      maximum `DEPLOYMENT_BINDING_BUDGET_LIMITS.wall_time_ms.maximum`).
 *   3. Forced stops (`force: true` or `drainTimeoutMs === 0`, including whole-
 *      node shutdown) never wait on in-flight work.
 *
 * @module runtime/wasi-component-cell-drain
 */

import {DEPLOYMENT_BINDING_BUDGET_LIMITS} from '../constants/deployment-binding.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {
  REQUEST_CELL_ROUTE_CLASSIFICATION,
  REQUEST_CELL_ROUTE_ERROR_CODE,
  RequestCellRoutingError,
} from '../service/request-cell-routing-contract.js';
import {HOST_CALL_ERROR_CODE} from './cell-host-call-protocol.js';
import {
  PRE_EXECUTION_REASON,
  WASI_COMPONENT_CELL_ERROR_CODE,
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
} from './wasi-component-cell-errors.js';

// ends-on: all in-flight component invocations settle or forced shutdown preempts drain
const DEFAULT_CELL_DRAIN_TIMEOUT_MS = 15_000;
// ends-on: active component invocations settle within binding wall_time_ms ceiling or shutdown preempts drain
const MAX_CELL_DRAIN_TIMEOUT_MS =
  DEPLOYMENT_BINDING_BUDGET_LIMITS.wall_time_ms.maximum;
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
const ABORT_EVENT = 'abort';
const DRAIN_LISTENER_FAILURE_MESSAGE = 'Drain outcome listeners failed';
const RESOLVED_CELL_STOP_OPTIONS = Symbol('resolved_cell_stop_options');
const CELL_DRAIN_ERROR_MESSAGE = Object.freeze({
  DRAIN_INTERRUPTED: 'Component instance terminated while invocation was in flight',
  DRAIN_TIMED_OUT: 'Component instance drain timed out',
});
const CAPACITY_PRE_EXECUTION_REASONS = new Set([
  PRE_EXECUTION_REASON.MEMORY_PRESSURE,
  PRE_EXECUTION_REASON.OVERLOADED,
  PRE_EXECUTION_REASON.PARENT_HOLD_RESERVE_EXHAUSTED,
]);
const REQUEST_CELL_DRAIN_TRANSLATION = Object.freeze({
  ambiguousClassification: REQUEST_CELL_ROUTE_CLASSIFICATION.AMBIGUOUS,
  ambiguousCode: REQUEST_CELL_ROUTE_ERROR_CODE.INVOCATION_AMBIGUOUS,
  cancelledCode: REQUEST_CELL_ROUTE_ERROR_CODE.CANCELLED,
  deadlineCode: REQUEST_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  overloadedCode: REQUEST_CELL_ROUTE_ERROR_CODE.OVERLOADED,
  retryableClassification: REQUEST_CELL_ROUTE_CLASSIFICATION.RETRYABLE,
  staleCode: REQUEST_CELL_ROUTE_ERROR_CODE.TARGET_STALE,
  terminalClassification: REQUEST_CELL_ROUTE_CLASSIFICATION.TERMINAL,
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

function freezeResolvedStopOptions(drainTimeoutMs, explicit, force) {
  const resolved = {drainTimeoutMs, explicit, force};
  Object.defineProperty(resolved, RESOLVED_CELL_STOP_OPTIONS, {value: true});
  return Object.freeze(resolved);
}

function resolveCellStopOptions(options = {}, configuredDefaultMs = null) {
  if (options?.[RESOLVED_CELL_STOP_OPTIONS] === true) {
    return options;
  }
  const forceFlag = options?.force === true;
  if (forceFlag) {
    return freezeResolvedStopOptions(0, true, true);
  }
  const explicitMs = resolveNonNegativeMs(options?.drainTimeoutMs);
  if (explicitMs !== null) {
    return freezeResolvedStopOptions(explicitMs, true, false);
  }
  const runtimeDefaultMs = resolveNonNegativeMs(configuredDefaultMs);
  if (runtimeDefaultMs !== null) {
    return freezeResolvedStopOptions(runtimeDefaultMs, true, false);
  }
  return freezeResolvedStopOptions(DEFAULT_CELL_DRAIN_TIMEOUT_MS, false, false);
}

function activeEntryDeadlineRemainingMs(entry, nowMs) {
  const slots = isPoolEntry(entry) ? entry.slots : [entry];
  let maxRemainingMs = 0;
  let observedBusyWithoutDeadline = false;
  for (const slot of slots) {
    if (slot?.busy !== true) continue;
    if (Number.isFinite(slot.activeDeadlineMs)) {
      maxRemainingMs = Math.max(maxRemainingMs, Math.max(0, slot.activeDeadlineMs - nowMs));
    } else {
      observedBusyWithoutDeadline = true;
    }
  }
  const wallBudgetMs = resolveNonNegativeMs(entry?.cell?.budgets?.wall_time_ms);
  if (observedBusyWithoutDeadline && wallBudgetMs !== null) {
    maxRemainingMs = Math.max(maxRemainingMs, wallBudgetMs);
  }
  return maxRemainingMs;
}

function resolveEffectiveDrainTimeoutMs(entry, stopOptions, nowMs = Date.now()) {
  if (stopOptions.force || stopOptions.explicit) {
    return stopOptions.drainTimeoutMs;
  }
  const remainingMs = activeEntryDeadlineRemainingMs(entry, nowMs);
  const stretchedMs = Math.max(stopOptions.drainTimeoutMs, remainingMs);
  return Math.min(stretchedMs, MAX_CELL_DRAIN_TIMEOUT_MS);
}

function createDrainTimeoutError() {
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    CELL_DRAIN_ERROR_MESSAGE.DRAIN_TIMED_OUT,
    {
      detail: {drainTimedOut: true},
      preserveReplicaState: true,
    },
  );
}

function createDrainInterruptedError() {
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.COMPONENT_UNAVAILABLE,
    CELL_DRAIN_ERROR_MESSAGE.DRAIN_INTERRUPTED,
    {
      detail: {drainInterrupted: true},
      preserveReplicaState: true,
    },
  );
}

function createTerminatedCellDrainError(state, createStoppedError) {
  if (state?.drainTimedOut === true) return createDrainTimeoutError();
  if (state?.drainInterrupted === true) return createDrainInterruptedError();
  return createStoppedError();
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

function resolvePreExecutionReason(error) {
  let cursor = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH && cursor; depth += 1) {
    if (typeof cursor.preExecutionReason === 'string') {
      return cursor.preExecutionReason;
    }
    cursor = cursor.cause;
  }
  return PRE_EXECUTION_REASON.NONE;
}

function isDrainTimeoutError(error) {
  let cursor = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH && cursor; depth += 1) {
    if (
      cursor.drainTimedOut === true ||
      cursor.detail?.drainTimedOut === true ||
      cursor.drainInterrupted === true ||
      cursor.detail?.drainInterrupted === true
    ) {
      return true;
    }
    cursor = cursor.cause;
  }
  return false;
}

function isTargetOutcomeUncertainError(error) {
  let cursor = error;
  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH && cursor; depth += 1) {
    if (
      cursor.code === HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN ||
      cursor.payload?.code === HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN
    ) {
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
  if (isPreExecutionDrainError(source)) target.preExecution = true;
  const reason = resolvePreExecutionReason(source);
  if (reason !== PRE_EXECUTION_REASON.NONE) target.preExecutionReason = reason;
  if (source?.draining === true) target.draining = true;
  if (source?.preserveReplicaState === true) target.preserveReplicaState = true;
  if (isDrainTimeoutError(source)) target.drainTimedOut = true;
  return target;
}

function resolvePreExecutionTranslation(reason, options) {
  const {
    cancelledCode,
    deadlineCode,
    overloadedCode,
    retryableClassification,
    staleCode,
    staleKind,
    terminalClassification,
  } = options;
  if (reason === PRE_EXECUTION_REASON.DEADLINE_EXHAUSTED && deadlineCode) {
    return {classification: terminalClassification ?? retryableClassification, code: deadlineCode};
  }
  if (reason === PRE_EXECUTION_REASON.CANCELLED && (cancelledCode || deadlineCode)) {
    return {
      classification: terminalClassification ?? retryableClassification,
      code: cancelledCode ?? deadlineCode,
    };
  }
  if (CAPACITY_PRE_EXECUTION_REASONS.has(reason) && overloadedCode) {
    return {classification: retryableClassification, code: overloadedCode};
  }
  return {
    classification: retryableClassification,
    code: staleCode,
    ...(staleKind !== undefined ? {staleKind} : {}),
  };
}

function translateDrainFailureError(error, RoutingErrorClass, options) {
  const {ambiguousClassification, ambiguousCode} = options;
  if (error instanceof RoutingErrorClass) {
    return {
      error,
      preExecution: false,
      preExecutionReason: PRE_EXECUTION_REASON.NONE,
      translated: false,
    };
  } else if (isPreExecutionDrainError(error)) {
    const reason = resolvePreExecutionReason(error);
    const spec = resolvePreExecutionTranslation(reason, options);
    return {
      error: new RoutingErrorClass(spec.code, error.message, {
        cause: error,
        classification: spec.classification,
        invoked: false,
        preserveReplicaState: true,
        ...(spec.staleKind !== undefined ? {staleKind: spec.staleKind} : {}),
      }),
      preExecution: true,
      preExecutionReason: reason,
      translated: true,
    };
  } else if (isDrainTimeoutError(error) || isTargetOutcomeUncertainError(error)) {
    return {
      error: new RoutingErrorClass(ambiguousCode, error.message, {
        cause: error,
        classification: ambiguousClassification,
        invoked: true,
        preserveReplicaState: true,
      }),
      preExecution: false,
      preExecutionReason: PRE_EXECUTION_REASON.NONE,
      translated: true,
    };
  } else {
    return {
      error,
      preExecution: false,
      preExecutionReason: PRE_EXECUTION_REASON.NONE,
      translated: false,
    };
  }
}

function translateRequestCellDrainFailure(error) {
  return translateDrainFailureError(
    error,
    RequestCellRoutingError,
    REQUEST_CELL_DRAIN_TRANSLATION,
  );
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

function markEntryDrainInterrupted(entry) {
  entry.drainInterrupted = true;
  if (isPoolEntry(entry)) {
    for (const slot of entry.slots) {
      if (slot?.busy === true) slot.drainInterrupted = true;
    }
  }
}

function dispatchDrainOutcomeListeners(listeners, drainOutcome) {
  if (!Array.isArray(listeners) || listeners.length === 0) return;
  const errors = [];
  for (const listener of [...listeners]) {
    try {
      listener(drainOutcome);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, DRAIN_LISTENER_FAILURE_MESSAGE);
  }
}

function scheduleRuntimeCellStop(
  runtime,
  serviceId,
  options,
  {abortUnready, beginDrain, stopOperationType, terminateEntry},
) {
  const stopOptions = resolveCellStopOptions(
    options, runtime.configuredDrainTimeoutMs,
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
  const current = runtime.operations.get(serviceId);
  if (current?.type === stopOperationType) {
    if (onDrainOutcome && Array.isArray(current.stopListeners)) {
      current.stopListeners.push(onDrainOutcome);
    }
    return current.promise;
  }
  const listeners = onDrainOutcome ? [onDrainOutcome] : [];
  return runtime.scheduleOperation(
    serviceId,
    stopOperationType,
    () => executeRuntimeCellStop(
      runtime, serviceId, stopOptions, terminateEntry, listeners,
    ),
    {stopListeners: listeners},
  );
}

function resolveInitialDrainOutcome(entry, stopOptions, effectiveTimeoutMs) {
  const remainingBefore = countBusyEntrySlots(entry);
  const outcome = stopOptions.force ?
    CELL_DRAIN_OUTCOME.FORCED :
    effectiveTimeoutMs === 0 && remainingBefore > 0 ?
      CELL_DRAIN_OUTCOME.TIMED_OUT :
      CELL_DRAIN_OUTCOME.DRAINED;
  return Object.freeze({
    boundMs: effectiveTimeoutMs,
    elapsedMs: 0,
    outcome,
    remainingInFlight: remainingBefore,
  });
}

async function executeRuntimeCellStop(
  runtime,
  serviceId,
  options,
  terminateEntry,
  listeners = [],
) {
  const stopOptions = resolveCellStopOptions(
    options, runtime.configuredDrainTimeoutMs,
  );
  const allListeners = options?.onDrainOutcome && !listeners.includes(options.onDrainOutcome) ?
    [...listeners, options.onDrainOutcome] : listeners;
  const entry = runtime.cells.get(serviceId);
  const effectiveTimeoutMs = resolveEffectiveDrainTimeoutMs(entry, stopOptions);
  let drainOutcome = resolveInitialDrainOutcome(entry, stopOptions, effectiveTimeoutMs);
  if (entry) {
    if (!stopOptions.force && effectiveTimeoutMs > 0) {
      drainOutcome = await waitForEntryDrain(entry, effectiveTimeoutMs);
    }
    if (drainOutcome.outcome === CELL_DRAIN_OUTCOME.TIMED_OUT) {
      markEntryDrainTimedOut(entry, serviceId, drainOutcome);
    } else if (drainOutcome.remainingInFlight > 0) {
      markEntryDrainInterrupted(entry);
    }
    await terminateEntry(entry);
  }
  runtime.derivations.release(serviceId);
  dispatchDrainOutcomeListeners(allListeners, drainOutcome);
}

function abortActiveInvocation(state, error) {
  const controller = state?.activeInvocationAbort;
  if (controller && !controller.signal.aborted) {
    controller.abort(error);
  }
}

function clearActiveInvocationAbort(state, controller) {
  if (state?.activeInvocationAbort === controller) {
    delete state.activeInvocationAbort;
  }
}

function suppressAbandonedPromiseRejection() {
  return undefined;
}

async function raceWithInvocationAbort(
  operationPromise,
  abortSignal,
  cancelOperation,
) {
  if (!abortSignal) return operationPromise;
  if (abortSignal.aborted) {
    Promise.resolve(operationPromise).then(
      undefined,
      suppressAbandonedPromiseRejection,
    );
    const reason = abortSignal.reason ?? createDrainTimeoutError();
    cancelOperation(reason.message);
    throw reason;
  }
  let onAbort;
  try {
    return await Promise.race([
      operationPromise,
      new Promise((_, reject) => {
        onAbort = () => {
          const reason = abortSignal.reason ?? createDrainTimeoutError();
          cancelOperation(reason.message);
          reject(reason);
        };
        abortSignal.addEventListener(ABORT_EVENT, onAbort, {once: true});
      }),
    ]);
  } finally {
    if (onAbort) abortSignal.removeEventListener(ABORT_EVENT, onAbort);
  }
}

async function forceCleanupDrainingDriver(stopState, replicaContext) {
  if (!stopState.driverBegunDrain || stopState.driverStopped || !stopState.driver) {
    return null;
  }
  try {
    await stopState.driver.stop(replicaContext, {force: true});
    stopState.driverStopped = true;
    return null;
  } catch (cleanupError) {
    return cleanupError;
  }
}

async function forceStopFailedStartDriver(driver, replicaContext, drainingSuperseded) {
  if (drainingSuperseded || !driver) return null;
  try {
    await driver.stop(replicaContext, {force: true});
    return null;
  } catch (cleanupError) {
    return cleanupError;
  }
}

async function runInvocationWithinWallBudget({
  abortSignal,
  cancelMessage,
  cancelOperation,
  createTimeoutError,
  operation,
  remainingMs,
}) {
  if (abortSignal?.aborted) {
    const reason = abortSignal.reason ?? createDrainTimeoutError();
    cancelOperation(reason.message);
    throw reason;
  }
  let timer = null;
  try {
    return await raceWithInvocationAbort(
      Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            cancelOperation(cancelMessage);
            reject(createTimeoutError());
          }, remainingMs);
        }),
      ]),
      abortSignal,
      cancelOperation,
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export {
  CELL_DRAIN_OUTCOME,
  DEFAULT_CELL_DRAIN_TIMEOUT_MS,
  MAX_CELL_DRAIN_TIMEOUT_MS,
  abortActiveInvocation,
  abortEntryDrain,
  beginEntryDrain,
  clearActiveInvocationAbort,
  copyPreExecutionErrorMetadata,
  createDrainTimeoutError,
  createDriverPreExecutionError,
  createPreExecutionCancelledError,
  createPreExecutionDeadlineError,
  createPreExecutionDrainingError,
  createPreExecutionGenerationStaleError,
  createPreExecutionMemoryPressureError,
  createPreExecutionNotReadyError,
  createPreExecutionOverloadedError,
  createPreExecutionReserveExhaustedError,
  createPreExecutionStoppedError,
  createTerminatedCellDrainError,
  executeRuntimeCellStop,
  forceCleanupDrainingDriver,
  forceStopFailedStartDriver,
  isDrainTimeoutError,
  isTargetOutcomeUncertainError,
  notifyEntryDrainProgress,
  raceWithInvocationAbort,
  resolveCellStopOptions,
  resolveEffectiveDrainTimeoutMs,
  resolveLifecycleStopOptions,
  resolveNonNegativeMs,
  runInvocationWithinWallBudget,
  scheduleRuntimeCellStop,
  translateDrainFailureError,
  translateRequestCellDrainFailure,
};
