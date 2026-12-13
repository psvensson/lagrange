import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';
import {AddressManager} from '../address/address-manager.js';
import {
  REDRIVEN_ADMISSION_OUTCOMES,
  admissionOfPortAnswer,
  admitGroupLearner,
  admitGroupPeer,
  evaluateGroupLearnerCatchUp,
  proposeGroupGrowthPromote,
  proposeGroupRemoveLearner,
  proposeGroupReplacePromote,
  reserveGroupPeerIdentity,
  takeGroupAdmissionsInFlight,
  withdrawGroupPromotion,
} from '../raft/raft-rs-group-membership-admission.js';
import {
  projectReplicaRole,
} from '../raft/raft-rs-committed-membership-read.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
  COMMITTED_MEMBERSHIP_READ_PURPOSE,
} from '../raft/raft-committed-membership-constants.js';
import {
  RAFT_MEMBERSHIP_ADMISSION_OUTCOME,
  RAFT_MEMBERSHIP_CHANGE_REFUSAL,
  RAFT_MEMBERSHIP_OPERATION,
  RAFT_OPERATION,
  RAFT_MEMBERSHIP_RESERVATION_OUTCOME,
  RAFT_OPERATION_OUTCOME,
} from '../raft/raft-operation-port-constants.js';
import {isGroupRetiringInView} from './group-retirement-evidence.js';
import {recoveryRetryWindowMsOf} from '../raft/raft-rs-runtime-tuning.js';
import {settledTurn, turnChainValue} from '../raft/raft-rs-turn-answer.js';
import {PARTITION_REPLICA_MEMBERSHIP_STATE} from
  './partition-replica-membership-constants.js';
import {computeReplicaElectionTimeouts} from
  '../raft/replica-election-timeouts.js';

const {ENTITY_TYPE, PARTITION_SERVICE_VALUE} = PARTITION_SERVICE_SHARED;
const GROUP_RETIRING_LOG_MSG = 'Partition membership change refused: the ' +
  'group is being retired as a unit by its durable workflow record';

// The partition as a caller of the group-neutral admission owner (design R3
// section 1.6, decision D4): its identity, its logger and its own record
// fields.
function admissionGroupOf(service) {
  return {
    groupId: service.partitionId,
    localReplicaIdentity: service.replicaId,
    logger: service.logger,
    logContext: {partitionId: service.partitionId},
  };
}

function reservePartitionRaftPeerIdentity(
  service,
  joiningReplicaIdentity,
) {
  return reserveGroupPeerIdentity(admissionGroupOf(service),
    joiningReplicaIdentity);
}

// The port-shaped refusal of any membership change of a group its durable
// record retires as a unit (group-retirement-members.js froze its members),
// or null. The one fence every partition conf change passes. It reads the
// cache and is the one cache read on the admission path: an explicit,
// refuse-only exemption owned by the group-retirement owner (it can refuse an
// admission, never grant one; lead decision 2026-11-02, recorded as an R17
// finding for the projection-authority census).
function groupRetiringRefusal(service) {
  return isGroupRetiringInView(service.systemTableCache, service.partitionId) ?
    Object.freeze({outcome: RAFT_OPERATION_OUTCOME.CORE_REFUSED,
      reason: RAFT_MEMBERSHIP_CHANGE_REFUSAL.GROUP_RETIRING,
      retryable: false, recoveryRequired: false}) : null;
}

/**
 * The partition's one path to admitting a peer into its raft configuration,
 * through the group-neutral admission owner: only the leader proposes, a
 * member or a replica that is not the leader is a typed no-op, and every
 * decision is recorded as what the port answered. Its one caller is the
 * admission request owner (partition-replica-admission.js), which supplies
 * the node from the committed replica operation: the admission commits that
 * node (the admission context), and the peer is addressed from it.
 * @param {Object} service - The partition service.
 * @param {Object} peer - {replicaIdentity, nodeId}.
 * @return {Object} The frozen admission record.
 */
function resolvePartitionPeerEndpoint(peer) {
  let nodeId = peer.nodeId ?? null;
  if (!nodeId && peer.peerAddress) {
    nodeId = AddressManager.getInstance()
      .nodeIdOfProjectedAddress(peer.peerAddress);
  }
  let peerAddress = peer.peerAddress ?? null;
  if (!peerAddress && nodeId) {
    peerAddress = AddressManager.getInstance().format(
      nodeId,
      ENTITY_TYPE.PARTITION,
      peer.replicaIdentity,
    );
  }
  return {
    replicaIdentity: peer.replicaIdentity,
    nodeId,
    peerAddress,
  };
}

