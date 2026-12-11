import {HOST_CALL_ERROR_CODE} from './cell-host-call-protocol.js';
import {HEALTH_CHECK_MODE} from './runtime-driver.js';
import {CALL_CELL_ROUTE_ERROR_CODE} from '../service/call-cell-routing-contract.js';
import {
  WASI_COMPONENT_CELL_ERROR_CODE, WASI_COMPONENT_CELL_ERROR_MESSAGE, WasiComponentCellError,
} from './wasi-component-cell-errors.js';
import {
  clearCellBusy, isCallerSignalAbortError, isCellBusyWithinDeadline,
  markCellBusy, markPreserveReplicaState, resetEmitBufferHeader,
} from './wasi-component-cell-pressure-tracker.js';
import {
  abortEntryDrain, beginEntryDrain, createPreExecutionDrainingError,
  createPreExecutionGenerationStaleError, createPreExecutionNotReadyError,
  createPreExecutionOverloadedError, createPreExecutionStoppedError,
  notifyEntryDrainProgress,
} from './wasi-component-cell-drain.js';
import {
  SCALE_UP_DECLINE_REASON, SCALE_UP_OUTCOME, assertWaiterNotCancelled,
  canTakeIdleSlot, classifyPoolArrival, cleanupWaiterHandles,
  countParentHeldPoolSlots, createDeclineRefusalError, effectiveScaleUpLimit,
  enqueueSlotWaiter, evictLowerPriorityWaiter, hasReserveEligibleWaiter,
  isAllSlotsParentHeldNoStarting, isCallCellPool, isLifecycleDeclineReason,
  queueDepthExhaustedMessage, rejectDeadlockedReserveWaiters,
  resolveSlotPoolConfig, selectBestEligibleWaiterIndex,
  sweepExpiredOrAbortedWaiters,
} from './wasi-component-cell-slot-pool-admission.js';
const ADMISSION_HEALTH_FRESHNESS_WINDOW_MS = 5_000;

// Section 5.1 requires fencing and stopping instances with dangling child work
// rather than preserving a single-slot pool, so UNFINISHED_CHILD_WORK is
// intentionally excluded from PRESERVABLE_HOST_FAULT_CODES.
const PRESERVABLE_HOST_FAULT_CODES = new Set([
  'budget-exhausted',
  CALL_CELL_ROUTE_ERROR_CODE.DEADLINE_EXHAUSTED,
  HOST_CALL_ERROR_CODE.DEADLINE_EXHAUSTED,
  'invalid-argument',
  HOST_CALL_ERROR_CODE.INVALID_ARGUMENTS,
  HOST_CALL_ERROR_CODE.RECURSION_REFUSED,
  HOST_CALL_ERROR_CODE.REQUEST_CLIENT_CLOSED,
  HOST_CALL_ERROR_CODE.TARGET_FAILED,
  HOST_CALL_ERROR_CODE.TARGET_NOT_ALLOWED,
  HOST_CALL_ERROR_CODE.TARGET_NOT_INVOCABLE,
  HOST_CALL_ERROR_CODE.TARGET_OUTCOME_UNCERTAIN,
  HOST_CALL_ERROR_CODE.TARGET_UNAVAILABLE,
  'undeclared-capability',
  HOST_CALL_ERROR_CODE.UNSUPPORTED_CONCURRENCY,
]);

function isPreservableSlotFault(error) {
  return isCallerSignalAbortError(error) || PRESERVABLE_HOST_FAULT_CODES.has(error?.code);
}

function isCallModeHostCallAuthorized(options) {
  const budget = options?.callContext?.nestedCallBudget;
  return options?.callContext?.onCallBounded === true &&
    Number.isSafeInteger(budget) &&
    budget > 0;
}

