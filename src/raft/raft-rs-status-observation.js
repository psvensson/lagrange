// The semantic parts of an rs-raft status observation that need no core
// entry: the peers of a configuration and the leader's follower progress,
// each resolved to the Lagrange identities and addresses the group knows, and
// the frozen status those make up. The runtime owner reads the core; these
// only shape what it read.

import {deepFreeze} from './raft-operation-port.js';
import {RAFT_OPERATION_OUTCOME} from './raft-operation-port-constants.js';
import {projectPeerRole} from './raft-rs-committed-membership-read.js';
import {
  NO_LEADER,
  PEER_ADDRESS_STATUS,
  PEER_DELIVERY_OUTCOME,
  ROLE,
  ROLE_LEADER,
  RUNTIME_REASON,
} from './raft-rs-runtime-owner-constants.js';
import {
  RAFT_RS_PEER_IDENTITY_RESOLUTION,
} from './raft-rs-peer-identity-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from './raft-rs-ingress-constants.js';

const LEADER_PROGRESS_MESSAGE_TYPES = Object.freeze(new Set([
  RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE,
  RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
  RAFT_RS_MESSAGE_TYPE.SNAPSHOT_STATUS,
  RAFT_RS_MESSAGE_TYPE.UNREACHABLE,
  RAFT_RS_MESSAGE_TYPE.TRANSFER_LEADER,
  RAFT_RS_MESSAGE_TYPE.READ_INDEX,
  RAFT_RS_MESSAGE_TYPE.READ_INDEX_RESPONSE,
]));

const SNAPSHOT_PROGRESS_STATE = 'Snapshot';

function isStorageBearingReady(ready) {
  return ready.snapshot !== undefined ||
    (Array.isArray(ready.entries) && ready.entries.length > 0) ||
    ready.hardState !== undefined ||
    (Array.isArray(ready.committedEntries) && ready.committedEntries.length > 0);
}

function readyOutboundMessages(ready) {
  const regular = ready.messages;
  const persisted = ready.persistedMessages;
  const hasRegular = Array.isArray(regular) && regular.length > 0;
  const hasPersisted = Array.isArray(persisted) && persisted.length > 0;
  if (!hasRegular) return hasPersisted ? persisted : null;
  return hasPersisted ? [...regular, ...persisted] : regular;
}

function readyChangesStatus(ready) {
  return ready.softState !== undefined ||
    ready.hardState !== undefined ||
    (ready.entries?.length ?? 0) > 0 ||
    (ready.committedEntries?.length ?? 0) > 0 ||
    ready.snapshot !== undefined;
}

function lightReadyChangesStatus(lightReady) {
  return lightReady.commitIndex !== undefined ||
    (lightReady.committedEntries?.length ?? 0) > 0;
}

function noteLeaderTickSinceStatus(group) {
  if (ROLE[group.lastStatus?.raftState] === ROLE_LEADER) {
    group.leaderTicksSinceStatusRead =
      (group.leaderTicksSinceStatusRead ?? 0) + 1;
  }
}

function hasFreshLeaderQuorumStatus(group) {
  const electionTick = group.createdCoreTuning?.electionTick;
  return Number.isSafeInteger(electionTick) &&
    electionTick > 0 &&
    (group.leaderTicksSinceStatusRead ?? 0) < electionTick;
}

function isCaughtUpActivePeer(peer, persistedLastIndex) {
  return Boolean(
    peer &&
    peer.recentActive === true &&
    peer.paused === false &&
    peer.state !== SNAPSHOT_PROGRESS_STATE &&
    BigInt(peer.matched) >= persistedLastIndex,
  );
}

