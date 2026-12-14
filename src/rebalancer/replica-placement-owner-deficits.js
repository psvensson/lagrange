// The placement deficit model of the one replica placement owner (quest
// replica-placement-admission-owner, design section 2.6): a pure function
// of committed inputs - the committed node answer and a partition's declared
// replication factor and replica rows - that names at most one move per
// partition, in severity order FAILED_OR_DEAD > UNDER_REPLICATED (fewer
// live voters than declared: ADD) > HOST_SPREAD (enough voters on too few
// declared hosts, co-located voters included: a count-neutral REPLACE) >
// SURPLUS. Spread is counted in declared hosts (NODES.host_id,
// read only through readNodeHostIdentity). Eligibility is per target: a node
// without a valid READY lease or declared host cannot receive replicas.
// Existing members keep their occupancy while their authority is unresolved.
// The copy source of a copy is the partition's current
// Raft leader (WP-A). REBALANCE (load and affinity scoring) stays with the
// target scorer and is not derived here.
import {projectNodeLivenessSemantics} from
  '../control-plane/node-liveness-semantic-projection.js';
import {SERVE_ELIGIBILITY_STATE} from '../control-plane/serve-eligibility-record-decision.js';
import {NODE_HOST_IDENTITY_STATE, readNodeHostIdentity} from
  '../topology/node-host-identity.js';
import {
  COLUMN,
  NODE_STATE,
  SERVICE_STATUS,
  STATE,
  TABLES,
  isPartitionCleanupServiceRow,
} from '../constants/index.js';
import {durableRowVersion} from '../utils/replica-lifecycle-version.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {
  isCatchupLearnerRaftRole,
  isVoterRaftRole,
} from '../raft/replica-voter-readiness.js';
import {STATE_ABSENT, readLowerStateField} from '../utils/state-field-read.js';
import {isFailedCreateCleanupToken} from './failed-create-cleanup-token.js';
import {
  matchesOrphanedPreActiveFailedCreateRow,
  matchesOrphanedPreActiveVoterFailedCreateRow,
} from './replica-placement-owner-orphaned-create.js';
import {OperationType} from './replica-operation-progress.js';
import {ReplicaStatus} from './replica-status.js';
import {
  PLACEMENT_DEFICIT_KIND as KIND,
  PLACEMENT_MOVE_TYPE,
  PLACEMENT_REPAIR_DEFICIT_KINDS,
  PLACEMENT_WAITING_REASON as WAITING,
} from './replica-placement-owner-constants.js';
import {classifyPlacementClass, resolveVoterTarget} from './replica-placement-owner-order.js';
import {
  compareText,
  findRetainedCopyTarget,
  findTargetNode,
  partitionNodeKeyOf,
  targetNodeOf,
} from './replica-placement-owner-target-selection.js';

const SKIPPED_PARTITION_STATUSES = Object.freeze(new Set(['splitting', 'merging']));
const EXCLUDED_INACTIVE_EPOCH_REASON = 'inactive_partition_epoch';
const EXCLUDED_RETIRING_GROUP_REASON = 'group_retiring';
const PARTITION_ROW_ELIGIBLE = Object.freeze({excluded: false, reason: null});

function buildExcludedPartitionRow(reason) {
  return Object.freeze({excluded: true, reason});
}

function isPreCutoverPendingEpochPartition(partitionRow, tableRow) {
  if (!partitionRow || !tableRow) return false;
  const activeVersion = Number(tableRow.active_partition_version);
  const pendingVersion = Number(tableRow.pending_partition_version);
  const rowVersion = Number(partitionRow.partition_version);
  return Number.isInteger(activeVersion) && activeVersion > 0 &&
    Number.isInteger(pendingVersion) && pendingVersion > activeVersion &&
    Number.isInteger(rowVersion) && rowVersion === pendingVersion;
}

function resolvePartitionRowExclusion(partitionRow, tableRow, isRetiring = false) {
  const status = readLowerStateField(partitionRow[COLUMN.STATUS]);
  if (SKIPPED_PARTITION_STATUSES.has(status)) {
    return buildExcludedPartitionRow(status);
  }
  if (isRetiring === true) {
    return buildExcludedPartitionRow(EXCLUDED_RETIRING_GROUP_REASON);
  }
  if (!tableRow) return PARTITION_ROW_ELIGIBLE;
  const activeVersion = Number(tableRow.active_partition_version);
  const rowVersion = Number(partitionRow.partition_version);
  if (Number.isInteger(activeVersion) && activeVersion > 0 &&
      Number.isInteger(rowVersion) && rowVersion > 0 &&
      rowVersion !== activeVersion) {
    return buildExcludedPartitionRow(EXCLUDED_INACTIVE_EPOCH_REASON);
  }
  return PARTITION_ROW_ELIGIBLE;
}