function createCellSlotPool(
  cell,
  compiledComponent,
  serviceGeneration,
  poolConfig,
  initialGeneration,
) {
  return {
    cell,
    compiledComponent,
    componentInvocationCount: 0,
    drainAborted: false,
    drainWaiters: [],
    draining: false,
    generation: initialGeneration,
    isSlotPool: true,
    maxParentHoldExpansionSlots: poolConfig.maxParentHoldExpansionSlots,
    maxQueueDepth: poolConfig.maxQueueDepth,
    maxSlotsPerService: poolConfig.maxSlotsPerService,
    minWarmSlots: poolConfig.minWarmSlots,
    nextWaiterSeq: 1,
    ready: false,
    readySettled: false,
    serviceGeneration,
    slotIdleTtlMs: poolConfig.slotIdleTtlMs,
    slots: [],
    startingSlots: new Set(),
    stopped: false,
    waiters: [],
  };
}

function isSlotPool(entry) {
  return entry?.isSlotPool === true && Array.isArray(entry.slots);
}

function countParentHeldSlots(pool) {
  if (!isSlotPool(pool)) return 0;
  return countParentHeldPoolSlots(pool);
}

function shouldRefuseConcurrentInvocation(pool) {
  if (!isSlotPool(pool)) return true;
  if (countParentHeldSlots(pool) > 0 &&
      (pool.maxParentHoldExpansionSlots ?? 0) > 0) {
    return false;
  }
  return pool.maxSlotsPerService === 1 && pool.maxQueueDepth === 0;
}

function computeInvocationWallBudget(cell, options) {
  const configuredBudgetMs = cell.budgets.wall_time_ms;
  const configuredDeadlineMs = Date.now() + configuredBudgetMs;
  const deadlineMs =
    Number.isFinite(options?.deadlineMs) ?
      Math.min(configuredDeadlineMs, options.deadlineMs) :
      configuredDeadlineMs;
  return Object.freeze({
    configuredBudgetMs,
    deadlineMs,
    startedAtMs: deadlineMs - configuredBudgetMs,
  });
}

function stoppedPoolError() {
  return createPreExecutionStoppedError();
}

function clearSlotIdleTimer(slot) {
  if (!slot?.idleTimer) return;
  clearTimeout(slot.idleTimer);
  slot.idleTimer = null;
}

function removePoolSlot(pool, slot) {
  clearSlotIdleTimer(slot);
  if (!isSlotPool(pool)) return;
  pool.startingSlots.delete(slot);
  const index = pool.slots.indexOf(slot);
  if (index !== -1) {
    pool.slots.splice(index, 1);
  }
}

function scheduleSlotIdleTimer(runtime, pool, slot) {
  clearSlotIdleTimer(slot);
  if (pool.stopped || pool.draining || pool.slots.length <= pool.minWarmSlots) {
    return;
  }
  const timer = setTimeout(() => {
    slot.idleTimer = null;
    if (pool.stopped || pool.draining || pool.slots.length <= pool.minWarmSlots) {
      return;
    }
    if (slot.busy) return;
    removePoolSlot(pool, slot);
    void runtime.terminateCellState(slot);
  }, pool.slotIdleTtlMs);
  timer.unref?.();
  slot.idleTimer = timer;
}

function rejectAllPoolWaiters(pool, error) {
  if (!isSlotPool(pool)) return;
  const waiters = pool.waiters.splice(0, pool.waiters.length);
  for (const waiter of waiters) {
    if (waiter.settled) continue;
    waiter.settled = true;
    cleanupWaiterHandles(waiter);
    waiter.reject(error);
  }
}

function handOffSlotOrIdle(runtime, pool, slot) {
  if (pool.stopped || pool.draining) return;
  if (!slot.ready || slot.terminated || slot.busy) return;
  sweepExpiredOrAbortedWaiters(pool);
  const nextIndex = selectBestEligibleWaiterIndex(pool);
  if (nextIndex !== -1) {
    const [waiter] = pool.waiters.splice(nextIndex, 1);
    cleanupWaiterHandles(waiter);
    waiter.settled = true;
    markCellBusy(slot, waiter.wallBudget.deadlineMs, Date.now(), waiter.invocationId);
    waiter.resolve({pool, slot, wallBudget: waiter.wallBudget});
    return;
  }
  if (pool.slots.length > pool.minWarmSlots) {
    if (runtime.pressureTracker.isMemoryPressured()) {
      removePoolSlot(pool, slot);
      void runtime.terminateCellState(slot);
      return;
    }
    scheduleSlotIdleTimer(runtime, pool, slot);
  }
}

