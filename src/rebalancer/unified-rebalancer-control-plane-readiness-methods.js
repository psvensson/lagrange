import {readLowerStateField, readUpperStateField} from '../utils/state-field-read.js';
import {UNIFIED_REBALANCER_SHARED} from './unified-rebalancer-shared.js';
import {isCatchupLearnerRaftRole} from '../raft/replica-voter-readiness.js';
import {readAllSharedRows} from '../cache/shared-row-read.js';
import {
  REPLICATION_TARGET_SOURCE,
  resolveDesiredReplicationFactor,
} from '../bootstrap/replication-target-authority.js';
import {
  READINESS_PLANNING_REASON,
} from '../control-plane/readiness-planning-version-contract.js';

const {
  CONTROL_PLANE_PUBLICATION_STATUS,
  CONTROL_PLANE_READINESS_DIMENSION,
  EntityType,
  PRIORITY_CONTROL_PLANE_RECOVERY_FALLBACK_REPLICA_COUNT,
  SERVICE_STATUS,
  SYSTEM_TABLE_NAME,
  classifySystemPartition,
  getPartitionRowFromCache,
} = UNIFIED_REBALANCER_SHARED;

const CONTROL_PLANE_READINESS_CONSTRUCTOR = 'constructor';
const STALE_PLANNING_TOKEN_STATUS = 'stale';
const DEFERRED_READINESS_STATE = 'deferred';
const PURE_DEFERRAL_CODES = Object.freeze(new Set([
  'planning_snapshot_refresh_pending',
  'freshness_not_current',
  'completed_record_absent',
]));

function isPureDeferralCodeEntry(entry) {
  const raw = typeof entry === 'string' ?
    entry :
    (entry && typeof entry === 'object' && typeof entry.code === 'string' ?
      entry.code :
      '');
  const code = raw.trim();
  return code.length > 0 && PURE_DEFERRAL_CODES.has(code);
}

function hasAnyPureDeferralCode(entries) {
  return Array.isArray(entries) && entries.some(isPureDeferralCodeEntry);
}

function hasDeferredReadinessPlanningMarker(readiness) {
  if (!readiness || typeof readiness !== 'object') {
    return false;
  }
  if (
    readLowerStateField(readiness.readinessPlanningTokenStatus) ===
      STALE_PLANNING_TOKEN_STATUS ||
    readLowerStateField(readiness.state) === DEFERRED_READINESS_STATE
  ) {
    return true;
  }
  return (
    hasAnyPureDeferralCode(readiness.failedTerms) ||
    hasAnyPureDeferralCode(readiness.reasonCodes) ||
    hasAnyPureDeferralCode(readiness.reasons)
  );
}

function listHasNonDeferralEntry(entries) {
  return (
    Array.isArray(entries) &&
    entries.length > 0 &&
    entries.some((entry) => !isPureDeferralCodeEntry(entry))
  );
}

function scalarReasonIsNonDeferral(value) {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value !== 'string') {
    return true;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && !PURE_DEFERRAL_CODES.has(trimmed);
}

function hasSubstantiveReadinessDenial(readiness) {
  return (
    listHasNonDeferralEntry(readiness.failedTerms) ||
    listHasNonDeferralEntry(readiness.reasonCodes) ||
    listHasNonDeferralEntry(readiness.reasons) ||
    listHasNonDeferralEntry(readiness.runtimeAuthority?.reasonCodes) ||
    listHasNonDeferralEntry(
      readiness.projectionReadinessContract?.activeGate?.reasonCodes,
    ) ||
    scalarReasonIsNonDeferral(readiness.reasonCode) ||
    scalarReasonIsNonDeferral(readiness.runtimeAuthority?.failure?.reason)
  );
}

// Pure evidence-absent deferral check: returns true ONLY when deferral markers
// are present AND every reason/term/code belongs strictly to PURE_DEFERRAL_CODES.
// Any substantive denial (process_not_alive, cluster_member_unhealthy, etc.)
// preserved by buildDeferredSnapshot fails closed to false.
function isDeferredNodeReadinessSnapshot(readiness) {
  return (
    hasDeferredReadinessPlanningMarker(readiness) &&
    !hasSubstantiveReadinessDenial(readiness)
  );
}

function addCandidateNodeIds(target, candidateNodeIds) {
  for (const nodeId of candidateNodeIds) {
    if (typeof nodeId === 'string' && nodeId.length > 0) {
      target.add(nodeId);
    }
  }
}

