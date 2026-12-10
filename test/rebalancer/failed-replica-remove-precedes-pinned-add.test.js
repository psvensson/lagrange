/**
 * Red-on-revert witness for Fix 4B:
 * When a node holds BOTH a live activation pin (or ADD/REPLACE target) AND a
 * FAILED replica row, MovePlanner must order REMOVE (replica_failed) for that
 * node strictly BEFORE ADD/REPLACE targeting that node so moveLimit=1 cleans
 * up physical occupancy instead of deadlocking on target_node_already_occupied.
 * When a pinned node has NO FAILED row, its priority ADD still executes ahead
 * of ordinary ADDs, REPLACEs, non-blocking failed REMOVEs, and surplus REMOVEs.
 */

import assert from 'node:assert/strict';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {MovePlanner} from '../../src/rebalancer/move-planner.js';
import {
  MOVE_REASON,
  REBALANCER_DEFAULT_POLICY,
  REBALANCER_ENTITY_TYPE,
  REBALANCER_MOVE_TYPE,
} from '../../src/rebalancer/rebalancer-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';

const SERVICE_ID = 'binding-service-4f326c2e7ddb4524';
const READY_LEASE_EXTENSION_MS = 60_000;
const SEVEN_NODE_IDS = Object.freeze([
  'n01', 'n02', 'n03', 'n04', 'n05', 'n06', 'n07',
]);

function makeNode(nodeId, cpu = 20, memory = 20) {
  return {
    node_id: nodeId,
    status: 'active',
    connection_state: 'ready',
    ready_lease_expires_at: Date.now() + READY_LEASE_EXTENSION_MS,
    host_cpu_utilization_percent: cpu,
    memory_usage_percent: memory,
    disk_usage_percent: 10,
  };
}

function makeReplica(replicaId, nodeId, status = ReplicaStatus.ACTIVE) {
  return {
    service_id: replicaId,
    replica_id: replicaId,
    partition_id: SERVICE_ID,
    node_id: nodeId,
    service_type: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    status,
  };
}

function createRuntimePlanner(nodes, currentReplicas) {
  return new MovePlanner({
    entityId: SERVICE_ID,
    entityType: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    moveStateProvider: {
      isLeader: true,
      nodeId: 'n03',
      getAvailableNodes: () => nodes,
      getCurrentReplicas: () => currentReplicas,
      getHealthyReplicas: (replicas) =>
        replicas.filter((replica) => replica.status === ReplicaStatus.ACTIVE),
      getInFlightOperations: () => [],
      getGlobalTopologyBlockingInFlightOperations: () => [],
      getPartitionDescriptorEpochEvidence: () => null,
      getTerminalFailedReplaceTargetReplicaIds: () => new Set(),
      getTerminalFailedCreateTargetReplicaIds: () => new Set(),
      getTransientlyDeferredProcessAliveMemberNodeIds: () => new Set(),
      hasPendingMove: () => false,
      hasPendingAddForNode: () => false,
    },
  });
}

function buildRuntimePolicy(overrides = {}) {
  return {
    ...REBALANCER_DEFAULT_POLICY.RUNTIME_SERVICE,
    targetReplicaCount: 3,
    placementConstraints: {
      ...REBALANCER_DEFAULT_POLICY.RUNTIME_SERVICE.placementConstraints,
      ...(overrides.placementConstraints || {}),
    },
    ...overrides.policy,
  };
}

