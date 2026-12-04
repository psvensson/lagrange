// Public entry: LEADER_PLACEMENT_STABILITY_CONFIG, SYSTEM_HANDOFF_DISPOSITION,
//   createLeaderPlacementCureHistory, countSystemLeadersByHost,
//   computeSystemTargetMaxPerHost, isNodePressureCongested,
//   isNodeTransportDegraded, isTargetInBounceCooldown,
//   observeLeaderTenureBounce, readLastDispatchAtMs,
//   recordLeaderHandoffDispatch, recordObservedSystemPartitionLeaders,
//   selectSystemTableHandoffCandidate.
// Required collaborators: decodeResourceSample, STATE, normalizeWindowConfig.
// Durable authority / commit point: none - pure health-aware selection and
//   in-memory hysteresis layered over committed partition/service/node rows.
// Permitted post-commit work: in-memory handoff history and cooldown tracking.
// Recovery / wake entry: coordinator custody retains handoffHistory across
//   individual partition stepdowns so bounce-back backoff survives failover.
// Representative production tests:
//   test/rebalancer/leader-placement-cure-stability.test.js,
//   test/rebalancer/user-table-leader-placement-cure.test.js.
import {decodeResourceSample} from '../diagnostics/placement-resource-sample.js';
import {STATE} from '../constants/states.js';
import {normalizeWindowConfig} from './replica-placement-adaptive-budget.js';

const CANONICAL_WINDOW_CONFIG = normalizeWindowConfig();

const STABILITY_NUM = Object.freeze({
  ZERO: 0,
  ONE: 1,
  TWO: 2,
});

const STABILITY_STR = Object.freeze({
  OBJECT: 'object',
  PAIR_KEY_SEPARATOR: '|',
  TELEMETRY_SAMPLED_AT_COLUMN: 'telemetry_sampled_at',
});

const LEADER_PLACEMENT_STABILITY_CONFIG = Object.freeze({
  MIN_BALANCE_IMBALANCE_GAP: 2,
  TRANSPORT_UNSTABLE_COOLDOWN_MS: 15_000,
  LEADER_DEPARTURE_COOLDOWN_MS: 15_000,
  BOUNCE_DETECTION_WINDOW_MS: 60_000,
  BOUNCE_BASE_COOLDOWN_MS: 15_000,
  BOUNCE_MAX_COOLDOWN_MS: 120_000,
  HOST_INSTABILITY_WINDOW_MS: 30_000,
  HOST_INSTABILITY_THRESHOLD: 2,
  HOST_INSTABILITY_BASE_COOLDOWN_MS: 30_000,
  HOST_INSTABILITY_MAX_COOLDOWN_MS: 120_000,
  MAX_PRESSURE_SAMPLE_AGE_MS: CANONICAL_WINDOW_CONFIG.maxSampleAgeMs,
});

const SYSTEM_HANDOFF_DISPOSITION = Object.freeze({
  RETAINED: 'retained',
  COOLDOWN_SUPPRESSED: 'cooldown_suppressed',
  NO_TARGET: 'no_target',
  DISPATCH: 'dispatch',
});

const PRESSURE_THRESHOLDS = CANONICAL_WINDOW_CONFIG.thresholds;

function createLeaderPlacementCureHistory() {
  return {
    dispatchesByPartition: new Map(),
    hostInstabilityByNode: new Map(),
    lastObservedLeaderByPartition: new Map(),
    partitionTargetCooldowns: new Map(),
  };
}

function makePartitionTargetKey(partitionId, targetNodeId) {
  return `${partitionId}${STABILITY_STR.PAIR_KEY_SEPARATOR}${targetNodeId}`;
}

function readLastDispatchAtMs(history, partitionId, localLastDispatchAtMs) {
  const persisted = history?.dispatchesByPartition?.get(partitionId)?.lastDispatchAtMs;
  const hasLocal = Number.isFinite(localLastDispatchAtMs);
  const hasPersisted = Number.isFinite(persisted);
  if (hasLocal && hasPersisted) {
    return Math.max(localLastDispatchAtMs, persisted);
  }
  return hasPersisted ? persisted : (hasLocal ? localLastDispatchAtMs : null);
}

function recordLeaderHandoffDispatch(history, {partitionId, targetNodeId, term, nowMs}) {
  if (!history || !partitionId) return;
  history.dispatchesByPartition.set(partitionId, {
    lastDispatchAtMs: Number.isFinite(nowMs) ? nowMs : null,
    lastDispatchTerm: Number.isFinite(term) ? term : null,
    lastTargetNodeId: targetNodeId || null,
  });
}

