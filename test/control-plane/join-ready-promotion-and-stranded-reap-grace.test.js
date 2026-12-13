import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {NodeJoiningService} from '../../src/bootstrap/node-joining-service.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  NODE_STATE,
  SERVICE_STATUS,
  STATE,
  TABLES,
} from '../../src/constants/index.js';
import {HeartbeatService} from '../../src/control-plane/heartbeat-service.js';
import {LeaseService} from '../../src/control-plane/lease-service.js';
import {
  NODE_LIFECYCLE_PUBLICATION_OUTCOME,
} from '../../src/control-plane/node-lifecycle-publication.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {NodeService} from '../../src/node/node-service.js';
import {LOCAL_MACHINE_HOST_ID} from '../test-helpers/declared-node-host.js';
import {createMockControlPlaneSystemTableGateway} from './test-helpers.js';

const NOW = 2_000_000;
const READY_LEASE_MS = 15_000;

let originalGetInstance = null;

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  NodeService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'test-node'},
    controlPlane: {readyLeaseMs: READY_LEASE_MS},
    logging: {level: 'error'},
  });
  LoggingService.getInstance().initialize({level: 'error'});
  originalGetInstance = NodeService.getInstance;
});

afterEach(() => {
  if (originalGetInstance) {
    NodeService.getInstance = originalGetInstance;
    originalGetInstance = null;
  }
});

test('Witness A (Bug #1): NodeJoiningService.signalReadyForReplicas promotes JOINING ' +
  'node to ACTIVE/READY even while isNodeLifecycleReady() is still false, and rejects ' +
  'fail-closed if READY promotion is withheld', async () => {
  const nodeId = 'a1e97e62';
  const bootIncarnation = 2;
  const rowsByTable = new Map([
    [TABLES.NODES, new Map([
      [nodeId, {
        node_id: nodeId,
        node_address: 'ws://127.0.0.1:19101',
        host_id: LOCAL_MACHINE_HOST_ID,
        boot_incarnation: bootIncarnation,
        status: NODE_STATE.JOINING,
        connection_state: STATE.CONNECTED,
        ready_lease_expires_at: null,
        last_heartbeat: NOW - 1_000,
        created_at: NOW - 5_000,
        updated_at: NOW - 1_000,
      }],
    ])],
    [TABLES.NODE_ENDPOINTS, new Map()],
  ]);
  const systemTableCache = {
    get(tableName, key) {
      return rowsByTable.get(tableName)?.get(key) || null;
    },
    set(tableName, key, value) {
      if (!rowsByTable.has(tableName)) rowsByTable.set(tableName, new Map());
      rowsByTable.get(tableName).set(key, {...value});
    },
    getAll(tableName) {
      return [...(rowsByTable.get(tableName)?.values() || [])];
    },
  };
  const publishedRequests = [];
  const gateway = createMockControlPlaneSystemTableGateway({
    updateSystemTableRow: async () => ({success: true, partitionResult: {affectedRows: 1}}),
    insertSystemTableRow: async () => ({success: true, partitionResult: {affectedRows: 1}}),
  });
  const nodeLifecyclePublication = {
    publish: async (request) => {
      publishedRequests.push(request);
      const promoted = request.state === STATE.READY;
      const nextRow = {
        ...systemTableCache.get(TABLES.NODES, nodeId),
        status: promoted ? SERVICE_STATUS.ACTIVE : NODE_STATE.JOINING,
        connection_state: request.state,
        ready_lease_expires_at: promoted ? NOW + READY_LEASE_MS : null,
        last_heartbeat: request.heartbeatAt,
        updated_at: request.heartbeatAt,
      };
      systemTableCache.set(TABLES.NODES, nodeId, nextRow);
      return {
        outcome: NODE_LIFECYCLE_PUBLICATION_OUTCOME.APPLIED,
        row: nextRow,
      };
    },
  };

  const heartbeatService = new HeartbeatService({
    nodeId,
    nodeAddress: 'ws://127.0.0.1:19101',
    bootIncarnation,
    systemTableCache,
    controlPlaneSystemTableGateway: gateway,
    nodeLifecyclePublication,
    isNodeLifecycleReady: () => false,
    readyLeaseMs: READY_LEASE_MS,
    now: () => NOW,
  });

  const service = new NodeJoiningService({
    hostId: LOCAL_MACHINE_HOST_ID,
    bootIncarnation,
    nodeId,
    nodeAddress: 'ws://127.0.0.1:19101',
    seedNodeAddress: 'http://127.0.0.1:18080',
    config: {
      readySignalMaxAttempts: 2,
      readySignalRetryDelayMs: 1,
      readySignalRetryBackoffMultiplier: 1,
    },
    sleep: async () => {},
  });
  service.cdcSubscriptionsActive = true;
  service.systemTableCache = systemTableCache;
  service.heartbeatService = heartbeatService;
  service.messageRouter = {
    getQueryDataPlaneTransportReadiness: () => ({ready: true, state: 'ready'}),
  };
  NodeService.getInstance = () => ({
    getNodeStats: async () => ({
      cpu: {count: 4},
      memory: {totalBytes: 1024 * 1024 * 1024, usagePercent: 20},
      diskGb: 100,
      diskUsagePercent: 30,
    }),
  });

  await service.signalReadyForReplicas();

  assert.equal(publishedRequests.length, 1, 'A1: must publish exactly one READY heartbeat');
  assert.equal(
    publishedRequests[0].state,
    STATE.READY,
    'A1: join ready signal must publish connection_state=ready (not withheld connected)',
  );
  assert.equal(
    publishedRequests[0].telemetry?.status,
    SERVICE_STATUS.ACTIVE,
    'A1: join ready signal must publish status=active (not withheld joining)',
  );
  const finalRow = systemTableCache.get(TABLES.NODES, nodeId);
  assert.equal(finalRow.status, SERVICE_STATUS.ACTIVE, 'A1: cached NODES row must be active');
  assert.equal(finalRow.connection_state, STATE.READY, 'A1: cached NODES row must be ready');

  // A2: fail-closed contract if sendHeartbeat ever leaves the cached row in JOINING/CONNECTED
  systemTableCache.set(TABLES.NODES, nodeId, {
    ...finalRow,
    status: NODE_STATE.JOINING,
    connection_state: STATE.CONNECTED,
    ready_lease_expires_at: null,
  });
  service.heartbeatService = {
    sendHeartbeat: async () => {},
  };
  await assert.rejects(
    () => service.signalReadyForReplicas(),
    /READY/i,
    'A2: signalReadyForReplicas must reject fail-closed if row remains JOINING/CONNECTED',
  );
});