function isPoolActiveForCurrentGeneration(runtime, pool) {
  return isSlotPool(pool) &&
    !pool.stopped &&
    !pool.draining &&
    runtime.isCurrentServiceGeneration(
      pool.cell.serviceId,
      pool.serviceGeneration,
    );
}

function handOffReadyIdleSlots(runtime, pool) {
  for (const slot of [...pool.slots]) {
    if (!slot.ready || slot.terminated || slot.busy) continue;
    clearSlotIdleTimer(slot);
    handOffSlotOrIdle(runtime, pool, slot);
    if (pool.waiters.length === 0) return;
  }
}

function wakeEligibleWaiters(runtime, pool) {
  if (!isPoolActiveForCurrentGeneration(runtime, pool) ||
      pool.waiters.length === 0) {
    return;
  }
  handOffReadyIdleSlots(runtime, pool);
  if (pool.waiters.length === 0) return;
  const allowReserve = hasReserveEligibleWaiter(pool);
  const spawn = spawnScaleUpSlot(runtime, pool, {allowReserve});
  if (spawn.outcome === SCALE_UP_OUTCOME.DECLINED) {
    rejectDeadlockedReserveWaiters(pool, spawn.reason, cleanupWaiterHandles);
  }
}

function resolveScaleUpDeclineReason(runtime, pool, allowReserve) {
  if (!isSlotPool(pool) || !pool.compiledComponent) {
    return SCALE_UP_DECLINE_REASON.NOT_READY;
  }
  if (pool.draining) return SCALE_UP_DECLINE_REASON.DRAINING;
  if (pool.stopped) return SCALE_UP_DECLINE_REASON.STOPPED;
  if (!runtime.isCurrentServiceGeneration(
    pool.cell.serviceId,
    pool.serviceGeneration,
  )) {
    return SCALE_UP_DECLINE_REASON.GENERATION_STALE;
  }
  const totalSlots = pool.slots.length + pool.startingSlots.size;
  const limit = effectiveScaleUpLimit(pool, allowReserve);
  if (totalSlots >= limit) {
    return allowReserve && countParentHeldSlots(pool) > 0 ?
      SCALE_UP_DECLINE_REASON.RESERVE_EXHAUSTED :
      SCALE_UP_DECLINE_REASON.SLOT_LIMIT_REACHED;
  }
  if (totalSlots >= pool.minWarmSlots &&
      runtime.pressureTracker.isMemoryPressured()) {
    return SCALE_UP_DECLINE_REASON.MEMORY_PRESSURE;
  }
  return SCALE_UP_DECLINE_REASON.NONE;
}