// A leader's handle_heartbeat_response only mutates matched/nextIdx/state when
// the peer lags persistedLastIndex, holds a snapshot, or carries ReadIndex
// context. When the peer is already active, unpaused, non-Snapshot and caught
// up to persistedLastIndex, stepping an empty-context HEARTBEAT_RESPONSE cannot
// change any field of JsStatusOut or ConfState — except after a MsgCheckQuorum
// election-window tick resets followers' recent_active flags inside raft-rs,
// so force one fresh status observation per electionTick window.
function isQuietLeaderHeartbeatResponse(group, message) {
  if (message?.msgType !== RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE ||
      Boolean(message.context) ||
      group.pendingSnapshotPeers.size > 0 ||
      !hasFreshLeaderQuorumStatus(group)) {
    return false;
  }
  const progress = group.lastStatus?.progress;
  if (!Array.isArray(progress)) return false;
  const sender = String(message.from);
  const peer = progress.find((item) => String(item?.id) === sender);
  return isCaughtUpActivePeer(peer, group.persistedLastIndex);
}

function messageMayChangeLeaderProgress(message, group = null) {
  if (!LEADER_PROGRESS_MESSAGE_TYPES.has(message?.msgType)) return false;
  if (group !== null && isQuietLeaderHeartbeatResponse(group, message)) {
    return false;
  }
  return true;
}

function participationChanged(participation, observed) {
  return participation.appliedIndex !== observed.appliedIndex ||
    participation.gateOpen !== observed.gateOpen ||
    participation.bootstrapIndex !== observed.bootstrapIndex ||
    participation.admissionIndex !== observed.admissionIndex ||
    participation.identityRecorded !== observed.identityRecorded;
}

function groupObservationInputsChanged(group, observation) {
  const membershipGeneration = group.membershipGenerationKnown ?
    Number(group.membershipGenerationIndex) : null;
  return (group.pendingSnapshotGateOpen && group.gateOpen) ||
    (group.confChangeEntriesApplied ?? 0) > 0 ||
    group.persistedLastIndex !== observation.lastIndex ||
    group.appliedTerm !== observation.appliedTerm ||
    membershipGeneration !== observation.membershipGenerationIndex ||
    group.lifecycleIncarnation !== observation.lifecycleIncarnation ||
    group.peerDeliveryEpoch !== observation.peerDeliveryEpoch ||
    group.inboundRefusalEpoch !== observation.inboundRefusalEpoch;
}

function hostObservationInputsChanged(group, observation, context) {
  return group.announcedAppliedRuntimeGeneration !== context.expectedGeneration ||
    participationChanged(context.participation, observation.participation) ||
    context.runtimeHealth !== observation.runtimeHealth ||
    context.runtimeGeneration !== observation.runtimeGeneration ||
    groupObservationInputsChanged(group, observation);
}

function shouldAnnounceOnDrain(group, context) {
  const observation = group.statusObservation;
  if (!observation || group.lastStatus === null) return true;
  if (group.resumingRuntime) return true;
  if (context.readyChanged) return true;
  if (ROLE[group.lastStatus.raftState] === ROLE_LEADER &&
      (context.steppedLeaderProgress ||
        (group.tenure?.c0ByRequestKey?.size ?? 0) > 0)) {
    return true;
  }
  return hostObservationInputsChanged(group, observation, context);
}

const NO_DELIVERY_OBSERVED = Object.freeze({
  outcome: PEER_DELIVERY_OUTCOME.NONE_OBSERVED,
});
let nativeStatusObserver = null;

// Passive observation of the existing runtime's native status publication.
// This introduces no core read, scheduler wake, authority or cached decision.
function setNativeStatusObserver(observer) {
  nativeStatusObserver = typeof observer === 'function' ? observer : null;
}

// One configured peer's identity and address, each a named state. A peer
// whose identity this replica never reserved is reported, not thrown: its
// reservation lives on the replica that admitted it.
function resolvePeerObservation(group, id) {
  const identity = group.resolvePeerIdentity(id);
  if (identity.status === RAFT_RS_PEER_IDENTITY_RESOLUTION.UNRESERVED) {
    return {replicaIdentity: null, address: null,
      addressStatus: PEER_ADDRESS_STATUS.UNRESERVED};
  }
  try {
    return {replicaIdentity: identity.replicaIdentity,
      address: group.resolvePeerAddress(id),
      addressStatus: PEER_ADDRESS_STATUS.RESOLVED};
  } catch {
    // Status is an observation. A temporarily unavailable address is not
    // a Ready failure and must not invalidate the execution container.
    return {replicaIdentity: identity.replicaIdentity, address: null,
      addressStatus: PEER_ADDRESS_STATUS.UNAVAILABLE};
  }
}

