import {EventEmitter} from 'node:events';
import {test} from '../../src/test-helpers/tap.js';
import {INITIAL_PARTITION_IDS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {classifySystemPartition} from '../../src/bootstrap/system-partition-classification.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  RAFT_LEADERSHIP_TRANSFER_REASON,
  RAFT_LEADERSHIP_TRANSFER_SUCCESSOR,
  RAFT_OPERATION_OUTCOME,
} from '../../src/raft/raft-operation-port-constants.js';
import {settledTurn} from '../../src/raft/raft-rs-turn-answer.js';
import {
  LEADER_PLACEMENT_STABILITY_CONFIG,
  SYSTEM_HANDOFF_DISPOSITION,
  countSystemLeadersByHost,
  createLeaderPlacementCureHistory,
  isNodePressureCongested,
  isNodeTransportDegraded,
  isPartitionElectiveHandoffTransportCongested,
  observeLeaderTenureBounce,
  pruneExpiredLeaderPlacementHistory,
  recordLeaderHandoffDispatch,
  recordObservedSystemPartitionLeaders,
  selectSystemTableHandoffCandidate,
} from '../../src/rebalancer/leader-placement-cure-stability.js';
import {TRANSPORT_DEFAULT} from '../../src/constants/transport.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {
  DELIVERED_TO_PEER,
  PartitionNodeCluster,
} from '../raft/raft-rs-backend/partition-node-cluster.js';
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

test('cross-node hysteresis custody: node-2 losing partitions to both node-1 and node-3 ' +
  'triggers host-wide cooldown on BOTH survivors even for partitions won by the other node',
async (t) => {
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const leaderMap = new Map(nonPriorityIds.map((id, idx) => [id, NODES[idx % 3]]));
  const state = buildClusterState(leaderMap);
  const termsByPartition = new Map();
  const servicesByNode = new Map();
  const coordNode1 = buildCoordinatorForNode(state, NODE_1, {
    onTransferAccepted: ({partitionId, to}) =>
      setPartitionLeader(state, termsByPartition, servicesByNode, partitionId, to),
    termsByPartition,
  });
  const coordNode3 = buildCoordinatorForNode(state, NODE_3, {
    onTransferAccepted: ({partitionId, to}) =>
      setPartitionLeader(state, termsByPartition, servicesByNode, partitionId, to),
    termsByPartition,
  });
  servicesByNode.set(NODE_1, coordNode1.servicesMap);
  servicesByNode.set(NODE_3, coordNode3.servicesMap);

  // Baseline observation at 13/13/13 on both survivors.
  await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode1);
  await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode3);

  // Node-2 loses 3 partitions below target: 2 won by node-1, 1 won by node-3 (15 / 10 / 14).
  const node2Parts = nonPriorityIds.filter((id) => leaderMap.get(id) === NODE_2).slice(0, 3);
  setPartitionLeader(state, termsByPartition, servicesByNode, node2Parts[0], NODE_1);
  setPartitionLeader(state, termsByPartition, servicesByNode, node2Parts[1], NODE_3);
  setPartitionLeader(state, termsByPartition, servicesByNode, node2Parts[2], NODE_1);

  // Even though node-3 only personally won ONE partition from node-2, it observed all 3
  // departures from node-2 below targetMaxPerHost (13), so BOTH node-1 and node-3 enter
  // 30s host cooldown for node-2 and suppress bounce-backs!
  coordNode1.advanceNowBy(1_000);
  coordNode3.advanceNowBy(1_000);
  const p1 = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode1);
  const p3 = await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode3);
  t.equal(p1.dispatchedCount, 0, 'node-1 suppresses bounce-back during host cooldown');
  t.equal(p3.dispatchedCount, 0, 'node-3 suppresses bounce-back via cross-node census custody');

  // After 30s host cooldown expires, both converge cleanly back to 13/13/13.
  const hostCooldownExpiryDelta =
    LEADER_PLACEMENT_STABILITY_CONFIG.HOST_INSTABILITY_BASE_COOLDOWN_MS + 1_000;
  coordNode1.advanceNowBy(hostCooldownExpiryDelta);
  coordNode3.advanceNowBy(hostCooldownExpiryDelta);
  for (let i = 0; i < 6; i += 1) {
    coordNode1.advanceNowBy(1_000);
    coordNode3.advanceNowBy(1_000);
    await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode1);
    await reconcileCoordinatorPartitionLeaderPlacementCure(coordNode3);
  }
  t.same(countNonPriorityLeaders(state), {[NODE_1]: 13, [NODE_2]: 13, [NODE_3]: 13});
  t.end();
});

