/**
 * World-aware slot-pool admission classification, priority waiter selection,
 * bounded queue eviction, truthful scale-up decline mapping, and deadlocked
 * reserve-waiter rejection for WasiComponentCellRuntime pools.
 */

import {LoggingService} from '../logging/logging-service.js';
import {
  parseCallInvocationIdentity,
  parseNestedCallLineage,
} from '../service/call-cell-routing-contract.js';
import {
  createPreExecutionCancelledError,
  createPreExecutionDeadlineError,
  createPreExecutionDrainingError,
  createPreExecutionGenerationStaleError,
  createPreExecutionMemoryPressureError,
  createPreExecutionNotReadyError,
  createPreExecutionOverloadedError,
  createPreExecutionReserveExhaustedError,
  createPreExecutionStoppedError,
} from './wasi-component-cell-drain.js';

const CELL_WORLD_CALL = 'call-cell';
const CHILD_CALL_PREFIX = '#call-';
const NESTED_SLOT_PREFIX = '#s';
const ZERO_SLOT_ORDINAL = 0;
const ABORT_EVENT = 'abort';
const WALL_BUDGET_FIELD = 'wall_time_ms';
const DEFAULT_MIN_WARM_SLOTS = 1;
const DEFAULT_MAX_SLOTS_PER_SERVICE = 4;
const DEFAULT_MAX_PARENT_HOLD_EXPANSION_SLOTS = 4;
const DEFAULT_MAX_QUEUE_DEPTH = 64;
const DEFAULT_SLOT_IDLE_TTL_MS = 300_000;

const WAITER_PRIORITY = Object.freeze({
  NESTED_EXTERNAL: 1,
  POOL_DESCENDANT: 2,
  UNRELATED: 0,
});

const SCALE_UP_OUTCOME = Object.freeze({
  DECLINED: 'declined',
  SPAWNED: 'spawned',
});

const SCALE_UP_DECLINE_REASON = Object.freeze({
  DRAINING: 'draining',
  GENERATION_STALE: 'generation_stale',
  MEMORY_PRESSURE: 'memory_pressure',
  NONE: 'none',
  NOT_READY: 'not_ready',
  RESERVE_EXHAUSTED: 'reserve_exhausted',
  SLOT_LIMIT_REACHED: 'slot_limit_reached',
  STOPPED: 'stopped',
});

const LIFECYCLE_DECLINE_REASONS = new Set([
  SCALE_UP_DECLINE_REASON.DRAINING,
  SCALE_UP_DECLINE_REASON.GENERATION_STALE,
  SCALE_UP_DECLINE_REASON.NOT_READY,
  SCALE_UP_DECLINE_REASON.STOPPED,
]);

const SLOT_POOL_ADMISSION_SUBSYSTEM = 'wasi-component-cell-slot-pool-admission';

const ADMISSION_MESSAGE = Object.freeze({
  CANCEL_OPERATION_FAILED: 'Pre-execution slot waiter cancelOperation threw',
  INVOCATION_CANCELLED: 'Component invocation cancelled',
  QUEUE_DEPTH_EXHAUSTED: 'Binding slot wait queue depth exhausted',
  QUEUE_EVICTED_FOR_DESCENDANT:
    'Binding slot wait queue evicted lower-priority arrival for descendant progress',
  WAIT_CANCELLED: 'Component invocation cancelled while waiting for a slot',
});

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

function invokeCancelOperationSafely(cancelOperation, message) {
  try {
    cancelOperation(message);
  } catch (error) {
    const loggingService = LoggingService.getInstance();
    if (loggingService.isInitialized()) {
      loggingService
        .forSubsystem(SLOT_POOL_ADMISSION_SUBSYSTEM)
        .warn(ADMISSION_MESSAGE.CANCEL_OPERATION_FAILED, {
          error: error?.message ?? String(error),
        });
    }
  }
}

