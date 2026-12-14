// Autonomous permanent member loss recovery planner, replacement target
// selector and target boot supersession, and target-side learner
// materialization/observation handlers (with the materialization request the
// leader sends them) for hosted partition leaders on ReplicaHandler. The
// recovered SERVICES publication is replica-handler-membership-recovery-publication.js.

import {createHash} from 'node:crypto';
import {createPartitionConstructionHandoff} from '../bootstrap/shared/partition-service-construction.js';
import {getSchemaByTableName} from '../bootstrap/system-table-schemas-constants.js';
import {COLUMN, NODE_STATE, SERVICE_STATUS, STATE, TABLES} from '../constants/index.js';
import {hasLiveTransportEvidence, hasRecentInboundTransportEvidence} from '../control-plane/live-transport-evidence.js';
import {NodeReadyLeaseAuthority} from '../control-plane/node-ready-lease-authority.js';
import {projectNodeLivenessSemantics} from '../control-plane/node-liveness-semantic-projection.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_DEFAULT as DEFAULT_VALUE,
  PARTITION_MEMBERSHIP_RECOVERY_ERROR as ERROR,
} from '../partition/partition-membership-recovery-constants.js';
import {
  deriveCanonicalPeerIdString, isPreviouslyReservedOrRecoveredReplica,
  readCommittedMembershipRecoveriesIn, readPartitionMemberBinding,
  recordPartitionMemberBinding, resolveAuthoritativeMemberBinding,
} from '../partition/partition-membership-recovery.js';
import {readPartitionCommittedMembership} from '../partition/partition-service-raft-membership-administration.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {COMMITTED_MEMBERSHIP_ANSWER_KIND, COMMITTED_MEMBERSHIP_READ_PURPOSE} from '../raft/raft-committed-membership-constants.js';
import {replicaIdsOfStamp, validateBootstrapMembershipStamp} from '../raft/raft-committed-membership-stamp.js';
import {RAFT_OPERATION_OUTCOME} from '../raft/raft-operation-port-constants.js';
import {readRaftRsPeerIdentityReservations} from '../raft/raft-rs-peer-identity.js';
import {isCatchupLearnerRaftRole} from '../raft/replica-voter-readiness.js';
import {RUNTIME_BUILD_STATE, runtimeBuildProvenance} from
  '../diagnostics/runtime-build-provenance.js';
import {ReplicaOperationMessageType, ReplicaOperationResponseStatus} from '../rebalancer/replica-operation-constants.js';
import {OperationType, ReplicaStatus, isTerminalReplicaOperationRecord} from '../rebalancer/replica-operation-progress.js';
import {
  canRetireExcludedVoterDirectly, collectSurvivingOccupiedHostIds,
  compareRecoveryReplacementCandidates, isDistinctCandidateHost,
} from './replica-handler-membership-recovery-publication.js';

const DIGEST_ALGORITHM = 'sha256';
const DIGEST_ENCODING = 'hex';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function sha256Hex(input) {
  return createHash(DIGEST_ALGORITHM).update(input).digest(DIGEST_ENCODING);
}

function cachedNodeRow(handler, nodeId) {
  return handler?.systemTableCache?.get?.(TABLES.NODES, nodeId) ?? null;
}

function observesCommittedNodeLossRow(row) {
  if (!row) return false;
  const boot = Number(row[COLUMN.BOOT_INCARNATION]);
  if (!isPositiveSafeInteger(boot)) return false;
  const status = row[COLUMN.STATUS];
  if (status === NODE_STATE.FAILED || status === NODE_STATE.STOPPED) return true;
  return row[COLUMN.CONNECTION_STATE] === STATE.DISCONNECTED &&
    row[COLUMN.READY_LEASE_EXPIRES_AT] === null;
}

function hasNodeLeaseExpiredWithoutRecentInbound(handler, nodeId, nodeRow, nowMs) {
  const leaseAuthority = NodeReadyLeaseAuthority.fromConfiguration();
  if (!leaseAuthority.isExpired(nodeRow, nowMs)) return false;
  return !hasRecentInboundTransportEvidence(nodeId, {
    messageRouter: handler?.messageRouter, nowMs, windowMs: leaseAuthority.readyLeaseMs,
  });
}

function isNodeEligibleForPermanentLossRecovery(handler, nodeId, nowMs) {
  if (!isNonEmptyString(nodeId) || nodeId === handler?.nodeId) return false;
  if (hasLiveTransportEvidence(nodeId, {messageRouter: handler?.messageRouter})) return false;
  const nodeRow = cachedNodeRow(handler, nodeId);
  if (!nodeRow) return false;
  if (observesCommittedNodeLossRow(nodeRow)) return true;
  return hasNodeLeaseExpiredWithoutRecentInbound(handler, nodeId, nodeRow, nowMs);
}

function isNodeUnreachablePendingExpiry(handler, nodeId, nowMs) {
  if (!isNonEmptyString(nodeId) || nodeId === handler?.nodeId) return false;
  if (hasLiveTransportEvidence(nodeId, {messageRouter: handler?.messageRouter})) return false;
  const nodeRow = cachedNodeRow(handler, nodeId);
  if (!nodeRow || observesCommittedNodeLossRow(nodeRow)) return false;
  return !hasNodeLeaseExpiredWithoutRecentInbound(handler, nodeId, nodeRow, nowMs);
}

