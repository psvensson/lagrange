// Custody of one admitted native inbound drain timer, NOT a second drain
// driver. The runtime owner decides when to arm and what a callback means.
// The timer belongs to the clock captured at acquisition, never a later clock.
// Unlike idle election timers, acknowledged inbound work keeps its wake live.

import {RealTimeSource} from '../time/time-source.js';

const ADMITTED_INBOUND_TIMER_ALREADY_OWNED =
  'admitted inbound timer already owned';
const TIMER_SLOT = Object.freeze({
  INBOUND: 'inboundDrainTimer',
  RECOVERY: 'recoveryTimer',
  RESUME: 'runtimeResumeTimer',
});
const MAX_SHARED_DRAIN_GROUPS_PER_PASS = 32;
const MAX_INBOUND_STEPS_PER_TURN = 64;
const MAX_SHARED_DRAIN_STEPS_PER_PASS = MAX_INBOUND_STEPS_PER_TURN;
const MAX_DIRECT_INBOUND_STEPS_PER_TURN = MAX_INBOUND_STEPS_PER_TURN;
const MAX_INBOUND_ELAPSED_MS_PER_TURN = 16;
const MIN_INBOUND_STEPS_BEFORE_ELAPSED_YIELD = 3;
const MIN_DIRECT_SYNC_STEPS_BEFORE_ELAPSED_YIELD = 16;
const MAX_DIRECT_SYNC_ELAPSED_MS_PER_TURN = 64;
const MAX_SHARED_DRAIN_SCANNED_RECORDS_PER_PASS = 64;
const MIN_COMPACT_HEAD = 64;
const COMPACT_HEAD_RATIO = 2;
const SHARED_CLOCK_DRAINS = [];
let realMacrotaskEpoch = 0;
let realMacrotaskProbeArmed = false;

function isRealTimeClock(clockSource) {
  return clockSource instanceof RealTimeSource;
}

function captureMacrotaskEpoch(clockSource) {
  if (!isRealTimeClock(clockSource)) {
    return readClockNowMs(clockSource);
  }
  if (!realMacrotaskProbeArmed) {
    realMacrotaskProbeArmed = true;
    const handle = setImmediate(() => {
      realMacrotaskProbeArmed = false;
      realMacrotaskEpoch += 1;
    });
    handle.unref?.();
  }
  return realMacrotaskEpoch;
}

function didMacrotaskAdvance(clockSource, waitEpoch) {
  if (!isRealTimeClock(clockSource)) {
    return readClockNowMs(clockSource) !== waitEpoch;
  }
  return realMacrotaskEpoch !== waitEpoch;
}

function yieldInboundMacrotask() {
  return new Promise((resolve) => setImmediate(resolve));
}

function sharedQueueLength(clockDrain) {
  return clockDrain.queue.length - clockDrain.queueHead;
}

function resetSharedQueue(clockDrain) {
  clockDrain.queue.length = 0;
  clockDrain.queueHead = 0;
}

function dequeueSharedClockRecord(clockDrain) {
  const {queue, queueHead} = clockDrain;
  if (queueHead >= queue.length) return undefined;
  const record = queue[queueHead];
  queue[queueHead] = undefined;
  const nextHead = queueHead + 1;
  if (nextHead >= queue.length) {
    resetSharedQueue(clockDrain);
  } else if (nextHead >= MIN_COMPACT_HEAD &&
      nextHead * COMPACT_HEAD_RATIO >= queue.length) {
    clockDrain.queue = queue.slice(nextHead);
    clockDrain.queueHead = 0;
  } else {
    clockDrain.queueHead = nextHead;
  }
  return record;
}

function readClockNowMs(clockSource) {
  return clockSource ? Number(clockSource.now()) : 0;
}

