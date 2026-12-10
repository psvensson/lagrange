import {HOST_CALL_ERROR_CODE} from './cell-host-call-protocol.js';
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
  createPreExecutionNotReadyError, createPreExecutionStoppedError, notifyEntryDrainProgress,
} from './wasi-component-cell-drain.js';

const DEFAULT_MIN_WARM_SLOTS = 1;
const DEFAULT_MAX_SLOTS_PER_SERVICE = 4;
const DEFAULT_MAX_PARENT_HOLD_EXPANSION_SLOTS = 4;
const DEFAULT_MAX_QUEUE_DEPTH = 64;
const DEFAULT_SLOT_IDLE_TTL_MS = 30_000;
const WALL_BUDGET_FIELD = 'wall_time_ms';
const WALL_BUDGET_EXHAUSTED_ACTUAL_OFFSET_MS = 1;
const ABORT_EVENT = 'abort';
const SLOT_POOL_MESSAGE = Object.freeze({
  INVOCATION_CANCELLED: 'Component invocation cancelled',
  PARENT_HOLD_RESERVE_EXHAUSTED:
    'Binding slot pool parent-hold reserve exhausted',
  QUEUE_DEPTH_EXHAUSTED: 'Binding slot wait queue depth exhausted',
  WAIT_CANCELLED: 'Component invocation cancelled while waiting for a slot',
});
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
  HOST_CALL_ERROR_CODE.UNFINISHED_CHILD_WORK,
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
function resolveOptionPositiveInt(cellValue, runtimeValue, defaultValue) {
  if (Number.isSafeInteger(cellValue) && cellValue > 0) return cellValue;
  if (Number.isSafeInteger(runtimeValue) && runtimeValue > 0) {
    return runtimeValue;
  }
  return defaultValue;
}

function resolveOptionNonNegativeInt(cellValue, runtimeValue, defaultValue) {
  if (Number.isSafeInteger(cellValue) && cellValue >= 0) return cellValue;
  if (Number.isSafeInteger(runtimeValue) && runtimeValue >= 0) {
    return runtimeValue;
  }
  return defaultValue;
}

function resolveSlotPoolConfig(runtimeOptions, cell) {
  const maxSlotsPerService = resolveOptionPositiveInt(
    cell?.maxSlotsPerService,
    runtimeOptions?.maxSlotsPerService,
    DEFAULT_MAX_SLOTS_PER_SERVICE,
  );
  const rawMinWarmSlots = resolveOptionPositiveInt(
    cell?.minWarmSlots,
    runtimeOptions?.minWarmSlots,
    DEFAULT_MIN_WARM_SLOTS,
  );
  const minWarmSlots = Math.min(rawMinWarmSlots, maxSlotsPerService);
  const maxQueueDepth = resolveOptionNonNegativeInt(
    cell?.maxQueueDepth,
    runtimeOptions?.maxQueueDepth,
    DEFAULT_MAX_QUEUE_DEPTH,
  );
  const maxParentHoldExpansionSlots = resolveOptionNonNegativeInt(
    cell?.maxParentHoldExpansionSlots,
    runtimeOptions?.maxParentHoldExpansionSlots,
    DEFAULT_MAX_PARENT_HOLD_EXPANSION_SLOTS,
  );
  const slotIdleTtlMs = resolveOptionPositiveInt(
    cell?.slotIdleTtlMs,
    runtimeOptions?.slotIdleTtlMs,
    DEFAULT_SLOT_IDLE_TTL_MS,
  );
  return Object.freeze({
    maxParentHoldExpansionSlots,
    maxQueueDepth,
    maxSlotsPerService,
    minWarmSlots,
    slotIdleTtlMs,
  });
}