function readPartitionPlacementRowsFromCache(systemTableCache) {
  const servicesByPartition = new Map();
  for (const row of systemTableCache.getAll(TABLES.SERVICES) || []) {
    const partitionId = row[COLUMN.PARTITION_ID];
    if (!partitionId) continue;
    const list = servicesByPartition.get(partitionId) || [];
    list.push(row);
    servicesByPartition.set(partitionId, list);
  }
  const tablesById = new Map();
  for (const row of systemTableCache.getAll(TABLES.TABLES) || []) {
    const tableId = row[COLUMN.TABLE_ID];
    if (tableId) tablesById.set(tableId, row);
  }
  return {
    partitionRows: systemTableCache.getAll(TABLES.PARTITIONS) || [],
    servicesByPartition,
    tablesById,
  };
}

const IN_FLIGHT_LEARNER_STATUSES = Object.freeze(new Set([
  ReplicaStatus.PENDING,
  ReplicaStatus.CREATING,
  ReplicaStatus.SYNCING,
]));
const NON_LIVE_SERVICE_STATUSES = Object.freeze(new Set([
  ReplicaStatus.REMOVING,
  ReplicaStatus.REMOVED,
  ReplicaStatus.FAILED,
  SERVICE_STATUS.STOPPED,
]));

const PLACEMENT_DEFICIT_STATE = Object.freeze({
  NONE: 'NONE',
  CANDIDATE: 'CANDIDATE',
  WAITING: 'WAITING',
});
const NONE = Object.freeze({state: PLACEMENT_DEFICIT_STATE.NONE});

function observesCommittedNodeLoss(row) {
  const boot = row[COLUMN.BOOT_INCARNATION];
  if (!Number.isSafeInteger(boot) || boot <= 0) return false;
  const status = row[COLUMN.STATUS];
  if (status === NODE_STATE.FAILED || status === NODE_STATE.STOPPED) return true;
  return row[COLUMN.CONNECTION_STATE] === STATE.DISCONNECTED &&
    row[COLUMN.READY_LEASE_EXPIRES_AT] === null;
}

/**
 * The per-target eligibility of the committed node answer at nowMs: a node
 * is an eligible target while its READY lease is valid (status ACTIVE and
 * lease unexpired) and its host is declared.
 * @param {Object} input - {nodeRows, nowMs}.
 * @return {Object} Eligible target hosts, incumbent host declarations and
 *   positive loss observations, all from the same committed node answer.
 */
function buildPlacementNodeEligibility({nodeRows, nowMs}) {
  const hostOfNode = new Map();
  const declaredHosts = new Map();
  const lostNodeIds = new Set();
  const nodeBoots = new Map();
  for (const nodeRow of nodeRows) {
    const nodeId = nodeRow[COLUMN.NODE_ID];
    if (typeof nodeId !== 'string') continue;
    const boot = nodeRow[COLUMN.BOOT_INCARNATION];
    if (Number.isSafeInteger(boot) && boot > 0) nodeBoots.set(nodeId, boot);
    if (observesCommittedNodeLoss(nodeRow)) lostNodeIds.add(nodeId);
    const host = readNodeHostIdentity(nodeRow);
    if (host.state !== NODE_HOST_IDENTITY_STATE.DECLARED) continue;
    declaredHosts.set(nodeId, host.hostId);
    if (projectNodeLivenessSemantics({nodeRow, nowMs}).projection.readyNow === true) {
      hostOfNode.set(nodeId, host.hostId);
    }
  }
  return Object.freeze({hostOfNode, declaredHosts, lostNodeIds, nodeBoots,
    eligibleNodeIds: Object.freeze([...hostOfNode.keys()].sort(compareText)),
    eligibleHostIds: Object.freeze(new Set(hostOfNode.values()))});
}

/**
 * The committed node inputs of one pass, from the node authority's one
 * committed read (ServeEligibilityOwner.answerCommittedNodes(), whose
 * `formation` is the formation latch's answer, precondition P4): the
 * per-target eligibility and the formation answer from the same position,
 * or NODE_AUTHORITY_UNAVAILABLE, cleared by that owner's notification.
 * @param {Object} nodeAuthority - {answerCommittedNodes()}.
 * @param {number} nowMs - The pass's time for READY-lease validity.
 * @return {Object} Frozen {state: READY, epoch, formation, eligibility} or
 *   {state: UNAVAILABLE, reason}.
 */