function pruneExpiredHostEvents(events, nowMs) {
  const cutoff = nowMs - LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_WINDOW_MS;
  for (const [eventPartitionId, eventAtMs] of events.entries()) {
    if (eventAtMs < cutoff) {
      events.delete(eventPartitionId);
    }
  }
}

function recordHostInstabilityEvent(history, targetNodeId, partitionId, nowMs) {
  if (!history || !targetNodeId || !partitionId || !Number.isFinite(nowMs)) return;
  let entry = history.hostInstabilityByNode.get(targetNodeId);
  if (!entry) {
    entry = {
      cooldownUntilMs: STABILITY_NUM.ZERO,
      escalationCount: STABILITY_NUM.ZERO,
      events: new Map(),
    };
    history.hostInstabilityByNode.set(targetNodeId, entry);
  }
  pruneExpiredHostEvents(entry.events, nowMs);
  entry.events.set(partitionId, nowMs);
  if (entry.events.size < LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_THRESHOLD) {
    return;
  }
  const hostCooldownCap = LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_MAX_COOLDOWN_MS;
  if (entry.cooldownUntilMs <= nowMs) {
    const previousExpired = entry.cooldownUntilMs <= nowMs - hostCooldownCap;
    entry.escalationCount = previousExpired ?
      STABILITY_NUM.ONE :
      entry.escalationCount + STABILITY_NUM.ONE;
  }
  const exponent = Math.max(STABILITY_NUM.ZERO, entry.escalationCount - STABILITY_NUM.ONE);
  const cooldownMs = Math.min(
    hostCooldownCap,
    LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_BASE_COOLDOWN_MS *
      (STABILITY_NUM.TWO ** exponent),
  );
  entry.cooldownUntilMs = Math.max(entry.cooldownUntilMs, nowMs + cooldownMs);
}

function setPartitionTargetCooldown(history, partitionId, targetNodeId, cooldownMs, nowMs) {
  if (!history || !partitionId || !targetNodeId || !Number.isFinite(nowMs)) return null;
  const key = makePartitionTargetKey(partitionId, targetNodeId);
  const existing = history.partitionTargetCooldowns.get(key);
  const prevUntil = existing ? existing.cooldownUntilMs : STABILITY_NUM.ZERO;
  const prevBounceCount = existing ? existing.bounceCount : STABILITY_NUM.ZERO;
  const prevLastBounceAtMs = existing ? existing.lastBounceAtMs : null;
  const nextEntry = {
    bounceCount: prevBounceCount,
    cooldownUntilMs: Math.max(prevUntil, nowMs + cooldownMs),
    lastBounceAtMs: prevLastBounceAtMs,
  };
  history.partitionTargetCooldowns.set(key, nextEntry);
  return nextEntry;
}

function isEligibleBounceRecord(record, currentTerm, nowMs) {
  if (
    !record?.lastTargetNodeId ||
    !Number.isFinite(record.lastDispatchTerm) ||
    !Number.isFinite(record.lastDispatchAtMs)
  ) {
    return false;
  }
  const elapsedMs = nowMs - record.lastDispatchAtMs;
  return currentTerm > record.lastDispatchTerm &&
    elapsedMs >= STABILITY_NUM.ZERO &&
    elapsedMs <= LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_DETECTION_WINDOW_MS;
}

function computeNextBounceEntry(existing, nowMs) {
  const maxCooldown = LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_MAX_COOLDOWN_MS;
  const resetCount = !existing ||
    !Number.isFinite(existing.lastBounceAtMs) ||
    (nowMs - existing.lastBounceAtMs) > maxCooldown;
  const bounceCount = resetCount ? STABILITY_NUM.ONE : existing.bounceCount + STABILITY_NUM.ONE;
  const cooldownMs = Math.min(
    maxCooldown,
    LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_BASE_COOLDOWN_MS *
      (STABILITY_NUM.TWO ** (bounceCount - STABILITY_NUM.ONE)),
  );
  const prevUntil = existing ? existing.cooldownUntilMs : STABILITY_NUM.ZERO;
  return {
    bounceCount,
    cooldownMs,
    cooldownUntilMs: Math.max(prevUntil, nowMs + cooldownMs),
    lastBounceAtMs: nowMs,
  };
}