function admitPartitionRaftPeer(service, peer) {
  const retiring = groupRetiringRefusal(service);
  if (retiring) {
    const refused = Object.freeze({replicaIdentity: peer?.replicaIdentity,
      ...admissionOfPortAnswer(retiring)});
    service.logger?.warn?.(GROUP_RETIRING_LOG_MSG, {
      partitionId: service.partitionId,
      change: RAFT_MEMBERSHIP_OPERATION.ADD_PEER, ...refused});
    return refused;
  }
  return admitGroupPeer(
    service.raft,
    admissionGroupOf(service),
    resolvePartitionPeerEndpoint(peer),
  );
}

/**
 * Admit a learner replica into the partition's Raft configuration through the
 * group-neutral admission owner (WP-P ADMIT).
 * @param {Object} service - The partition service.
 * @param {Object} peer - {replicaIdentity, nodeId, peerAddress?}.
 * @return {Object} The frozen admission record.
 */
function admitPartitionRaftLearner(service, peer) {
  const retiring = groupRetiringRefusal(service);
  if (retiring) {
    const refused = Object.freeze({replicaIdentity: peer?.replicaIdentity,
      ...admissionOfPortAnswer(retiring)});
    service.logger?.warn?.(GROUP_RETIRING_LOG_MSG, {
      partitionId: service.partitionId,
      change: RAFT_MEMBERSHIP_OPERATION.ADD_LEARNER, ...refused});
    return refused;
  }
  if (peer?.replicaIdentity) {
    reservePartitionRaftPeerIdentity(service, peer.replicaIdentity);
  }
  return admitGroupLearner(
    service.raft,
    admissionGroupOf(service),
    resolvePartitionPeerEndpoint(peer),
  );
}

/**
 * Evaluate the fixed-c0 learner catch-up predicate on the partition leader's
 * Raft port (WP-P LEARNER_CAUGHT_UP).
 * @param {Object} service - The partition service.
 * @param {Object} request - {operationId, replicaIdentity, requestKind?}.
 * @return {Object} The port answer.
 */
function evaluatePartitionLearnerCatchUp(service, request) {
  if (request?.replicaIdentity) {
    reservePartitionRaftPeerIdentity(service, request.replicaIdentity);
  }
  return evaluateGroupLearnerCatchUp(service.raft, request);
}

function extractPromotionItemIdentity(item) {
  if (typeof item === 'string' && item.length > 0) return item;
  if (!item || typeof item !== 'object') return null;
  if (typeof item.replicaIdentity === 'string' &&
      item.replicaIdentity.length > 0) {
    return item.replicaIdentity;
  }
  if (typeof item.replicaId === 'string' && item.replicaId.length > 0) {
    return item.replicaId;
  }
  return null;
}

function extractPartitionPromotionIdentities(request) {
  const candidates = [];
  const lists = [
    request?.promoteReplicaIds,
    request?.replicaIdentities,
    request?.promotions,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const id = extractPromotionItemIdentity(item);
      if (id) candidates.push(id);
    }
  }
  const single = extractPromotionItemIdentity(request);
  if (single) candidates.push(single);
  return [...new Set(candidates)];
}

function isNonEmptyOperationId(id) {
  return typeof id === 'string' && id.length > 0;
}

function resolvePartitionGrowthOperationIds(request) {
  if (!request) return [];
  const promotionIds = Array.isArray(request.promotions) ?
    request.promotions.map((item) => item?.operationId) : [];
  const explicitIds = Array.isArray(request.operationIds) ?
    request.operationIds : [];
  const candidates = [request.operationId, ...explicitIds, ...promotionIds];
  return [...new Set(candidates.filter(isNonEmptyOperationId))];
}

function resolvePartitionExpectedBaseConfig(request) {
  if (typeof request?.expectedBaseConfig === 'string') {
    return request.expectedBaseConfig;
  }
  if (typeof request?.expectedEpoch === 'string') {
    return request.expectedEpoch;
  }
  if (typeof request?.baseConfigurationDigest === 'string') {
    return request.baseConfigurationDigest;
  }
  return null;
}