function addNodeRowIds(target, rows) {
  if (!Array.isArray(rows)) {
    return;
  }
  for (const row of rows) {
    if (row?.node_id) {
      target.add(row.node_id);
    }
  }
}

class UnifiedRebalancerControlPlaneReadinessMethods {
  /**
   * Whether this rebalancer manages a system table partition.
   * @return {boolean}
   */
  isSystemPartitionEntity() {
    if (this.entityType !== EntityType.PARTITION) {
      return false;
    }
    const partitionRow = getPartitionRowFromCache(
      this.systemTableCache,
      this.entityId,
    );
    return classifySystemPartition({
      partitionId: this.entityId,
      partitionRow,
    }).systemTable;
  }

  /**
   * Resolve the readiness decision dimension for node-level rebalancer gates.
   * Critical system partitions must continue converging while publication
   * membership is still closing ACK_PENDING; ordinary entities remain strict.
   *
   * @return {string}
   * @private
   */
  resolveNodeReadinessDecisionDimension() {
    if (this.isSystemPartitionEntity()) {
      return CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE;
    }
    return CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE;
  }

  /**
   * Resolve node readiness sync snapshot for the requested readiness options.
   * Always delegates to the single canonical planning owner queue path rather
   * than synchronously reconciling inline when deferred.
   *
   * @param {string} nodeId
   * @param {Object} [readinessOptions={}]
   * @return {Object|null}
   * @private
   */
  resolveNodeReadinessSyncSnapshot(nodeId, readinessOptions = {}) {
    return this.controlPlaneReadinessService?.getNodeReadinessSync(
      nodeId,
      readinessOptions,
    );
  }

  resolveDeferredReadinessRefreshPlan(candidateNodeIds = null) {
    const readinessService = this.controlPlaneReadinessService;
    const owner = readinessService?.readinessPlanningSnapshotOwner;
    if (!readinessService || !owner || owner.stopped) {
      return null;
    }
    const nodeIds = this.collectDeferredReadinessCandidateNodeIds(
      readinessService,
      candidateNodeIds,
    );
    if (nodeIds.size === 0) {
      return null;
    }
    const readinessOptions = {
      decisionDimension: this.resolveNodeReadinessDecisionDimension(),
    };
    if (this.isFormationLivenessDependencyPartition()) {
      readinessOptions.allowStaleOnCacheChange = false;
    }
    return {readinessService, owner, nodeIds, readinessOptions};
  }

  enqueueDeferredAvailableNodeReadiness(candidateNodeIds = null) {
    const plan = this.resolveDeferredReadinessRefreshPlan(candidateNodeIds);
    if (!plan) {
      return [];
    }
    const {readinessService, owner, nodeIds, readinessOptions} = plan;
    const enqueued = [];
    for (const nodeId of nodeIds) {
      if (owner.stopped) {
        break;
      }
      const syncSnapshot = readinessService.getNodeReadinessSync?.(
        nodeId,
        readinessOptions,
      );
      if (!hasDeferredReadinessPlanningMarker(syncSnapshot)) {
        continue;
      }
      owner.enqueueBuild(
        nodeId,
        READINESS_PLANNING_REASON.LIVE_VETO,
        readinessOptions,
      );
      enqueued.push(nodeId);
    }
    return enqueued;
  }

  async refreshDeferredAvailableNodeReadiness(candidateNodeIds = null) {
    const plan = this.resolveDeferredReadinessRefreshPlan(candidateNodeIds);
    if (!plan) {
      return;
    }
    const {readinessService, owner, nodeIds, readinessOptions} = plan;
    for (const nodeId of nodeIds) {
      if (owner.stopped) {
        return;
      }
      const syncSnapshot = readinessService.getNodeReadinessSync?.(
        nodeId,
        readinessOptions,
      );
      if (!hasDeferredReadinessPlanningMarker(syncSnapshot)) {
        continue;
      }
      await owner.enqueueBuildAndWait(
        nodeId,
        READINESS_PLANNING_REASON.LIVE_VETO,
        readinessOptions,
      );
    }
  }

