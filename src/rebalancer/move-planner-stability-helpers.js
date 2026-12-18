import {
  PLACEMENT_OWNER_POLICY,
  PLACEMENT_OWNER_SCORE_PROFILE,
} from './placement-owner-constants.js';
import {
  buildPlacementOwnerDecision,
  resolveEffectivePlacementTargetNodeIds,
} from './placement-owner-decision.js';
import {isHealthyReplicaRecord} from './placement-owner-evidence.js';
import {
  MOVE_REASON,
  REBALANCER_ENTITY_TYPE,
  REBALANCER_LOG_MSG,
  REBALANCER_MOVE_TYPE,
} from './rebalancer-constants.js';
import {OperationType} from './replica-status.js';

const MOVE_EXECUTION_PRIORITY_REMOVE = 3;

function normalizeNodeIdSet(values) {
  if (values instanceof Set) {
    return values;
  }
  return new Set(Array.isArray(values) ? values.filter(Boolean) : []);
}

function readNodeId(node) {
  return typeof node === 'string' ? node : (node?.node_id || null);
}

/**
 * Return whether at least one healthy replica in `replicas` is hosted on a
 * node outside `nodes`. When every healthy replica is already present in
 * `nodes`, no incumbent or pinned replica can be on a transiently deferred
 * non-ready member node.
 * @param {Array<Object>} replicas
 * @param {Array<Object|string>} nodes
 * @return {boolean}
 */
function hasHealthyReplicaOutsideNodeSet(replicas, nodes) {
  if (!Array.isArray(replicas) || replicas.length === 0) {
    return false;
  }
  const knownNodeIds = new Set(
    (Array.isArray(nodes) ? nodes : [])
      .map(readNodeId)
      .filter(Boolean),
  );
  return replicas.some(
    (replica) =>
      isHealthyReplicaRecord(replica) &&
      !knownNodeIds.has(replica.node_id),
  );
}

function partitionHealthyIncumbentsForDeferral(
  replicas,
  feasibleNodeIds,
  protectedDeferred,
  pinNodeIds,
) {
  const seen = new Set();
  const deferredUnpinned = [];
  const deferredPinned = [];
  let readyIncumbentCount = 0;
  for (const replica of replicas) {
    if (!isHealthyReplicaRecord(replica)) {
      continue;
    }
    const nodeId = replica.node_id;
    if (seen.has(nodeId)) {
      continue;
    }
    seen.add(nodeId);
    if (feasibleNodeIds.has(nodeId)) {
      readyIncumbentCount += 1;
    } else if (protectedDeferred.has(nodeId)) {
      if (pinNodeIds.has(nodeId)) {
        deferredPinned.push(nodeId);
      } else {
        deferredUnpinned.push(nodeId);
      }
    }
  }
  return {readyIncumbentCount, deferredUnpinned, deferredPinned};
}

