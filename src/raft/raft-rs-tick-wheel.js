// Shared periodic tick wheel for Raft operation ports sharing one timer
// substrate and interval. Follows the same active-clock-list ownership pattern
// as raft-rs-inbound-timer-custody.js: works with frozen clock adapters, keeps
// per-clock isolation by timers identity, propagates arm failures synchronously,
// and removes each wheel as soon as its last member unregisters.

const ACTIVE_TICK_WHEELS = [];
const ZERO_COUNT = 0;

function findActiveWheel(timers, intervalMs) {
  for (let index = 0; index < ACTIVE_TICK_WHEELS.length; index += 1) {
    const wheel = ACTIVE_TICK_WHEELS[index];
    if (wheel.timers === timers && wheel.intervalMs === intervalMs) {
      return wheel;
    }
  }
  return null;
}

function dispatchWheel(wheel) {
  const snapshot = [...wheel.members];
  for (let index = 0; index < snapshot.length; index += 1) {
    const entry = snapshot[index];
    if (entry.active) {
      entry.callback();
    }
  }
}

function createWheel(timers, intervalMs) {
  const wheel = {timers, intervalMs, handle: null, members: new Set()};
  const handle = timers.setInterval(() => dispatchWheel(wheel), intervalMs);
  if (handle === null || handle === undefined) {
    return null;
  }
  wheel.handle = handle;
  handle.unref?.();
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
  const entry = {callback, active: true};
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

export {
  countSharedTickMembers,
  countSharedTickWheels,
  registerSharedTickCallback,
  unregisterSharedTickCallback,
};