function peerSnapshot(group, confState) {
  return [...confState.voters, ...confState.learners]
    .filter((id) => id !== group.peerId)
    .map((id) => ({
      peerId: id,
      ...resolvePeerObservation(group, id),
      learner: confState.learners.includes(id),
      delivery: group.peerDelivery.get(String(id)) || NO_DELIVERY_OBSERVED,
    }));
}

// The leader a status names: its identity, address and their state. An
// unreserved leader is the same observation as an unreserved peer.
function leaderObservation(group, lead) {
  if (lead === NO_LEADER) {
    return {leaderId: null, leaderAddress: null,
      leaderAddressStatus: PEER_ADDRESS_STATUS.NO_LEADER};
  }
  const observed = resolvePeerObservation(group, lead);
  return {leaderId: observed.replicaIdentity, leaderAddress: observed.address,
    leaderAddressStatus: observed.addressStatus};
}

// The leader's own matched index per configured peer, keyed by the peer's
// replica identity (raft-rs Progress[id].matched, the id resolved through
// this replica's identity record). Whether the peer can be addressed is the
// transport's concern, never a reason to drop its progress; an id this
// replica never reserved has no identity to key it by.
function followerProgressSnapshot(group, status) {
  const progress = Array.isArray(status?.progress) ? status.progress : [];
  const snapshot = {};
  for (const item of progress) {
    if (String(item?.id) === String(group.peerId)) {
      continue;
    }
    const matched = Number(item?.matched);
    const identity = group.resolvePeerIdentity(item?.id);
    if (Number.isFinite(matched) &&
        identity.status === RAFT_RS_PEER_IDENTITY_RESOLUTION.RESERVED) {
      snapshot[identity.replicaIdentity] = matched;
    }
  }
  return snapshot;
}

// This replica leads and has applied an entry of its own term: the term of
// the last entry it applied (appliedTerm: the runtime owner's record, kept on
// every applied slice and installed snapshot and restored from the durable
// record when the group opens) is its current term. Monotone within a term;
// a configuration change the leader applied is such an entry. Once it holds,
// no entry of an earlier term that this replica has not applied can commit
// any more. A replica that does not lead answers false.
function currentTermApplied(status, appliedTerm) {
  return ROLE[status.raftState] === ROLE_LEADER &&
    BigInt(appliedTerm) === BigInt(status.term);
}

function collectDistinctObservationPeers(group, status, confState) {
  const seen = new Set();
  const peers = [];
  const selfId = String(group.peerId);
  const add = (peerId) => {
    if (peerId === undefined || peerId === null) return;
    const key = String(peerId);
    if (key === selfId || seen.has(key)) return;
    seen.add(key);
    peers.push(peerId);
  };
  if (status.lead !== NO_LEADER && status.lead !== undefined) {
    const leadKey = String(status.lead);
    if (!seen.has(leadKey)) {
      seen.add(leadKey);
      peers.push(status.lead);
    }
  }
  for (const id of confState.voters) add(id);
  for (const id of confState.learners) add(id);
  if (Array.isArray(status?.progress)) {
    for (const item of status.progress) add(item?.id);
  }
  return Object.freeze(peers);
}

function validateDistinctPeers(group, peers, onError) {
  try {
    for (let index = 0; index < peers.length; index += 1) {
      group.resolvePeerIdentity(peers[index]);
    }
    return null;
  } catch (error) {
    return onError(error);
  }
}

function validateObservationIdentities(group, status, confState, onError) {
  return validateDistinctPeers(
    group, collectDistinctObservationPeers(group, status, confState), onError);
}

/**
 * The status one observation of the core describes.
 * @param {Object} group - The runtime group.
 * @param {Object} observation - {status, confState, appliedIndex, lastIndex,
 *   runtimeHealth, runtimeGeneration} as the runtime owner recorded them.
 * @param {Function} leaderIdentityUnresolved - The owner's outcome when the
 *   leader's identity cannot be resolved.
 * @return {Object} The frozen status, or the owner's outcome.
 */
