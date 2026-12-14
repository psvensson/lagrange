import {deepFreeze} from '../utils/deep-freeze.js';
import {
  STATE_ABSENT,
  readLowerStateField,
  readStateField,
  readUpperStateField,
} from '../utils/state-field-read.js';
import {
  COLUMN,
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
} from '../constants/index.js';
import {CONTROL_PLANE_READINESS_DEFAULT} from './control-plane-readiness-constants.js';
import {MEMBERSHIP_PUBLICATION_PLANNING_SOURCE} from './control-plane-readiness-service.js';
import {readAllSharedRows} from '../cache/shared-row-read.js';
import {
  MEMBERSHIP_PUBLICATION_READ_PROFILE,
  MEMBERSHIP_PUBLICATION_READ_SOURCE,
  MEMBERSHIP_PUBLICATION_STATUS,
} from './membership-publication-row-contract.js';
import {
  normalizePositiveInteger,
} from './membership-publication-row-helpers.js';
import {
  buildMembershipPublicationEvidenceSnapshot,
  deriveMembershipPublicationCandidate,
  deriveMembershipPublicationCandidateWithBase,
  hasExplicitMembershipPublicationTarget,
  projectMembershipPublicationCandidateForPublisher,
  shouldPreferAuthoritativeMembershipState,
} from './membership-publication-planning-evidence.js';
import {MembershipPublicationCoordinatorReads} from './membership-publication-coordinator-reads.js';
import {
  READINESS_PLANNING_OWNER_DEPENDENCIES,
} from './readiness-planning-version-contract.js';
import {
  captureClusterLiveGuardFingerprint,
} from './readiness-planning-publication-contract.js';

function resolvePlanningLivenessContext(coordinator, options, nodeRows) {
  const recoveryEpochsByNodeId =
    options.recoveryEpochsByNodeId ||
    (coordinator.controlPlaneReadinessService &&
    typeof coordinator.controlPlaneReadinessService
      .getRecoveryEpochHistoryByNodeId === 'function' ?
      coordinator.controlPlaneReadinessService.getRecoveryEpochHistoryByNodeId() :
      null);
  const connectedNodeIds =
    coordinator.controlPlaneReadinessService?.messageRouter &&
    typeof coordinator.controlPlaneReadinessService.messageRouter
      .getConnectedNodes === 'function' ?
      coordinator.controlPlaneReadinessService.messageRouter.getConnectedNodes() :
      [];
  const nowMs = normalizePositiveInteger(options.nowMs, coordinator.now());
  const nodeLivenessByNodeId = options.nodeLivenessByNodeId ||
    (typeof coordinator.controlPlaneReadinessService
      ?.getNodeLivenessProjectionsSync === 'function' ?
      coordinator.controlPlaneReadinessService.getNodeLivenessProjectionsSync(
        nodeRows,
        nowMs,
      ) :
      null);
  return {recoveryEpochsByNodeId, connectedNodeIds, nowMs,
    nodeLivenessByNodeId};
}

const CLUSTER_CANDIDATE_SYNC_ALLOWED_OPTION_KEYS = new Set([
  'deferNestedPriorityRecoveryPlanning',
  'publisherNodeId',
  'nowMs',
]);

function isDefaultClusterCandidateSyncOptions(options) {
  if (!options || typeof options !== 'object' ||
      options.deferNestedPriorityRecoveryPlanning !== true) {
    return false;
  }
  const keys = Object.keys(options);
  for (let index = 0; index < keys.length; index += 1) {
    if (!CLUSTER_CANDIDATE_SYNC_ALLOWED_OPTION_KEYS.has(keys[index])) {
      return false;
    }
  }
  return true;
}

function resolveCoordinatorPublisherNodeId(options, coordinator) {
  if (typeof options?.publisherNodeId === 'string' &&
      options.publisherNodeId.length > 0) {
    return options.publisherNodeId;
  }
  return coordinator.nodeId;
}

const CLUSTER_CANDIDATE_NODES_FINGERPRINT_SEPARATOR = ';';
const CLUSTER_CANDIDATE_OWNER_DEPS_SEPARATOR = ':';

function formatStateFieldForMemo(value) {
  const state = readStateField(value);
  return state === STATE_ABSENT ? '' : state;
}