function assertWaiterNotCancelled(wallBudget, options, cancelOperation) {
  if (options?.signal?.aborted === true) {
    invokeCancelOperationSafely(cancelOperation, ADMISSION_MESSAGE.INVOCATION_CANCELLED);
    options?.onPreExecutionAbortSettled?.();
    throw createPreExecutionCancelledError(
      ADMISSION_MESSAGE.WAIT_CANCELLED,
      options.signal.reason,
    );
  }
  if (Date.now() >= wallBudget.deadlineMs) {
    invokeCancelOperationSafely(
      cancelOperation,
      `Binding ${WALL_BUDGET_FIELD} budget exhausted`,
    );
    throw createPreExecutionDeadlineError(wallBudget.configuredBudgetMs);
  }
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

function sweepExpiredOrAbortedWaiters(pool) {
  const nowMs = Date.now();
  for (let index = pool.waiters.length - 1; index >= 0; index -= 1) {
    const waiter = pool.waiters[index];
    if (waiter.settled) {
      pool.waiters.splice(index, 1);
      continue;
    }
    if (waiter.signal?.aborted === true) {
      pool.waiters.splice(index, 1);
      waiter.settled = true;
      cleanupWaiterHandles(waiter);
      invokeCancelOperationSafely(
        waiter.cancelOperation, ADMISSION_MESSAGE.INVOCATION_CANCELLED,
      );
      waiter.onPreExecutionAbortSettled?.();
      waiter.reject(createPreExecutionCancelledError(
        ADMISSION_MESSAGE.WAIT_CANCELLED,
        waiter.signal.reason,
      ));
      continue;
    }
    if (nowMs >= waiter.wallBudget.deadlineMs) {
      pool.waiters.splice(index, 1);
      waiter.settled = true;
      cleanupWaiterHandles(waiter);
      invokeCancelOperationSafely(
        waiter.cancelOperation, `Binding ${WALL_BUDGET_FIELD} budget exhausted`,
      );
      waiter.reject(createPreExecutionDeadlineError(waiter.wallBudget.configuredBudgetMs));
    }
  }
}

function enqueueSlotWaiter(pool, wallBudget, cancelOperation, options, arrival) {
  return new Promise((resolve, reject) => {
    const remainingMs = Math.max(1, wallBudget.deadlineMs - Date.now());
    const enqueuedSeq = pool.nextWaiterSeq;
    pool.nextWaiterSeq += 1;
    const waiter = {
      canUseReserve: arrival.canUseReserve,
      cancelOperation,
      enqueuedSeq,
      invocationId: arrival.invocationId,
      nestedCallDepth: arrival.nestedCallDepth,
      onAbort: null,
      onPreExecutionAbortSettled: options?.onPreExecutionAbortSettled ?? null,
      priority: arrival.priority,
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
      invokeCancelOperationSafely(
        cancelOperation, `Binding ${WALL_BUDGET_FIELD} budget exhausted`,
      );
      reject(createPreExecutionDeadlineError(wallBudget.configuredBudgetMs));
    }, remainingMs);
    if (waiter.signal) {
      waiter.onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeWaiter();
        cleanupWaiterHandles(waiter);
        invokeCancelOperationSafely(
          cancelOperation,
          ADMISSION_MESSAGE.INVOCATION_CANCELLED,
        );
        waiter.onPreExecutionAbortSettled?.();
        reject(createPreExecutionCancelledError(
          ADMISSION_MESSAGE.WAIT_CANCELLED,
          waiter.signal.reason,
        ));
      };
      waiter.signal.addEventListener(ABORT_EVENT, waiter.onAbort, {once: true});
    }
    pool.waiters.push(waiter);
  });
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isCallCellPool(pool) {
  return pool?.cell?.world === CELL_WORLD_CALL;
}

function countBusyPoolSlots(pool) {
  if (!Array.isArray(pool?.slots)) return 0;
  let busyCount = 0;
  for (const slot of pool.slots) {
    if (slot?.busy === true) busyCount += 1;
  }
  return busyCount;
}

function countParentHeldPoolSlots(pool) {
  if (!Array.isArray(pool?.slots)) return 0;
  let count = 0;
  for (const slot of pool.slots) {
    if (slot?.busy === true && slot?.waitingOnHostCall === true) {
      count += 1;
    }
  }
  return count;
}

