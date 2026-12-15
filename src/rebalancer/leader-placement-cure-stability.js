// Public entry: LEADER_PLACEMENT_STABILITY_CONFIG, SYSTEM_HANDOFF_DISPOSITION,
//   createLeaderPlacementCureHistory, countSystemLeadersByHost,
//   computeSystemTargetMaxPerHost, isNodePressureCongested,
//   isNodeTransportDegraded, isPartitionElectiveHandoffTransportCongested,
//   isTargetInBounceCooldown, observeLeaderTenureBounce,
//   pruneExpiredLeaderPlacementHistory, readLastDispatchAtMs,
//   recordLeaderHandoffDispatch, recordObservedSystemPartitionLeaders,
//   selectSystemTableHandoffCandidate.
// Required collaborators: decodeResourceSample, STATE, normalizeWindowConfig.
// Durable authority / commit point: none - pure health-aware selection and
//   bounded in-memory hysteresis layered over committed partition/service/node rows.
// Permitted post-commit work: bounded in-memory handoff history and cooldowns.
// Recovery / wake entry: coordinator custody retains handoffHistory across
//   individual partition stepdowns; cluster-wide census observations propagate
//   host instability across nodes without extra RPCs.
// Representative production tests:
//   test/rebalancer/leader-placement-cure-stability.test.js,
//   test/rebalancer/user-table-leader-placement-cure.test.js.
import {decodeResourceSample} from '../diagnostics/placement-resource-sample.js';
import {STATE} from '../constants/states.js';
import {TRANSPORT_DEFAULT} from '../constants/transport.js';
import {normalizeWindowConfig} from './replica-placement-adaptive-budget.js';

const CANONICAL_WINDOW_CONFIG = normalizeWindowConfig();
const ZERO = 0;
const ONE = 1;
const TWO = 2;
const PAIR_KEY_SEPARATOR = '|';
const OBJECT_TYPE = 'object';
const EMPTY_STRING = '';
const TELEMETRY_SAMPLED_AT_COLUMN = 'telemetry_sampled_at';