/**
 * Identify healthy incumbents hosted on transiently deferred process-alive
 * member nodes that occupy base placement slots so they retain their slots
 * without admitting deferred nodes as targets for new placements. Unpinned
 * deferred incumbents retain base slots first; pinned deferred incumbents
 * retain base slots only when ready + unpinned deferred incumbents leave base
 * slots uncovered (keeping pinned base incumbents symmetric while preventing
 * extra pinned incumbents above targetCount from displacing base incumbents).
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
  const {readyIncumbentCount, deferredUnpinned, deferredPinned} =
    partitionHealthyIncumbentsForDeferral(
      replicas, feasibleNodeIds, protectedDeferred, pinNodeIds,
    );
  const retained = deferredUnpinned.slice(0, targetCount);
  const uncoveredBaseSlots = Math.max(
    0,
    targetCount - retained.length - readyIncumbentCount,
  );
  const pinnedBaseSlots = Math.min(
    deferredPinned.length,
    uncoveredBaseSlots,
    targetCount - retained.length,
  );
  retained.push(...deferredPinned.slice(0, pinnedBaseSlots));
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

function partitionFailedRemovesByBlockedTier(
  failedRemoves,
  priorityAdds,
  replaceMoves,
  ordinaryAdds,
) {
  const priorityAddNodeIds = new Set(priorityAdds.map((move) => move.nodeId));
  const replaceTargetNodeIds = new Set(replaceMoves.map((move) => move.nodeId));
  const ordinaryAddNodeIds = new Set(ordinaryAdds.map((move) => move.nodeId));
  const priorityBlocking = [];
  const replaceBlocking = [];
  const ordinaryBlocking = [];
  const nonBlocking = [];
  for (const move of failedRemoves) {
    if (priorityAddNodeIds.has(move.nodeId)) {
      priorityBlocking.push(move);
    } else if (replaceTargetNodeIds.has(move.nodeId)) {
      replaceBlocking.push(move);
    } else if (ordinaryAddNodeIds.has(move.nodeId)) {
      ordinaryBlocking.push(move);
    } else {
      nonBlocking.push(move);
    }
  }
  return {
    priorityBlocking,
    replaceBlocking,
    ordinaryBlocking,
    nonBlocking,
  };
}

/**
 * Order move list when ADDs exist: any REMOVE (replica_failed) that occupies a
 * node targeted by an ADD or REPLACE strictly precedes that blocked tier so
 * physical occupancy is cleared instead of deadlocking under moveLimit=1.
 * Unblocked priority ADDs (live activation pins and deficit fills) strictly
 * precede opportunistic REPLACEs, ordinary ADDs, and remaining critical
 * REMOVEs.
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
  const addMoveSet = new Set(addMoves);
  const rawPriorityAddMoves = Array.isArray(options.priorityAddMoves) ?
    options.priorityAddMoves :
    [];
  const priorityAdds = rawPriorityAddMoves.filter((move) => addMoveSet.has(move));
  const priorityAddSet = new Set(priorityAdds);
  const ordinaryAdds = addMoves.filter((move) => !priorityAddSet.has(move));
  const failedRemoves = criticalRemoves.filter(
    (move) => move.reason === MOVE_REASON.REPLICA_FAILED,
  );
  const nonFailedCriticalRemoves = criticalRemoves.filter(
    (move) => move.reason !== MOVE_REASON.REPLICA_FAILED,
  );
  const {
    priorityBlocking,
    replaceBlocking,
    ordinaryBlocking,
    nonBlocking,
  } = partitionFailedRemovesByBlockedTier(
    failedRemoves,
    priorityAdds,
    replaceMoves,
    ordinaryAdds,
  );
  return {
    filteredMoves: [
      ...priorityBlocking,
      ...priorityAdds,
      ...replaceBlocking,
      ...replaceMoves,
      ...ordinaryBlocking,
      ...ordinaryAdds,
      ...nonBlocking,
      ...nonFailedCriticalRemoves,
    ],
    criticalRemoves,
    deferredCount,
  };
}

function deferSerializedOverTargetAdds({
  logger,
  entityId,
  pairableAddMoves,
  replaceSerializationCapActive,
  deficitEffectiveCount,
  targetReplicaCount,
  inFlightReplaceCount,
  naturalReplaceCount,
  replaceCountBeforeSpreadCure,
}) {
  if (!replaceSerializationCapActive || deficitEffectiveCount < targetReplicaCount) {
    return;
  }
  const retainedAddMoves = pairableAddMoves.filter(
    (move) => move.reason !== MOVE_REASON.INCREASE_REPLICA_COUNT,
  );
  const deferredAddCount = pairableAddMoves.length - retainedAddMoves.length;
  if (deferredAddCount > 0) {
    logger.info(REBALANCER_LOG_MSG.DEFER_ADD_OVER_TARGET, {
      entityId, targetReplicaCount, inFlightReplaceCount,
      naturalReplaceCount, replaceCount: replaceCountBeforeSpreadCure,
      deferredAddCount, replaceSerializationCap: true,
    });
    pairableAddMoves.length = 0;
    pairableAddMoves.push(...retainedAddMoves);
  }
}

function suppressOverTargetCountIncreasingAdds({
  logger,
  entityId,
  addMoves,
  replaceMoves,
  deficitEffectiveCount,
  effectiveTargetCount,
  activationPinNodeIdSet,
  activePlacementReplicaCount,
  placementReplicaCount,
  targetReplicaCount,
}) {
  if (addMoves.length === 0 || replaceMoves.length > 0 ||
      deficitEffectiveCount < effectiveTargetCount) {
    return;
  }
  const retainedAddMoves = addMoves.filter(
    (move) => move.reason !== MOVE_REASON.INCREASE_REPLICA_COUNT ||
      activationPinNodeIdSet.has(move.nodeId),
  );
  const deferredAddCount = addMoves.length - retainedAddMoves.length;
  if (deferredAddCount > 0) {
    logger.info(REBALANCER_LOG_MSG.DEFER_ADD_OVER_TARGET, {
      entityId,
      activePlacementReplicaCount,
      placementReplicaCount,
      deficitEffectiveCount, targetReplicaCount, deferredAddCount,
    });
    addMoves.length = 0;
    addMoves.push(...retainedAddMoves);
  }
}

function getMoveExecutionPriority(move) {
  if (move.type === REBALANCER_MOVE_TYPE.REMOVE &&
      move.reason === MOVE_REASON.REPLICA_FAILED) {
    return 0;
  }
  if (move.type === REBALANCER_MOVE_TYPE.REPLACE) {
    return 1;
  }
  if (move.type === REBALANCER_MOVE_TYPE.ADD) {
    return 2;
  }
  return MOVE_EXECUTION_PRIORITY_REMOVE;
}

/**
 * Allow a RUNTIME_SERVICE planner to emit disjoint-host ADD moves while an
 * earlier ADD is already in flight, provided every in-flight operation for the
 * entity is an ADD and topology-increase provenance is usable. REMOVE/REPLACE
 * lifecycles and non-runtime entities remain strictly serialized.
 * @param {Object} options
 * @return {boolean}
 */