function observeLeaderTenureBounce(history, {partitionId, currentTerm, nowMs}) {
  if (!history || !partitionId || !Number.isFinite(currentTerm) || !Number.isFinite(nowMs)) {
    return null;
  }
  const record = history.dispatchesByPartition.get(partitionId);
  if (!isEligibleBounceRecord(record, currentTerm, nowMs)) {
    return null;
  }
  const bouncedFromNodeId = record.lastTargetNodeId;
  record.lastTargetNodeId = null;
  record.lastDispatchTerm = null;
  const key = makePartitionTargetKey(partitionId, bouncedFromNodeId);
  const next = computeNextBounceEntry(history.partitionTargetCooldowns.get(key), nowMs);
  history.partitionTargetCooldowns.set(key, {
    bounceCount: next.bounceCount,
    cooldownUntilMs: next.cooldownUntilMs,
    lastBounceAtMs: next.lastBounceAtMs,
  });
  recordHostInstabilityEvent(history, bouncedFromNodeId, partitionId, nowMs);
  return Object.freeze({
    bounceCount: next.bounceCount,
    bouncedFromNodeId,
    cooldownMs: next.cooldownMs,
  });
}

function countObservedLeaders(settledPartitions) {
  const counts = new Map();
  for (const entry of settledPartitions) {
    if (entry?.leaderNodeId) {
      counts.set(
        entry.leaderNodeId,
        (counts.get(entry.leaderNodeId) || STABILITY_NUM.ZERO) + STABILITY_NUM.ONE,
      );
    }
  }
  return counts;
}

function recordPartitionLeaderObservation(
  history,
  entry,
  {countsAfter, selfNodeId, targetMaxPerHost, nowMs},
) {
  if (!entry?.partitionId || !entry.leaderNodeId) return;
  const previousLeader = history.lastObservedLeaderByPartition.get(entry.partitionId);
  history.lastObservedLeaderByPartition.set(entry.partitionId, entry.leaderNodeId);
  if (
    !previousLeader ||
    previousLeader === entry.leaderNodeId ||
    entry.leaderNodeId !== selfNodeId
  ) {
    return;
  }
  setPartitionTargetCooldown(
    history,
    entry.partitionId,
    previousLeader,
    LEADER_PLACEMENT_STABILITY_CONFIG.LEADER_DEPARTURE_COOLDOWN_MS,
    nowMs,
  );
  const prevCountAfter = countsAfter.get(previousLeader) || STABILITY_NUM.ZERO;
  if (Number.isFinite(targetMaxPerHost) && prevCountAfter < targetMaxPerHost) {
    recordHostInstabilityEvent(history, previousLeader, entry.partitionId, nowMs);
  }
}

function recordObservedSystemPartitionLeaders(
  history,
  {settledPartitions, selfNodeId, targetMaxPerHost, nowMs},
) {
  if (!history || !Array.isArray(settledPartitions) || !selfNodeId || !Number.isFinite(nowMs)) {
    return;
  }
  const context = {
    countsAfter: countObservedLeaders(settledPartitions),
    nowMs,
    selfNodeId,
    targetMaxPerHost,
  };
  for (const entry of settledPartitions) {
    recordPartitionLeaderObservation(history, entry, context);
  }
}

function isTargetInBounceCooldown(history, partitionId, targetNodeId, nowMs) {
  if (!history || !targetNodeId || !Number.isFinite(nowMs)) return false;
  const hostEntry = history.hostInstabilityByNode.get(targetNodeId);
  if (hostEntry && hostEntry.cooldownUntilMs > nowMs) return true;
  if (!partitionId) return false;
  const pairEntry = history.partitionTargetCooldowns.get(
    makePartitionTargetKey(partitionId, targetNodeId),
  );
  return Boolean(pairEntry && pairEntry.cooldownUntilMs > nowMs);
}

function hasRecentUnrecoveredAckTimeout(connection, nowMs) {
  if (!Number.isFinite(connection.lastAckTimeoutAt) || !Number.isFinite(nowMs)) {
    return false;
  }
  const ageMs = nowMs - connection.lastAckTimeoutAt;
  if (
    ageMs < STABILITY_NUM.ZERO ||
    ageMs >= LEADER_PLACEMENT_STABILITY_CONFIG.TRANSPORT_UNSTABLE_COOLDOWN_MS
  ) {
    return false;
  }
  return !(
    Number.isFinite(connection.lastAckAt) &&
    connection.lastAckAt > connection.lastAckTimeoutAt
  );
}