function isNodeLoadReadyForMemo(row) {
  const maxPct = CONTROL_PLANE_READINESS_DEFAULT.LOAD_READY_MAX_PERCENT;
  const cpu = row?.[COLUMN.HOST_CPU_UTILIZATION_PERCENT];
  const mem = Number(row?.[COLUMN.MEMORY_USAGE_PERCENT]);
  const disk = Number(row?.[COLUMN.DISK_USAGE_PERCENT]);
  return (!Number.isFinite(cpu) || cpu < maxPct) &&
    (!Number.isFinite(mem) || mem < maxPct) &&
    (!Number.isFinite(disk) || disk < maxPct);
}

function formatNodeRowSemanticFingerprint(row) {
  const nodeId = row?.node_id ?? '';
  const status = formatStateFieldForMemo(row?.status);
  const connectionState = formatStateFieldForMemo(row?.connection_state);
  const nodeAddress = row?.node_address ?? '';
  const bootIncarnation = row?.boot_incarnation ?? '';
  const loadReady = isNodeLoadReadyForMemo(row) ? 1 : 0;
  return `${nodeId}|${status}|${connectionState}|` +
    `${nodeAddress}|${bootIncarnation}|${loadReady}`;
}

const SERVICE_STATUS_SEPARATOR = ',';
const SERVICE_PREDICATE_BIT = Object.freeze({
  ADDRESSED: 1,
  ACTIVE_ADDRESSED: 2,
  MESSAGE_GROUP: 4,
  ACTIVE_MESSAGE_GROUP: 8,
  ACTIVE_NON_MESSAGE_GROUP: 16,
});

function updateNodeServicePredicateBucket(bucket, row) {
  const status = readLowerStateField(row?.[COLUMN.STATUS]);
  const isAddressed = typeof row?.[COLUMN.ADDRESS] === 'string' &&
    row[COLUMN.ADDRESS].length > 0;
  const isMg = row?.[COLUMN.SERVICE_TYPE] === SERVICE_TYPE.MESSAGE_GROUP;
  if (isAddressed) bucket.flags |= SERVICE_PREDICATE_BIT.ADDRESSED;
  if (isAddressed && status === SERVICE_STATUS.ACTIVE) {
    bucket.flags |= SERVICE_PREDICATE_BIT.ACTIVE_ADDRESSED;
    bucket.flags |= isMg ?
      SERVICE_PREDICATE_BIT.ACTIVE_MESSAGE_GROUP :
      SERVICE_PREDICATE_BIT.ACTIVE_NON_MESSAGE_GROUP;
  }
  if (isMg) {
    bucket.flags |= SERVICE_PREDICATE_BIT.MESSAGE_GROUP;
    if (isAddressed && status !== STATE_ABSENT) bucket.mgStatuses.add(status);
  }
}

function buildServicesReadinessPredicateFingerprint(cache) {
  const rows = cache?.getAll?.(TABLES.SERVICES);
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const byNode = new Map();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const nodeId = row?.[COLUMN.NODE_ID];
    if (typeof nodeId !== 'string' || nodeId.length === 0) continue;
    let bucket = byNode.get(nodeId);
    if (!bucket) {
      bucket = {flags: 0, mgStatuses: new Set()};
      byNode.set(nodeId, bucket);
    }
    updateNodeServicePredicateBucket(bucket, row);
  }
  const nodeIds = Array.from(byNode.keys()).sort();
  const parts = new Array(nodeIds.length);
  for (let index = 0; index < nodeIds.length; index += 1) {
    const nodeId = nodeIds[index];
    const bucket = byNode.get(nodeId);
    const statuses = Array.from(bucket.mgStatuses).sort().join(SERVICE_STATUS_SEPARATOR);
    parts[index] = `${nodeId}|${bucket.flags}|${statuses}`;
  }
  return parts.join(CLUSTER_CANDIDATE_NODES_FINGERPRINT_SEPARATOR);
}

function collectNodesMemoSnapshot(cache, localNodeId) {
  const rows = cache?.getAll?.(TABLES.NODES);
  const parts = Array.isArray(rows) ? new Array(rows.length) : [];
  const nodeIdSet = new Set();
  if (Array.isArray(rows)) {
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      parts[index] = formatNodeRowSemanticFingerprint(row);
      if (typeof row?.node_id === 'string' && row.node_id.length > 0) {
        nodeIdSet.add(row.node_id);
      }
    }
  }
  if (typeof localNodeId === 'string' && localNodeId.length > 0) {
    nodeIdSet.add(localNodeId);
  }
  parts.sort();
  return {
    nodeIds: Array.from(nodeIdSet).sort(),
    fingerprint: parts.join(CLUSTER_CANDIDATE_NODES_FINGERPRINT_SEPARATOR),
  };
}

