import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import EventEmitter from 'node:events';

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';

import {AddressManager} from '../../src/address/address-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {STORAGE_DEFAULT} from '../../src/storage/storage-constants.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {ExecutorOutcomeEmitter} from '../../src/rebalancer/executor-outcome-emitter.js';
import {
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  REPLICA_HANDLER_EVENT,
  REPLICA_HANDLER_LOG_MSG,
} from '../../src/node/replica-handler-constants.js';
import {
  createPartitionServiceLifecycleMethods,
} from '../../src/partition/partition-service-lifecycle-methods.js';
import {
  attachSnapshotCatchupDispatcher,
} from '../../src/bootstrap/shared/snapshot-catchup-wiring.js';
import {
  orchestrateSnapshotCatchupInstall,
} from '../../src/raft/snapshot-catchup.js';
import {
  RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME,
  RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID,
  buildSnapshotCatchupDecision,
} from '../../src/raft/snapshot-catchup-constants.js';
import {
  inspectSnapshotInstallArtifactsForGeneration,
  resolveReplicaCheckpointsRoot,
} from '../../src/raft/snapshot-install.js';
import {
  RAFT_SNAPSHOT_INSTALL_DIRNAME,
  RAFT_SNAPSHOT_INSTALL_MARKER_FILE,
  RAFT_SNAPSHOT_INSTALL_MARKER_KIND,
  RAFT_SNAPSHOT_INSTALL_NO_REJECTION,
  RAFT_SNAPSHOT_INSTALL_STATE,
} from '../../src/raft/snapshot-install-constants.js';
import {
  hasInProcessCheckpointPins,
  pinGenerationInProcess,
} from '../../src/raft/snapshot-retention.js';
import {
  createBulkTransferChannelRegistry,
} from '../../src/transport/bulk-transfer-channel.js';
import {
  createInProcWebSocketPair,
} from '../../src/transport/inproc-transport.js';
import {
  WAIT_BOUND_SPENT_OUTCOME,
  WaitBoundSpentReporter,
} from '../../src/logging/wait-bound-spent.js';
import {
  writeAtomicDurable,
} from '../../src/runtime/oci-host-agent-durable-files.js';
import {
  createCanonicalLifecycleServiceRow,
  createLifecycleCdcServiceForCache,
  createPartitionRow,
} from '../test-helpers/lifecycle-state-store.js';
import {
  createSealedSourceGeneration,
} from '../raft/snapshot-catchup-fixture.js';
import {captureLogger} from '../test-helpers/wait-bound-spent-capture.js';

const NODE_ID = 'pin-drain-node-1';
const PEER_NODE_ID = 'pin-drain-peer-2';
const PARTITION_ID = 'orders_drain-p1';
const TABLE_NAME = 'orders_drain';
const REPLICA_ID = 'orders_drain-p1-r1';
const FOLLOWER_REPLICA_ID = 'orders_drain-p1-r2';
const OPERATION_ID = 'op-pin-drain-1';
const CORRELATION_ID = 'corr-pin-drain-1';
const TERM = 4;

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: NODE_ID},
    logging: {level: 'error'},
  });
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
});

