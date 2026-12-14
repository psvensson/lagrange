// Recovered SERVICES publication for completed permanent member loss
// recoveries of hosted partition leaders on ReplicaHandler: the committed
// publication authority, the per-partition publication chain, and the
// completed and superseded recovery censuses that decide whether it is owed.

import {
  REPLICATION_TARGET_SOURCE,
  resolveDesiredReplicationFactor,
} from '../bootstrap/replication-target-authority.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {COLUMN, SERVICE_STATUS, SERVICE_TYPE, TABLES} from '../constants/index.js';
import {CONTROL_PLANE_MUTATION_OPERATION} from '../control-plane/control-plane-system-table-gateway.js';
import {PRESSURE_WORK_CLASS} from '../control-plane/pressure-governor.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_DEFAULT as DEFAULT_VALUE,
  PARTITION_MEMBERSHIP_RECOVERY_ERROR as ERROR,
  PARTITION_MEMBERSHIP_RECOVERY_FENCE_NOTICE_TYPE,
} from '../partition/partition-membership-recovery-constants.js';
import {
  NODE_HOST_IDENTITY_STATE,
  readNodeHostIdentity,
} from '../topology/node-host-identity.js';
import {
  TRANSPORT_DELIVERY_OUTCOME_REASON_CODE,
  classifyThrownDeliveryError,
  deliveryAnswerOf,
  deliveryTransportOf,
  isDeliveredTransportDeliveryOutcome,
} from '../transport/transport-semantic-outcome.js';
import {
  isExcludedRecoveryServiceReplica, noteExcludedRecoveryServiceReplica,
  readCommittedMembershipRecoveriesIn, registerRecoveryPublicationPartitionService,
} from '../partition/partition-membership-recovery.js';
import {readPartitionCommittedMembership} from '../partition/partition-service-raft-membership-administration.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {COMMITTED_MEMBERSHIP_ANSWER_KIND, COMMITTED_MEMBERSHIP_READ_PURPOSE} from '../raft/raft-committed-membership-constants.js';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function resolveRecoveryMetadataGateway(handler) {
  if (handler?.controlPlaneSystemTableGateway) {
    return handler.controlPlaneSystemTableGateway;
  }
  return handler?.getControlPlaneSystemTableGateway?.() ?? null;
}

function isTargetSourceOfLaterRecovery(allRecoveries, recovery) {
  return allRecoveries.some((record) =>
    record.decisionId !== recovery.decisionId &&
    (String(record.sourcePeerId) === String(recovery.targetPeerId) ||
      record.sourceReplicaId === recovery.targetReplicaId));
}

function isStoppedRecoveryLeader(leaderService) {
  return leaderService.isShutdown ||
    leaderService.raft?.readStatus?.()?.role !== RAFT_ROLE.LEADER;
}

function committedVoterPeerIds(membership) {
  return new Set((membership.voters || []).map(String));
}

function resolveDeclaredTargetReplicaCount(leaderService) {
  const partitionRow = leaderService?.systemTableCache?.get?.(
    TABLES.PARTITIONS, leaderService.partitionId) ?? null;
  const target = resolveDesiredReplicationFactor(partitionRow);
  return target.source === REPLICATION_TARGET_SOURCE.UNDECLARED ?
    0 : target.replicationFactor;
}

const MIN_DIRECT_RETIREMENT_VOTER_COUNT = 4;
const QUORUM_PARITY_DIVISOR = 2;
const ODD_QUORUM_REMAINDER = 1;

function canRetireExcludedVoterDirectly(leaderService, membership) {
  const voters = membership?.voters || [];
  const targetReplicaCount = resolveDeclaredTargetReplicaCount(leaderService);
  return targetReplicaCount > 0 &&
    voters.length >= MIN_DIRECT_RETIREMENT_VOTER_COUNT &&
    (voters.length - 1) >= targetReplicaCount &&
    (voters.length - 1) % QUORUM_PARITY_DIVISOR === ODD_QUORUM_REMAINDER;
}