test('Witness B (Bug #2): LeaseService.reapStrandedJoiningRows respects readyLeaseMs ' +
  'activity grace before reaping disconnected JOINING rows', async () => {
  const liveBlipNode = {
    node_id: 'a1e97e62',
    node_address: 'ws://127.0.0.1:19101',
    boot_incarnation: 2,
    status: NODE_STATE.JOINING,
    connection_state: STATE.CONNECTED,
    ready_lease_expires_at: null,
    last_heartbeat: NOW - 10_000,
    updated_at: NOW - 10_000,
    created_at: NOW - 30_000,
  };
  const expiredJoiningNode = {
    node_id: 'node-expired-joining',
    node_address: 'ws://127.0.0.1:19102',
    boot_incarnation: 1,
    status: NODE_STATE.JOINING,
    connection_state: STATE.DISCONNECTED,
    ready_lease_expires_at: null,
    last_heartbeat: NOW - 20_000,
    updated_at: NOW - 20_000,
    created_at: NOW - 60_000,
  };
  const missingTimestampNode = {
    node_id: 'node-missing-ts',
    node_address: 'ws://127.0.0.1:19103',
    boot_incarnation: 1,
    status: NODE_STATE.JOINING,
    connection_state: STATE.DISCONNECTED,
    ready_lease_expires_at: null,
    last_heartbeat: null,
    updated_at: null,
    created_at: null,
  };

  const rows = [liveBlipNode, expiredJoiningNode, missingTimestampNode];
  const updates = [];
  const gateway = createMockControlPlaneSystemTableGateway({
    readAuthoritativeRows: async () => ({success: true, rows}),
    updateSystemTableRow: async (tableName, whereClause, data) => {
      updates.push({tableName, whereClause, data});
      return {success: true, partitionResult: {affectedRows: 1}};
    },
  });
  const leaseService = new LeaseService({
    nodeId: 'leader-node',
    nodeLeaseOwner: {
      disconnectNodeDueToLeaseExpiry: async () => ({
        success: true,
        partitionResult: {affectedRows: 0},
      }),
    },
    systemTableCache: {getAll: () => rows},
    controlPlaneSystemTableGateway: gateway,
    messageGroupServices: [{isLeaderReplica: () => true}],
    messageRouter: {getConnectionState: () => STATE.DISCONNECTED},
    now: () => NOW,
  });
  leaseService.initialize();

  const reaped = await leaseService.reapStrandedJoiningRows(rows, NOW);

  assert.equal(
    reaped.includes(liveBlipNode.node_id),
    false,
    'B1: 10s-old disconnected JOINING row (< readyLeaseMs=15s) must NOT be reaped during a socket blip',
  );
  assert.equal(
    updates.some((u) =>
      u.tableName === TABLES.NODES && u.whereClause.node_id === liveBlipNode.node_id),
    false,
    'B1: zero STOPPED mutations may target the within-grace JOINING row',
  );
  assert.equal(
    reaped.includes(expiredJoiningNode.node_id),
    true,
    'B2: 20s-old disconnected JOINING row (>= readyLeaseMs=15s) MUST be reaped to STOPPED',
  );
  assert.equal(
    reaped.includes(missingTimestampNode.node_id),
    true,
    'B3: disconnected JOINING row with missing activity timestamps MUST still be reaped',
  );
});