function spawnScaleUpSlot(runtime, pool, {allowReserve = true} = {}) {
  const declineReason = resolveScaleUpDeclineReason(runtime, pool, allowReserve);
  if (declineReason !== SCALE_UP_DECLINE_REASON.NONE) {
    return {outcome: SCALE_UP_OUTCOME.DECLINED, reason: declineReason};
  }
  const slot = runtime.spawnPoolSlotWorker(pool);
  pool.startingSlots.add(slot);
  const readyPromise = runtime.waitForReady(slot);
  slot.readyPromise = readyPromise;
  void readyPromise.then(
    () => {
      pool.startingSlots.delete(slot);
      if (pool.stopped ||
          pool.draining ||
          !runtime.isCurrentServiceGeneration(
            pool.cell.serviceId,
            pool.serviceGeneration,
          )) {
        void runtime.terminateCellState(slot);
        return;
      }
      pool.slots.push(slot);
      handOffSlotOrIdle(runtime, pool, slot);
    },
    (error) => {
      pool.startingSlots.delete(slot);
      if (pool.slots.length === 0 && pool.startingSlots.size === 0) {
        rejectAllPoolWaiters(pool, error);
        return;
      }
      if (pool.slots.length > 0 && pool.startingSlots.size === 0) {
        const failureReason = runtime.pressureTracker.isMemoryPressured() ?
          SCALE_UP_DECLINE_REASON.MEMORY_PRESSURE :
          SCALE_UP_DECLINE_REASON.RESERVE_EXHAUSTED;
        rejectDeadlockedReserveWaiters(pool, failureReason, cleanupWaiterHandles);
      }
    },
  );
  return {outcome: SCALE_UP_OUTCOME.SPAWNED, slot};
}

function handlePoolHostCallRequest(runtime, state, message) {
  const hostCallToken = (state.hostCallSeq = (state.hostCallSeq ?? 0) + 1);
  state.waitingOnHostCall = true;
  state.activeCpuMonitor?.pause();
  const pool = state.pool;
  if (pool && !pool.draining && !pool.stopped && pool.waiters.length > 0 &&
      hasReserveEligibleWaiter(pool)) {
    const spawn = spawnScaleUpSlot(runtime, pool, {allowReserve: true});
    if (spawn.outcome === SCALE_UP_OUTCOME.DECLINED) {
      rejectDeadlockedReserveWaiters(pool, spawn.reason, cleanupWaiterHandles);
    }
  }
  void Promise.resolve(state.hostCallResponder?.handleRequest(message))
    .finally(() => {
      if (state.hostCallSeq === hostCallToken) {
        state.waitingOnHostCall = false;
        state.activeCpuMonitor?.resume();
      }
    });
}

function acquireRawSlotSync(entry, cancelOperation, options) {
  if (entry?.draining) {
    throw createPreExecutionDrainingError();
  }
  if (!entry?.ready) {
    throw createPreExecutionNotReadyError();
  }
  if (entry.busy) {
    throw new WasiComponentCellError(
      WASI_COMPONENT_CELL_ERROR_CODE.CONCURRENT_INVOCATION,
      WASI_COMPONENT_CELL_ERROR_MESSAGE.ALREADY_INVOKING,
    );
  }
  const wallBudget = computeInvocationWallBudget(entry.cell, options);
  assertWaiterNotCancelled(wallBudget, options, cancelOperation);
  markCellBusy(entry, wallBudget.deadlineMs);
  return {pending: false, pool: null, slot: entry, wallBudget};
}

function assertPoolAcquirable(runtime, entry) {
  if (entry.draining) {
    throw createPreExecutionDrainingError();
  }
  if (entry.stopped) {
    throw createPreExecutionStoppedError();
  }
  if (!runtime.isCurrentServiceGeneration(
    entry.cell.serviceId,
    entry.serviceGeneration,
  )) {
    throw createPreExecutionGenerationStaleError();
  }
  if (!entry.slots.some((slot) => slot.ready) && entry.startingSlots.size === 0) {
    throw createPreExecutionNotReadyError();
  }
}

function admitCallReserveEligibleArrival(
  runtime, entry, wallBudget, cancelOperation, options, arrival,
) {
  const spawn = spawnScaleUpSlot(runtime, entry, {allowReserve: true});
  if (spawn.outcome === SCALE_UP_OUTCOME.DECLINED) {
    if (isLifecycleDeclineReason(spawn.reason) ||
        isAllSlotsParentHeldNoStarting(entry)) {
      throw createDeclineRefusalError(spawn.reason);
    }
  }
  if (entry.waiters.length >= entry.maxQueueDepth &&
      !evictLowerPriorityWaiter(entry, arrival, cleanupWaiterHandles)) {
    throw createPreExecutionOverloadedError(
      queueDepthExhaustedMessage(entry.waiters.length, entry.maxQueueDepth),
    );
  }
  return {
    pending: true,
    promise: enqueueSlotWaiter(entry, wallBudget, cancelOperation, options, arrival),
  };
}