  collectDeferredReadinessCandidateNodeIds(readinessService, candidateNodeIds) {
    const nodeIds = new Set();
    if (Array.isArray(candidateNodeIds)) {
      addCandidateNodeIds(nodeIds, candidateNodeIds);
      return nodeIds;
    }
    const committedAnswer = readinessService.answerCommittedNodes?.();
    addNodeRowIds(nodeIds, committedAnswer?.nodeRows);
    addNodeRowIds(
      nodeIds,
      readAllSharedRows(this.systemTableCache, SYSTEM_TABLE_NAME.NODES),
    );
    return nodeIds;
  }

  /**
   * Evaluate readiness eligibility from explicit canonical evidence.
   *
   * @param {Object|null} readiness
   * @param {string} decisionDimension
   * @return {boolean}
   * @private
   */
  isReadinessDimensionSatisfied(readiness, decisionDimension) {
    return readiness?.dimensions?.[decisionDimension] === true;
  }

  /**
   * Whether this entity is one of the startup-critical control-plane
   * partitions that should converge ahead of ordinary workload rebalancing.
   * @return {boolean}
   */
  isControlPlanePriorityPartition() {
    if (this.entityType !== EntityType.PARTITION) {
      return false;
    }
    const partitionRow = getPartitionRowFromCache(
      this.systemTableCache,
      this.entityId,
    );
    return classifySystemPartition({
      partitionId: this.entityId,
      partitionRow,
    }).priorityControlPlane;
  }

  /**
   * Whether this is the exact non-priority liveness partition allowed to use
   * the bounded serial formation lane.
   * @return {boolean}
   */
  isFormationLivenessDependencyPartition() {
    if (this.entityType !== EntityType.PARTITION) {
      return false;
    }
    const partitionRow = getPartitionRowFromCache(
      this.systemTableCache,
      this.entityId,
    );
    return classifySystemPartition({
      partitionId: this.entityId,
      partitionRow,
    }).formationLivenessDependency;
  }

  /**
   * Priority control-plane partitions and the formation-liveness dependency
   * share the recovery evidence lane.
   * @return {boolean}
   */
  isRecoveryLanePartition() {
    return (
      this.isControlPlanePriorityPartition() ||
      this.isFormationLivenessDependencyPartition()
    );
  }

  /**
   * The formation-liveness dependency may run on recovery evidence only while
   * no member node is durably failed; a failed member forces the
   * published-convergence wait like any ordinary system partition.
   * @return {boolean}
   */
  formationDependencyMayUseRecoveryEvidence() {
    if (!this.isFormationLivenessDependencyPartition()) {
      return false;
    }
    return !readAllSharedRows(
      this.systemTableCache,
      SYSTEM_TABLE_NAME.NODES,
    ).some((nodeRow) =>
      readLowerStateField(nodeRow?.status) === 'failed');
  }

  /**
   * Resolve the minimum number of ACTIVE nodes that must satisfy readiness
   * before this entity may continue critical topology spread.
   *
   * Priority control-plane partitions converge against a quorum target during
   * startup so one flapping joiner does not stall every other priority table.
   *
   * @param {number} activeNodeCount
   * @return {number}
   * @private
   */
  resolveCriticalSystemRequiredHealthyNodeCount(activeNodeCount) {
    const normalizedActiveNodeCount =
      Number.isInteger(activeNodeCount) && activeNodeCount > 0 ?
        activeNodeCount :
        0;
    if (normalizedActiveNodeCount === 0) {
      return 0;
    }
    if (
      !this.isControlPlanePriorityPartition() &&
      !this.isFormationLivenessDependencyPartition()
    ) {
      return normalizedActiveNodeCount;
    }
    const targetReplicaCount = this.getPriorityControlPlaneTargetReplicaCount();
    const quorumTarget = Math.max(
      1,
      Math.floor(targetReplicaCount / 2) + 1,
    );
    return Math.min(quorumTarget, normalizedActiveNodeCount);
  }

  /**
   * Resolve the quorum-sized distinct-node target for priority control-plane
   * spread. Non-system entities may resume once priority partitions have
   * escaped single-node concentration, even if the final spread target is
   * still converging.
   *
   * @param {number} readyNodeCount
   * @return {number}
   * @private
   */
  resolvePriorityControlPlaneQuorumDistinctNodeCount(readyNodeCount) {
    const normalizedReadyNodeCount =
      Number.isInteger(readyNodeCount) && readyNodeCount > 0 ?
        readyNodeCount :
        0;
    if (normalizedReadyNodeCount === 0) {
      return 0;
    }
    const quorumTarget = Math.max(
      1,
      Math.floor(
        PRIORITY_CONTROL_PLANE_RECOVERY_FALLBACK_REPLICA_COUNT / 2,
      ) + 1,
    );
    return Math.min(quorumTarget, normalizedReadyNodeCount);
  }

