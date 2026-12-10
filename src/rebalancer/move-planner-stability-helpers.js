import {
  PLACEMENT_OWNER_POLICY,
  PLACEMENT_OWNER_SCORE_PROFILE,
} from './placement-owner-constants.js';
import {
  buildPlacementOwnerDecision,
  resolveEffectivePlacementTargetNodeIds,
} from './placement-owner-decision.js';
import {
  MOVE_REASON,
  REBALANCER_ENTITY_TYPE,
  REBALANCER_MOVE_TYPE,
} from './rebalancer-constants.js';
import {ReplicaStatus} from './replica-status.js';

function normalizeNodeIdSet(values) {
  if (values instanceof Set) {
    return values;
  }
  return new Set(Array.isArray(values) ? values.filter(Boolean) : []);
}

function readNodeId(node) {
  return typeof node === 'string' ? node : (node?.node_id || null);
}

function isHealthyReplicaStatus(replica) {
  if (!replica) {
    return false;
  }
  if (typeof replica.status !== 'string' || replica.status.length === 0) {
    return true;
  }
  return replica.status.toLowerCase() === ReplicaStatus.ACTIVE;
}

function shouldRetainDeferredIncumbent(
  replica,
  seen,
  feasibleNodeIds,
  protectedDeferred,
  pinNodeIds,
) {
  const nodeId = isHealthyReplicaStatus(replica) ? replica.node_id : null;
  if (!nodeId || seen.has(nodeId) || feasibleNodeIds.has(nodeId)) {
    return null;
  }
  return protectedDeferred.has(nodeId) && !pinNodeIds.has(nodeId) ?
    nodeId :
    null;
}

/**
 * Identify unpinned healthy incumbents hosted on transiently deferred
 * process-alive member nodes so they retain their placement slots without
 * admitting those deferred nodes as targets for new placements.
 * @param {Object} options
 * @return {{retainedDeferredIncumbentNodeIds: string[], remainingBaseTargetCount: number}}
 */
function resolveDeferredMemberRetentionForPlacement(options = {}) {
  const targetCount = Number(options.targetCount) || 0;
  const protectedDeferred = normalizeNodeIdSet(
    options.protectedDeferredMemberNodeIds,
  );
  if (protectedDeferred.size === 0 || targetCount <= 0) {
    return {
      retainedDeferredIncumbentNodeIds: [],
      remainingBaseTargetCount: targetCount,
    };
  }
  const feasibleNodeIds = new Set(
    (Array.isArray(options.feasibleNodes) ? options.feasibleNodes : [])
      .map(readNodeId)
      .filter(Boolean),
  );
  const pinNodeIds = normalizeNodeIdSet(options.policy?.activationPinNodeIds);
  const replicas = Array.isArray(options.currentReplicas) ?
    options.currentReplicas :
    [];
  const retained = [];
  const seen = new Set();
  for (const replica of replicas) {
    const nodeId = shouldRetainDeferredIncumbent(
      replica, seen, feasibleNodeIds, protectedDeferred, pinNodeIds,
    );
    if (!nodeId) {
      continue;
    }
    seen.add(nodeId);
    retained.push(nodeId);
    if (retained.length >= targetCount) {
      break;
    }
  }
  return {
    retainedDeferredIncumbentNodeIds: retained,
    remainingBaseTargetCount: Math.max(0, targetCount - retained.length),
  };
}

/**
 * Compute effective upper replica target accounting for distinct live ready
 * (and deferred process-alive incumbent) activation pins outside the base
 * placement target set, using the single placement-owner decision surface.
 * @param {Object} options
 * @return {number}
 */
function resolveEffectiveTargetReplicaCountForObservation(options = {}) {
  const targetCount = Number(options.targetCount) || 0;
  const rawPins = options.policy?.activationPinNodeIds;
  if (!Array.isArray(rawPins) || rawPins.length === 0) {
    return targetCount;
  }
  const readyNodes = Array.isArray(options.readyNodes) ? options.readyNodes : [];
  const healthyReplicas = Array.isArray(options.healthyReplicas) ?
    options.healthyReplicas :
    [];
  const protectedDeferred = normalizeNodeIdSet(
    options.protectedDeferredMemberNodeIds,
  );
  const {retainedDeferredIncumbentNodeIds, remainingBaseTargetCount} =
    resolveDeferredMemberRetentionForPlacement({
      currentReplicas: healthyReplicas,
      feasibleNodes: readyNodes,
      targetCount,
      policy: options.policy,
      protectedDeferredMemberNodeIds: protectedDeferred,
    });
  const decision = buildPlacementOwnerDecision({
    candidateNodes: readyNodes,
    currentReplicas: healthyReplicas,
    targetCount: remainingBaseTargetCount,
    policy: options.policy,
    placementPolicy:
      options.entityType === REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE ?
        PLACEMENT_OWNER_POLICY.RUNTIME_SERVICE_SPREAD :
        PLACEMENT_OWNER_POLICY.PARTITION_SPREAD,
    scoreProfile: PLACEMENT_OWNER_SCORE_PROFILE.SUITABILITY,
  });
  const baseTargetNodeIds = [
    ...decision.intent.targetNodeIds,
    ...retainedDeferredIncumbentNodeIds,
  ];
  const {targetNodeIds} = resolveEffectivePlacementTargetNodeIds({
    baseTargetNodeIds,
    availableNodeIds: readyNodes.map(readNodeId).filter(Boolean),
    policy: options.policy,
    currentReplicas: healthyReplicas,
    protectedDeferredMemberNodeIds: protectedDeferred,
  });
  return Math.max(targetCount, targetNodeIds.length);
}

