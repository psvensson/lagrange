import {
  classifySystemPartition, getPartitionRowFromCache, resolvePartitionTableId,
} from '../bootstrap/system-partition-classification.js';
import {resolveDesiredReplicationFactor} from '../bootstrap/replication-target-authority.js';
import {normalizeNodeRow, normalizeServiceRow} from '../control-plane/system-row-normalizers.js';
import {isVoterRaftRole} from '../raft/replica-voter-readiness.js';
import {SERVICE_STATUS} from '../constants/service-status.js';
import {UNIFIED_REBALANCER_SHARED} from './unified-rebalancer-shared.js';
import {requestPlacementSourceLeaderHandoff} from '../node/replica-handler-leader-handoff-methods.js';
import {RAFT_ROLE} from '../raft/constants.js';
import {RAFT_OPERATION_OUTCOME} from '../raft/raft-operation-port-constants.js';
import {OPERATION_WORKFLOW_OWNER_SHARED} from './operation-workflow-owner-shared.js';
import {REBALANCE_PLANNING_GATE} from './rebalancer-planning-gate-constants.js';
import {isTargetEligibleForHandoff} from './user-table-leader-placement-revalidation.js';
import {PARTITION_TRANSITION_STATE} from '../partition/partition-constants.js';
import {
  SYSTEM_HANDOFF_DISPOSITION, computeSystemTargetMaxPerHost, countSystemLeadersByHost,
  createLeaderPlacementCureHistory, isNodePressureCongested, isNodeTransportDegraded,
  isPartitionElectiveHandoffTransportCongested, isTargetInBounceCooldown,
  observeLeaderTenureBounce, readLastDispatchAtMs, recordLeaderHandoffDispatch,
  recordObservedSystemPartitionLeaders, selectSystemTableHandoffCandidate,
} from './leader-placement-cure-stability.js';

const {
  COLUMN,
  EntityType,
  STATE,
  SYSTEM_TABLE_NAME,
  TERMINAL_STATUSES,
  isTerminalReplicaOperationRecord,
  normalizeReplicaOperationRecord,
} = UNIFIED_REBALANCER_SHARED;
const {PRIORITY_PUBLICATION_LEADER_HANDOFF_EVIDENCE} =
  OPERATION_WORKFLOW_OWNER_SHARED;

const META_ANCHOR_PARTITION_ID = '_meta-p1';
const CURE_LITERAL = Object.freeze({
  ZERO: 0,
  ONE: 1,
  EMPTY: '',
  FINGERPRINT_SEPARATOR: ',',
  SOURCE_AUTHORITY_UNAVAILABLE: 'source-authority-unavailable',
});
const MIN_SETTLED_PARTITION_COUNT = 2;
const MIN_SURPLUS_LEADER_COUNT = 2;
const LEADER_HANDOFF_RETRY_AFTER_MS =
  PRIORITY_PUBLICATION_LEADER_HANDOFF_EVIDENCE.REQUEST_RETRY_AFTER_MS;
const NORMAL_PARTITION_STATE = 'normal';
const ACTIVE_TOPOLOGY_TRANSITION_STATES = Object.freeze(new Set([
  PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
  PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
  PARTITION_TRANSITION_STATE.SPLIT_CATCHUP,
  PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
  PARTITION_TRANSITION_STATE.MERGE_PREPARING,
  PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
  PARTITION_TRANSITION_STATE.MERGE_CATCHUP,
  PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
]));

const USER_TABLE_LEADER_PLACEMENT_CURE_STATE = Object.freeze({
  NOT_APPLICABLE: 'not_applicable',
  BELOW_MIN_PARTITION_COUNT: 'below_min_partition_count',
  SPREAD_SATISFIED: 'spread_satisfied',
  NOT_SURPLUS_HOST: 'not_surplus_host',
  ANCHOR_RETAINED: 'anchor_retained',
  CENSUS_UNSTABLE: 'census_unstable',
  RETRY_SUPPRESSED: 'retry_suppressed',
  TRANSPORT_CONGESTED: 'transport_congested',
  NO_ELIGIBLE_TARGET: 'no_eligible_target',
  DISPATCH_HANDOFF: 'dispatch_handoff',
});

const CURE_GAP_ACTIONABLE_STATES = Object.freeze(new Set([
  USER_TABLE_LEADER_PLACEMENT_CURE_STATE.CENSUS_UNSTABLE,
  USER_TABLE_LEADER_PLACEMENT_CURE_STATE.DISPATCH_HANDOFF,
  USER_TABLE_LEADER_PLACEMENT_CURE_STATE.NO_ELIGIBLE_TARGET,
  USER_TABLE_LEADER_PLACEMENT_CURE_STATE.RETRY_SUPPRESSED,
  USER_TABLE_LEADER_PLACEMENT_CURE_STATE.TRANSPORT_CONGESTED,
]));