  /**
   * Resolve the configured voter target for this priority control-plane
   * partition from the canonical partitions owner row.
   *
   * @return {number}
   * @private
   */
  getPriorityControlPlaneTargetReplicaCount() {
    if (!this.isControlPlanePriorityPartition()) {
      return PRIORITY_CONTROL_PLANE_RECOVERY_FALLBACK_REPLICA_COUNT;
    }
    const partitionRow = getPartitionRowFromCache(
      this.systemTableCache,
      this.entityId,
    );
    // Row decode is owned by the single policy authority. The fallback below
    // is the bootstrap expected RF: it may only keep readiness CONSERVATIVE
    // while the freshly seeded row is not yet observable (an undeclared target
    // of 0 would shrink the quorum target to 1 and RELEASE on a lone node);
    // it never overrides a declared row.
    const desiredTarget = resolveDesiredReplicationFactor(partitionRow);
    if (desiredTarget.source !== REPLICATION_TARGET_SOURCE.UNDECLARED) {
      return desiredTarget.replicationFactor;
    }
    return PRIORITY_CONTROL_PLANE_RECOVERY_FALLBACK_REPLICA_COUNT;
  }

  /**
   * `control_plane_publications` owns the publication path other priority
   * partitions depend on, so active publication recovery still requires
   * coverage for every active node. Once the latest publication is closed and
   * priority recovery is inactive, bounded over-target cleanup may use the
   * target-sized visibility policy used by the other priority partitions.
   *
   * @return {boolean}
   * @private
   */
  isControlPlanePublicationPriorityPartition() {
    if (!this.isControlPlanePriorityPartition()) {
      return false;
    }
    const partitionRow = getPartitionRowFromCache(
      this.systemTableCache,
      this.entityId,
    );
    const tableId =
      typeof partitionRow?.table_id === 'string' ?
        partitionRow.table_id :
        partitionRow?.tableId;
    return tableId === SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS;
  }

  /**
   * A published publication-owner partition with more active voters than its
   * target is in the bounded trim lane. It must not wait for every active node
   * endpoint before planning the standalone-safe remove that reduces voter
   * count back to target.
   *
   * @return {boolean}
   * @private
   */
  hasControlPlanePublicationTrimOverflow() {
    if (!this.isControlPlanePublicationPriorityPartition()) {
      return false;
    }
    const targetReplicaCount = this.getPriorityControlPlaneTargetReplicaCount();
    if (
      !Number.isFinite(targetReplicaCount) ||
      targetReplicaCount <= 0
    ) {
      return false;
    }
    const currentReplicas =
      typeof this.getCurrentReplicas === 'function' ?
        this.getCurrentReplicas() :
        [];
    const activeVoterReplicaCount = (Array.isArray(currentReplicas) ?
      currentReplicas :
      []
    ).filter((replica) => {
      // services.status is NOT NULL: a row without one is not ACTIVE.
      const status = readLowerStateField(replica?.status);
      const raftRole = readLowerStateField(replica?.raft_role); // raw services cache rows
      return (
        status === SERVICE_STATUS.ACTIVE &&
        !isCatchupLearnerRaftRole(raftRole)
      );
    }).length;
    return activeVoterReplicaCount > targetReplicaCount;
  }

  /**
   * Resolve one canonical endpoint-visibility policy for the current critical
   * system partition.
   *
   * @param {string[]} activeNodeIds
   * @return {{requiredReadyNodeCount:number}}
   * @private
   */
  getCriticalSystemEndpointVisibilityPolicy(activeNodeIds = []) {
    const activeNodeCount = Array.isArray(activeNodeIds) ?
      activeNodeIds.filter(
        (nodeId) => typeof nodeId === 'string' && nodeId.length > 0,
      ).length :
      0;
    const isPriorityPartition = this.isControlPlanePriorityPartition();
    const isFormationLivenessDependency =
      this.isFormationLivenessDependencyPartition();
    const requireEveryActiveNode =
      this.shouldRequireFullControlPlanePublicationEndpointVisibility();
    const requiredReadyNodeCount =
      (isPriorityPartition || isFormationLivenessDependency) &&
      !requireEveryActiveNode &&
      activeNodeCount > 0 ?
        Math.max(
          1,
          Math.min(
            activeNodeCount,
            this.getPriorityControlPlaneTargetReplicaCount(),
          ),
        ) :
        activeNodeCount;
    return Object.freeze({requiredReadyNodeCount});
  }