function readPlacementNodeInputs(nodeAuthority, nowMs) {
  const answer = nodeAuthority.answerCommittedNodes();
  if (answer.state !== SERVE_ELIGIBILITY_STATE.READY) {
    return Object.freeze({state: SERVE_ELIGIBILITY_STATE.UNAVAILABLE,
      reason: WAITING.NODE_AUTHORITY_UNAVAILABLE});
  }
  return Object.freeze({state: SERVE_ELIGIBILITY_STATE.READY, epoch: answer.epoch,
    formation: answer.formation,
    eligibility: buildPlacementNodeEligibility({nodeRows: answer.nodeRows, nowMs})});
}

function isLearnerReplica(replica) {
  return replica.isLearner === true || isCatchupLearnerRaftRole(replica.role);
}

function isVoterRole(role) {
  return isVoterRaftRole(role);
}

function isFailedNonVoterCreateRow(row) {
  const status = readLowerStateField(row?.[COLUMN.STATUS]);
  if (status !== ReplicaStatus.FAILED) return false;
  const role = readLowerStateField(row?.[COLUMN.RAFT_ROLE]);
  if (isVoterRaftRole(role)) return false;
  const previousState = readLowerStateField(row?.previous_state);
  return (
    isFailedCreateCleanupToken(row?.cleanup_token) ||
    IN_FLIGHT_LEARNER_STATUSES.has(previousState) ||
    (previousState !== SERVICE_STATUS.ACTIVE &&
      !isCatchupLearnerRaftRole(role) &&
      role === STATE_ABSENT)
  );
}

function isNeverActiveFailedVoterCreateRow(row) {
  const status = readLowerStateField(row?.[COLUMN.STATUS]);
  if (status !== ReplicaStatus.FAILED) return false;
  const role = readLowerStateField(row?.[COLUMN.RAFT_ROLE]);
  if (!isVoterRaftRole(role)) return false;
  const previousState = readLowerStateField(row?.previous_state);
  if (previousState === SERVICE_STATUS.ACTIVE) return false;
  return (
    isFailedCreateCleanupToken(row?.cleanup_token) ||
    IN_FLIGHT_LEARNER_STATUSES.has(previousState)
  );
}

function areAllPresentRowsNeverActiveFailedCreates(serviceRows) {
  let presentCount = 0;
  for (const row of serviceRows) {
    if (shouldSkipServiceRow(row, false)) continue;
    presentCount += 1;
    if (!isFailedNonVoterCreateRow(row) && !isNeverActiveFailedVoterCreateRow(row)) {
      return false;
    }
  }
  return presentCount > 0;
}

function shouldSkipServiceRow(row, isBusy) {
  if (isPartitionCleanupServiceRow(row)) return true;
  const status = row[COLUMN.STATUS];
  if (status === ReplicaStatus.REMOVING || status === ReplicaStatus.REMOVED) {
    return true;
  }
  const role = row[COLUMN.RAFT_ROLE];
  return isBusy && (isCatchupLearnerRaftRole(role) || IN_FLIGHT_LEARNER_STATUSES.has(status));
}

function classifyFailedCreateServiceRow(row, requiresUnfoundedLedger = false) {
  const replicaId = row[COLUMN.REPLICA_ID];
  const nodeId = row[COLUMN.NODE_ID];
  if (typeof replicaId !== 'string' || typeof nodeId !== 'string') return null;
  return {
    replicaId,
    nodeId,
    failedCreate: true,
    ...(requiresUnfoundedLedger ? {requiresUnfoundedLedger: true} : {}),
    createdAt: row[COLUMN.CREATED_AT],
    cleanupToken: row.cleanup_token ?? null,
  };
}

function classifyServiceRow(row, promotedVoterReplicaIds = null) {
  const replicaId = row[COLUMN.REPLICA_ID];
  const nodeId = row[COLUMN.NODE_ID];
  if (typeof replicaId !== 'string' || typeof nodeId !== 'string') return null;
  const rawRole = row[COLUMN.RAFT_ROLE];
  const role =
    promotedVoterReplicaIds?.has(replicaId) === true &&
    isCatchupLearnerRaftRole(rawRole) ?
      RAFT_ROLE.FOLLOWER :
      rawRole;
  const status = row[COLUMN.STATUS];
  const isLearner = isCatchupLearnerRaftRole(role) ||
    (!isVoterRole(role) && IN_FLIGHT_LEARNER_STATUSES.has(status));
  const activeVoter = status === SERVICE_STATUS.ACTIVE && isVoterRole(role);
  const caughtUp = isLearner && status === SERVICE_STATUS.ACTIVE &&
    row.caught_up !== false && row.caughtUp !== false;
  return {
    replicaId,
    nodeId,
    role,
    isLearner,
    caughtUp,
    failed: status === ReplicaStatus.FAILED || status === SERVICE_STATUS.STOPPED,
    operationalVoter: activeVoter,
    createdAt: row[COLUMN.CREATED_AT],
    lifecycleVersion: durableRowVersion(row),
    ...(!isLearner && !isVoterRole(role) ? {unresolvedRole: true} : {}),
    isLeader: activeVoter && role === RAFT_ROLE.LEADER,
  };
}