function acquirePoolSlotSync(runtime, serviceId, cancelOperation, options) {
  const entry = runtime.cells.get(serviceId);
  if (!entry) {
    throw createPreExecutionNotReadyError();
  }
  if (!isSlotPool(entry)) {
    return acquireRawSlotSync(entry, cancelOperation, options);
  }
  assertPoolAcquirable(runtime, entry);
  const wallBudget = computeInvocationWallBudget(entry.cell, options);
  assertWaiterNotCancelled(wallBudget, options, cancelOperation);
  const arrival = classifyPoolArrival(entry, options);
  if (canTakeIdleSlot(entry, arrival)) {
    const idleSlot = entry.slots.find((slot) => slot.ready && !slot.busy);
    if (idleSlot) {
      clearSlotIdleTimer(idleSlot);
      markCellBusy(idleSlot, wallBudget.deadlineMs, Date.now(), arrival.invocationId);
      return {pending: false, pool: entry, slot: idleSlot, wallBudget};
    }
  }
  if (shouldRefuseConcurrentInvocation(entry)) {
    throw new WasiComponentCellError(
      WASI_COMPONENT_CELL_ERROR_CODE.CONCURRENT_INVOCATION,
      WASI_COMPONENT_CELL_ERROR_MESSAGE.ALREADY_INVOKING,
    );
  }
  if (isCallCellPool(entry) && arrival.canUseReserve) {
    return admitCallReserveEligibleArrival(
      runtime, entry, wallBudget, cancelOperation, options, arrival,
    );
  }
  if (entry.waiters.length >= entry.maxQueueDepth) {
    throw createPreExecutionOverloadedError(
      queueDepthExhaustedMessage(entry.waiters.length, entry.maxQueueDepth),
    );
  }
  const spawn = spawnScaleUpSlot(runtime, entry, {allowReserve: arrival.canUseReserve});
  if (spawn.outcome === SCALE_UP_OUTCOME.DECLINED &&
      isLifecycleDeclineReason(spawn.reason)) {
    throw createDeclineRefusalError(spawn.reason);
  }
  return {
    pending: true,
    promise: enqueueSlotWaiter(entry, wallBudget, cancelOperation, options, arrival),
  };
}

function retireReleasedPoolSlot(runtime, pool, slot, slotUsable, poolUsable) {
  if (!slotUsable || !pool.draining) {
    removePoolSlot(pool, slot);
    if (!slot.terminated) {
      void runtime.terminateCellState(slot);
    }
  }
  notifyEntryDrainProgress(pool);
  if (!slotUsable && poolUsable) {
    wakeEligibleWaiters(runtime, pool);
  }
}

function releasePoolSlot(runtime, pool, slot, releaseHostCall) {
  slot.hostCallSeq = (slot.hostCallSeq ?? 0) + 1;
  slot.waitingOnHostCall = false;
  clearCellBusy(slot);
  releaseHostCall(slot);
  resetEmitBufferHeader(slot.reusableEmitBuffer);
  if (!pool) {
    notifyEntryDrainProgress(slot);
    return;
  }
  const slotUsable = !slot.terminated && slot.ready;
  const poolUsable = isPoolActiveForCurrentGeneration(runtime, pool);
  if (!slotUsable || !poolUsable) {
    retireReleasedPoolSlot(runtime, pool, slot, slotUsable, poolUsable);
    return;
  }
  handOffSlotOrIdle(runtime, pool, slot);
}