  /**
   * Decide whether the publication-owner partition still needs endpoint
   * visibility for every active node before planning.
   *
   * @return {boolean}
   * @private
   */
  shouldRequireFullControlPlanePublicationEndpointVisibility() {
    const isPublicationOwner = this.isControlPlanePublicationPriorityPartition();
    const latestPublicationRow = this.getLatestMembershipPublicationRow();
    const latestPublicationClosed =
      readUpperStateField(latestPublicationRow?.status) ===
        CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED;
    const boundedTrimOverflow =
      latestPublicationClosed &&
      this.hasControlPlanePublicationTrimOverflow();
    const policyEvidence = Object.freeze({
      isPublicationOwner,
      latestPublicationClosed,
      priorityRecoveryActive: this.isPriorityControlPlaneRecoveryActive(),
      boundedTrimOverflow,
    });
    return policyEvidence.isPublicationOwner &&
      policyEvidence.boundedTrimOverflow !== true &&
      (
        !policyEvidence.latestPublicationClosed ||
        policyEvidence.priorityRecoveryActive
      );
  }

  /**
   * Resolve the latest membership publication row, regardless of status.
   * @return {Object|null}
   * @private
   */
  getLatestMembershipPublicationRow() {
    const readinessService = this.controlPlaneReadinessService;
    const publicationService = readinessService?.membershipPublicationService;
    let publicationRow = null;
    if (
      publicationService &&
      typeof publicationService.getLatestClusterPublicationSync ===
        'function'
    ) {
      publicationRow = publicationService.getLatestClusterPublicationSync();
    } else if (
      publicationService &&
      typeof publicationService.getLatestPublicationRowSync === 'function'
    ) {
      publicationRow = publicationService.getLatestPublicationRowSync();
    }
    return publicationRow && typeof publicationRow === 'object' ?
      publicationRow :
      null;
  }

  /**
   * Resolve the latest published membership row when available.
   * @return {Object|null}
   * @private
   */
  getLatestPublishedMembershipRow() {
    const readinessService = this.controlPlaneReadinessService;
    const publicationService = readinessService?.membershipPublicationService;
    const latestPublicationRow = this.getLatestMembershipPublicationRow();
    const publishedPublicationRow =
      this.getPublishedMembershipRowFallback(publicationService);
    return this.selectPublishedMembershipRow(
      latestPublicationRow,
      publishedPublicationRow,
    );
  }

  /**
   * Resolve one published-publication fallback row from the publication owner.
   * @param {Object|null} publicationService
   * @return {Object|null}
   * @private
   */
  getPublishedMembershipRowFallback(publicationService) {
    if (
      publicationService &&
      typeof publicationService.getLatestPublishedClusterPublicationSync ===
        'function'
    ) {
      return publicationService.getLatestPublishedClusterPublicationSync();
    }
    if (
      publicationService &&
      typeof publicationService.getLatestPublishedPublicationRowSync ===
        'function'
    ) {
      return publicationService.getLatestPublishedPublicationRowSync();
    }
    return null;
  }

  /**
   * Choose one published membership row when available.
   * @param {Object|null} latestPublicationRow
   * @param {Object|null} publishedPublicationRow
   * @return {Object|null}
   * @private
   */
  selectPublishedMembershipRow(latestPublicationRow, publishedPublicationRow) {
    const candidateRow =
      readUpperStateField(latestPublicationRow?.status) ===
      CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED ?
        latestPublicationRow :
        publishedPublicationRow;
    return readUpperStateField(candidateRow?.status) ===
      CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED ?
      candidateRow :
      null;
  }
}

function applyUnifiedRebalancerControlPlaneReadinessMethods(targetClass) {
  const sourcePrototype =
    UnifiedRebalancerControlPlaneReadinessMethods.prototype;
  for (const methodName of Object.getOwnPropertyNames(sourcePrototype)) {
    if (methodName === CONTROL_PLANE_READINESS_CONSTRUCTOR) {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      sourcePrototype,
      methodName,
    );
    Object.defineProperty(targetClass.prototype, methodName, descriptor);
  }
}

export {
  applyUnifiedRebalancerControlPlaneReadinessMethods,
  isDeferredNodeReadinessSnapshot,
};