function isClusterNodeRowUnreachableOrDead(handler, nodeRow) {
  const nodeId = nodeRow?.[COLUMN.NODE_ID];
  if (!isNonEmptyString(nodeId) || nodeId === handler?.nodeId) return false;
  if (observesCommittedNodeLossRow(nodeRow)) return true;
  if (nodeRow?.[COLUMN.STATUS] !== NODE_STATE.READY &&
      nodeRow?.[COLUMN.READY_LEASE_EXPIRES_AT] === null) {
    return false;
  }
  return !hasLiveTransportEvidence(nodeId, {messageRouter: handler?.messageRouter});
}

function hasAnyUnreachableOrDeadClusterNode(handler) {
  const nodeRows = handler?.systemTableCache?.getAll?.(TABLES.NODES);
  if (!Array.isArray(nodeRows) || nodeRows.length === 0) return false;
  return nodeRows.some((nodeRow) =>
    isClusterNodeRowUnreachableOrDead(handler, nodeRow));
}

function maxKnownBoot(targetBoot, rowBoot) {
  const validTarget = isPositiveSafeInteger(targetBoot) ? targetBoot : null;
  const validRow = isPositiveSafeInteger(rowBoot) ? rowBoot : null;
  if (validTarget === null || validRow === null) return validTarget ?? validRow;
  return Math.max(validTarget, validRow);
}

function candidateBootIncarnation(nodeId, nodeRow, targetBoots) {
  const targetBoot = isNonEmptyString(nodeId) && targetBoots ?
    Number(targetBoots.get(nodeId)) : null;
  const rowBoot = Number(nodeRow?.[COLUMN.BOOT_INCARNATION]);
  return maxKnownBoot(targetBoot, rowBoot);
}

// One NODES row as a replacement candidate, or null when it is not eligible.
function eligibleReplacementCandidate(handler, nodeRow, targetBoots, excludedNodeIds,
  occupiedHostIds, nowMs) {
  const nodeId = nodeRow?.[COLUMN.NODE_ID];
  const bootIncarnation = candidateBootIncarnation(nodeId, nodeRow, targetBoots);
  if (!isNonEmptyString(nodeId) || excludedNodeIds.has(nodeId) ||
       !isPositiveSafeInteger(bootIncarnation) || observesCommittedNodeLossRow(nodeRow)) {
    return null;
  }
  const transportLive = nodeId === handler.nodeId ||
    hasLiveTransportEvidence(nodeId, {messageRouter: handler.messageRouter});
  if (!transportLive) return null;
  const readyNow = projectNodeLivenessSemantics({nodeRow, nowMs})?.projection?.readyNow === true;
  return {nodeId, bootIncarnation, readyNow,
    distinctHost: isDistinctCandidateHost(nodeRow, occupiedHostIds)};
}

function appendHintedReplacementCandidate(eligibleNodes, targetBoots, excludedNodeIds,
  hintedTargetNodeId) {
  if (eligibleNodes.length > 0 || !isNonEmptyString(hintedTargetNodeId) ||
      excludedNodeIds.has(hintedTargetNodeId)) return;
  const candidateBoot = targetBoots ? Number(targetBoots.get(hintedTargetNodeId)) : null;
  if (isPositiveSafeInteger(candidateBoot)) {
    eligibleNodes.push({nodeId: hintedTargetNodeId, bootIncarnation: candidateBoot,
      readyNow: true, distinctHost: true});
  }
}

function replacementSelectionOf(eligibleNodes, activeReplace) {
  if (activeReplace) {
    const matched = eligibleNodes.find((item) => item.nodeId === activeReplace.target_node_id);
    if (matched) {
      return {
        targetNodeId: matched.nodeId, targetNodeBootIncarnation: matched.bootIncarnation,
        targetReplicaId: isNonEmptyString(activeReplace.replica_id) ?
          activeReplace.replica_id : null,
      };
    }
  }
  const first = eligibleNodes[0];
  if (!first) return null;
  return {
    targetNodeId: first.nodeId, targetNodeBootIncarnation: first.bootIncarnation,
    targetReplicaId: null,
  };
}

function selectEligibleReplacementTargetNode(
  handler, partitionId, excludedNodeIds, nowMs, leaderService = null, hintedTargetNodeId = null,
  sourceNodeId,
) {
  const cache = handler?.systemTableCache;
  if (!cache || !cache.getAll) return null;
  const operationRows = cache.getAll(TABLES.REPLICA_OPERATIONS) || [];
  const activeReplace = operationRows.find((row) =>
    row?.partition_id === partitionId &&
    (row?.type === OperationType.REPLACE || row?.type === OperationType.ADD) &&
    !isTerminalReplicaOperationRecord(row) &&
    isNonEmptyString(row.target_node_id) &&
    !excludedNodeIds.has(row.target_node_id));
  const nodeRows = cache.getAll(TABLES.NODES) || [];
  const targetBoots = leaderService?.targetNodeBoots instanceof Map ?
    leaderService.targetNodeBoots : null;
  const occupiedHostIds = collectSurvivingOccupiedHostIds(nodeRows, excludedNodeIds, sourceNodeId);
  const eligibleNodes = [];
  for (const nodeRow of nodeRows) {
    const candidate = eligibleReplacementCandidate(
      handler, nodeRow, targetBoots, excludedNodeIds, occupiedHostIds, nowMs);
    if (candidate !== null) eligibleNodes.push(candidate);
  }
  appendHintedReplacementCandidate(eligibleNodes, targetBoots, excludedNodeIds,
    hintedTargetNodeId);
  eligibleNodes.sort(compareRecoveryReplacementCandidates);
  return replacementSelectionOf(eligibleNodes, activeReplace);
}