function isUserTableLeaderCureGapActionable(decision) {
  return Boolean(decision) && CURE_GAP_ACTIONABLE_STATES.has(decision.state);
}

const CURE_LOG_MSG = Object.freeze({
  DECISION: 'User-table leader placement cure decision',
  DISPATCHED: 'Leader placement cure source transfer answered',
  DISPATCH_FAILED: 'Leader placement cure source transfer unavailable',
});

function readText(value) {
  return typeof value === 'string' && value.length > CURE_LITERAL.ZERO ? value : null;
}

function isSettledPartitionState(state) {
  if (state === undefined || state === null || state === CURE_LITERAL.EMPTY) {
    return true;
  }
  return String(state).toLowerCase() === NORMAL_PARTITION_STATE;
}

function censusFingerprint(settledPartitions) {
  return settledPartitions
    .map((entry) => `${entry.partitionId}|${entry.leaderNodeId}`)
    .sort()
    .join(CURE_LITERAL.FINGERPRINT_SEPARATOR);
}

function evaluateUserTableLeaderPlacementCure(evidence) {
  const settled = evidence.settledPartitions;
  const fingerprint = censusFingerprint(settled);
  const distinctLeaderHosts = new Set(
    settled.map((entry) => entry.leaderNodeId).filter(Boolean),
  );
  const requiredLeaderHosts = Math.min(settled.length, evidence.eligibleVoterHosts.size);
  const census = Object.freeze({
    distinctLeaderHostCount: distinctLeaderHosts.size,
    eligibleVoterHostCount: evidence.eligibleVoterHosts.size,
    fingerprint,
    requiredLeaderHostCount: requiredLeaderHosts,
    settledPartitionCount: settled.length,
  });
  const decide = (state, extra = {}) => Object.freeze({census, state, ...extra});

  if (settled.length < MIN_SETTLED_PARTITION_COUNT) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.BELOW_MIN_PARTITION_COUNT);
  }
  if (distinctLeaderHosts.size >= requiredLeaderHosts) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.SPREAD_SATISFIED);
  }
  const coLocated = settled
    .filter((entry) => entry.leaderNodeId === evidence.nodeId)
    .map((entry) => entry.partitionId)
    .sort();
  if (coLocated.length < MIN_SURPLUS_LEADER_COUNT) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.NOT_SURPLUS_HOST);
  }
  const shedIndex = coLocated.indexOf(evidence.partitionId) - CURE_LITERAL.ONE;
  if (shedIndex < CURE_LITERAL.ZERO) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.ANCHOR_RETAINED);
  }
  if (evidence.transportCongested === true) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.TRANSPORT_CONGESTED);
  }
  if (fingerprint !== evidence.previousCensusFingerprint) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.CENSUS_UNSTABLE);
  }
  if (
    Number.isFinite(evidence.lastDispatchAtMs) &&
    evidence.nowMs - evidence.lastDispatchAtMs < LEADER_HANDOFF_RETRY_AFTER_MS
  ) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.RETRY_SUPPRESSED);
  }
  const zeroLeaderTargets = evidence.ownVoterFollowers
    .filter((replica) => !distinctLeaderHosts.has(replica.nodeId))
    .sort((left, right) => left.nodeId.localeCompare(right.nodeId));
  if (zeroLeaderTargets.length === CURE_LITERAL.ZERO) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.NO_ELIGIBLE_TARGET);
  }
  const target = zeroLeaderTargets[shedIndex % zeroLeaderTargets.length];
  return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.DISPATCH_HANDOFF, {
    target: Object.freeze({nodeId: target.nodeId, replicaId: target.replicaId}),
  });
}

function isNonPrioritySystemTablePartition(options = {}) {
  const classification = classifySystemPartition(options);
  return classification.systemTable === true &&
    classification.priorityControlPlane === false &&
    classification.formationLivenessDependency === false;
}