function isNodeTransportDegraded(messageRouter, nodeId, nowMs) {
  const connection = messageRouter?.nodeConnections?.get?.(nodeId);
  if (!connection) return false;
  if (connection.state && connection.state !== STATE.CONNECTED) return true;
  if (
    Number.isFinite(connection.ackTimeoutStreak) &&
    connection.ackTimeoutStreak > STABILITY_NUM.ZERO
  ) {
    return true;
  }
  if (Number.isFinite(connection.missedPings) && connection.missedPings > STABILITY_NUM.ZERO) {
    return true;
  }
  return hasRecentUnrecoveredAckTimeout(connection, nowMs);
}

function hasFreshPressureSample(nodeRow, nowMs) {
  if (!nodeRow || typeof nodeRow !== STABILITY_STR.OBJECT || !Number.isFinite(nowMs)) {
    return false;
  }
  const sampledAtMs = Number(nodeRow[STABILITY_STR.TELEMETRY_SAMPLED_AT_COLUMN]);
  return Number.isFinite(sampledAtMs) &&
    sampledAtMs <= nowMs &&
    (nowMs - sampledAtMs) <= LEADER_PLACEMENT_STABILITY_CONFIG.MAX_PRESSURE_SAMPLE_AGE_MS;
}

function isNodePressureCongested(nodeRow, nowMs) {
  if (!hasFreshPressureSample(nodeRow, nowMs)) {
    return false;
  }
  const sample = decodeResourceSample(nodeRow);
  const eld = sample.eventLoopDelayMs;
  if (eld !== null && eld >= PRESSURE_THRESHOLDS.congestionEventLoopDelayMs) {
    return true;
  }
  const hasElevatedDelay = eld === null || eld > PRESSURE_THRESHOLDS.healthyEventLoopDelayMs;
  if (!hasElevatedDelay) {
    return false;
  }
  return (sample.eventLoopUtilizationPercent !== null &&
    sample.eventLoopUtilizationPercent >= PRESSURE_THRESHOLDS.congestionEluPercent) ||
    (sample.mainThreadCpuPercent !== null &&
      sample.mainThreadCpuPercent >= PRESSURE_THRESHOLDS.congestionMainThreadCpuPercent);
}

function countSystemLeadersByHost(
  settledPartitions,
  selfPartitionId,
  selfNodeId,
  metaAnchorPartitionId,
) {
  const counts = new Map();
  let sawSelf = false;
  for (const entry of settledPartitions) {
    const isOwn = entry.partitionId === selfPartitionId;
    if (isOwn) sawSelf = true;
    const leaderNodeId = isOwn ? selfNodeId : entry.leaderNodeId;
    if (leaderNodeId) {
      counts.set(
        leaderNodeId,
        (counts.get(leaderNodeId) || STABILITY_NUM.ZERO) + STABILITY_NUM.ONE,
      );
    }
  }
  if (!sawSelf && selfPartitionId !== metaAnchorPartitionId && selfNodeId) {
    counts.set(selfNodeId, (counts.get(selfNodeId) || STABILITY_NUM.ZERO) + STABILITY_NUM.ONE);
  }
  return counts;
}

function computeSystemTargetMaxPerHost(partitionCount, hostCount) {
  return Math.ceil(partitionCount / Math.max(STABILITY_NUM.ONE, hostCount));
}

function preferredSystemHostForPartition(
  sortedSystemPartitionIds,
  ownActiveVoterHosts,
  partitionId,
) {
  const cohortIndex = sortedSystemPartitionIds.indexOf(partitionId);
  if (cohortIndex < STABILITY_NUM.ZERO || ownActiveVoterHosts.length === STABILITY_NUM.ZERO) {
    return null;
  }
  return ownActiveVoterHosts[cohortIndex % ownActiveVoterHosts.length];
}

function isPartitionAnchoredOnSelf({
  evidence,
  cohort,
  targetMaxPerHost,
}) {
  const preferredOnSelf = [];
  const otherOnSelf = [];
  const seenSelf = new Set();
  for (const entry of evidence.settledPartitions) {
    const isOwn = entry.partitionId === evidence.partitionId;
    const leaderNodeId = isOwn ? evidence.nodeId : entry.leaderNodeId;
    if (leaderNodeId !== evidence.nodeId || seenSelf.has(entry.partitionId)) continue;
    seenSelf.add(entry.partitionId);
    const preferred = preferredSystemHostForPartition(
      cohort.sortedSystemPartitionIds,
      cohort.ownActiveVoterHosts,
      entry.partitionId,
    );
    (preferred === evidence.nodeId ? preferredOnSelf : otherOnSelf).push(entry.partitionId);
  }
  if (!seenSelf.has(evidence.partitionId)) {
    const preferred = preferredSystemHostForPartition(
      cohort.sortedSystemPartitionIds,
      cohort.ownActiveVoterHosts,
      evidence.partitionId,
    );
    (preferred === evidence.nodeId ? preferredOnSelf : otherOnSelf).push(evidence.partitionId);
  }
  preferredOnSelf.sort();
  otherOnSelf.sort();
  const anchored = [...preferredOnSelf, ...otherOnSelf].slice(STABILITY_NUM.ZERO, targetMaxPerHost);
  return anchored.includes(evidence.partitionId);
}

