import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';

import {AddressManager} from '../../src/address/address-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CDC_OPERATION} from '../../src/constants/cdc.js';
import {
  ENDPOINT_STATUS,
  TABLES,
  TRANSPORT_TYPE,
} from '../../src/constants/index.js';
import {
  armSnapshotOfferRouting,
  attachSnapshotCatchupDispatcher,
} from '../../src/bootstrap/shared/snapshot-catchup-wiring.js';
import {
  bulkConnectionTransferSocket,
} from '../../src/raft/bulk-connection-transfer-socket.js';
import {
  RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME,
  RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME,
  RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID,
  buildSnapshotCatchupDecision,
} from '../../src/raft/snapshot-catchup-constants.js';
import {
  dispatchSnapshotCatchup,
  listInFlightGenerationIndexes,
} from '../../src/raft/snapshot-catchup.js';
import {
  RAFT_SNAPSHOT_OFFER_ROUTE_OUTCOME,
  armSnapshotOfferRouter,
} from '../../src/raft/snapshot-offer-router.js';
import {
  hasInProcessCheckpointPins,
} from '../../src/raft/snapshot-retention.js';
import {
  RAFT_SNAPSHOT_TRANSFER_ABORT_REASON,
  RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND,
  RAFT_SNAPSHOT_TRANSFER_OUTCOME,
} from '../../src/raft/snapshot-transfer-constants.js';
import {
  receiveSnapshotTransfer,
} from '../../src/raft/snapshot-transfer.js';
import {
  createBulkTransferChannelRegistry,
} from '../../src/transport/bulk-transfer-channel.js';
import {
  createInProcWebSocketPair,
} from '../../src/transport/inproc-transport.js';
import {
  ROUTER_IDENTIFY_CHANNEL,
  ROUTER_MESSAGE_TYPE,
  TRANSPORT_EVENT,
} from '../../src/constants/transport.js';
import {
  createSealedSourceGeneration,
  seedEstablishedFollowerReceiver,
} from './snapshot-catchup-fixture.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

const NODE_A = 'node-a';
const NODE_B = 'node-b';
const ADDR_A = 'ws://node-a:7101';
const ADDR_B = 'ws://node-b:7102';
const TABLE = 'bulk_lifecycle_rows';
const PART_AB_1 = 'bulk_lifecycle_rows-p1';
const PART_AB_2 = 'bulk_lifecycle_rows-p2';
const PART_BA_3 = 'bulk_lifecycle_rows-p3';
const TERM = 5;
const ENTRY_COUNT = 3;
const FAST_HANDSHAKE_TIMEOUT_MS = 120;
const WITNESS_BOUND_MS = 1500;

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: NODE_A},
    logging: {level: 'error'},
  });
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
});