function createInboundTurnBudget(
  clockSource,
  maxSteps = MAX_INBOUND_STEPS_PER_TURN,
  maxElapsedMs = MAX_INBOUND_ELAPSED_MS_PER_TURN,
) {
  const startedAtMs = readClockNowMs(clockSource);
  const realClock = isRealTimeClock(clockSource);
  const passMacrotaskEpoch = realClock ? captureMacrotaskEpoch(clockSource) : 0;
  return {
    clockSource,
    startedAtMs,
    maxElapsedMs,
    remainingSteps: maxSteps,
    stepsDrained: 0,
    activePass: true,
    isActive() {
      return this.activePass === true ||
        (realClock && realMacrotaskEpoch === passMacrotaskEpoch);
    },
    isExhausted() {
      if (this.remainingSteps <= 0) return true;
      if (this.stepsDrained < MIN_INBOUND_STEPS_BEFORE_ELAPSED_YIELD ||
          !(this.maxElapsedMs > 0)) {
        return false;
      }
      const nowMs = readClockNowMs(this.clockSource);
      return Number.isFinite(nowMs) &&
        Number.isFinite(this.startedAtMs) &&
        nowMs - this.startedAtMs >= this.maxElapsedMs;
    },
    consumeStep() {
      this.remainingSteps = Math.max(0, this.remainingSteps - 1);
      this.stepsDrained += 1;
    },
  };
}

function isElapsedTurnBudgetReached(
  clockSource,
  startedAtMs,
  stepsTaken,
  minSteps = MIN_INBOUND_STEPS_BEFORE_ELAPSED_YIELD,
  maxElapsedMs = MAX_INBOUND_ELAPSED_MS_PER_TURN,
) {
  if (stepsTaken < minSteps) return false;
  const nowMs = readClockNowMs(clockSource);
  return Number.isFinite(nowMs) &&
    Number.isFinite(startedAtMs) &&
    nowMs - startedAtMs >= maxElapsedMs;
}

function resetTurnBudget(budget, clockSource) {
  budget.turnStepsTaken = 0;
  budget.turnStartedAtMs = readClockNowMs(clockSource);
}

function createGroupInboundDrainBudget({
  clockSource,
  queueLength,
  isScheduledDrain,
  maxBatchSteps,
  passBudget = null,
  hasQueuedInbound,
}) {
  if (!isScheduledDrain) {
    return {
      maxGroupSteps: queueLength,
      stepsTaken: 0,
      turnStepsTaken: 0,
      turnStartedAtMs: readClockNowMs(clockSource),
      asyncTurn: false,
      canContinue() {
        return this.stepsTaken < this.maxGroupSteps && hasQueuedInbound();
      },
      shouldYieldMacrotask() {
        if (!isRealTimeClock(clockSource)) return false;
        if (this.turnStepsTaken >= MAX_DIRECT_INBOUND_STEPS_PER_TURN) return true;
        if (this.asyncTurn) {
          return isElapsedTurnBudgetReached(
            clockSource,
            this.turnStartedAtMs,
            this.turnStepsTaken,
          );
        }
        return isElapsedTurnBudgetReached(
          clockSource,
          this.turnStartedAtMs,
          this.turnStepsTaken,
          MIN_DIRECT_SYNC_STEPS_BEFORE_ELAPSED_YIELD,
          MAX_DIRECT_SYNC_ELAPSED_MS_PER_TURN,
        );
      },
      consume() {
        this.stepsTaken += 1;
        this.turnStepsTaken += 1;
      },
      beforeAsyncWait() {
        this.asyncTurn = true;
        return captureMacrotaskEpoch(clockSource);
      },
      onAsyncResume(waitEpoch) {
        if (didMacrotaskAdvance(clockSource, waitEpoch)) {
          resetTurnBudget(this, clockSource);
        }
      },
      onMacrotaskYield() {
        this.asyncTurn = true;
        resetTurnBudget(this, clockSource);
      },
    };
  }
  const sharedBudget = passBudget?.isActive?.() === true ? passBudget : null;
  const maxGroupSteps = Math.min(
    queueLength,
    maxBatchSteps,
    sharedBudget ? sharedBudget.remainingSteps : maxBatchSteps,
  );
  return {
    maxGroupSteps,
    stepsTaken: 0,
    turnStepsTaken: 0,
    turnStartedAtMs: readClockNowMs(clockSource),
    canContinue() {
      if (this.stepsTaken >= this.maxGroupSteps || !hasQueuedInbound()) {
        return false;
      }
      if (sharedBudget?.isActive() === true && sharedBudget.isExhausted()) {
        return false;
      }
      return !isElapsedTurnBudgetReached(
        clockSource,
        this.turnStartedAtMs,
        this.turnStepsTaken,
      );
    },
    shouldYieldMacrotask() {
      return false;
    },
    consume() {
      this.stepsTaken += 1;
      this.turnStepsTaken += 1;
      if (sharedBudget?.isActive() === true) {
        sharedBudget.consumeStep();
      }
    },
    beforeAsyncWait() {
      return captureMacrotaskEpoch(clockSource);
    },
    onAsyncResume(waitEpoch) {
      if (didMacrotaskAdvance(clockSource, waitEpoch)) {
        resetTurnBudget(this, clockSource);
      }
    },
    onMacrotaskYield() {
      resetTurnBudget(this, clockSource);
    },
  };
}