function buildSystemCohortCensus(evidence) {
  const settled = evidence.settledPartitions;
  const ownIds = evidence.partitionId !== META_ANCHOR_PARTITION_ID ?
    [evidence.partitionId] :
    [];
  const sortedSystemPartitionIds = [
    ...new Set([...settled.map((entry) => entry.partitionId), ...ownIds]),
  ].sort();
  const ownVoterFollowers = evidence.ownVoterFollowers;
  const ownActiveVoterHosts = [
    ...new Set([
      evidence.nodeId,
      ...ownVoterFollowers.map((follower) => follower.nodeId),
    ]),
  ].sort();
  const distinctLeaderHosts = new Set(
    settled.map((entry) => entry.leaderNodeId).filter(Boolean),
  );
  const targetReplicaCount =
    Number.isSafeInteger(evidence.targetReplicaCount) &&
    evidence.targetReplicaCount > CURE_LITERAL.ZERO ?
      evidence.targetReplicaCount :
      CURE_LITERAL.ZERO;
  const effectiveClusterVoterHostCount = Math.max(
    ownActiveVoterHosts.length,
    evidence.eligibleVoterHosts.size,
  );
  const requiredActiveVoterCount = targetReplicaCount > CURE_LITERAL.ZERO ?
    Math.min(targetReplicaCount, effectiveClusterVoterHostCount) :
    effectiveClusterVoterHostCount;
  const requiredLeaderHosts = Math.min(
    sortedSystemPartitionIds.length,
    ownActiveVoterHosts.length,
  );
  const cohortKey = sortedSystemPartitionIds.join(
    CURE_LITERAL.FINGERPRINT_SEPARATOR,
  );
  const fingerprint =
    `${evidence.partitionId}|${evidence.nodeId}|` +
    `${ownActiveVoterHosts.join(CURE_LITERAL.FINGERPRINT_SEPARATOR)}|` +
    cohortKey;
  return {
    census: Object.freeze({
      distinctLeaderHostCount: distinctLeaderHosts.size,
      eligibleVoterHostCount: effectiveClusterVoterHostCount,
      fingerprint,
      requiredActiveVoterCount,
      requiredLeaderHostCount: requiredLeaderHosts,
      settledPartitionCount: sortedSystemPartitionIds.length,
    }),
    distinctLeaderHosts,
    eligibleVoterHostCount: effectiveClusterVoterHostCount,
    fingerprint,
    ownActiveVoterHosts,
    ownVoterFollowers,
    requiredActiveVoterCount,
    requiredLeaderHosts,
    sortedSystemPartitionIds,
  };
}

function isSystemPartitionRetrySuppressed(evidence) {
  return Number.isFinite(evidence.lastDispatchAtMs) &&
    evidence.nowMs - evidence.lastDispatchAtMs < LEADER_HANDOFF_RETRY_AFTER_MS;
}

function isSystemPartitionTargetIneligible(evidence, cohort) {
  return cohort.ownVoterFollowers.length === CURE_LITERAL.ZERO ||
    cohort.requiredActiveVoterCount < MIN_SETTLED_PARTITION_COUNT ||
    cohort.ownActiveVoterHosts.length < cohort.requiredActiveVoterCount ||
    evidence.hasInFlightReplicaOperation === true;
}

function resolveSystemSelectionState(selection, cohort) {
  if (selection.disposition === SYSTEM_HANDOFF_DISPOSITION.RETAINED) {
    return cohort.distinctLeaderHosts.size >= cohort.requiredLeaderHosts ?
      USER_TABLE_LEADER_PLACEMENT_CURE_STATE.SPREAD_SATISFIED :
      USER_TABLE_LEADER_PLACEMENT_CURE_STATE.ANCHOR_RETAINED;
  }
  if (selection.disposition === SYSTEM_HANDOFF_DISPOSITION.COOLDOWN_SUPPRESSED) {
    return USER_TABLE_LEADER_PLACEMENT_CURE_STATE.RETRY_SUPPRESSED;
  }
  if (selection.disposition === SYSTEM_HANDOFF_DISPOSITION.TRANSPORT_CONGESTED) {
    return USER_TABLE_LEADER_PLACEMENT_CURE_STATE.TRANSPORT_CONGESTED;
  }
  if (selection.disposition === SYSTEM_HANDOFF_DISPOSITION.NO_TARGET || !selection.target) {
    return USER_TABLE_LEADER_PLACEMENT_CURE_STATE.NO_ELIGIBLE_TARGET;
  }
  return USER_TABLE_LEADER_PLACEMENT_CURE_STATE.DISPATCH_HANDOFF;
}