/**
 * Propose an odd-arity learner growth promotion on the partition leader's
 * Raft port (WP-P GROWTH_PROMOTE).
 * @param {Object} service - The partition service.
 * @param {Object} request - {operationId?, operationIds?, promoteReplicaIds?,
 *   promotions?, expectedBaseConfig?, expectedEpoch?}.
 * @return {Object} The port turn or retiring refusal.
 */
function proposePartitionGrowthPromote(service, request) {
  const retiring = groupRetiringRefusal(service);
  if (retiring) {
    return settledTurn(retiring);
  }
  const promoteReplicaIds = extractPartitionPromotionIdentities(request);
  for (const replicaIdentity of promoteReplicaIds) {
    reservePartitionRaftPeerIdentity(service, replicaIdentity);
  }
  const operationIds = resolvePartitionGrowthOperationIds(request);
  const operationId = request?.operationId ?
    request.operationId : (operationIds[0] || null);
  return proposeGroupGrowthPromote(service.raft, {
    ...request,
    operationId,
    operationIds,
    promoteReplicaIds,
    expectedBaseConfig: resolvePartitionExpectedBaseConfig(request),
  });
}

/**
 * Propose a target learner promotion for an in-flight partition REPLACE
 * (WP-P REPLACE_PROMOTE).
 * @param {Object} service - The partition service.
 * @param {Object} request - {operationId, targetReplicaIdentity,
 *   sourceReplicaIdentity, targetVoterCount?}.
 * @return {Object} The port turn or retiring refusal.
 */
function proposePartitionReplacePromote(service, request) {
  const retiring = groupRetiringRefusal(service);
  if (retiring) {
    return settledTurn(retiring);
  }
  if (request?.targetReplicaIdentity) {
    reservePartitionRaftPeerIdentity(service, request.targetReplicaIdentity);
  }
  if (request?.sourceReplicaIdentity) {
    reservePartitionRaftPeerIdentity(service, request.sourceReplicaIdentity);
  }
  return proposeGroupReplacePromote(service.raft, request);
}

/**
 * Record a tenure withdrawal tombstone for an operation's learner promotion
 * before deciding whether a promotion is already in the Raft log
 * (WP-P WITHDRAW_PROMOTION).
 * @param {Object} service - The partition service.
 * @param {Object} request - {operationId, replicaIdentity}.
 * @return {Object} The port answer.
 */
function withdrawPartitionPromotion(service, request) {
  const promoteReplicaIds = extractPartitionPromotionIdentities(request);
  for (const replicaIdentity of promoteReplicaIds) {
    reservePartitionRaftPeerIdentity(service, replicaIdentity);
  }
  return withdrawGroupPromotion(service.raft, {
    ...request,
    ...(promoteReplicaIds.length > 0 ? {promoteReplicaIds} : {}),
  });
}

/**
 * Propose removal of a learner from the partition's Raft configuration,
 * refusing NOT_LEARNER if the replica is a voter (WP-P REMOVE_LEARNER).
 * @param {Object} service - The partition service.
 * @param {Object} request - {operationId?, replicaIdentity}.
 * @return {Object} The port turn or retiring refusal.
 */
function removePartitionRaftLearner(service, request) {
  const retiring = groupRetiringRefusal(service);
  if (retiring) {
    return settledTurn(retiring);
  }
  if (request?.replicaIdentity) {
    reservePartitionRaftPeerIdentity(service, request.replicaIdentity);
  }
  return proposeGroupRemoveLearner(service.raft, request);
}

// The row-driven retirements (REMOVE_PEER) the port deferred, by the change
// proposed: re-proposed when a configuration change settles or this replica
// gains leadership, like a deferred admission (verification V2). Removing a
// peer that is no longer a member is a raft no-op, so a repeat is harmless.
const RETIREMENTS_DEFERRED = new WeakMap();

function retirementsDeferredOf(service) {
  if (!RETIREMENTS_DEFERRED.has(service)) {
    RETIREMENTS_DEFERRED.set(service, new Map());
  }
  return RETIREMENTS_DEFERRED.get(service);
}

function trackRetirement(service, change, answered) {
  const key = change.replicaIdentity ?? change.peerAddress;
  if (REDRIVEN_ADMISSION_OUTCOMES.has(
    admissionOfPortAnswer(answered).outcome)) {
    retirementsDeferredOf(service).set(key, change);
  } else {
    retirementsDeferredOf(service).delete(key);
  }
}