function readCacheTableMutationVersion(cache, tableName) {
  return cache?.getTableMutationVersion?.(tableName);
}

function formatCoordinatorOwnerDependencyGenerationsKey(token) {
  const deps = token.ownerDependencyGenerations || {};
  return READINESS_PLANNING_OWNER_DEPENDENCIES
    .map((depName) => deps[depName] ?? 0)
    .join(CLUSTER_CANDIDATE_OWNER_DEPS_SEPARATOR);
}

function formatClusterCandidateBaseMemoKey(
  identity,
  owner,
  token,
  pubVersion,
  cache,
  nodesFingerprint,
  liveGuardFingerprint,
) {
  return `${identity.globalPlanningGeneration}:` +
    `${owner.cacheGeneration}:` +
    `${owner.membershipOwnerGeneration}:` +
    `${owner.recoveryEpochRevision}:` +
    `${owner.readinessSnapshotGeneration}:` +
    `${token.transportTopologyGeneration}:` +
    `${formatCoordinatorOwnerDependencyGenerationsKey(token)}:` +
    `${pubVersion}:` +
    `${cache.getTableMutationVersion(TABLES.NODE_ENDPOINTS)}:` +
    `${nodesFingerprint}:` +
    `${buildServicesReadinessPredicateFingerprint(cache)}:` +
    `${liveGuardFingerprint}`;
}

function retainedSnapshotListsEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (
      left[index].nodeId !== right[index].nodeId ||
      left[index].snapshot !== right[index].snapshot
    ) {
      return false;
    }
  }
  return true;
}

const CLUSTER_CANDIDATE_MEMO_UNAVAILABLE = Object.freeze({available: false});

function readCoordinatorMemoReadinessState(coordinator, options, publisherNodeId) {
  const readiness = coordinator.controlPlaneReadinessService;
  const owner = readiness?.readinessPlanningSnapshotOwner;
  if (!owner || owner.stopped) return CLUSTER_CANDIDATE_MEMO_UNAVAILABLE;
  const nowMs = normalizePositiveInteger(options.nowMs, coordinator.now());
  const identity = readiness.readCurrentPlanningProjectionIdentity?.(
    publisherNodeId,
    nowMs,
  );
  if (!identity) return CLUSTER_CANDIDATE_MEMO_UNAVAILABLE;
  const token = owner.captureToken();
  if (
    !token ||
    token.transportTopologyValid === false ||
    token.generationSaturated
  ) {
    return CLUSTER_CANDIDATE_MEMO_UNAVAILABLE;
  }
  return {available: true, readiness, owner, nowMs, identity, token};
}

function readClusterCandidateSyncMemoKeys(coordinator, options, publisherNodeId) {
  if (!isDefaultClusterCandidateSyncOptions(options)) return null;
  const cache = coordinator.systemTableCache;
  const pubVersion = readCacheTableMutationVersion(
    cache,
    TABLES.CONTROL_PLANE_PUBLICATIONS,
  );
  if (pubVersion === undefined) return null;
  const state = readCoordinatorMemoReadinessState(
    coordinator,
    options,
    publisherNodeId,
  );
  if (!state.available) return null;
  const {readiness, owner, nowMs, identity, token} = state;
  const nodesSnapshot = collectNodesMemoSnapshot(cache, readiness?.nodeId);
  const liveGuard = captureClusterLiveGuardFingerprint(
    readiness,
    owner,
    nodesSnapshot.nodeIds,
    nowMs,
  );
  if (!liveGuard.available) return null;
  const baseKey = formatClusterCandidateBaseMemoKey(
    identity,
    owner,
    token,
    pubVersion,
    cache,
    nodesSnapshot.fingerprint,
    liveGuard.fingerprint,
  );
  const nodeGen = identity.nodePlanningGeneration ?? 0;
  return {
    baseKey,
    publisherKey: `${publisherNodeId}:${nodeGen}:${baseKey}`,
    cache,
    readiness,
    retainedSnapshots: liveGuard.retainedSnapshots,
  };
}

function storeClusterCandidateSyncMemo(
  coordinator,
  publisherNodeId,
  memoKeys,
  candidate,
) {
  const frozenCandidate = deepFreeze(candidate);
  if (!coordinator._clusterCandidateSyncMemoByPublisher) {
    coordinator._clusterCandidateSyncMemoByPublisher = new Map();
  }
  coordinator._clusterCandidateSyncMemoByPublisher.set(publisherNodeId, {
    key: memoKeys.publisherKey,
    cache: memoKeys.cache,
    readiness: memoKeys.readiness,
    retainedSnapshots: memoKeys.retainedSnapshots,
    candidate: frozenCandidate,
  });
  return frozenCandidate;
}

