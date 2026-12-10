// Deterministic copy-target feasibility and ranking for the replica placement
// owner: selects eligible target nodes off used hosts when available, excludes
// storage-unavailable targets, prefers unsaturated targets, and ranks feasible
// targets by remaining capacity, fewest hosted replicas, partition-keyed HRW
// score, and deterministic node id tie-break.
import {createHash} from 'node:crypto';

const RENDEZVOUS_HASH_ALGORITHM = 'sha256';
const RENDEZVOUS_HASH_ENCODING = 'hex';
const RENDEZVOUS_KEY_SEPARATOR = '\u0000';

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function partitionNodeKeyOf(partitionId, nodeId) {
  return `${partitionId}${RENDEZVOUS_KEY_SEPARATOR}${nodeId}`;
}

function rendezvousNodeScore(partitionId, nodeId) {
  return createHash(RENDEZVOUS_HASH_ALGORITHM)
    .update(partitionNodeKeyOf(partitionId, nodeId))
    .digest(RENDEZVOUS_HASH_ENCODING);
}

function buildHrwScoreMap(candidates, partitionId) {
  if (typeof partitionId !== 'string' || partitionId.length === 0) return null;
  const scores = new Map();
  for (const nodeId of candidates) {
    scores.set(nodeId, rendezvousNodeScore(partitionId, nodeId));
  }
  return scores;
}

function compareRankedTargets(left, right, ranker, hostedCounts, hrwScores) {
  if (ranker) {
    const capacityDiff = ranker(right) - ranker(left);
    if (capacityDiff !== 0) return capacityDiff;
  }
  if (hostedCounts) {
    const countDiff = (hostedCounts.get(left) ?? 0) - (hostedCounts.get(right) ?? 0);
    if (countDiff !== 0) return countDiff;
  }
  if (hrwScores) {
    const hrwDiff = compareText(hrwScores.get(right), hrwScores.get(left));
    if (hrwDiff !== 0) return hrwDiff;
  }
  return compareText(left, right);
}

function rankTargetsByRemainingCapacity(
  candidates,
  {targetCapacityRanker = null, hostedReplicaCountsByNode = null, partitionId = null} = {},
) {
  if (candidates.length <= 1) return candidates;
  const hrwScores = buildHrwScoreMap(candidates, partitionId);
  if (!targetCapacityRanker && !hostedReplicaCountsByNode && !hrwScores) {
    return candidates;
  }
  return [...candidates].sort((left, right) => compareRankedTargets(
    left, right, targetCapacityRanker, hostedReplicaCountsByNode, hrwScores,
  ));
}

function feasibleCopyTargetsOf(replicas, eligibility, {
  requireUnusedHost,
  excludedTargetNodeIds = null,
}) {
  const usedNodes = new Set(replicas.map((replica) => replica.nodeId));
  const usedHosts = new Set(replicas.map((replica) =>
    eligibility.declaredHosts.get(replica.nodeId)));
  const free = eligibility.eligibleNodeIds.filter((nodeId) =>
    !usedNodes.has(nodeId) && !excludedTargetNodeIds?.has(nodeId));
  const unusedHost = free.filter((nodeId) =>
    !usedHosts.has(eligibility.hostOfNode.get(nodeId)));
  if (unusedHost.length > 0) return unusedHost;
  return requireUnusedHost ? [] : free;
}

function findRetainedCopyTarget(
  replicas,
  eligibility,
  {requireUnusedHost, excludedTargetNodeIds = null, retainedTargetNodeId},
) {
  const feasible = feasibleCopyTargetsOf(replicas, eligibility, {
    requireUnusedHost,
    excludedTargetNodeIds,
  });
  return feasible.includes(retainedTargetNodeId) ? retainedTargetNodeId : null;
}

function findTargetNode(
  replicas,
  eligibility,
  {
    requireUnusedHost,
    excludedTargetNodeIds = null,
    targetCapacityRanker = null,
    hostedReplicaCountsByNode = null,
    partitionId = null,
  },
) {
  const feasible = feasibleCopyTargetsOf(replicas, eligibility, {
    requireUnusedHost,
    excludedTargetNodeIds,
  });
  const ranked = rankTargetsByRemainingCapacity(feasible, {
    targetCapacityRanker,
    hostedReplicaCountsByNode,
    partitionId,
  });
  return ranked[0] ?? null;
}

function mergeExcludedTargetSets(first, second) {
  if (!first || first.size === 0) return second;
  if (!second || second.size === 0) return first;
  return new Set([...first, ...second]);
}

// An eligible node that does not host the partition, on a host it does not
// use when one exists; excludes storage-unavailable targets and prefers a
// target not in saturatedTargetNodeIds; ranks feasible targets by remaining
// capacity, then fewest hosted replicas, then partition-keyed HRW score, and
// breaks remaining ties deterministically by node id.
function targetNodeOf(replicas, eligibility, {
  requireUnusedHost,
  saturatedTargetNodeIds = null,
  storageExcludedNodeIds = null,
  targetCapacityRanker = null,
  hostedReplicaCountsByNode = null,
  partitionId = null,
}) {
  const nonStorageTarget = findTargetNode(replicas, eligibility, {
    requireUnusedHost,
    excludedTargetNodeIds: storageExcludedNodeIds,
    targetCapacityRanker,
    hostedReplicaCountsByNode,
    partitionId,
  });
  if (nonStorageTarget === null || !saturatedTargetNodeIds || saturatedTargetNodeIds.size === 0) {
    return nonStorageTarget;
  }
  return findTargetNode(replicas, eligibility, {
    requireUnusedHost,
    excludedTargetNodeIds: mergeExcludedTargetSets(
      storageExcludedNodeIds,
      saturatedTargetNodeIds,
    ),
    targetCapacityRanker,
    hostedReplicaCountsByNode,
    partitionId,
  }) ?? nonStorageTarget;
}

export {
  compareText,
  findRetainedCopyTarget,
  findTargetNode,
  partitionNodeKeyOf,
  targetNodeOf,
};
