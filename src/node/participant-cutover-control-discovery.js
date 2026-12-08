// Control-owner discovery and redirect target selection for participant
// cutover. Separates physical runtime presence, current committed Raft
// membership (WITNESS), routing hints, and release authority: hints only
// choose where to ask; only the answering leader's fresh consensus proof can
// authorize a dependent release.
import {RAFT_ROLE} from '../raft/constants.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from
  '../raft/raft-committed-membership-constants.js';
import {
  COMMITTED_REPLICA_ROLE,
  projectReplicaRole,
} from '../raft/raft-rs-committed-membership-read.js';
import {readPartitionCommittedMembership} from
  '../partition/partition-service-raft-membership-administration.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
  PARTICIPANT_RELEASE_MISSING_FACT as MISSING_FACT,
} from '../partition/partition-participant-transaction-cutover-constants.js';
import {releaseNodeOfAddress} from './participant-release-client.js';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isHostedPartitionService(service, partitionId) {
  return Boolean(service) &&
    service.partitionId === partitionId &&
    service.initialized === true &&
    service.isShutdown !== true;
}

function isCommittedMemberRole(role) {
  return role === COMMITTED_REPLICA_ROLE.VOTER ||
    role === COMMITTED_REPLICA_ROLE.LEARNER;
}

async function localCommittedReplicaRole(candidate) {
  const answer = await readPartitionCommittedMembership(
    candidate,
    COMMITTED_MEMBERSHIP_READ_PURPOSE.WITNESS,
  );
  return projectReplicaRole(answer, candidate.replicaId);
}

function collectRemotePeerHints(peers, localNodeId, target) {
  if (!Array.isArray(peers)) return;
  for (const peer of peers) {
    const peerNodeId = releaseNodeOfAddress(peer?.address);
    if (isNonEmptyString(peerNodeId) &&
        peerNodeId !== localNodeId &&
        !target.includes(peerNodeId)) {
      target.push(peerNodeId);
    }
  }
}

function candidateLeaderNodeId(handler, status) {
  if (status?.role === RAFT_ROLE.LEADER) return handler.nodeId;
  return releaseNodeOfAddress(status?.leaderAddress);
}

const LOCAL_CONTROL_RANK = Object.freeze({
  COMMITTED_LEADER: 1,
  COMMITTED_PEER_LEADER: 2,
  UNRESOLVED_LEADER: 3,
  UNRESOLVED_PEER_LEADER: 4,
});

function localCandidateRank(role, isLeader) {
  if (isCommittedMemberRole(role)) {
    return isLeader ?
      LOCAL_CONTROL_RANK.COMMITTED_LEADER :
      LOCAL_CONTROL_RANK.COMMITTED_PEER_LEADER;
  }
  return isLeader ?
    LOCAL_CONTROL_RANK.UNRESOLVED_LEADER :
    LOCAL_CONTROL_RANK.UNRESOLVED_PEER_LEADER;
}

async function scanLocalControlCandidates(handler, partitionId) {
  let bestNodeId = null;
  let bestRank = Infinity;
  let observedNonAbsent = false;
  let observedLocalLeader = false;
  const localPeerHints = [];
  for (const candidate of handler.localServices.values()) {
    if (!isHostedPartitionService(candidate, partitionId)) continue;
    const role = await localCommittedReplicaRole(candidate);
    if (role === COMMITTED_REPLICA_ROLE.ABSENT) continue;
    observedNonAbsent = true;
    const status = candidate.raft?.readStatus();
    collectRemotePeerHints(status?.peers, handler.nodeId, localPeerHints);
    const isLeader = status?.role === RAFT_ROLE.LEADER;
    if (isLeader) observedLocalLeader = true;
    const leaderNodeId = candidateLeaderNodeId(handler, status);
    if (leaderNodeId === null) continue;
    const rank = localCandidateRank(role, isLeader);
    if (rank < bestRank) {
      bestRank = rank;
      bestNodeId = leaderNodeId;
    }
  }
  return {
    nodeId: bestNodeId,
    observedLocalNonLeader: observedNonAbsent && !observedLocalLeader,
    observedLocalLeader,
    localPeerHints,
  };
}