function committedLossAtOrAfterBoot(nodeRow, rowBoot, unfinished, knownBoot) {
  return Boolean(
    nodeRow &&
    isPositiveSafeInteger(rowBoot) &&
    rowBoot >= unfinished.targetNodeBootIncarnation &&
    rowBoot >= knownBoot &&
    observesCommittedNodeLossRow(nodeRow),
  );
}

function isTargetBootSuperseded(handler, leaderService, unfinished) {
  if (!unfinished) return false;
  if (leaderService?.supersededRecoveryDecisionIds instanceof Set &&
      leaderService.supersededRecoveryDecisionIds.has(unfinished.decisionId)) {
    return true;
  }
  const targetBoot = leaderService?.targetNodeBoots instanceof Map ?
    Number(leaderService.targetNodeBoots.get(unfinished.targetNodeId)) : null;
  const nodeRow = cachedNodeRow(handler, unfinished.targetNodeId);
  const rowBoot = Number(nodeRow?.[COLUMN.BOOT_INCARNATION]);
  const knownBoot = maxKnownBoot(targetBoot, rowBoot);
  if (isPositiveSafeInteger(knownBoot) && knownBoot > unfinished.targetNodeBootIncarnation) {
    return true;
  }
  return committedLossAtOrAfterBoot(nodeRow, rowBoot, unfinished, knownBoot);
}

function recordReportedTargetBootAndCheckSupersession(
  handler, leaderService, recovery, materialized,
) {
  const actualBoot = Number(materialized?.actualTargetNodeBootIncarnation);
  if (Number.isSafeInteger(actualBoot) && actualBoot >= 1) {
    leaderService.targetNodeBoots ??= new Map();
    leaderService.targetNodeBoots.set(recovery.targetNodeId, actualBoot);
  }
  const explicitBootMismatch =
    materialized?.failureCode === ERROR.SOURCE_GENERATION_MISMATCH &&
    Number.isSafeInteger(actualBoot) &&
    actualBoot > recovery.targetNodeBootIncarnation;
  const superseded = explicitBootMismatch ||
    isTargetBootSuperseded(handler, leaderService, recovery);
  if (superseded) {
    leaderService.supersededRecoveryDecisionIds ??= new Set();
    leaderService.supersededRecoveryDecisionIds.add(recovery.decisionId);
  }
  return superseded;
}

function isUnfinishedRecoveryTargetSuperseded(handler, leaderService, membership, unfinished) {
  if (!unfinished) return false;
  const committedPeers = new Set([
    ...(membership.voters || []).map(String), ...(membership.learners || []).map(String),
    ...(membership.votersOutgoing || []).map(String),
    ...(membership.learnersNext || []).map(String),
  ]);
  return !committedPeers.has(String(unfinished.targetPeerId)) &&
    isTargetBootSuperseded(handler, leaderService, unfinished);
}

function resolvePeerNodeIdFromMetadata(handler, membership, status, peerId, replicaId) {
  const directNode = membership.nodeIds?.[peerId];
  if (isNonEmptyString(directNode)) return directNode;
  const peerEntry = (status.peers || []).find((p) => p.replicaIdentity === replicaId);
  if (isNonEmptyString(peerEntry?.nodeId)) return peerEntry.nodeId;
  const serviceRow = handler?.systemTableCache?.get?.(TABLES.SERVICES, replicaId);
  return serviceRow?.[COLUMN.NODE_ID] ?? null;
}

function resolveTargetCreatedAtFromMetadata(handler, targetReplicaId, defaultCreatedAt) {
  const existingTargetRow = handler?.systemTableCache?.get?.(
    TABLES.SERVICES, targetReplicaId);
  const cachedCreatedAt = Number(existingTargetRow?.[COLUMN.CREATED_AT]);
  return isPositiveSafeInteger(cachedCreatedAt) ?
    cachedCreatedAt : defaultCreatedAt;
}

function lacksStableCommittedMembership(membership) {
  return membership?.kind !== COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED ||
    (membership.votersOutgoing || []).length > 0 ||
    (membership.learnersNext || []).length > 0;
}

function latestActiveVoterRecovery(leaderService, voterPeerIds) {
  const existingRecoveries = readCommittedMembershipRecoveriesIn(leaderService);
  const activeVoterRecoveries = existingRecoveries.filter((record) =>
    voterPeerIds.includes(record.sourcePeerId));
  return activeVoterRecoveries.length > 0 ?
    activeVoterRecoveries[activeVoterRecoveries.length - 1] : null;
}