function evaluateSystemTableLeaderPlacementCure(evidence) {
  const cohort = buildSystemCohortCensus(evidence);
  const decide = (state, extra = {}) => Object.freeze({census: cohort.census, state, ...extra});
  if (evidence.partitionId === META_ANCHOR_PARTITION_ID) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.ANCHOR_RETAINED);
  }
  if (cohort.sortedSystemPartitionIds.length < MIN_SETTLED_PARTITION_COUNT) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.BELOW_MIN_PARTITION_COUNT);
  }
  if (isSystemPartitionTargetIneligible(evidence, cohort)) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.NO_ELIGIBLE_TARGET);
  }
  const leaderCountsByHost = countSystemLeadersByHost(
    evidence.settledPartitions, evidence.partitionId, evidence.nodeId, META_ANCHOR_PARTITION_ID,
    {history: evidence.handoffHistory || null, nowMs: evidence.nowMs},
  );
  const targetMaxPerHost = computeSystemTargetMaxPerHost(
    cohort.sortedSystemPartitionIds.length, cohort.eligibleVoterHostCount,
  );
  const eligibleHandoffFollowers = Array.isArray(evidence.eligibleHandoffFollowers) ?
    evidence.eligibleHandoffFollowers : cohort.ownVoterFollowers;
  const selection = selectSystemTableHandoffCandidate({
    cohort, eligibleHandoffFollowers, evidence,
    history: evidence.handoffHistory || null, leaderCountsByHost, targetMaxPerHost,
  });
  const selectionState = resolveSystemSelectionState(selection, cohort);
  if (selectionState !== USER_TABLE_LEADER_PLACEMENT_CURE_STATE.DISPATCH_HANDOFF) {
    return decide(selectionState);
  }
  if (cohort.fingerprint !== evidence.previousCensusFingerprint) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.CENSUS_UNSTABLE);
  }
  if (isSystemPartitionRetrySuppressed(evidence)) {
    return decide(USER_TABLE_LEADER_PLACEMENT_CURE_STATE.RETRY_SUPPRESSED);
  }
  return decide(selectionState, {target: selection.target});
}

function readPartitionIdFromRow(row) {
  return readText(row?.partition_id) || readText(row?.partitionId);
}

function readLeaderNodeIdFromRow(rebalancer, partitionId, row) {
  return partitionId === rebalancer.entityId ?
    rebalancer.nodeId :
    readText(row?.leader_node_id) || readText(row?.leaderNodeId);
}

function readPartitionServiceRows(systemTableCache, partitionId) {
  return systemTableCache.servicesForPartition(partitionId).filter(
    (row) => normalizeServiceRow(row).serviceType === EntityType.PARTITION,
  );
}

function addActiveVoterHost(row, hosts) {
  const service = normalizeServiceRow(row);
  if (
    service.nodeId &&
    service.status === SERVICE_STATUS.ACTIVE &&
    isVoterRaftRole(service.raftRole)
  ) {
    hosts.add(service.nodeId);
  }
}

function collectSettledPartitionsWhere(rebalancer, predicate) {
  const rows = rebalancer.systemTableCache.filter(
    SYSTEM_TABLE_NAME.PARTITIONS,
    predicate,
  );
  const byPartitionId = new Map();
  for (const row of rows) {
    if (!isSettledPartitionState(row?.state)) {
      continue;
    }
    const partitionId = readPartitionIdFromRow(row);
    if (partitionId) {
      byPartitionId.set(partitionId, {
        leaderNodeId: readLeaderNodeIdFromRow(rebalancer, partitionId, row),
        partitionId,
      });
    }
  }
  return byPartitionId;
}

function isNonTerminalReplicaOperationRow(row, nowMs) {
  if (!row || typeof row !== 'object') {
    return false;
  }
  const normalized = normalizeReplicaOperationRecord(row, {nowMs});
  if (!normalized.partitionId && !normalized.entityId) {
    return false;
  }
  return normalized.type.length > CURE_LITERAL.ZERO ?
    !isTerminalReplicaOperationRecord(normalized) :
    !TERMINAL_STATUSES.includes(normalized.status);
}

function collectInFlightReplicaOperationPartitionIds(systemTableCache, nowMs) {
  const partitionIds = new Set();
  const rows = systemTableCache.filter(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    (row) => isNonTerminalReplicaOperationRow(row, nowMs),
  );
  for (const row of rows) {
    const normalized = normalizeReplicaOperationRecord(row, {nowMs});
    if (normalized.partitionId) partitionIds.add(normalized.partitionId);
    if (normalized.entityId) partitionIds.add(normalized.entityId);
  }
  return partitionIds;
}

function resolveCachedTableRow(systemTableCache, tableId) {
  if (!systemTableCache || !tableId) {
    return null;
  }
  const row = systemTableCache.get(SYSTEM_TABLE_NAME.TABLES, tableId) || null;
  if (!row) return null;
  const rowTableId = readText(row.table_id);
  return rowTableId === tableId ? row : null;
}

function isTableInActiveTopologyTransition(tableRow) {
  if (!tableRow) return false;
  const transitionState = readText(tableRow.partition_transition_state);
  if (
    transitionState &&
    ACTIVE_TOPOLOGY_TRANSITION_STATES.has(transitionState.toLowerCase())
  ) {
    return true;
  }
  const pendingVersion = Number(tableRow.pending_partition_version);
  return Number.isInteger(pendingVersion) && pendingVersion > CURE_LITERAL.ZERO;
}