/**
 * Partition ADD moves so live activation-pin ADDs and deficit-filling ADDs are
 * never paired into opportunistic REPLACE moves.
 * @param {Object} options
 * @return {{pinnedAddMoves: Array<Object>, deficitAddMoves: Array<Object>,
 *   pairableAddMoves: Array<Object>}}
 */
function partitionPriorityAndPairableAddMoves(options = {}) {
  const addMoves = Array.isArray(options.addMoves) ? options.addMoves : [];
  const activationPinNodeIdSet = normalizeNodeIdSet(
    options.activationPinNodeIdSet,
  );
  const effectiveTargetCount = Number(options.effectiveTargetCount) || 0;
  const deficitEffectiveCount = Number(options.deficitEffectiveCount) || 0;
  const shouldDeferAddsInDegraded = options.shouldDeferAddsInDegraded === true;

  const pinnedAddMoves = [];
  const nonPinAddMoves = [];
  for (const move of addMoves) {
    if (activationPinNodeIdSet.has(move.nodeId)) {
      pinnedAddMoves.push(move);
    } else {
      nonPinAddMoves.push(move);
    }
  }
  const totalDeficit = Math.max(0, effectiveTargetCount - deficitEffectiveCount);
  const nonPinDeficitCount = shouldDeferAddsInDegraded ?
    0 :
    Math.max(0, totalDeficit - pinnedAddMoves.length);
  return {
    pinnedAddMoves,
    deficitAddMoves: nonPinAddMoves.slice(0, nonPinDeficitCount),
    pairableAddMoves: nonPinAddMoves.slice(nonPinDeficitCount),
  };
}

/**
 * Order move list when ADDs exist: priority ADDs (live activation pins and
 * deficit fills) strictly precede opportunistic REPLACEs, followed by ordinary
 * ADDs and critical REMOVEs.
 * @param {Object} options
 * @return {{filteredMoves: Array<Object>, criticalRemoves: Array<Object>,
 *   deferredCount: number}}
 */
function buildOrderedMovesWithAdds(options = {}) {
  const moves = Array.isArray(options.moves) ? options.moves : [];
  const addMoves = Array.isArray(options.addMoves) ? options.addMoves : [];
  const replaceMoves = Array.isArray(options.replaceMoves) ?
    options.replaceMoves :
    [];
  const priorityAddSet = new Set(
    Array.isArray(options.priorityAddMoves) ? options.priorityAddMoves : [],
  );
  const isDegradedPlacement = options.isDegradedPlacement === true;

  const criticalRemoves = moves.filter(
    (move) =>
      move.type === REBALANCER_MOVE_TYPE.REMOVE &&
      (move.reason === MOVE_REASON.REPLICA_FAILED ||
        (!isDegradedPlacement &&
          move.reason === MOVE_REASON.NODE_NOT_IN_TARGET)),
  );
  const deferredCount = moves.filter(
    (move) =>
      move.type === REBALANCER_MOVE_TYPE.REMOVE &&
      move.reason !== MOVE_REASON.REPLICA_FAILED &&
      move.reason !== MOVE_REASON.NODE_NOT_IN_TARGET,
  ).length;
  const priorityAdds = addMoves.filter((move) => priorityAddSet.has(move));
  const ordinaryAdds = addMoves.filter((move) => !priorityAddSet.has(move));
  return {
    filteredMoves: [
      ...priorityAdds,
      ...replaceMoves,
      ...ordinaryAdds,
      ...criticalRemoves,
    ],
    criticalRemoves,
    deferredCount,
  };
}

export {
  buildOrderedMovesWithAdds,
  partitionPriorityAndPairableAddMoves,
  resolveDeferredMemberRetentionForPlacement,
  resolveEffectiveTargetReplicaCountForObservation,
};