const LEADER_PLACEMENT_STABILITY_CONFIG = Object.freeze({
  MIN_BALANCE_IMBALANCE_GAP: 2,
  TRANSPORT_UNSTABLE_COOLDOWN_MS: 15_000,
  LEADER_DEPARTURE_COOLDOWN_MS: 15_000,
  PENDING_HANDOFF_RESERVATION_MS: 15_000,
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
  TRANSPORT_CONGESTED: 'transport_congested',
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
  return `${partitionId}${PAIR_KEY_SEPARATOR}${targetNodeId}`;
}

function computeEscalatedCooldownMs(count, baseMs, maxMs) {
  return Math.min(maxMs, baseMs * (TWO ** Math.max(ZERO, count - ONE)));
}

function pruneExpiredHostEvents(events, nowMs) {
  const cutoff = nowMs - LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_WINDOW_MS;
  for (const [eventPartitionId, eventAtMs] of events.entries()) {
    if (eventAtMs < cutoff) events.delete(eventPartitionId);
  }
}

function pruneExpiredDispatches(dispatchesByPartition, nowMs) {
  const dispatchExpiry = nowMs - LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_DETECTION_WINDOW_MS;
  for (const [partitionId, record] of dispatchesByPartition.entries()) {
    if (!Number.isFinite(record.lastDispatchAtMs) || record.lastDispatchAtMs < dispatchExpiry) {
      dispatchesByPartition.delete(partitionId);
    }
  }
}

function pruneExpiredCooldowns(partitionTargetCooldowns, nowMs) {
  const bounceMax = LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_MAX_COOLDOWN_MS;
  for (const [key, entry] of partitionTargetCooldowns.entries()) {
    const bounceExpired = !Number.isFinite(entry.lastBounceAtMs) ||
      (nowMs - entry.lastBounceAtMs) > bounceMax;
    if (entry.cooldownUntilMs <= nowMs && bounceExpired) {
      partitionTargetCooldowns.delete(key);
    }
  }
}

function pruneExpiredHostInstability(hostInstabilityByNode, nowMs) {
  const hostCutoff = nowMs - LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_MAX_COOLDOWN_MS;
  for (const [nodeId, entry] of hostInstabilityByNode.entries()) {
    pruneExpiredHostEvents(entry.events, nowMs);
    if (entry.events.size === ZERO && entry.cooldownUntilMs <= hostCutoff) {
      hostInstabilityByNode.delete(nodeId);
    }
  }
}

function pruneExpiredLeaderPlacementHistory(history, nowMs, activePartitionIds = null) {
  if (!history || !Number.isFinite(nowMs)) return;
  pruneExpiredDispatches(history.dispatchesByPartition, nowMs);
  pruneExpiredCooldowns(history.partitionTargetCooldowns, nowMs);
  pruneExpiredHostInstability(history.hostInstabilityByNode, nowMs);
  if (!(activePartitionIds instanceof Set)) return;
  for (const partitionId of history.lastObservedLeaderByPartition.keys()) {
    if (!activePartitionIds.has(partitionId)) {
      history.lastObservedLeaderByPartition.delete(partitionId);
    }
  }
}

function readLastDispatchAtMs(history, partitionId, localLastDispatchAtMs) {
  const persisted = history?.dispatchesByPartition?.get(partitionId)?.lastDispatchAtMs;
  const hasLocal = Number.isFinite(localLastDispatchAtMs);
  const hasPersisted = Number.isFinite(persisted);
  if (hasLocal && hasPersisted) return Math.max(localLastDispatchAtMs, persisted);
  return hasPersisted ? persisted : (hasLocal ? localLastDispatchAtMs : null);
}

function recordLeaderHandoffDispatch(history, {partitionId, targetNodeId, term, nowMs}) {
  if (!history || !partitionId) return;
  pruneExpiredLeaderPlacementHistory(history, nowMs);
  history.dispatchesByPartition.set(partitionId, {
    lastDispatchAtMs: Number.isFinite(nowMs) ? nowMs : null,
    lastDispatchTerm: Number.isFinite(term) ? term : null,
    lastTargetNodeId: targetNodeId || null,
  });
}

function recordHostInstabilityEvent(history, targetNodeId, partitionId, nowMs) {
  if (!history || !targetNodeId || !partitionId || !Number.isFinite(nowMs)) return;
  let entry = history.hostInstabilityByNode.get(targetNodeId);
  if (!entry) {
    entry = {cooldownUntilMs: ZERO, escalationCount: ZERO, events: new Map()};
    history.hostInstabilityByNode.set(targetNodeId, entry);
  }
  pruneExpiredHostEvents(entry.events, nowMs);
  entry.events.set(partitionId, nowMs);
  if (entry.events.size < LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_THRESHOLD) return;
  const hostCap = LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_MAX_COOLDOWN_MS;
  if (entry.cooldownUntilMs <= nowMs) {
    entry.escalationCount = entry.cooldownUntilMs <= nowMs - hostCap ?
      ONE :
      entry.escalationCount + ONE;
  }
  const cooldownMs = computeEscalatedCooldownMs(
    entry.escalationCount,
    LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_BASE_COOLDOWN_MS,
    hostCap,
  );
  entry.cooldownUntilMs = Math.max(entry.cooldownUntilMs, nowMs + cooldownMs);
}

function setPartitionTargetCooldown(history, partitionId, targetNodeId, cooldownMs, nowMs) {
  if (!history || !partitionId || !targetNodeId || !Number.isFinite(nowMs)) return null;
  const key = makePartitionTargetKey(partitionId, targetNodeId);
  const existing = history.partitionTargetCooldowns.get(key);
  const nextEntry = {
    bounceCount: existing ? existing.bounceCount : ZERO,
    cooldownUntilMs: Math.max(existing ? existing.cooldownUntilMs : ZERO, nowMs + cooldownMs),
    lastBounceAtMs: existing ? existing.lastBounceAtMs : null,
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
    elapsedMs >= ZERO &&
    elapsedMs <= LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_DETECTION_WINDOW_MS;
}

function observeLeaderTenureBounce(history, {partitionId, currentTerm, nowMs}) {
  if (!history || !partitionId || !Number.isFinite(currentTerm) || !Number.isFinite(nowMs)) {
    return null;
  }
  pruneExpiredLeaderPlacementHistory(history, nowMs);
  const record = history.dispatchesByPartition.get(partitionId);
  if (!isEligibleBounceRecord(record, currentTerm, nowMs)) return null;
  const bouncedFromNodeId = record.lastTargetNodeId;
  record.lastTargetNodeId = null;
  record.lastDispatchTerm = null;
  const key = makePartitionTargetKey(partitionId, bouncedFromNodeId);
  const existing = history.partitionTargetCooldowns.get(key);
  const maxCooldown = LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_MAX_COOLDOWN_MS;
  const resetCount = !existing || !Number.isFinite(existing.lastBounceAtMs) ||
    (nowMs - existing.lastBounceAtMs) > maxCooldown;
  const bounceCount = resetCount ? ONE : existing.bounceCount + ONE;
  const cooldownMs = computeEscalatedCooldownMs(
    bounceCount,
    LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_BASE_COOLDOWN_MS,
    maxCooldown,
  );
  history.partitionTargetCooldowns.set(key, {
    bounceCount,
    cooldownUntilMs: Math.max(existing ? existing.cooldownUntilMs : ZERO, nowMs + cooldownMs),
    lastBounceAtMs: nowMs,
  });
  recordHostInstabilityEvent(history, bouncedFromNodeId, partitionId, nowMs);
  return Object.freeze({bounceCount, bouncedFromNodeId, cooldownMs});
}

function recordPartitionLeaderObservation(
  history, entry, {countsAfter, selfNodeId, targetMaxPerHost, nowMs},
) {
  if (!entry?.partitionId || !entry.leaderNodeId) return;
  const previousLeader = history.lastObservedLeaderByPartition.get(entry.partitionId);
  history.lastObservedLeaderByPartition.set(entry.partitionId, entry.leaderNodeId);
  if (!previousLeader || previousLeader === entry.leaderNodeId) return;
  if (entry.leaderNodeId === selfNodeId) {
    setPartitionTargetCooldown(
      history, entry.partitionId, previousLeader,
      LEADER_PLACEMENT_STABILITY_CONFIG.LEADER_DEPARTURE_COOLDOWN_MS, nowMs,
    );
  }
  const prevCountAfter = countsAfter.get(previousLeader) || ZERO;
  if (Number.isFinite(targetMaxPerHost) && prevCountAfter < targetMaxPerHost) {
    recordHostInstabilityEvent(history, previousLeader, entry.partitionId, nowMs);
  }
}

function recordObservedSystemPartitionLeaders(
  history, {settledPartitions, selfNodeId, targetMaxPerHost, nowMs},
) {
  if (!history || !Array.isArray(settledPartitions) || !selfNodeId || !Number.isFinite(nowMs)) {
    return;
  }
  const countsAfter = new Map();
  const activePartitionIds = new Set();
  for (const entry of settledPartitions) {
    if (entry?.partitionId) activePartitionIds.add(entry.partitionId);
    if (entry?.leaderNodeId) {
      countsAfter.set(entry.leaderNodeId, (countsAfter.get(entry.leaderNodeId) || ZERO) + ONE);
    }
  }
  pruneExpiredLeaderPlacementHistory(history, nowMs, activePartitionIds);
  const context = {countsAfter, nowMs, selfNodeId, targetMaxPerHost};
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
  if (!Number.isFinite(connection.lastAckTimeoutAt) || !Number.isFinite(nowMs)) return false;
  const ageMs = nowMs - connection.lastAckTimeoutAt;
  if (ageMs < ZERO || ageMs >= LEADER_PLACEMENT_STABILITY_CONFIG.TRANSPORT_UNSTABLE_COOLDOWN_MS) {
    return false;
  }
  return !(Number.isFinite(connection.lastAckAt) &&
    connection.lastAckAt > connection.lastAckTimeoutAt);
}

function resolveTransportHighWaterBytes(messageRouter) {
  const configured = messageRouter?.serviceResponseWriter?.highWaterBytes;
  return Number.isFinite(configured) && configured > ZERO ?
    configured :
    TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES;
}

function readPeerSocketBufferedBytes(connection) {
  const amount = connection?.ws?.bufferedAmount;
  return Number.isFinite(amount) && amount > ZERO ? amount : ZERO;
}

function isPeerOutboundQueueBackpressured(outboundQueue) {
  if (!outboundQueue || !Array.isArray(outboundQueue.pending) ||
      outboundQueue.pending.length === ZERO) {
    return false;
  }
  const maxPending = Number.isFinite(outboundQueue.maxPending) && outboundQueue.maxPending > ZERO ?
    outboundQueue.maxPending : ZERO;
  const maxConcurrent = Number.isFinite(outboundQueue.maxConcurrent) &&
      outboundQueue.maxConcurrent > ZERO ?
    outboundQueue.maxConcurrent : ZERO;
  return (maxPending > ZERO && outboundQueue.pending.length >= maxPending) ||
    (maxConcurrent > ZERO && outboundQueue.inFlight >= maxConcurrent);
}

function isPeerConnectionBackpressured(messageRouter, connection, highWaterBytes) {
  if (!connection) return false;
  if (readPeerSocketBufferedBytes(connection) >= highWaterBytes) return true;
  if (!connection.ws) return false;
  const depth = messageRouter.serviceResponseWriter?.getQueueDepth?.(connection.ws) || ZERO;
  return depth > ZERO;
}

function hasLargePendingConsensusBatch(messageRouter, nodeId, highWaterBytes) {
  const pendingBatch = messageRouter.consensusDelivery?.pendingBatches?.get?.(nodeId);
  return Number.isFinite(pendingBatch?.byteLength) && pendingBatch.byteLength >= highWaterBytes;
}

function isNodeSocketBackpressured(messageRouter, nodeId) {
  if (!messageRouter || !nodeId) return false;
  const highWaterBytes = resolveTransportHighWaterBytes(messageRouter);
  const connection = messageRouter.nodeConnections?.get?.(nodeId);
  if (isPeerConnectionBackpressured(messageRouter, connection, highWaterBytes)) return true;
  if (hasLargePendingConsensusBatch(messageRouter, nodeId, highWaterBytes)) return true;
  return isPeerOutboundQueueBackpressured(messageRouter.outboundQueues?.get?.(nodeId));
}

function isRouterBulkTransferActive(messageRouter) {
  const stats = messageRouter?.bulkChannelRegistry?.getStats?.();
  if (!stats) return false;
  return (Number.isFinite(stats.inFlightBytes) && stats.inFlightBytes > ZERO) ||
    (Number.isFinite(stats.pendingRequests) && stats.pendingRequests > ZERO);
}

function isRouterOutboundTransportCongested(messageRouter) {
  if (!messageRouter) return false;
  if (isRouterBulkTransferActive(messageRouter)) return true;
  if (messageRouter.getOutboundPressureSummary?.()?.backpressured === true) return true;
  const writerStats = messageRouter.serviceResponseWriter?.getStats?.();
  const highWaterBytes = resolveTransportHighWaterBytes(messageRouter);
  return Number.isFinite(writerStats?.totalQueuedBytes) &&
    writerStats.totalQueuedBytes >= highWaterBytes;
}

function isPartitionElectiveHandoffTransportCongested(messageRouter, voterNodeIds = []) {
  if (isRouterOutboundTransportCongested(messageRouter)) return true;
  if (!Array.isArray(voterNodeIds)) return false;
  for (const voterNodeId of voterNodeIds) {
    if (isNodeSocketBackpressured(messageRouter, voterNodeId)) return true;
  }
  return false;
}

function isNodeTransportDegraded(messageRouter, nodeId, nowMs) {
  if (isNodeSocketBackpressured(messageRouter, nodeId)) return true;
  const connection = messageRouter?.nodeConnections?.get?.(nodeId);
  if (!connection) return false;
  if (connection.state && connection.state !== STATE.CONNECTED) return true;
  if (Number.isFinite(connection.ackTimeoutStreak) && connection.ackTimeoutStreak > ZERO) {
    return true;
  }
  if (Number.isFinite(connection.missedPings) && connection.missedPings > ZERO) return true;
  return hasRecentUnrecoveredAckTimeout(connection, nowMs);
}

function hasFreshPressureSample(nodeRow, nowMs) {
  if (!nodeRow || typeof nodeRow !== OBJECT_TYPE || !Number.isFinite(nowMs)) return false;
  const rawSampledAt = nodeRow[TELEMETRY_SAMPLED_AT_COLUMN];
  if (rawSampledAt === null || rawSampledAt === undefined || rawSampledAt === EMPTY_STRING) {
    return false;
  }
  const sampledAtMs = Number(rawSampledAt);
  return Number.isFinite(sampledAtMs) && sampledAtMs > ZERO && sampledAtMs <= nowMs &&
    (nowMs - sampledAtMs) <= LEADER_PLACEMENT_STABILITY_CONFIG.MAX_PRESSURE_SAMPLE_AGE_MS;
}

function isNodePressureCongested(nodeRow, nowMs) {
  if (!hasFreshPressureSample(nodeRow, nowMs)) return false;
  const sample = decodeResourceSample(nodeRow);
  const eld = sample.eventLoopDelayMs;
  if (eld !== null && eld >= PRESSURE_THRESHOLDS.congestionEventLoopDelayMs) return true;
  if (eld !== null && eld <= PRESSURE_THRESHOLDS.healthyEventLoopDelayMs) return false;
  return (sample.eventLoopUtilizationPercent !== null &&
    sample.eventLoopUtilizationPercent >= PRESSURE_THRESHOLDS.congestionEluPercent) ||
    (sample.mainThreadCpuPercent !== null &&
      sample.mainThreadCpuPercent >= PRESSURE_THRESHOLDS.congestionMainThreadCpuPercent);
}

function resolvePendingOutboundTarget(history, partitionId, selfNodeId, nowMs) {
  const pending = history?.dispatchesByPartition?.get(partitionId);
  if (
    !pending?.lastTargetNodeId ||
    pending.lastTargetNodeId === selfNodeId ||
    !Number.isFinite(pending.lastDispatchAtMs) ||
    !Number.isFinite(nowMs)
  ) {
    return null;
  }
  const ageMs = nowMs - pending.lastDispatchAtMs;
  return ageMs >= ZERO && ageMs < LEADER_PLACEMENT_STABILITY_CONFIG.PENDING_HANDOFF_RESERVATION_MS ?
    pending.lastTargetNodeId :
    null;
}

function resolveEffectivePartitionLeader(entry, selfPartitionId, selfNodeId, history, nowMs) {
  if (entry.partitionId === selfPartitionId) return selfNodeId;
  if (entry.leaderNodeId === selfNodeId) {
    const reservedTarget = resolvePendingOutboundTarget(
      history, entry.partitionId, selfNodeId, nowMs,
    );
    if (reservedTarget) return reservedTarget;
  }
  return entry.leaderNodeId;
}

function countSystemLeadersByHost(
  settledPartitions, selfPartitionId, selfNodeId, metaAnchorPartitionId,
  {history = null, nowMs = null} = {},
) {
  const counts = new Map();
  let sawSelf = false;
  for (const entry of settledPartitions) {
    if (entry.partitionId === selfPartitionId) sawSelf = true;
    const leaderNodeId = resolveEffectivePartitionLeader(
      entry, selfPartitionId, selfNodeId, history, nowMs,
    );
    if (leaderNodeId) counts.set(leaderNodeId, (counts.get(leaderNodeId) || ZERO) + ONE);
  }
  if (!sawSelf && selfPartitionId !== metaAnchorPartitionId && selfNodeId) {
    counts.set(selfNodeId, (counts.get(selfNodeId) || ZERO) + ONE);
  }
  return counts;
}

function computeSystemTargetMaxPerHost(partitionCount, hostCount) {
  return Math.ceil(partitionCount / Math.max(ONE, hostCount));
}

function preferredSystemHostForPartition(sortedSystemPartitionIds, hostOrder, partitionId) {
  const cohortIndex = sortedSystemPartitionIds.indexOf(partitionId);
  if (cohortIndex < ZERO || hostOrder.length === ZERO) return null;
  return hostOrder[cohortIndex % hostOrder.length];
}

function resolveAnchorOrderingHosts(evidence, cohort) {
  const hosts = new Set(cohort.ownActiveVoterHosts);
  if (evidence.eligibleVoterHosts instanceof Set) {
    for (const host of evidence.eligibleVoterHosts) {
      if (host) hosts.add(host);
    }
  }
  return [...hosts].sort();
}

function isPartitionAnchoredOnSelf({evidence, cohort, history, targetMaxPerHost}) {
  const anchorHosts = resolveAnchorOrderingHosts(evidence, cohort);
  const preferredOnSelf = [];
  const otherOnSelf = [];
  const seenSelf = new Set();
  const classify = (partitionId) => {
    const preferred = preferredSystemHostForPartition(
      cohort.sortedSystemPartitionIds, anchorHosts, partitionId,
    );
    (preferred === evidence.nodeId ? preferredOnSelf : otherOnSelf).push(partitionId);
  };
  for (const entry of evidence.settledPartitions) {
    const leaderNodeId = resolveEffectivePartitionLeader(
      entry, evidence.partitionId, evidence.nodeId, history, evidence.nowMs,
    );
    if (leaderNodeId !== evidence.nodeId || seenSelf.has(entry.partitionId)) continue;
    seenSelf.add(entry.partitionId);
    classify(entry.partitionId);
  }
  if (!seenSelf.has(evidence.partitionId)) classify(evidence.partitionId);
  preferredOnSelf.sort();
  otherOnSelf.sort();
  return [...preferredOnSelf, ...otherOnSelf]
    .slice(ZERO, targetMaxPerHost)
    .includes(evidence.partitionId);
}

function isUnderTargetHost(leaderCountsByHost, ownLeaderCount, targetMaxPerHost, nodeId) {
  const targetCount = leaderCountsByHost.get(nodeId) || ZERO;
  return targetCount < targetMaxPerHost &&
    (ownLeaderCount - targetCount) >= LEADER_PLACEMENT_STABILITY_CONFIG.MIN_BALANCE_IMBALANCE_GAP;
}

function selectSystemTableHandoffCandidate({
  evidence, cohort, eligibleHandoffFollowers, leaderCountsByHost, targetMaxPerHost, history,
}) {
  const ownLeaderCount = leaderCountsByHost.get(evidence.nodeId) || ZERO;
  if (
    ownLeaderCount <= targetMaxPerHost ||
    isPartitionAnchoredOnSelf({cohort, evidence, history, targetMaxPerHost})
  ) {
    return Object.freeze({disposition: SYSTEM_HANDOFF_DISPOSITION.RETAINED, target: null});
  }
  if (evidence.transportCongested === true) {
    return Object.freeze({
      disposition: SYSTEM_HANDOFF_DISPOSITION.TRANSPORT_CONGESTED,
      target: null,
    });
  }
  const underTarget = eligibleHandoffFollowers.filter((follower) =>
    isUnderTargetHost(leaderCountsByHost, ownLeaderCount, targetMaxPerHost, follower.nodeId),
  );
  if (underTarget.length === ZERO) {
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
    cohort.sortedSystemPartitionIds, cohort.ownActiveVoterHosts, evidence.partitionId,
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
    const leftCount = leaderCountsByHost.get(left.nodeId) || ZERO;
    const rightCount = leaderCountsByHost.get(right.nodeId) || ZERO;
    return leftCount !== rightCount ?
      leftCount - rightCount :
      left.nodeId.localeCompare(right.nodeId);
  });
  return Object.freeze({
    disposition: SYSTEM_HANDOFF_DISPOSITION.DISPATCH,
    target: Object.freeze({nodeId: ranked[ZERO].nodeId, replicaId: ranked[ZERO].replicaId}),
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
  isPartitionElectiveHandoffTransportCongested,
  isTargetInBounceCooldown,
  observeLeaderTenureBounce,
  pruneExpiredLeaderPlacementHistory,
  readLastDispatchAtMs,
  recordLeaderHandoffDispatch,
  recordObservedSystemPartitionLeaders,
  selectSystemTableHandoffCandidate,
};