async function readRecoveryPublicationAuthority(leaderService, recovery, cache = null) {
  registerRecoveryPublicationPartitionService(leaderService, cache);
  if (!leaderService || isStoppedRecoveryLeader(leaderService)) {
    return {available: false, targetStillVoter: false, sourceStillAbsent: false};
  }
  const current = await readPartitionCommittedMembership(
    leaderService, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT,
  );
  if (current?.kind !== COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED ||
      isStoppedRecoveryLeader(leaderService)) {
    return {available: false, targetStillVoter: false, sourceStillAbsent: false};
  }
  const currentVoters = committedVoterPeerIds(current);
  const allRecoveries = readCommittedMembershipRecoveriesIn(leaderService);
  const targetReplacedLater = isTargetSourceOfLaterRecovery(allRecoveries, recovery);
  if (targetReplacedLater) {
    noteExcludedRecoveryServiceReplica(
      recovery.targetReplicaId, recovery.targetReplicaCreatedAt, cache);
  }
  const sourceStillAbsent = !currentVoters.has(String(recovery.sourcePeerId));
  if (sourceStillAbsent) {
    noteExcludedRecoveryServiceReplica(
      recovery.sourceReplicaId, recovery.sourceReplicaCreatedAt, cache);
  }
  return {
    available: true,
    targetStillVoter: isNonEmptyString(recovery.targetPeerId) &&
      !targetReplacedLater && currentVoters.has(String(recovery.targetPeerId)),
    sourceStillAbsent,
  };
}

function registerRecoveryPublicationServices(handler, leaderService, cache) {
  registerRecoveryPublicationPartitionService(leaderService, cache);
  if (handler?.localServices instanceof Map) {
    for (const svc of handler.localServices.values()) {
      registerRecoveryPublicationPartitionService(svc, cache);
    }
  }
}

function recoveryNowMs(handler) {
  return Number(handler?.timeSource?.now?.() ?? Date.now());
}

function recoveredTargetServicesRow(recovery, targetAddress, nowMs) {
  if (!isNonEmptyString(recovery?.targetReplicaId)) return null;
  const resolvedAddress = isNonEmptyString(targetAddress) ?
    targetAddress : `${recovery.targetNodeId}/partition/${recovery.targetReplicaId}`;
  return {
    service_id: recovery.targetReplicaId, replica_id: recovery.targetReplicaId,
    partition_id: recovery.partitionId, service_type: SERVICE_TYPE.PARTITION,
    node_id: recovery.targetNodeId, address: resolvedAddress,
    status: SERVICE_STATUS.ACTIVE, raft_role: RAFT_ROLE.FOLLOWER,
    created_at: recovery.targetReplicaCreatedAt,
    state_entered_at: recovery.targetReplicaCreatedAt, updated_at: nowMs,
  };
}

function recoveryPublicationChainsOf(handler) {
  return handler.recoveryPublicationChains instanceof Map ?
    handler.recoveryPublicationChains : (handler.recoveryPublicationChains = new Map());
}

function recoveryPublicationInFlightOf(handler) {
  return handler.recoveryPublicationInFlight instanceof Map ?
    handler.recoveryPublicationInFlight : (handler.recoveryPublicationInFlight = new Map());
}

function isPublishedTargetExcluded({recovery, cache}) {
  return isExcludedRecoveryServiceReplica(
    recovery.targetReplicaId, recovery.targetReplicaCreatedAt, cache);
}

function excludePublishedTarget({recovery, cache}) {
  noteExcludedRecoveryServiceReplica(
    recovery.targetReplicaId, recovery.targetReplicaCreatedAt, cache);
}

function logRecoveryPublicationTransition(handler, recovery, error) {
  handler.logger?.debug?.(ERROR.CONFIGURATION_IN_TRANSITION, {
    partitionId: recovery.partitionId, error: error?.message ?? String(error),
  });
}