function classifyOrphanedFailedVoterServiceRow(row) {
  const replicaId = row[COLUMN.REPLICA_ID];
  const nodeId = row[COLUMN.NODE_ID];
  if (typeof replicaId !== 'string' || typeof nodeId !== 'string') return null;
  return {
    replicaId,
    nodeId,
    role: row[COLUMN.RAFT_ROLE],
    isLearner: false,
    caughtUp: false,
    failed: true,
    operationalVoter: false,
    createdAt: row[COLUMN.CREATED_AT],
    lifecycleVersion: durableRowVersion(row),
    isLeader: false,
  };
}

function classifyPartitionReplicaRow(
  row,
  isBusy,
  promotedVoterReplicaIds,
  allowFailedVoterCreateCleanup,
  orphanedFailedCreateAttempts = null,
) {
  if (shouldSkipServiceRow(row, isBusy)) return null;
  if (isFailedNonVoterCreateRow(row)) {
    return isBusy === true ? null : classifyFailedCreateServiceRow(row);
  }
  if (isBusy !== true &&
      matchesOrphanedPreActiveFailedCreateRow(row, orphanedFailedCreateAttempts)) {
    return classifyFailedCreateServiceRow(row);
  }
  if (isBusy !== true &&
      matchesOrphanedPreActiveVoterFailedCreateRow(row, orphanedFailedCreateAttempts)) {
    return classifyOrphanedFailedVoterServiceRow(row);
  }
  if (allowFailedVoterCreateCleanup && isNeverActiveFailedVoterCreateRow(row)) {
    return classifyFailedCreateServiceRow(row, true);
  }
  return classifyServiceRow(row, promotedVoterReplicaIds);
}

function buildPartitionReplicaRows(
  serviceRows,
  leaderNodeId,
  isBusy,
  promotedVoterReplicaIds = null,
  orphanedFailedCreateAttempts = null,
) {
  const allowFailedVoterCreateCleanup = isBusy !== true &&
    areAllPresentRowsNeverActiveFailedCreates(serviceRows);
  const filtered = [];
  for (const row of serviceRows) {
    const classified = classifyPartitionReplicaRow(
      row,
      isBusy,
      promotedVoterReplicaIds,
      allowFailedVoterCreateCleanup,
      orphanedFailedCreateAttempts,
    );
    if (classified !== null) filtered.push(classified);
  }
  if (!filtered.some((r) => r.isLeader) && typeof leaderNodeId === 'string') {
    const leaderRow = filtered.find((r) =>
      r.operationalVoter === true && r.nodeId === leaderNodeId);
    if (leaderRow) leaderRow.isLeader = true;
  }
  return filtered;
}

function retainedReplicasOf(replicaRows, eligibility) {
  return replicaRows.filter((replica) => replica.failed !== true &&
    !eligibility.lostNodeIds.has(replica.nodeId));
}

function isOnEligibleHost(replica, eligibility) {
  return eligibility.hostOfNode.has(replica.nodeId);
}

function hostCountsOf(replicas, eligibility) {
  const counts = new Map();
  for (const replica of replicas) {
    const hostId = eligibility.declaredHosts.get(replica.nodeId);
    if (hostId === undefined) continue;
    counts.set(hostId, (counts.get(hostId) ?? 0) + 1);
  }
  return counts;
}

function isLiveServiceRowForHostedCount(row, lostNodeIds, failedCreateReplicaIds = null) {
  if (!row || isPartitionCleanupServiceRow(row)) return false;
  const nodeId = row[COLUMN.NODE_ID];
  if (typeof nodeId !== 'string' || nodeId.length === 0) return false;
  if (lostNodeIds?.has(nodeId)) return false;
  const replicaId = row[COLUMN.REPLICA_ID];
  if (typeof replicaId === 'string' && failedCreateReplicaIds?.has(replicaId)) return false;
  const status = readLowerStateField(row[COLUMN.STATUS]);
  if (NON_LIVE_SERVICE_STATUSES.has(status)) return false;
  return !isFailedNonVoterCreateRow(row);
}

