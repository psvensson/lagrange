/**
 * Deterministic witnesses W1, W2, W3 for Track A (runtime-service placement
 * stability, observer/intent parity, activation-pin accounting, move ordering,
 * and transient freshness_not_current deferral protection).
 */

import {test} from '../../src/test-helpers/tap.js';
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
import {
  isDataAffinityPlacementSuboptimal,
} from '../../src/rebalancer/placement-owner-decision.js';
import {
  createAllowAllStorageAdmissionService,
  createMockCache,
  createMockControlPlaneReadinessService,
  createTestRebalancer,
  initializeSpreadTestEnvironment,
} from './test-helpers.js';

const SERVICE_ID = 'svc-runtime-witness';
const READY_LEASE_EXTENSION_MS = 60_000;
const SEVEN_NODE_IDS = Object.freeze([
  'N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7',
]);

function initEnv() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
}

function teardownEnv() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

function makeNode(nodeId, cpu = 10, memory = 10) {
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

function createRuntimeServicePlanner({
  nodes,
  currentReplicas,
  deferredProcessAliveMemberNodeIds = null,
}) {
  return new MovePlanner({
    entityId: SERVICE_ID,
    entityType: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
    moveStateProvider: {
      isLeader: true,
      nodeId: 'N1',
      getAvailableNodes: () => nodes,
      getCurrentReplicas: () => currentReplicas,
      getHealthyReplicas: (replicas) =>
        replicas.filter((replica) => replica.status === ReplicaStatus.ACTIVE),
      getInFlightOperations: () => [],
      getGlobalTopologyBlockingInFlightOperations: () => [],
      getPartitionDescriptorEpochEvidence: () => null,
      getTerminalFailedReplaceTargetReplicaIds: () => new Set(),
      getTransientlyDeferredProcessAliveMemberNodeIds: () =>
        deferredProcessAliveMemberNodeIds instanceof Set ?
          deferredProcessAliveMemberNodeIds :
          new Set(),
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

test('W1: CPU spike on healthy RUNTIME_SERVICE incumbent retains incumbent, ' +
  'emits ADD (0 REPLACEs), and reaches 3 replicas in 3 ADDs under moveLimit=1',
async (t) => {
  t.beforeEach(initEnv);
  t.afterEach(teardownEnv);

  const policy = buildRuntimePolicy();
  // Step 1: N7 hosts r1 and spikes to 75% CPU while compiling WASM.
  const step1Nodes = [
    makeNode('N1', 30, 20),
    makeNode('N2', 35, 20),
    makeNode('N3', 40, 20),
    makeNode('N4', 45, 20),
    makeNode('N5', 10, 10),
    makeNode('N6', 20, 10),
    makeNode('N7', 75, 55),
  ];
  const step1Replicas = [makeReplica(`${SERVICE_ID}-r1`, 'N7')];
  const planner1 = createRuntimeServicePlanner({
    nodes: step1Nodes,
    currentReplicas: step1Replicas,
  });
  const target1 = await planner1.calculateTargetState(step1Replicas, policy);
  t.equal(
    target1.targetNodes.includes('N7'),
    true,
    'healthy feasible incumbent N7 must be retained despite 75% CPU spike',
  );
  const moves1 = planner1.calculateMoves(step1Replicas, target1);
  t.equal(
    moves1.filter((move) => move.type === REBALANCER_MOVE_TYPE.REPLACE).length,
    0,
    '0 REPLACE moves during under-target ramp-up',
  );
  t.equal(moves1[0]?.type, REBALANCER_MOVE_TYPE.ADD, 'first move is ADD');
  t.equal(
    moves1[0]?.nodeId,
    'N5',
    'least-loaded non-incumbent N5 is selected first for deficit fill',
  );

  // Step 2 (moveLimit = 1): after ADD N5 completes, N5 spikes to 80% CPU.
  const step2Nodes = [
    makeNode('N1', 30, 20),
    makeNode('N2', 35, 20),
    makeNode('N3', 40, 20),
    makeNode('N4', 45, 20),
    makeNode('N5', 80, 60),
    makeNode('N6', 20, 10),
    makeNode('N7', 70, 50),
  ];
  const step2Replicas = [
    ...step1Replicas,
    makeReplica(`${SERVICE_ID}-r2`, moves1[0].nodeId),
  ];
  const planner2 = createRuntimeServicePlanner({
    nodes: step2Nodes,
    currentReplicas: step2Replicas,
  });
  const target2 = await planner2.calculateTargetState(step2Replicas, policy);
  const moves2 = planner2.calculateMoves(step2Replicas, target2);
  t.equal(
    moves2.filter((move) => move.type === REBALANCER_MOVE_TYPE.REPLACE).length,
    0,
    'still 0 REPLACE moves on second ADD',
  );
  t.equal(moves2.length, 1, 'exactly one ADD remains to reach 3 replicas');
  t.equal(moves2[0]?.type, REBALANCER_MOVE_TYPE.ADD);
  t.equal(moves2[0]?.nodeId, 'N6');

  // Step 3: at 3 replicas {N7, N5, N6}, heavy CPU+mem spikes produce 0 moves.
  const step3Nodes = [
    makeNode('N1', 10, 10),
    makeNode('N2', 10, 10),
    makeNode('N3', 10, 10),
    makeNode('N4', 10, 10),
    makeNode('N5', 75, 65),
    makeNode('N6', 85, 70),
    makeNode('N7', 70, 60),
  ];
  const step3Replicas = [
    ...step2Replicas,
    makeReplica(`${SERVICE_ID}-r3`, moves2[0].nodeId),
  ];
  const planner3 = createRuntimeServicePlanner({
    nodes: step3Nodes,
    currentReplicas: step3Replicas,
  });
  const target3 = await planner3.calculateTargetState(step3Replicas, policy);
  const moves3 = planner3.calculateMoves(step3Replicas, target3);
  t.same(moves3, [], 'settled 3-replica placement emits 0 moves under load spikes');
  t.equal(
    planner3.isSuboptimalState(step3Replicas, policy, step3Nodes),
    false,
    'settled 3-replica placement is optimal',
  );

  // Explicit Defect 1B under-target ordering witness: even if targetNodes
  // excludes an incumbent while under target (1 < 3), deficit-filling ADDs
  // are never paired into opportunistic REPLACE and come strictly first.
  const forcedTargetMoves = planner1.calculateMoves(step1Replicas, {
    targetReplicaCount: 3,
    targetNodes: ['N1', 'N2', 'N3'],
    degraded: false,
  });
  t.equal(
    forcedTargetMoves[0]?.type,
    REBALANCER_MOVE_TYPE.ADD,
    'deficit-filling ADD must strictly precede opportunistic REPLACE',
  );
  t.equal(
    forcedTargetMoves[1]?.type,
    REBALANCER_MOVE_TYPE.ADD,
    'second deficit-filling ADD must also precede opportunistic REPLACE',
  );
});

test('W2: activation-pin accounting, pin ADD priority ahead of REPLACE, ' +
  'observer/selector parity under CPU jitter, and single reclaim REMOVE on expiry',
async (t) => {
  t.beforeEach(initEnv);
  t.afterEach(teardownEnv);

  // (a) 4 replicas {N5, N6, N7, N2} with 1 live pin on N2 -> optimal & 0 moves.
  const nodesA = [
    makeNode('N1', 10, 10),
    makeNode('N2', 15, 10),
    makeNode('N3', 10, 10),
    makeNode('N4', 10, 10),
    makeNode('N5', 70, 50),
    makeNode('N6', 65, 45),
    makeNode('N7', 60, 40),
  ];
  const replicasA = [
    makeReplica(`${SERVICE_ID}-r1`, 'N5'),
    makeReplica(`${SERVICE_ID}-r2`, 'N6'),
    makeReplica(`${SERVICE_ID}-r3`, 'N7'),
    makeReplica(`${SERVICE_ID}-r4`, 'N2'),
  ];
  const policyA = buildRuntimePolicy({
    placementConstraints: {preferDataAffinity: true},
    policy: {
      activationPinNodeIds: ['N2'],
      dataAffinity: {
        nodeWeights: {N5: 1.0, N6: 0.9, N7: 0.9, N3: 0.5, N2: 0.1},
        groupWeights: {},
      },
    },
  });
  const plannerA = createRuntimeServicePlanner({
    nodes: nodesA,
    currentReplicas: replicasA,
  });
  t.equal(
    plannerA.isSuboptimalState(replicasA, policyA, nodesA),
    false,
    '(a) 4 healthy replicas with 1 live activation pin is optimal',
  );
  const targetA = await plannerA.calculateTargetState(replicasA, policyA);
  t.same(
    plannerA.calculateMoves(replicasA, targetA),
    [],
    '(a) 4 healthy replicas with 1 live activation pin emits 0 moves',
  );
  const loadOnlyPinnedPolicy = buildRuntimePolicy({
    policy: {activationPinNodeIds: ['N2']},
  });
  t.equal(
    plannerA.isSuboptimalState(replicasA, loadOnlyPinnedPolicy, nodesA),
    false,
    '(a2) 4 healthy replicas with 1 live pin (no affinity, lower CPU on pin) is optimal',
  );
  const loadOnlyPinnedTarget = await plannerA.calculateTargetState(
    replicasA, loadOnlyPinnedPolicy,
  );
  t.same(
    plannerA.calculateMoves(replicasA, loadOnlyPinnedTarget),
    [],
    '(a2) lower-CPU temporary pin never evicts unpinned base incumbents',
  );

  // (b) Unplaced live pin N4 emits ADD N4 strictly ahead of any REPLACE.
  const replicasB = [
    makeReplica(`${SERVICE_ID}-r1`, 'N5'),
    makeReplica(`${SERVICE_ID}-r2`, 'N6'),
    makeReplica(`${SERVICE_ID}-r3`, 'N7'),
  ];
  const policyB = buildRuntimePolicy({
    placementConstraints: {preferDataAffinity: true},
    policy: {
      activationPinNodeIds: ['N4'],
      dataAffinity: {
        nodeWeights: {N5: 1.0, N6: 1.0, N3: 1.0, N7: 0},
        groupWeights: {},
      },
    },
  });
  const nodesB = [
    makeNode('N1', 15, 10),
    makeNode('N2', 20, 10),
    makeNode('N3', 65, 50),
    makeNode('N4', 60, 50),
    makeNode('N5', 50, 40),
    makeNode('N6', 55, 40),
    makeNode('N7', 10, 10),
  ];
  const plannerB = createRuntimeServicePlanner({
    nodes: nodesB,
    currentReplicas: replicasB,
  });
  const targetB = await plannerB.calculateTargetState(replicasB, policyB);
  const movesB = plannerB.calculateMoves(replicasB, targetB);
  t.equal(
    movesB[0]?.type,
    REBALANCER_MOVE_TYPE.ADD,
    '(b) unplaced live activation pin N4 emits ADD first (never starved behind REPLACE)',
  );
  t.equal(
    movesB[0]?.nodeId,
    'N4',
    '(b) first move targets unplaced live activation pin N4',
  );

  // (c) Observer/selector parity under CPU jitter (10%-70%): converges in <= 1
  // move and oscillates 0 times across subsequent CPU swings.
  const policyC = buildRuntimePolicy({
    placementConstraints: {preferDataAffinity: true},
    policy: {
      dataAffinity: {
        nodeWeights: {N5: 1.0, N6: 1.0, N2: 1.0, N7: 0.2},
        groupWeights: {},
      },
    },
  });
  const nodesC1 = [
    makeNode('N1', 10, 10),
    makeNode('N2', 70, 60),
    makeNode('N3', 15, 10),
    makeNode('N4', 20, 10),
    makeNode('N5', 65, 55),
    makeNode('N6', 60, 50),
    makeNode('N7', 10, 10),
  ];
  const replicasC1 = [
    makeReplica(`${SERVICE_ID}-r1`, 'N5'),
    makeReplica(`${SERVICE_ID}-r2`, 'N6'),
    makeReplica(`${SERVICE_ID}-r3`, 'N7'),
  ];
  const plannerC1 = createRuntimeServicePlanner({
    nodes: nodesC1,
    currentReplicas: replicasC1,
  });
  t.equal(
    plannerC1.isSuboptimalState(replicasC1, policyC, nodesC1),
    true,
    '(c) observer detects affinity winner N2 over N7 despite N2 70% CPU',
  );
  const targetC1 = await plannerC1.calculateTargetState(replicasC1, policyC);
  const movesC1 = plannerC1.calculateMoves(replicasC1, targetC1);
  t.equal(movesC1.length, 1, '(c) selector mints exactly 1 move matching observer');
  t.equal(movesC1[0].type, REBALANCER_MOVE_TYPE.REPLACE);
  t.equal(movesC1[0].nodeId, 'N2');
  t.equal(movesC1[0].sourceNodeId, 'N7');

  // After move lands on {N5, N6, N2}, sweep CPU jitter 10%-70% -> 0 moves.
  const replicasC2 = [
    makeReplica(`${SERVICE_ID}-r1`, 'N5'),
    makeReplica(`${SERVICE_ID}-r2`, 'N6'),
    makeReplica(`${SERVICE_ID}-r3`, 'N2'),
  ];
  const jitterProfiles = [
    [10, 70, 10, 10, 70, 65, 10],
    [15, 65, 10, 15, 10, 70, 10],
    [10, 10, 20, 10, 65, 10, 70],
  ];
  for (const profile of jitterProfiles) {
    const jitterNodes = SEVEN_NODE_IDS.map((id, idx) =>
      makeNode(id, profile[idx], profile[idx]));
    const plannerJitter = createRuntimeServicePlanner({
      nodes: jitterNodes,
      currentReplicas: replicasC2,
    });
    t.equal(
      plannerJitter.isSuboptimalState(replicasC2, policyC, jitterNodes),
      false,
      '(c) converged affinity placement is optimal under CPU/mem jitter',
    );
    t.equal(
      isDataAffinityPlacementSuboptimal(policyC, replicasC2, jitterNodes),
      false,
      '(c) affinity observer agrees placement is converged',
    );
    const targetJitter = await plannerJitter.calculateTargetState(
      replicasC2, policyC,
    );
    t.same(
      plannerJitter.calculateMoves(replicasC2, targetJitter),
      [],
      '(c) zero oscillation under CPU/mem jitter',
    );
  }

  // (c2) Exact margin negative control: N2 (1.0, CPU 10%) vs N7 (0.75, CPU 70%)
  // ties the 4-pt movement margin -> incumbent N7 wins ties (0 moves).
  const atMarginPolicy = buildRuntimePolicy({
    placementConstraints: {preferDataAffinity: true},
    policy: {
      dataAffinity: {
        nodeWeights: {N5: 1.0, N6: 1.0, N7: 0.75, N2: 1.0},
        groupWeights: {},
      },
    },
  });
  const atMarginNodes = [
    makeNode('N1', 10, 10),
    makeNode('N2', 10, 10),
    makeNode('N3', 10, 10),
    makeNode('N4', 10, 10),
    makeNode('N5', 70, 60),
    makeNode('N6', 70, 60),
    makeNode('N7', 70, 60),
  ];
  const plannerAtMargin = createRuntimeServicePlanner({
    nodes: atMarginNodes,
    currentReplicas: replicasC1,
  });
  t.equal(
    plannerAtMargin.isSuboptimalState(replicasC1, atMarginPolicy, atMarginNodes),
    false,
    '(c2) at-margin affinity does not trigger observer even when challenger has 10% CPU vs 70% incumbent',
  );
  const atMarginTarget = await plannerAtMargin.calculateTargetState(
    replicasC1, atMarginPolicy,
  );
  t.same(
    plannerAtMargin.calculateMoves(replicasC1, atMarginTarget),
    [],
    '(c2) at-margin affinity emits 0 moves despite 60-pt CPU load gap',
  );

  // (d) Lease expiry drops activationPinNodeIds -> exactly 1 reclaim REMOVE.
  const policyD = buildRuntimePolicy({
    placementConstraints: {preferDataAffinity: true},
    policy: {
      dataAffinity: {
        nodeWeights: {N5: 1.0, N6: 1.0, N7: 1.0, N2: 0.1},
        groupWeights: {},
      },
    },
  });
  const plannerD = createRuntimeServicePlanner({
    nodes: nodesA,
    currentReplicas: replicasA,
  });
  t.equal(
    plannerD.isSuboptimalState(replicasA, policyD, nodesA),
    true,
    '(d) expired pin marks 4-replica state suboptimal for reclaim',
  );
  const targetD = await plannerD.calculateTargetState(replicasA, policyD);
  const movesD = plannerD.calculateMoves(replicasA, targetD);
  t.equal(movesD.length, 1, '(d) exactly 1 reclaim move restores 3 replicas');
  t.equal(movesD[0].type, REBALANCER_MOVE_TYPE.REMOVE);
  t.equal(movesD[0].nodeId, 'N2');
  t.equal(movesD[0].reason, MOVE_REASON.NODE_NOT_IN_TARGET);
});

test('W3: transient freshness_not_current deferral on processAlive member ' +
  'never evicts healthy incumbents (even when availableNodes < 3), while ' +
  'confirmed dead/non-member nodes still replace cleanly',
async (t) => {
  initializeSpreadTestEnvironment('N1');

  function buildScenario({
    deferredNodeIds = new Set(),
    deadNodeIds = new Set(),
    publishedMemberIds = SEVEN_NODE_IDS,
    currentReplicaNodeIds = ['N2', 'N6', 'N7'],
    activationPinNodeIds = [],
  }) {
    const nodes = SEVEN_NODE_IDS.map((nodeId) => ({
      ...makeNode(nodeId, 20, 20),
      status: deadNodeIds.has(nodeId) ? 'failed' : 'active',
    }));
    const services = currentReplicaNodeIds.map((nodeId, idx) =>
      makeReplica(`${SERVICE_ID}-r${idx + 1}`, nodeId));
    const serviceDefinitions = [{
      service_id: SERVICE_ID,
      status: 'active',
      replica_count: 3,
    }];
    const cache = createMockCache({nodes, services, serviceDefinitions});
    const baseReadiness = createMockControlPlaneReadinessService({
      systemTableCache: cache,
    });
    const controlPlaneReadinessService = {
      ...baseReadiness,
      membershipPublicationService: {
        getLatestClusterPublicationSync: () => ({
          status: 'PUBLISHED',
          publicationEpoch: 5,
          publishedActiveNodeIds: [...publishedMemberIds],
        }),
        getLatestPublishedClusterPublicationSync: () => ({
          status: 'PUBLISHED',
          publicationEpoch: 5,
          publishedActiveNodeIds: [...publishedMemberIds],
        }),
      },
      getNodeReadinessSync(nodeId, options = {}) {
        if (deadNodeIds.has(nodeId)) {
          return {
            nodeId,
            state: 'not_ready',
            dimensions: {
              processAlive: false,
              repairEligible: false,
              controlPlaneRecoveryEligible: false,
            },
            reasonCodes: ['node_failed'],
          };
        }
        if (deferredNodeIds.has(nodeId)) {
          if (options?.decisionDimension === 'processAlive') {
            return {
              nodeId,
              state: 'ready',
              dimensions: {processAlive: true},
            };
          }
          return {
            nodeId,
            state: 'deferred',
            readinessPlanningTokenStatus: 'stale',
            failedTerms: [{code: 'freshness_not_current'}],
            reasonCodes: ['freshness_not_current'],
            dimensions: {
              processAlive: true,
              repairEligible: false,
              controlPlaneRecoveryEligible: false,
            },
          };
        }
        return baseReadiness.getNodeReadinessSync(nodeId, options);
      },
    };
    const rebalancer = createTestRebalancer({
      entityId: SERVICE_ID,
      entityType: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
      nodeId: 'N1',
      systemTableCache: cache,
      controlPlaneReadinessService,
    });
    rebalancer.isLeader = true;
    const allowAll = createAllowAllStorageAdmissionService();
    rebalancer.storageAdmissionService = allowAll;
    rebalancer.movePlanner.storageAdmissionService = allowAll;
    const policy = buildRuntimePolicy({
      policy: activationPinNodeIds.length > 0 ?
        {activationPinNodeIds} :
        {},
    });
    return {rebalancer, currentReplicas: services, policy};
  }

  // Case 1: N6 transiently deferred (freshness_not_current, processAlive=true).
  const scenario1 = buildScenario({deferredNodeIds: new Set(['N6'])});
  t.equal(
    scenario1.rebalancer.getAvailableNodes().some((n) => n.node_id === 'N6'),
    false,
    'deferred N6 stays excluded from new-placement availableNodes',
  );
  const target1 = await scenario1.rebalancer.calculateTargetState(
    scenario1.currentReplicas,
    scenario1.policy,
  );
  const moves1 = scenario1.rebalancer.calculateMoves(
    scenario1.currentReplicas,
    target1,
  );
  t.same(
    moves1.filter((move) =>
      move.sourceNodeId === 'N6' ||
      (move.type === REBALANCER_MOVE_TYPE.REMOVE && move.nodeId === 'N6')),
    [],
    '0 removals or replaces targeting transiently deferred processAlive N6',
  );
  t.same(moves1, [], 'no spurious ADD/REMOVE/REPLACE churn during transient deferral');
  scenario1.rebalancer.shutdown();

  // Case 2: availableNodes.length < 3 (only N1 and N2 ready; N3..N7 deferred
  // with freshness_not_current while processAlive=true).
  const scenario2 = buildScenario({
    deferredNodeIds: new Set(['N3', 'N4', 'N5', 'N6', 'N7']),
  });
  t.equal(
    scenario2.rebalancer.getAvailableNodes().length,
    2,
    'only 2 nodes are ready (< targetReplicaCount 3)',
  );
  const target2 = await scenario2.rebalancer.calculateTargetState(
    scenario2.currentReplicas,
    scenario2.policy,
  );
  const moves2 = scenario2.rebalancer.calculateMoves(
    scenario2.currentReplicas,
    target2,
  );
  t.same(
    moves2,
    [],
    '0 degraded-replace or removal moves targeting deferred processAlive N6/N7',
  );
  scenario2.rebalancer.shutdown();

  // Case 3: live activation pin on deferred processAlive N6 is preserved.
  const scenario3 = buildScenario({
    deferredNodeIds: new Set(['N6']),
    currentReplicaNodeIds: ['N2', 'N5', 'N7', 'N6'],
    activationPinNodeIds: ['N6'],
  });
  const target3 = await scenario3.rebalancer.calculateTargetState(
    scenario3.currentReplicas,
    scenario3.policy,
  );
  const moves3 = scenario3.rebalancer.calculateMoves(
    scenario3.currentReplicas,
    target3,
  );
  t.equal(
    scenario3.rebalancer.isSuboptimalState(
      scenario3.currentReplicas,
      scenario3.policy,
      scenario3.rebalancer.getAvailableNodes(),
    ),
    false,
    'pinned live processAlive deferred N6 stays optimal',
  );
  t.same(moves3, [], 'pinned live processAlive deferred N6 is not evicted');
  scenario3.rebalancer.shutdown();

  // Case 4 (Contrast): confirmed dead node N6 IS replaced cleanly.
  const scenario4 = buildScenario({deadNodeIds: new Set(['N6'])});
  const target4 = await scenario4.rebalancer.calculateTargetState(
    scenario4.currentReplicas,
    scenario4.policy,
  );
  const moves4 = scenario4.rebalancer.calculateMoves(
    scenario4.currentReplicas,
    target4,
  );
  t.equal(moves4.length, 1, 'confirmed dead node N6 triggers 1 recovery move');
  t.equal(moves4[0].type, REBALANCER_MOVE_TYPE.REPLACE);
  t.equal(moves4[0].sourceNodeId, 'N6');
  scenario4.rebalancer.shutdown();

  // Case 5 (Contrast): node N6 removed from published membership IS replaced.
  const scenario5 = buildScenario({
    deferredNodeIds: new Set(['N6']),
    publishedMemberIds: SEVEN_NODE_IDS.filter((id) => id !== 'N6'),
  });
  const target5 = await scenario5.rebalancer.calculateTargetState(
    scenario5.currentReplicas,
    scenario5.policy,
  );
  const moves5 = scenario5.rebalancer.calculateMoves(
    scenario5.currentReplicas,
    target5,
  );
  t.equal(moves5.length, 1, 'non-member N6 triggers 1 recovery move');
  t.equal(moves5[0].type, REBALANCER_MOVE_TYPE.REPLACE);
  t.equal(moves5[0].sourceNodeId, 'N6');
  scenario5.rebalancer.shutdown();
});

test('W3-R1: deferred snapshots carrying substantive denials, expired remote ' +
  'leases, or missing/negative live liveness authority are never protected and ' +
  'replace immediately (zero stale-row fallback)',
async (t) => {
  initializeSpreadTestEnvironment('N1');

  function buildAdversarialDeferralScenario({
    nodeRowOverride = () => ({}),
    readinessForN6,
    processAliveForN6,
    liveHooks = {},
    currentReplicas = [
      makeReplica(`${SERVICE_ID}-r1`, 'N2'),
      makeReplica(`${SERVICE_ID}-r2`, 'N6'),
      makeReplica(`${SERVICE_ID}-r3`, 'N7'),
    ],
    activationPinNodeIds = [],
  }) {
    const nodes = SEVEN_NODE_IDS.map((nodeId) => ({
      ...makeNode(nodeId, 20, 20),
      ...nodeRowOverride(nodeId),
    }));
    const serviceDefinitions = [{
      service_id: SERVICE_ID,
      status: 'active',
      replica_count: 3,
    }];
    const cache = createMockCache({
      nodes,
      services: currentReplicas,
      serviceDefinitions,
    });
    const baseReadiness = createMockControlPlaneReadinessService({
      systemTableCache: cache,
    });
    const controlPlaneReadinessService = {
      ...baseReadiness,
      nodeId: 'N1',
      ...liveHooks,
      membershipPublicationService: {
        getLatestClusterPublicationSync: () => ({
          status: 'PUBLISHED',
          publicationEpoch: 5,
          publishedActiveNodeIds: [...SEVEN_NODE_IDS],
        }),
        getLatestPublishedClusterPublicationSync: () => ({
          status: 'PUBLISHED',
          publicationEpoch: 5,
          publishedActiveNodeIds: [...SEVEN_NODE_IDS],
        }),
      },
      getNodeReadinessSync(nodeId, options = {}) {
        if (nodeId === 'N6') {
          if (options?.decisionDimension === 'processAlive') {
            return processAliveForN6;
          }
          return readinessForN6;
        }
        return baseReadiness.getNodeReadinessSync(nodeId, options);
      },
    };
    const rebalancer = createTestRebalancer({
      entityId: SERVICE_ID,
      entityType: REBALANCER_ENTITY_TYPE.RUNTIME_SERVICE,
      nodeId: 'N1',
      systemTableCache: cache,
      controlPlaneReadinessService,
    });
    rebalancer.isLeader = true;
    const allowAll = createAllowAllStorageAdmissionService();
    rebalancer.storageAdmissionService = allowAll;
    rebalancer.movePlanner.storageAdmissionService = allowAll;
    const policy = buildRuntimePolicy({
      policy: activationPinNodeIds.length > 0 ? {activationPinNodeIds} : {},
    });
    return {rebalancer, currentReplicas, policy};
  }

  // (1) buildDeferredSnapshot preserving prior substantive denial process_not_alive
  // alongside planning_snapshot_refresh_pending & stale token must NOT protect N6.
  const deniedDeferred = buildAdversarialDeferralScenario({
    readinessForN6: {
      nodeId: 'N6',
      readinessPlanningTokenStatus: 'stale',
      reasons: [
        {code: 'process_not_alive'},
        {code: 'planning_snapshot_refresh_pending'},
      ],
      dimensions: {processAlive: false, repairEligible: false},
    },
    processAliveForN6: {
      nodeId: 'N6',
      readinessPlanningTokenStatus: 'stale',
      reasons: [
        {code: 'process_not_alive'},
        {code: 'planning_snapshot_refresh_pending'},
      ],
      dimensions: {processAlive: false},
    },
  });
  t.equal(
    deniedDeferred.rebalancer.getTransientlyDeferredProcessAliveMemberNodeIds().has('N6'),
    false,
    'deferred snapshot with process_not_alive denial is never protected',
  );
  const deniedTarget = await deniedDeferred.rebalancer.calculateTargetState(
    deniedDeferred.currentReplicas, deniedDeferred.policy,
  );
  const deniedMoves = deniedDeferred.rebalancer.calculateMoves(
    deniedDeferred.currentReplicas, deniedTarget,
  );
  t.equal(deniedMoves.length, 1, 'process_not_alive deferred N6 triggers replacement');
  t.equal(deniedMoves[0].type, REBALANCER_MOVE_TYPE.REPLACE);
  t.equal(deniedMoves[0].sourceNodeId, 'N6');
  deniedDeferred.rebalancer.shutdown();

  // (2) Expired-lease remote node N6 (status=active, processAlive=true, but
  // ready_lease_expires_at in the past) must NOT be protected and must replace.
  const expiredLease = buildAdversarialDeferralScenario({
    nodeRowOverride: (nodeId) => (
      nodeId === 'N6' ?
        {status: 'active', ready_lease_expires_at: Date.now() - 5000} :
        {}
    ),
    readinessForN6: {
      nodeId: 'N6',
      state: 'deferred',
      readinessPlanningTokenStatus: 'stale',
      reasons: [{code: 'planning_snapshot_refresh_pending'}],
      dimensions: {processAlive: false, repairEligible: false},
    },
    processAliveForN6: {
      nodeId: 'N6',
      state: 'ready',
      dimensions: {processAlive: true},
    },
  });
  t.equal(
    expiredLease.rebalancer.getTransientlyDeferredProcessAliveMemberNodeIds().has('N6'),
    false,
    'expired-lease remote node N6 is never protected even when processAlive=true',
  );
  const expiredTarget = await expiredLease.rebalancer.calculateTargetState(
    expiredLease.currentReplicas, expiredLease.policy,
  );
  const expiredMoves = expiredLease.rebalancer.calculateMoves(
    expiredLease.currentReplicas, expiredTarget,
  );
  t.equal(expiredMoves.length, 1, 'expired-lease remote node N6 triggers replacement');
  t.equal(expiredMoves[0].type, REBALANCER_MOVE_TYPE.REPLACE);
  t.equal(expiredMoves[0].sourceNodeId, 'N6');
  expiredLease.rebalancer.shutdown();

  // (3) Both repairEligible and processAlive are pure deferred:
  // (3a) Missing live liveness authority -> fail closed (no stale-row fallback!).
  const pureDeferred = {
    nodeId: 'N6',
    readinessPlanningTokenStatus: 'stale',
    reasons: [{code: 'planning_snapshot_refresh_pending'}],
    dimensions: {processAlive: false, repairEligible: false},
  };
  const noLiveAuthority = buildAdversarialDeferralScenario({
    readinessForN6: pureDeferred,
    processAliveForN6: pureDeferred,
  });
  t.equal(
    noLiveAuthority.rebalancer.getTransientlyDeferredProcessAliveMemberNodeIds().has('N6'),
    false,
    'deferred processAlive without live lifecycle/liveness authority fails closed',
  );
  noLiveAuthority.rebalancer.shutdown();

  // (3b) Live lifecycle shutting_down or disconnected router -> fail closed.
  const shuttingDownLive = buildAdversarialDeferralScenario({
    readinessForN6: pureDeferred,
    processAliveForN6: pureDeferred,
    liveHooks: {
      getLifecycleState: () => 'shutting_down',
      projectNodeLivenessFromRow: () => ({
        readyNow: true,
        clusterMembershipSemantics: {healthy: true},
        connectionSemantics: {connected: true, routerState: 'connected'},
      }),
    },
  });
  t.equal(
    shuttingDownLive.rebalancer.getTransientlyDeferredProcessAliveMemberNodeIds().has('N6'),
    false,
    'shutting_down live lifecycle is never protected',
  );
  shuttingDownLive.rebalancer.shutdown();

  const disconnectedLive = buildAdversarialDeferralScenario({
    readinessForN6: pureDeferred,
    processAliveForN6: pureDeferred,
    liveHooks: {
      getLifecycleState: () => 'active',
      projectNodeLivenessFromRow: () => ({
        readyNow: true,
        clusterMembershipSemantics: {healthy: true},
        connectionSemantics: {connected: false, routerState: 'disconnected'},
      }),
    },
  });
  t.equal(
    disconnectedLive.rebalancer.getTransientlyDeferredProcessAliveMemberNodeIds().has('N6'),
    false,
    'disconnected live transport is never protected',
  );
  disconnectedLive.rebalancer.shutdown();

  // (3c) Positive live lifecycle + live liveness/transport authority -> protected!
  const healthyLive = buildAdversarialDeferralScenario({
    readinessForN6: pureDeferred,
    processAliveForN6: pureDeferred,
    liveHooks: {
      getLifecycleState: () => 'active',
      projectNodeLivenessFromRow: () => ({
        readyNow: true,
        clusterMembershipSemantics: {healthy: true},
        connectionSemantics: {connected: true, routerState: 'connected'},
      }),
    },
  });
  t.equal(
    healthyLive.rebalancer.getTransientlyDeferredProcessAliveMemberNodeIds().has('N6'),
    true,
    'pure deferred node with positive live lifecycle + transport authority IS protected',
  );
  const healthyTarget = await healthyLive.rebalancer.calculateTargetState(
    healthyLive.currentReplicas, healthyLive.policy,
  );
  t.same(
    healthyLive.rebalancer.calculateMoves(healthyLive.currentReplicas, healthyTarget),
    [],
    '0 eviction moves for genuinely live purely-deferred incumbent',
  );
  healthyLive.rebalancer.shutdown();
});

test('W3-R4: pinned transiently deferred node hosting a FAILED replica does ' +
  'not receive a new ADD while deferred',
async (t) => {
  const readyNodes = ['N1', 'N2', 'N3', 'N5', 'N6', 'N7'].map((id) =>
    makeNode(id, 20, 20));
  const currentReplicas = [
    makeReplica(`${SERVICE_ID}-r1`, 'N5', ReplicaStatus.ACTIVE),
    makeReplica(`${SERVICE_ID}-r2`, 'N6', ReplicaStatus.ACTIVE),
    makeReplica(`${SERVICE_ID}-r3`, 'N7', ReplicaStatus.ACTIVE),
    makeReplica(`${SERVICE_ID}-r4`, 'N4', ReplicaStatus.FAILED),
  ];
  const policy = buildRuntimePolicy({
    policy: {activationPinNodeIds: ['N4']},
  });
  const planner = createRuntimeServicePlanner({
    nodes: readyNodes,
    currentReplicas,
    deferredProcessAliveMemberNodeIds: new Set(['N4']),
  });
  const target = await planner.calculateTargetState(currentReplicas, policy);
  t.equal(
    target.targetNodes.includes('N4'),
    false,
    'deferred pinned node N4 with only a FAILED replica is excluded from targetNodes',
  );
  const moves = planner.calculateMoves(currentReplicas, target);
  t.same(
    moves.filter((m) => m.type === REBALANCER_MOVE_TYPE.ADD && m.nodeId === 'N4'),
    [],
    'no new ADD emitted onto transiently deferred N4 while its replica is FAILED',
  );
});

test('W2-R5: activation-pin ADD orders strictly ahead of base deficit ADD, ' +
  'and pinned base incumbent deferral is symmetric (no 3->4 ADD or 4->3 REMOVE)',
async (t) => {
  // (a) Unplaced live activation pin N4 + base deficit (1 < 3) with NO REPLACE
  // candidates: pinned ADD N4 MUST precede base deficit ADDs!
  const allNodes = SEVEN_NODE_IDS.map((id, idx) =>
    makeNode(id, 10 + idx * 5, 10 + idx * 5));
  const singleReplica = [makeReplica(`${SERVICE_ID}-r1`, 'N7')];
  const pinWithDeficitPolicy = buildRuntimePolicy({
    policy: {activationPinNodeIds: ['N4']},
  });
  const plannerPinFirst = createRuntimeServicePlanner({
    nodes: allNodes,
    currentReplicas: singleReplica,
  });
  const pinTarget = await plannerPinFirst.calculateTargetState(
    singleReplica,
    pinWithDeficitPolicy,
  );
  const pinMoves = plannerPinFirst.calculateMoves(singleReplica, pinTarget);
  t.ok(pinMoves.length >= 2, 'emits multiple deficit/pin ADD moves');
  t.equal(pinMoves[0].type, REBALANCER_MOVE_TYPE.ADD, 'first move is ADD');
  t.equal(
    pinMoves[0].nodeId,
    'N4',
    'live activation-pin ADD N4 orders strictly ahead of base deficit ADDs',
  );

  // (b) Pinned BASE incumbent deferral symmetry: 3 replicas {N5, N6, N7},
  // target=3, activationPinNodeIds=['N6']. When N6 becomes transiently
  // deferred -> target stays 3, 0 moves (no spurious 3->4 ADD), optimal!
  const threeReplicas = [
    makeReplica(`${SERVICE_ID}-r1`, 'N5'),
    makeReplica(`${SERVICE_ID}-r2`, 'N6'),
    makeReplica(`${SERVICE_ID}-r3`, 'N7'),
  ];
  const pinnedBasePolicy = buildRuntimePolicy({
    policy: {activationPinNodeIds: ['N6']},
  });
  const nodesWithoutN6 = allNodes.filter((n) => n.node_id !== 'N6');
  const plannerDeferredBase = createRuntimeServicePlanner({
    nodes: nodesWithoutN6,
    currentReplicas: threeReplicas,
    deferredProcessAliveMemberNodeIds: new Set(['N6']),
  });
  const deferredBaseTarget = await plannerDeferredBase.calculateTargetState(
    threeReplicas,
    pinnedBasePolicy,
  );
  t.same(
    [...deferredBaseTarget.targetNodes].sort(),
    ['N5', 'N6', 'N7'],
    'pinned base incumbent N6 deferral keeps exact 3-node target set',
  );
  t.same(
    plannerDeferredBase.calculateMoves(threeReplicas, deferredBaseTarget),
    [],
    '0 moves on pinned base incumbent deferral (no spurious 3->4 ADD)',
  );
  t.equal(
    plannerDeferredBase.isSuboptimalState(
      threeReplicas, pinnedBasePolicy, nodesWithoutN6,
    ),
    false,
    'isSuboptimalState stays false during pinned base incumbent deferral',
  );
  t.equal(
    plannerDeferredBase.applyPolicy(pinnedBasePolicy).needsRebalancing,
    false,
    'applyPolicy stays balanced during pinned base incumbent deferral',
  );

  // Recovery when N6 returns ready -> still 0 moves!
  const plannerRecoveredBase = createRuntimeServicePlanner({
    nodes: allNodes,
    currentReplicas: threeReplicas,
  });
  const recoveredTarget = await plannerRecoveredBase.calculateTargetState(
    threeReplicas,
    pinnedBasePolicy,
  );
  t.same(
    plannerRecoveredBase.calculateMoves(threeReplicas, recoveredTarget),
    [],
    '0 moves when pinned base incumbent N6 recovers from deferral',
  );

  // (c) Contrast: EXTRA pinned incumbent above base (4 replicas {N5, N6, N7, N2},
  // target=3, activationPinNodeIds=['N2']) becoming deferred must NOT evict
  // any of the 3 unpinned base incumbents {N5, N6, N7}!
  const fourReplicas = [
    ...threeReplicas,
    makeReplica(`${SERVICE_ID}-r4`, 'N2'),
  ];
  const extraPinPolicy = buildRuntimePolicy({
    policy: {activationPinNodeIds: ['N2']},
  });
  const nodesWithoutN2 = allNodes.filter((n) => n.node_id !== 'N2');
  const plannerDeferredExtraPin = createRuntimeServicePlanner({
    nodes: nodesWithoutN2,
    currentReplicas: fourReplicas,
    deferredProcessAliveMemberNodeIds: new Set(['N2']),
  });
  const extraPinTarget = await plannerDeferredExtraPin.calculateTargetState(
    fourReplicas,
    extraPinPolicy,
  );
  t.same(
    [...extraPinTarget.targetNodes].sort(),
    ['N2', 'N5', 'N6', 'N7'],
    'extra pinned incumbent N2 deferral preserves all 3 base incumbents + N2',
  );
  t.same(
    plannerDeferredExtraPin.calculateMoves(fourReplicas, extraPinTarget),
    [],
    '0 moves when extra pinned incumbent N2 becomes transiently deferred',
  );
  t.equal(
    plannerDeferredExtraPin.isSuboptimalState(
      fourReplicas, extraPinPolicy, nodesWithoutN2,
    ),
    false,
    '4 replicas with deferred extra pin N2 stays optimal',
  );
});