test('bounded history lifetime (R13) prunes dropped partitions and expired cooldown/dispatch entries',
  (t) => {
    const history = createLeaderPlacementCureHistory();
    recordLeaderHandoffDispatch(history, {
      nowMs: NOW_MS, partitionId: 'drop-p1', targetNodeId: NODE_2, term: 2,
    });
    observeLeaderTenureBounce(history, {
      currentTerm: 3, nowMs: NOW_MS + 2_000, partitionId: 'drop-p1',
    });
    recordObservedSystemPartitionLeaders(history, {
      nowMs: NOW_MS + 3_000,
      selfNodeId: NODE_1,
      settledPartitions: [
        {leaderNodeId: NODE_1, partitionId: 'keep-p1'},
        {leaderNodeId: NODE_2, partitionId: 'drop-p1'},
      ],
      targetMaxPerHost: 2,
    });
    t.equal(history.dispatchesByPartition.size, 1);
    t.equal(history.partitionTargetCooldowns.size, 1);
    t.equal(history.hostInstabilityByNode.size, 1);
    t.equal(history.lastObservedLeaderByPartition.size, 2);

    // Advance past all max windows and drop 'drop-p1' from active settled partitions.
    const farFuture = NOW_MS + 300_000;
    pruneExpiredLeaderPlacementHistory(history, farFuture, new Set(['keep-p1']));
    t.equal(history.dispatchesByPartition.size, 0, 'expired dispatches pruned');
    t.equal(history.partitionTargetCooldowns.size, 0, 'expired pair cooldowns pruned');
    t.equal(history.hostInstabilityByNode.size, 0, 'expired host instability entries pruned');
    t.same([...history.lastObservedLeaderByPartition.keys()], ['keep-p1'], 'dropped partition pruned');
    t.end();
  });

test('concurrent balancing: same-host pending reservation prevents target overshoot and ' +
  'simultaneous multi-host shedding converges without oscillation', async (t) => {
  // (1) Same-host pending outbound handoff reservation prevents overshooting node-3 past target.
  const history = createLeaderPlacementCureHistory();
  const settled = [
    {leaderNodeId: NODE_1, partitionId: 'p1'},
    {leaderNodeId: NODE_1, partitionId: 'p2'},
    {leaderNodeId: NODE_1, partitionId: 'p3'},
    {leaderNodeId: NODE_1, partitionId: 'p4'},
    {leaderNodeId: NODE_2, partitionId: 'p5'},
    {leaderNodeId: NODE_2, partitionId: 'p6'},
    {leaderNodeId: NODE_3, partitionId: 'p7'},
  ]; // targetMaxPerHost = ceil(7/3) = 3; node-1=4, node-2=2, node-3=1.
  recordLeaderHandoffDispatch(history, {
    nowMs: NOW_MS, partitionId: 'p4', targetNodeId: NODE_3, term: 2,
  });
  // Before settledPartitions updates, evaluating p3 sees p4 provisionally on node-3 (node-1=3, node-3=2).
  const counts = countSystemLeadersByHost(settled, 'p3', NODE_1, '_meta-p1', {
    history, nowMs: NOW_MS + 2_000,
  });
  t.equal(counts.get(NODE_1), 3, 'pending outbound p4 decrements self count to target');
  t.equal(counts.get(NODE_3), 2, 'pending outbound p4 reserves capacity on target node-3');

  // (2) Two overloaded hosts (node-1=19, node-2=18) shedding concurrently toward node-3=2.
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const leaderMap = new Map();
  nonPriorityIds.forEach((id, idx) => {
    leaderMap.set(id, idx < 19 ? NODE_1 : (idx < 37 ? NODE_2 : NODE_3));
  });
  const state = buildClusterState(leaderMap);
  const termsByPartition = new Map();
  const servicesByNode = new Map();
  const makeCoord = (nodeId) => buildCoordinatorForNode(state, nodeId, {
    onTransferAccepted: ({partitionId, to}) =>
      setPartitionLeader(state, termsByPartition, servicesByNode, partitionId, to),
    termsByPartition,
  });
  const c1 = makeCoord(NODE_1);
  const c2 = makeCoord(NODE_2);
  const c3 = makeCoord(NODE_3);
  servicesByNode.set(NODE_1, c1.servicesMap);
  servicesByNode.set(NODE_2, c2.servicesMap);
  servicesByNode.set(NODE_3, c3.servicesMap);

  for (let round = 0; round < 12; round += 1) {
    c1.advanceNowBy(1_000);
    c2.advanceNowBy(1_000);
    c3.advanceNowBy(1_000);
    await Promise.all([
      reconcileCoordinatorPartitionLeaderPlacementCure(c1),
      reconcileCoordinatorPartitionLeaderPlacementCure(c2),
      reconcileCoordinatorPartitionLeaderPlacementCure(c3),
    ]);
  }
  t.same(countNonPriorityLeaders(state), {[NODE_1]: 13, [NODE_2]: 13, [NODE_3]: 13});
  t.equal(c3.transfers.length, 0, 'target node-3 never oscillated leadership back out');
  t.end();
});

