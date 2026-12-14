/**
 * Priority-queue tier selection and starvation-free fairness helpers for
 * ServiceResponseWriter (CRITICAL > READINESS > BACKGROUND).
 */

import {
  OUTBOUND_DELIVERY_PRIORITY as PRIO,
  TRANSPORT_NUM,
} from '../constants/transport.js';

const {ZERO, ONE} = TRANSPORT_NUM;
const PRIORITY_TIER_ORDER = Object.freeze([PRIO.CRITICAL, PRIO.READINESS, PRIO.BACKGROUND]);

function createPriorityQueues() {
  return {[PRIO.CRITICAL]: [], [PRIO.READINESS]: [], [PRIO.BACKGROUND]: []};
}

function clearPriorityQueues(state) {
  for (const tier of PRIORITY_TIER_ORDER) state.queues[tier].length = ZERO;
  state.queuedCount = ZERO;
  state.consecutiveCriticalWrites = ZERO;
  state.consecutiveElevatedWrites = ZERO;
}

function normalizeResponsePriority(options) {
  const priority = options?.deliveryPriority;
  if (priority === PRIO.CRITICAL) return PRIO.CRITICAL;
  if (priority === PRIO.READINESS) return PRIO.READINESS;
  return PRIO.BACKGROUND;
}

function isElevatedResponsePriority(priority) {
  return priority === PRIO.CRITICAL || priority === PRIO.READINESS;
}

function selectFairnessOverrideTier(state, burst, canWriteBackground) {
  const {queues, consecutiveCriticalWrites, consecutiveElevatedWrites} = state;
  const hasCritical = queues[PRIO.CRITICAL].length > ZERO;
  const hasReadiness = queues[PRIO.READINESS].length > ZERO;
  const hasBackground = canWriteBackground && queues[PRIO.BACKGROUND].length > ZERO;
  if (hasReadiness && hasCritical && consecutiveCriticalWrites >= burst) return PRIO.READINESS;
  if (hasBackground && (hasCritical || hasReadiness) && consecutiveElevatedWrites >= burst) {
    return PRIO.BACKGROUND;
  }
  return null;
}

function selectNextPriorityTier(state, priorityFairnessBurst, canWriteBackground = true) {
  const override = selectFairnessOverrideTier(state, priorityFairnessBurst, canWriteBackground);
  if (override !== null) return override;
  for (const tier of PRIORITY_TIER_ORDER) {
    if ((canWriteBackground || tier !== PRIO.BACKGROUND) && state.queues[tier].length > ZERO) {
      return tier;
    }
  }
  return state.queues[PRIO.BACKGROUND].length > ZERO ? PRIO.BACKGROUND : null;
}

function peekNextQueuedFrame(state, priorityFairnessBurst, canWriteBackground = true) {
  const tier = selectNextPriorityTier(state, priorityFairnessBurst, canWriteBackground);
  return tier === null ? null : state.queues[tier][ZERO];
}

function updatePriorityFairnessCounter(state, tier) {
  const hasReadiness = state.queues[PRIO.READINESS].length > ZERO;
  const hasBackground = state.queues[PRIO.BACKGROUND].length > ZERO;
  state.consecutiveCriticalWrites = tier === PRIO.CRITICAL ?
    (hasReadiness || hasBackground ? state.consecutiveCriticalWrites + ONE :
      state.consecutiveCriticalWrites) : ZERO;
  state.consecutiveElevatedWrites = tier === PRIO.BACKGROUND ? ZERO :
    (hasBackground ? state.consecutiveElevatedWrites + ONE : state.consecutiveElevatedWrites);
}

export {
  clearPriorityQueues,
  createPriorityQueues,
  isElevatedResponsePriority,
  normalizeResponsePriority,
  peekNextQueuedFrame,
  selectNextPriorityTier,
  updatePriorityFairnessCounter,
};
