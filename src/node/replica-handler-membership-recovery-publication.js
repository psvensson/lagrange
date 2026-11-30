// Recovered SERVICES publication for completed permanent member loss
// recoveries of hosted partition leaders on ReplicaHandler: the committed
// publication authority, the per-partition publication chain, and the
// completed and superseded recovery censuses that decide whether it is owed.

import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {COLUMN, SERVICE_STATUS, SERVICE_TYPE, TABLES} from '../constants/index.js';
import {CONTROL_PLANE_MUTATION_OPERATION} from '../control-plane/control-plane-system-table-gateway.js';
import {PRESSURE_WORK_CLASS} from '../control-plane/pressure-governor.js';
import {
  PARTITION_MEMBERSHIP_RECOVERY_DEFAULT as DEFAULT_VALUE,
  PARTITION_MEMBERSHIP_RECOVERY_ERROR as ERROR,
} from '../partition/partition-membership-recovery-constants.js';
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
    targetStillVoter: !targetReplacedLater && currentVoters.has(String(recovery.targetPeerId)),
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

function markRecoveryPublished(leaderService, recovery) {
  leaderService.persistedCompletedRecoveryDecisionIds ??= new Set();
  leaderService.persistedCompletedRecoveryDecisionIds.add(recovery.decisionId);
  if (leaderService.lastCompletedMembershipRecovery?.decisionId === recovery.decisionId) {
    leaderService.lastCompletedMembershipRecoveryPersisted = true;
  }
}

async function publishRecoveredServicesRows(publication) {
  const {recovery, leaderService, cache} = publication;
  const pre = await readRecoveryPublicationAuthority(leaderService, recovery, cache);
  if (!pre.available) return false;
  const targetPersisted = pre.targetStillVoter && !isPublishedTargetExcluded(publication) ?
    await publishRecoveredTargetRow(publication) :
    await retractRecoveredTargetRow(publication);
  let sourceDeleted = !pre.sourceStillAbsent;
  if (pre.sourceStillAbsent) {
    sourceDeleted = await retractAbsentRecoverySource(publication);
  }
  const published = targetPersisted && sourceDeleted;
  if (leaderService && published) markRecoveryPublished(leaderService, recovery);
  return published;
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

function needsCompletedRecoveryPublication(handler, leaderService, record, allRecoveries) {
  const persistedSet = leaderService?.persistedCompletedRecoveryDecisionIds;
  if (!(persistedSet instanceof Set) || !persistedSet.has(record.decisionId)) return true;
  const cache = handler?.systemTableCache;
  if (!cache || !cache.get) return false;
  if (cachedServiceRow(cache, record.sourceReplicaId) !== null) return true;
  const targetRow = cachedServiceRow(cache, record.targetReplicaId);
  if (isTargetSourceOfLaterRecovery(allRecoveries, record)) {
    return targetRow !== null;
  }
  return targetRow === null || targetRow[COLUMN.STATUS] !== SERVICE_STATUS.ACTIVE;
}

function collectUnsettledSupersededRecoveries(
  leaderService, allRecoveries = null, voterPeerIds = null,
) {
  const records = Array.isArray(allRecoveries) ?
    allRecoveries : readCommittedMembershipRecoveriesIn(leaderService);
  if (records.length <= 1) return [];
  const settled = leaderService?.settledSupersededTargetReplicaIds;
  const latestBySource = new Map();
  for (const record of records) {
    latestBySource.set(String(record.sourcePeerId), record);
  }
  return records.filter((record) => {
    const latest = latestBySource.get(String(record.sourcePeerId));
    if (!latest || record.decisionId === latest.decisionId ||
        record.targetReplicaId === latest.targetReplicaId) {
      return false;
    }
    if (settled instanceof Set && settled.has(record.targetReplicaId)) return false;
    if (voterPeerIds && voterPeerIds.has(String(record.targetPeerId))) return false;
    return !isTargetSourceOfLaterRecovery(records, record);
  });
}

function publicationStillOwed(published, gateway) {
  return !published && gateway?.submitMutation && gateway?.deleteSystemTableRow;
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
  const completedRecoveries = allRecoveries.filter((record) =>
    !voterPeerIds.has(String(record.sourcePeerId)) &&
    (voterPeerIds.has(String(record.targetPeerId)) ||
      isTargetSourceOfLaterRecovery(allRecoveries, record)));
  if (completedRecoveries.length === 0) return Object.freeze({pendingPublication: false});
  if (recoveryPublicationInFlightOf(handler).has(leaderService.partitionId)) {
    return Object.freeze({pendingPublication: true});
  }
  let pendingPublication = false;
  const gateway = resolveRecoveryMetadataGateway(handler);
  for (const record of completedRecoveries) {
    if (!needsCompletedRecoveryPublication(handler, leaderService, record, allRecoveries)) continue;
    leaderService.lastCompletedMembershipRecovery = record;
    leaderService.lastCompletedMembershipRecoveryPersisted = false;
    const published = await persistRecoveredServicesRowsAsync(
      handler, record, `${record.targetNodeId}/partition/${record.targetReplicaId}`, leaderService);
    if (publicationStillOwed(published, gateway)) {
      pendingPublication = true;
    }
  }
  return Object.freeze({pendingPublication});
}

function hasUnpublishedCompletedMembershipRecovery(handler, leaderService) {
  if (!leaderService || leaderService.isShutdown || !leaderService.db) return false;
  if (leaderService.lastCompletedMembershipRecovery &&
      leaderService.lastCompletedMembershipRecoveryPersisted !== true) {
    return true;
  }
  const records = readCommittedMembershipRecoveriesIn(leaderService);
  if (records.length === 0) return false;
  if (collectUnsettledSupersededRecoveries(leaderService, records).length > 0) return true;
  return records.some((record) =>
    needsCompletedRecoveryPublication(handler, leaderService, record, records));
}

export {
  collectUnsettledSupersededRecoveries, committedVoterPeerIds,
  hasUnpublishedCompletedMembershipRecovery,
  persistRecoveredServicesRowsAsync, reconcileCompletedMembershipRecoveryPublications,
};