test('N > RF (5-node RF=3) cluster-uniform anchoring sheds surplus despite differing voter subsets',
  (t) => {
    const allHosts = new Set(['node-1', 'node-2', 'node-3', 'node-4', 'node-5']);
    const sortedIds = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10'];
    // targetMaxPerHost = ceil(10/5) = 2; node-1 leads 3 partitions (p1, p2, p6) with different
    // 3-node voter subsets.
    const settled = [
      {leaderNodeId: 'node-1', partitionId: 'p1'},
      {leaderNodeId: 'node-1', partitionId: 'p2'},
      {leaderNodeId: 'node-1', partitionId: 'p6'},
      {leaderNodeId: 'node-2', partitionId: 'p3'},
      {leaderNodeId: 'node-2', partitionId: 'p4'},
      {leaderNodeId: 'node-3', partitionId: 'p5'},
      {leaderNodeId: 'node-3', partitionId: 'p7'},
      {leaderNodeId: 'node-4', partitionId: 'p8'},
      {leaderNodeId: 'node-4', partitionId: 'p9'},
      {leaderNodeId: 'node-5', partitionId: 'p10'},
    ];
    const voterSubsets = {
      p1: ['node-1', 'node-2', 'node-5'],
      p2: ['node-1', 'node-3', 'node-5'],
      p6: ['node-1', 'node-4', 'node-5'],
    };
    const leaderCountsByHost = countSystemLeadersByHost(settled, 'p1', 'node-1', '_meta-p1');
    const dispositions = {};
    for (const partitionId of ['p1', 'p2', 'p6']) {
      const ownActiveVoterHosts = voterSubsets[partitionId];
      const followers = ownActiveVoterHosts
        .filter((h) => h !== 'node-1')
        .map((nodeId) => ({nodeId, replicaId: `${partitionId}-${nodeId}`}));
      const selection = selectSystemTableHandoffCandidate({
        cohort: {
          ownActiveVoterHosts,
          ownVoterFollowers: followers,
          sortedSystemPartitionIds: sortedIds,
        },
        eligibleHandoffFollowers: followers,
        evidence: {
          eligibleVoterHosts: allHosts,
          nodeId: 'node-1',
          nowMs: NOW_MS,
          partitionId,
          settledPartitions: settled,
        },
        history: null,
        leaderCountsByHost,
        targetMaxPerHost: 2,
      });
      dispositions[partitionId] = selection.disposition;
    }
    const dispatched = Object.values(dispositions)
      .filter((d) => d === SYSTEM_HANDOFF_DISPOSITION.DISPATCH);
    const retained = Object.values(dispositions)
      .filter((d) => d === SYSTEM_HANDOFF_DISPOSITION.RETAINED);
    t.equal(retained.length, 2, 'exactly targetMaxPerHost=2 partitions stay anchored on node-1');
    t.equal(dispatched.length, 1, 'exactly 1 surplus partition sheds cleanly on 5-node RF=3');
    t.end();
  });

