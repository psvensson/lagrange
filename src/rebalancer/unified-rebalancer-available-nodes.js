import {readUpperStateField} from '../utils/state-field-read.js';
import {UNIFIED_REBALANCER_SHARED} from './unified-rebalancer-shared.js';
import {UnifiedRebalancerLifecycleBase} from './unified-rebalancer-lifecycle-base.js';
import {
  applyUnifiedRebalancerCriticalTopologyMethods,
} from './unified-rebalancer-critical-topology-methods.js';
import {STATE} from '../constants/index.js';
import {
  CONTROL_PLANE_READINESS_DEFAULT,
} from '../control-plane/control-plane-readiness-constants.js';
import {
  isDeferredNodeReadinessSnapshot,
} from './unified-rebalancer-control-plane-readiness-methods.js';
import {
  resolveStartupAuthorityNodeIdSet,
} from '../control-plane/startup-authority-snapshot-owner.js';
import {
  resolvePublishedActiveNodeIds,
} from '../control-plane/active-node-publication-snapshots.js';
import {SERVE_ELIGIBILITY_STATE} from '../control-plane/serve-eligibility-owner.js';
import {projectNodeLivenessSemantics} from
  '../control-plane/node-liveness-semantic-projection.js';
import {
  hasAvailablePriorityRecoveryPlanningProvider as hasAvailablePlanningProvider,
  readAvailablePriorityRecoveryPlanningSnapshot as readAvailablePlanningSnapshot,
} from './priority-recovery-planning-read.js';
import {
  readPriorityRecoveryPlanningAnswerSync,
} from '../control-plane/priority-recovery-planning-answer-origin.js';

const {
  CONTROL_PLANE_PUBLICATION_STATUS,
  CONTROL_PLANE_READINESS_DIMENSION,
  buildPriorityRecoveryOperationAssessment,
  classifySystemPartition,
  getPartitionRowFromCache,
  ownerNowMs,
  resolvePriorityRecoveryActiveNodeCohort,
} = UNIFIED_REBALANCER_SHARED;

const AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE = Object.freeze({
  ORDINARY_ENTITY: 'ordinary_entity',
  PRIORITY_RECOVERY_OPEN: 'priority_recovery_open',
  PRIORITY_RECOVERY_CLOSED: 'priority_recovery_closed',
});

const AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_ACTION = Object.freeze({
  CONSTRAIN_TO_PUBLISHED_MEMBERSHIP: 'constrain_to_published_membership',
  ALLOW_RECOVERY_COHORT: 'allow_recovery_cohort',
});

const AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_ACTION_BY_STATE = Object.freeze(
  new Map([
    [
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE.ORDINARY_ENTITY,
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_ACTION
        .CONSTRAIN_TO_PUBLISHED_MEMBERSHIP,
    ],
    [
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE.PRIORITY_RECOVERY_CLOSED,
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_ACTION
        .CONSTRAIN_TO_PUBLISHED_MEMBERSHIP,
    ],
    [
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE.PRIORITY_RECOVERY_OPEN,
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_ACTION.ALLOW_RECOVERY_COHORT,
    ],
  ]),
);

const AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE_TABLE = Object.freeze([
  Object.freeze({
    state: AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE.ORDINARY_ENTITY,
    matches: (evidence) => evidence.recoveryLaneParticipant !== true,
  }),
  Object.freeze({
    state: AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE.PRIORITY_RECOVERY_CLOSED,
    matches: (evidence) =>
      evidence.recoveryActive !== true ||
      (
        evidence.publicationPublished === true &&
        evidence.prioritySummarySatisfied === true
      ),
  }),
  Object.freeze({
    state: AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE.PRIORITY_RECOVERY_OPEN,
    matches: (evidence) =>
      evidence.recoveryLaneParticipant === true &&
      evidence.recoveryActive === true,
  }),
]);