function mayRefreshRecoveredTarget(publication, mid) {
  return mid.available && mid.targetStillVoter && !isPublishedTargetExcluded(publication) &&
    publication.gateway.updateSystemTableRow;
}

function isRecoveredTargetWithdrawn(publication, postTarget) {
  return isPublishedTargetExcluded(publication) ||
    (postTarget.available && !postTarget.targetStillVoter);
}

function mayDeleteWithdrawnTarget(handler, postTarget) {
  return !handler?.shuttingDown && postTarget.available;
}

async function publishRecoveredTargetRow(publication) {
  const {handler, recovery, leaderService, cache, gateway, targetRow, writeOptions} = publication;
  let targetPersisted = false;
  try {
    const updatedAt = recoveryNowMs(handler);
    const inserted = await gateway.submitMutation({
      operation: CONTROL_PLANE_MUTATION_OPERATION.INSERT,
      tableName: SYSTEM_TABLE_NAME.SERVICES,
      row: {...targetRow, updated_at: updatedAt},
    }, {...writeOptions, ignoreExisting: true});
    const mid = await readRecoveryPublicationAuthority(leaderService, recovery, cache);
    let updatedOk = true;
    if (mayRefreshRecoveredTarget(publication, mid)) {
      const updated = await gateway.updateSystemTableRow(
        SYSTEM_TABLE_NAME.SERVICES,
        {service_id: recovery.targetReplicaId, node_id: recovery.targetNodeId},
        {status: SERVICE_STATUS.ACTIVE, raft_role: RAFT_ROLE.FOLLOWER, updated_at: updatedAt},
        writeOptions,
      );
      if (updated?.success === false) updatedOk = false;
    }
    const postTarget = await readRecoveryPublicationAuthority(leaderService, recovery, cache);
    if (isRecoveredTargetWithdrawn(publication, postTarget)) {
      excludePublishedTarget(publication);
      if (mayDeleteWithdrawnTarget(handler, postTarget)) {
        await gateway.deleteSystemTableRow(
          SYSTEM_TABLE_NAME.SERVICES, {service_id: recovery.targetReplicaId}, writeOptions);
      }
      targetPersisted = postTarget.available;
    } else if (postTarget.available && inserted?.success !== false && updatedOk) {
      targetPersisted = true;
    }
  } catch (error) {
    logRecoveryPublicationTransition(handler, recovery, error);
  }
  return targetPersisted;
}

async function retractRecoveredTargetRow(publication) {
  const {recovery, gateway, writeOptions} = publication;
  let targetPersisted = false;
  excludePublishedTarget(publication);
  try {
    const retracted = await gateway.deleteSystemTableRow(
      SYSTEM_TABLE_NAME.SERVICES, {service_id: recovery.targetReplicaId}, writeOptions);
    targetPersisted = retracted?.success !== false;
  } catch (_error) {
    targetPersisted = false;
  }
  return targetPersisted;
}

async function retractAbsentRecoverySource(publication) {
  const {handler, recovery, cache, gateway, writeOptions} = publication;
  let sourceDeleted = false;
  noteExcludedRecoveryServiceReplica(
    recovery.sourceReplicaId, recovery.sourceReplicaCreatedAt, cache);
  try {
    const deleted = await gateway.deleteSystemTableRow(
      SYSTEM_TABLE_NAME.SERVICES, {service_id: recovery.sourceReplicaId}, writeOptions);
    if (deleted?.success !== false) sourceDeleted = true;
  } catch (error) {
    logRecoveryPublicationTransition(handler, recovery, error);
  }
  return sourceDeleted;
}

function markRecoveryPublished(leaderService, recovery, targetStillVoter = true) {
  leaderService.persistedCompletedRecoveryDecisionIds ??= new Set();
  leaderService.persistedCompletedRecoveryDecisionIds.add(recovery.decisionId);
  leaderService.retractedRecoveryTargetDecisionIds ??= new Set();
  if (targetStillVoter) {
    leaderService.retractedRecoveryTargetDecisionIds.delete(recovery.decisionId);
  } else {
    leaderService.retractedRecoveryTargetDecisionIds.add(recovery.decisionId);
  }
  if (leaderService.lastCompletedMembershipRecovery?.decisionId === recovery.decisionId) {
    leaderService.lastCompletedMembershipRecoveryPersisted = true;
  }
}