function addCountedNodeReplica(counts, countedPartitionNodes, partitionId, nodeId) {
  counts.set(nodeId, (counts.get(nodeId) ?? 0) + 1);
  countedPartitionNodes.add(partitionNodeKeyOf(partitionId, nodeId));
}

function addUncountedInFlightCopies(counts, countedPartitionNodes, occupancyCopies, lostNodeIds) {
  if (!Array.isArray(occupancyCopies)) return;
  for (const copy of occupancyCopies) {
    const partitionId = copy?.partitionId;
    const nodeId = copy?.targetNodeId;
    if (typeof partitionId !== 'string' || typeof nodeId !== 'string') continue;
    if (lostNodeIds?.has(nodeId)) continue;
    if (countedPartitionNodes.has(partitionNodeKeyOf(partitionId, nodeId))) continue;
    addCountedNodeReplica(counts, countedPartitionNodes, partitionId, nodeId);
  }
}

function countHostedReplicasByNode(inputsByPartition, eligibility, occupancyCopies = null) {
  const counts = new Map();
  const countedPartitionNodes = new Set();
  const lostNodeIds = eligibility?.lostNodeIds;
  for (const [partitionId, input] of inputsByPartition) {
    const failedCreateReplicaIds = new Set(
      (input.replicaRows || [])
        .filter((row) => row.failedCreate === true || row.failed === true)
        .map((row) => row.replicaId),
    );
    for (const row of input.serviceRows || []) {
      if (!isLiveServiceRowForHostedCount(row, lostNodeIds, failedCreateReplicaIds)) continue;
      addCountedNodeReplica(counts, countedPartitionNodes, partitionId, row[COLUMN.NODE_ID]);
    }
  }
  addUncountedInFlightCopies(counts, countedPartitionNodes, occupancyCopies, lostNodeIds);
  return counts;
}

// The replica to move off the most over-represented host: never the leader
// replica while a non-leader shares its host (design section 2.2).
function overRepresentedReplicaOf(live, eligibility) {
  const counts = hostCountsOf(live, eligibility);
  const ranked = [...live].sort((left, right) =>
    counts.get(eligibility.declaredHosts.get(right.nodeId)) -
      counts.get(eligibility.declaredHosts.get(left.nodeId)) ||
    Number(left.isLeader === true) - Number(right.isLeader === true) ||
    compareText(left.replicaId, right.replicaId));
  return ranked[0];
}

function moveOf(type, fields) {
  const move = {
    type,
    targetNodeId: fields.targetNodeId,
    replicaId: fields.replicaId ?? null,
    sourceReplicaId: fields.sourceReplicaId ?? null,
    copySourceNodeId: fields.copySourceNodeId ?? null,
  };
  if (fields.voterRetirement !== undefined) move.voterRetirement = fields.voterRetirement;
  if (fields.learnerRetirement !== undefined) move.learnerRetirement = fields.learnerRetirement;
  if (Array.isArray(fields.promoteReplicaIds)) {
    move.promoteReplicaIds = Object.freeze([...fields.promoteReplicaIds]);
  }
  return Object.freeze(move);
}

function candidateOf(context, deficitKind, move) {
  return Object.freeze({state: PLACEMENT_DEFICIT_STATE.CANDIDATE,
    candidate: Object.freeze({...context.summary, deficitKind,
      repair: PLACEMENT_REPAIR_DEFICIT_KINDS.has(deficitKind), move})});
}

function waitingOf(context, deficitKind, reason) {
  return Object.freeze({state: PLACEMENT_DEFICIT_STATE.WAITING,
    waiting: Object.freeze({...context.summary, deficitKind,
      repair: PLACEMENT_REPAIR_DEFICIT_KINDS.has(deficitKind), reason})});
}

// A copy reads from the current leader; with no known leader it waits.
function copyMoveOf(context, deficitKind, type, fields) {
  const requireUnusedHost =
    deficitKind === KIND.HOST_SPREAD || deficitKind === KIND.LEARNER_DEFICIT;
  const storageExcludedNodeIds = context.storageExcludedTargets ?
    new Set(context.storageExcludedTargets.keys()) : null;
  const target = context.retainedTargetNodeId ?
    findRetainedCopyTarget(context.live, context.eligibility, {
      requireUnusedHost,
      excludedTargetNodeIds: storageExcludedNodeIds,
      retainedTargetNodeId: context.retainedTargetNodeId,
    }) :
    targetNodeOf(context.live, context.eligibility, {
      requireUnusedHost,
      saturatedTargetNodeIds: context.saturatedTargetNodeIds,
      storageExcludedNodeIds,
      targetCapacityRanker: context.targetCapacityRanker,
      hostedReplicaCountsByNode: context.hostedReplicaCountsByNode,
      partitionId: context.summary.partitionId,
    });
  if (target === null) {
    // Only storage exclusions can hide an otherwise eligible target. Consult the
    // unranked choice only to attribute that refusal to its original reason.
    const anyTarget = storageExcludedNodeIds?.size ?
      findTargetNode(context.live, context.eligibility, {requireUnusedHost}) : null;
    return waitingOf(context, deficitKind, anyTarget === null ?
      WAITING.NO_ELIGIBLE_TARGET : context.storageExcludedTargets.get(anyTarget));
  }
  if (context.leader === undefined) {
    return waitingOf(context, deficitKind, WAITING.LEADER_UNKNOWN);
  }
  return candidateOf(context, deficitKind, moveOf(type, {...fields,
    targetNodeId: target, copySourceNodeId: context.leader.nodeId}));
}