class UnifiedRebalancerAvailableNodes extends UnifiedRebalancerLifecycleBase {
  /**
   * During active priority control-plane recovery we must not deadlock by
   * filtering candidate nodes to the last published active membership set.
   * All other placement continues to use published membership as steady-state
   * topology truth.
   * @return {boolean}
   * @private
   */
  shouldConstrainAvailableNodesToPublishedMembership() {
    const evidence = this.buildAvailableNodeMembershipConstraintEvidence();
    const state = this.resolveAvailableNodeMembershipConstraintState(evidence);
    const action =
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_ACTION_BY_STATE.get(state) ||
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_ACTION
        .CONSTRAIN_TO_PUBLISHED_MEMBERSHIP;
    return action ===
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_ACTION
        .CONSTRAIN_TO_PUBLISHED_MEMBERSHIP;
  }

  /**
   * @return {Object}
   * @private
   */
  buildAvailableNodeMembershipConstraintEvidence() {
    const latestPublicationRow = this.getLatestMembershipPublicationRow();
    const priorityPartitionSummary =
      latestPublicationRow?.priorityPartitionSummary &&
        typeof latestPublicationRow.priorityPartitionSummary ===
          'object' ?
        latestPublicationRow.priorityPartitionSummary :
        latestPublicationRow?.priority_partition_summary &&
          typeof latestPublicationRow.priority_partition_summary ===
            'object' ?
          latestPublicationRow.priority_partition_summary :
          null;
    const publicationStatus = readUpperStateField(latestPublicationRow?.status);
    return Object.freeze({
      priorityPartition: this.isControlPlanePriorityPartition(),
      formationLivenessDependency:
        this.isFormationLivenessDependencyPartition(),
      recoveryLaneParticipant:
        this.isControlPlanePriorityPartition() ||
        this.isFormationLivenessDependencyPartition(),
      recoveryActive: this.isGlobalPriorityControlPlaneRecoveryActive(),
      publicationPublished:
        publicationStatus === CONTROL_PLANE_PUBLICATION_STATUS.PUBLISHED,
      prioritySummarySatisfied: priorityPartitionSummary?.satisfied === true,
    });
  }

  /**
   * @param {Object} evidence
   * @return {string}
   * @private
   */
  resolveAvailableNodeMembershipConstraintState(evidence) {
    return (
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE_TABLE.find((entry) =>
        entry.matches(evidence),
      )?.state ||
      AVAILABLE_NODE_MEMBERSHIP_CONSTRAINT_STATE.ORDINARY_ENTITY
    );
  }

  /**
   * Resolve the steady-state published active-node set when available. What
   * a published row's member list means (none, or which nodes) is the
   * publication snapshot owner's answer; this reader only picks the row.
   * @return {Set<string>|null}
   * @private
   */
  getPublishedActiveNodeIdSet() {
    const publishedActiveNodeIds = resolvePublishedActiveNodeIds({
      latestPublishedPublicationRow: this.getLatestPublishedMembershipRow(),
    });
    return publishedActiveNodeIds === null ?
      null :
      new Set(publishedActiveNodeIds);
  }

  resolveEffectiveAvailableNodeIdSet(constrainedNodeIds = null) {
    let effectiveNodeIds =
      constrainedNodeIds instanceof Set ? new Set(constrainedNodeIds) : null;
    const startupAuthorityNodeIds = this.getStartupAuthorityNodeIdSet();
    if (
      startupAuthorityNodeIds instanceof Set &&
      startupAuthorityNodeIds.size > 0
    ) {
      if (effectiveNodeIds instanceof Set) {
        effectiveNodeIds = new Set(
          [...effectiveNodeIds].filter((nodeId) =>
            startupAuthorityNodeIds.has(nodeId),
          ),
        );
      } else {
        effectiveNodeIds = startupAuthorityNodeIds;
      }
    }
    return effectiveNodeIds;
  }

