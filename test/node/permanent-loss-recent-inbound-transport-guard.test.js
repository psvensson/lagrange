/**
 * Measured witness for Bug 1 (live-router recent inbound transport evidence):
 *
 * When `nodes-p1` is CUTOVER_PAUSED so NODES lease renewals lag behind
 * `readyLeaseMs`, a brief 1.1s slow-peer socket reset must NEVER cause
 * `planAutonomousPermanentLossRecovery` to falsely retire a live peer (or
 * `LeaseService.sweepExpiredLeases` to mark it DISCONNECTED) 300ms after
 * `MessageRouter` observed an authenticated inbound frame from that peer.
 *
 * Negative controls ensure zero weakened crash detection:
 * - Graceful STOPPED / FAILED / DISCONNECTED+null row is STILL immediately
 *   eligible even if `lastInboundAt` was 10ms ago.
 * - Silent SIGKILL'd node (`nowMs - lastInboundAt >= readyLeaseMs`) is STILL
 *   eligible for permanent-loss recovery and lease-expiry disconnect.
 * - Never-connected node (`lastInboundAt === null`) is STILL eligible.
 */
import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {createLoopbackTransport} from '../partition/partition-service-test-support.js';
import {getSchemaByTableName} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {
  COLUMN,
  NODE_STATE,
  STATE,
  TABLES,
} from '../../src/constants/index.js';
import {CONNECTION_STATE as ConnectionState} from
  '../../src/constants/transport.js';
import {LeaseService} from '../../src/control-plane/lease-service.js';
import {NodeReadyLeaseAuthority} from
  '../../src/control-plane/node-ready-lease-authority.js';
import {
  MessageRouter,
  RouterMessageType,
} from '../../src/transport/message-router.js';
import {
  deriveCanonicalPeerIdString,
  recordPartitionMemberBinding,
} from '../../src/partition/partition-membership-recovery.js';
import {planAutonomousPermanentLossRecovery} from
  '../../src/node/replica-handler-membership-recovery-decision.js';

const NOW = 1_700_000_000_000;
const LEADER_NODE = 'node-leader';
const SEED_NODE = 'node-seed';
const PEER_3 = 'node-peer-3';
const SPARE_NODE = 'node-spare-4';
const PARTITION_ID = 'nodes-p1';
const BUDGET_MS = 12_000;

function initEnv() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
}

function makeNodeRow(nodeId, overrides = {}) {
  return {
    [COLUMN.NODE_ID]: nodeId,
    [COLUMN.NODE_ADDRESS]: `${nodeId}:8080`,
    [COLUMN.STATUS]: NODE_STATE.ACTIVE,
    [COLUMN.CONNECTION_STATE]: STATE.READY,
    [COLUMN.BOOT_INCARNATION]: 1,
    [COLUMN.LAST_HEARTBEAT]: NOW - 54_000,
    [COLUMN.READY_LEASE_EXPIRES_AT]: NOW - 39_000,
    [COLUMN.CREATED_AT]: NOW - 120_000,
    [COLUMN.UPDATED_AT]: NOW - 54_000,
    ...overrides,
  };
}

async function createThreeVoterLeaderGroup(t, {
  seedNodeRow,
  connectionStates,
  inboundActivityAt,
  nowMs = NOW,
}) {
  const members = [
    [`${PARTITION_ID}-${LEADER_NODE}`, LEADER_NODE],
    [`${PARTITION_ID}-${SEED_NODE}`, SEED_NODE],
    [`${PARTITION_ID}-${PEER_3}`, PEER_3],
  ];
  const transport = createLoopbackTransport();
  const group = await formAdmittedGroup({
    partitionId: PARTITION_ID,
    members,
    tempPrefix: 'recent-inbound-loss-',
    budgetMs: BUDGET_MS,
    transport,
    serviceOptions: {
      tableId: TABLES.NODES,
      tableName: TABLES.NODES,
      schema: getSchemaByTableName(TABLES.NODES),
    },
  });
  t.after(async () => {
    await group.dispose();
  });

  const leader = group.services[0];
  for (const [replicaId, nodeId] of members) {
    recordPartitionMemberBinding(leader.db, {
      peerId: deriveCanonicalPeerIdString(replicaId),
      replicaId,
      nodeId,
      nodeBootIncarnation: 1,
      replicaCreatedAt: 1000,
    });
  }

  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.NODES, 'INSERT', makeNodeRow(LEADER_NODE, {
    [COLUMN.READY_LEASE_EXPIRES_AT]: nowMs + 15_000,
    [COLUMN.LAST_HEARTBEAT]: nowMs,
  }));
  cache.applySystemTableChange(TABLES.NODES, 'INSERT', seedNodeRow);
  cache.applySystemTableChange(TABLES.NODES, 'INSERT', makeNodeRow(PEER_3, {
    [COLUMN.READY_LEASE_EXPIRES_AT]: nowMs + 15_000,
    [COLUMN.LAST_HEARTBEAT]: nowMs,
  }));
  cache.applySystemTableChange(TABLES.NODES, 'INSERT', makeNodeRow(SPARE_NODE, {
    [COLUMN.READY_LEASE_EXPIRES_AT]: nowMs + 15_000,
    [COLUMN.LAST_HEARTBEAT]: nowMs,
  }));

  const messageRouter = {
    getConnectionState(nodeId) {
      return connectionStates[nodeId] ?? ConnectionState.DISCONNECTED;
    },
    getNodeInboundActivityAt(nodeId) {
      return inboundActivityAt[nodeId] ?? null;
    },
  };
  const handler = {
    nodeId: LEADER_NODE,
    timeSource: {now: () => nowMs},
    systemTableCache: cache,
    messageRouter,
    logger: {debug() {}, info() {}, warn() {}, error() {}},
  };
  return {leader, handler, messageRouter, cache};
}