/**
 * Propose one row-driven REMOVE_PEER through the port, remembering it when
 * the port deferred it (the core held an unapplied change).
 * @param {Object} service - The partition service.
 * @param {Object} change - The REMOVE_PEER change.
 * @return {Object} The port's turn (raft-rs-turn-answer.js), or the group's
 *   retiring refusal settled without one.
 */
function proposePeerRetirement(service, change) {
  const retiring = groupRetiringRefusal(service);
  if (retiring) {
    retirementsDeferredOf(service).delete(
      change.replicaIdentity ?? change.peerAddress);
    return settledTurn(retiring);
  }
  const answered = service.raft.proposeConfChange(change);
  if (answered.settled) {
    trackRetirement(service, change, answered.result);
  } else {
    answered.pending.then((settled) => trackRetirement(service, change, settled),
      (error) => trackRetirement(service, change, {reason: error?.message}));
  }
  return answered;
}

/**
 * The deferred row-driven retirements, handed over and forgotten.
 * @param {Object} service - The partition service.
 * @return {Array<Object>} The REMOVE_PEER changes.
 */
function takeDeferredRetirements(service) {
  const deferred = retirementsDeferredOf(service);
  const taken = [...deferred.values()];
  deferred.clear();
  return taken;
}

/**
 * The admissions this replica proposed or deferred since a configuration
 * change last settled, handed over and forgotten (committed-read amendment
 * 1, section 3.5; verification V2).
 * @param {Object} service - The partition service.
 * @return {Set<string>} The replica identities.
 */
function takeAdmissionsInFlight(service) {
  return takeGroupAdmissionsInFlight(service.raft);
}

/**
 * The leadership-transfer abort window of the group, maximised over its
 * replica indices: raft-rs aborts a transfer after the leader's
 * election_timeout, which each replica derives from its own jittered timing.
 * @param {Object} service - The partition service.
 * @return {number|null} Milliseconds, or null when the timing is unknown.
 */
function leadershipTransferWindowMaxMsOf(service) {
  const timing = service.raftTimingConfig;
  const replicaIds = Array.isArray(service.replicaIds) ?
    service.replicaIds : [];
  if (!timing || replicaIds.length === 0) {
    return null;
  }
  let windowMs = 0;
  for (const replicaId of replicaIds) {
    const {electionMinMs} = computeReplicaElectionTimeouts({
      replicaId,
      replicaIds,
      baseElectionMinMs: timing.baseElectionMinMs,
      baseElectionMaxMs: timing.baseElectionMaxMs,
      electionJitterPerReplicaMs:
        PARTITION_SERVICE_VALUE.ELECTION_JITTER_PER_REPLICA_MS,
    });
    windowMs = Math.max(windowMs, recoveryRetryWindowMsOf({
      ...timing,
      electionMinMs,
    }));
  }
  return windowMs > 0 ? windowMs : null;
}

// The named voter's state in one committed-membership answer: a voter of
// the incoming or outgoing configuration, absent, or unresolved when an id of
// the configuration has no identity this replica reserved.
function voterMembershipStateOf(answer, sourceReplicaIdentity) {
  let unresolved = false;
  for (const peerId of [...answer.voters, ...answer.votersOutgoing]) {
    const identity = answer.identities[peerId];
    if (identity === sourceReplicaIdentity) {
      return PARTITION_REPLICA_MEMBERSHIP_STATE.VOTER;
    }
    if (typeof identity !== 'string' || identity.length === 0) {
      unresolved = true;
    }
  }
  return unresolved ?
    PARTITION_REPLICA_MEMBERSHIP_STATE.UNRESOLVED :
    PARTITION_REPLICA_MEMBERSHIP_STATE.ABSENT;
}

/**
 * This replica's own committed configuration and leadership, read through
 * its port's one committed-membership read (a witness read: this replica's
 * own applied configuration, whether it leads or not), with the named
 * voter's state in it. Never a row. The observation carries the applied
 * index of the answered configuration and the participation gate, so its
 * reader can tell a replica still below its gate (owner decision O1, B12).
 * @param {Object} service - The partition service (the witness replica).
 * @param {string} sourceReplicaIdentity - The voter asked about.
 * @return {Promise<Object>} Frozen observation.
 */