function learnerRetirementDeficit(context, replica) {
  const nodeBootIncarnation = context.eligibility.nodeBoots.get(replica.nodeId);
  if (nodeBootIncarnation === undefined ||
      !Number.isSafeInteger(replica.createdAt) || replica.createdAt <= 0 ||
      !Number.isSafeInteger(replica.lifecycleVersion?.value)) {
    return waitingOf(context, KIND.DEAD_LEARNER, WAITING.INCUMBENT_AUTHORITY_UNAVAILABLE);
  }
  const learnerRetirement = Object.freeze({nodeBootIncarnation,
    replicaCreatedAt: replica.createdAt,
    lifecycleVersion: replica.lifecycleVersion.value,
    lifecycleVersionColumn: replica.lifecycleVersion.column});
  return candidateOf(context, KIND.DEAD_LEARNER, moveOf(OperationType.REMOVE,
    {targetNodeId: replica.nodeId, replicaId: replica.replicaId, learnerRetirement}));
}

function voterRetirementDeficit(context, kind, replica) {
  const nodeBootIncarnation = context.eligibility.nodeBoots.get(replica.nodeId);
  if (!isVoterRole(replica.role) || !Number.isSafeInteger(nodeBootIncarnation) ||
      !Number.isSafeInteger(replica.createdAt) || replica.createdAt <= 0) {
    return waitingOf(context, kind, WAITING.INCUMBENT_AUTHORITY_UNAVAILABLE);
  }
  const voterRetirement = Object.freeze({nodeBootIncarnation, replicaCreatedAt: replica.createdAt});
  return candidateOf(context, kind, moveOf(OperationType.REMOVE,
    {targetNodeId: replica.nodeId, replicaId: replica.replicaId, voterRetirement}));
}

function failedOrDeadDeficit(context) {
  const dead = context.voterRows.find((replica) =>
    !context.live.includes(replica));
  if (context.readyVoters.length >= context.replicationFactor) {
    return voterRetirementDeficit(context, KIND.FAILED_OR_DEAD, dead);
  }
  return copyMoveOf({...context, live: context.liveReplicas}, KIND.FAILED_OR_DEAD,
    OperationType.REPLACE, {sourceReplicaId: dead.replicaId});
}

function spreadDeficit(context) {
  const source = overRepresentedReplicaOf(context.live, context.eligibility);
  const others = context.liveReplicas.filter((replica) => replica !== source);
  return copyMoveOf({...context, live: others}, KIND.HOST_SPREAD,
    OperationType.REPLACE, {sourceReplicaId: source.replicaId});
}

function surplusDeficit(context) {
  const removed = overRepresentedReplicaOf(context.live, context.eligibility);
  return voterRetirementDeficit(context, KIND.SURPLUS, removed);
}

function promotableLearnersOf(liveLearners, liveVoters, eligibility) {
  const voterHosts = new Set(liveVoters.map((r) =>
    eligibility.declaredHosts.get(r.nodeId)));
  const seenHosts = new Set();
  const promotable = [];
  for (const learner of liveLearners) {
    if (learner.caughtUp === false) continue;
    const hostId = eligibility.hostOfNode.get(learner.nodeId);
    if (hostId === undefined || voterHosts.has(hostId) || seenHosts.has(hostId)) continue;
    seenHosts.add(hostId);
    promotable.push(learner);
  }
  return promotable;
}