function isUnderTargetHost(leaderCountsByHost, ownLeaderCount, targetMaxPerHost, nodeId) {
  const targetCount = leaderCountsByHost.get(nodeId) || STABILITY_NUM.ZERO;
  return targetCount < targetMaxPerHost &&
    (ownLeaderCount - targetCount) >= LEADER_PLACEMENT_STABILITY_CONFIG.MIN_BALANCE_IMBALANCE_GAP;
}

function selectSystemTableHandoffCandidate({
  evidence,
  cohort,
  eligibleHandoffFollowers,
  leaderCountsByHost,
  targetMaxPerHost,
  history,
}) {
  const ownLeaderCount = leaderCountsByHost.get(evidence.nodeId) || STABILITY_NUM.ZERO;
  if (
    ownLeaderCount <= targetMaxPerHost ||
    isPartitionAnchoredOnSelf({cohort, evidence, targetMaxPerHost})
  ) {
    return Object.freeze({disposition: SYSTEM_HANDOFF_DISPOSITION.RETAINED, target: null});
  }
  const underTarget = eligibleHandoffFollowers.filter((follower) =>
    isUnderTargetHost(leaderCountsByHost, ownLeaderCount, targetMaxPerHost, follower.nodeId),
  );
  if (underTarget.length === STABILITY_NUM.ZERO) {
    const hasCooldownBlockedTarget = cohort.ownVoterFollowers.some((follower) =>
      isUnderTargetHost(leaderCountsByHost, ownLeaderCount, targetMaxPerHost, follower.nodeId) &&
      isTargetInBounceCooldown(history, evidence.partitionId, follower.nodeId, evidence.nowMs),
    );
    return Object.freeze({
      disposition: hasCooldownBlockedTarget ?
        SYSTEM_HANDOFF_DISPOSITION.COOLDOWN_SUPPRESSED :
        SYSTEM_HANDOFF_DISPOSITION.NO_TARGET,
      target: null,
    });
  }
  const preferredHost = preferredSystemHostForPartition(
    cohort.sortedSystemPartitionIds,
    cohort.ownActiveVoterHosts,
    evidence.partitionId,
  );
  const preferredTarget = underTarget.find((follower) => follower.nodeId === preferredHost);
  if (preferredTarget) {
    return Object.freeze({
      disposition: SYSTEM_HANDOFF_DISPOSITION.DISPATCH,
      target: Object.freeze({
        nodeId: preferredTarget.nodeId,
        replicaId: preferredTarget.replicaId,
      }),
    });
  }
  const ranked = [...underTarget].sort((left, right) => {
    const leftCount = leaderCountsByHost.get(left.nodeId) || STABILITY_NUM.ZERO;
    const rightCount = leaderCountsByHost.get(right.nodeId) || STABILITY_NUM.ZERO;
    return leftCount !== rightCount ?
      leftCount - rightCount :
      left.nodeId.localeCompare(right.nodeId);
  });
  const best = ranked[STABILITY_NUM.ZERO];
  return Object.freeze({
    disposition: SYSTEM_HANDOFF_DISPOSITION.DISPATCH,
    target: Object.freeze({nodeId: best.nodeId, replicaId: best.replicaId}),
  });
}

export {
  LEADER_PLACEMENT_STABILITY_CONFIG,
  SYSTEM_HANDOFF_DISPOSITION,
  computeSystemTargetMaxPerHost,
  countSystemLeadersByHost,
  createLeaderPlacementCureHistory,
  isNodePressureCongested,
  isNodeTransportDegraded,
  isTargetInBounceCooldown,
  observeLeaderTenureBounce,
  readLastDispatchAtMs,
  recordLeaderHandoffDispatch,
  recordObservedSystemPartitionLeaders,
  selectSystemTableHandoffCandidate,
};