function getSharedClockDrain(source) {
  for (let i = 0; i < SHARED_CLOCK_DRAINS.length; i += 1) {
    const existing = SHARED_CLOCK_DRAINS[i];
    if (existing.source === source) return existing;
  }
  const clockDrain = {
    source,
    handle: null,
    active: false,
    drainingPass: false,
    queue: [],
    queueHead: 0,
    members: new Map(),
  };
  SHARED_CLOCK_DRAINS.push(clockDrain);
  return clockDrain;
}

function releaseSharedClockDrainIfIdle(clockDrain) {
  if (clockDrain.active || clockDrain.drainingPass ||
      clockDrain.members.size > 0) {
    return;
  }
  resetSharedQueue(clockDrain);
  const index = SHARED_CLOCK_DRAINS.indexOf(clockDrain);
  if (index !== -1) SHARED_CLOCK_DRAINS.splice(index, 1);
}

function drainNextSharedClockSlice(clockDrain) {
  let remainingInCohort = sharedQueueLength(clockDrain);
  let groupsServiced = 0;
  let recordsScanned = 0;
  const passBudget = createInboundTurnBudget(
    clockDrain.source,
    MAX_SHARED_DRAIN_STEPS_PER_PASS,
    MAX_INBOUND_ELAPSED_MS_PER_TURN,
  );
  try {
    while (
      remainingInCohort > 0 &&
      clockDrain.members.size > 0 &&
      groupsServiced < MAX_SHARED_DRAIN_GROUPS_PER_PASS &&
      recordsScanned < MAX_SHARED_DRAIN_SCANNED_RECORDS_PER_PASS &&
      !passBudget.isExhausted()
    ) {
      remainingInCohort -= 1;
      recordsScanned += 1;
      const record = dequeueSharedClockRecord(clockDrain);
      if (!record || !record.active || record.group[TIMER_SLOT.INBOUND] !== record) {
        passBudget.consumeStep();
        continue;
      }
      record.active = false;
      clockDrain.members.delete(record.group);
      record.group[TIMER_SLOT.INBOUND] = null;
      const stepsBefore = passBudget.stepsDrained;
      record.onWake(passBudget);
      groupsServiced += 1;
      if (passBudget.stepsDrained === stepsBefore) {
        passBudget.consumeStep();
      }
    }
  } finally {
    passBudget.activePass = false;
  }
}

function runSharedClockDrainPass(clockDrain) {
  clockDrain.active = false;
  clockDrain.handle = null;
  clockDrain.drainingPass = true;
  try {
    drainNextSharedClockSlice(clockDrain);
  } finally {
    clockDrain.drainingPass = false;
    if (clockDrain.members.size === 0) {
      resetSharedQueue(clockDrain);
    }
  }
  ensureSharedClockTimerArmed(clockDrain);
  releaseSharedClockDrainIfIdle(clockDrain);
}