async function publishRecoveredServicesRows(publication) {
  const {recovery, leaderService, cache} = publication;
  const pre = await readRecoveryPublicationAuthority(leaderService, recovery, cache);
  if (!pre.available) return false;
  const hasTarget = isNonEmptyString(recovery.targetReplicaId);
  const keepTarget = hasTarget && pre.targetStillVoter && !isPublishedTargetExcluded(publication);
  let targetPersisted = true;
  if (hasTarget) {
    targetPersisted = keepTarget ?
      await publishRecoveredTargetRow(publication) :
      await retractRecoveredTargetRow(publication);
  }
  const sourceDeleted = pre.sourceStillAbsent ?
    await retractAbsentRecoverySource(publication) : false;
  const fullyPublished = targetPersisted && pre.sourceStillAbsent && sourceDeleted;
  if (leaderService && fullyPublished) markRecoveryPublished(leaderService, recovery, keepTarget);
  return pre.sourceStillAbsent ? fullyPublished : targetPersisted;
}

function persistRecoveredServicesRowsAsync(
  handler, recovery, targetAddress, leaderService = null,
) {
  const cache = handler?.systemTableCache ?? null;
  registerRecoveryPublicationServices(handler, leaderService, cache);
  const gateway = resolveRecoveryMetadataGateway(handler);
  const nowMs = recoveryNowMs(handler);
  const targetRow = recoveredTargetServicesRow(recovery, targetAddress, nowMs);
  if (!gateway || !gateway.submitMutation || !gateway.deleteSystemTableRow) {
    return Promise.resolve(false);
  }
  const writeOptions = {
    workClass: PRESSURE_WORK_CLASS.CRITICAL,
    deliveryPriority: DEFAULT_VALUE.DELIVERY_PRIORITY_CRITICAL,
  };
  const chains = recoveryPublicationChainsOf(handler);
  const inFlight = recoveryPublicationInFlightOf(handler);
  const previous = chains.get(recovery.partitionId) ?? Promise.resolve(false);
  const publication = Object.freeze({handler, recovery, leaderService, cache, gateway,
    targetRow, writeOptions});
  const run = previous.catch(() => false).then(() => publishRecoveredServicesRows(publication))
    .finally(() => {
      if (inFlight.get(recovery.partitionId) === run) {
        inFlight.delete(recovery.partitionId);
      }
    });
  chains.set(recovery.partitionId, run);
  inFlight.set(recovery.partitionId, run);
  return run;
}

function cachedServiceRow(cache, replicaId) {
  return cache.get(TABLES.SERVICES, replicaId) ?? null;
}

function isRecoveryTargetExpectedAbsent(leaderService, record, allRecoveries, voterPeerIds) {
  if (isTargetSourceOfLaterRecovery(allRecoveries, record)) return true;
  if (voterPeerIds !== null && !voterPeerIds.has(String(record.targetPeerId))) return true;
  const retracted = leaderService?.retractedRecoveryTargetDecisionIds;
  return retracted instanceof Set && retracted.has(record.decisionId);
}

function needsCompletedRecoveryPublication(
  handler, leaderService, record, allRecoveries, voterPeerIds = null,
) {
  const persistedSet = leaderService?.persistedCompletedRecoveryDecisionIds;
  if (!(persistedSet instanceof Set) || !persistedSet.has(record.decisionId)) return true;
  const cache = handler?.systemTableCache;
  if (!cache || !cache.get) return false;
  if (cachedServiceRow(cache, record.sourceReplicaId) !== null) return true;
  if (!isNonEmptyString(record.targetReplicaId)) return false;
  const targetRow = cachedServiceRow(cache, record.targetReplicaId);
  if (isRecoveryTargetExpectedAbsent(leaderService, record, allRecoveries, voterPeerIds)) {
    return targetRow !== null;
  }
  return targetRow === null || targetRow[COLUMN.STATUS] !== SERVICE_STATUS.ACTIVE;
}

