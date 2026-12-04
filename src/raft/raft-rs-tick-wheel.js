// Shared periodic tick wheel for Raft operation ports sharing one timer
// substrate and interval. Follows the same active-clock-list ownership pattern
// as raft-rs-inbound-timer-custody.js: works with frozen clock adapters, keeps
// per-clock isolation by timers identity, staggers members across phase slots
// on one shared interval to avoid lockstep bursts, isolates callback throws,
// propagates arm failures synchronously, and removes each wheel as soon as its
// last member unregisters.

import {performance} from 'node:perf_hooks';

const ACTIVE_TICK_WHEELS = [];
const ZERO_COUNT = 0;
const SINGLE_SLOT_COUNT = 1;
const STAGGERED_SLOT_COUNT = 4;
const MIN_STAGGERED_SUB_INTERVAL_MS = 2;
const STAGGERED_SLOT_PREFERENCE_ORDER = Object.freeze([
  STAGGERED_SLOT_COUNT - 1,
  SINGLE_SLOT_COUNT,
  MIN_STAGGERED_SUB_INTERVAL_MS,
  ZERO_COUNT,
]);
const SINGLE_SLOT_PREFERENCE_ORDER = Object.freeze([ZERO_COUNT]);

function rethrowAsync(error) {
  queueMicrotask(() => {
    throw error;
  });
}

function resolveWheelSlotCount(intervalMs) {
  if (
    Number.isSafeInteger(intervalMs) &&
    intervalMs >= STAGGERED_SLOT_COUNT * MIN_STAGGERED_SUB_INTERVAL_MS &&
    intervalMs % STAGGERED_SLOT_COUNT === ZERO_COUNT
  ) {
    return STAGGERED_SLOT_COUNT;
  }
  return SINGLE_SLOT_COUNT;
}

function buildSlotPreferenceOrder(slotCount) {
  return slotCount === STAGGERED_SLOT_COUNT ?
    STAGGERED_SLOT_PREFERENCE_ORDER :
    SINGLE_SLOT_PREFERENCE_ORDER;
}

function findActiveWheel(timers, intervalMs) {
  for (let index = 0; index < ACTIVE_TICK_WHEELS.length; index += 1) {
    const wheel = ACTIVE_TICK_WHEELS[index];
    if (wheel.timers === timers && wheel.intervalMs === intervalMs) {
      return wheel;
    }
  }
  return null;
}

function selectLeastLoadedSlotIndex(wheel) {
  const order = wheel.slotPreferenceOrder;
  let bestSlotIndex = order[ZERO_COUNT];
  let bestSize = wheel.slots[bestSlotIndex].size;
  for (let index = 1; index < order.length; index += 1) {
    const candidateIndex = order[index];
    const candidateSize = wheel.slots[candidateIndex].size;
    if (candidateSize < bestSize) {
      bestSlotIndex = candidateIndex;
      bestSize = candidateSize;
    }
  }
  return bestSlotIndex;
}

function recordEntryTickDelay(wheel, entry, nowMs) {
  if (entry.lastTickAtMs !== null) {
    const tickDelayMs = Math.max(
      ZERO_COUNT,
      nowMs - entry.lastTickAtMs - wheel.intervalMs,
    );
    if (tickDelayMs > wheel.metrics.maxGroupTickDelayMs) {
      wheel.metrics.maxGroupTickDelayMs = tickDelayMs;
    }
  }
  entry.lastTickAtMs = nowMs;
}

function invokeWheelEntry(wheel, entry, nowMs) {
  if (!entry.active) {
    return;
  }
  recordEntryTickDelay(wheel, entry, nowMs);
  try {
    entry.callback();
  } catch (error) {
    rethrowAsync(error);
  }
}

function dispatchWheel(wheel) {
  const slotIndex = wheel.subTicks % wheel.slotCount;
  wheel.subTicks += 1;
  const slot = wheel.slots[slotIndex];
  if (slot.size === ZERO_COUNT) {
    return;
  }
  const startedAtMs = performance.now();
  const snapshot = [...slot];
  for (let index = 0; index < snapshot.length; index += 1) {
    invokeWheelEntry(wheel, snapshot[index], startedAtMs);
  }
  const durationMs = Math.max(ZERO_COUNT, performance.now() - startedAtMs);
  wheel.metrics.dispatchCount += 1;
  wheel.metrics.lastDispatchDurationMs = durationMs;
  if (durationMs > wheel.metrics.maxDispatchDurationMs) {
    wheel.metrics.maxDispatchDurationMs = durationMs;
  }
}