function hasSurvivingPoolActivity(runtime, serviceId, pool, error) {
  if (!runtime.isCurrentServiceGeneration(serviceId, pool.serviceGeneration)) {
    return false;
  }
  return isPreservableSlotFault(error) ||
    pool.slots.some((candidate) => candidate.busy) ||
    pool.startingSlots.size > 0 ||
    pool.waiters.length > 0 ||
    pool.minWarmSlots > 1;
}

async function handleRawSlotFault(runtime, serviceId, slot, error) {
  clearCellBusy(slot);
  notifyEntryDrainProgress(slot);
  if (slot.draining || isPreservableSlotFault(error)) {
    if (!slot.draining) await runtime.terminateCellState(slot);
    throw markPreserveReplicaState(error);
  }
  await runtime.stop(serviceId, {force: true});
  throw error;
}

async function handlePoolSlotFault(runtime, serviceId, pool, slot, error, cancelOperation) {
  cancelOperation(error?.message);
  if (!pool) return handleRawSlotFault(runtime, serviceId, slot, error);
  slot.hostCallSeq = (slot.hostCallSeq ?? 0) + 1;
  slot.waitingOnHostCall = false;
  removePoolSlot(pool, slot);
  clearCellBusy(slot);
  const drainingOrStopped = pool.draining || pool.stopped;
  const keepReplica = drainingOrStopped ||
    hasSurvivingPoolActivity(runtime, serviceId, pool, error);
  if (keepReplica && !drainingOrStopped) {
    if (pool.slots.length + pool.startingSlots.size < Math.max(pool.minWarmSlots, 1)) {
      spawnScaleUpSlot(runtime, pool);
    }
    wakeEligibleWaiters(runtime, pool);
  }
  await runtime.terminateCellState(slot);
  notifyEntryDrainProgress(pool);
  if (keepReplica) {
    throw markPreserveReplicaState(error);
  }
  await runtime.stop(serviceId, {force: true});
  throw error;
}

function beginPoolDrain(runtime, serviceId, createStoppedError) {
  beginEntryDrain(
    runtime, serviceId, clearSlotIdleTimer, rejectAllPoolWaiters, createStoppedError,
  );
}

function abortUnreadyEntryOnStop(runtime, serviceId, createStoppedError) {
  const entry = runtime.cells.get(serviceId);
  if (!entry) return;
  if (!isSlotPool(entry)) {
    if (entry.readySettled === false) {
      runtime.cells.delete(serviceId);
      entry.ready = false;
      entry.readyReject?.(createStoppedError());
      void entry.worker.terminate();
    }
    return;
  }
  entry.stopped = true;
  rejectAllPoolWaiters(entry, stoppedPoolError());
  if (entry.readySettled === false) {
    runtime.cells.delete(serviceId);
  }
  for (const startingSlot of [...entry.startingSlots]) {
    if (startingSlot.readySettled === false) {
      startingSlot.ready = false;
      startingSlot.readyReject?.(createStoppedError());
      void startingSlot.worker.terminate();
    }
  }
}

async function terminatePoolEntry(runtime, entry) {
  if (!entry) return;
  abortEntryDrain(entry);
  if (!isSlotPool(entry)) {
    await runtime.terminateCellState(entry);
    return;
  }
  entry.stopped = true;
  entry.ready = false;
  entry.compiledComponent = null;
  if (runtime.cells.get(entry.cell.serviceId) === entry) {
    runtime.cells.delete(entry.cell.serviceId);
  }
  rejectAllPoolWaiters(entry, stoppedPoolError());
  const allSlots = new Set([...entry.slots, ...entry.startingSlots]);
  entry.slots.length = 0;
  entry.startingSlots.clear();
  for (const slot of allSlots) {
    clearSlotIdleTimer(slot);
  }
  await Promise.all(
    [...allSlots].map((slot) => runtime.terminateCellState(slot)),
  );
}