function createLeaseServiceForWitness({nodeRow, connectionStates, inboundActivityAt, nowMs = NOW}) {
  const disconnectedNodeIds = [];
  const service = new LeaseService({
    nodeId: LEADER_NODE,
    now: () => nowMs,
    nodeLeaseOwner: {
      disconnectNodeDueToLeaseExpiry: async (node) => {
        disconnectedNodeIds.push(node.node_id);
        return {success: true, partitionResult: {affectedRows: 1}};
      },
    },
    systemTableCache: {getAll: () => []},
    controlPlaneSystemTableGateway: {
      async readRows() {
        return {success: true, rows: [nodeRow]};
      },
    },
    messageGroupServices: new Set([{isLeaderReplica: () => true}]),
    messageRouter: {
      getConnectionState(nodeId) {
        return connectionStates[nodeId] ?? ConnectionState.DISCONNECTED;
      },
      getNodeInboundActivityAt(nodeId) {
        return inboundActivityAt[nodeId] ?? null;
      },
    },
  });
  service.initialize();
  return {service, disconnectedNodeIds};
}

describe('permanent-loss and lease-sweep recent inbound transport guard', () => {
  it('MessageRouter preserves per-peer nodeInboundActivityAt across socket close / reset', () => {
    initEnv();
    let currentTime = NOW;
    const router = new MessageRouter({
      nodeId: LEADER_NODE,
      nodeAddress: '127.0.0.1:8080',
      bootIncarnation: 1,
      timeSource: {
        now: () => currentTime,
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (id) => clearTimeout(id),
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (id) => clearInterval(id),
      },
    });
    const fakeWs = {
      readyState: 1,
      send() {},
      close() {},
      terminate() {},
      removeAllListeners() {},
    };
    const conn = {
      connectionId: 'conn-seed-1',
      nodeId: SEED_NODE,
      nodeAddress: '127.0.0.1:8081',
      ws: fakeWs,
      state: ConnectionState.CONNECTED,
      isIncoming: false,
      reconnectAttempts: 0,
      pendingQueue: [],
    };
    router.nodeConnections.set(SEED_NODE, conn);

    router.handleMessage(
      SEED_NODE,
      fakeWs,
      Buffer.from(JSON.stringify({type: RouterMessageType.PONG, pingId: 'p1'})),
    );
    assert.equal(router.getNodeInboundActivityAt(SEED_NODE), NOW);

    // 33ms later the slow socket resets/closes; connection leaves CONNECTED
    currentTime = NOW + 33;
    router.handleConnectionClose(SEED_NODE, conn.connectionId, fakeWs);
    assert.notEqual(router.getConnectionState(SEED_NODE), ConnectionState.CONNECTED);
    assert.equal(router.getNodeInboundActivityAt(SEED_NODE), NOW);
    router.shutdown();
  });

  it('Positive: live peer in 1.1s slow-socket reset (lastInboundAt=304ms ago < readyLeaseMs) ' +
    'with paused-nodes-p1 expired lease is NOT retired and NOT lease-disconnected', async (t) => {
    initEnv();
    const seedRow = makeNodeRow(SEED_NODE);
    const connectionStates = {
      [LEADER_NODE]: ConnectionState.CONNECTED,
      [SEED_NODE]: ConnectionState.RECONNECTING,
      [PEER_3]: ConnectionState.CONNECTED,
      [SPARE_NODE]: ConnectionState.CONNECTED,
    };
    const inboundActivityAt = {
      [SEED_NODE]: NOW - 304,
      [PEER_3]: NOW - 5,
      [SPARE_NODE]: NOW - 5,
    };
    const {leader, handler} = await createThreeVoterLeaderGroup(t, {
      seedNodeRow: seedRow,
      connectionStates,
      inboundActivityAt,
    });

    const decision = await planAutonomousPermanentLossRecovery(handler, leader);
    assert.equal(decision.plan, null);
    assert.equal(decision.pendingExpiry, true);

    const {service, disconnectedNodeIds} = createLeaseServiceForWitness({
      nodeRow: seedRow,
      connectionStates,
      inboundActivityAt,
    });
    try {
      const expiredIds = await service.sweepExpiredLeases();
      assert.deepEqual(disconnectedNodeIds, []);
      assert.deepEqual(expiredIds, []);
    } finally {
      service.stop();
    }
  });

  it('Negative 1: graceful STOPPED / FAILED / DISCONNECTED+null row is STILL ' +
    'immediately eligible for permanent-loss recovery even if lastInboundAt was 10ms ago', async (t) => {
    initEnv();
    const committedLossVariants = [
      makeNodeRow(SEED_NODE, {[COLUMN.STATUS]: NODE_STATE.STOPPED}),
      makeNodeRow(SEED_NODE, {[COLUMN.STATUS]: NODE_STATE.FAILED}),
      makeNodeRow(SEED_NODE, {
        [COLUMN.CONNECTION_STATE]: STATE.DISCONNECTED,
        [COLUMN.READY_LEASE_EXPIRES_AT]: null,
      }),
    ];
    for (const seedRow of committedLossVariants) {
      const {leader, handler} = await createThreeVoterLeaderGroup(t, {
        seedNodeRow: seedRow,
        connectionStates: {
          [LEADER_NODE]: ConnectionState.CONNECTED,
          [SEED_NODE]: ConnectionState.DISCONNECTED,
          [PEER_3]: ConnectionState.CONNECTED,
          [SPARE_NODE]: ConnectionState.CONNECTED,
        },
        inboundActivityAt: {[SEED_NODE]: NOW - 10},
      });
      const decision = await planAutonomousPermanentLossRecovery(handler, leader);
      assert.ok(decision.plan !== null);
      assert.equal(decision.plan.sourceNodeId, SEED_NODE);
      assert.equal(decision.pendingExpiry, false);
    }
  });

  it('Negative 2: silent SIGKILLd peer (nowMs - lastInboundAt >= readyLeaseMs) ' +
    'is STILL eligible for permanent-loss recovery and lease-expiry disconnect', async (t) => {
    initEnv();
    const readyLeaseMs = NodeReadyLeaseAuthority.fromConfiguration().readyLeaseMs;
    const seedRow = makeNodeRow(SEED_NODE);
    const connectionStates = {
      [LEADER_NODE]: ConnectionState.CONNECTED,
      [SEED_NODE]: ConnectionState.DISCONNECTED,
      [PEER_3]: ConnectionState.CONNECTED,
      [SPARE_NODE]: ConnectionState.CONNECTED,
    };
    const inboundActivityAt = {[SEED_NODE]: NOW - readyLeaseMs};

    const {leader, handler} = await createThreeVoterLeaderGroup(t, {
      seedNodeRow: seedRow,
      connectionStates,
      inboundActivityAt,
    });
    const decision = await planAutonomousPermanentLossRecovery(handler, leader);
    assert.ok(decision.plan !== null);
    assert.equal(decision.plan.sourceNodeId, SEED_NODE);
    assert.equal(decision.pendingExpiry, false);

    const {service, disconnectedNodeIds} = createLeaseServiceForWitness({
      nodeRow: seedRow,
      connectionStates,
      inboundActivityAt,
    });
    try {
      const expiredIds = await service.sweepExpiredLeases();
      assert.deepEqual(disconnectedNodeIds, [SEED_NODE]);
      assert.deepEqual(expiredIds, [SEED_NODE]);
    } finally {
      service.stop();
    }
  });

  it('Negative 3: never-connected peer (lastInboundAt === null) with expired lease ' +
    'is STILL eligible for permanent-loss recovery and lease-expiry disconnect', async (t) => {
    initEnv();
    const seedRow = makeNodeRow(SEED_NODE);
    const connectionStates = {
      [LEADER_NODE]: ConnectionState.CONNECTED,
      [SEED_NODE]: ConnectionState.DISCONNECTED,
      [PEER_3]: ConnectionState.CONNECTED,
      [SPARE_NODE]: ConnectionState.CONNECTED,
    };
    const inboundActivityAt = {[SEED_NODE]: null};

    const {leader, handler} = await createThreeVoterLeaderGroup(t, {
      seedNodeRow: seedRow,
      connectionStates,
      inboundActivityAt,
    });
    const decision = await planAutonomousPermanentLossRecovery(handler, leader);
    assert.ok(decision.plan !== null);
    assert.equal(decision.plan.sourceNodeId, SEED_NODE);

    const {service, disconnectedNodeIds} = createLeaseServiceForWitness({
      nodeRow: seedRow,
      connectionStates,
      inboundActivityAt,
    });
    try {
      const expiredIds = await service.sweepExpiredLeases();
      assert.deepEqual(disconnectedNodeIds, [SEED_NODE]);
      assert.deepEqual(expiredIds, [SEED_NODE]);
    } finally {
      service.stop();
    }
  });
});