function matchesLossHint(hints, nodeId, replicaId) {
  return (hints.hintedDeadNodeId && nodeId === hints.hintedDeadNodeId) ||
    (hints.hintedDeadReplicaId && replicaId === hints.hintedDeadReplicaId);
}

function selectPermanentLossSource(handler, leaderService, membership, status, voterPeerIds,
  nowMs, hints) {
  let sourcePeerId = null;
  let sourceReplicaId = null;
  let sourceNodeId = null;
  let pendingExpiry = false;
  for (const peerId of voterPeerIds) {
    const replicaId = membership.identities?.[peerId] ?? null;
    if (!isNonEmptyString(replicaId) || replicaId === leaderService.replicaId) {
      continue;
    }
    const nodeId = resolvePeerNodeIdFromMetadata(
      handler, membership, status, peerId, replicaId);
    if (!isNonEmptyString(nodeId)) continue;
    if (isNodeUnreachablePendingExpiry(handler, nodeId, nowMs)) {
      pendingExpiry = true;
    }
    const matchesHint = matchesLossHint(hints, nodeId, replicaId);
    if (matchesHint && isNodeEligibleForPermanentLossRecovery(handler, nodeId, nowMs)) {
      sourcePeerId = peerId;
      sourceReplicaId = replicaId;
      sourceNodeId = nodeId;
      break;
    }
    if (!sourcePeerId && isNodeEligibleForPermanentLossRecovery(handler, nodeId, nowMs)) {
      sourcePeerId = peerId;
      sourceReplicaId = replicaId;
      sourceNodeId = nodeId;
    }
  }
  return {sourcePeerId, sourceReplicaId, sourceNodeId, pendingExpiry};
}

function occupiedRecoveryNodeIds(handler, leaderService, membership, status, voterPeerIds,
  sourcePeerId, sourceNodeId) {
  const occupiedNodeIds = new Set([sourceNodeId]);
  for (const peerId of voterPeerIds) {
    if (peerId === sourcePeerId) continue;
    const replicaId = membership.identities?.[peerId];
    if (replicaId === leaderService.replicaId) {
      occupiedNodeIds.add(handler.nodeId);
      continue;
    }
    const nodeId = resolvePeerNodeIdFromMetadata(
      handler, membership, status, peerId, replicaId);
    if (isNonEmptyString(nodeId)) occupiedNodeIds.add(nodeId);
  }
  return occupiedNodeIds;
}

function existingTargetLearnerReplicaId(membership, targetSelection) {
  const existingLearnerPeerId = (membership.learners || []).map(String).find((peerId) => {
    const learnerNodeId = membership.nodeIds?.[peerId];
    return learnerNodeId === targetSelection.targetNodeId;
  }) ?? null;
  return existingLearnerPeerId ?
    membership.identities?.[existingLearnerPeerId] ?? null : null;
}

function recoveryDecisionIds(leaderService, membership, sourceReplicaId, targetSelection,
  unfinished) {
  const targetBoot = targetSelection.targetNodeBootIncarnation;
  const supersessionSuffix = isNonEmptyString(unfinished?.decisionId) ?
    `:targetBoot=${targetBoot}:supersedes=${unfinished.decisionId}` :
    '';
  const digest = sha256Hex(
    `${leaderService.partitionId}:${membership.configurationKey}:` +
    `${membership.membershipGenerationIndex}:${sourceReplicaId}:` +
    `${targetSelection.targetNodeId}${supersessionSuffix}`,
  ).slice(0, DEFAULT_VALUE.DECISION_DIGEST_SLICE_LEN);
  const decisionId =
    `membership-recovery-${leaderService.partitionId}-` +
    `${membership.membershipGenerationIndex}-` +
    `${digest.slice(0, DEFAULT_VALUE.DECISION_ID_SLICE_LEN)}`;
  return {digest, decisionId};
}

function recoveryTargetReplicaIdOf(leaderService, digest, existingLearnerReplicaId,
  targetSelection, unfinished) {
  let targetReplicaId = `replace-replica-${digest}`;
  if (isNonEmptyString(existingLearnerReplicaId) &&
      existingLearnerReplicaId !== unfinished?.targetReplicaId) {
    targetReplicaId = existingLearnerReplicaId;
  } else if (isNonEmptyString(targetSelection.targetReplicaId) &&
      targetSelection.targetReplicaId !== unfinished?.targetReplicaId &&
      !isPreviouslyReservedOrRecoveredReplica(leaderService, targetSelection.targetReplicaId)) {
    targetReplicaId = targetSelection.targetReplicaId;
  }
  return targetReplicaId;
}