function isPartitionRowInTableActiveEpoch(partitionRow, tableRow) {
  if (!tableRow) return true;
  const activeVersion = Number(tableRow.active_partition_version);
  const rowVersion = Number(partitionRow?.partition_version);
  if (
    !Number.isInteger(activeVersion) ||
    activeVersion <= CURE_LITERAL.ZERO ||
    !Number.isInteger(rowVersion) ||
    rowVersion <= CURE_LITERAL.ZERO
  ) {
    return true;
  }
  return rowVersion === activeVersion;
}

function collectSettledTablePartitions(rebalancer, tableId) {
  const tableRow = resolveCachedTableRow(rebalancer.systemTableCache, tableId);
  if (isTableInActiveTopologyTransition(tableRow)) {
    return [];
  }
  const ownPartitionRow = getPartitionRowFromCache(
    rebalancer.systemTableCache,
    rebalancer.entityId,
  );
  if (ownPartitionRow && !isPartitionRowInTableActiveEpoch(ownPartitionRow, tableRow)) {
    return [];
  }
  return [...collectSettledPartitionsWhere(
    rebalancer,
    (row) =>
      resolvePartitionTableId({partitionRow: row}) === tableId &&
      isPartitionRowInTableActiveEpoch(row, tableRow),
  ).values()];
}

function collectEligibleVoterHostsForPartitionIds(systemTableCache, partitionIds) {
  const hosts = new Set();
  for (const partitionId of partitionIds) {
    for (const row of readPartitionServiceRows(systemTableCache, partitionId)) {
      addActiveVoterHost(row, hosts);
    }
  }
  return hosts;
}

function collectEligibleVoterHosts(rebalancer, settledPartitions) {
  const partitionIds = new Set(settledPartitions.map((entry) => entry.partitionId));
  return collectEligibleVoterHostsForPartitionIds(rebalancer.systemTableCache, partitionIds);
}

function indexPartitionRowForPassCensus(row, indexState) {
  const partitionId = readPartitionIdFromRow(row);
  if (!partitionId) return;
  indexState.partitionRowsById.set(partitionId, row);
  const classification = classifySystemPartition({partitionId, partitionRow: row});
  if (classification.systemTable !== true) return;
  indexState.systemPartitionIds.add(partitionId);
  if (classification.priorityControlPlane || classification.formationLivenessDependency) return;
  if (isSettledPartitionState(row?.state)) {
    indexState.settledSystemPartitionsById.set(partitionId, {
      leaderNodeId: readText(row?.leader_node_id) || readText(row?.leaderNodeId), partitionId,
    });
  }
}

const HANDOFF_NOT_CANCELLED = () => false;

function buildSharedLeaderPlacementPassCensus(owner, nowMs = Date.now()) {
  const systemTableCache = owner?.systemTableCache;
  if (!systemTableCache) return null;
  const partitionRows = systemTableCache.filter(SYSTEM_TABLE_NAME.PARTITIONS, () => true);
  const indexState = {
    partitionRowsById: new Map(),
    settledSystemPartitionsById: new Map(),
    systemPartitionIds: new Set(),
  };
  for (const row of partitionRows) {
    indexPartitionRowForPassCensus(row, indexState);
  }
  const inFlightReplicaOperationPartitionIds =
    collectInFlightReplicaOperationPartitionIds(systemTableCache, nowMs);
  const systemEligibleVoterHosts = collectEligibleVoterHostsForPartitionIds(
    systemTableCache, indexState.systemPartitionIds,
  );
  return {
    inFlightReplicaOperationPartitionIds,
    partitionRowsById: indexState.partitionRowsById,
    settledSystemPartitionsById: indexState.settledSystemPartitionsById,
    systemEligibleVoterHosts,
  };
}

function resolveSettledSystemPartitionsFromCensus(rebalancer, passCensus) {
  const settled = [];
  let hasOwn = rebalancer.entityId === META_ANCHOR_PARTITION_ID;
  for (const entry of passCensus.settledSystemPartitionsById.values()) {
    const isOwn = entry.partitionId === rebalancer.entityId;
    if (isOwn) hasOwn = true;
    settled.push(isOwn ?
      {leaderNodeId: rebalancer.nodeId, partitionId: entry.partitionId} :
      entry);
  }
  if (!hasOwn) {
    settled.push({leaderNodeId: rebalancer.nodeId, partitionId: rebalancer.entityId});
  }
  return settled;
}

function isCachedNodeLeaseExpired(nodeRow, nowMs) {
  if (!Object.hasOwn(nodeRow, COLUMN.READY_LEASE_EXPIRES_AT)) return false;
  const leaseExpiresAt = nodeRow[COLUMN.READY_LEASE_EXPIRES_AT];
  return leaseExpiresAt === null ||
    (Number.isFinite(leaseExpiresAt) && Number.isFinite(nowMs) && leaseExpiresAt <= nowMs);
}