const MAX_EXCLUDED_FENCE_REDRIVE_ATTEMPTS = 3;

function buildLatestRecoveryBySource(records) {
  const latestBySource = new Map();
  for (const record of records) {
    latestBySource.set(String(record.sourcePeerId), record);
  }
  return latestBySource;
}

function isSupersededRecoveryRecord(latestBySource, records, record) {
  const latest = latestBySource.get(String(record.sourcePeerId));
  if (!latest || record.decisionId === latest.decisionId ||
      record.targetReplicaId === latest.targetReplicaId) {
    return false;
  }
  return !isTargetSourceOfLaterRecovery(records, record);
}

function collectUnsettledSupersededRecoveries(
  leaderService, allRecoveries = null, voterPeerIds = null,
) {
  const records = Array.isArray(allRecoveries) ?
    allRecoveries : readCommittedMembershipRecoveriesIn(leaderService);
  if (records.length <= 1) return [];
  const settled = leaderService?.settledSupersededTargetReplicaIds;
  const latestBySource = buildLatestRecoveryBySource(records);
  return records.filter((record) => {
    if (!isSupersededRecoveryRecord(latestBySource, records, record)) return false;
    if (settled instanceof Set && settled.has(record.targetReplicaId)) return false;
    return !(voterPeerIds && voterPeerIds.has(String(record.targetPeerId)));
  });
}

function excludedFenceNoticeStatesOf(leaderService) {
  if (!(leaderService.excludedFenceNoticeStates instanceof Map)) {
    leaderService.excludedFenceNoticeStates = new Map();
  }
  return leaderService.excludedFenceNoticeStates;
}

function excludedFenceNoticeStateFor(leaderService, decisionId) {
  const states = excludedFenceNoticeStatesOf(leaderService);
  let state = states.get(decisionId);
  if (!state) {
    state = {settled: false, attempts: 0};
    states.set(decisionId, state);
  }
  return state;
}

function isExcludedFenceNoticeActive(leaderService, decisionId) {
  const state = leaderService?.excludedFenceNoticeStates?.get?.(decisionId);
  if (!state) return true;
  return state.settled !== true &&
    state.attempts < MAX_EXCLUDED_FENCE_REDRIVE_ATTEMPTS;
}

function isExcludedSourceFenceNoticeSettled(delivery) {
  const transport = deliveryTransportOf(delivery);
  if (transport.reasonCode === TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.NO_HANDLER ||
      transport.noHandler === true) {
    return true;
  }
  if (!isDeliveredTransportDeliveryOutcome(transport)) return false;
  const answer = deliveryAnswerOf(delivery);
  return answer?.fenced === true || answer?.success === true;
}

function isExcludedSourceFenceNoticeSettledError(error) {
  return classifyThrownDeliveryError(error).reasonCode ===
    TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.NO_HANDLER;
}

function needsExcludedFenceNoticeRedrive(handler, leaderService, record) {
  if (!handler?.messageRouter?.deliver || !record ||
      !isNonEmptyString(record.sourceNodeId) ||
      !isNonEmptyString(record.sourceReplicaId)) {
    return false;
  }
  return isExcludedFenceNoticeActive(leaderService, record.decisionId);
}

function resolveFenceNoticeTransport(handler) {
  if (!handler || handler.shuttingDown) return null;
  const signal = handler.shutdownAbortController ?
    handler.shutdownAbortController.signal : null;
  if (signal && signal.aborted === true) return null;
  const router = handler.messageRouter;
  if (!router || !router.deliver) return null;
  return {router, signal};
}