function effectivePoolSlotLimit(pool) {
  const parentHeld = countParentHeldPoolSlots(pool);
  const reserve = Number.isSafeInteger(pool.maxParentHoldExpansionSlots) ?
    pool.maxParentHoldExpansionSlots :
    0;
  return pool.maxSlotsPerService + Math.min(parentHeld, reserve);
}

function effectiveScaleUpLimit(pool, allowReserve) {
  if (!allowReserve) return pool.maxSlotsPerService;
  return effectivePoolSlotLimit(pool);
}

function isDescendantInvocationOf(parentWireId, candidateLineage) {
  const parent = parseCallInvocationIdentity(parentWireId);
  if (!isNonEmptyString(parent.baseInvocationId)) return false;
  if (parent.slotOrdinal > ZERO_SLOT_ORDINAL) {
    const prefix =
      `${parent.baseInvocationId}${NESTED_SLOT_PREFIX}${parent.slotOrdinal}${CHILD_CALL_PREFIX}`;
    return candidateLineage.baseInvocationId.startsWith(prefix);
  }
  const directPrefix = `${parent.baseInvocationId}${CHILD_CALL_PREFIX}`;
  const zeroSlotPrefix =
    `${parent.baseInvocationId}${NESTED_SLOT_PREFIX}${ZERO_SLOT_ORDINAL}${CHILD_CALL_PREFIX}`;
  return candidateLineage.baseInvocationId.startsWith(directPrefix) ||
    candidateLineage.baseInvocationId.startsWith(zeroSlotPrefix);
}

function isDescendantOfParentHeldSlot(pool, candidateInvocationId) {
  if (!Array.isArray(pool?.slots)) return false;
  let candidateLineage = null;
  for (const slot of pool.slots) {
    if (slot?.busy !== true || slot?.waitingOnHostCall !== true) continue;
    // Unknown lineage on a call-cell pool (direct runtime.invoke unit calls
    // without invocationId) is treated conservatively so zero-reserve cycle
    // breakers and self-nested expansion remain sound.
    if (!isNonEmptyString(candidateInvocationId) || !isNonEmptyString(slot.activeInvocationId)) {
      return true;
    }
    if (!candidateLineage) {
      candidateLineage = parseNestedCallLineage(candidateInvocationId);
    }
    if (isDescendantInvocationOf(slot.activeInvocationId, candidateLineage)) {
      return true;
    }
  }
  return false;
}

function classifyPoolArrival(pool, options) {
  const invocationId = isNonEmptyString(options?.invocationId) ? options.invocationId : null;
  if (!isCallCellPool(pool)) {
    return Object.freeze({
      canUseReserve: true,
      invocationId,
      nestedCallDepth: 0,
      priority: WAITER_PRIORITY.UNRELATED,
    });
  }
  if (isDescendantOfParentHeldSlot(pool, invocationId)) {
    const nestedCallDepth = invocationId ?
      Math.max(1, parseNestedCallLineage(invocationId).nestedCallDepth) :
      1;
    return Object.freeze({
      canUseReserve: true,
      invocationId,
      nestedCallDepth,
      priority: WAITER_PRIORITY.POOL_DESCENDANT,
    });
  }
  const nestedCallDepth = invocationId ? parseNestedCallLineage(invocationId).nestedCallDepth : 0;
  if (nestedCallDepth > 0) {
    return Object.freeze({
      canUseReserve: true,
      invocationId,
      nestedCallDepth,
      priority: WAITER_PRIORITY.NESTED_EXTERNAL,
    });
  }
  return Object.freeze({
    canUseReserve: false,
    invocationId,
    nestedCallDepth: 0,
    priority: WAITER_PRIORITY.UNRELATED,
  });
}

function canTakeIdleSlot(pool, arrival) {
  if (!isCallCellPool(pool) || arrival.canUseReserve) return true;
  return countBusyPoolSlots(pool) < pool.maxSlotsPerService;
}