  /**
   * Filter committed nodes through canonical readiness, optionally
   * constraining membership to a caller-provided node-id set.
   *
   * @param {Set<string>|null} constrainedNodeIds
   * @return {Array<Object>}
   * @private
   */
  getAvailableNodesConstrainedToNodeIds(constrainedNodeIds = null) {
    const effectiveNodeIds =
      this.resolveEffectiveAvailableNodeIdSet(constrainedNodeIds);
    const readinessDecisionDimension =
      this.resolveNodeReadinessDecisionDimension();
    const candidateRows = this.resolveAvailableNodeCandidateRows();
    const now = ownerNowMs(this);
    return candidateRows.filter((node) => {
      const nodeId = node?.node_id || null;
      if (!nodeId || (effectiveNodeIds instanceof Set && !effectiveNodeIds.has(nodeId))) {
        return false;
      }
      const readinessOptions = {
        decisionDimension: readinessDecisionDimension,
      };
      if (this.isFormationLivenessDependencyPartition()) {
        readinessOptions.allowStaleOnCacheChange = false;
      }
      const readiness = this.resolveNodeReadinessSyncSnapshot(
        nodeId,
        readinessOptions,
      );
      // A placement target holds a current READY lease, for every partition.
      return this.isCandidateActiveLeasedNode(
        node,
        readiness,
        readinessDecisionDimension,
        now,
      );
    });
  }

  /**
   * Return published member nodes whose serve/repair readiness snapshot is
   * transiently deferred (e.g. freshness_not_current under load) while the
   * node remains ACTIVE and processAlive. Such nodes stay excluded from
   * getAvailableNodes() for NEW placements, but healthy incumbents and live
   * activation pins on them must never be evicted as NODE_NOT_IN_TARGET.
   * @return {Set<string>}
   */
  getTransientlyDeferredProcessAliveMemberNodeIds() {
    const publishedActiveNodeIds =
      this.shouldConstrainAvailableNodesToPublishedMembership() ?
        this.getPublishedActiveNodeIdSet() :
        null;
    const effectiveNodeIds =
      this.resolveEffectiveAvailableNodeIdSet(publishedActiveNodeIds);
    const readinessDecisionDimension =
      this.resolveNodeReadinessDecisionDimension();
    const candidateRows = this.resolveAvailableNodeCandidateRows();
    const now = ownerNowMs(this);
    const deferredNodeIds = new Set();
    for (const node of candidateRows) {
      const nodeId = node?.node_id || null;
      if (!nodeId || (effectiveNodeIds instanceof Set && !effectiveNodeIds.has(nodeId))) {
        continue;
      }
      const readinessOptions = {
        decisionDimension: readinessDecisionDimension,
      };
      if (this.isFormationLivenessDependencyPartition()) {
        readinessOptions.allowStaleOnCacheChange = false;
      }
      const readiness = this.resolveNodeReadinessSyncSnapshot(
        nodeId,
        readinessOptions,
      );
      if (this.isCandidateActiveLeasedNode(
        node,
        readiness,
        readinessDecisionDimension,
        now,
      )) {
        continue;
      }
      if (this.isTransientlyDeferredProcessAliveCandidate(node, readiness, now)) {
        deferredNodeIds.add(nodeId);
      }
    }
    return deferredNodeIds;
  }

  /**
   * Confirm that a non-available active member node failed readiness solely
   * because its readiness planning snapshot is transiently deferred while its
   * lease is currently valid and positive live processAlive authority holds.
   * Never falls back to raw committed node rows when processAlive is deferred.
   * @param {Object} node
   * @param {Object|null} readiness
   * @param {number} now
   * @return {boolean}
   * @private
   */
  isTransientlyDeferredProcessAliveCandidate(node, readiness, now) {
    if (!isDeferredNodeReadinessSnapshot(readiness)) {
      return false;
    }
    const liveness = projectNodeLivenessSemantics({nodeRow: node, nowMs: now}).projection;
    if (liveness.readyNow !== true) {
      return false;
    }
    const readinessService = this.controlPlaneReadinessService;
    const processAliveReadiness = readinessService?.getNodeReadinessSync?.(
      node.node_id,
      {decisionDimension: CONTROL_PLANE_READINESS_DIMENSION.PROCESS_ALIVE},
    );
    if (
      this.isReadinessDimensionSatisfied(
        processAliveReadiness,
        CONTROL_PLANE_READINESS_DIMENSION.PROCESS_ALIVE,
      )
    ) {
      return this.hasNoContradictingLiveLivenessDenial(
        readinessService,
        node,
        now,
      );
    }
    if (!isDeferredNodeReadinessSnapshot(processAliveReadiness)) {
      return false;
    }
    return this.hasPositiveLiveLivenessAuthority(readinessService, node, now);
  }