function buildExcludedFenceDeliveryOptions(sourceNodeId, signal) {
  const deliveryOptions = {
    targetNodeId: sourceNodeId,
    deliveryPriority: DEFAULT_VALUE.DELIVERY_PRIORITY_CRITICAL,
    timeoutMs: DEFAULT_VALUE.MIN_OBSERVE_BUDGET_MS,
  };
  if (signal) deliveryOptions.signal = signal;
  return deliveryOptions;
}

function logExcludedFenceNoticeError(handler, partitionId, error) {
  handler.logger?.debug?.(ERROR.RETIRED_MEMBER_FENCED, {
    partitionId,
    error: error ? error.message : String(error),
  });
}

function recordExcludedFenceNoticeOutcome(state, settled) {
  if (!state) return;
  if (settled) {
    state.settled = true;
  } else {
    state.attempts += 1;
  }
}

async function notifyExcludedSourceFence(handler, recovery, leaderService = null) {
  const transport = resolveFenceNoticeTransport(handler);
  if (!transport || !recovery) return false;
  const state = leaderService ?
    excludedFenceNoticeStateFor(leaderService, recovery.decisionId) : null;
  if (state?.settled === true) return true;
  if (state && state.attempts >= MAX_EXCLUDED_FENCE_REDRIVE_ATTEMPTS) return false;
  const excludedAddress =
    `${recovery.sourceNodeId}/partition/${recovery.sourceReplicaId}`;
  try {
    const delivery = await transport.router.deliver(excludedAddress, {
      type: PARTITION_MEMBERSHIP_RECOVERY_FENCE_NOTICE_TYPE,
      recovery,
    }, buildExcludedFenceDeliveryOptions(recovery.sourceNodeId, transport.signal));
    const settled = isExcludedSourceFenceNoticeSettled(delivery);
    recordExcludedFenceNoticeOutcome(state, settled);
    return settled;
  } catch (error) {
    if (isExcludedSourceFenceNoticeSettledError(error)) {
      recordExcludedFenceNoticeOutcome(state, true);
      return true;
    }
    recordExcludedFenceNoticeOutcome(state, false);
    logExcludedFenceNoticeError(handler, recovery.partitionId, error);
  }
  return false;
}

function publicationStillOwed(published, gateway) {
  return !published && gateway?.submitMutation && gateway?.deleteSystemTableRow;
}

function needsInProgressRecoveryTargetPublication(
  handler, leaderService, record, allRecoveries, voterPeerIds,
) {
  if (!isNonEmptyString(record.targetReplicaId)) return false;
  if (isRecoveryTargetExpectedAbsent(leaderService, record, allRecoveries, voterPeerIds)) {
    return false;
  }
  const cache = handler?.systemTableCache;
  if (cache?.get) {
    const targetRow = cachedServiceRow(cache, record.targetReplicaId);
    return targetRow === null || targetRow[COLUMN.STATUS] !== SERVICE_STATUS.ACTIVE;
  }
  const published = leaderService?.publishedInProgressRecoveryTargetDecisionIds;
  return !(published instanceof Set && published.has(record.decisionId));
}

async function reconcileInProgressPromotedTargetRecord(
  handler, leaderService, record, allRecoveries, gateway, voterPeerIds,
) {
  if (!needsInProgressRecoveryTargetPublication(
    handler, leaderService, record, allRecoveries, voterPeerIds,
  )) {
    return false;
  }
  const targetAddress = `${record.targetNodeId}/partition/${record.targetReplicaId}`;
  const published = await persistRecoveredServicesRowsAsync(
    handler, record, targetAddress, leaderService);
  if (published) {
    leaderService.publishedInProgressRecoveryTargetDecisionIds ??= new Set();
    leaderService.publishedInProgressRecoveryTargetDecisionIds.add(record.decisionId);
  }
  return publicationStillOwed(published, gateway);
}