function isCachedNodeRowIneligible(nodeRow, nowMs) {
  if (!nodeRow) return false;
  const normalized = normalizeNodeRow(nodeRow);
  if (normalized.status && normalized.status !== SERVICE_STATUS.ACTIVE) return true;
  if (normalized.connectionState && normalized.connectionState !== STATE.READY) return true;
  return isCachedNodeLeaseExpired(nodeRow, nowMs);
}

function isNodeReadinessIneligible(rebalancer, nodeId) {
  const readiness = rebalancer?.controlPlaneReadinessService;
  return readiness?.projectNodeLiveness?.(nodeId)?.readyNow === false;
}

function isCachedNodeIneligibleForHandoff(rebalancer, nodeId, nowMs) {
  if (!nodeId || isNodeReadinessIneligible(rebalancer, nodeId)) return true;
  if (isNodeTransportDegraded(rebalancer?.messageRouter, nodeId, nowMs)) return true;
  const nodeRow = rebalancer?.systemTableCache?.get?.(SYSTEM_TABLE_NAME.NODES, nodeId) || null;
  return isCachedNodeRowIneligible(nodeRow, nowMs) || isNodePressureCongested(nodeRow, nowMs);
}

function resolveCureHistory(rebalancer) {
  if (rebalancer?.leaderPlacementCureHistory) return rebalancer.leaderPlacementCureHistory;
  if (!rebalancer.userTableLeaderPlacementCureHistory) {
    rebalancer.userTableLeaderPlacementCureHistory = createLeaderPlacementCureHistory();
  }
  return rebalancer.userTableLeaderPlacementCureHistory;
}

function collectOwnActiveVoterFollowers(rebalancer) {
  const followers = [];
  for (const row of rebalancer.getCurrentReplicas()) {
    const service = normalizeServiceRow(row);
    if (service.nodeId && service.nodeId !== rebalancer.nodeId &&
        service.status === SERVICE_STATUS.ACTIVE && isVoterRaftRole(service.raftRole)) {
      const replicaId = service.serviceId || service.replicaId;
      if (replicaId) followers.push({nodeId: service.nodeId, replicaId});
    }
  }
  return followers;
}

function collectEligibleHandoffFollowers(rebalancer, nowMs) {
  const history = resolveCureHistory(rebalancer);
  return collectOwnActiveVoterFollowers(rebalancer).filter(
    (follower) =>
      !isCachedNodeIneligibleForHandoff(rebalancer, follower.nodeId, nowMs) &&
      !isTargetInBounceCooldown(history, rebalancer.entityId, follower.nodeId, nowMs),
  );
}

function readLocalSourceTerm(rebalancer) {
  const services = rebalancer?.cdcIntegrationService?.partitionServicesProvider?.();
  const service = services?.get?.(rebalancer.replicaId);
  const status = service?.raft?.readStatus?.();
  return Number.isFinite(status?.term) ? status.term : null;
}

function resolveCureState(rebalancer) {
  if (!rebalancer.userTableLeaderPlacementCureState) {
    rebalancer.userTableLeaderPlacementCureState = {
      censusFingerprint: null, lastDispatchAtMs: null, lastLoggedState: null,
    };
  }
  return rebalancer.userTableLeaderPlacementCureState;
}

const HANDOFF_REVALIDATION_DEPS = Object.freeze({
  buildSharedLeaderPlacementPassCensus, buildSystemCohortCensus, censusFingerprint,
  collectEligibleHandoffFollowers, collectEligibleVoterHosts, collectOwnActiveVoterFollowers,
  collectSettledTablePartitions, isOrdinaryUserTablePartition,
  isPartitionElectiveHandoffTransportCongested, isSettledPartitionState,
  isSystemPartitionTargetIneligible, isSystemTableCohortCurePartition, resolveCachedPartitionRow,
  resolveCureHistory, resolveSettledSystemPartitionsFromCensus,
});

function isValidHandoffSourceStatus(status, entityId, replicaId, targetReplicaId) {
  return Boolean(status) && status.role === RAFT_ROLE.LEADER && status.groupId === entityId &&
    status.replicaIdentity === replicaId && Boolean(replicaId) && targetReplicaId !== replicaId;
}