function growthPromotionDeficit(context, voterTarget) {
  if (context.live.length >= voterTarget || context.readyVoters.length !== context.live.length) {
    return null;
  }
  const neededForNextOdd = context.live.length % 2 === 1 ? 2 : 1;
  if (context.live.length + neededForNextOdd > voterTarget) return null;
  const promotable = promotableLearnersOf(
    context.liveLearners, context.live, context.eligibility);
  if (promotable.length < neededForNextOdd) return null;
  if (context.leader === undefined) {
    return waitingOf(context, KIND.PROMOTION_READY, WAITING.LEADER_UNKNOWN);
  }
  const toPromote = promotable.slice(0, neededForNextOdd);
  return candidateOf(context, KIND.PROMOTION_READY, moveOf(
    PLACEMENT_MOVE_TYPE.GROWTH_PROMOTE,
    {
      targetNodeId: context.leader.nodeId,
      replicaId: toPromote[0].replicaId,
      sourceReplicaId: toPromote[1]?.replicaId ?? null,
      promoteReplicaIds: toPromote.map((r) => r.replicaId),
    },
  ));
}

function underVoterTargetDeficit(context, requiredHosts) {
  const kind = context.live.length % 2 === 1 ? KIND.LEARNER_DEFICIT : KIND.UNDER_REPLICATED;
  if (kind === KIND.LEARNER_DEFICIT &&
      hostCountsOf(context.liveReplicas, context.eligibility).size >= requiredHosts) return NONE;
  if (context.liveReplicas.length >= context.replicationFactor &&
      context.liveReplicas.some((replica) => !isOnEligibleHost(replica, context.eligibility))) {
    return waitingOf(context, kind, WAITING.INCUMBENT_AUTHORITY_UNAVAILABLE);
  }
  return copyMoveOf({...context, live: context.liveReplicas}, kind, OperationType.ADD, {});
}

function failedCreateCleanupDeficit(context) {
  const failedCreateRows = context.failedCreateRows;
  if (!Array.isArray(failedCreateRows) || failedCreateRows.length === 0) return NONE;
  const {eligibility} = context;
  const sorted = [...failedCreateRows].sort((left, right) =>
    Number(eligibility.hostOfNode.has(right.nodeId)) -
      Number(eligibility.hostOfNode.has(left.nodeId)) ||
    compareText(left.replicaId, right.replicaId));
  const target = sorted[0];
  if (!eligibility.hostOfNode.has(target.nodeId)) {
    return waitingOf(context, KIND.FAILED_CREATE_CLEANUP,
      WAITING.INCUMBENT_AUTHORITY_UNAVAILABLE);
  }
  return candidateOf(context, KIND.FAILED_CREATE_CLEANUP, moveOf(OperationType.REMOVE, {
    targetNodeId: target.nodeId,
    replicaId: target.replicaId,
  }));
}

function buildDeficitContext({partitionId, replicationFactor, replicaRows,
  eligibility, saturatedTargetNodeIds, storageExcludedTargets, targetCapacityRanker,
  hostedReplicaCountsByNode = null, retainedTargetNodeId = null, cleanupOnly = false}) {
  const failedCreateRows = replicaRows.filter((r) => r.failedCreate === true);
  const activeRows = replicaRows.filter((r) => r.failedCreate !== true);
  const voterRows = activeRows.filter((r) => !isLearnerReplica(r));
  const learnerRows = activeRows.filter(isLearnerReplica);
  const live = retainedReplicasOf(voterRows, eligibility);
  const liveLearners = retainedReplicasOf(learnerRows, eligibility);
  const readyVoters = live.filter((replica) =>
    replica.operationalVoter === true && isOnEligibleHost(replica, eligibility));
  const distinctHostCount = hostCountsOf(live, eligibility).size;
  return {
    failedCreateRows, voterRows, learnerRows, live, liveLearners,
    liveReplicas: [...live, ...liveLearners],
    readyVoters, eligibility, replicationFactor,
    saturatedTargetNodeIds, storageExcludedTargets, targetCapacityRanker,
    hostedReplicaCountsByNode, retainedTargetNodeId,
    cleanupOnly: cleanupOnly === true,
    distinctHostCount,
    leader: readyVoters.find((replica) => replica.isLeader === true),
    summary: Object.freeze({partitionId,
      placementClass: classifyPlacementClass(partitionId),
      distinctHostCount, voterCount: live.length}),
  };
}

function evaluateVoterSpreadOrSurplus(context, requiredHosts) {
  const {live, readyVoters, distinctHostCount, replicationFactor} = context;
  if (live.length < replicationFactor) {
    return underVoterTargetDeficit(context, requiredHosts);
  }
  if (distinctHostCount >= requiredHosts && live.length === replicationFactor) return NONE;
  if (readyVoters.length !== live.length) {
    return waitingOf(context, KIND.HOST_SPREAD, WAITING.INCUMBENT_AUTHORITY_UNAVAILABLE);
  }
  return distinctHostCount < requiredHosts ? spreadDeficit(context) : surplusDeficit(context);
}

