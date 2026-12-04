import {EventEmitter} from 'node:events';
import {test} from '../../src/test-helpers/tap.js';
import {INITIAL_PARTITION_IDS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {classifySystemPartition} from '../../src/bootstrap/system-partition-classification.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  RAFT_LEADERSHIP_TRANSFER_REASON,
  RAFT_OPERATION_OUTCOME,
} from '../../src/raft/raft-operation-port-constants.js';
import {settledTurn} from '../../src/raft/raft-rs-turn-answer.js';
import {
  LEADER_PLACEMENT_STABILITY_CONFIG,
} from '../../src/rebalancer/leader-placement-cure-stability.js';
import {
  USER_TABLE_LEADER_PLACEMENT_CURE_STATE,
  applyUserTableLeaderPlacementCure,
} from '../../src/rebalancer/user-table-leader-placement-cure.js';
import {
  reconcileCoordinatorPartitionLeaderPlacementCure,
} from '../../src/rebalancer/rebalance-coordinator-recovery-helper.js';

const NOW_MS = 5_000_000;
const NODE_1 = 'node-1';
const NODE_2 = 'node-2';
const NODE_3 = 'node-3';
const NODES = [NODE_1, NODE_2, NODE_3];
const S = USER_TABLE_LEADER_PLACEMENT_CURE_STATE;

function isPriorityOrFormation(partitionId) {
  const classification = classifySystemPartition({partitionId});
  return classification.priorityControlPlane ||
    classification.formationLivenessDependency;
}

function sortedNonPrioritySystemPartitionIds() {
  return Object.values(INITIAL_PARTITION_IDS)
    .filter((id) => id !== '_meta-p1' && !isPriorityOrFormation(id))
    .sort();
}

function buildClusterState(leaderByPartitionId, nodeRows = []) {
  const entries = Object.entries(INITIAL_PARTITION_IDS)
    .sort(([, leftId], [, rightId]) => leftId.localeCompare(rightId));
  return {
    nodeRows,
    operationRows: [],
    partitionRows: entries.map(([tableId, partitionId]) => ({
      leader_node_id: leaderByPartitionId.get(partitionId) || NODE_1,
      partition_id: partitionId,
      replica_count: 3,
      state: 'normal',
      table_id: tableId,
    })),
    serviceRows: entries.flatMap(([, partitionId]) => {
      const leaderNodeId = leaderByPartitionId.get(partitionId) || NODE_1;
      return NODES.map((nodeId, idx) => ({
        node_id: nodeId,
        partition_id: partitionId,
        raft_role: nodeId === leaderNodeId ? RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER,
        service_id: `${partitionId}-r${idx + 1}`,
        service_type: 'partition',
        status: 'active',
      }));
    }),
  };
}

function setPartitionLeader(
  state, termsByPartition, servicesByNode, partitionId, nextLeaderNodeId,
) {
  const row = state.partitionRows.find((r) => r.partition_id === partitionId);
  if (row) row.leader_node_id = nextLeaderNodeId;
  for (const svcRow of state.serviceRows) {
    if (svcRow.partition_id === partitionId) {
      svcRow.raft_role = svcRow.node_id === nextLeaderNodeId ?
        RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER;
    }
  }
  const nextTerm = (termsByPartition.get(partitionId) || 1) + 1;
  termsByPartition.set(partitionId, nextTerm);
  for (const [nodeId, servicesMap] of servicesByNode.entries()) {
    const replicaIdx = NODES.indexOf(nodeId) + 1;
    const svc = servicesMap.get(`${partitionId}-r${replicaIdx}`);
    if (svc) {
      svc.isLeader = nodeId === nextLeaderNodeId;
      svc.role = nodeId === nextLeaderNodeId ? RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER;
    }
  }
}