function memoEntryMatchesKeys(entry, expectedKey, memoKeys) {
  return Boolean(entry) &&
    entry.key === expectedKey &&
    entry.cache === memoKeys.cache &&
    entry.readiness === memoKeys.readiness &&
    retainedSnapshotListsEqual(
      entry.retainedSnapshots,
      memoKeys.retainedSnapshots,
    );
}

function invalidateClusterCandidateMemoOnOwnerSwap(coordinator, memoKeys) {
  const baseMemo = coordinator._clusterCandidateBaseSyncMemo;
  if (
    baseMemo &&
    (baseMemo.cache !== memoKeys.cache ||
      baseMemo.readiness !== memoKeys.readiness)
  ) {
    coordinator.clearClusterCandidateSyncMemos();
  }
}

function readMemoizedClusterCandidateSync(
  coordinator,
  memoKeys,
  publisherNodeId,
) {
  if (memoKeys === null) return null;
  invalidateClusterCandidateMemoOnOwnerSwap(coordinator, memoKeys);
  const cached = coordinator._clusterCandidateSyncMemoByPublisher?.get(
    publisherNodeId,
  );
  if (memoEntryMatchesKeys(cached, memoKeys.publisherKey, memoKeys)) {
    return cached.candidate;
  }
  const baseMemo = coordinator._clusterCandidateBaseSyncMemo;
  if (memoEntryMatchesKeys(baseMemo, memoKeys.baseKey, memoKeys)) {
    const projected = projectMembershipPublicationCandidateForPublisher(
      baseMemo.base,
      publisherNodeId,
    );
    return storeClusterCandidateSyncMemo(
      coordinator,
      publisherNodeId,
      memoKeys,
      projected,
    );
  }
  return null;
}

function storeDerivedClusterCandidateSync(
  coordinator,
  options,
  publisherNodeId,
  memoKeys,
  base,
  candidate,
) {
  const postKeys = readClusterCandidateSyncMemoKeys(
    coordinator,
    options,
    publisherNodeId,
  );
  if (
    postKeys?.baseKey === memoKeys.baseKey &&
    retainedSnapshotListsEqual(
      postKeys.retainedSnapshots,
      memoKeys.retainedSnapshots,
    )
  ) {
    coordinator._clusterCandidateBaseSyncMemo = {
      key: memoKeys.baseKey,
      cache: memoKeys.cache,
      readiness: memoKeys.readiness,
      retainedSnapshots: memoKeys.retainedSnapshots,
      base,
    };
  }
  if (
    postKeys?.publisherKey === memoKeys.publisherKey &&
    retainedSnapshotListsEqual(
      postKeys.retainedSnapshots,
      memoKeys.retainedSnapshots,
    )
  ) {
    return storeClusterCandidateSyncMemo(
      coordinator,
      publisherNodeId,
      memoKeys,
      candidate,
    );
  }
  return candidate;
}