async function dispatchLeaderHandoff(rebalancer, decision, nowMs, options = {}) {
  const {
    isCancelled = HANDOFF_NOT_CANCELLED,
    nowFn = Number.isFinite(options.nowMs) ? () => options.nowMs : Date.now,
  } = options;
  if (rebalancer.isShuttingDown || isCancelled()) return;
  const history = resolveCureHistory(rebalancer);
  resolveCureState(rebalancer).lastDispatchAtMs = nowMs;
  const {entityId, replicaId} = rebalancer;
  recordLeaderHandoffDispatch(history, {
    nowMs, partitionId: entityId, targetNodeId: null, term: null,
  });
  const {nodeId: targetNodeId, replicaId: targetReplicaId} = decision.target;
  const detail = {entityId, replicaId, targetNodeId, targetReplicaId};
  try {
    const currentSource = () => {
      const services = rebalancer.cdcIntegrationService.partitionServicesProvider();
      const service = services?.get(replicaId);
      return service?.partitionId === entityId && service.replicaId === replicaId ? service : null;
    };
    const source = currentSource();
    const port = source?.raft;
    const status = port?.readStatus();
    if (!isValidHandoffSourceStatus(status, entityId, replicaId, targetReplicaId)) {
      rebalancer.logger.warn(CURE_LOG_MSG.DISPATCH_FAILED, {
        ...detail, reason: CURE_LITERAL.SOURCE_AUTHORITY_UNAVAILABLE,
      });
      return;
    }
    const admitExecution = () => !isCancelled() && isRebalancerEligibleForCure(rebalancer) &&
      currentSource() === source && source.raft === port && !source.isShutdown &&
      isTargetEligibleForHandoff(rebalancer, decision, nowFn(), HANDOFF_REVALIDATION_DEPS);
    const result = await requestPlacementSourceLeaderHandoff(
      source, status, targetReplicaId, admitExecution,
    );
    if (result?.outcome === RAFT_OPERATION_OUTCOME.CORE_OK) {
      recordLeaderHandoffDispatch(history, {
        nowMs, partitionId: entityId, targetNodeId, term: status.term,
      });
    }
    rebalancer.logger.info(CURE_LOG_MSG.DISPATCHED, {...detail, term: status.term,
      outcome: result.outcome, reason: result.reason});
  } catch (error) {
    rebalancer.logger.warn(CURE_LOG_MSG.DISPATCH_FAILED, {...detail, error: error.message});
  }
}

function isOrdinaryUserTablePartition(rebalancer, partitionRow) {
  return rebalancer.entityType === EntityType.PARTITION &&
    rebalancer.entityId !== META_ANCHOR_PARTITION_ID &&
    classifySystemPartition({partitionId: rebalancer.entityId, partitionRow}).systemTable === false;
}

function isSystemTableCohortCurePartition(rebalancer, partitionRow) {
  return rebalancer.entityType === EntityType.PARTITION && (
    rebalancer.entityId === META_ANCHOR_PARTITION_ID ||
    isNonPrioritySystemTablePartition({partitionId: rebalancer.entityId, partitionRow})
  );
}

function evaluateSystemCohortCureForRebalancer(
  rebalancer, partitionRow, cureState, nowMs, sharedPassCensus = null,
) {
  const passCensus = sharedPassCensus || buildSharedLeaderPlacementPassCensus(rebalancer, nowMs);
  const {replicationFactor} = resolveDesiredReplicationFactor(partitionRow);
  const history = resolveCureHistory(rebalancer);
  const settledPartitions = resolveSettledSystemPartitionsFromCensus(rebalancer, passCensus);
  if (!sharedPassCensus) {
    const targetMaxPerHost = computeSystemTargetMaxPerHost(
      settledPartitions.length, passCensus.systemEligibleVoterHosts.size,
    );
    recordObservedSystemPartitionLeaders(history, {
      nowMs, selfNodeId: rebalancer.nodeId, settledPartitions, targetMaxPerHost,
    });
  }
  const lastDispatchAtMs = readLastDispatchAtMs(
    history, rebalancer.entityId, cureState.lastDispatchAtMs,
  );
  const ownVoterFollowers = collectOwnActiveVoterFollowers(rebalancer);
  const transportCongested = isPartitionElectiveHandoffTransportCongested(
    rebalancer.messageRouter, ownVoterFollowers.map((follower) => follower.nodeId),
  );
  return evaluateSystemTableLeaderPlacementCure({
    eligibleHandoffFollowers: collectEligibleHandoffFollowers(rebalancer, nowMs),
    eligibleVoterHosts: passCensus.systemEligibleVoterHosts,
    handoffHistory: history,
    hasInFlightReplicaOperation:
      passCensus.inFlightReplicaOperationPartitionIds.has(rebalancer.entityId),
    lastDispatchAtMs,
    nodeId: rebalancer.nodeId,
    nowMs,
    ownVoterFollowers,
    partitionId: rebalancer.entityId,
    previousCensusFingerprint: cureState.censusFingerprint,
    settledPartitions,
    targetReplicaCount: replicationFactor,
    transportCongested,
  });
}