function recoveryPlanFor(handler, leaderService, membership, unfinished, source, sourceBinding,
  targetSelection) {
  const {sourcePeerId, sourceReplicaId, sourceNodeId} = source;
  const existingLearnerReplicaId = existingTargetLearnerReplicaId(membership, targetSelection);
  const {digest, decisionId} = recoveryDecisionIds(
    leaderService, membership, sourceReplicaId, targetSelection, unfinished);
  const targetReplicaId = recoveryTargetReplicaIdOf(
    leaderService, digest, existingLearnerReplicaId, targetSelection, unfinished);
  const defaultCreatedAt = Math.max(
    sourceBinding.replicaCreatedAt + 1 + Number(membership.membershipGenerationIndex),
    Number(unfinished?.targetReplicaCreatedAt ?? 0) + 1);
  const targetReplicaCreatedAt = resolveTargetCreatedAtFromMetadata(
    handler, targetReplicaId, defaultCreatedAt);
  return Object.freeze({
    pendingExpiry: false,
    plan: Object.freeze({
      decisionId, entryId: decisionId, partitionId: leaderService.partitionId,
      configurationKey: membership.configurationKey,
      membershipGenerationIndex: Number(membership.membershipGenerationIndex),
      sourcePeerId, sourceReplicaId, sourceReplicaCreatedAt: sourceBinding.replicaCreatedAt,
      sourceNodeId, sourceNodeBootIncarnation: sourceBinding.nodeBootIncarnation,
      targetPeerId: deriveCanonicalPeerIdString(targetReplicaId), targetReplicaId,
      targetReplicaCreatedAt, targetNodeId: targetSelection.targetNodeId,
      targetNodeBootIncarnation: targetSelection.targetNodeBootIncarnation,
      supersededTargetReplicaId: isNonEmptyString(unfinished?.decisionId) ?
        unfinished.targetReplicaId : null,
    }),
  });
}

function directSourceRetirementPlanFor(leaderService, membership, source, sourceBinding) {
  const {sourcePeerId, sourceReplicaId, sourceNodeId} = source;
  const digest = sha256Hex(`${leaderService.partitionId}:${membership.configurationKey}:` +
    `${membership.membershipGenerationIndex}:${sourceReplicaId}:direct-retire`)
    .slice(0, DEFAULT_VALUE.DECISION_ID_SLICE_LEN);
  const decisionId = `membership-recovery-${leaderService.partitionId}-` +
    `${membership.membershipGenerationIndex}-${digest}`;
  return Object.freeze({pendingExpiry: false, plan: Object.freeze({
    directSourceRetirement: true, decisionId, entryId: decisionId,
    partitionId: leaderService.partitionId, configurationKey: membership.configurationKey,
    membershipGenerationIndex: Number(membership.membershipGenerationIndex), sourcePeerId,
    sourceReplicaId, sourceReplicaCreatedAt: sourceBinding.replicaCreatedAt, sourceNodeId,
    sourceNodeBootIncarnation: sourceBinding.nodeBootIncarnation,
  })});
}

function pinnedOrSelectedRecoverySource(handler, leaderService, membership, status, voterPeerIds,
  nowMs, hints, unfinished) {
  if (unfinished !== null) {
    return {
      sourcePeerId: unfinished.sourcePeerId, sourceReplicaId: unfinished.sourceReplicaId,
      sourceNodeId: unfinished.sourceNodeId, pendingExpiry: false,
    };
  }
  return selectPermanentLossSource(
    handler, leaderService, membership, status, voterPeerIds, nowMs, hints);
}

function canReuseUnfinishedRecovery(handler, leaderService, membership, unfinished, directRetire) {
  return unfinished !== null && (directRetire ||
    !isUnfinishedRecoveryTargetSuperseded(handler, leaderService, membership, unfinished));
}

function resolvePlannedSourceAndTarget(
  handler, leaderService, membership, status, voterPeerIds, nowMs, hints, unfinished, directRetire,
) {
  const source = pinnedOrSelectedRecoverySource(
    handler, leaderService, membership, status, voterPeerIds, nowMs, hints, unfinished);
  const {sourcePeerId, sourceReplicaId, sourceNodeId, pendingExpiry} = source;
  if (!sourcePeerId || !sourceReplicaId || !sourceNodeId) {
    return Object.freeze({plan: null, pendingExpiry});
  }
  const sourceBinding = resolveAuthoritativeMemberBinding(
    leaderService, sourceReplicaId, sourceNodeId);
  if (!sourceBinding.available) return Object.freeze({plan: null, pendingExpiry});
  const occupiedNodeIds = occupiedRecoveryNodeIds(
    handler, leaderService, membership, status, voterPeerIds, sourcePeerId, sourceNodeId);
  const targetSelection = selectEligibleReplacementTargetNode(
    handler, leaderService.partitionId, occupiedNodeIds, nowMs, leaderService,
    unfinished?.targetNodeId ?? null, sourceNodeId);
  if (!targetSelection) {
    return !unfinished && directRetire ?
      directSourceRetirementPlanFor(leaderService, membership, source, sourceBinding) :
      Object.freeze({plan: null, pendingExpiry: true});
  }
  return recoveryPlanFor(
    handler, leaderService, membership, unfinished, source, sourceBinding, targetSelection);
}

// The synchronous plan from a stable committed membership and leader status.
function planFromLeaderStatus(handler, leaderService, membership, status, hints) {
  const nowMs = handler.timeSource.now();
  const voterPeerIds = (membership.voters || []).map(String);
  const unfinished = latestActiveVoterRecovery(leaderService, voterPeerIds);
  const directRetire = canRetireExcludedVoterDirectly(leaderService, membership);
  if (canReuseUnfinishedRecovery(handler, leaderService, membership, unfinished, directRetire)) {
    return Object.freeze({plan: unfinished, pendingExpiry: false});
  }
  return resolvePlannedSourceAndTarget(
    handler, leaderService, membership, status, voterPeerIds,
    nowMs, hints, unfinished, directRetire);
}