function createCellSlotPool(
  cell,
  derivedFiles,
  serviceGeneration,
  poolConfig,
  initialGeneration,
) {
  return {
    cell,
    componentInvocationCount: 0,
    derivedFiles,
    drainAborted: false,
    drainWaiters: [],
    draining: false,
    generation: initialGeneration,
    isSlotPool: true,
    maxParentHoldExpansionSlots: poolConfig.maxParentHoldExpansionSlots,
    maxQueueDepth: poolConfig.maxQueueDepth,
    maxSlotsPerService: poolConfig.maxSlotsPerService,
    minWarmSlots: poolConfig.minWarmSlots,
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
  let count = 0;
  for (const slot of pool.slots) {
    if (slot?.busy === true && slot?.waitingOnHostCall === true) {
      count += 1;
    }
  }
  return count;
}

function effectivePoolSlotLimit(pool) {
  const parentHeld = countParentHeldSlots(pool);
  const reserve = Number.isSafeInteger(pool.maxParentHoldExpansionSlots) ?
    pool.maxParentHoldExpansionSlots :
    0;
  return pool.maxSlotsPerService + Math.min(parentHeld, reserve);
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

function createQueueBudgetExhaustedError(limitMs, customMessage) {
  const actualMs = limitMs + WALL_BUDGET_EXHAUSTED_ACTUAL_OFFSET_MS;
  const message = customMessage ||
    `Binding ${WALL_BUDGET_FIELD} budget exhausted (${actualMs} > ${limitMs})`;
  return new WasiComponentCellError(
    WASI_COMPONENT_CELL_ERROR_CODE.BUDGET_EXHAUSTED,
    message,
    {preserveReplicaState: true},
  );
}

function stoppedPoolError() {
  return createPreExecutionStoppedError();
}

function assertWaiterNotCancelled(wallBudget, options, cancelOperation) {
  if (options?.signal?.aborted === true) {
    cancelOperation(SLOT_POOL_MESSAGE.INVOCATION_CANCELLED);
    throw createQueueBudgetExhaustedError(
      wallBudget.configuredBudgetMs,
      SLOT_POOL_MESSAGE.WAIT_CANCELLED,
    );
  }
  if (Date.now() >= wallBudget.deadlineMs) {
    cancelOperation(`Binding ${WALL_BUDGET_FIELD} budget exhausted`);
    throw createQueueBudgetExhaustedError(wallBudget.configuredBudgetMs);
  }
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

function cleanupWaiterHandles(waiter) {
  if (waiter.timer) {
    clearTimeout(waiter.timer);
    waiter.timer = null;
  }
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener(ABORT_EVENT, waiter.onAbort);
    waiter.onAbort = null;
  }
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
  if (!slot.ready || slot.terminated) return;
  while (pool.waiters.length > 0) {
    const waiter = pool.waiters.shift();
    cleanupWaiterHandles(waiter);
    if (waiter.settled) continue;
    if (waiter.signal?.aborted === true ||
        Date.now() >= waiter.wallBudget.deadlineMs) {
      waiter.settled = true;
      waiter.cancelOperation(`Binding ${WALL_BUDGET_FIELD} budget exhausted`);
      waiter.reject(
        createQueueBudgetExhaustedError(waiter.wallBudget.configuredBudgetMs),
      );
      continue;
    }
    waiter.settled = true;
    markCellBusy(slot, waiter.wallBudget.deadlineMs);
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

function spawnScaleUpSlot(runtime, pool) {
  if (!isSlotPool(pool) ||
      pool.stopped ||
      pool.draining ||
      !runtime.isCurrentServiceGeneration(
        pool.cell.serviceId,
        pool.serviceGeneration,
      ) ||
      !pool.derivedFiles ||
      pool.slots.length + pool.startingSlots.size >=
        effectivePoolSlotLimit(pool) ||
      (pool.slots.length + pool.startingSlots.size >= pool.minWarmSlots &&
        runtime.pressureTracker.isMemoryPressured())) {
    return;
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
      }
    },
  );
}

function handlePoolHostCallRequest(runtime, state, message) {
  state.waitingOnHostCall = true;
  if (state.pool && !state.pool.draining && state.pool.waiters.length > 0) {
    spawnScaleUpSlot(runtime, state.pool);
  }
  void Promise.resolve(state.hostCallResponder?.handleRequest(message))
    .finally(() => {
      state.waitingOnHostCall = false;
    });
}

function enqueueSlotWaiter(pool, wallBudget, cancelOperation, options) {
  return new Promise((resolve, reject) => {
    const remainingMs = Math.max(1, wallBudget.deadlineMs - Date.now());
    const waiter = {
      cancelOperation,
      onAbort: null,
      reject,
      resolve,
      settled: false,
      signal: options?.signal ?? null,
      timer: null,
      wallBudget,
    };
    const removeWaiter = () => {
      const idx = pool.waiters.indexOf(waiter);
      if (idx !== -1) pool.waiters.splice(idx, 1);
    };
    waiter.timer = setTimeout(() => {
      if (waiter.settled) return;
      waiter.settled = true;
      removeWaiter();
      cleanupWaiterHandles(waiter);
      cancelOperation(`Binding ${WALL_BUDGET_FIELD} budget exhausted`);
      reject(createQueueBudgetExhaustedError(wallBudget.configuredBudgetMs));
    }, remainingMs);
    if (waiter.signal) {
      waiter.onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeWaiter();
        cleanupWaiterHandles(waiter);
        cancelOperation(SLOT_POOL_MESSAGE.INVOCATION_CANCELLED);
        reject(createQueueBudgetExhaustedError(
          wallBudget.configuredBudgetMs,
          SLOT_POOL_MESSAGE.WAIT_CANCELLED,
        ));
      };
      waiter.signal.addEventListener(ABORT_EVENT, waiter.onAbort, {once: true});
    }
    pool.waiters.push(waiter);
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

function assertPoolAcquirable(entry) {
  if (entry.draining) {
    throw createPreExecutionDrainingError();
  }
  if (entry.stopped) {
    throw createPreExecutionStoppedError();
  }
  if (!entry.slots.some((slot) => slot.ready) && entry.startingSlots.size === 0) {
    throw createPreExecutionNotReadyError();
  }
}

function acquirePoolSlotSync(runtime, serviceId, cancelOperation, options) {
  const entry = runtime.cells.get(serviceId);
  if (!entry) {
    throw createPreExecutionNotReadyError();
  }
  if (!isSlotPool(entry)) {
    return acquireRawSlotSync(entry, cancelOperation, options);
  }
  assertPoolAcquirable(entry);
  const idleSlot = entry.slots.find((slot) => slot.ready && !slot.busy);
  if (idleSlot) {
    clearSlotIdleTimer(idleSlot);
    const wallBudget = computeInvocationWallBudget(entry.cell, options);
    assertWaiterNotCancelled(wallBudget, options, cancelOperation);
    markCellBusy(idleSlot, wallBudget.deadlineMs);
    return {pending: false, pool: entry, slot: idleSlot, wallBudget};
  }
  if (shouldRefuseConcurrentInvocation(entry)) {
    throw new WasiComponentCellError(
      WASI_COMPONENT_CELL_ERROR_CODE.CONCURRENT_INVOCATION,
      WASI_COMPONENT_CELL_ERROR_MESSAGE.ALREADY_INVOKING,
    );
  }
  const wallBudget = computeInvocationWallBudget(entry.cell, options);
  assertWaiterNotCancelled(wallBudget, options, cancelOperation);
  if (entry.waiters.length >= entry.maxQueueDepth) {
    throw createQueueBudgetExhaustedError(
      wallBudget.configuredBudgetMs,
      `${SLOT_POOL_MESSAGE.QUEUE_DEPTH_EXHAUSTED} ` +
        `(${entry.waiters.length} >= ${entry.maxQueueDepth})`,
    );
  }
  spawnScaleUpSlot(runtime, entry);
  if (entry.slots.length > 0 &&
      countParentHeldSlots(entry) === entry.slots.length &&
      entry.startingSlots.size === 0) {
    throw createQueueBudgetExhaustedError(
      wallBudget.configuredBudgetMs,
      SLOT_POOL_MESSAGE.PARENT_HOLD_RESERVE_EXHAUSTED,
    );
  }
  return {
    pending: true,
    promise: enqueueSlotWaiter(entry, wallBudget, cancelOperation, options),
  };
}

function releasePoolSlot(runtime, pool, slot, releaseHostCall) {
  slot.waitingOnHostCall = false;
  clearCellBusy(slot);
  releaseHostCall(slot);
  resetEmitBufferHeader(slot.reusableEmitBuffer);
  if (!pool) {
    notifyEntryDrainProgress(slot);
    return;
  }
  const slotUsable = !slot.terminated && slot.ready;
  const poolUsable = !pool.stopped && !pool.draining &&
    runtime.isCurrentServiceGeneration(
      pool.cell.serviceId,
      pool.serviceGeneration,
    );
  if (!slotUsable || !poolUsable) {
    if (!slotUsable || !pool.draining) {
      removePoolSlot(pool, slot);
    }
    notifyEntryDrainProgress(pool);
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
  removePoolSlot(pool, slot);
  clearCellBusy(slot);
  await runtime.terminateCellState(slot);
  notifyEntryDrainProgress(pool);
  const drainingOrStopped = pool.draining || pool.stopped;
  const keepReplica = drainingOrStopped ||
    hasSurvivingPoolActivity(runtime, serviceId, pool, error);
  if (keepReplica) {
    if (!drainingOrStopped &&
        pool.slots.length + pool.startingSlots.size < Math.max(pool.minWarmSlots, 1)) {
      spawnScaleUpSlot(runtime, pool);
    }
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

async function checkRawSlotHealth(runtime, serviceId, state, sendPing) {
  if (!state?.ready || state.draining) return false;
  if (state.busy === true) {
    if (isCellBusyWithinDeadline(state)) return true;
    await runtime._stop(serviceId, {force: true});
    return false;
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

async function probeIdlePoolSlotHealth(runtime, serviceId, entry, idleSlot, sendPing) {
  let healthy = false;
  try {
    healthy = await sendPing(idleSlot);
  } catch {
    healthy = isCellBusyWithinDeadline(idleSlot);
  }
  if (healthy) return true;
  removePoolSlot(entry, idleSlot);
  await runtime.terminateCellState(idleSlot);
  if (entry.slots.some((slot) => slot.ready)) return true;
  await runtime._stop(serviceId, {force: true});
  return false;
}

async function checkPoolHealth(runtime, serviceId, sendPing) {
  const entry = runtime.cells.get(serviceId);
  if (!entry) return false;
  if (!isSlotPool(entry)) {
    return checkRawSlotHealth(runtime, serviceId, entry, sendPing);
  }
  if (entry.stopped || entry.draining) return false;
  await evictExpiredBusyPoolSlots(runtime, entry);
  const readySlots = await resolveReadyPoolSlots(entry);
  if (readySlots.length === 0) {
    await runtime._stop(serviceId, {force: true});
    return false;
  }
  if (readySlots.some((slot) => isCellBusyWithinDeadline(slot))) {
    return true;
  }
  const idleSlot = readySlots.find((slot) => !slot.busy);
  if (!idleSlot) return true;
  return probeIdlePoolSlotHealth(runtime, serviceId, entry, idleSlot, sendPing);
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
  derivedFiles,
  startGeneration,
  createStoppedError,
) {
  const poolConfig = resolveSlotPoolConfig(runtime.poolOptions, cell);
  const pool = createCellSlotPool(
    cell,
    derivedFiles,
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
      spawnScaleUpSlot(runtime, state.pool);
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
  handlePoolHostCallRequest,
  handlePoolSlotFault,
  handlePoolWorkerFailure,
  isCallModeHostCallAuthorized,
  releasePoolSlot,
  removePoolSlot,
  startCellSlotPool,
  terminatePoolEntry,
};