function withTimeout(promise, label, ms = WITNESS_BOUND_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Witness timed out after ${ms}ms: ${label}`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function buildIdentity(partitionId) {
  return Object.freeze({
    clusterId: RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID,
    raftGroupId: partitionId,
    entity: Object.freeze({kind: 'partition', id: TABLE}),
    membershipEpoch: 0,
  });
}

function createEndpointCache() {
  const cache = new SystemTableCache();
  for (const [nodeId, address] of [[NODE_A, ADDR_A], [NODE_B, ADDR_B]]) {
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATION.INSERT, {
      node_id: nodeId,
      boot_incarnation: TEST_BOOT_INCARNATION,
      status: 'active',
    });
    cache.applySystemTableChange(TABLES.NODE_ENDPOINTS, CDC_OPERATION.INSERT, {
      endpoint_id: `ep-${nodeId}`,
      node_id: nodeId,
      boot_incarnation: TEST_BOOT_INCARNATION,
      transport_type: TRANSPORT_TYPE.WEBSOCKET,
      address,
      status: ENDPOINT_STATUS.ACTIVE,
      priority: 1,
    });
  }
  return cache;
}

// Bridge two BulkTransferChannelRegistry instances with the exact production
// IDENTIFY-bulk handshake over in-process WebSocket pairs.
function createInProcBulkNetwork() {
  const registriesByAddress = new Map();
  const dialCounts = new Map();

  function createWebSocketFor(localNodeId) {
    return (address) => {
      dialCounts.set(address, (dialCounts.get(address) || 0) + 1);
      const targetRegistry = registriesByAddress.get(address);
      if (!targetRegistry) {
        throw new Error(`No peer registry listening at ${address}`);
      }
      const pair = createInProcWebSocketPair();
      // The peer's inbound IDENTIFY fork consumes the first IDENTIFY frame
      // and adopts the socket into targetRegistry before any OFFER arrives.
      const onFirstFrame = (raw) => {
        pair.b.removeListener(TRANSPORT_EVENT.MESSAGE, onFirstFrame);
        const frame = JSON.parse(String(raw));
        if (
          frame.type === ROUTER_MESSAGE_TYPE.IDENTIFY &&
          frame.channel === ROUTER_IDENTIFY_CHANNEL.BULK
        ) {
          targetRegistry.adoptIncomingSocket({
            nodeId: frame.nodeId || localNodeId,
            ws: pair.b,
          });
        }
      };
      pair.b.on(TRANSPORT_EVENT.MESSAGE, onFirstFrame);
      return pair.a;
    };
  }

  const registryA = createBulkTransferChannelRegistry({
    nodeId: NODE_A,
    createWebSocket: createWebSocketFor(NODE_A),
  });
  const registryB = createBulkTransferChannelRegistry({
    nodeId: NODE_B,
    createWebSocket: createWebSocketFor(NODE_B),
  });
  registriesByAddress.set(ADDR_A, registryA);
  registriesByAddress.set(ADDR_B, registryB);

  return {registryA, registryB, dialCounts};
}

function createMinimalReplicaHandler(nodeId) {
  const localServices = new Map();
  const localReplicas = new Map();
  return {
    nodeId,
    shuttingDown: false,
    localServices,
    localReplicas,
    getTrackedService(replicaId) {
      return localServices.get(replicaId) || null;
    },
    getLocalReplica(replicaId) {
      return localReplicas.get(replicaId) || null;
    },
    hasInProgressReplicaRemoval() {
      return false;
    },
    async requireActiveReplicaStorageAdmission() {},
    async fenceFailedReplicaCreateRuntime(_rid, _pid, service) {
      await service?.shutdown?.();
    },
    async createPartitionService(serviceOptions) {
      const replacement = {
        ...serviceOptions,
        isShutdown: false,
        async shutdown() {
          this.isShutdown = true;
        },
      };
      serviceOptions.onPartitionConstructed?.(replacement, () => {});
      return replacement;
    },
    replaceLocalReplicaService(replicaId, replacement) {
      localServices.set(replicaId, replacement);
      localReplicas.set(replicaId, {
        replicaId,
        partitionId: replacement.partitionId,
        tableName: replacement.tableName,
        status: 'active',
        service: replacement,
      });
    },
    register(service) {
      localServices.set(service.replicaId, service);
      localReplicas.set(service.replicaId, {
        replicaId: service.replicaId,
        partitionId: service.partitionId,
        tableName: service.tableName,
        status: 'active',
        service,
      });
    },
  };
}

async function seedLeaderAndFollowerPair(workDir, partitionId, leaderNode, followerNode) {
  const leaderReplicaId = `${partitionId}-r1`;
  const followerReplicaId = `${partitionId}-r2`;
  const leaderDir = path.join(workDir, leaderNode, partitionId);
  const followerDir = path.join(workDir, followerNode, partitionId);
  fs.mkdirSync(leaderDir, {recursive: true});
  fs.mkdirSync(followerDir, {recursive: true});
  const checkpointsRoot = path.join(leaderDir, 'checkpoints', 'source');
  const generation = await createSealedSourceGeneration({
    workDir: leaderDir,
    checkpointsRoot,
    partitionId,
    stateTable: TABLE,
    term: TERM,
    identity: buildIdentity(partitionId),
    entryCount: ENTRY_COUNT,
    followerReplicaId,
  });
  const followerDbPath = path.join(followerDir, `${followerReplicaId}.db`);
  seedEstablishedFollowerReceiver({
    replicaDbPath: followerDbPath,
    partitionId,
    replicaId: followerReplicaId,
    term: 1,
  });
  return {
    leaderService: {
      partitionId,
      tableId: TABLE,
      tableName: TABLE,
      replicaId: leaderReplicaId,
      nodeId: leaderNode,
      dbPath: generation.sourceDbPath,
      db: null,
      isShutdown: false,
      async shutdown() {
        this.isShutdown = true;
      },
    },
    followerService: {
      partitionId,
      tableId: TABLE,
      tableName: TABLE,
      replicaId: followerReplicaId,
      replicaIds: [leaderReplicaId, followerReplicaId],
      nodeId: followerNode,
      dbPath: followerDbPath,
      isShutdown: false,
      async shutdown() {
        this.isShutdown = true;
      },
    },
    checkpointsRoot,
    boundaryIndex: generation.boundaryIndex,
    followerAddress: `${followerNode}/partition/${followerReplicaId}`,
  };
}

test('W1a: sequential A->B, repeated A->B, and reverse B->A bulk snapshot transfers ' +
  'all succeed over BulkTransferChannelRegistry + armSnapshotOfferRouting', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-bulk-reuse-'));
  const cache = createEndpointCache();
  const {registryA, registryB} = createInProcBulkNetwork();
  const handlerA = createMinimalReplicaHandler(NODE_A);
  const handlerB = createMinimalReplicaHandler(NODE_B);
  const routerA = {
    nodeId: NODE_A,
    nodeAddress: ADDR_A,
    advertisedAddress: ADDR_A,
    bootIncarnation: TEST_BOOT_INCARNATION,
    bulkChannelRegistry: registryA,
  };
  const routerB = {
    nodeId: NODE_B,
    nodeAddress: ADDR_B,
    advertisedAddress: ADDR_B,
    bootIncarnation: TEST_BOOT_INCARNATION,
    bulkChannelRegistry: registryB,
  };
  const routeOutcomesA = [];
  const routeOutcomesB = [];
  armSnapshotOfferRouting({
    registry: registryA,
    replicaHandler: handlerA,
    systemTableCache: cache,
    onRouteOutcome: (outcome) => routeOutcomesA.push(outcome),
  });
  armSnapshotOfferRouting({
    registry: registryB,
    replicaHandler: handlerB,
    systemTableCache: cache,
    onRouteOutcome: (outcome) => routeOutcomesB.push(outcome),
  });

  try {
    const p1 = await seedLeaderAndFollowerPair(workDir, PART_AB_1, NODE_A, NODE_B);
    const p2 = await seedLeaderAndFollowerPair(workDir, PART_AB_2, NODE_A, NODE_B);
    const p3 = await seedLeaderAndFollowerPair(workDir, PART_BA_3, NODE_B, NODE_A);

    handlerB.register(p1.followerService);
    handlerB.register(p2.followerService);
    handlerA.register(p3.followerService);

    attachSnapshotCatchupDispatcher({
      service: p1.leaderService, systemTableCache: cache, messageRouter: routerA,
    });
    attachSnapshotCatchupDispatcher({
      service: p2.leaderService, systemTableCache: cache, messageRouter: routerA,
    });
    attachSnapshotCatchupDispatcher({
      service: p3.leaderService, systemTableCache: cache, messageRouter: routerB,
    });

    // Transfer #1: nodeA -> nodeB (PART_AB_1)
    const res1 = await withTimeout(
      p1.leaderService.onSnapshotCatchupNeeded(buildSnapshotCatchupDecision({
        outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
        followerAddress: p1.followerAddress,
        startIndex: 1,
        failedIndex: p1.boundaryIndex,
        leaderBoundary: p1.boundaryIndex,
      })),
      'transfer #1 nodeA -> nodeB',
    );
    t.equal(res1.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.SERVED,
      'transfer #1 nodeA -> nodeB serves to completion');
    const install1 = await withTimeout(
      routeOutcomesB[0]?.completion,
      'transfer #1 follower install',
    );
    t.equal(install1?.outcome, 'installed_and_recreated',
      'transfer #1 installs and recreates follower on nodeB');

    // Transfer #2: nodeA -> nodeB again (PART_AB_2) — previously hung forever on reused socket!
    const res2 = await withTimeout(
      p2.leaderService.onSnapshotCatchupNeeded(buildSnapshotCatchupDecision({
        outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
        followerAddress: p2.followerAddress,
        startIndex: 1,
        failedIndex: p2.boundaryIndex,
        leaderBoundary: p2.boundaryIndex,
      })),
      'transfer #2 nodeA -> nodeB',
    );
    t.equal(res2.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.SERVED,
      'transfer #2 nodeA -> nodeB serves without hanging on stale socket');
    const install2 = await withTimeout(
      routeOutcomesB[1]?.completion,
      'transfer #2 follower install',
    );
    t.equal(install2?.outcome, 'installed_and_recreated',
      'transfer #2 installs and recreates follower on nodeB');

    // Transfer #3: reverse direction nodeB -> nodeA (PART_BA_3) — previously hung on unarmed socket!
    const res3 = await withTimeout(
      p3.leaderService.onSnapshotCatchupNeeded(buildSnapshotCatchupDecision({
        outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
        followerAddress: p3.followerAddress,
        startIndex: 1,
        failedIndex: p3.boundaryIndex,
        leaderBoundary: p3.boundaryIndex,
      })),
      'transfer #3 reverse nodeB -> nodeA',
    );
    t.equal(res3.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.SERVED,
      'reverse transfer #3 nodeB -> nodeA serves cleanly');
    const install3 = await withTimeout(
      routeOutcomesA[0]?.completion,
      'transfer #3 follower install on nodeA',
    );
    t.equal(install3?.outcome, 'installed_and_recreated',
      'reverse transfer #3 installs and recreates follower on nodeA');

    t.equal(hasInProcessCheckpointPins(p1.checkpointsRoot), false, 'p1 pins released');
    t.equal(hasInProcessCheckpointPins(p2.checkpointsRoot), false, 'p2 pins released');
    t.equal(hasInProcessCheckpointPins(p3.checkpointsRoot), false, 'p3 pins released');
    t.same(listInFlightGenerationIndexes(), [], 'no leaked in-flight entries');
  } finally {
    registryA.closeAll();
    registryB.closeAll();
    fs.rmSync(workDir, {recursive: true, force: true});
  }
});

test('W1b: stalled peer ignoring OFFER fails fast with typed handshake_timeout, ' +
  'releases pinGenerationInProcess, and clears DEFAULT_INFLIGHT_BY_FOLLOWER', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-bulk-timeout-'));
  const registryA = createBulkTransferChannelRegistry({nodeId: NODE_A});
  const registryB = createBulkTransferChannelRegistry({nodeId: NODE_B});
  try {
    const p1 = await seedLeaderAndFollowerPair(workDir, PART_AB_1, NODE_A, NODE_B);
    const pair = createInProcWebSocketPair();
    const connA = registryA.adoptIncomingSocket({nodeId: NODE_B, ws: pair.a});
    // Peer B opens the socket and drops/ignores OFFER (never responds).
    registryB.adoptIncomingSocket({nodeId: NODE_A, ws: pair.b});

    const dispatched = await withTimeout(
      dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: p1.followerAddress,
          startIndex: 1,
          failedIndex: p1.boundaryIndex,
          leaderBoundary: p1.boundaryIndex,
        }),
        checkpointsRoot: p1.checkpointsRoot,
        identity: buildIdentity(PART_AB_1),
        db: null,
        handshakeTimeoutMs: FAST_HANDSHAKE_TIMEOUT_MS,
        socketProvider: () => bulkConnectionTransferSocket(connA),
      }),
      'stalled peer handshake timeout',
    );

    t.equal(dispatched.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.TRANSFER_ABORTED,
      'stalled peer aborts instead of hanging forever');
    t.equal(dispatched.transfer?.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.ABORTED,
      'transfer result is typed aborted');
    t.equal(dispatched.transfer?.reason, 'handshake_timeout',
      'abort reason is typed handshake_timeout');
    t.equal(hasInProcessCheckpointPins(p1.checkpointsRoot), false,
      'in-process generation pin is immediately released on handshake timeout');
    t.same(listInFlightGenerationIndexes(), [],
      'DEFAULT_INFLIGHT_BY_FOLLOWER is cleared after handshake timeout');
    t.equal(connA.isOpen(), false,
      'timed-out transfer socket is cleanly closed');

    // Anti-wedge verification: a subsequent dispatch to the SAME follower is NOT
    // stuck in ALREADY_IN_FLIGHT.
    const nextAttempt = await dispatchSnapshotCatchup({
      decision: buildSnapshotCatchupDecision({
        outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
        followerAddress: p1.followerAddress,
        startIndex: 1,
        failedIndex: p1.boundaryIndex,
        leaderBoundary: p1.boundaryIndex,
      }),
      checkpointsRoot: p1.checkpointsRoot,
      identity: buildIdentity(PART_AB_1),
      db: null,
      socketProvider: () => null,
    });
    t.equal(nextAttempt.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.SOCKET_UNAVAILABLE,
      'subsequent dispatch is not wedged in ALREADY_IN_FLIGHT');
  } finally {
    registryA.closeAll();
    registryB.closeAll();
    fs.rmSync(workDir, {recursive: true, force: true});
  }
});

test('W1c: REPLICA_NOT_FOUND on follower immediately unblocks leader without waiting ' +
  'for handshake timeout and bulkConnectionTransferSocket detaches listeners on close',
async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-bulk-notfound-'));
  const registryA = createBulkTransferChannelRegistry({nodeId: NODE_A});
  const registryB = createBulkTransferChannelRegistry({nodeId: NODE_B});
  try {
    const p1 = await seedLeaderAndFollowerPair(workDir, PART_AB_1, NODE_A, NODE_B);
    const pair = createInProcWebSocketPair();
    const connA = registryA.adoptIncomingSocket({nodeId: NODE_B, ws: pair.a});
    const connB = registryB.adoptIncomingSocket({nodeId: NODE_A, ws: pair.b});
    const outcomes = [];
    armSnapshotOfferRouter({
      connection: connB,
      resolveLocalReplica: () => null,
      orchestrate: () => {
        throw new Error('must not orchestrate unknown replica');
      },
      onOutcome: (outcome) => outcomes.push(outcome),
    });

    const dispatched = await withTimeout(
      dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: p1.followerAddress,
          startIndex: 1,
          failedIndex: p1.boundaryIndex,
          leaderBoundary: p1.boundaryIndex,
        }),
        checkpointsRoot: p1.checkpointsRoot,
        identity: buildIdentity(PART_AB_1),
        db: null,
        // Long timeout proves immediate ABORT unblocked us rather than timer.
        handshakeTimeoutMs: 60_000,
        socketProvider: () => bulkConnectionTransferSocket(connA),
      }),
      'replica_not_found immediate abort',
    );
    t.equal(outcomes[0]?.outcome, RAFT_SNAPSHOT_OFFER_ROUTE_OUTCOME.REPLICA_NOT_FOUND);
    t.equal(dispatched.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.TRANSFER_ABORTED);
    t.equal(hasInProcessCheckpointPins(p1.checkpointsRoot), false);

    // Direct listener-detach verification on bulkConnectionTransferSocket.
    const pair2 = createInProcWebSocketPair();
    let offMessageCalls = 0;
    let offCloseCalls = 0;
    const rawConn = registryA.adoptIncomingSocket({nodeId: 'peer-detach', ws: pair2.a});
    const wrappedConn = {
      ...rawConn,
      offMessage(fn) {
        offMessageCalls += 1;
        return rawConn.offMessage(fn);
      },
      offClose(fn) {
        offCloseCalls += 1;
        return rawConn.offClose?.(fn);
      },
    };
    const transferSock = bulkConnectionTransferSocket(wrappedConn);
    transferSock.close();
    t.equal(offMessageCalls, 1, 'bulkConnectionTransferSocket detaches onMessage on close');
    t.equal(offCloseCalls, 1, 'bulkConnectionTransferSocket detaches onClose on close');
    await new Promise((resolve) => setImmediate(resolve));
    t.equal(connB.isOpen(), false,
      'REPLICA_NOT_FOUND closes inbound connection after flushing ABORT');
  } finally {
    registryA.closeAll();
    registryB.closeAll();
    fs.rmSync(workDir, {recursive: true, force: true});
  }
});

test('W1d: mid-transfer peer stall hits typed transfer_idle_timeout on both ' +
  'sender and receiver, closes inbound socket, and releases pins/inflight', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-idle-timeout-'));
  const registryA = createBulkTransferChannelRegistry({nodeId: NODE_A});
  const registryB = createBulkTransferChannelRegistry({nodeId: NODE_B});
  try {
    const p1 = await seedLeaderAndFollowerPair(workDir, PART_AB_1, NODE_A, NODE_B);

    // 1. Sender receives ACCEPT then receiver stalls before CHUNK_REQUEST.
    const senderPair = createInProcWebSocketPair();
    const senderConn = registryA.adoptIncomingSocket({nodeId: NODE_B, ws: senderPair.a});
    const peerConn = registryB.adoptIncomingSocket({nodeId: NODE_A, ws: senderPair.b});
    peerConn.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.kind === RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER) {
        peerConn.sendControl({
          kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ACCEPT,
          transferId: msg.transferId,
        });
      }
    });
    const senderResult = await withTimeout(
      dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: p1.followerAddress,
          startIndex: 1,
          failedIndex: p1.boundaryIndex,
          leaderBoundary: p1.boundaryIndex,
        }),
        checkpointsRoot: p1.checkpointsRoot,
        identity: buildIdentity(PART_AB_1),
        db: null,
        handshakeTimeoutMs: 5000,
        idleTimeoutMs: 60,
        socketProvider: () => bulkConnectionTransferSocket(senderConn),
      }),
      'sender mid-transfer idle timeout',
    );
    t.equal(senderResult.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.TRANSFER_ABORTED);
    t.equal(senderResult.transfer?.reason,
      RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.TRANSFER_IDLE_TIMEOUT,
      'sender aborts with typed transfer_idle_timeout after ACCEPT stall');
    t.equal(hasInProcessCheckpointPins(p1.checkpointsRoot), false,
      'sender releases generation pin on idle timeout');
    t.same(listInFlightGenerationIndexes(), [],
      'sender clears in-flight follower slot on idle timeout');

    // 2. Receiver accepts OFFER, sends CHUNK_REQUEST, then sender stalls.
    const recvPair = createInProcWebSocketPair();
    const fakeSenderConn = registryA.adoptIncomingSocket({nodeId: 'peer-r', ws: recvPair.a});
    const recvConn = registryB.adoptIncomingSocket({nodeId: 'peer-s', ws: recvPair.b});
    const receiveRoot = path.join(workDir, 'recv-idle-root');
    const recvPromise = receiveSnapshotTransfer({
      socket: bulkConnectionTransferSocket(recvConn),
      checkpointsRoot: receiveRoot,
      expectedIdentity: buildIdentity(PART_AB_1),
      handshakeTimeoutMs: 5000,
      idleTimeoutMs: 60,
    });
    const {descriptor} = await import('../../src/raft/snapshot-checkpoint-store.js')
      .then((mod) => mod.readCheckpoint({
        checkpointDir: path.join(p1.checkpointsRoot, String(p1.boundaryIndex)),
      }));
    fakeSenderConn.sendControl({
      kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER,
      protocolName: 'lagrange-snapshot-transfer-v1',
      protocolVersion: 1,
      transferId: 'idle-recv-1',
      descriptor,
      chunkSizeBytes: 1024 * 1024,
      chunkCount: 1,
    });
    const recvResult = await withTimeout(recvPromise, 'receiver mid-transfer idle timeout');
    t.equal(recvResult.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.ABORTED);
    t.equal(recvResult.reason, RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.TRANSFER_IDLE_TIMEOUT,
      'receiver aborts with typed transfer_idle_timeout when sender stalls');
    await new Promise((resolve) => setImmediate(resolve));
    t.equal(recvConn.isOpen(), false,
      'receiver closes inbound bulk socket on idle timeout');
  } finally {
    registryA.closeAll();
    registryB.closeAll();
    fs.rmSync(workDir, {recursive: true, force: true});
  }
});

test('W1e: offer router closes silent inbound socket on offerTimeoutMs and ' +
  'closes inbound socket on NOT_OFFER first frame', async (t) => {
  const registry = createBulkTransferChannelRegistry({nodeId: NODE_B});
  try {
    // 1. Peer connects and never sends OFFER -> offerTimeoutMs closes & evicts.
    const silentPair = createInProcWebSocketPair();
    const silentConn = registry.adoptIncomingSocket({nodeId: 'silent-peer', ws: silentPair.b});
    const silentOutcomes = [];
    armSnapshotOfferRouter({
      connection: silentConn,
      offerTimeoutMs: 40,
      resolveLocalReplica: () => null,
      orchestrate: () => {
        throw new Error('must not orchestrate silent peer');
      },
      onOutcome: (outcome) => silentOutcomes.push(outcome),
    });
    await new Promise((resolve) => setTimeout(resolve, 90));
    t.equal(silentOutcomes[0]?.outcome, RAFT_SNAPSHOT_OFFER_ROUTE_OUTCOME.DISARMED,
      'silent peer offer watch disarms on timeout');
    t.equal(silentOutcomes[0]?.reason, RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.HANDSHAKE_TIMEOUT,
      'silent peer timeout reports canonical handshake_timeout reason');
    t.equal(silentConn.isOpen(), false, 'silent inbound connection closed on timeout');
    t.equal(registry.hasConnection('silent-peer'), false,
      'timed-out inbound connection evicted from registry');

    // 2. Peer sends non-OFFER first frame -> router closes & evicts immediately.
    const badPair = createInProcWebSocketPair();
    const badConn = registry.adoptIncomingSocket({nodeId: 'bad-peer', ws: badPair.b});
    const badOutcomes = [];
    armSnapshotOfferRouter({
      connection: badConn,
      offerTimeoutMs: 5000,
      resolveLocalReplica: () => null,
      orchestrate: () => {
        throw new Error('must not orchestrate non-offer');
      },
      onOutcome: (outcome) => badOutcomes.push(outcome),
    });
    badPair.a.send(JSON.stringify({
      kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ACCEPT,
      transferId: 'not-an-offer',
    }));
    await new Promise((resolve) => setImmediate(resolve));
    t.equal(badOutcomes[0]?.outcome, RAFT_SNAPSHOT_OFFER_ROUTE_OUTCOME.NOT_OFFER);
    t.equal(badConn.isOpen(), false, 'NOT_OFFER closes inbound connection');
    t.equal(registry.hasConnection('bad-peer'), false,
      'NOT_OFFER evicts inbound connection from registry');
  } finally {
    registry.closeAll();
  }
});

test('W1f: COMPLETE/ABORT bind strictly to transferId and irrelevant control ' +
  'frames cannot keep sender or receiver alive past progress deadlines', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-w1f-'));
  const registryA = createBulkTransferChannelRegistry({nodeId: NODE_A});
  const registryB = createBulkTransferChannelRegistry({nodeId: NODE_B});
  const intervals = [];
  try {
    const p1 = await seedLeaderAndFollowerPair(workDir, PART_AB_1, NODE_A, NODE_B);
    const {descriptor} = await import('../../src/raft/snapshot-checkpoint-store.js')
      .then((mod) => mod.readCheckpoint({
        checkpointDir: path.join(p1.checkpointsRoot, String(p1.boundaryIndex)),
      }));

    // 1. Sender: mismatched COMPLETE & ABORT are ignored, and periodic noise
    //    cannot reset progress-based idleTimeoutMs.
    const sPair = createInProcWebSocketPair();
    const sConn = registryA.adoptIncomingSocket({nodeId: NODE_B, ws: sPair.a});
    const pConn = registryB.adoptIncomingSocket({nodeId: NODE_A, ws: sPair.b});
    pConn.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.kind === RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER) {
        pConn.sendControl({
          kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ACCEPT,
          transferId: msg.transferId,
        });
        pConn.sendControl({
          kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.COMPLETE,
          transferId: 'other-transfer-id',
        });
        pConn.sendControl({
          kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ABORT,
          transferId: 'other-transfer-id',
          reason: 'stale_abort',
        });
        const iv = setInterval(() => {
          if (pConn.isOpen()) {
            pConn.sendControl({
              kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ACCEPT,
              transferId: 'unrelated-noise',
            });
          }
        }, 15);
        iv.unref?.();
        intervals.push(iv);
      }
    });
    const senderRes = await withTimeout(
      dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: p1.followerAddress,
          startIndex: 1,
          failedIndex: p1.boundaryIndex,
          leaderBoundary: p1.boundaryIndex,
        }),
        checkpointsRoot: p1.checkpointsRoot,
        identity: buildIdentity(PART_AB_1),
        db: null,
        handshakeTimeoutMs: 5000,
        idleTimeoutMs: 70,
        socketProvider: () => bulkConnectionTransferSocket(sConn),
      }),
      'sender progress deadline under noise',
    );
    t.equal(senderRes.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.TRANSFER_ABORTED);
    t.equal(senderRes.transfer?.reason,
      RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.TRANSFER_IDLE_TIMEOUT,
      'sender ignores wrong-transferId COMPLETE/ABORT and aborts on progress deadline');

    // 2. Receiver: mismatched ABORT is ignored, periodic control noise neither
    //    extends idleTimeoutMs nor causes duplicate CHUNK_REQUESTs.
    const rPair = createInProcWebSocketPair();
    const fakeSender = registryA.adoptIncomingSocket({nodeId: 'peer-rf', ws: rPair.a});
    const rConn = registryB.adoptIncomingSocket({nodeId: 'peer-sf', ws: rPair.b});
    let chunkRequestCount = 0;
    fakeSender.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.kind === RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.CHUNK_REQUEST) {
        chunkRequestCount += 1;
        if (chunkRequestCount === 1) {
          fakeSender.sendControl({
            kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ABORT,
            transferId: 'stale-transfer-id',
            reason: 'wrong_transfer',
          });
          const iv = setInterval(() => {
            if (fakeSender.isOpen()) {
              fakeSender.sendControl({
                kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ACCEPT,
                transferId: 'unrelated-noise',
              });
            }
          }, 15);
          iv.unref?.();
          intervals.push(iv);
        }
      }
    });
    const recvPromise = receiveSnapshotTransfer({
      socket: bulkConnectionTransferSocket(rConn),
      checkpointsRoot: path.join(workDir, 'recv-w1f'),
      expectedIdentity: buildIdentity(PART_AB_1),
      handshakeTimeoutMs: 5000,
      idleTimeoutMs: 70,
    });
    fakeSender.sendControl({
      kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER,
      protocolName: 'lagrange-snapshot-transfer-v1',
      protocolVersion: 1,
      transferId: 'w1f-recv-1',
      descriptor,
      chunkSizeBytes: 1024 * 1024,
      chunkCount: 1,
    });
    const recvRes = await withTimeout(recvPromise, 'receiver progress deadline under noise');
    t.equal(recvRes.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.ABORTED);
    t.equal(recvRes.reason, RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.TRANSFER_IDLE_TIMEOUT,
      'receiver ignores wrong-transferId ABORT and aborts on progress deadline');
    t.equal(chunkRequestCount, 1,
      'receiver does not re-emit duplicate CHUNK_REQUEST on skipped control frames');
  } finally {
    for (const iv of intervals) clearInterval(iv);
    registryA.closeAll();
    registryB.closeAll();
    fs.rmSync(workDir, {recursive: true, force: true});
  }
});

test('F2a/F2b/F3: queued COMPLETE at deadline succeeds, signal/close beats ' +
  'zero timeout, duplicate ACCEPT cannot extend idle deadline, and non-object ' +
  'JSON control frames fail safely without TypeError', async (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lagrange-f2f3-'));
  const registryA = createBulkTransferChannelRegistry({nodeId: NODE_A});
  const registryB = createBulkTransferChannelRegistry({nodeId: NODE_B});
  const intervals = [];
  try {
    const p1 = await seedLeaderAndFollowerPair(workDir, PART_AB_1, NODE_A, NODE_B);
    const {descriptor} = await import('../../src/raft/snapshot-checkpoint-store.js')
      .then((mod) => mod.readCheckpoint({
        checkpointDir: path.join(p1.checkpointsRoot, String(p1.boundaryIndex)),
      }));

    // F2b: repeated matching-transferId ACCEPT frames MUST NOT reset idleTimeoutMs.
    const dupPair = createInProcWebSocketPair();
    const dupSConn = registryA.adoptIncomingSocket({nodeId: 'peer-dup-a', ws: dupPair.a});
    const dupPConn = registryB.adoptIncomingSocket({nodeId: 'peer-dup-b', ws: dupPair.b});
    dupPConn.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.kind === RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER) {
        const sendAccept = () => {
          if (dupPConn.isOpen()) {
            dupPConn.sendControl({
              kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ACCEPT,
              transferId: msg.transferId,
            });
          }
        };
        sendAccept();
        const iv = setInterval(sendAccept, 15);
        iv.unref?.();
        intervals.push(iv);
      }
    });
    const dupRes = await withTimeout(
      dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: p1.followerAddress,
          startIndex: 1,
          failedIndex: p1.boundaryIndex,
          leaderBoundary: p1.boundaryIndex,
        }),
        checkpointsRoot: p1.checkpointsRoot,
        identity: buildIdentity(PART_AB_1),
        db: null,
        handshakeTimeoutMs: 5000,
        idleTimeoutMs: 70,
        socketProvider: () => bulkConnectionTransferSocket(dupSConn),
      }),
      'F2b duplicate matching-transferId ACCEPT must time out',
    );
    t.equal(dupRes.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.TRANSFER_ABORTED);
    t.equal(dupRes.transfer?.reason,
      RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.TRANSFER_IDLE_TIMEOUT,
      'F2b: duplicate matching-transferId ACCEPT cannot extend idleTimeoutMs forever');

    // F2a: queued COMPLETE in inbox still completes even when remainingMs <= 0;
    // aborted signal and closed socket preserve TRANSFER_CANCELLED / CHANNEL_CLOSED.
    const qPair = createInProcWebSocketPair();
    const qSConn = registryA.adoptIncomingSocket({nodeId: 'peer-q-a', ws: qPair.a});
    const qPConn = registryB.adoptIncomingSocket({nodeId: 'peer-q-b', ws: qPair.b});
    qPConn.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.kind === RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER) {
        qPConn.sendControl({
          kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ACCEPT,
          transferId: msg.transferId,
        });
        qPConn.sendControl({
          kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.COMPLETE,
          transferId: msg.transferId,
        });
      }
    });
    const qRes = await withTimeout(
      dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: p1.followerAddress,
          startIndex: 1,
          failedIndex: p1.boundaryIndex,
          leaderBoundary: p1.boundaryIndex,
        }),
        checkpointsRoot: p1.checkpointsRoot,
        identity: buildIdentity(PART_AB_1),
        db: null,
        handshakeTimeoutMs: 5000,
        idleTimeoutMs: 1,
        socketProvider: () => bulkConnectionTransferSocket(qSConn),
      }),
      'F2a queued COMPLETE at tight deadline must succeed',
    );
    t.equal(qRes.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.SERVED,
      'F2a: already-queued COMPLETE is consumed before zero-timeout firing');

    const closePair = createInProcWebSocketPair();
    const closeSConn = registryA.adoptIncomingSocket({nodeId: 'peer-cl-a', ws: closePair.a});
    const closePConn = registryB.adoptIncomingSocket({nodeId: 'peer-cl-b', ws: closePair.b});
    closePConn.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.kind === RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER) {
        closePConn.sendControl({
          kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.ACCEPT,
          transferId: msg.transferId,
        });
        closePair.b.close();
      }
    });
    const closeRes = await withTimeout(
      dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: p1.followerAddress,
          startIndex: 1,
          failedIndex: p1.boundaryIndex,
          leaderBoundary: p1.boundaryIndex,
        }),
        checkpointsRoot: p1.checkpointsRoot,
        identity: buildIdentity(PART_AB_1),
        db: null,
        handshakeTimeoutMs: 5000,
        idleTimeoutMs: 1,
        socketProvider: () => bulkConnectionTransferSocket(closeSConn),
      }),
      'F2a closed socket preserves CHANNEL_CLOSED',
    );
    t.equal(closeRes.transfer?.reason, RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.CHANNEL_CLOSED,
      'F2a: closed socket preserves CHANNEL_CLOSED instead of masking as timeout');

    // F3: non-object JSON text frames ("null", "123", "[]") must classify as
    // FRAME.INVALID (typed abort on receiver; safely ignored without TypeError on sender).
    const badRecvPair = createInProcWebSocketPair();
    const badRecvConn = registryB.adoptIncomingSocket({nodeId: 'peer-f3-r', ws: badRecvPair.b});
    const badRecvPromise = receiveSnapshotTransfer({
      socket: bulkConnectionTransferSocket(badRecvConn),
      checkpointsRoot: path.join(workDir, 'recv-f3'),
      expectedIdentity: buildIdentity(PART_AB_1),
      handshakeTimeoutMs: 5000,
      idleTimeoutMs: 70,
    });
    badRecvPair.a.send('null');
    const badRecvRes = await withTimeout(badRecvPromise, 'F3 null JSON offer must abort cleanly');
    t.equal(badRecvRes.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.ABORTED);
    t.equal(badRecvRes.reason, RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.CHUNK_FRAME_INVALID,
      'F3: "null" JSON control frame on receiver produces typed CHUNK_FRAME_INVALID');

    const badSendPair = createInProcWebSocketPair();
    const badSendSConn = registryA.adoptIncomingSocket({nodeId: 'peer-f3-sa', ws: badSendPair.a});
    const badSendPConn = registryB.adoptIncomingSocket({nodeId: 'peer-f3-sb', ws: badSendPair.b});
    badSendPConn.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.kind === RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER) {
        badSendPair.b.send('null');
        badSendPair.b.send('123');
        badSendPair.b.send('[]');
        badSendPConn.sendControl({
          kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.COMPLETE,
          transferId: msg.transferId,
        });
      }
    });
    const badSendRes = await withTimeout(
      dispatchSnapshotCatchup({
        decision: buildSnapshotCatchupDecision({
          outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
          followerAddress: p1.followerAddress,
          startIndex: 1,
          failedIndex: p1.boundaryIndex,
          leaderBoundary: p1.boundaryIndex,
        }),
        checkpointsRoot: p1.checkpointsRoot,
        identity: buildIdentity(PART_AB_1),
        db: null,
        handshakeTimeoutMs: 5000,
        idleTimeoutMs: 200,
        socketProvider: () => bulkConnectionTransferSocket(badSendSConn),
      }),
      'F3 non-object JSON frames on sender must not throw TypeError',
    );
    t.equal(badSendRes.outcome, RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.SERVED,
      'F3: sender ignores non-object JSON control frames without uncaught TypeError');

    // Receiver mid-transfer "null" JSON control frame produces typed CHUNK_FRAME_INVALID.
    const midPair = createInProcWebSocketPair();
    const midSender = registryA.adoptIncomingSocket({nodeId: 'peer-f3-ma', ws: midPair.a});
    const midRecv = registryB.adoptIncomingSocket({nodeId: 'peer-f3-mb', ws: midPair.b});
    midSender.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.kind === RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.CHUNK_REQUEST) {
        midPair.a.send('null');
      }
    });
    const midPromise = receiveSnapshotTransfer({
      socket: bulkConnectionTransferSocket(midRecv),
      checkpointsRoot: path.join(workDir, 'recv-f3-mid'),
      expectedIdentity: buildIdentity(PART_AB_1),
      handshakeTimeoutMs: 5000,
      idleTimeoutMs: 200,
    });
    midSender.sendControl({
      kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER,
      protocolName: 'lagrange-snapshot-transfer-v1',
      protocolVersion: 1,
      transferId: 'f3-mid-1',
      descriptor,
      chunkSizeBytes: 1024 * 1024,
      chunkCount: 1,
    });
    const midRes = await withTimeout(midPromise, 'F3 mid-transfer null frame aborts cleanly');
    t.equal(midRes.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.ABORTED);
    t.equal(midRes.reason, RAFT_SNAPSHOT_TRANSFER_ABORT_REASON.CHUNK_FRAME_INVALID,
      'F3: mid-transfer "null" JSON frame aborts cleanly as CHUNK_FRAME_INVALID');
  } finally {
    for (const iv of intervals) clearInterval(iv);
    registryA.closeAll();
    registryB.closeAll();
    fs.rmSync(workDir, {recursive: true, force: true});
  }
});