function hasReserveEligibleWaiter(pool) {
  if (!Array.isArray(pool?.waiters)) return false;
  if (!isCallCellPool(pool)) return pool.waiters.some((waiter) => !waiter.settled);
  return pool.waiters.some((waiter) =>
    !waiter.settled &&
    (waiter.canUseReserve || isDescendantOfParentHeldSlot(pool, waiter.invocationId)));
}

function effectiveWaiterPriority(pool, waiter) {
  if (isCallCellPool(pool) && isDescendantOfParentHeldSlot(pool, waiter.invocationId)) {
    return WAITER_PRIORITY.POOL_DESCENDANT;
  }
  return waiter.priority;
}

function isHigherPriorityWaiter(candidate, best) {
  if (candidate.priority !== best.priority) {
    return candidate.priority > best.priority;
  }
  if (candidate.nestedCallDepth !== best.nestedCallDepth) {
    return candidate.nestedCallDepth > best.nestedCallDepth;
  }
  return candidate.enqueuedSeq < best.enqueuedSeq;
}

function selectBestEligibleWaiterIndex(pool) {
  const reserveOnly = isCallCellPool(pool) && countBusyPoolSlots(pool) >= pool.maxSlotsPerService;
  let best = null;
  for (let index = 0; index < pool.waiters.length; index += 1) {
    const waiter = pool.waiters[index];
    if (waiter.settled) continue;
    const priority = effectiveWaiterPriority(pool, waiter);
    const canUseReserve = waiter.canUseReserve || priority === WAITER_PRIORITY.POOL_DESCENDANT;
    if (reserveOnly && !canUseReserve) continue;
    const candidate = {
      enqueuedSeq: waiter.enqueuedSeq,
      index,
      nestedCallDepth: waiter.nestedCallDepth,
      priority,
    };
    if (!best || isHigherPriorityWaiter(candidate, best)) {
      best = candidate;
    }
  }
  return best ? best.index : -1;
}

function isBetterEvictionVictim(candidate, current) {
  if (candidate.priority !== current.priority) {
    return candidate.priority < current.priority;
  }
  return candidate.enqueuedSeq > current.enqueuedSeq;
}

function evictLowerPriorityWaiter(pool, arrival, cleanupWaiterHandles) {
  let victim = null;
  for (let index = 0; index < pool.waiters.length; index += 1) {
    const waiter = pool.waiters[index];
    if (waiter.settled) continue;
    const priority = effectiveWaiterPriority(pool, waiter);
    if (priority >= arrival.priority) continue;
    const candidate = {enqueuedSeq: waiter.enqueuedSeq, index, priority, waiter};
    if (!victim || isBetterEvictionVictim(candidate, victim)) {
      victim = candidate;
    }
  }
  if (!victim) return false;
  pool.waiters.splice(victim.index, 1);
  victim.waiter.settled = true;
  cleanupWaiterHandles(victim.waiter);
  victim.waiter.reject(createPreExecutionOverloadedError(
    ADMISSION_MESSAGE.QUEUE_EVICTED_FOR_DESCENDANT,
  ));
  return true;
}

function isLifecycleDeclineReason(reason) {
  return LIFECYCLE_DECLINE_REASONS.has(reason);
}

function createDeclineRefusalError(reason) {
  if (reason === SCALE_UP_DECLINE_REASON.DRAINING) {
    return createPreExecutionDrainingError();
  }
  if (reason === SCALE_UP_DECLINE_REASON.STOPPED) {
    return createPreExecutionStoppedError();
  }
  if (reason === SCALE_UP_DECLINE_REASON.GENERATION_STALE) {
    return createPreExecutionGenerationStaleError();
  }
  if (reason === SCALE_UP_DECLINE_REASON.NOT_READY) {
    return createPreExecutionNotReadyError();
  }
  if (reason === SCALE_UP_DECLINE_REASON.MEMORY_PRESSURE) {
    return createPreExecutionMemoryPressureError();
  }
  return createPreExecutionReserveExhaustedError();
}

function isAllSlotsParentHeldNoStarting(pool) {
  return pool.slots.length > 0 &&
    countParentHeldPoolSlots(pool) === pool.slots.length &&
    pool.startingSlots.size === 0;
}