  /**
   * Check whether a live lifecycle state string represents a running node.
   * @param {*} lifecycleState
   * @return {boolean}
   * @private
   */
  isRunningLifecycleState(lifecycleState) {
    return (
      typeof lifecycleState === 'string' &&
      lifecycleState.length > 0 &&
      !CONTROL_PLANE_READINESS_DEFAULT.NON_RUNNING_PROCESS_STATES.includes(
        lifecycleState,
      )
    );
  }

  /**
   * Check whether a remote node's live connection semantics prove transport
   * liveness (rejecting disconnected/non-connected router states).
   * @param {Object} readinessService
   * @param {Object|null} connection
   * @return {boolean}
   * @private
   */
  isRemoteLiveTransportConnected(readinessService, connection) {
    if (connection?.connected !== true) {
      return false;
    }
    const routerState = connection.routerState;
    const routerConnected =
      routerState === STATE.CONNECTED || routerState === STATE.READY;
    if (routerState !== null && !routerConnected) {
      return false;
    }
    return !readinessService?.messageRouter || routerConnected;
  }

  /**
   * Check live transport and cluster-member liveness from a projection emitted
   * by ControlPlaneReadinessService.projectNodeLivenessFromRow().
   * @param {Object} readinessService
   * @param {Object} node
   * @param {Object} liveLiveness
   * @return {boolean}
   * @private
   */
  isLiveProjectedLivenessHealthy(readinessService, node, liveLiveness) {
    if (
      !liveLiveness ||
      liveLiveness.readyNow !== true ||
      liveLiveness.clusterMembershipSemantics?.healthy !== true
    ) {
      return false;
    }
    return (
      node.node_id === readinessService?.nodeId ||
      this.isRemoteLiveTransportConnected(
        readinessService,
        liveLiveness.connectionSemantics,
      )
    );
  }

  /**
   * When PROCESS_ALIVE snapshot already succeeded, still reject if live
   * lifecycle or live transport liveness contradicts it.
   * @param {Object} readinessService
   * @param {Object} node
   * @param {number} now
   * @return {boolean}
   * @private
   */
  hasNoContradictingLiveLivenessDenial(readinessService, node, now) {
    const lifecycleState = readinessService?.getLifecycleState?.(
      node.node_id,
      node,
    );
    if (
      lifecycleState !== undefined &&
      !this.isRunningLifecycleState(lifecycleState)
    ) {
      return false;
    }
    const liveLiveness = readinessService?.projectNodeLivenessFromRow?.(
      node.node_id,
      node,
      now,
    );
    return (
      liveLiveness === undefined ||
      this.isLiveProjectedLivenessHealthy(readinessService, node, liveLiveness)
    );
  }

  /**
   * Require explicit positive live lifecycle + live liveness/transport
   * authority when PROCESS_ALIVE is itself deferred. Fails closed when live
   * authority is absent.
   * @param {Object} readinessService
   * @param {Object} node
   * @param {number} now
   * @return {boolean}
   * @private
   */
  hasPositiveLiveLivenessAuthority(readinessService, node, now) {
    const lifecycleState = readinessService?.getLifecycleState?.(
      node.node_id,
      node,
    );
    if (!this.isRunningLifecycleState(lifecycleState)) {
      return false;
    }
    const liveLiveness = readinessService?.projectNodeLivenessFromRow?.(
      node.node_id,
      node,
      now,
    );
    return this.isLiveProjectedLivenessHealthy(
      readinessService,
      node,
      liveLiveness,
    );
  }