function buildCoordinatorForNode(state, nodeId, options = {}) {
  const emitter = new EventEmitter();
  const replicaIdx = NODES.indexOf(nodeId) + 1;
  const termsByPartition = options.termsByPartition || new Map();
  const transfers = [];
  let nowMs = options.startNowMs ?? NOW_MS;
  const servicesMap = new Map();
  for (const row of state.partitionRows) {
    const partitionId = row.partition_id;
    const replicaId = `${partitionId}-r${replicaIdx}`;
    const isLeader = row.leader_node_id === nodeId;
    const service = {
      isLeader,
      isMetadataPublicationReady: () => true,
      isShutdown: false,
      partitionId,
      raft: {
        readStatus: () => ({
          configurationKey: 'voters-1-2-3',
          groupId: partitionId,
          lifecycleIncarnation: `${replicaId}-boot-1`,
          membershipGenerationIndex: 1,
          replicaIdentity: replicaId,
          role: service.role,
          runtimeGeneration: 1,
          term: termsByPartition.get(partitionId) || 1,
        }),
      },
      rebalancer: null,
      replicaId,
      requestLeadershipTransfer(request, admitExecution) {
        if (!admitExecution()) {
          return settledTurn({outcome: RAFT_OPERATION_OUTCOME.CORE_REFUSED});
        }
        const targetNodeId = NODES[Number(request.replicaIdentity.slice(-1)) - 1];
        transfers.push({
          from: nodeId,
          partitionId,
          term: request.term,
          to: targetNodeId,
        });
        if (options.onTransferAccepted) {
          options.onTransferAccepted({from: nodeId, partitionId, to: targetNodeId});
        }
        return settledTurn({
          outcome: RAFT_OPERATION_OUTCOME.CORE_OK,
          reason: RAFT_LEADERSHIP_TRANSFER_REASON.TRANSFER_REQUESTED,
        });
      },
      role: isLeader ? RAFT_ROLE.LEADER : RAFT_ROLE.FOLLOWER,
    };
    servicesMap.set(replicaId, service);
  }
  const nodeConnections = options.nodeConnections || new Map();
  const coordinator = Object.assign(emitter, {
    advanceNowBy(deltaMs) {
      nowMs += deltaMs;
    },
    cdcIntegrationService: {partitionServicesProvider: () => servicesMap},
    controlPlaneReadinessService: options.controlPlaneReadinessService || null,
    isLeader: true,
    isShuttingDown: false,
    logger: {debug: () => {}, error: () => {}, info: () => {}, warn: () => {}},
    messageRouter: {nodeConnections},
    nodeId,
    nowFn: () => {
      nowMs += 1;
      return nowMs;
    },
    servicesMap,
    systemTableCache: {
      filter: (tableName, predicate) => {
        const rows = tableName === 'partitions' ?
          state.partitionRows :
          tableName === 'services' ?
            state.serviceRows :
            tableName === 'replica_operations' ? state.operationRows : [];
        return rows.filter(predicate);
      },
      get: (tableName, key) => {
        if (tableName === 'partitions') {
          return state.partitionRows.find((row) => row.partition_id === key) || null;
        }
        if (tableName === 'nodes') {
          return state.nodeRows.find((row) => row.node_id === key) || null;
        }
        return null;
      },
      servicesForPartition: (partitionId) =>
        state.serviceRows.filter((row) => row.partition_id === partitionId),
    },
    transfers,
  });
  return coordinator;
}

function countNonPriorityLeaders(state) {
  const counts = {[NODE_1]: 0, [NODE_2]: 0, [NODE_3]: 0};
  for (const row of state.partitionRows) {
    if (row.partition_id === '_meta-p1' || isPriorityOrFormation(row.partition_id)) continue;
    counts[row.leader_node_id] = (counts[row.leader_node_id] || 0) + 1;
  }
  return counts;
}

test('incumbent host at or below target share retains leadership after peer quorum loss ' +
  'without bouncing back to modulo-preferred host', async (t) => {
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const node3PreferredId = nonPriorityIds[2];
  const leaderMap = new Map();
  // Mirror partial formation: node-1=28, node-2=5, node-3=6 (targetMaxPerHost=13).
  nonPriorityIds.forEach((id, idx) => {
    if (idx < 28) leaderMap.set(id, NODE_1);
    else if (idx < 33) leaderMap.set(id, NODE_2);
    else leaderMap.set(id, NODE_3);
  });
  // node-3 loses quorum on its modulo-preferred partition and node-2 wins election (node-2 now 6 <= 13).
  leaderMap.set(node3PreferredId, NODE_2);
  const state = buildClusterState(leaderMap);
  const coordNode2 = buildCoordinatorForNode(state, NODE_2);

  for (let pass = 0; pass < 5; pass += 1) {
    const result = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
    t.equal(result.dispatchedCount, 0, `pass ${pass + 1} dispatches zero bounce-back handoffs`);
  }
  t.equal(coordNode2.transfers.length, 0);
  t.end();
});