function createWheel(timers, intervalMs) {
  const slotCount = resolveWheelSlotCount(intervalMs);
  const subIntervalMs = intervalMs / slotCount;
  const slots = [];
  for (let index = 0; index < slotCount; index += 1) {
    slots.push(new Set());
  }
  const wheel = {
    timers,
    intervalMs,
    subIntervalMs,
    slotCount,
    slotPreferenceOrder: buildSlotPreferenceOrder(slotCount),
    subTicks: ZERO_COUNT,
    memberCount: ZERO_COUNT,
    handle: null,
    slots,
    metrics: {
      dispatchCount: ZERO_COUNT,
      lastDispatchDurationMs: ZERO_COUNT,
      maxDispatchDurationMs: ZERO_COUNT,
      maxGroupTickDelayMs: ZERO_COUNT,
    },
  };
  const handle = timers.setInterval(() => dispatchWheel(wheel), subIntervalMs);
  if (handle === null || handle === undefined) {
    return null;
  }
  try {
    handle.unref?.();
  } catch (error) {
    timers.clearInterval(handle);
    throw error;
  }
  wheel.handle = handle;
  return wheel;
}

function registerSharedTickCallback(timers, intervalMs, callback) {
  let wheel = findActiveWheel(timers, intervalMs);
  if (wheel === null) {
    wheel = createWheel(timers, intervalMs);
    if (wheel === null) {
      return null;
    }
    ACTIVE_TICK_WHEELS.push(wheel);
  }
  const slotIndex = selectLeastLoadedSlotIndex(wheel);
  const entry = {callback, active: true, slotIndex, lastTickAtMs: null};
  wheel.slots[slotIndex].add(entry);
  wheel.memberCount += 1;
  return {wheel, entry};
}

function unregisterSharedTickCallback(registration) {
  if (!registration || !registration.entry.active) {
    return;
  }
  const {wheel, entry} = registration;
  entry.active = false;
  if (wheel.slots[entry.slotIndex].delete(entry)) {
    wheel.memberCount = Math.max(ZERO_COUNT, wheel.memberCount - 1);
  }
  if (wheel.memberCount > ZERO_COUNT) {
    return;
  }
  const index = ACTIVE_TICK_WHEELS.indexOf(wheel);
  if (index !== -1) {
    ACTIVE_TICK_WHEELS.splice(index, 1);
  }
  wheel.timers.clearInterval(wheel.handle);
}

function countSharedTickWheels(timers) {
  let count = ZERO_COUNT;
  for (let index = 0; index < ACTIVE_TICK_WHEELS.length; index += 1) {
    if (ACTIVE_TICK_WHEELS[index].timers === timers) {
      count += 1;
    }
  }
  return count;
}

function countSharedTickMembers(timers, intervalMs) {
  return findActiveWheel(timers, intervalMs)?.memberCount ?? ZERO_COUNT;
}

function readSharedTickWheelMetrics(timers = null) {
  const snapshots = [];
  for (let index = 0; index < ACTIVE_TICK_WHEELS.length; index += 1) {
    const wheel = ACTIVE_TICK_WHEELS[index];
    if (timers !== null && wheel.timers !== timers) {
      continue;
    }
    snapshots.push(Object.freeze({
      intervalMs: wheel.intervalMs,
      subIntervalMs: wheel.subIntervalMs,
      slotCount: wheel.slotCount,
      memberCount: wheel.memberCount,
      slotSizes: Object.freeze(wheel.slots.map((slot) => slot.size)),
      dispatchCount: wheel.metrics.dispatchCount,
      lastDispatchDurationMs: wheel.metrics.lastDispatchDurationMs,
      maxDispatchDurationMs: wheel.metrics.maxDispatchDurationMs,
      maxGroupTickDelayMs: wheel.metrics.maxGroupTickDelayMs,
    }));
  }
  return Object.freeze(snapshots);
}

export {
  STAGGERED_SLOT_COUNT,
  countSharedTickMembers,
  countSharedTickWheels,
  readSharedTickWheelMetrics,
  registerSharedTickCallback,
  unregisterSharedTickCallback,
};