function rejectDeadlockedReserveWaiters(pool, declineReason, cleanupWaiterHandles) {
  if (!isCallCellPool(pool) || !isAllSlotsParentHeldNoStarting(pool)) {
    return 0;
  }
  let rejected = 0;
  for (let index = pool.waiters.length - 1; index >= 0; index -= 1) {
    const waiter = pool.waiters[index];
    if (waiter.settled) continue;
    const priority = effectiveWaiterPriority(pool, waiter);
    const reserveEligible = waiter.canUseReserve || priority === WAITER_PRIORITY.POOL_DESCENDANT;
    if (!reserveEligible) continue;
    pool.waiters.splice(index, 1);
    waiter.settled = true;
    cleanupWaiterHandles(waiter);
    waiter.reject(createDeclineRefusalError(declineReason));
    rejected += 1;
  }
  return rejected;
}

function isLiveHealthyPoolReusable(runtime, serviceId, candidate, expectedGeneration) {
  return Boolean(candidate) &&
    runtime.cells.get(serviceId) === candidate &&
    !candidate.stopped &&
    !candidate.draining &&
    runtime.isCurrentServiceGeneration(serviceId, expectedGeneration);
}

function isPoolSupersededOrDraining(runtime, serviceId, reuse, existingGen) {
  return !runtime.isCurrentServiceGeneration(serviceId, existingGen) ||
    (runtime.cells.get(serviceId) === reuse && reuse.draining && !reuse.stopped);
}

async function probeLivePoolForIdempotentStart(runtime, serviceId, reuse) {
  const existingGen = reuse.serviceGeneration;
  if (isLiveHealthyPoolReusable(runtime, serviceId, reuse, existingGen) &&
      await runtime.health(serviceId) &&
      isLiveHealthyPoolReusable(runtime, serviceId, reuse, existingGen)) {
    return {reused: true, startGeneration: existingGen};
  }
  if (isPoolSupersededOrDraining(runtime, serviceId, reuse, existingGen)) {
    return {reused: false, startGeneration: null};
  }
  return {reused: false, startGeneration: runtime.advanceServiceGeneration(serviceId)};
}

async function startOrReuseLivePool(runtime, cell, startGeneration, reuse, startFresh) {
  let effectiveGen = startGeneration;
  if (reuse) {
    const probe = await probeLivePoolForIdempotentStart(runtime, cell.serviceId, reuse);
    if (probe.reused || probe.startGeneration === null) return;
    effectiveGen = probe.startGeneration;
  }
  if (!runtime.isCurrentServiceGeneration(cell.serviceId, effectiveGen)) return;
  const existing = runtime.cells.get(cell.serviceId);
  if (existing && await runtime.health(cell.serviceId) &&
      isLiveHealthyPoolReusable(runtime, cell.serviceId, existing, effectiveGen)) {
    existing.serviceGeneration = effectiveGen;
    return;
  }
  if (existing) await runtime._stop(cell.serviceId, {force: true});
  if (!runtime.isCurrentServiceGeneration(cell.serviceId, effectiveGen)) return;
  await startFresh(effectiveGen);
}

function queueDepthExhaustedMessage(waitersLength, maxQueueDepth) {
  return `${ADMISSION_MESSAGE.QUEUE_DEPTH_EXHAUSTED} (${waitersLength} >= ${maxQueueDepth})`;
}

export {
  SCALE_UP_DECLINE_REASON,
  SCALE_UP_OUTCOME,
  assertWaiterNotCancelled,
  canTakeIdleSlot,
  classifyPoolArrival,
  cleanupWaiterHandles,
  countParentHeldPoolSlots,
  createDeclineRefusalError,
  effectiveScaleUpLimit,
  enqueueSlotWaiter,
  evictLowerPriorityWaiter,
  hasReserveEligibleWaiter,
  isAllSlotsParentHeldNoStarting,
  isCallCellPool,
  isLifecycleDeclineReason,
  queueDepthExhaustedMessage,
  rejectDeadlockedReserveWaiters,
  resolveSlotPoolConfig,
  selectBestEligibleWaiterIndex,
  startOrReuseLivePool,
  sweepExpiredOrAbortedWaiters,
};