class MembershipPublicationCoordinatorPlanning extends
  MembershipPublicationCoordinatorReads {
  clearClusterCandidateSyncMemos() {
    this._clusterCandidateBaseSyncMemo = null;
    this._clusterCandidateSyncMemoByPublisher?.clear();
  }

  deriveClusterMembershipCandidateSync(options = {}) {
    const publisherNodeId = resolveCoordinatorPublisherNodeId(options, this);
    const memoKeys = readClusterCandidateSyncMemoKeys(
      this, options, publisherNodeId,
    );
    const memoized = readMemoizedClusterCandidateSync(
      this, memoKeys, publisherNodeId,
    );
    if (memoized) {
      return memoized;
    }
    const planningSnapshot =
      options.planningSnapshot && typeof options.planningSnapshot === 'object' ?
        options.planningSnapshot :
        this.readPublicationPlanningSnapshotSync(options);
    if (memoKeys === null) {
      return deriveMembershipPublicationCandidate({
        ...options,
        planningSnapshot,
      });
    }
    const {base, candidate} = deriveMembershipPublicationCandidateWithBase({
      ...options,
      planningSnapshot,
    });
    return storeDerivedClusterCandidateSync(
      this, options, publisherNodeId, memoKeys, base, candidate,
    );
  }

  async readPublicationPlanningSnapshot(options = {}) {
    const planningReadOptions = {
      ...options,
      readProfile: MEMBERSHIP_PUBLICATION_READ_PROFILE.PLANNING,
    };
    const latestPublicationRow =
      options.latestPublicationRow || (await this.getLatestPublicationRow(planningReadOptions));
    const latestPublishedPublicationRow =
      options.latestPublishedPublicationRow ||
      (readUpperStateField(latestPublicationRow?.status) ===
      MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED ?
        latestPublicationRow :
        await this.getLatestPublishedPublicationRow(planningReadOptions));
    const preferAuthoritativeMembershipState =
      hasExplicitMembershipPublicationTarget(options) !== true &&
      shouldPreferAuthoritativeMembershipState({
        ...options,
        latestPublicationRow,
        latestPublishedPublicationRow,
      });
    const nodeRows = await this.readTableRows(TABLES.NODES, {
      ...planningReadOptions,
      readSource: preferAuthoritativeMembershipState ?
        MEMBERSHIP_PUBLICATION_READ_SOURCE.AUTHORITATIVE_PREFERRED :
        MEMBERSHIP_PUBLICATION_READ_SOURCE.CACHE_PREFERRED,
      preloadedRows: options.nodeRows,
    });
    const nodeEndpointRows = await this.readTableRows(TABLES.NODE_ENDPOINTS, {
      ...planningReadOptions,
      readSource: preferAuthoritativeMembershipState ?
        MEMBERSHIP_PUBLICATION_READ_SOURCE.AUTHORITATIVE_PREFERRED :
        MEMBERSHIP_PUBLICATION_READ_SOURCE.CACHE_PREFERRED,
      preloadedRows: options.nodeEndpointRows,
    });
    const serviceRows = await this.readTableRows(TABLES.SERVICES, {
      ...planningReadOptions,
      readSource: preferAuthoritativeMembershipState ?
        MEMBERSHIP_PUBLICATION_READ_SOURCE.AUTHORITATIVE_PREFERRED :
        MEMBERSHIP_PUBLICATION_READ_SOURCE.CACHE_PREFERRED,
      preloadedRows: options.serviceRows,
    });
    const partitionRows = await this.readTableRows(TABLES.PARTITIONS, {
      ...planningReadOptions,
      readSource: preferAuthoritativeMembershipState ?
        MEMBERSHIP_PUBLICATION_READ_SOURCE.AUTHORITATIVE_PREFERRED :
        MEMBERSHIP_PUBLICATION_READ_SOURCE.CACHE_PREFERRED,
      preloadedRows: options.partitionRows,
    });
    const replicaOperationRows = await this.readTableRows(
      TABLES.REPLICA_OPERATIONS,
      {
        ...planningReadOptions,
        readSource: preferAuthoritativeMembershipState ?
          MEMBERSHIP_PUBLICATION_READ_SOURCE.AUTHORITATIVE_PREFERRED :
          MEMBERSHIP_PUBLICATION_READ_SOURCE.CACHE_PREFERRED,
        preloadedRows: options.replicaOperationRows,
      },
    );
    const readinessEntries = Array.isArray(options.readinessEntries) ?
      options.readinessEntries :
      this.controlPlaneReadinessService &&
          typeof this.controlPlaneReadinessService.getAllNodeReadiness === 'function' ?
        await this.controlPlaneReadinessService.getAllNodeReadiness({
          allowAuthoritativeRefresh: preferAuthoritativeMembershipState,
          membershipPublicationPlanningSource:
              MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
        }) :
        [];
    const {recoveryEpochsByNodeId, connectedNodeIds, nowMs,
      nodeLivenessByNodeId} = resolvePlanningLivenessContext(
      this,
      options,
      nodeRows,
    );
    // The candidate this path derives carries the PLANNER's recovery
    // evidence - the AVAILABLE planning answer - not the owner read. The
    // owner read composes the durable publication row, which can report a
    // steady, satisfied publication while the planner still holds the
    // priority partitions unspread; a candidate built on it told readiness
    // that priority recovery was inactive, and under degraded publication
    // the source quorum lost its transport-backed recovery grace and its
    // routability. The AVAILABLE surface is synchronous now, so nothing here
    // depends on which answer arrived first. The nested case keeps its
    // existing recursion-breaking contract and derives no planning evidence
    // at all, which is what deferNestedPriorityRecoveryPlanning already means.
    const priorityRecoveryPlanningSnapshot =
      options.deferNestedPriorityRecoveryPlanning === true ?
        null :
        this.controlPlaneReadinessService &&
            typeof this.controlPlaneReadinessService
              .getPriorityRecoveryPlanningSnapshotBestEffort === 'function' ?
          await this.controlPlaneReadinessService
            .getPriorityRecoveryPlanningSnapshotBestEffort(
              options.publisherNodeId || this.nodeId,
              normalizePositiveInteger(options.nowMs, this.now()),
            ) :
          null;
    return buildMembershipPublicationEvidenceSnapshot({
      ...options,
      latestPublicationRow,
      latestPublishedPublicationRow,
      nodeRows,
      nodeEndpointRows,
      serviceRows,
      partitionRows,
      replicaOperationRows,
      readinessEntries,
      recoveryEpochsByNodeId,
      connectedNodeIds,
      nodeLivenessByNodeId,
      priorityRecoveryPlanningSnapshot,
      publisherNodeId: options.publisherNodeId || this.nodeId,
      localNodeId: this.nodeId,
      localNodeResponsive: true,
      nowMs,
    });
  }

  resolvePlanningPublicationRowsSync(options) {
    if (!options.latestPublicationRow && !options.latestPublishedPublicationRow) {
      return this.readPlanningPublicationPairSync(options);
    }
    const latestPublicationRow =
      options.latestPublicationRow || this.getLatestPublicationRowSync(options);
    const latestPublishedPublicationRow =
      options.latestPublishedPublicationRow ||
      (readUpperStateField(latestPublicationRow?.status) ===
      MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED ?
        latestPublicationRow :
        this.getLatestPublishedPublicationRowSync(options));
    return {latestPublicationRow, latestPublishedPublicationRow};
  }

  readPublicationPlanningSnapshotSync(options = {}) {
    const {latestPublicationRow, latestPublishedPublicationRow} =
      this.resolvePlanningPublicationRowsSync(options);
    const nodeRows = Array.isArray(options.nodeRows) ?
      options.nodeRows :
      typeof this.systemTableCache?.getAll === 'function' ?
        this.systemTableCache.getAll(TABLES.NODES) || [] :
        [];
    const nodeEndpointRows = Array.isArray(options.nodeEndpointRows) ?
      options.nodeEndpointRows :
      typeof this.systemTableCache?.getAll === 'function' ?
        this.systemTableCache.getAll(TABLES.NODE_ENDPOINTS) || [] :
        [];
    const serviceRows = Array.isArray(options.serviceRows) ?
      options.serviceRows :
      typeof this.systemTableCache?.getAll === 'function' ?
        readAllSharedRows(this.systemTableCache, TABLES.SERVICES) :
        [];
    const partitionRows = Array.isArray(options.partitionRows) ?
      options.partitionRows :
      typeof this.systemTableCache?.getAll === 'function' ?
        this.systemTableCache.getAll(TABLES.PARTITIONS) || [] :
        [];
    const replicaOperationRows = Array.isArray(options.replicaOperationRows) ?
      options.replicaOperationRows :
      typeof this.systemTableCache?.getAll === 'function' ?
        readAllSharedRows(this.systemTableCache, TABLES.REPLICA_OPERATIONS) :
        [];
    const readinessEntries = Array.isArray(options.readinessEntries) ?
      options.readinessEntries :
      this.controlPlaneReadinessService &&
          typeof this.controlPlaneReadinessService.getAllNodeReadinessSync === 'function' ?
        this.controlPlaneReadinessService.getAllNodeReadinessSync({
          membershipPublicationPlanningSource:
              MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
        }) :
        [];
    const {recoveryEpochsByNodeId, connectedNodeIds, nowMs,
      nodeLivenessByNodeId} = resolvePlanningLivenessContext(
      this,
      options,
      nodeRows,
    );
    return buildMembershipPublicationEvidenceSnapshot({
      ...options,
      latestPublicationRow,
      latestPublishedPublicationRow,
      nodeRows,
      nodeEndpointRows,
      serviceRows,
      partitionRows,
      replicaOperationRows,
      readinessEntries,
      recoveryEpochsByNodeId,
      connectedNodeIds,
      nodeLivenessByNodeId,
      priorityRecoveryPlanningSnapshot: null,
      publisherNodeId: options.publisherNodeId || this.nodeId,
      localNodeId: this.nodeId,
      localNodeResponsive: true,
      nowMs,
    });
  }
}

export {MembershipPublicationCoordinatorPlanning};