async function reconcileCompletedRecoveryRecord(
  handler, leaderService, record, allRecoveries, gateway, voterPeerIds = null,
) {
  if (voterPeerIds !== null && voterPeerIds.has(String(record.sourcePeerId))) {
    return reconcileInProgressPromotedTargetRecord(
      handler, leaderService, record, allRecoveries, gateway, voterPeerIds);
  }
  let pending = false;
  // Publish recovered SERVICES rows first so an unreachable evicted source
  // node timeout can never stall control-plane metadata convergence.
  if (needsCompletedRecoveryPublication(
    handler, leaderService, record, allRecoveries, voterPeerIds,
  )) {
    leaderService.lastCompletedMembershipRecovery = record;
    leaderService.lastCompletedMembershipRecoveryPersisted = false;
    const targetAddress = isNonEmptyString(record.targetReplicaId) ?
      `${record.targetNodeId}/partition/${record.targetReplicaId}` : null;
    const published = await persistRecoveredServicesRowsAsync(
      handler, record, targetAddress, leaderService);
    if (publicationStillOwed(published, gateway)) pending = true;
  }
  if (needsExcludedFenceNoticeRedrive(handler, leaderService, record)) {
    await notifyExcludedSourceFence(handler, record, leaderService);
    if (needsExcludedFenceNoticeRedrive(handler, leaderService, record)) {
      pending = true;
    }
  }
  return pending;
}

function isPromotedTargetWithActiveSource(record, allRecoveries, voterPeerIds) {
  return voterPeerIds.has(String(record.sourcePeerId)) &&
    isNonEmptyString(record.targetPeerId) &&
    voterPeerIds.has(String(record.targetPeerId)) &&
    !isTargetSourceOfLaterRecovery(allRecoveries, record);
}

function collectCompletedRecoveriesForPublication(leaderService, allRecoveries, voterPeerIds) {
  const latestBySource = buildLatestRecoveryBySource(allRecoveries);
  const completed = allRecoveries.filter((record) =>
    !isSupersededRecoveryRecord(latestBySource, allRecoveries, record) &&
    (!voterPeerIds.has(String(record.sourcePeerId)) ||
      isPromotedTargetWithActiveSource(record, allRecoveries, voterPeerIds)));
  const last = leaderService.lastCompletedMembershipRecovery;
  if (last?.directSourceRetirement === true &&
      !voterPeerIds.has(String(last.sourcePeerId)) &&
      !allRecoveries.some((record) => record.decisionId === last.decisionId)) {
    completed.push(last);
  }
  return completed;
}

async function reconcileCompletedMembershipRecoveryPublications(handler, leaderService) {
  if (!leaderService || leaderService.isShutdown) {
    return Object.freeze({pendingPublication: false});
  }
  if (recoveryPublicationInFlightOf(handler).has(leaderService.partitionId)) {
    return Object.freeze({pendingPublication: true});
  }
  const resolvedMembership = await readPartitionCommittedMembership(
    leaderService, COMMITTED_MEMBERSHIP_READ_PURPOSE.RETIREMENT);
  if (resolvedMembership?.kind !== COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED) {
    return Object.freeze({pendingPublication: false});
  }
  const voterPeerIds = committedVoterPeerIds(resolvedMembership);
  const allRecoveries = readCommittedMembershipRecoveriesIn(leaderService);
  const completedRecoveries = collectCompletedRecoveriesForPublication(
    leaderService, allRecoveries, voterPeerIds);
  if (completedRecoveries.length === 0) return Object.freeze({pendingPublication: false});
  if (recoveryPublicationInFlightOf(handler).has(leaderService.partitionId)) {
    return Object.freeze({pendingPublication: true});
  }
  let pendingPublication = false;
  const gateway = resolveRecoveryMetadataGateway(handler);
  for (const record of completedRecoveries) {
    const recordPending = await reconcileCompletedRecoveryRecord(
      handler, leaderService, record, allRecoveries, gateway, voterPeerIds);
    if (recordPending) pendingPublication = true;
  }
  return Object.freeze({pendingPublication});
}