function evaluateUserTableCureForRebalancer(rebalancer, tableId, cureState, nowMs) {
  const settledPartitions = collectSettledTablePartitions(rebalancer, tableId);
  const history = resolveCureHistory(rebalancer);
  const lastDispatchAtMs = readLastDispatchAtMs(
    history, rebalancer.entityId, cureState.lastDispatchAtMs,
  );
  const ownVoterFollowers = collectOwnActiveVoterFollowers(rebalancer);
  const transportCongested = isPartitionElectiveHandoffTransportCongested(
    rebalancer.messageRouter, ownVoterFollowers.map((follower) => follower.nodeId),
  );
  return evaluateUserTableLeaderPlacementCure({
    eligibleVoterHosts: collectEligibleVoterHosts(rebalancer, settledPartitions),
    lastDispatchAtMs,
    nodeId: rebalancer.nodeId,
    nowMs,
    ownVoterFollowers: collectEligibleHandoffFollowers(rebalancer, nowMs),
    partitionId: rebalancer.entityId,
    previousCensusFingerprint: cureState.censusFingerprint,
    settledPartitions,
    transportCongested,
  });
}

function isRebalancerEligibleForCure(rebalancer) {
  return !rebalancer.isShuttingDown &&
    rebalancer.isLeader === true &&
    rebalancer.isStabilized?.() !== false;
}

function recordAndLogCureEvaluation(rebalancer, cureState, decision) {
  cureState.censusFingerprint =
    decision.state === USER_TABLE_LEADER_PLACEMENT_CURE_STATE.NO_ELIGIBLE_TARGET ?
      null : decision.census.fingerprint;
  if (decision.state !== cureState.lastLoggedState) {
    cureState.lastLoggedState = decision.state;
    rebalancer.logger.info(CURE_LOG_MSG.DECISION, {
      census: decision.census, entityId: rebalancer.entityId, state: decision.state,
    });
  }
}

function resolveCachedPartitionRow(rebalancer, sharedPassCensus) {
  return sharedPassCensus?.partitionRowsById instanceof Map ?
    sharedPassCensus.partitionRowsById.get(rebalancer.entityId) || null :
    getPartitionRowFromCache(rebalancer.systemTableCache, rebalancer.entityId);
}

function evaluateRebalancerLeaderPlacementCurePass(rebalancer, options = {}) {
  if (!isRebalancerEligibleForCure(rebalancer)) return null;
  const sharedPassCensus = options.sharedPassCensus || null;
  const partitionRow = resolveCachedPartitionRow(rebalancer, sharedPassCensus);
  const systemCohort = isSystemTableCohortCurePartition(rebalancer, partitionRow);
  const tableId = systemCohort ?
    null : resolvePartitionTableId({partitionId: rebalancer.entityId, partitionRow});
  if (!systemCohort && (!isOrdinaryUserTablePartition(rebalancer, partitionRow) || !tableId)) {
    return null;
  }
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const cureState = resolveCureState(rebalancer);
  observeLeaderTenureBounce(resolveCureHistory(rebalancer), {
    currentTerm: readLocalSourceTerm(rebalancer), nowMs, partitionId: rebalancer.entityId,
  });
  const decision = systemCohort ?
    evaluateSystemCohortCureForRebalancer(
      rebalancer, partitionRow, cureState, nowMs, sharedPassCensus,
    ) :
    evaluateUserTableCureForRebalancer(rebalancer, tableId, cureState, nowMs);
  recordAndLogCureEvaluation(rebalancer, cureState, decision);
  return decision;
}

async function applyUserTableLeaderPlacementCure(rebalancer, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const decision = evaluateRebalancerLeaderPlacementCurePass(rebalancer, {...options, nowMs});
  if (decision?.state === USER_TABLE_LEADER_PLACEMENT_CURE_STATE.DISPATCH_HANDOFF) {
    await dispatchLeaderHandoff(rebalancer, decision, nowMs, options);
  }
  return decision;
}

async function evaluateLeaderPlacementCureBehindPrioritySpreadGate(rebalancer, blocker) {
  if (
    blocker?.decision?.gate !== REBALANCE_PLANNING_GATE.CONTROL_PLANE_PRIORITY_SPREAD ||
    rebalancer.resolveTransportBackpressurePlanningGateDecision()
  ) {
    return;
  }
  await applyUserTableLeaderPlacementCure(rebalancer);
}

export {
  LEADER_HANDOFF_RETRY_AFTER_MS, USER_TABLE_LEADER_PLACEMENT_CURE_STATE,
  applyUserTableLeaderPlacementCure, buildSharedLeaderPlacementPassCensus, dispatchLeaderHandoff,
  evaluateLeaderPlacementCureBehindPrioritySpreadGate, evaluateRebalancerLeaderPlacementCurePass,
  evaluateSystemTableLeaderPlacementCure, evaluateUserTableLeaderPlacementCure,
  isUserTableLeaderCureGapActionable, readPartitionServiceRows,
};