test('hasFreshPressureSample rejects null, undefined, empty, and zero timestamps on small clocks',
  (t) => {
    const highLoad = {
      event_loop_delay_ms: 120,
      event_loop_utilization_percent: 98,
      main_thread_cpu_percent: 99,
    };
    t.equal(isNodePressureCongested({...highLoad, telemetry_sampled_at: null}, 1_000), false);
    t.equal(isNodePressureCongested({...highLoad, telemetry_sampled_at: undefined}, 1_000), false);
    t.equal(isNodePressureCongested({...highLoad, telemetry_sampled_at: ''}, 1_000), false);
    t.equal(isNodePressureCongested({...highLoad, telemetry_sampled_at: 0}, 1_000), false);
    t.equal(isNodePressureCongested({...highLoad, telemetry_sampled_at: 900}, 1_000), true);
    t.end();
  });

test('controlled transient-disturbance witness: real native Raft check_quorum stepdown on node-3 ' +
  'triggers cross-node cooldown suppression then clean post-recovery convergence', async (t) => {
  const clock = new VirtualTimeSource({startMs: NOW_MS});
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const leaderMap = new Map(nonPriorityIds.map((id, idx) => [id, NODES[idx % 3]]));
  const node3NativeParts = nonPriorityIds.filter((id) => leaderMap.get(id) === NODE_3).slice(0, 3);
  const blockedNodes = new Set();
  const queue = [];

  const clusters = new Map();
  for (const partitionId of node3NativeParts) {
    const replicaIds = NODES.map((_, idx) => `${partitionId}-r${idx + 1}`);
    const cluster = new PartitionNodeCluster({
      partitionId,
      replicaIds,
      substrateFor: () => ({timeSource: clock}),
      sendFor: (from, address, envelope) => {
        const to = cluster.replicaIdOf(address);
        const fromNode = NODES[replicaIds.indexOf(from)];
        const toNode = NODES[replicaIds.indexOf(to)];
        if (blockedNodes.has(fromNode) || blockedNodes.has(toNode)) {
          return DELIVERED_TO_PEER;
        }
        queue.push({cluster, to, envelope});
        return DELIVERED_TO_PEER;
      },
    });
    clusters.set(partitionId, {cluster, replicaIds});
  }

  const drainQueue = () => {
    for (let rounds = 0; rounds < 200 && queue.length > 0; rounds += 1) {
      const batch = queue.splice(0, queue.length);
      for (const item of batch) {
        turnChainValue(item.cluster.node(item.to).step(item.envelope));
      }
    }
  };
  const advanceAndDrain = (ms, stepMs = 20) => {
    for (let elapsed = 0; elapsed < ms; elapsed += stepMs) {
      clock.advance(stepMs);
      drainQueue();
    }
  };

  try {
    // 1. Start shared tick wheel scheduling on all native ports and elect node-3 as leader.
    for (const {cluster, replicaIds} of clusters.values()) {
      for (const replicaId of replicaIds) {
        cluster.node(replicaId).startScheduling();
      }
      await turnChainValue(cluster.node(replicaIds[2]).campaign());
      drainQueue();
    }
    advanceAndDrain(200);
    for (const [partitionId, {cluster, replicaIds}] of clusters.entries()) {
      t.equal(cluster.node(replicaIds[2]).readStatus().role, RAFT_ROLE.LEADER,
        `${partitionId} starts with node-3 as native Raft leader`);
    }

    // 2. Wire real native Raft ports into coordinator state & baseline-observe 13/13/13.
    const state = buildClusterState(leaderMap);
    const termsByPartition = new Map();
    const servicesByNode = new Map();
    const syncNativeLeadersToState = () => {
      for (const [partitionId, {cluster, replicaIds}] of clusters.entries()) {
        for (let idx = 0; idx < NODES.length; idx += 1) {
          const status = cluster.node(replicaIds[idx]).readStatus();
          if (status.role === RAFT_ROLE.LEADER) {
            const row = state.partitionRows.find((r) => r.partition_id === partitionId);
            if (row && row.leader_node_id !== NODES[idx]) {
              setPartitionLeader(state, termsByPartition, servicesByNode, partitionId, NODES[idx]);
            }
            termsByPartition.set(partitionId, status.term);
          }
        }
      }
    };
    const makeCoord = (nodeId) => buildCoordinatorForNode(state, nodeId, {
      onTransferAccepted: ({partitionId, to}) => {
        const native = clusters.get(partitionId);
        if (native) {
          const fromIdx = NODES.indexOf(nodeId);
          const toIdx = NODES.indexOf(to);
          turnChainValue(
            native.cluster.node(native.replicaIds[fromIdx]).transferLeadership({
              replicaIdentity: native.replicaIds[toIdx],
              successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED,
            }),
          );
          advanceAndDrain(200);
          syncNativeLeadersToState();
          return;
        }
        setPartitionLeader(state, termsByPartition, servicesByNode, partitionId, to);
      },
      startNowMs: clock.now(),
      termsByPartition,
    });
    const c1 = makeCoord(NODE_1);
    const c2 = makeCoord(NODE_2);
    servicesByNode.set(NODE_1, c1.servicesMap);
    servicesByNode.set(NODE_2, c2.servicesMap);
    await reconcileCoordinatorPartitionLeaderPlacementCure(c1);
    await reconcileCoordinatorPartitionLeaderPlacementCure(c2);

    // 3. Inject controlled transient blackout on node-3 -> native check_quorum steps node-3 down
    // and survivors elect new leaders.
    blockedNodes.add(NODE_3);
    advanceAndDrain(2_500);
    syncNativeLeadersToState();
    for (const [partitionId, {cluster, replicaIds}] of clusters.entries()) {
      t.not(cluster.node(replicaIds[2]).readStatus().role, RAFT_ROLE.LEADER,
        `${partitionId} native check_quorum stepped isolated node-3 down`);
    }
    const duringOutage = countNonPriorityLeaders(state);
    t.equal(duringOutage[NODE_3], 10, 'node-3 dropped from 13 to 10 leaders under blackout');

    // 4. Restore link; during 30s host cooldown, coordinators suppress bounce-backs to node-3.
    blockedNodes.clear();
    advanceAndDrain(300);
    for (let elapsed = 0; elapsed < 25_000; elapsed += 5_000) {
      c1.advanceNowBy(5_000);
      c2.advanceNowBy(5_000);
      const r1 = await reconcileCoordinatorPartitionLeaderPlacementCure(c1);
      const r2 = await reconcileCoordinatorPartitionLeaderPlacementCure(c2);
      t.equal(r1.dispatchedCount + r2.dispatchedCount, 0,
        `zero premature bounce-backs during host cooldown at +${elapsed + 5_000}ms`);
    }
    t.equal(c1.transfers.length + c2.transfers.length, 0);

    // 5. After cooldown expires, coordinators transfer cleanly back to 13/13/13 via native Raft!
    c1.advanceNowBy(10_000);
    c2.advanceNowBy(10_000);
    for (let pass = 0; pass < 8; pass += 1) {
      c1.advanceNowBy(1_000);
      c2.advanceNowBy(1_000);
      await reconcileCoordinatorPartitionLeaderPlacementCure(c1);
      await reconcileCoordinatorPartitionLeaderPlacementCure(c2);
    }
    t.same(countNonPriorityLeaders(state), {[NODE_1]: 13, [NODE_2]: 13, [NODE_3]: 13},
      'converged cleanly back to 13/13/13 after recovery and cooldown expiry');
    t.equal(c1.transfers.length + c2.transfers.length, 3,
      'exactly 3 transfers needed to restore balance with zero oscillation');
  } finally {
    for (const {cluster} of clusters.values()) {
      cluster.dispose();
    }
  }
  t.end();
});