test('transient quorum loss followed by repeated discretionary handoffs backs off across ' +
  'stepdowns and converges cleanly once the peer recovers', async (t) => {
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const balancedLeaders = new Map(
    nonPriorityIds.map((id, idx) => [id, NODES[idx % 3]]),
  );
  const bouncePartitionId = nonPriorityIds[2]; // modulo-preferred on NODE_3
  const state = buildClusterState(balancedLeaders);
  const termsByPartition = new Map([[bouncePartitionId, 3]]);
  const servicesByNode = new Map();
  let peerStillFlaky = true;

  const coordNode2 = buildCoordinatorForNode(state, NODE_2, {
    onTransferAccepted: ({partitionId, to}) => {
      setPartitionLeader(state, termsByPartition, servicesByNode, partitionId, to);
    },
    termsByPartition,
  });
  servicesByNode.set(NODE_2, coordNode2.servicesMap);

  // Baseline pass: balanced 13/13/13, node-2 observes node-3 as leader of bouncePartitionId.
  const baseline = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  t.equal(baseline.dispatchedCount, 0);

  // Transient quorum loss on node-3 -> node-2 wins bouncePartitionId (node-2=14, node-1=13, node-3=12).
  setPartitionLeader(state, termsByPartition, servicesByNode, bouncePartitionId, NODE_2);
  t.same(countNonPriorityLeaders(state), {[NODE_1]: 13, [NODE_2]: 14, [NODE_3]: 12});

  // Immediately after departure, departure cooldown (15s) suppresses premature handoff back to node-3.
  for (let i = 0; i < 3; i += 1) {
    coordNode2.advanceNowBy(2_000);
    const res = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
    t.equal(res.dispatchedCount, 0, 'departure cooldown suppresses immediate bounce-back');
  }

  // Once departure cooldown expires, node-2 tries handing back on the next pass
  // (the census fingerprint remained stable throughout the cooldown window).
  coordNode2.advanceNowBy(LEADER_PLACEMENT_STABILITY_CONFIG.LEADER_DEPARTURE_COOLDOWN_MS + 100);
  const retry1 = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  t.equal(retry1.dispatchedCount, 1);
  t.equal(coordNode2.transfers.length, 1);
  t.equal(coordNode2.transfers[0].to, NODE_3);

  // Run one pass while node-2 is follower so service.userTableLeaderPlacementCureContext is deleted!
  await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  t.equal(
    coordNode2.servicesMap.get(`${bouncePartitionId}-r2`).userTableLeaderPlacementCureContext,
    undefined,
    'stepdown clears per-service cure context while coordinator custody retains bounce history',
  );

  // node-3 loses quorum AGAIN -> leadership bounces back to node-2 at higher term!
  if (peerStillFlaky) {
    setPartitionLeader(state, termsByPartition, servicesByNode, bouncePartitionId, NODE_2);
  }
  // Bounce #1 triggers 15s per-partition cooldown (surviving context deletion!).
  for (let i = 0; i < 3; i += 1) {
    coordNode2.advanceNowBy(4_000);
    const suppressed = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
    t.equal(suppressed.dispatchedCount, 0, `bounce #1 cooldown suppresses pass ${i + 1}`);
  }
  t.equal(coordNode2.transfers.length, 1);

  // After 15s bounce #1 cooldown expires, node-2 probes once more -> node-3 drops AGAIN (bounce #2 -> 30s).
  coordNode2.advanceNowBy(LEADER_PLACEMENT_STABILITY_CONFIG.BOUNCE_BASE_COOLDOWN_MS);
  const retry2 = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  t.equal(retry2.dispatchedCount, 1);
  t.equal(coordNode2.transfers.length, 2);

  await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  setPartitionLeader(state, termsByPartition, servicesByNode, bouncePartitionId, NODE_2);

  // Bounce #2 observed immediately -> doubles cooldown to 30s -> suppressed at +16s and +28s!
  coordNode2.advanceNowBy(1_000);
  const bounce2Seen = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  t.equal(bounce2Seen.dispatchedCount, 0, 'bounce #2 immediately engages 30s cooldown');
  coordNode2.advanceNowBy(15_000);
  await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  coordNode2.advanceNowBy(12_000);
  const stillSuppressed = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  t.equal(stillSuppressed.dispatchedCount, 0, 'exponential bounce #2 cooldown holds past 28s');
  t.equal(coordNode2.transfers.length, 2);

  // Now node-3 recovers! After 30s cooldown expires, cluster converges cleanly to 13/13/13.
  peerStillFlaky = false;
  coordNode2.advanceNowBy(5_000);
  const recovered = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  t.equal(recovered.dispatchedCount, 1);
  t.same(countNonPriorityLeaders(state), {[NODE_1]: 13, [NODE_2]: 13, [NODE_3]: 13});

  // Subsequent passes stay completely quiescent (zero transfer storm).
  for (let i = 0; i < 4; i += 1) {
    coordNode2.advanceNowBy(10_000);
    const steady = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
    t.equal(steady.dispatchedCount, 0);
  }
  t.equal(coordNode2.transfers.length, 3);
  t.end();
});