function ensureSharedClockTimerArmed(clockDrain) {
  if (clockDrain.active || clockDrain.drainingPass ||
      clockDrain.members.size === 0) {
    return;
  }
  clockDrain.active = true;
  try {
    const handle = clockDrain.source.setTimeout(() => {
      if (!clockDrain.active) return;
      runSharedClockDrainPass(clockDrain);
    }, 0);
    clockDrain.handle = handle;
    if (!clockDrain.active) clockDrain.source.clearTimeout(handle);
  } catch (error) {
    clockDrain.active = false;
    clockDrain.handle = null;
    throw error;
  }
}

function armSharedInboundDrainTimer(group, onWake) {
  const clockDrain = getSharedClockDrain(group.timers);
  const record = {
    group,
    source: group.timers,
    shared: true,
    active: true,
    onWake,
    clockDrain,
  };
  group[TIMER_SLOT.INBOUND] = record;
  clockDrain.members.set(group, record);
  clockDrain.queue.push(record);
  try {
    ensureSharedClockTimerArmed(clockDrain);
  } catch (error) {
    record.active = false;
    clockDrain.members.delete(group);
    if (group[TIMER_SLOT.INBOUND] === record) group[TIMER_SLOT.INBOUND] = null;
    releaseSharedClockDrainIfIdle(clockDrain);
    throw error;
  }
}

function cancelSharedInboundDrainTimer(group, record) {
  const {clockDrain} = record;
  let cleanupError = null;
  record.active = false;
  clockDrain.members.delete(group);
  if (group[TIMER_SLOT.INBOUND] === record) group[TIMER_SLOT.INBOUND] = null;
  if (clockDrain.members.size === 0 && clockDrain.active) {
    const {handle} = clockDrain;
    clockDrain.active = false;
    clockDrain.handle = null;
    resetSharedQueue(clockDrain);
    try {
      if (handle !== null) clockDrain.source.clearTimeout(handle);
    } catch (error) {
      cleanupError = error;
    }
  }
  releaseSharedClockDrainIfIdle(clockDrain);
  return cleanupError;
}

function armGroupTimer(group, slot, delayMs, onWake) {
  const record = {source: group.timers, handle: null, active: true};
  group[slot] = record;
  try {
    const handle = record.source.setTimeout(() => {
      if (group[slot] !== record || !record.active) return;
      record.active = false;
      group[slot] = null;
      onWake();
    }, delayMs);
    record.handle = handle;
    // A synchronous test scheduler can fire before it returns its handle.
    // Never leave its old handle alive or retire a successor's record.
    if (!record.active) record.source.clearTimeout(handle);
  } catch (error) {
    if (group[slot] === record) group[slot] = null;
    record.active = false;
    throw error;
  }
}

function cancelGroupTimer(group, slot) {
  const record = group[slot];
  if (record === null) return null;
  // Even a hostile clock's failed clear cannot leave an active callback
  // authorized on a closed group. Return the original Error for close custody.
  let cleanupError = null;
  try {
    if (record.handle !== null) record.source.clearTimeout(record.handle);
  } catch (error) {
    cleanupError = error;
  }
  record.active = false;
  if (group[slot] === record) group[slot] = null;
  return cleanupError;
}

function armOwnedInboundDrainTimer(group, delayMs, onWake) {
  if (group.inboundDrainTimer !== null) {
    throw new Error(ADMITTED_INBOUND_TIMER_ALREADY_OWNED);
  }
  if (Number(delayMs) > 0) {
    armGroupTimer(group, TIMER_SLOT.INBOUND, delayMs, onWake);
    return;
  }
  armSharedInboundDrainTimer(group, onWake);
}