  /**
   * Decide whether one active node with a non-expired ready lease satisfies
   * the requested readiness decision dimension.
   *
   * @param {Object} node
   * @param {Object|null} readiness
   * @param {string} readinessDecisionDimension
   * @param {number} now
   * @return {boolean}
   * @private
   */
  isCandidateActiveLeasedNode(
    node,
    readiness,
    readinessDecisionDimension,
    now,
  ) {
    const liveness = projectNodeLivenessSemantics({nodeRow: node, nowMs: now}).projection;
    if (liveness.readyNow !== true) {
      return false;
    }
    if (
      !this.isReadinessDimensionSatisfied(
        readiness,
        readinessDecisionDimension,
      )
    ) {
      return false;
    }
    return (
      readinessDecisionDimension !==
        CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE ||
      readiness?.dimensions?.[
        CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE
      ] === true
    );
  }

  // The rebalancer's readiness service is the node's one service, a named
  // collaborator required at construction (requireControlPlaneReadinessService)
  // and only ever replaced by the coordinator's: every read here calls it.
  resolveAvailableNodeCandidateRows() {
    const answer = this.controlPlaneReadinessService.answerCommittedNodes();
    if (
      answer?.state === SERVE_ELIGIBILITY_STATE.READY &&
      Array.isArray(answer.nodeRows)
    ) {
      return answer.nodeRows;
    }
    return [];
  }

  getStartupAuthorityNodeIdSet() {
    if (!this.isSystemPartitionEntity()) {
      return null;
    }
    const readinessService = this.controlPlaneReadinessService;
    try {
      const startupAuthority = readinessService.getStartupAuthoritySnapshotSync(
        this.nodeId,
      );
      const nodeIds = resolveStartupAuthorityNodeIdSet(startupAuthority);
      return nodeIds.size > 0 ? nodeIds : null;
    } catch (_error) {
      return null;
    }
  }

  /**
   * Apply policy to determine if rebalancing is needed.
   * @param {Object} policy - Policy to apply.
   * @return {Object} Rebalancing decision with reason.
   */
  applyPolicy(policy) {
    return this.movePlanner.applyPolicy(policy);
  }

  /**
   * Get all available nodes from the cache.
   * @readModel REBALANCE_AVAILABLE_NODES — READ_MODEL_SOURCE.SYSTEM_TABLE_CACHE
   * @return {Array<Object>} Array of active nodes.
   */
  getAvailableNodes() {
    const publishedActiveNodeIds =
      this.shouldConstrainAvailableNodesToPublishedMembership() ?
        this.getPublishedActiveNodeIdSet() :
        null;
    return this.getAvailableNodesConstrainedToNodeIds(publishedActiveNodeIds);
  }

  /**
   * Runtime-liveness probe (NOT serve-readiness): is the node's process alive
   * and reporting runtime authority right now? A node mid-restart that has
   * materialized a replica is process-alive but may not yet satisfy the stricter
   * serve/placement readiness dimension getAvailableNodes uses. A genuinely
   * dead/evicted node — including one retained in the published membership list
   * by a membership freeze — is NOT process-alive, because processAlive reflects
   * live runtime-authority evidence, not membership-list retention. The
   * over-replication deficit gate uses this to count a settling replica on a
   * restarting node (defer the redundant ADD) while still re-placing a replica on
   * a genuinely dead node.
   * @param {string} nodeId
   * @return {boolean}
   */
  isNodeProcessAlive(nodeId) {
    const readiness = this.controlPlaneReadinessService.getNodeReadinessSync(nodeId, {
      decisionDimension: CONTROL_PLANE_READINESS_DIMENSION.PROCESS_ALIVE,
    });
    return this.isReadinessDimensionSatisfied(
      readiness,
      CONTROL_PLANE_READINESS_DIMENSION.PROCESS_ALIVE,
    );
  }