async function readPartitionReplicaMembership(service, sourceReplicaIdentity) {
  const answer = await readPartitionCommittedMembership(service);
  if (answer?.kind !== COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED) {
    return Object.freeze({
      state: PARTITION_REPLICA_MEMBERSHIP_STATE.UNAVAILABLE,
      replicaId: service?.replicaId || null,
      reason: answer?.reason || null,
    });
  }
  return Object.freeze({
    state: voterMembershipStateOf(answer, sourceReplicaIdentity),
    replicaId: service.replicaId,
    partitionId: service.partitionId,
    term: answer.term,
    commitIndex: answer.commitIndex,
    appliedIndex: answer.appliedIndex,
    gateOpen: answer.gateOpen,
    leaderReplicaId: answer.leaderId ?? null,
    // The answered configuration's voters by replica identity (null for an
    // id this replica has not reserved), so a reader can ask each voter to
    // corroborate the answer's term and leader (fix-f7, V1).
    voterReplicaIds: replicaIdentitiesOf(answer, answer.voters),
    learnerReplicaIds: replicaIdentitiesOf(
      answer,
      [...new Set([...(answer.learners || []), ...(answer.learnersNext || [])])],
    ),
    votersOutgoingReplicaIds: replicaIdentitiesOf(answer, answer.votersOutgoing),
    role: projectReplicaRole(answer, sourceReplicaIdentity),
    transferWindowMaxMs: leadershipTransferWindowMaxMsOf(service),
  });
}

/**
 * The partition's one committed-membership read: a witness read of this
 * replica's own applied configuration through its port, as the port
 * answered it (COMMITTED or a typed refusal), or null without a port.
 * @param {Object} service - The partition service.
 * @param {string} [purpose] - The authority requested from the native port.
 * @return {Promise<Object|null>} The frozen answer.
 */
async function readPartitionCommittedMembership(service,
  purpose = COMMITTED_MEMBERSHIP_READ_PURPOSE.WITNESS) {
  const read = service?.raft?.[RAFT_OPERATION.READ_COMMITTED_MEMBERSHIP];
  return typeof read === 'function' ? read({purpose}) : null;
}

function replicaIdentitiesOf(answer, peerIds) {
  return Object.freeze(peerIds.map((peerId) => {
    const identity = answer.identities[peerId];
    return typeof identity === 'string' && identity.length > 0 ?
      identity : null;
  }));
}

/**
 * Propose the removal of one voter through this replica's port: reserve its
 * identity (so the proposal names a raft peer this replica can address),
 * then REMOVE_PEER in the port's canonical shape. Only the leader's port
 * takes it: a follower answers NOT_LEADER naming the leader (round 2 F-1),
 * so the caller addresses the leader. Removing a non-member is a no-op, so
 * a repeat is harmless. The answer is what the port said.
 * @param {Object} service - The partition service.
 * @param {string} replicaIdentity - The voter to remove.
 * @return {Promise<Object>} {outcome, portOutcome, reason,
 *   leaderReplicaId?}.
 */
async function retirePartitionRaftPeer(service, replicaIdentity) {
  const retiring = groupRetiringRefusal(service);
  if (retiring) {
    return Object.freeze(admissionOfPortAnswer(retiring));
  }
  const reservation = reservePartitionRaftPeerIdentity(
    service, replicaIdentity);
  if (reservation.outcome !== RAFT_MEMBERSHIP_RESERVATION_OUTCOME.RESERVED) {
    return Object.freeze({
      outcome: RAFT_MEMBERSHIP_ADMISSION_OUTCOME.REFUSED,
      portOutcome: null,
      reason: reservation.reason || reservation.outcome,
    });
  }
  let answered;
  try {
    answered = await turnChainValue(service.raft.proposeConfChange({
      type: RAFT_MEMBERSHIP_OPERATION.REMOVE_PEER,
      replicaIdentity,
    }));
  } catch (error) {
    answered = {reason: error?.message || String(error)};
  }
  return Object.freeze(admissionOfPortAnswer(answered));
}

export {
  admitPartitionRaftLearner,
  admitPartitionRaftPeer,
  evaluatePartitionLearnerCatchUp,
  proposePartitionGrowthPromote,
  proposePartitionReplacePromote,
  proposePeerRetirement,
  readPartitionCommittedMembership,
  readPartitionReplicaMembership,
  removePartitionRaftLearner,
  reservePartitionRaftPeerIdentity,
  retirePartitionRaftPeer,
  takeAdmissionsInFlight,
  takeDeferredRetirements,
  withdrawPartitionPromotion,
};