test('multi-partition involuntary departure from one host activates host-wide 30s cooldown ' +
  'and converges cleanly after recovery', async (t) => {
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const balancedLeaders = new Map(
    nonPriorityIds.map((id, idx) => [id, NODES[idx % 3]]),
  );
  const state = buildClusterState(balancedLeaders);
  const termsByPartition = new Map();
  const servicesByNode = new Map();
  const coordNode2 = buildCoordinatorForNode(state, NODE_2, {
    onTransferAccepted: ({partitionId, to}) => {
      setPartitionLeader(state, termsByPartition, servicesByNode, partitionId, to);
    },
    termsByPartition,
  });
  servicesByNode.set(NODE_2, coordNode2.servicesMap);

  // Baseline observation: balanced 13/13/13.
  await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);

  // node-3 suffers Wi-Fi drop and loses 3 partitions simultaneously -> node-2=16, node-1=13, node-3=10.
  const droppedIds = [nonPriorityIds[2], nonPriorityIds[5], nonPriorityIds[8]];
  for (const id of droppedIds) {
    setPartitionLeader(state, termsByPartition, servicesByNode, id, NODE_2);
  }
  t.same(countNonPriorityLeaders(state), {[NODE_1]: 13, [NODE_2]: 16, [NODE_3]: 10});

  // Host-wide 30s cooldown blocks ALL handoffs to node-3 across the entire 30s window.
  for (let elapsed = 0; elapsed < 25_000; elapsed += 5_000) {
    coordNode2.advanceNowBy(5_000);
    const pass = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
    t.equal(pass.dispatchedCount, 0, `host cooldown suppresses handoffs at +${elapsed + 5_000}ms`);
  }
  t.equal(coordNode2.transfers.length, 0);

  // Once 30s host cooldown expires, node-2 converges cleanly back to 13/13/13 in 3 transfers.
  coordNode2.advanceNowBy(10_000);
  for (let pass = 0; pass < 6; pass += 1) {
    coordNode2.advanceNowBy(1_000);
    await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode2);
  }
  t.same(countNonPriorityLeaders(state), {[NODE_1]: 13, [NODE_2]: 13, [NODE_3]: 13});
  t.equal(coordNode2.transfers.length, 3);
  t.end();
});