  /**
   * Resolve the AVAILABLE priority-recovery planning snapshot for one
   * in-flight operation when it belongs to the startup-critical control-plane
   * lane.
   *
   * This family plans and narrates; it never decides REMOVE safety, so it
   * reads the AVAILABLE contract only. The read policy itself is owned by
   * priority-recovery-planning-read.js, which this family and the
   * operation-workflow family both delegate to.
   *
   * @param {Object} operation
   * @return {Promise<Object|null>}
   * @private
   */
  async readAvailablePriorityRecoveryPlanningSnapshot(operation) {
    const partitionId =
      operation?.partitionId || operation?.partition_id || null;
    const partitionRow = getPartitionRowFromCache(
      this.systemTableCache,
      partitionId,
    );
    if (!classifySystemPartition({partitionId, partitionRow})
      .priorityControlPlane) {
      return null;
    }
    const readinessService = this.controlPlaneReadinessService;
    if (!hasAvailablePlanningProvider(readinessService)) {
      return null;
    }
    return readAvailablePlanningSnapshot({
      readinessService,
      publicationNodeId: this.nodeId,
      observedAt: readinessService.now(),
    });
  }

  /**
   * Resolve an asynchronous priority-recovery planning assessment for one
   * operation.
   *
   * @param {Object} operation
   * @return {Promise<Object|null>}
   * @private
   */
  async getPriorityRecoveryPlanningAssessment(operation) {
    const planningSnapshot =
      await this.readAvailablePriorityRecoveryPlanningSnapshot(operation);
    if (!planningSnapshot) {
      return null;
    }
    return buildPriorityRecoveryOperationAssessment({
      operation,
      priorityPartitionSummary:
        planningSnapshot.priorityPartitionSummary || null,
      effectiveEligibleNodeIds:
        resolvePriorityRecoveryActiveNodeCohort(planningSnapshot).activeNodeIds,
    });
  }

  /**
   * Resolve a synchronous priority-recovery planning assessment for topology
   * blocker filtering.
   *
   * @param {Object} operation
   * @param {Object} options
   * @param {number} [options.observedAt]
   * @return {Object|null}
   * @private
   */
  getPriorityRecoveryPlanningSnapshotSync(operation, options = {}) {
    const partitionId =
      operation?.partitionId || operation?.partition_id || null;
    const partitionRow = getPartitionRowFromCache(
      this.systemTableCache,
      partitionId,
    );
    if (!classifySystemPartition({partitionId, partitionRow})
      .priorityControlPlane) {
      return null;
    }
    const readinessService = this.controlPlaneReadinessService;
    const publicationNodeId = this.nodeId;
    const observedAt = Number.isFinite(options.observedAt) ?
      Math.floor(options.observedAt) :
      readinessService.now();

    return readPriorityRecoveryPlanningAnswerSync(
      readinessService,
      publicationNodeId,
      observedAt,
    );
  }

  /**
   * Resolve a synchronous priority-recovery planning assessment for topology
   * blocker filtering.
   *
   * @param {Object} operation
   * @param {Object} options
   * @param {number} [options.observedAt]
   * @return {Object|null}
   * @private
   */
  getPriorityRecoveryPlanningAssessmentSync(operation, options = {}) {
    const planningSnapshot = this.getPriorityRecoveryPlanningSnapshotSync(
      operation,
      options,
    );
    if (!planningSnapshot) {
      return null;
    }
    return buildPriorityRecoveryOperationAssessment({
      operation,
      priorityPartitionSummary:
        planningSnapshot.priorityPartitionSummary || null,
      effectiveEligibleNodeIds:
        resolvePriorityRecoveryActiveNodeCohort(planningSnapshot).activeNodeIds,
    });
  }

  /**
   * Group priority add-like operations by partition and identify the sets that
   * no longer block planning once evaluated with the canonical partition-level
   * spread model.
   *
   * @param {Array<Object>} operations
   * @return {Promise<Set<string>>}
   * @private
   */
}

applyUnifiedRebalancerCriticalTopologyMethods(
  UnifiedRebalancerAvailableNodes,
);

export {UnifiedRebalancerAvailableNodes};
