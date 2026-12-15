import {resolvePartitionTableId} from '../bootstrap/system-partition-classification.js';
import {resolveDesiredReplicationFactor} from '../bootstrap/replication-target-authority.js';
import {
  SYSTEM_HANDOFF_DISPOSITION,
  computeSystemTargetMaxPerHost,
  countSystemLeadersByHost,
  selectSystemTableHandoffCandidate,
} from './leader-placement-cure-stability.js';

const MIN_SETTLED_PARTITION_COUNT = 2;
const META_ANCHOR_PARTITION_ID = '_meta-p1';

function hasMatchingActiveVoterFollower(
  collectEligibleHandoffFollowers,
  rebalancer,
  target,
  nowMs,
) {
  if (!target?.nodeId || !target?.replicaId) {
    return false;
  }
  return collectEligibleHandoffFollowers(rebalancer, nowMs).some(
    (follower) =>
      follower.nodeId === target.nodeId &&
      follower.replicaId === target.replicaId,
  );
}

function isSystemCohortStillEligibleForHandoff(
  rebalancer,
  partitionRow,
  decision,
  freshCensus,
  nowMs,
  deps,
) {
  const {replicationFactor} = resolveDesiredReplicationFactor(partitionRow);
  const settledPartitions =
    deps.resolveSettledSystemPartitionsFromCensus(rebalancer, freshCensus);
  const ownVoterFollowers = deps.collectOwnActiveVoterFollowers(rebalancer);
  const eligibleHandoffFollowers =
    deps.collectEligibleHandoffFollowers(rebalancer, nowMs);
  const evidence = {
    eligibleVoterHosts: freshCensus.systemEligibleVoterHosts,
    nodeId: rebalancer.nodeId,
    nowMs,
    ownVoterFollowers,
    partitionId: rebalancer.entityId,
    settledPartitions,
    targetReplicaCount: replicationFactor,
  };
  const cohort = deps.buildSystemCohortCensus(evidence);
  if (
    cohort.sortedSystemPartitionIds.length < MIN_SETTLED_PARTITION_COUNT ||
    deps.isSystemPartitionTargetIneligible(
      {hasInFlightReplicaOperation: false},
      cohort,
    )
  ) {
    return false;
  }
  if (
    decision?.census?.fingerprint &&
    cohort.fingerprint !== decision.census.fingerprint
  ) {
    return false;
  }
  const history = deps.resolveCureHistory(rebalancer);
  const leaderCountsByHost = countSystemLeadersByHost(
    settledPartitions,
    rebalancer.entityId,
    rebalancer.nodeId,
    META_ANCHOR_PARTITION_ID,
    {history, nowMs},
  );
  const targetMaxPerHost = computeSystemTargetMaxPerHost(
    cohort.sortedSystemPartitionIds.length,
    cohort.eligibleVoterHostCount,
  );
  const selection = selectSystemTableHandoffCandidate({
    cohort,
    eligibleHandoffFollowers,
    evidence,
    history,
    leaderCountsByHost,
    targetMaxPerHost,
  });
  return selection.disposition === SYSTEM_HANDOFF_DISPOSITION.DISPATCH &&
    selection.target?.nodeId === decision.target.nodeId;
}

function isUserTableCohortStillEligibleForHandoff(
  rebalancer,
  partitionRow,
  decision,
  deps,
) {
  const tableId = resolvePartitionTableId({
    partitionId: rebalancer.entityId,
    partitionRow,
  });
  if (!tableId) {
    return false;
  }
  const settledPartitions = deps.collectSettledTablePartitions(rebalancer, tableId);
  if (
    settledPartitions.length < MIN_SETTLED_PARTITION_COUNT ||
    !settledPartitions.some((entry) => entry.partitionId === rebalancer.entityId)
  ) {
    return false;
  }
  if (
    decision?.census?.fingerprint &&
    deps.censusFingerprint(settledPartitions) !== decision.census.fingerprint
  ) {
    return false;
  }
  const distinctLeaderHosts = new Set(
    settledPartitions.map((entry) => entry.leaderNodeId).filter(Boolean),
  );
  const eligibleVoterHosts =
    deps.collectEligibleVoterHosts(rebalancer, settledPartitions);
  const requiredLeaderHosts = Math.min(
    settledPartitions.length,
    eligibleVoterHosts.size,
  );
  return distinctLeaderHosts.size < requiredLeaderHosts &&
    !distinctLeaderHosts.has(decision.target.nodeId);
}

// Re-read placement authority after any queue or inbound-drain wait, just
// before the native transfer decision uses its own current role and ConfState.
function isTargetEligibleForHandoff(rebalancer, decision, nowMs, deps) {
  const freshCensus = deps.buildSharedLeaderPlacementPassCensus(rebalancer, nowMs);
  if (!freshCensus) {
    return false;
  }
  if (freshCensus.inFlightReplicaOperationPartitionIds.has(rebalancer.entityId)) {
    return false;
  }
  const ownVoterFollowers = deps.collectOwnActiveVoterFollowers(rebalancer);
  if (
    deps.isPartitionElectiveHandoffTransportCongested?.(
      rebalancer.messageRouter,
      ownVoterFollowers.map((follower) => follower.nodeId),
    )
  ) {
    return false;
  }
  if (
    !hasMatchingActiveVoterFollower(
      deps.collectEligibleHandoffFollowers,
      rebalancer,
      decision?.target,
      nowMs,
    )
  ) {
    return false;
  }
  const partitionRow = deps.resolveCachedPartitionRow(rebalancer, freshCensus);
  if (!partitionRow || !deps.isSettledPartitionState(partitionRow.state)) {
    return false;
  }
  if (deps.isSystemTableCohortCurePartition(rebalancer, partitionRow)) {
    return isSystemCohortStillEligibleForHandoff(
      rebalancer,
      partitionRow,
      decision,
      freshCensus,
      nowMs,
      deps,
    );
  }
  if (deps.isOrdinaryUserTablePartition(rebalancer, partitionRow)) {
    return isUserTableCohortStillEligibleForHandoff(
      rebalancer,
      partitionRow,
      decision,
      deps,
    );
  }
  return false;
}

export {isTargetEligibleForHandoff};
