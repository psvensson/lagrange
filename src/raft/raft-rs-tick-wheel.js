// Shared periodic tick wheel for Raft operation ports sharing one timer
// substrate and interval. Follows the same active-clock-list ownership pattern
// as raft-rs-inbound-timer-custody.js: works with frozen clock adapters, keeps
// per-clock isolation by timers identity, fires all members in one shared turn
// so MessageRouter's setImmediate CONSENSUS_ENVELOPE batcher coalesces peer
// heartbeats into one frame per tick instead of fragmenting packet rate,
// isolates callback throws, propagates arm failures synchronously, records
// rolling dispatch/delay metrics solely from the injected timers.now() clock
// (measuring actual per-group callback start time with zero ambient globals),
// and removes each wheel on last unregister.

const ACTIVE_TICK_WHEELS = [];
const ZERO_COUNT = 0;

function rethrowAsync(error) {
  queueMicrotask(() => {
    throw error;
  });
}

function readTimerNowMs(timers) {
  const nowMs = timers.now();
  return Number.isFinite(nowMs) ? nowMs : null;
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

function recordEntryTickDelay(wheel, entry, callbackStartMs) {
  if (entry.lastTickAtMs !== null) {
    const tickDelayMs = Math.max(
      ZERO_COUNT,
      callbackStartMs - entry.lastTickAtMs - wheel.intervalMs,
    );
    if (tickDelayMs > wheel.metrics.maxGroupTickDelayMs) {
      wheel.metrics.maxGroupTickDelayMs = tickDelayMs;
    }
  }
  entry.lastTickAtMs = callbackStartMs;
}

function invokeWheelEntry(wheel, entry) {
  if (!entry.active) {
    return;
  }
  const callbackStartMs = readTimerNowMs(wheel.timers);
  if (callbackStartMs !== null) {
    recordEntryTickDelay(wheel, entry, callbackStartMs);
  }
  try {
    entry.callback();
  } catch (error) {
    rethrowAsync(error);
  }
}

function dispatchWheel(wheel) {
  if (wheel.members.size === ZERO_COUNT) {
    return;
  }
  const startedAtMs = readTimerNowMs(wheel.timers);
  const snapshot = [...wheel.members];
  for (let index = 0; index < snapshot.length; index += 1) {
    invokeWheelEntry(wheel, snapshot[index]);
  }
  wheel.metrics.dispatchCount += 1;
  if (startedAtMs === null) {
    return;
  }
  const finishedAtMs = readTimerNowMs(wheel.timers);
  if (finishedAtMs === null) {
    return;
  }
  const durationMs = Math.max(ZERO_COUNT, finishedAtMs - startedAtMs);
  wheel.metrics.lastDispatchDurationMs = durationMs;
  if (durationMs > wheel.metrics.maxDispatchDurationMs) {
    wheel.metrics.maxDispatchDurationMs = durationMs;
  }
}

function createWheel(timers, intervalMs) {
  const wheel = {
    timers,
    intervalMs,
    handle: null,
    members: new Set(),
    metrics: {
      dispatchCount: ZERO_COUNT,
      lastDispatchDurationMs: ZERO_COUNT,
      maxDispatchDurationMs: ZERO_COUNT,
      maxGroupTickDelayMs: ZERO_COUNT,
    },
  };
  const handle = timers.setInterval(() => dispatchWheel(wheel), intervalMs);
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
  const entry = {callback, active: true, lastTickAtMs: null};
  wheel.members.add(entry);
  return {wheel, entry};
}

function unregisterSharedTickCallback(registration) {
  if (!registration || !registration.entry.active) {
    return;
  }
  const {wheel, entry} = registration;
  entry.active = false;
  wheel.members.delete(entry);
  if (wheel.members.size > ZERO_COUNT) {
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
  return findActiveWheel(timers, intervalMs)?.members.size ?? ZERO_COUNT;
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
      memberCount: wheel.members.size,
      dispatchCount: wheel.metrics.dispatchCount,
      lastDispatchDurationMs: wheel.metrics.lastDispatchDurationMs,
      maxDispatchDurationMs: wheel.metrics.maxDispatchDurationMs,
      maxGroupTickDelayMs: wheel.metrics.maxGroupTickDelayMs,
    }));
  }
  return Object.freeze(snapshots);
}

export {
  countSharedTickMembers,
  countSharedTickWheels,
  readSharedTickWheelMetrics,
  registerSharedTickCallback,
  unregisterSharedTickCallback,
};