function resolveHealthCheckMode(options) {
  const mode = options?.mode;
  if (mode === undefined || mode === HEALTH_CHECK_MODE.ACTIVE_PROBE) {
    return HEALTH_CHECK_MODE.ACTIVE_PROBE;
  }
  if (mode === HEALTH_CHECK_MODE.ADMISSION) {
    return HEALTH_CHECK_MODE.ADMISSION;
  }
  throw new RangeError(`Unsupported health check mode '${String(mode)}'`);
}

function isSlotFreshForAdmission(slot, nowMs) {
  if (slot.ready !== true || slot.terminated || !Number.isFinite(slot.lastHealthyAtMs)) {
    return false;
  }
  const ageMs = nowMs - slot.lastHealthyAtMs;
  return ageMs >= 0 && ageMs <= ADMISSION_HEALTH_FRESHNESS_WINDOW_MS;
}

async function checkRawSlotHealth(runtime, serviceId, state, sendPing, mode) {
  if (!state?.ready || state.draining) return false;
  if (state.busy === true) {
    if (isCellBusyWithinDeadline(state)) return true;
    await runtime._stop(serviceId, {force: true});
    return false;
  }
  if (mode === HEALTH_CHECK_MODE.ADMISSION &&
      isSlotFreshForAdmission(state, Date.now())) {
    return true;
  }
  let healthy = false;
  try {
    healthy = await sendPing(state);
  } catch {
    healthy = isCellBusyWithinDeadline(state);
  }
  if (!healthy) {
    await runtime._stop(serviceId, {force: true});
  }
  return healthy;
}

async function evictExpiredBusyPoolSlots(runtime, entry) {
  const expiredBusySlots = entry.slots.filter(
    (slot) => slot.busy === true && !isCellBusyWithinDeadline(slot),
  );
  for (const expired of expiredBusySlots) {
    removePoolSlot(entry, expired);
    await runtime.terminateCellState(expired);
  }
  if (expiredBusySlots.length > 0) {
    wakeEligibleWaiters(runtime, entry);
  }
}

async function resolveReadyPoolSlots(entry) {
  const readySlots = entry.slots.filter((slot) => slot.ready);
  if (readySlots.length > 0 || entry.startingSlots.size === 0) {
    return readySlots;
  }
  const startingPromises = [...entry.startingSlots]
    .map((s) => s.readyPromise)
    .filter(Boolean);
  if (startingPromises.length > 0) {
    await Promise.race(startingPromises).catch(() => {});
  }
  return entry.slots.filter((slot) => slot.ready);
}

function isPoolStoppedOrDraining(entry) {
  return entry.stopped === true || entry.draining === true;
}

async function probeIdlePoolSlotHealth(runtime, serviceId, entry, idleSlot, sendPing) {
  let healthy = false;
  try {
    healthy = await sendPing(idleSlot);
  } catch {
    healthy = isCellBusyWithinDeadline(idleSlot);
  }
  if (isPoolStoppedOrDraining(entry)) return false;
  if (healthy) return true;
  removePoolSlot(entry, idleSlot);
  await runtime.terminateCellState(idleSlot);
  if (isPoolStoppedOrDraining(entry)) return false;
  if (entry.slots.some((slot) => slot.ready)) return true;
  await runtime._stop(serviceId, {force: true});
  return false;
}

async function checkPoolHealth(runtime, serviceId, sendPing, options) {
  const mode = resolveHealthCheckMode(options);
  const entry = runtime.cells.get(serviceId);
  if (!entry) return false;
  if (!isSlotPool(entry)) {
    return checkRawSlotHealth(runtime, serviceId, entry, sendPing, mode);
  }
  if (isPoolStoppedOrDraining(entry)) return false;
  await evictExpiredBusyPoolSlots(runtime, entry);
  if (isPoolStoppedOrDraining(entry)) return false;
  const readySlots = await resolveReadyPoolSlots(entry);
  if (isPoolStoppedOrDraining(entry)) return false;
  if (readySlots.length === 0) {
    await runtime._stop(serviceId, {force: true});
    return false;
  }
  if (readySlots.some((slot) => isCellBusyWithinDeadline(slot))) {
    return true;
  }
  const idleSlots = readySlots.filter((slot) => !slot.busy);
  if (idleSlots.length === 0) return true;
  if (mode === HEALTH_CHECK_MODE.ADMISSION) {
    const nowMs = Date.now();
    if (idleSlots.some((slot) => isSlotFreshForAdmission(slot, nowMs))) {
      return true;
    }
  }
  return probeIdlePoolSlotHealth(runtime, serviceId, entry, idleSlots[0], sendPing);
}