describe('Fix 4B: blocking REMOVE (replica_failed) precedes ADD/REPLACE', () => {
  beforeEach(() => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.getInstance().initialize({});
    LoggingService.getInstance().initialize({level: 'error'});
  });

  afterEach(() => {
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  });

  it('orders REMOVE (replica_failed) on n04 strictly ahead of pinned ADD on ' +
    'n04 under moveLimit=1, then executes ADD on n04 once cleared',
  async () => {
    const nodes = SEVEN_NODE_IDS.map((id) => makeNode(id));
    const failedReplicaId = `${SERVICE_ID}-r-failed-n04`;
    const replicasWithFailed = [
      makeReplica(`${SERVICE_ID}-r1`, 'n01', ReplicaStatus.ACTIVE),
      makeReplica(`${SERVICE_ID}-r2`, 'n02', ReplicaStatus.ACTIVE),
      makeReplica(`${SERVICE_ID}-r3`, 'n03', ReplicaStatus.ACTIVE),
      makeReplica(failedReplicaId, 'n04', ReplicaStatus.FAILED),
    ];
    const policy = buildRuntimePolicy({
      policy: {activationPinNodeIds: ['n04']},
    });

    const planner1 = createRuntimePlanner(nodes, replicasWithFailed);
    const target1 = await planner1.calculateTargetState(
      replicasWithFailed, policy,
    );
    assert.equal(
      target1.targetNodes.includes('n04'),
      true,
      'pinned node n04 is included in targetNodes',
    );
    const planned1 = planner1.calculateMoves(replicasWithFailed, target1);
    assert.ok(
      planned1.length >= 2,
      'planner emits both REMOVE (replica_failed) and ADD for n04',
    );

    // Under moveLimit = 1, only planned1[0] executes in this cycle.
    const limitedMove1 = planned1.slice(0, 1)[0];
    assert.equal(
      limitedMove1.type,
      REBALANCER_MOVE_TYPE.REMOVE,
      'move #1 under moveLimit=1 must be REMOVE, not blocked ADD',
    );
    assert.equal(
      limitedMove1.reason,
      MOVE_REASON.REPLICA_FAILED,
      'move #1 must be replica_failed cleanup',
    );
    assert.equal(limitedMove1.nodeId, 'n04');
    assert.equal(limitedMove1.replicaId, failedReplicaId);

    const pinnedAddIdx = planned1.findIndex(
      (move) => move.type === REBALANCER_MOVE_TYPE.ADD && move.nodeId === 'n04',
    );
    assert.ok(
      pinnedAddIdx > 0,
      'pinned ADD on n04 remains planned strictly after its blocking REMOVE',
    );

    // After move #1 retires the FAILED row on n04, turn 2 plans ADD on n04 #1.
    const replicasAfterCleanup = replicasWithFailed.filter(
      (replica) => replica.replica_id !== failedReplicaId,
    );
    const planner2 = createRuntimePlanner(nodes, replicasAfterCleanup);
    const target2 = await planner2.calculateTargetState(
      replicasAfterCleanup, policy,
    );
    const planned2 = planner2.calculateMoves(replicasAfterCleanup, target2);
    assert.equal(planned2.length, 1);
    assert.equal(planned2[0].type, REBALANCER_MOVE_TYPE.ADD);
    assert.equal(planned2[0].nodeId, 'n04');
  });

  it('orders blocking REMOVE (replica_failed) ahead of REPLACE targeting ' +
    'the same node alongside an unblocked pinned ADD',
  async () => {
    const nodes = SEVEN_NODE_IDS.map((id) => makeNode(id));
    const failedOnN05 = `${SERVICE_ID}-r-failed-n05`;
    const replicas = [
      makeReplica(`${SERVICE_ID}-r1`, 'n01', ReplicaStatus.ACTIVE),
      makeReplica(`${SERVICE_ID}-r2`, 'n02', ReplicaStatus.ACTIVE),
      makeReplica(`${SERVICE_ID}-r3`, 'n03', ReplicaStatus.ACTIVE),
      makeReplica(failedOnN05, 'n05', ReplicaStatus.FAILED),
    ];
    // n04 has an unblocked live activation pin (no FAILED row on n04).
    // n05 has BOTH a FAILED row AND a winning data-affinity REPLACE from n03.
    const policy = buildRuntimePolicy({
      placementConstraints: {preferDataAffinity: true},
      policy: {
        activationPinNodeIds: ['n04'],
        dataAffinity: {
          nodeWeights: {n01: 1, n02: 1, n05: 1},
          groupWeights: {},
        },
      },
    });
    const planner = createRuntimePlanner(nodes, replicas);
    const target = await planner.calculateTargetState(replicas, policy);
    const moves = planner.calculateMoves(replicas, target);

    // Unblocked priority ADD on n04 stays first.
    assert.equal(moves[0].type, REBALANCER_MOVE_TYPE.ADD);
    assert.equal(moves[0].nodeId, 'n04');

    // Blocking REMOVE (replica_failed) on n05 must strictly precede REPLACE->n05.
    const removeN05Idx = moves.findIndex(
      (move) =>
        move.type === REBALANCER_MOVE_TYPE.REMOVE &&
        move.reason === MOVE_REASON.REPLICA_FAILED &&
        move.nodeId === 'n05',
    );
    const replaceN05Idx = moves.findIndex(
      (move) =>
        move.type === REBALANCER_MOVE_TYPE.REPLACE &&
        move.nodeId === 'n05',
    );
    assert.ok(removeN05Idx >= 0, 'REMOVE (replica_failed) on n05 is planned');
    assert.ok(replaceN05Idx >= 0, 'REPLACE targeting n05 is planned');
    assert.ok(
      removeN05Idx < replaceN05Idx,
      'blocking REMOVE (replica_failed) on n05 must precede REPLACE -> n05',
    );
  });

  it('keeps unblocked priority ADD on n04 ahead of ordinary ADD, REPLACE, ' +
    'and REMOVE (node_not_in_target) when n04 has no FAILED row',
  async () => {
    const nodes = SEVEN_NODE_IDS.map((id) => makeNode(id));
    const replicas = [
      makeReplica(`${SERVICE_ID}-r1`, 'n01', ReplicaStatus.ACTIVE),
      makeReplica(`${SERVICE_ID}-r2`, 'n02', ReplicaStatus.ACTIVE),
      makeReplica(`${SERVICE_ID}-r3`, 'n03', ReplicaStatus.ACTIVE),
      makeReplica(`${SERVICE_ID}-r4`, 'n06', ReplicaStatus.ACTIVE),
    ];
    // n04 is pinned (no FAILED row); n05 wins affinity REPLACE over n03;
    // n06 is surplus REMOVE (node_not_in_target).
    const policy = buildRuntimePolicy({
      placementConstraints: {preferDataAffinity: true},
      policy: {
        activationPinNodeIds: ['n04'],
        dataAffinity: {
          nodeWeights: {n01: 1, n02: 1, n05: 1},
          groupWeights: {},
        },
      },
    });
    const planner = createRuntimePlanner(nodes, replicas);
    const target = await planner.calculateTargetState(replicas, policy);
    const moves = planner.calculateMoves(replicas, target);

    assert.equal(
      moves[0].type,
      REBALANCER_MOVE_TYPE.ADD,
      'unblocked pinned ADD on n04 still runs first',
    );
    assert.equal(moves[0].nodeId, 'n04');
    const surplusRemoveIdx = moves.findIndex(
      (move) =>
        move.type === REBALANCER_MOVE_TYPE.REMOVE &&
        move.reason === MOVE_REASON.NODE_NOT_IN_TARGET,
    );
    if (surplusRemoveIdx >= 0) {
      assert.ok(
        surplusRemoveIdx > 0,
        'surplus REMOVE (node_not_in_target) trails pinned ADD',
      );
    }
  });
});