function shapeGroupObservation(group, observation, leaderIdentityUnresolved) {
  const {status, confState} = observation;
  let leader;
  let peers;
  let followerProgress;
  try {
    leader = leaderObservation(group, status.lead);
    peers = peerSnapshot(group, confState);
    followerProgress = followerProgressSnapshot(group, status);
  } catch (error) {
    // The registry itself could not be read: a host failure, not a peer's
    // reservation state.
    return leaderIdentityUnresolved(error);
  }
  const result = deepFreeze({
    outcome: RAFT_OPERATION_OUTCOME.CORE_OK,
    groupId: group.groupId,
    replicaIdentity: group.replicaIdentity,
    peerId: group.peerId,
    term: Number(status.term),
    commitIndex: Number(status.commit),
    // The core holds a proposed configuration change it has not applied
    // (the conf-change admission's own pending check).
    confChangePending:
      BigInt(status.pendingConfIndex ?? 0) > BigInt(status.applied ?? 0),
    currentTermApplied: currentTermApplied(status, observation.appliedTerm),
    // The runtime's applied index of this same observation (the one its
    // confState came from), and the persisted last index of the log it
    // applies from: equal when every entry this replica holds has applied.
    appliedIndex: observation.appliedIndex,
    lastIndex: Number(observation.lastIndex),
    configurationKey: observation.configurationKey,
    membershipGenerationIndex: observation.membershipGenerationIndex,
    lifecycleIncarnation: observation.lifecycleIncarnation,
    role: ROLE[status.raftState] || RUNTIME_REASON.UNKNOWN,
    memberRole: projectPeerRole(confState, group.peerId),
    ...leader,
    voters: confState.voters,
    voterCount: confState.voters.length,
    peerCount: Math.max(0,
      confState.voters.length + confState.learners.length - 1),
    peers,
    followerProgress,
    // Delivered envelopes the core refused to step, per sender (the runtime
    // owner's observation; each was dropped and answered nothing).
    inboundStepRefusals: [...group.inboundStepRefusals.values()],
    confState,
    // The participation gate recorded with this observation, and the applied
    // index the configuration above was applied at (O1 gate).
    ...observation.participation,
    runtimeHealth: observation.runtimeHealth,
    groupHealth: group.health,
    runtimeGeneration: observation.runtimeGeneration,
  });
  nativeStatusObserver?.(result);
  return result;
}

const UNSHAPED_STATUS = Object.freeze({observation: null});

function cachedShapedGroupStatus(group, observation, leaderIdentityUnresolved) {
  const deliveryEpoch = group.peerDeliveryEpoch;
  const refusalEpoch = group.inboundRefusalEpoch;
  const cached = group.shapedStatus;
  if (cached.observation === observation &&
      cached.deliveryEpoch === deliveryEpoch &&
      cached.refusalEpoch === refusalEpoch) {
    return cached.shaped;
  }
  const shaped = shapeGroupObservation(
    group, observation, leaderIdentityUnresolved);
  if (shaped.outcome === RAFT_OPERATION_OUTCOME.CORE_OK) {
    group.shapedStatus = Object.freeze({
      observation, shaped, deliveryEpoch, refusalEpoch,
    });
  }
  return shaped;
}

function reseedHoldStatus(group, runtimeHealth, runtimeGeneration) {
  return deepFreeze({
    ...group.reseedHold,
    groupHealth: group.health,
    runtimeHealth,
    runtimeGeneration,
    lifecycleIncarnation: group.lifecycleIncarnation,
  });
}

export {
  UNSHAPED_STATUS,
  cachedShapedGroupStatus,
  collectDistinctObservationPeers,
  currentTermApplied,
  isStorageBearingReady,
  lightReadyChangesStatus,
  messageMayChangeLeaderProgress,
  noteLeaderTickSinceStatus,
  readyChangesStatus,
  readyOutboundMessages,
  reseedHoldStatus,
  setNativeStatusObserver,
  shapeGroupObservation,
  shouldAnnounceOnDrain,
  validateDistinctPeers,
  validateObservationIdentities,
};