function canonicalControlLeaderHint(queryEngine, partitionId) {
  const hint = queryEngine?.queryExecutor?.bootstrapTopologySnapshotOwner
    ?.resolveCanonicalPartitionLeaderNodeId?.(partitionId);
  return isNonEmptyString(hint) ? hint : null;
}

function alternateControlPeerNodeIds(
  handler,
  partitionId,
  excludedNodeId,
  extraNodeIds = [],
  excludeLocalNode = false,
) {
  const rows = handler.systemTableCache?.servicesForPartition?.(partitionId) ?? [];
  const rawCandidates = [
    ...rows.map((row) => row?.node_id),
    ...extraNodeIds,
  ];
  const nodeIds = [];
  for (const candidateNodeId of rawCandidates) {
    const excluded = candidateNodeId === excludedNodeId ||
      (excludeLocalNode && candidateNodeId === handler.nodeId);
    if (isNonEmptyString(candidateNodeId) && !excluded &&
        !nodeIds.includes(candidateNodeId)) {
      nodeIds.push(candidateNodeId);
    }
  }
  return nodeIds;
}

async function resolveControlOwnerDiscovery(handler, queryEngine, partitionId) {
  const local = await scanLocalControlCandidates(handler, partitionId);
  const excludeLocalNode = !local.observedLocalLeader;
  if (isNonEmptyString(local.nodeId)) {
    return {
      nodeId: local.nodeId,
      localPeerHints: local.localPeerHints,
      excludeLocalNode,
    };
  }
  const canonical = canonicalControlLeaderHint(queryEngine, partitionId);
  if (canonical !== null &&
      (canonical !== handler.nodeId || !local.observedLocalNonLeader)) {
    return {
      nodeId: canonical,
      localPeerHints: local.localPeerHints,
      excludeLocalNode,
    };
  }
  const remotePeers = alternateControlPeerNodeIds(
    handler,
    partitionId,
    handler.nodeId,
    local.localPeerHints,
    true,
  );
  return {
    nodeId: remotePeers[0] ?? null,
    localPeerHints: local.localPeerHints,
    excludeLocalNode,
  };
}

function shouldRedirectControlRelease(answer) {
  if (!answer || typeof answer !== 'object') return false;
  if (answer.outcome === OUTCOME.NOT_LEADER) return true;
  return answer.outcome === OUTCOME.UNAVAILABLE &&
    (answer.missingFact === MISSING_FACT.REPLICA_RELEASE_REPLY ||
      answer.missingFact === MISSING_FACT.HOSTED_PARTITION) &&
    !isNonEmptyString(answer.inspectNodeId);
}

function acceptsRedirectedControlRelease(
  redirected,
  targetBuildDigest,
  isValidControlAnswer,
) {
  if (!redirected || typeof redirected !== 'object') return false;
  if (isValidControlAnswer(redirected, targetBuildDigest)) return true;
  if (redirected.outcome === OUTCOME.CUT_OVER) return false;
  if (redirected.outcome === OUTCOME.BUILD_MISMATCH ||
      isNonEmptyString(redirected.inspectNodeId)) {
    return true;
  }
  return !shouldRedirectControlRelease(redirected);
}

function selectLocalPartitionLeader(handler, partitionId) {
  const hosted = [...handler.localServices.values()].filter((service) =>
    isHostedPartitionService(service, partitionId));
  const active = hosted.filter((service) =>
    service.raft?.readStatus()?.memberRole !== COMMITTED_REPLICA_ROLE.ABSENT);
  const candidates = active.length > 0 ? active : hosted;
  return candidates.find((service) =>
    service.raft?.readStatus()?.role === RAFT_ROLE.LEADER) ??
    candidates[0] ?? null;
}

export {
  acceptsRedirectedControlRelease,
  alternateControlPeerNodeIds,
  isNonEmptyString,
  resolveControlOwnerDiscovery,
  selectLocalPartitionLeader,
  shouldRedirectControlRelease,
};