async function planAutonomousPermanentLossRecovery(
  handler, leaderService, hintedDeadNodeId = null, hintedDeadReplicaId = null,
) {
  const membership = await readPartitionCommittedMembership(
    leaderService, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  if (lacksStableCommittedMembership(membership)) {
    return Object.freeze({plan: null, pendingExpiry: false});
  }
  const status = leaderService.raft?.readStatus?.();
  if (status?.role !== RAFT_ROLE.LEADER || status.confChangePending === true) {
    return Object.freeze({plan: null, pendingExpiry: false});
  }
  return planFromLeaderStatus(handler, leaderService, membership, status,
    {hintedDeadNodeId, hintedDeadReplicaId});
}

function readRecoveryTargetStatus(service) {
  return service?.raft?.readStatus?.() ?? null;
}

function observeRecoveryTargetReplica(service) {
  const status = readRecoveryTargetStatus(service);
  if (!status || status.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) return null;
  return Object.freeze({
    replicaIdentity: service.replicaId, peerId: deriveCanonicalPeerIdString(service.replicaId),
    nodeId: service.nodeId, term: Number(status.term ?? 0),
    commitIndex: Number(status.commitIndex ?? 0), appliedIndex: Number(status.appliedIndex ?? 0),
    configurationKey: status.configurationKey ?? null,
    membershipGenerationIndex: Number(status.membershipGenerationIndex ?? 0),
    runtimeGeneration: Number(status.runtimeGeneration ?? 0),
    gateOpen: status.gateOpen === true, confChangePending: status.confChangePending === true,
  });
}

function resolveTableSchemaForRecovery(request) {
  if (request.schema) return request.schema;
  const tableName = request.tableName;
  const systemSchema = isNonEmptyString(tableName) ? getSchemaByTableName(tableName) : null;
  if (systemSchema) return systemSchema;
  return null;
}

function buildRecoveryStorageOption(handler, partitionId, replicaId) {
  return {dbPath: handler.getPartitionDbPath(partitionId, replicaId)};
}

async function constructRecoveryLearnerPartition(
  handler, request, stamp, storageOption, schema, tableName, tableId,
) {
  const {partitionId, targetReplicaId} = request;
  const replicaIds = replicaIdsOfStamp(stamp, targetReplicaId);
  const construction = createPartitionConstructionHandoff(
    targetReplicaId, () => handler.throwIfShuttingDown());
  const service = await handler.createPartitionService({
    partitionId, tableId, tableName, schema, keyRange: request.keyRange ?? null,
    replicaId: targetReplicaId, replicaIds, nodeId: handler.nodeId, ...storageOption,
    transport: handler.messageRouter, systemTableCache: handler.systemTableCache,
    isJoiningExistingGroup: true, deferElection: false, learnerFirstAdmission: true,
    bootstrapMembership: stamp, identityExisted: false, deferCdcPropagationHandshake: true,
    suppressLifecycleLogs: true,
    resolveHandlerRetirementLane: () => handler.replicaStateMachine,
    onPartitionConstructed: (c, p) => construction.retain(c, p),
  });
  if (construction.opened !== null) construction.publish(service);
  if (service.initialized !== true) await service.initialize();
  return service;
}

function isServingOrPromoted(replicaEntry, service) {
  return replicaEntry?.status === ReplicaStatus.ACTIVE ||
    service?.role === RAFT_ROLE.LEADER ||
    service?.role === RAFT_ROLE.FOLLOWER;
}

function forgetTrackedReplica(handler, replicaId) {
  handler.localServices?.delete?.(replicaId);
  handler.localReplicas?.delete?.(replicaId);
}

async function retireUnpromotedSupersededService(handler, replicaId) {
  if (!isNonEmptyString(replicaId)) return;
  const replicaEntry = handler.localReplicas?.get?.(replicaId) ?? null;
  const service = handler.getTrackedService(replicaId);
  if (isServingOrPromoted(replicaEntry, service)) {
    return;
  }
  await service?.shutdown?.();
  forgetTrackedReplica(handler, replicaId);
}

// The MATERIALIZE_RECOVERY_LEARNER request the leader sends to the target's
// handleMaterializeRecoveryLearner (without its committed stamp).
function collectKnownMemberBindings(service, recovery) {
  const bindings = [];
  for (const item of readRaftRsPeerIdentityReservations(service.db)) {
    const bound = readPartitionMemberBinding(service, item.replicaIdentity);
    if (bound !== null) {
      bindings.push({
        replicaId: bound.replicaId, peerId: bound.peerId, nodeId: bound.nodeId,
        nodeBootIncarnation: bound.nodeBootIncarnation, replicaCreatedAt: bound.replicaCreatedAt,
      });
    }
  }
  if (recovery) {
    bindings.push({
      replicaId: recovery.sourceReplicaId, peerId: recovery.sourcePeerId,
      nodeId: recovery.sourceNodeId, nodeBootIncarnation: recovery.sourceNodeBootIncarnation,
      replicaCreatedAt: recovery.sourceReplicaCreatedAt,
    });
    if (isNonEmptyString(recovery.targetReplicaId)) {
      bindings.push({
        replicaId: recovery.targetReplicaId, peerId: recovery.targetPeerId,
        nodeId: recovery.targetNodeId, nodeBootIncarnation: recovery.targetNodeBootIncarnation,
        replicaCreatedAt: recovery.targetReplicaCreatedAt,
      });
    }
  }
  return bindings;
}

function recoveryMaterializePayload(leaderService, recovery, request) {
  return {
    type: ReplicaOperationMessageType.MATERIALIZE_RECOVERY_LEARNER,
    partitionId: leaderService.partitionId, tableId: leaderService.tableId,
    tableName: leaderService.tableName, schema: leaderService.schema,
    keyRange: leaderService.keyRange, targetReplicaId: recovery.targetReplicaId,
    targetNodeId: recovery.targetNodeId,
    targetNodeBootIncarnation: recovery.targetNodeBootIncarnation,
    targetReplicaCreatedAt: recovery.targetReplicaCreatedAt,
    decisionId: recovery.decisionId,
    memberBindings: collectKnownMemberBindings(leaderService, recovery),
    supersededTargetReplicaId: request?.supersededTargetReplicaId ?? null,
  };
}

function isTargetBootMismatch(handler, targetNodeBootIncarnation) {
  return isPositiveSafeInteger(handler.ownerIncarnation) &&
    handler.ownerIncarnation !== targetNodeBootIncarnation;
}

function recoveryLearnerTableNames(request, partitionId) {
  const tableName = isNonEmptyString(request.tableName) ?
    request.tableName : partitionId.replace(/-p\d+$/u, '');
  const tableId = isNonEmptyString(request.tableId) ? request.tableId : tableName;
  return {tableName, tableId};
}

// The learner opens only from a valid stamp and with a schema: the stamp is
// checked first; a learner whose leader sent no schema (and whose table has
// no declared one) is refused typed. Either way nothing is registered and no
// file is opened. Answers {refusal} or {schema}.
function resolveLearnerOpening(handler, validation, request, target) {
  if (!validation.valid) {
    return {refusal: handler.buildReplicaOperationResponse(
      ReplicaOperationResponseStatus.ERROR, {
        error: ERROR.TARGET_INVALID, failureCode: ERROR.TARGET_INVALID, nodeId: handler.nodeId,
      })};
  }
  const schema = resolveTableSchemaForRecovery(request);
  if (schema) return {schema};
  return {refusal: handler.buildReplicaOperationResponse(ReplicaOperationResponseStatus.ERROR, {
    error: ERROR.TARGET_SCHEMA_UNAVAILABLE,
    failureCode: ERROR.TARGET_SCHEMA_UNAVAILABLE,
    partitionId: target.partitionId, replicaId: target.targetReplicaId, nodeId: handler.nodeId,
  })};
}

function recordRecoveryMemberBindings(handler, service, memberBindings, target) {
  if (Array.isArray(memberBindings)) {
    for (const binding of memberBindings) recordPartitionMemberBinding(service, binding);
  }
  recordPartitionMemberBinding(service, {
    replicaId: target.targetReplicaId, nodeId: handler.nodeId,
    nodeBootIncarnation: target.targetNodeBootIncarnation,
    replicaCreatedAt: target.targetReplicaCreatedAt,
  });
}

async function resolveMeasuredRecoveryBuild(handler, partitionId, targetReplicaId) {
  const build = await runtimeBuildProvenance();
  if (build.state === RUNTIME_BUILD_STATE.MEASURED && isNonEmptyString(build.digest)) {
    return {buildDigest: build.digest, refusal: null};
  }
  return {
    buildDigest: null,
    refusal: handler.buildReplicaOperationResponse(ReplicaOperationResponseStatus.ERROR, {
      error: isNonEmptyString(build.reason) ? build.reason : ERROR.TARGET_INVALID,
      failureCode: ERROR.TARGET_INVALID,
      partitionId, replicaId: targetReplicaId, nodeId: handler.nodeId,
      actualTargetNodeBootIncarnation: handler.ownerIncarnation,
    }),
  };
}

async function openOrReuseRecoveryLearner(handler, request) {
  const {partitionId, targetReplicaId, bootstrapMembership} = request;
  const existing = handler.getTrackedService(targetReplicaId);
  if (existing && !existing.isShutdown) {
    const measured = await resolveMeasuredRecoveryBuild(handler, partitionId, targetReplicaId);
    return measured.refusal ? {refusal: measured.refusal} :
      {service: existing, buildDigest: measured.buildDigest, refusal: null};
  }
  const validation = validateBootstrapMembershipStamp(bootstrapMembership);
  const {tableName, tableId} = recoveryLearnerTableNames(request, partitionId);
  const opening = resolveLearnerOpening(handler, validation, request,
    {partitionId, targetReplicaId});
  if (opening.refusal) return {refusal: opening.refusal};
  const measured = await resolveMeasuredRecoveryBuild(handler, partitionId, targetReplicaId);
  if (measured.refusal) return {refusal: measured.refusal};
  const storageOption = buildRecoveryStorageOption(handler, partitionId, targetReplicaId);
  const service = await constructRecoveryLearnerPartition(
    handler, request, validation.stamp, storageOption, opening.schema, tableName, tableId,
  );
  handler.localServices.set(targetReplicaId, service);
  handler.setLocalReplica(targetReplicaId, {
    replicaId: targetReplicaId, partitionId, tableName, status: ReplicaStatus.SYNCING, service,
  });
  return {service, buildDigest: measured.buildDigest, refusal: null};
}

async function handleMaterializeRecoveryLearner(handler, request) {
  if (!request || request.targetNodeId !== handler.nodeId) {
    return handler.buildReplicaOperationResponse(ReplicaOperationResponseStatus.ERROR, {
      error: ERROR.TARGET_INVALID, failureCode: ERROR.TARGET_INVALID, nodeId: handler.nodeId,
    });
  }
  const {
    partitionId, targetReplicaId, targetNodeBootIncarnation,
    targetReplicaCreatedAt, supersededTargetReplicaId, retireSupersededOnly,
  } = request;
  if (retireSupersededOnly === true) {
    await retireUnpromotedSupersededService(handler, supersededTargetReplicaId);
    return handler.buildReplicaOperationResponse(ReplicaOperationResponseStatus.COMPLETED, {
      partitionId, replicaId: supersededTargetReplicaId ?? null, nodeId: handler.nodeId,
      actualTargetNodeBootIncarnation: handler.ownerIncarnation,
    });
  }
  if (isTargetBootMismatch(handler, targetNodeBootIncarnation)) {
    return handler.buildReplicaOperationResponse(ReplicaOperationResponseStatus.ERROR, {
      error: ERROR.SOURCE_GENERATION_MISMATCH, failureCode: ERROR.SOURCE_GENERATION_MISMATCH,
      nodeId: handler.nodeId, actualTargetNodeBootIncarnation: handler.ownerIncarnation,
    });
  }
  if (isNonEmptyString(supersededTargetReplicaId) &&
      supersededTargetReplicaId !== targetReplicaId) {
    await retireUnpromotedSupersededService(handler, supersededTargetReplicaId);
  }
  const opened = await openOrReuseRecoveryLearner(handler, request);
  if (opened.refusal) return opened.refusal;
  const {service, buildDigest} = opened;
  recordRecoveryMemberBindings(handler, service, request.memberBindings,
    {targetReplicaId, targetNodeBootIncarnation, targetReplicaCreatedAt});
  handler.seedLocalPriorityServiceRow?.(
    service.replicaId, service.partitionId, ReplicaStatus.SYNCING, {markLocalOnly: false},
  );
  return handler.buildReplicaOperationResponse(ReplicaOperationResponseStatus.COMPLETED, {
    partitionId, replicaId: targetReplicaId, nodeId: handler.nodeId,
    actualTargetNodeBootIncarnation: handler.ownerIncarnation,
    buildDigest, targetObservation: observeRecoveryTargetReplica(service),
  });
}

function observedLearnerNotFound(handler, request) {
  return handler.buildReplicaOperationResponse(ReplicaOperationResponseStatus.NOT_FOUND, {
    partitionId: request?.partitionId ?? null,
    replicaId: request?.targetReplicaId ?? null,
    nodeId: handler.nodeId,
  });
}

function promoteObservedRecoveryLearner(handler, service) {
  if (isCatchupLearnerRaftRole(service.role)) {
    service.role = RAFT_ROLE.FOLLOWER;
    service.isJoiningExistingGroup = false;
    service.learnerBootstrapped = true;
    service.cancelLearnerPromotionMonitor?.();
    service.queueRoleUpdate?.(RAFT_ROLE.FOLLOWER);
  }
  handler.seedLocalReplicaVoterRaftRole?.(service.replicaId);
  handler.setLocalReplica(service.replicaId, {
    replicaId: service.replicaId, partitionId: service.partitionId,
    tableName: service.tableName, status: ReplicaStatus.ACTIVE, service,
  });
  handler.seedLocalPriorityServiceRow?.(
    service.replicaId, service.partitionId, SERVICE_STATUS.ACTIVE, {markLocalOnly: false},
  );
  handler.seedLocalReplicaVoterRaftRole?.(service.replicaId);
  service.reassertDurableRaftRole?.();
}

async function handleObserveRecoveryLearner(handler, request) {
  const service = handler.getTrackedService(request?.targetReplicaId);
  if (!service || service.isShutdown || service.partitionId !== request?.partitionId) {
    return observedLearnerNotFound(handler, request);
  }
  if (request.promoted === true) {
    promoteObservedRecoveryLearner(handler, service);
  }
  return handler.buildReplicaOperationResponse(ReplicaOperationResponseStatus.COMPLETED, {
    partitionId: service.partitionId, replicaId: service.replicaId,
    nodeId: handler.nodeId, targetObservation: observeRecoveryTargetReplica(service),
  });
}

export {
  handleMaterializeRecoveryLearner, handleObserveRecoveryLearner,
  hasAnyUnreachableOrDeadClusterNode, latestActiveVoterRecovery,
  planAutonomousPermanentLossRecovery,
  recordReportedTargetBootAndCheckSupersession, recoveryMaterializePayload,
};