function canPlanDisjointRuntimeServiceAddsWhilePending({
  entityType,
  pendingCount,
  topologyIncreaseUsable,
  readInFlightOperations,
  normalizeOperationType,
}) {
  if (
    entityType !== REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE ||
    pendingCount <= 0 ||
    topologyIncreaseUsable !== true
  ) {
    return false;
  }
  const inFlight = readInFlightOperations();
  if (!Array.isArray(inFlight) || inFlight.length === 0) {
    return false;
  }
  return inFlight.every(
    (operation) => normalizeOperationType(operation) === OperationType.ADD,
  );
}

/**
 * Resolve pending-operation add/cleanup/replace planning flags for one
 * calculateMoves cycle without increasing planner method complexity.
 * @param {Object} options
 * @return {{cleanupOnlyWhilePending: boolean, allowAddGeneration: boolean,
 *   allowReplacePairing: boolean}}
 */
function resolvePendingAddPlanningGate({
  logger,
  entityId,
  entityType,
  pendingCount,
  readIsPriorityPartition,
  topologyIncreaseUsable,
  readInFlightOperations,
  normalizeOperationType,
}) {
  let isPriorityPartition = false;
  if (pendingCount > 0) {
    isPriorityPartition = readIsPriorityPartition() === true;
    logger.debug(
      REBALANCER_LOG_MSG.SKIP_PENDING,
      isPriorityPartition ?
        {entityId, pendingCount, bypassedForPriorityRecovery: true} :
        {entityId, pendingCount, cleanupOnly: true},
    );
  }
  const cleanupOnlyWhilePending =
    pendingCount > 0 && !isPriorityPartition ||
    topologyIncreaseUsable !== true;
  const allowDisjointRuntimeAddsWhilePending =
    canPlanDisjointRuntimeServiceAddsWhilePending({
      entityType,
      pendingCount,
      topologyIncreaseUsable,
      readInFlightOperations,
      normalizeOperationType,
    });
  return {
    cleanupOnlyWhilePending,
    allowAddGeneration:
      !cleanupOnlyWhilePending || allowDisjointRuntimeAddsWhilePending,
    allowReplacePairing: !allowDisjointRuntimeAddsWhilePending,
  };
}

export {
  buildOrderedMovesWithAdds,
  deferSerializedOverTargetAdds,
  getMoveExecutionPriority,
  hasHealthyReplicaOutsideNodeSet,
  partitionPriorityAndPairableAddMoves,
  resolveDeferredMemberRetentionForPlacement,
  resolveEffectiveTargetReplicaCountForObservation,
  resolvePendingAddPlanningGate,
  suppressOverTargetCountIncreasingAdds,
};
