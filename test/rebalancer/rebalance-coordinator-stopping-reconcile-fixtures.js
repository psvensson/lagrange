import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {
  SYSTEM_TABLE_NAME,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {
  ControlPlaneField,
  ControlPlaneMessageType,
} from '../../src/control-plane/control-plane-constants.js';
import {
  PRIORITY_RECOVERY_COMPLETION_STATE,
} from '../../src/control-plane/priority-recovery-completion.js';
import {
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {
  OPERATION_WORKFLOW_OWNER_SHARED,
} from '../../src/rebalancer/operation-workflow-owner-shared.js';
import {
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  createTestCoordinator,
  installActualReplicaObservationResolver,
} from './test-helpers.js';

export const STOPPING_REPLICA_OBSERVATION_STATE = Object.freeze({
  OBSERVED: 'observed',
  ABSENT: 'absent',
  UNAVAILABLE: 'unavailable',
});

export const PRIORITY_DRAIN_TEST_PUBLICATION_STATUS = 'PUBLISHED';
export const PRIORITY_DRAIN_TEST_ENTITY_TYPE = 'partition';
export const PRIORITY_DRAIN_TEST_SOURCE_NODE_ID = 'node-source';
export const PRIORITY_DRAIN_TEST_TARGET_NODE_ID = 'node-target';
export const PRIORITY_DRAIN_TEST_PEER_NODE_ID = 'node-peer';
export const PRIORITY_DRAIN_TEST_READY_NODE_IDS = Object.freeze([
  PRIORITY_DRAIN_TEST_SOURCE_NODE_ID,
  PRIORITY_DRAIN_TEST_TARGET_NODE_ID,
  PRIORITY_DRAIN_TEST_PEER_NODE_ID,
]);
export const PRIORITY_DRAIN_TEST_REQUIRED_DISTINCT_NODE_COUNT = 3;
export const PRIORITY_DRAIN_TEST_NO_COMPLETED_AT = null;
export const PRIORITY_DRAIN_TEST_NO_ERROR_MESSAGE = null;
export const PRIORITY_DRAIN_TEST_BLOCKED_PARTITION_COUNT = 1;
export const PRIORITY_DRAIN_TEST_SPREAD_GAP = 1;
export const PRIORITY_DRAIN_TEST_READY_DISTINCT_NODE_COUNT = 2;
export const PRIORITY_DRAIN_TEST_TOTAL_SPREAD_GAP = 1;
export const PRIORITY_DRAIN_TEST_RECOVERY_ELIGIBLE_EXCLUDED_REASON =
  'publication_recovery_eligible_but_coordinator_excludes_node';
export const PRIORITY_DRAIN_TEST_COMPLETION_BLOCKED_STATE = 'blocked';
export const PRIORITY_DRAIN_TEST_ACTIVE_OPERATION_STILL_BLOCKS_REASON =
  'active_operation_still_blocks_spread';
export const PRIORITY_DRAIN_TEST_STALE_TARGET_NODE_ID = 'node-stale-target';
export const PRIORITY_DRAIN_TEST_AUTHORITATIVE_SOURCE = 'authoritative';
export const PRIORITY_DRAIN_TEST_UNAVAILABLE_TARGET_NODE_ID =
  'node-unavailable-target';
export const PRIORITY_DRAIN_TEST_REMOTE_RELEASE_OPERATION_ID =
  'priority-drain-remote-owner-unavailable-active';
export const PRIORITY_DRAIN_TEST_REMOTE_RELEASE_SYNCING_OPERATION_ID =
  'priority-drain-remote-owner-unavailable-syncing';
export const PRIORITY_DRAIN_TEST_REMOTE_RELEASE_STOPPING_OPERATION_ID =
  'priority-drain-remote-owner-unavailable-stopping';
export const PRIORITY_DRAIN_TEST_TERMINAL_GUARD_OPERATION_ID =
  'priority-drain-terminal-guard';
export const PRIORITY_DRAIN_TEST_REMOTE_RELEASE_PARTITION_ID =
  'sql_write_operations-p1';
export const PRIORITY_DRAIN_TEST_REMOTE_RELEASE_SERVICE_TYPE = 'partition';
export const PRIORITY_DRAIN_TEST_REMOTE_RELEASE_VOTER_ROLE = 'follower';
export const PRIORITY_DRAIN_TEST_REMOTE_RELEASE_NO_DELIVERY_ASSERTION =
  'remote owner unavailable priority drain should not replay source removal';
export const PRIORITY_DRAIN_TEST_TERMINAL_GUARD_TRANSITION_ASSERTION =
  'stale direct priority transition should not commit';
export const PRIORITY_DRAIN_TEST_TERMINAL_GUARD_STEP_ASSERTION =
  'stale direct priority transition should not overwrite terminal step';
export const PRIORITY_DRAIN_TEST_TERMINAL_GUARD_STATUS_ASSERTION =
  'stale direct priority transition should not overwrite terminal status';

/**
 * The partition's other voters for a count-neutral priority REPLACE: with the
 * source they are the partition's policy minimum (three voter-ready replicas
 * on READY-lease nodes, two of them on the source node, the spread the
 * REPLACE completes). The source's removal then keeps three voter-ready
 * replicas on three nodes, so the remove-safety voter-ready floor holds. A
 * fixture of only the source and target is a one-voter partition whose
 * source removal the floor rightly defers.
 * @param {string} partitionId
 * @return {Object[]}
 */
export function buildPriorityDrainPeerVoterRows(partitionId) {
  return [
    [`${partitionId}-r1`, PRIORITY_DRAIN_TEST_PEER_NODE_ID],
    [`${partitionId}-r3`, PRIORITY_DRAIN_TEST_SOURCE_NODE_ID],
  ].map(([replicaId, nodeId]) => ({
    service_id: replicaId,
    replica_id: replicaId,
    service_type: PRIORITY_DRAIN_TEST_ENTITY_TYPE,
    partition_id: partitionId,
    node_id: nodeId,
    raft_role: RAFT_ROLE.FOLLOWER,
    status: ReplicaStatus.ACTIVE,
    address: `${nodeId}/partition/${replicaId}`,
  }));
}

export function buildPriorityDrainConvergedPlanningSnapshot(
  partitionId,
  readyNodeIds = PRIORITY_DRAIN_TEST_READY_NODE_IDS,
) {
  return Object.freeze({
    publicationStatus: PRIORITY_DRAIN_TEST_PUBLICATION_STATUS,
    publishedActiveNodeIdsPresent: true,
    publishedActiveNodeIds: readyNodeIds,
    recoveryActiveNodeIds: readyNodeIds,
    projectedServingNodeIds: readyNodeIds,
    locallyEligibleNodeIds: readyNodeIds,
    priorityPartitionSummary: Object.freeze({
      satisfied: true,
      requiredDistinctNodeCount:
        PRIORITY_DRAIN_TEST_REQUIRED_DISTINCT_NODE_COUNT,
      missingPartitionIds: Object.freeze([]),
      blockedPartitions: Object.freeze([]),
      blockedPartitionCount: 0,
      largestSpreadGap: 0,
      totalSpreadGap: 0,
      totalPriorityPartitionCount: 1,
      witnessPartitionIds: Object.freeze([partitionId]),
    }),
  });
}

export function buildPriorityDrainSupersededPlanningSnapshot(
  partitionId,
  operationId,
) {
  return Object.freeze({
    publicationStatus: PRIORITY_DRAIN_TEST_PUBLICATION_STATUS,
    publishedActiveNodeIdsPresent: true,
    publishedActiveNodeIds: PRIORITY_DRAIN_TEST_READY_NODE_IDS,
    recoveryActiveNodeIds: PRIORITY_DRAIN_TEST_READY_NODE_IDS,
    projectedServingNodeIds: PRIORITY_DRAIN_TEST_READY_NODE_IDS,
    locallyEligibleNodeIds: PRIORITY_DRAIN_TEST_READY_NODE_IDS,
    priorityPartitionSummary: Object.freeze({
      satisfied: false,
      requiredDistinctNodeCount:
        PRIORITY_DRAIN_TEST_REQUIRED_DISTINCT_NODE_COUNT,
      missingPartitionIds: Object.freeze([partitionId]),
      blockedPartitions: Object.freeze([Object.freeze({
        partitionId,
        requiredDistinctNodeCount:
          PRIORITY_DRAIN_TEST_REQUIRED_DISTINCT_NODE_COUNT,
        readyDistinctNodeCount:
          PRIORITY_DRAIN_TEST_READY_DISTINCT_NODE_COUNT,
        spreadGap: PRIORITY_DRAIN_TEST_SPREAD_GAP,
      })]),
      blockedPartitionCount: PRIORITY_DRAIN_TEST_BLOCKED_PARTITION_COUNT,
      largestSpreadGap: PRIORITY_DRAIN_TEST_SPREAD_GAP,
      totalSpreadGap: PRIORITY_DRAIN_TEST_TOTAL_SPREAD_GAP,
      totalPriorityPartitionCount: PRIORITY_DRAIN_TEST_BLOCKED_PARTITION_COUNT,
      witnessPartitionIds: Object.freeze([partitionId]),
    }),
    priorityRecoveryDecisionSnapshots: Object.freeze({
      snapshots: Object.freeze([Object.freeze({
        partitionId,
        operationId,
        operationIds: Object.freeze([operationId]),
        blockerReasons: Object.freeze([
          PRIORITY_DRAIN_TEST_RECOVERY_ELIGIBLE_EXCLUDED_REASON,
        ]),
        admission: Object.freeze({
          effectiveEligibleNodeIds: PRIORITY_DRAIN_TEST_READY_NODE_IDS,
          effectiveEligibleNodeCount: PRIORITY_DRAIN_TEST_READY_NODE_IDS.length,
        }),
        completion: Object.freeze({
          state: PRIORITY_DRAIN_TEST_COMPLETION_BLOCKED_STATE,
          reasonCode: PRIORITY_DRAIN_TEST_ACTIVE_OPERATION_STILL_BLOCKS_REASON,
          blocked: true,
        }),
        spreadCompletion: Object.freeze({
          satisfied: false,
          reasonCode: PRIORITY_DRAIN_TEST_ACTIVE_OPERATION_STILL_BLOCKS_REASON,
          blockingOperationIds: Object.freeze([operationId]),
          blockingOperationCount: PRIORITY_DRAIN_TEST_BLOCKED_PARTITION_COUNT,
        }),
      })]),
    }),
  });
}

function buildPriorityDrainCommittedNodeRows(
  unavailableNodeId = null,
  {
    readyNodeIds = PRIORITY_DRAIN_TEST_READY_NODE_IDS,
    now = Date.now,
  } = {},
) {
  const nowMs = now();
  return readyNodeIds.map((nodeId) => ({
    node_id: nodeId,
    status: nodeId === unavailableNodeId ? 'failed' : 'active',
    ready_lease_expires_at: nodeId === unavailableNodeId ? 0 : nowMs + 60000,
  }));
}

export function buildPriorityDrainReadinessService(partitionId, options = {}) {
  const {
    readyNodeIds = PRIORITY_DRAIN_TEST_READY_NODE_IDS,
    now = Date.now,
  } = options;
  const planningSnapshot =
    buildPriorityDrainConvergedPlanningSnapshot(partitionId, readyNodeIds);
  return Object.freeze({
    async readServeEligibility() {},
    async readCommittedNodes() {},
    // The committed record never changes in this fixture: no wake.
    subscribeServeEligibility() {
      return () => {};
    },
    answerCommittedNodes() {
      return {
        state: 'ready',
        epoch: {
          publicationEpoch: 1,
          publicationId: 'cluster_membership-1',
          readAtMs: now(),
        },
        nodeRows: buildPriorityDrainCommittedNodeRows(null, {
          readyNodeIds,
          now,
        }),
      };
    },
    getNodeReadinessSync(nodeId) {
      return {
        nodeId,
        dimensions: {
          controlPlaneRecoveryEligible: true,
          repairEligible: true,
          serveEligible: true,
        },
      };
    },
    // REMOVE safety reads the owner surface, so the converged planning state
    // this fixture models is presented there as well - same snapshot, no
    // fallback. The best-effort surface stays for the narration and progress
    // consumers that legitimately read AVAILABLE evidence.
    getPriorityRecoveryPlanningAnswerForOwnerRead() {
      return planningSnapshot;
    },
    getPriorityRecoveryPlanningAnswerSync() {
      return planningSnapshot;
    },
    getPriorityRecoveryPlanningSnapshotBestEffort() {
      return planningSnapshot;
    },
  });
}

export function buildPriorityDrainOwnerUnavailableReadinessService(
  partitionId,
  unavailableNodeId,
  options = {},
) {
  const {
    readyNodeIds = PRIORITY_DRAIN_TEST_READY_NODE_IDS,
    now = Date.now,
  } = options;
  const planningSnapshot =
    buildPriorityDrainConvergedPlanningSnapshot(partitionId, readyNodeIds);
  return Object.freeze({
    async readServeEligibility() {},
    async readCommittedNodes() {},
    // The committed record never changes in this fixture: no wake.
    subscribeServeEligibility() {
      return () => {};
    },
    answerCommittedNodes() {
      return {
        state: 'ready',
        epoch: {
          publicationEpoch: 1,
          publicationId: 'cluster_membership-1',
          readAtMs: now(),
        },
        nodeRows: buildPriorityDrainCommittedNodeRows(unavailableNodeId, {
          readyNodeIds,
          now,
        }),
      };
    },
    getNodeReadinessSync(nodeId) {
      const unavailable = nodeId === unavailableNodeId;
      return {
        nodeId,
        dimensions: {
          processAlive: !unavailable,
          clusterMemberHealthy: !unavailable,
          controlPlaneWritable: !unavailable,
          controlPlanePublished: true,
          controlPlaneRecoveryEligible: !unavailable,
          repairEligible: !unavailable,
          serveEligible: !unavailable,
        },
      };
    },
    // REMOVE safety reads the owner surface, so the converged planning state
    // this fixture models is presented there as well - same snapshot, no
    // fallback. The best-effort surface stays for the narration and progress
    // consumers that legitimately read AVAILABLE evidence.
    getPriorityRecoveryPlanningAnswerForOwnerRead() {
      return planningSnapshot;
    },
    getPriorityRecoveryPlanningAnswerSync() {
      return planningSnapshot;
    },
    getPriorityRecoveryPlanningSnapshotBestEffort() {
      return planningSnapshot;
    },
  });
}

export function buildPriorityDrainSupersededReadinessService(
  partitionId,
  operationId,
) {
  const planningSnapshot =
    buildPriorityDrainSupersededPlanningSnapshot(partitionId, operationId);
  return Object.freeze({
    async readServeEligibility() {},
    async readCommittedNodes() {},
    // The committed record never changes in this fixture: no wake.
    subscribeServeEligibility() {
      return () => {};
    },
    answerCommittedNodes() {
      return {
        state: 'ready',
        epoch: {
          publicationEpoch: 1,
          publicationId: 'cluster_membership-1',
          readAtMs: Date.now(),
        },
        nodeRows: buildPriorityDrainCommittedNodeRows(),
      };
    },
    getNodeReadinessSync(nodeId) {
      return {
        nodeId,
        dimensions: {
          controlPlaneRecoveryEligible: true,
          repairEligible: true,
          serveEligible: true,
        },
      };
    },
    // REMOVE safety reads the owner surface, so the converged planning state
    // this fixture models is presented there as well - same snapshot, no
    // fallback. The best-effort surface stays for the narration and progress
    // consumers that legitimately read AVAILABLE evidence.
    getPriorityRecoveryPlanningAnswerForOwnerRead() {
      return planningSnapshot;
    },
    getPriorityRecoveryPlanningAnswerSync() {
      return planningSnapshot;
    },
    getPriorityRecoveryPlanningSnapshotBestEffort() {
      return planningSnapshot;
    },
  });
}

export {
  ControlPlaneField,
  ControlPlaneMessageType,
  OPERATION_WORKFLOW_OWNER_SHARED,
  OperationType,
  PRIORITY_RECOVERY_COMPLETION_STATE,
  RAFT_ROLE,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
  ReplicaStatus,
  SYSTEM_TABLE_NAME,
  WORKFLOW_STEP,
  createTestCoordinator,
  installActualReplicaObservationResolver,
  test,
};

export function initiatedDeliveryRouter(deliveries) {
  return {
    async deliver(target, payload) {
      deliveries.push({target, payload});
      return buildDeliveryEnvelope({acknowledged: true}, {
        status: ReplicaOperationResponseStatus.INITIATED,
      });
    },
  };
}