async function waitForCondition(predicate, label, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms: ${label}`);
}

function createLifecyclePartitionStub(dbPath) {
  const lifecycleMethods = createPartitionServiceLifecycleMethods();
  const service = Object.assign(new EventEmitter(), lifecycleMethods, {
    partitionId: PARTITION_ID,
    tableName: TABLE_NAME,
    replicaId: REPLICA_ID,
    nodeId: NODE_ID,
    dbPath,
    db: null,
    raft: null,
    transport: null,
    unifiedAddress: `${NODE_ID}/partition/${REPLICA_ID}`,
    transportHandler: null,
    initialized: true,
    isShutdown: false,
    shutdownSettlement: null,
    initializationSettlement: null,
    initializationOwnsCleanup: false,
    leaderActivationGate: {shutdown() {}},
    roleMutationHelper: {shutdown() {}},
    leaderNodeMutationHelper: {shutdown() {}},
    pendingCDCEventDeliveries: new Set(),
    cdcSubscribers: new Set(),
    cdcSubscriberWrappers: new Map(),
    cdcSubscriberStates: new Map(),
    stopPeriodicSizeUpdates() {},
    stopPreparedStateHoldTimeoutSweep() {},
    releasePendingCommittedWrites() {},
    logger: {debug() {}, info() {}, warn() {}, error() {}},
  });
  return service;
}

function seedServicesRow(cache, replicaId, partitionId) {
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.PARTITIONS,
    'INSERT',
    createPartitionRow({partitionId, leaderNodeId: PEER_NODE_ID}),
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.SERVICES,
    'INSERT',
    createCanonicalLifecycleServiceRow({
      service_id: replicaId,
      service_type: 'partition',
      partition_id: partitionId,
      node_id: NODE_ID,
      raft_role: 'follower',
      status: ReplicaStatus.ACTIVE,
      address: `${NODE_ID}/partition/${replicaId}`,
      created_at: Date.now(),
      updated_at: Date.now(),
    }),
  );
}

test('W2a: PartitionService.shutdown() aborts and awaits active leader catch-up ' +
  'transfer so in-process checkpoint pins are released before cleanup', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2-shutdown-drain-'));
  const registry = createBulkTransferChannelRegistry({nodeId: NODE_ID});
  const peerRegistry = createBulkTransferChannelRegistry({nodeId: PEER_NODE_ID});
  try {
    const dbPath = path.join(
      dataDir,
      STORAGE_DEFAULT.PARTITIONS_DIRNAME,
      PARTITION_ID,
      `${REPLICA_ID}${STORAGE_DEFAULT.DB_EXT}`,
    );
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    const checkpointsRoot = resolveReplicaCheckpointsRoot(dbPath);
    const generation = await createSealedSourceGeneration({
      workDir: path.dirname(dbPath),
      checkpointsRoot,
      partitionId: PARTITION_ID,
      stateTable: TABLE_NAME,
      term: TERM,
      identity: {
        clusterId: RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID,
        raftGroupId: PARTITION_ID,
        entity: {kind: 'partition', id: TABLE_NAME},
        membershipEpoch: 0,
      },
      entryCount: 3,
      followerReplicaId: FOLLOWER_REPLICA_ID,
    });
    fs.copyFileSync(generation.sourceDbPath, dbPath);

    // Adopt a silent peer connection so serveSnapshotTransfer parks mid-transfer
    // holding pinGenerationInProcess(checkpointsRoot, boundaryIndex).
    const pair = createInProcWebSocketPair();
    registry.adoptIncomingSocket({nodeId: PEER_NODE_ID, ws: pair.a});
    peerRegistry.adoptIncomingSocket({nodeId: NODE_ID, ws: pair.b});

    const service = createLifecyclePartitionStub(dbPath);
    attachSnapshotCatchupDispatcher({
      service,
      systemTableCache: {getAll: () => [], filter: () => []},
      messageRouter: {
        nodeId: NODE_ID,
        nodeAddress: `ws://${NODE_ID}:7000`,
        bulkChannelRegistry: registry,
      },
    });

    const dispatchPromise = service.onSnapshotCatchupNeeded(buildSnapshotCatchupDecision({
      outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
      followerAddress: `${PEER_NODE_ID}/partition/${FOLLOWER_REPLICA_ID}`,
      startIndex: 1,
      failedIndex: generation.boundaryIndex,
      leaderBoundary: generation.boundaryIndex,
    }));

    await waitForCondition(
      () => hasInProcessCheckpointPins(checkpointsRoot),
      'active leader catch-up acquires generation pin',
    );

    // Shutdown MUST abort & await the active transfer before resolving.
    await service.shutdown();

    t.equal(
      hasInProcessCheckpointPins(checkpointsRoot),
      false,
      'PartitionService.shutdown() drains active catch-up transfer and releases all checkpoint pins',
    );
    const dispatchOutcome = await Promise.race([
      dispatchPromise,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('dispatchPromise hung after PartitionService.shutdown()')),
        500,
      )),
    ]);
    t.equal(dispatchOutcome.outcome, 'transfer_aborted',
      'aborted leader transfer settles cleanly');
  } finally {
    registry.closeAll();
    peerRegistry.closeAll();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

test('W2a-follower: PartitionService.shutdown() aborts and awaits active follower ' +
  'catch-up install so catchup_install_active root pin is released before cleanup',
async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2-follower-drain-'));
  try {
    const dbPath = path.join(
      dataDir,
      STORAGE_DEFAULT.PARTITIONS_DIRNAME,
      PARTITION_ID,
      `${REPLICA_ID}${STORAGE_DEFAULT.DB_EXT}`,
    );
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    const checkpointsRoot = resolveReplicaCheckpointsRoot(dbPath);
    const service = createLifecyclePartitionStub(dbPath);
    const pair = createInProcWebSocketPair();

    // Start follower catch-up install awaiting OFFER on a silent socket.
    const installPromise = orchestrateSnapshotCatchupInstall({
      service,
      receiveOptions: {
        socket: pair.b,
        checkpointsRoot,
        expectedIdentity: {
          clusterId: RAFT_SNAPSHOT_DEFAULT_CLUSTER_ID,
          raftGroupId: PARTITION_ID,
          entity: {kind: 'partition', id: TABLE_NAME},
          membershipEpoch: 0,
        },
        handshakeTimeoutMs: 60_000,
      },
      createPartitionService: async () => {
        throw new Error('must not recreate after shutdown');
      },
      registerReplacementService: async () => {
        throw new Error('must not register after shutdown');
      },
    });

    await waitForCondition(
      () => hasInProcessCheckpointPins(checkpointsRoot),
      'active follower catch-up acquires root pin',
    );

    await service.shutdown();

    t.equal(
      hasInProcessCheckpointPins(checkpointsRoot),
      false,
      'PartitionService.shutdown() aborts follower catch-up and releases root pin',
    );
    const installOutcome = await Promise.race([
      installPromise,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('installPromise hung after PartitionService.shutdown()')),
        500,
      )),
    ]);
    t.equal(installOutcome.outcome, 'receive_failed',
      'aborted follower catch-up settles cleanly without recreating replica');
    t.equal(installOutcome.transfer?.reason, 'transfer_cancelled',
      'aborted follower catch-up reports typed transfer_cancelled');
  } finally {
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

function assertArtifactOutcomeLogged(t, logLines, message, expectedOutcome, label) {
  const line = logLines.find((entry) => entry.message === message);
  t.ok(
    Array.isArray(line?.context?.artifactOutcomes) &&
      line.context.artifactOutcomes.some((entry) => entry.outcome === expectedOutcome),
    label,
  );
}

test('W2b: transient external pin during REMOVE_REPLICA logs non-null artifactOutcomes, ' +
  'and online cleanup_owned debt recovery deletes DB/checkpoints (including ' +
  'RAFT_RS_FOLLOWER_CATCHUP marker), removes partition_cleanup row, and exits ' +
  'ReplicaStateMachine removing state WITHOUT restart', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2-online-cleanup-'));
  const cache = new SystemTableCache();
  seedServicesRow(cache, REPLICA_ID, PARTITION_ID);
  const logLines = [];
  const captureLog = (level) => (message, context) => {
    logLines.push({level, message, context});
  };
  const handler = new ReplicaHandler({
    nodeId: NODE_ID,
    systemTableCache: cache,
    cdcIntegrationService: createLifecycleCdcServiceForCache(cache),
    createPartitionService: async () => ({async shutdown() {}}),
    executorOutcomeEmitter: new ExecutorOutcomeEmitter({logger: console}),
    dataDir,
  });
  handler.logger = {
    debug: captureLog('debug'),
    info: captureLog('info'),
    warn: captureLog('warn'),
    error: captureLog('error'),
  };
  // Fast bounded backoff for deterministic test execution.
  handler.onlineCleanupRetryDelaysMs = [25, 50, 100];

  let releaseExternalPin = null;
  try {
    handler.initialize();
    await handler.removedReplicaCleanupDebtSweepTask;

    const dbPath = handler.getPartitionDbPath(PARTITION_ID, REPLICA_ID);
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    fs.writeFileSync(dbPath, 'replica-db-bytes');
    const checkpointsRoot = resolveReplicaCheckpointsRoot(dbPath);
    const genDir = path.join(checkpointsRoot, '42');
    fs.mkdirSync(genDir, {recursive: true});
    fs.writeFileSync(path.join(genDir, 'payload.db'), 'checkpoint-payload');

    // Seed a RAFT_RS_FOLLOWER_CATCHUP install marker belonging to this replica.
    const installDir = path.join(checkpointsRoot, RAFT_SNAPSHOT_INSTALL_DIRNAME);
    fs.mkdirSync(installDir, {recursive: true});
    writeAtomicDurable(
      path.join(installDir, RAFT_SNAPSHOT_INSTALL_MARKER_FILE),
      {
        state: RAFT_SNAPSHOT_INSTALL_STATE.REJECTED,
        installId: 'catchup-install-1',
        generationIndex: 42,
        rejectionReason: RAFT_SNAPSHOT_INSTALL_NO_REJECTION,
        kind: RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP,
        createAuthority: {
          entityId: TABLE_NAME,
          entityType: 'partition',
          partitionId: PARTITION_ID,
          replicaId: REPLICA_ID,
        },
        preInstallDigest: 'absent',
      },
    );

    const liveService = {
      partitionId: PARTITION_ID,
      replicaId: REPLICA_ID,
      async shutdown() {},
    };
    handler.localServices.set(REPLICA_ID, liveService);

    // Hold an external checkpoint pin during REMOVE_REPLICA.
    releaseExternalPin = pinGenerationInProcess(checkpointsRoot, 42);

    const removalFailed = new Promise((resolve) => {
      handler.once(REPLICA_HANDLER_EVENT.REMOVAL_FAILED, resolve);
    });
    const response = await handler.handleMessage({
      correlationId: CORRELATION_ID,
      payload: {
        type: ReplicaOperationMessageType.REMOVE_REPLICA,
        operationId: OPERATION_ID,
        partitionId: PARTITION_ID,
        replicaId: REPLICA_ID,
      },
    });
    t.equal(response.status, ReplicaOperationResponseStatus.INITIATED,
      'REMOVE_REPLICA initiated');
    await removalFailed;

    // 1. Verify artifactOutcomes was preserved in structured logs (not dropped!).
    assertArtifactOutcomeLogged(t, logLines, REPLICA_HANDLER_LOG_MSG.CLEANUP_FAILED,
      'checkpoint_generation_pinned', 'CLEANUP_FAILED log preserves structured artifactOutcomes');
    assertArtifactOutcomeLogged(t, logLines, REPLICA_HANDLER_LOG_MSG.LOCAL_CLEANUP_RETRY_REQUIRED,
      'checkpoint_generation_pinned',
      'LOCAL_CLEANUP_RETRY_REQUIRED log preserves structured artifactOutcomes');
    assertArtifactOutcomeLogged(t, logLines, REPLICA_HANDLER_LOG_MSG.REMOVE_FAILED,
      'checkpoint_generation_pinned', 'REMOVE_FAILED log preserves structured artifactOutcomes');

    // 2. Confirm stranded state right after failed cleanup: cleanup_owned row & removing state.
    t.equal(
      cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID)?.status,
      'cleanup_owned',
      'services row holds cleanup_owned tombstone while pinned',
    );
    t.equal(
      handler.replicaStateMachine.getState(REPLICA_ID)?.state,
      ReplicaStatus.REMOVING,
      'ReplicaStateMachine is in removing before online debt recovery',
    );

    // 3. Release the external pin WITHOUT restarting handler -> online sweeper recovers!
    releaseExternalPin();
    releaseExternalPin = null;

    await waitForCondition(
      () =>
        !fs.existsSync(dbPath) &&
        !fs.existsSync(checkpointsRoot) &&
        !cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID) &&
        handler.replicaStateMachine.getState(REPLICA_ID) === null,
      'online cleanup_owned debt recovery finishes without restart',
    );

    t.equal(fs.existsSync(dbPath), false, 'replica.db deleted online without restart');
    t.equal(fs.existsSync(checkpointsRoot), false,
      'checkpoints/ (including RAFT_RS_FOLLOWER_CATCHUP marker) deleted online');
    t.notOk(cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID),
      'partition_cleanup row released from services table');
    t.equal(handler.replicaStateMachine.getState(REPLICA_ID), null,
      'ReplicaStateMachine removing entry cleared without restart');
    t.equal(handler.localServices.has(REPLICA_ID), false,
      'localServices entry cleared');
    t.equal(handler.getLocalReplica(REPLICA_ID)?.status, ReplicaStatus.REMOVED,
      'local replica exited removing status');
  } finally {
    releaseExternalPin?.();
    await handler.shutdown();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

test('W2c: wait_bound_spent folds 60.5s-65s re-arming REMOVING timeout ticks ' +
  'instead of logging repeats=0 every minute', (t) => {
  let nowMs = 0;
  const capture = captureLogger();
  const reporter = new WaitBoundSpentReporter({now: () => nowMs});
  const removingSpent = {
    wait: 'REPLICA_STATE_MACHINE_DEFAULT_TIMEOUTS',
    awaited: 'replica left its transient lifecycle state',
    boundMs: 60_000,
    elapsedMs: 61_200,
    subject: 'orders-p1-r1',
    lastObserved: {state: 'removing', revision: 3},
  };
  t.equal(reporter.report(capture.logger, removingSpent),
    WAIT_BOUND_SPENT_OUTCOME.LOGGED, 'first expiry logs');
  // Re-arming 60s timeout checked every 5s fires at ~61.2s, ~122.4s, ~183.6s.
  nowMs = 61_200;
  t.equal(reporter.report(capture.logger, removingSpent),
    WAIT_BOUND_SPENT_OUTCOME.FOLDED, '61.2s re-arm folds instead of spamming');
  nowMs = 122_400;
  t.equal(reporter.report(capture.logger, removingSpent),
    WAIT_BOUND_SPENT_OUTCOME.FOLDED, '122.4s re-arm folds');
  t.equal(capture.spent().length, 1, 'only one ERROR emitted within fold window');
  t.end();
});

test('W2d: online cleanup_owned debt recovery retries past transient control-plane ' +
  'unavailability during BOTH ownership observation AND post-release state-machine ' +
  'finalization without dropping debt or clobbering unrelated localServices', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2-transient-cp-'));
  const cache = new SystemTableCache();
  seedServicesRow(cache, REPLICA_ID, PARTITION_ID);
  const handler = new ReplicaHandler({
    nodeId: NODE_ID,
    systemTableCache: cache,
    cdcIntegrationService: createLifecycleCdcServiceForCache(cache),
    createPartitionService: async () => ({async shutdown() {}}),
    executorOutcomeEmitter: new ExecutorOutcomeEmitter({logger: console}),
    dataDir,
  });
  handler.logger = {debug() {}, info() {}, warn() {}, error() {}};
  handler.onlineCleanupRetryDelaysMs = [20, 20, 20, 20];

  let releaseExternalPin = null;
  try {
    handler.initialize();
    await handler.removedReplicaCleanupDebtSweepTask;

    const dbPath = handler.getPartitionDbPath(PARTITION_ID, REPLICA_ID);
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    fs.writeFileSync(dbPath, 'replica-db-bytes');
    const checkpointsRoot = resolveReplicaCheckpointsRoot(dbPath);
    fs.mkdirSync(path.join(checkpointsRoot, '7'), {recursive: true});
    fs.writeFileSync(path.join(checkpointsRoot, '7', 'payload.db'), 'payload');

    const liveService = {partitionId: PARTITION_ID, replicaId: REPLICA_ID, async shutdown() {}};
    handler.localServices.set(REPLICA_ID, liveService);
    releaseExternalPin = pinGenerationInProcess(checkpointsRoot, 7);

    const removalFailed = new Promise((resolve) => {
      handler.once(REPLICA_HANDLER_EVENT.REMOVAL_FAILED, resolve);
    });
    await handler.handleMessage({
      correlationId: CORRELATION_ID,
      payload: {
        type: ReplicaOperationMessageType.REMOVE_REPLICA,
        operationId: OPERATION_ID,
        partitionId: PARTITION_ID,
        replicaId: REPLICA_ID,
      },
    });
    await removalFailed;

    // Inject (1) 2 transient unavailable reads on owner.observeAuthority, then
    // (2) 2 transient unavailable reads on ReplicaStateMachine authoritative read
    // AFTER owner.release() already deleted the services row!
    const owner = handler.getReplicaCleanupTombstoneOwner();
    const baseObserveAuthority = owner.observeAuthority.bind(owner);
    let observeFailuresLeft = 2;
    owner.observeAuthority = async (rid) => {
      if (observeFailuresLeft > 0) {
        observeFailuresLeft -= 1;
        return Object.freeze({available: false, row: null, authority: null});
      }
      return baseObserveAuthority(rid);
    };

    const smGateway = handler.replicaStateMachine.getControlPlaneSystemTableGateway();
    const readMethod = typeof smGateway.readAuthoritativeRows === 'function' ?
      'readAuthoritativeRows' :
      'executeRead';
    const baseReadAuthoritative = smGateway[readMethod].bind(smGateway);
    let smUnavailableLeft = 2;
    let releaseSeen = false;
    const baseRelease = owner.release.bind(owner);
    owner.release = async (...args) => {
      const released = await baseRelease(...args);
      if (released === true) {
        releaseSeen = true;
      }
      return released;
    };
    smGateway[readMethod] = async (...args) => {
      if (releaseSeen && smUnavailableLeft > 0) {
        smUnavailableLeft -= 1;
        return {success: false, error: 'transient_control_plane_unavailable'};
      }
      return baseReadAuthoritative(...args);
    };

    releaseExternalPin();
    releaseExternalPin = null;

    await waitForCondition(
      () =>
        !fs.existsSync(dbPath) &&
        !cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID) &&
        handler.replicaStateMachine.getState(REPLICA_ID) === null &&
        handler.getLocalReplica(REPLICA_ID)?.status === ReplicaStatus.REMOVED,
      'online debt recovery survives both transient control-plane outages',
      2000,
    );

    t.equal(observeFailuresLeft, 0,
      'online debt recovery survived transient observeAuthority unavailability');
    t.equal(smUnavailableLeft, 0,
      'online debt recovery survived post-release state-machine read unavailability');
    t.equal(handler.localServices.has(REPLICA_ID), false,
      'localServices deleted cleanly inside serialized finalization lane');
    t.equal(handler.replicaStateMachine.getState(REPLICA_ID), null,
      'ReplicaStateMachine exited removing after post-release outage healed');
    t.equal(handler.getLocalReplica(REPLICA_ID)?.status, ReplicaStatus.REMOVED,
      'local replica marked REMOVED inside serialized lane');
  } finally {
    releaseExternalPin?.();
    await handler.shutdown();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

test('W2e: followerCatchupMarkerMatchesCleanup fails closed when replicaId or ' +
  'partitionId is missing, empty, or mismatched (never matches undefined === undefined)', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2-marker-strict-'));
  try {
    const checkpointsRoot = path.join(workDir, 'checkpoints', REPLICA_ID);
    const installDir = path.join(checkpointsRoot, RAFT_SNAPSHOT_INSTALL_DIRNAME);
    fs.mkdirSync(installDir, {recursive: true});
    const writeCatchupMarker = (createAuthority) => {
      writeAtomicDurable(path.join(installDir, RAFT_SNAPSHOT_INSTALL_MARKER_FILE), {
        state: RAFT_SNAPSHOT_INSTALL_STATE.REJECTED,
        installId: 'strict-marker-1',
        generationIndex: 9,
        rejectionReason: RAFT_SNAPSHOT_INSTALL_NO_REJECTION,
        kind: RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP,
        createAuthority,
        preInstallDigest: 'absent',
      });
    };

    // 1. Missing partitionId on marker must fail closed even when generation omits partitionId.
    writeCatchupMarker({replicaId: REPLICA_ID});
    const missingPart = inspectSnapshotInstallArtifactsForGeneration({
      checkpointsRoot,
      replicaId: REPLICA_ID,
      partitionId: undefined,
    });
    t.equal(missingPart.owned, undefined,
      'missing partitionId on marker fails closed (never undefined === undefined)');
    t.equal(missingPart.outcomes[0]?.outcome, 'generation_mismatch');

    // 2. Empty createAuthority (missing both fields) fails closed even if generation omits both.
    writeCatchupMarker({});
    const emptyAuth = inspectSnapshotInstallArtifactsForGeneration({
      checkpointsRoot,
      replicaId: undefined,
      partitionId: undefined,
    });
    t.equal(emptyAuth.owned, undefined,
      'empty createAuthority fails closed (never undefined === undefined)');
    t.equal(emptyAuth.outcomes[0]?.outcome, 'generation_mismatch');

    // 3. Wrong partitionId fails closed; exact non-empty {replicaId, partitionId} succeeds.
    writeCatchupMarker({replicaId: REPLICA_ID, partitionId: PARTITION_ID});
    const wrongPart = inspectSnapshotInstallArtifactsForGeneration({
      checkpointsRoot,
      replicaId: REPLICA_ID,
      partitionId: 'other-partition-p9',
    });
    t.equal(wrongPart.owned, undefined, 'mismatched partitionId fails closed');
    const exactMatch = inspectSnapshotInstallArtifactsForGeneration({
      checkpointsRoot,
      replicaId: REPLICA_ID,
      partitionId: PARTITION_ID,
    });
    t.equal(exactMatch.owned, true,
      'exact non-empty {replicaId, partitionId} matches follower catchup marker');
  } finally {
    fs.rmSync(workDir, {recursive: true, force: true});
  }
  t.end();
});