test('transport-degraded and pressure-congested targets are skipped while healthy peers ' +
  'continue receiving balanced handoffs', async (t) => {
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const allOnNode1 = new Map(nonPriorityIds.map((id) => [id, NODE_1]));
  const nodeRows = [
    {
      event_loop_delay_ms: 4,
      event_loop_utilization_percent: 35,
      main_thread_cpu_percent: 40,
      node_id: NODE_2,
      status: 'active',
      telemetry_sampled_at: NOW_MS,
    },
    {
      event_loop_delay_ms: 95,
      event_loop_utilization_percent: 96,
      main_thread_cpu_percent: 98,
      node_id: NODE_3,
      status: 'active',
      telemetry_sampled_at: NOW_MS,
    },
  ];
  const nodeConnections = new Map([
    [NODE_2, {ackTimeoutStreak: 0, lastAckAt: NOW_MS, lastAckTimeoutAt: null, missedPings: 0, state: 'connected'}],
    [NODE_3, {ackTimeoutStreak: 2, lastAckAt: NOW_MS - 5_000, lastAckTimeoutAt: NOW_MS - 500, missedPings: 1, state: 'connected'}],
  ]);
  const state = buildClusterState(allOnNode1, nodeRows);
  const termsByPartition = new Map();
  const servicesByNode = new Map();
  const coordNode1 = buildCoordinatorForNode(state, NODE_1, {
    nodeConnections,
    onTransferAccepted: ({partitionId, to}) => {
      setPartitionLeader(state, termsByPartition, servicesByNode, partitionId, to);
    },
    termsByPartition,
  });
  servicesByNode.set(NODE_1, coordNode1.servicesMap);

  // Run 10 coordinator passes: RF=3 still holds, node-3 is skipped (0 handoffs), node-2 fills to 13!
  for (let i = 0; i < 10; i += 1) {
    await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode1);
  }
  const countsWhileNode3Degraded = countNonPriorityLeaders(state);
  t.equal(countsWhileNode3Degraded[NODE_3], 0, 'degraded node-3 receives zero handoffs');
  t.equal(countsWhileNode3Degraded[NODE_2], 13, 'healthy node-2 still receives its full target share');
  t.equal(countsWhileNode3Degraded[NODE_1], 26, 'node-1 holds surplus until node-3 recovers');

  // Recover node-3 transport + pressure telemetry; node-1 converges cleanly to 13/13/13.
  nodeConnections.set(NODE_3, {
    ackTimeoutStreak: 0,
    lastAckAt: NOW_MS + 5_000,
    lastAckTimeoutAt: NOW_MS - 500,
    missedPings: 0,
    state: 'connected',
  });
  nodeRows[1].event_loop_delay_ms = 5;
  nodeRows[1].event_loop_utilization_percent = 30;
  nodeRows[1].main_thread_cpu_percent = 35;
  nodeRows[1].telemetry_sampled_at = NOW_MS + 5_000;
  coordNode1.advanceNowBy(5_000);

  for (let i = 0; i < 12; i += 1) {
    await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode1);
  }
  t.same(countNonPriorityLeaders(state), {[NODE_1]: 13, [NODE_2]: 13, [NODE_3]: 13});
  t.end();
});

test('strict imbalance gap prevents 1-leader ping-pong when only an equal/near-equal peer ' +
  'is healthy', async (t) => {
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const leaderMap = new Map(nonPriorityIds.map((id, idx) => [id, NODES[idx % 3]]));
  // Make node-1=14, node-2=13, node-3=12, with node-3 transport-degraded.
  leaderMap.set(nonPriorityIds[2], NODE_1);
  const state = buildClusterState(leaderMap);
  const stub = {
    cdcIntegrationService: {partitionServicesProvider: () => new Map()},
    entityId: nonPriorityIds[2],
    entityType: 'partition',
    getCurrentReplicas: () =>
      state.serviceRows.filter((row) => row.partition_id === nonPriorityIds[2]),
    isLeader: true,
    isShuttingDown: false,
    isStabilized: () => true,
    logger: {debug: () => {}, error: () => {}, info: () => {}, warn: () => {}},
    messageRouter: {
      nodeConnections: new Map([
        [NODE_2, {ackTimeoutStreak: 0, missedPings: 0, state: 'connected'}],
        [NODE_3, {ackTimeoutStreak: 1, missedPings: 0, state: 'connected'}],
      ]),
    },
    nodeId: NODE_1,
    replicaId: `${nonPriorityIds[2]}-r1`,
    systemTableCache: {
      filter: (tableName, predicate) => {
        const rows = tableName === 'partitions' ?
          state.partitionRows :
          tableName === 'services' ?
            state.serviceRows : [];
        return rows.filter(predicate);
      },
      get: (tableName, key) =>
        tableName === 'partitions' ?
          state.partitionRows.find((row) => row.partition_id === key) || null :
          null,
      servicesForPartition: (partitionId) =>
        state.serviceRows.filter((row) => row.partition_id === partitionId),
    },
  };
  const pass1 = await applyUserTableLeaderPlacementCure(stub, {nowMs: NOW_MS});
  const pass2 = await applyUserTableLeaderPlacementCure(stub, {nowMs: NOW_MS + 1});
  t.equal(pass1.state, S.NO_ELIGIBLE_TARGET, 'does not ping-pong 14 -> 13 while node-3 is degraded');
  t.equal(pass2.state, S.NO_ELIGIBLE_TARGET);
  t.end();
});