test('voter-link buffer, queue, and bulk congestion defer elective spread handoff while ' +
  'leaving mandatory failover unaffected and resuming cleanly once cleared', async (t) => {
  const highWater = TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES;
  const healthyWs = {bufferedAmount: 0};
  const congestedWs = {bufferedAmount: highWater};
  const baseRouter = {
    bulkChannelRegistry: {getStats: () => ({inFlightBytes: 0, pendingRequests: 0})},
    consensusDelivery: {pendingBatches: new Map()},
    getOutboundPressureSummary: () => ({backpressured: false}),
    nodeConnections: new Map([
      [NODE_2, {ackTimeoutStreak: 0, missedPings: 0, state: 'connected', ws: healthyWs}],
      [NODE_3, {ackTimeoutStreak: 0, missedPings: 0, state: 'connected', ws: healthyWs}],
    ]),
    outboundQueues: new Map(),
    serviceResponseWriter: {
      getQueueDepth: () => 0,
      getStats: () => ({totalQueuedBytes: 0}),
      highWaterBytes: highWater,
    },
  };

  // Baseline: healthy router & voter sockets are neither degraded nor congested.
  t.equal(isNodeTransportDegraded(baseRouter, NODE_2, NOW_MS), false);
  t.equal(isPartitionElectiveHandoffTransportCongested(baseRouter, [NODE_2, NODE_3]), false);

  // 1. Peer socket bufferedAmount >= highWater marks peer degraded AND partition congested.
  baseRouter.nodeConnections.get(NODE_3).ws = congestedWs;
  t.equal(isNodeTransportDegraded(baseRouter, NODE_3, NOW_MS), true);
  t.equal(isPartitionElectiveHandoffTransportCongested(baseRouter, [NODE_2, NODE_3]), true);
  baseRouter.nodeConnections.get(NODE_3).ws = healthyWs;

  // 2. ServiceResponseWriter queued frames on a voter socket mark link congested.
  baseRouter.serviceResponseWriter.getQueueDepth = (ws) => (ws === healthyWs ? 1 : 0);
  t.equal(isNodeTransportDegraded(baseRouter, NODE_2, NOW_MS), true);
  t.equal(isPartitionElectiveHandoffTransportCongested(baseRouter, [NODE_2, NODE_3]), true);
  baseRouter.serviceResponseWriter.getQueueDepth = () => 0;

  // 3. Large pending consensus batch on a voter link marks link congested.
  baseRouter.consensusDelivery.pendingBatches.set(NODE_3, {byteLength: highWater});
  t.equal(isPartitionElectiveHandoffTransportCongested(baseRouter, [NODE_2, NODE_3]), true);
  baseRouter.consensusDelivery.pendingBatches.clear();

  // 4. Saturated outboundQueue on a voter marks link congested.
  baseRouter.outboundQueues.set(NODE_3, {
    inFlight: 32, maxConcurrent: 32, maxPending: 64, pending: [{}],
  });
  t.equal(isPartitionElectiveHandoffTransportCongested(baseRouter, [NODE_2, NODE_3]), true);
  baseRouter.outboundQueues.clear();

  // 5. Active bulkChannelRegistry transfer defers elective spread even with empty sockets.
  baseRouter.bulkChannelRegistry = {
    getStats: () => ({inFlightBytes: 512 * 1024, pendingRequests: 1}),
  };
  t.equal(isPartitionElectiveHandoffTransportCongested(baseRouter, [NODE_2, NODE_3]), true);
  baseRouter.bulkChannelRegistry = {getStats: () => ({inFlightBytes: 0, pendingRequests: 0})};

  // 6. Router-wide outbound backpressure defers elective spread.
  baseRouter.getOutboundPressureSummary = () => ({backpressured: true});
  t.equal(isPartitionElectiveHandoffTransportCongested(baseRouter, [NODE_2, NODE_3]), true);
  baseRouter.getOutboundPressureSummary = () => ({backpressured: false});

  // 7. Revalidation aborts an elective transfer if congestion appears right before admission.
  const nonPriorityIds = sortedNonPrioritySystemPartitionIds();
  const leaderMap = new Map(
    nonPriorityIds.map((id, idx) => [id, idx < 15 ? NODE_1 : (idx < 25 ? NODE_2 : NODE_3)]),
  );
  const state = buildClusterState(leaderMap);
  const coordN1 = buildCoordinatorForNode(state, NODE_1, {
    nodeConnections: baseRouter.nodeConnections,
  });
  coordN1.messageRouter = baseRouter;
  const originals = new Map();
  let abortedByRevalidation = false;
  for (const [replicaId, svc] of coordN1.servicesMap.entries()) {
    const origTransfer = svc.requestLeadershipTransfer.bind(svc);
    originals.set(replicaId, origTransfer);
    svc.requestLeadershipTransfer = (request, admitExecution) => {
      // Inject voter-link buffer congestion right at transfer admission time.
      baseRouter.nodeConnections.get(NODE_3).ws = congestedWs;
      const admitted = admitExecution();
      if (!admitted) abortedByRevalidation = true;
      return origTransfer(request, () => admitted);
    };
  }
  await reconcileCoordinatorPartitionLeaderPlacementCure(coordN1); // pass 1: census
  await reconcileCoordinatorPartitionLeaderPlacementCure(coordN1); // pass 2: dispatch -> revalidation abort
  t.equal(abortedByRevalidation, true, 'revalidation aborts elective handoff when congestion starts');
  t.equal(coordN1.transfers.length, 0, 'zero elective transfers executed while congested');

  // Confirm mandatory failover (native Raft election) is completely unaffected by congestion.
  const clock = new VirtualTimeSource({startMs: NOW_MS});
  const failoverQueue = [];
  const failoverCluster = new PartitionNodeCluster({
    partitionId: 'failover-p1',
    replicaIds: ['failover-p1-r1', 'failover-p1-r2', 'failover-p1-r3'],
    substrateFor: () => ({timeSource: clock}),
    sendFor: (_from, address, envelope) => {
      const to = failoverCluster.replicaIdOf(address);
      if (to === 'failover-p1-r1') return DELIVERED_TO_PEER;
      failoverQueue.push({to, envelope});
      return DELIVERED_TO_PEER;
    },
  });
  try {
    // Even while elective spread reports TRANSPORT_CONGESTED, mandatory Raft election proceeds.
    t.equal(isPartitionElectiveHandoffTransportCongested(baseRouter, [NODE_2, NODE_3]), true);
    for (const replicaId of ['failover-p1-r1', 'failover-p1-r2', 'failover-p1-r3']) {
      failoverCluster.node(replicaId).startScheduling();
    }
    await turnChainValue(failoverCluster.node('failover-p1-r2').campaign());
    for (let elapsed = 0; elapsed < 200; elapsed += 20) {
      clock.advance(20);
      for (let round = 0; round < 20 && failoverQueue.length > 0; round += 1) {
        const batch = failoverQueue.splice(0, failoverQueue.length);
        for (const item of batch) {
          turnChainValue(failoverCluster.node(item.to).step(item.envelope));
        }
      }
    }
    t.equal(
      failoverCluster.node('failover-p1-r2').readStatus().role,
      RAFT_ROLE.LEADER,
      'mandatory failover election succeeds regardless of elective congestion gate',
    );
  } finally {
    failoverCluster.dispose();
  }

  // Clear congestion & verify elective spread resumes cleanly.
  baseRouter.nodeConnections.get(NODE_3).ws = healthyWs;
  for (const [replicaId, origTransfer] of originals.entries()) {
    coordN1.servicesMap.get(replicaId).requestLeadershipTransfer = origTransfer;
  }
  coordN1.advanceNowBy(LEADER_PLACEMENT_STABILITY_CONFIG.PENDING_HANDOFF_RESERVATION_MS + 100);
  const resumed = await reconcileCoordinatorPartitionLeaderPlacementCure(coordN1);
  t.ok(resumed.dispatchedCount > 0, 'elective spread resumes once voter-link congestion clears');
  t.end();
});