function cancelOwnedInboundDrainTimer(group) {
  const record = group[TIMER_SLOT.INBOUND];
  const cleanupError = record?.shared === true ?
    cancelSharedInboundDrainTimer(group, record) :
    cancelGroupTimer(group, TIMER_SLOT.INBOUND);
  group.inboundDrainScheduled = false;
  return cleanupError;
}

function armOwnedRecoveryTimer(group, delayMs, onWake) {
  cancelGroupTimer(group, TIMER_SLOT.RECOVERY);
  armGroupTimer(group, TIMER_SLOT.RECOVERY, delayMs, onWake);
}

function cancelOwnedRecoveryTimer(group) {
  return cancelGroupTimer(group, TIMER_SLOT.RECOVERY);
}

function scheduleOwnedRecoveryTimer(group, delayMs, isNeeded, onWake, onThrow) {
  if (!isNeeded(group)) return;
  const dueAt = group.timers.now() + delayMs;
  const arm = () => {
    if (!isNeeded(group)) return;
    armOwnedRecoveryTimer(group, Math.max(0, dueAt - group.timers.now()), () => {
      if (isNeeded(group)) onWake(group);
    });
  };
  if (group.tail === null) {
    arm();
    return;
  }
  group.tail.then(arm, arm).catch((error) => onThrow(group, error));
}

function isRecoverableLiveGroup(group) {
  return !group.closed && group.reseedHold === null;
}

function selectRuntimeRecoveryOwner(groups, trigger, clock) {
  let matchingClock = null;
  let eligible = null;
  for (const group of groups.values()) {
    if (!isRecoverableLiveGroup(group)) continue;
    if (group[TIMER_SLOT.RECOVERY] !== null) return null;
    if (matchingClock === null && group.timers === clock) matchingClock = group;
    if (eligible === null) eligible = group;
  }
  if (matchingClock !== null) return matchingClock;
  return isRecoverableLiveGroup(trigger) ? trigger : eligible;
}

function rearmRuntimeRecoveryTimerIfIdle(groups, trigger, runtimeRecovery, schedule) {
  const owner = selectRuntimeRecoveryOwner(groups, trigger, runtimeRecovery.clock);
  if (owner === null) return;
  const remainingMs = runtimeRecovery.retryNotBefore - runtimeRecovery.clock.now();
  schedule(owner, Math.max(1, Math.ceil(remainingMs)));
}

function scheduleHeldGroupRecoveries(groups, recoveryRequiredHealth, delayOf, schedule) {
  for (const group of groups.values()) {
    if (isRecoverableLiveGroup(group) &&
        group.health === recoveryRequiredHealth &&
        group.pendingRuntimeResume === null &&
        group[TIMER_SLOT.RECOVERY] === null) {
      schedule(group, delayOf(group));
    }
  }
}

function cancelOwnedResumptionTimer(group) {
  cancelGroupTimer(group, TIMER_SLOT.RESUME);
}

function scheduleOwnedResumptionTimer(group, delayMs, isCurrent, onWake, onThrow) {
  const run = () => {
    cancelOwnedResumptionTimer(group);
    if (isCurrent()) onWake(group);
  };
  if (group.tail === null) {
    run();
    return;
  }
  const arm = () => {
    if (!isCurrent() || group.runtimeResumeTimer !== null) return;
    armGroupTimer(group, TIMER_SLOT.RESUME, delayMs, run);
  };
  group.tail.then(arm, arm).catch((error) => onThrow(group, error));
}

export {
  armOwnedInboundDrainTimer,
  armOwnedRecoveryTimer,
  cancelOwnedInboundDrainTimer,
  cancelOwnedRecoveryTimer,
  cancelOwnedResumptionTimer,
  createGroupInboundDrainBudget,
  rearmRuntimeRecoveryTimerIfIdle,
  scheduleHeldGroupRecoveries,
  scheduleOwnedRecoveryTimer,
  scheduleOwnedResumptionTimer,
  yieldInboundMacrotask,
};