/**
 * The one deficit of a partition and its move, or why it waits.
 * @param {Object} input - {partitionId, replicationFactor, replicaRows:
 *   [{replicaId, nodeId, failed, isLeader, operationalVoter,
 *     isLearner?, role?, caughtUp?}], eligibility}.
 * @return {Object} Frozen {state: NONE} | {state: CANDIDATE, candidate} |
 *   {state: WAITING, waiting}.
 */
function evaluatePartitionDeficit(input) {
  return evaluateDeficitContext(buildDeficitContext(input));
}

function hasOnlyFailedCreateRows(context) {
  return context.live.length === 0 &&
    context.liveLearners.length === 0 &&
    context.voterRows.length === 0 &&
    context.learnerRows.length === 0 &&
    context.failedCreateRows.length > 0;
}

function evaluateDeficitContext(context) {
  if (context.cleanupOnly === true) {
    return hasOnlyFailedCreateRows(context) ?
      failedCreateCleanupDeficit(context) :
      NONE;
  }
  const {voterRows, learnerRows, live, liveLearners, eligibility, replicationFactor} = context;
  const deadLearner = learnerRows.find((r) => !liveLearners.includes(r));
  if (deadLearner !== undefined) return learnerRetirementDeficit(context, deadLearner);
  if (live.length < voterRows.length) return failedOrDeadDeficit(context);
  if (live.some((replica) => replica.unresolvedRole)) {
    return waitingOf(context, KIND.UNDER_REPLICATED, WAITING.INCUMBENT_ROLE_UNAVAILABLE);
  }
  if (hasOnlyFailedCreateRows(context)) {
    return failedCreateCleanupDeficit(context);
  }
  const eligibleHostCount = eligibility.eligibleHostIds.size;
  const voterTarget = resolveVoterTarget(replicationFactor, eligibleHostCount);
  const requiredHosts = Math.min(replicationFactor, eligibleHostCount);
  const primary = growthPromotionDeficit(context, voterTarget) ??
    evaluateVoterSpreadOrSurplus(context, requiredHosts);
  return primary.state === PLACEMENT_DEFICIT_STATE.NONE ?
    failedCreateCleanupDeficit(context) : primary;
}

/**
 * The copy sources a repair candidate of this pass copies from: the
 * level-triggered repair reservation (owner decision D2).
 * @param {Array<Object>} evaluations - evaluatePartitionDeficit answers.
 * @return {Set<string>} The reserved copy sources.
 */
function repairSourceNodeIdsOf(evaluations) {
  return new Set(evaluations.filter((evaluation) =>
    evaluation.state === PLACEMENT_DEFICIT_STATE.CANDIDATE &&
    evaluation.candidate.repair === true &&
    evaluation.candidate.move.copySourceNodeId !== null)
    .map((evaluation) => evaluation.candidate.move.copySourceNodeId));
}

function resolvePassPartitionInput({
  partitionRow,
  tableRow,
  isRetiring,
  serviceRows,
  isBusy,
  promotedVoterReplicaIds,
  orphanedFailedCreateAttempts = null,
}) {
  const exclusion = resolvePartitionRowExclusion(partitionRow, tableRow, isRetiring);
  if (exclusion.excluded) {
    if (exclusion.reason === EXCLUDED_INACTIVE_EPOCH_REASON &&
        isPreCutoverPendingEpochPartition(partitionRow, tableRow)) {
      const candidateRows = buildPartitionReplicaRows(
        serviceRows,
        partitionRow[COLUMN.LEADER_NODE_ID],
        isBusy,
        promotedVoterReplicaIds,
        orphanedFailedCreateAttempts,
      );
      if (candidateRows.length > 0 && candidateRows.every((r) => r.failedCreate === true)) {
        return {excluded: false, replicaRows: candidateRows, cleanupOnly: true};
      }
    }
    return exclusion;
  }
  const replicaRows = buildPartitionReplicaRows(
    serviceRows,
    partitionRow[COLUMN.LEADER_NODE_ID],
    isBusy,
    promotedVoterReplicaIds,
    orphanedFailedCreateAttempts,
  );
  return {excluded: false, replicaRows, cleanupOnly: false};
}

export {
  PLACEMENT_DEFICIT_STATE,
  buildDeficitContext,
  countHostedReplicasByNode,
  evaluateDeficitContext,
  buildPartitionReplicaRows,
  buildPlacementNodeEligibility,
  evaluatePartitionDeficit,
  isPreCutoverPendingEpochPartition,
  observesCommittedNodeLoss,
  readPartitionPlacementRowsFromCache,
  readPlacementNodeInputs,
  repairSourceNodeIdsOf,
  resolvePassPartitionInput,
  resolvePartitionRowExclusion,
};