function buildPoolWitness(runtime, serviceId) {
  const entry = runtime.cells.get(serviceId);
  if (!entry) return null;
  if (!isSlotPool(entry)) {
    if (!entry.ready || entry.draining) return null;
    return Object.freeze({
      componentInvocationCount: entry.componentInvocationCount,
      generation: entry.generation,
      serviceId,
    });
  }
  if (entry.stopped || entry.draining || !entry.slots.some((slot) => slot.ready)) {
    return null;
  }
  return Object.freeze({
    componentInvocationCount: entry.componentInvocationCount,
    generation: entry.generation,
    serviceId,
  });
}

async function startCellSlotPool(
  runtime,
  cell,
  compiledComponent,
  startGeneration,
  createStoppedError,
) {
  const poolConfig = resolveSlotPoolConfig(runtime.poolOptions, cell);
  const pool = createCellSlotPool(
    cell,
    compiledComponent,
    startGeneration,
    poolConfig,
    `request-cell-generation-${runtime.nextGeneration}`,
  );
  runtime.cells.set(cell.serviceId, pool);
  const initialSlots = Array.from(
    {length: pool.minWarmSlots},
    () => runtime.spawnPoolSlotWorker(pool),
  );
  for (const slot of initialSlots) {
    pool.startingSlots.add(slot);
  }
  try {
    await Promise.all(
      initialSlots.map(async (slot) => {
        await runtime.waitForReady(slot);
        pool.startingSlots.delete(slot);
        pool.slots.push(slot);
      }),
    );
  } catch (error) {
    await terminatePoolEntry(runtime, pool);
    throw error;
  }
  if (!runtime.isCurrentServiceGeneration(cell.serviceId, startGeneration)) {
    await terminatePoolEntry(runtime, pool);
    throw createStoppedError();
  }
  pool.ready = true;
  pool.readySettled = true;
}

function shouldDeleteSettledEmptyPool(runtime, state) {
  const pool = state.pool;
  return !pool.draining &&
    pool.readySettled &&
    pool.slots.length === 0 &&
    pool.startingSlots.size === 0 &&
    pool.waiters.length === 0 &&
    runtime.cells.get(state.cell.serviceId) === pool;
}

function handlePoolWorkerFailure(runtime, state) {
  clearCellBusy(state);
  if (state.pool) {
    removePoolSlot(state.pool, state);
    notifyEntryDrainProgress(state.pool);
    if (!state.pool.stopped && !state.pool.draining &&
        state.pool.waiters.length > 0) {
      wakeEligibleWaiters(runtime, state.pool);
    } else if (shouldDeleteSettledEmptyPool(runtime, state)) {
      runtime.cells.delete(state.cell.serviceId);
    }
    return;
  }
  notifyEntryDrainProgress(state);
  if (!state.draining && runtime.cells.get(state.cell.serviceId) === state) {
    runtime.cells.delete(state.cell.serviceId);
  }
}

export {
  abortUnreadyEntryOnStop,
  acquirePoolSlotSync,
  beginPoolDrain,
  buildPoolWitness,
  checkPoolHealth,
  clearSlotIdleTimer,
  computeInvocationWallBudget,
  handlePoolHostCallRequest,
  handlePoolSlotFault,
  handlePoolWorkerFailure,
  isCallModeHostCallAuthorized,
  releasePoolSlot,
  removePoolSlot,
  startCellSlotPool,
  terminatePoolEntry,
};