function hasPendingDirectSourceRetirementPublication(handler, leaderService, records) {
  const last = leaderService.lastCompletedMembershipRecovery;
  if (last?.directSourceRetirement !== true ||
      records.some((record) => record.decisionId === last.decisionId)) {
    return false;
  }
  return needsCompletedRecoveryPublication(handler, leaderService, last, records) ||
    needsExcludedFenceNoticeRedrive(handler, leaderService, last);
}

function hasUnpublishedCompletedMembershipRecovery(handler, leaderService) {
  if (!leaderService || leaderService.isShutdown || !leaderService.db) return false;
  if (leaderService.lastCompletedMembershipRecovery &&
      leaderService.lastCompletedMembershipRecoveryPersisted !== true) {
    return true;
  }
  const records = readCommittedMembershipRecoveriesIn(leaderService);
  if (hasPendingDirectSourceRetirementPublication(handler, leaderService, records)) {
    return true;
  }
  if (records.length === 0) return false;
  if (collectUnsettledSupersededRecoveries(leaderService, records).length > 0) return true;
  const latestBySource = buildLatestRecoveryBySource(records);
  return records.some((record) =>
    !isSupersededRecoveryRecord(latestBySource, records, record) &&
    (needsCompletedRecoveryPublication(handler, leaderService, record, records) ||
      needsExcludedFenceNoticeRedrive(handler, leaderService, record)));
}

function detachFencedServiceFromRegistries(handler, service) {
  const replicaId = service.replicaId;
  if (!isNonEmptyString(replicaId)) return;
  if (handler.localServices && handler.localServices.get(replicaId) === service) {
    handler.localServices.delete(replicaId);
  }
  const localEntry = handler.localReplicas ?
    handler.localReplicas.get(replicaId) : null;
  if (localEntry && (!localEntry.service || localEntry.service === service)) {
    handler.localReplicas.delete(replicaId);
  }
}

async function retireExcludedFencedService(handler, service, _recovery = null) {
  if (!handler || !service) return false;
  detachFencedServiceFromRegistries(handler, service);
  await service.shutdown?.();
  return true;
}

function collectSurvivingOccupiedHostIds(nodeRows, excludedNodeIds, sourceNodeId = null) {
  const occupiedHostIds = new Set();
  for (const row of nodeRows || []) {
    const nodeId = row?.[COLUMN.NODE_ID];
    if (!isNonEmptyString(nodeId) || !excludedNodeIds.has(nodeId) || nodeId === sourceNodeId) {
      continue;
    }
    const hostIdentity = readNodeHostIdentity(row);
    if (hostIdentity.state === NODE_HOST_IDENTITY_STATE.DECLARED) {
      occupiedHostIds.add(hostIdentity.hostId);
    }
  }
  return occupiedHostIds;
}

function isDistinctCandidateHost(nodeRow, occupiedHostIds) {
  if (!occupiedHostIds || occupiedHostIds.size === 0) return true;
  const hostIdentity = readNodeHostIdentity(nodeRow);
  return hostIdentity.state === NODE_HOST_IDENTITY_STATE.DECLARED &&
    !occupiedHostIds.has(hostIdentity.hostId);
}

function compareRecoveryReplacementCandidates(left, right) {
  if (left.distinctHost !== right.distinctHost) {
    return left.distinctHost ? -1 : 1;
  }
  if (left.readyNow !== right.readyNow) {
    return left.readyNow ? -1 : 1;
  }
  return left.nodeId.localeCompare(right.nodeId);
}

export {
  canRetireExcludedVoterDirectly, collectSurvivingOccupiedHostIds,
  collectUnsettledSupersededRecoveries, committedVoterPeerIds,
  compareRecoveryReplacementCandidates, hasUnpublishedCompletedMembershipRecovery,
  isDistinctCandidateHost, notifyExcludedSourceFence,
  persistRecoveredServicesRowsAsync, reconcileCompletedMembershipRecoveryPublications,
  retireExcludedFencedService,
};
