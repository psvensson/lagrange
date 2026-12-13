import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';

import {AddressManager} from '../../src/address/address-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {SYSTEM_TABLE_NAME} from '../../src/bootstrap/system-table-schemas-constants.js';
import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {REPLICA_HANDLER_EVENT} from '../../src/node/replica-handler-constants.js';
import {OperationType, ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {ExecutorOutcomeEmitter} from '../../src/rebalancer/executor-outcome-emitter.js';
import {
  ReplicaOperationMessageType,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  ReplicaDispatchReplayReadiness,
} from '../../src/control-plane/replica-dispatch-replay-readiness.js';
import {
  REPLICA_DISPATCH_RECONCILE_CALLBACK_METHODS,
} from '../../src/control-plane/replica-dispatch-reconcile-callbacks.js';
import {
  buildDispatchRetryReadyNodeEvidence,
  isDispatchRetryOperation,
} from '../../src/control-plane/membership-publication-row-helpers.js';
import {
  isReplaceSourceRemovalReplayPhase,
} from '../../src/rebalancer/replica-operation-step-policy.js';
import {UNIFIED_SERVICE_TYPE} from '../../src/constants/index.js';
import {
  createCanonicalLifecycleServiceRow,
  createLifecycleCdcServiceForCache,
  createPartitionRow,
} from '../test-helpers/lifecycle-state-store.js';

const NODE_ID = 'rejoin-node-1';
const PEER_NODE_ID = 'rejoin-peer-2';
const PARTITION_ID = 'service_installations-p1';
const REPLICA_ID = 'replace-replica-removing-1';
const OPERATION_ID = 'op-service_installations-p1-101-0';
const CORRELATION_ID = 'corr-removing-rejoin-1';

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

function seedClusterRows(cache, {
  replicaId = REPLICA_ID,
  partitionId = PARTITION_ID,
  status = ReplicaStatus.ACTIVE,
  createdAt = Date.now(),
  updatedAt = createdAt,
} = {}) {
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
      status,
      address: `${NODE_ID}/partition/${replicaId}`,
      created_at: createdAt,
      updated_at: updatedAt,
    }),
  );
  cache.applySystemTableChange(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    'INSERT',
    {
      operation_id: OPERATION_ID,
      type: OperationType.REPLACE,
      partition_id: partitionId,
      target_node_id: PEER_NODE_ID,
      source_node_id: NODE_ID,
      workflow_step: WORKFLOW_STEP.STOPPING,
      completed_at: null,
      steps_history: JSON.stringify([{
        step: WORKFLOW_STEP.ACTIVE,
        sourceReplicaId: replicaId,
      }]),
      created_at: createdAt,
      updated_at: updatedAt,
    },
  );
}

function buildHandler(cache, dataDir) {
  const handler = new ReplicaHandler({
    nodeId: NODE_ID,
    systemTableCache: cache,
    cdcIntegrationService: createLifecycleCdcServiceForCache(cache),
    createPartitionService: async () => ({async shutdown() {}}),
    executorOutcomeEmitter: new ExecutorOutcomeEmitter({logger: console}),
    dataDir,
  });
  handler.logger = {debug() {}, info() {}, warn() {}, error() {}};
  handler.onlineCleanupRetryDelaysMs = [15, 15, 15, 15];
  return handler;
}

test('A1: pre-takeover failure after durable REMOVING row retries and settles ' +
  'retirement instead of stranding ReplicaStateMachine and services in removing', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-a-pretakeover-'));
  const cache = new SystemTableCache();
  seedClusterRows(cache);
  const handler = buildHandler(cache, dataDir);

  try {
    handler.initialize();
    await handler.removedReplicaCleanupDebtSweepTask;

    const dbPath = handler.getPartitionDbPath(PARTITION_ID, REPLICA_ID);
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    fs.writeFileSync(dbPath, 'replica-db-bytes');
    handler.localServices.set(REPLICA_ID, {
      partitionId: PARTITION_ID, replicaId: REPLICA_ID, async shutdown() {},
    });

    // Inject transient control-plane failure at takeoverRemovingRowForCleanupOrThrow
    // AFTER publishReplicaRetiringRow has already persisted services.status = 'removing'.
    const cleanupOwner = handler.getReplicaCleanupTombstoneOwner();
    handler.getReplicaCleanupTombstoneOwner = () => cleanupOwner;
    const baseTakeOver = cleanupOwner.takeoverRemoving.bind(cleanupOwner);
    let transientFailuresLeft = 2;
    cleanupOwner.takeoverRemoving = async (...args) => {
      if (transientFailuresLeft > 0) {
        transientFailuresLeft -= 1;
        throw new Error('transient_services_control_plane_unavailable');
      }
      return baseTakeOver(...args);
    };

    const removalFailed = new Promise((resolve) => {
      handler.once(REPLICA_HANDLER_EVENT.REMOVAL_FAILED, resolve);
    });
    await handler.handleMessage({
      correlationId: CORRELATION_ID,
      payload: {
        type: ReplicaOperationMessageType.REMOVE_REPLICA,
        operationType: OperationType.REPLACE,
        operationId: OPERATION_ID,
        partitionId: PARTITION_ID,
        replicaId: REPLICA_ID,
      },
    });
    await removalFailed;

    // Without remote REPLACE re-sending REMOVE_REPLICA (because sourceRow is
    // already 'removing'), local owner MUST retry and finish retiring cleanup!
    await waitForCondition(
      () =>
        !fs.existsSync(dbPath) &&
        !cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID) &&
        handler.replicaStateMachine.getState(REPLICA_ID) === null &&
        handler.getLocalReplica(REPLICA_ID)?.status === ReplicaStatus.REMOVED,
      'pre-takeover retiring debt finishes cleanup and removes services row',
      1500,
    );
    t.equal(transientFailuresLeft, 0, 'retried past both transient takeover failures');
  } finally {
    await handler.shutdown();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

test('A2: durable rejoin restart and repeated restart adopt stranded REMOVING ' +
  'services rows and settle cleanup once authority is available', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-a-restart-removing-'));
  const cache = new SystemTableCache();
  const createdAt = Date.now() - 5000;
  seedClusterRows(cache, {status: ReplicaStatus.REMOVING, createdAt});

  const dbPath = path.join(dataDir, 'partitions', PARTITION_ID, `${REPLICA_ID}.db`);
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  fs.writeFileSync(dbPath, 'stranded-removing-db');

  // First restart: control-plane authority temporarily unavailable -> MUST NOT
  // delete DB files or force-clear row; stays safely deferred even after the
  // retiring continuation actively attempts authoritative observation.
  const firstHandler = buildHandler(cache, dataDir);
  const firstSmGateway = firstHandler.replicaStateMachine.getControlPlaneSystemTableGateway();
  const readMethod = typeof firstSmGateway.readAuthoritativeRows === 'function' ?
    'readAuthoritativeRows' : 'executeRead';
  let readAttempts = 0;
  firstSmGateway[readMethod] = async () => {
    readAttempts += 1;
    return {
      success: false, error: 'authority_temporarily_unavailable',
    };
  };

  try {
    firstHandler.initialize();
    await firstHandler.removedReplicaCleanupDebtSweepTask;
    await waitForCondition(
      () => readAttempts >= 1,
      'retiring continuation actively attempts authoritative read under unavailable authority',
      1500,
    );
    t.ok(readAttempts >= 1, 'continuation attempted authoritative read against unavailable gateway');
    t.equal(fs.existsSync(dbPath), true,
      'unavailable authority never force-deletes on-disk DB files');
    t.equal(cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID)?.status,
      ReplicaStatus.REMOVING, 'unavailable authority preserves removing row');
  } finally {
    await firstHandler.shutdown();
  }

  // Second restart (repeated restart): authority is now available -> MUST adopt
  // the stranded REMOVING row and settle retirement & disk cleanup cleanly.
  const secondHandler = buildHandler(cache, dataDir);
  try {
    secondHandler.initialize();
    await secondHandler.removedReplicaCleanupDebtSweepTask;
    await waitForCondition(
      () =>
        !fs.existsSync(dbPath) &&
        !cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID) &&
        secondHandler.replicaStateMachine.getState(REPLICA_ID) === null,
      'repeated restart adopts stranded REMOVING row and completes cleanup',
      1500,
    );
    t.equal(fs.existsSync(dbPath), false, 'stranded DB file deleted after authorized takeover');
  } finally {
    await secondHandler.shutdown();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

test('A3: stale retiring retry refuses to delete an active successor generation ' +
  'with newer created_at', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-a-stale-gen-'));
  const cache = new SystemTableCache();
  const oldCreatedAt = Date.now() - 10_000;
  seedClusterRows(cache, {status: ReplicaStatus.ACTIVE, createdAt: oldCreatedAt});
  const handler = buildHandler(cache, dataDir);
  handler.onlineCleanupRetryDelaysMs = [40, 40, 40];

  try {
    handler.initialize();
    await handler.removedReplicaCleanupDebtSweepTask;

    const dbPath = handler.getPartitionDbPath(PARTITION_ID, REPLICA_ID);
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    fs.writeFileSync(dbPath, 'old-replica-bytes');
    handler.localServices.set(REPLICA_ID, {
      partitionId: PARTITION_ID, replicaId: REPLICA_ID, async shutdown() {},
    });

    const cleanupOwner = handler.getReplicaCleanupTombstoneOwner();
    handler.getReplicaCleanupTombstoneOwner = () => cleanupOwner;
    const baseTakeOver = cleanupOwner.takeoverRemoving.bind(cleanupOwner);
    let failedOnce = false;
    cleanupOwner.takeoverRemoving = async (...args) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error('transient_takeover_unavailable');
      }
      return baseTakeOver(...args);
    };

    const removalFailed = new Promise((resolve) => {
      handler.once(REPLICA_HANDLER_EVENT.REMOVAL_FAILED, resolve);
    });
    await handler.handleMessage({
      correlationId: CORRELATION_ID,
      payload: {
        type: ReplicaOperationMessageType.REMOVE_REPLICA,
        operationType: OperationType.REPLACE,
        operationId: OPERATION_ID,
        partitionId: PARTITION_ID,
        replicaId: REPLICA_ID,
      },
    });
    await removalFailed;
    t.equal(failedOnce, true, 'pre-takeover failed once');

    // Before retry runs, an active successor generation replaces the authoritative row and DB!
    const newerCreatedAt = oldCreatedAt + 15_000;
    await handler.cdcIntegrationService.updateSystemTableRow(
      SYSTEM_TABLE_NAME.SERVICES,
      {service_id: REPLICA_ID},
      {
        status: ReplicaStatus.ACTIVE,
        raft_role: 'voter',
        created_at: newerCreatedAt,
        updated_at: newerCreatedAt,
      },
    );
    fs.writeFileSync(dbPath, 'active-successor-bytes');

    await new Promise((resolve) => setTimeout(resolve, 160));
    t.equal(fs.readFileSync(dbPath, 'utf8'), 'active-successor-bytes',
      'stale retiring retry never deletes an active successor generation');
    t.equal(cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID)?.status,
      ReplicaStatus.ACTIVE, 'active successor services row preserved intact');
  } finally {
    await handler.shutdown();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

test('A3b: stale retiring retry refuses to delete a newer REMOVING successor ' +
  'generation with newer created_at', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-a-stale-removing-gen-'));
  const cache = new SystemTableCache();
  const oldCreatedAt = Date.now() - 20_000;
  seedClusterRows(cache, {status: ReplicaStatus.ACTIVE, createdAt: oldCreatedAt});
  const handler = buildHandler(cache, dataDir);
  handler.onlineCleanupRetryDelaysMs = [40, 40, 40];

  try {
    handler.initialize();
    await handler.removedReplicaCleanupDebtSweepTask;

    const dbPath = handler.getPartitionDbPath(PARTITION_ID, REPLICA_ID);
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    fs.writeFileSync(dbPath, 'old-gen-bytes');
    handler.localServices.set(REPLICA_ID, {
      partitionId: PARTITION_ID, replicaId: REPLICA_ID, async shutdown() {},
    });

    const cleanupOwner = handler.getReplicaCleanupTombstoneOwner();
    handler.getReplicaCleanupTombstoneOwner = () => cleanupOwner;
    const baseTakeOver = cleanupOwner.takeoverRemoving.bind(cleanupOwner);
    let failedOnce = false;
    cleanupOwner.takeoverRemoving = async (...args) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error('transient_takeover_unavailable');
      }
      return baseTakeOver(...args);
    };

    const removalFailed = new Promise((resolve) => {
      handler.once(REPLICA_HANDLER_EVENT.REMOVAL_FAILED, resolve);
    });
    await handler.handleMessage({
      correlationId: CORRELATION_ID,
      payload: {
        type: ReplicaOperationMessageType.REMOVE_REPLICA,
        operationType: OperationType.REPLACE,
        operationId: OPERATION_ID,
        partitionId: PARTITION_ID,
        replicaId: REPLICA_ID,
      },
    });
    await removalFailed;
    t.equal(failedOnce, true, 'pre-takeover failed once for older generation');

    // A newer generation replaces the authoritative row AND is itself REMOVING
    // with a newer created_at.
    const newerCreatedAt = oldCreatedAt + 15_000;
    await handler.cdcIntegrationService.updateSystemTableRow(
      SYSTEM_TABLE_NAME.SERVICES,
      {service_id: REPLICA_ID},
      {
        status: ReplicaStatus.REMOVING,
        created_at: newerCreatedAt,
        updated_at: newerCreatedAt,
        state_entered_at: newerCreatedAt,
      },
    );
    fs.writeFileSync(dbPath, 'newer-removing-gen-bytes');

    await new Promise((resolve) => setTimeout(resolve, 160));
    t.equal(fs.readFileSync(dbPath, 'utf8'), 'newer-removing-gen-bytes',
      'stale retiring retry refuses to delete newer REMOVING generation DB');
    const observed = await handler.replicaStateMachine
      .observeAuthoritativeReplicaLifecycle(REPLICA_ID);
    t.equal(observed.row?.created_at, newerCreatedAt,
      'newer REMOVING generation authoritative row preserved intact');
  } finally {
    await handler.shutdown();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

test('A4: dispatch replay and retry readiness wake STOPPING REPLACE operations on ' +
  'source restart and owner change across all policy consumers', async (t) => {
  t.equal(
    isReplaceSourceRemovalReplayPhase(OperationType.REPLACE, WORKFLOW_STEP.ACTIVE),
    true,
    'policy covers ACTIVE REPLACE',
  );
  t.equal(
    isReplaceSourceRemovalReplayPhase(OperationType.REPLACE, WORKFLOW_STEP.STOPPING),
    true,
    'policy covers STOPPING REPLACE',
  );
  t.equal(
    isReplaceSourceRemovalReplayPhase(OperationType.REMOVE, WORKFLOW_STEP.STOPPING),
    false,
    'policy does not broaden REMOVE STOPPING',
  );
  const operationRow = {
    operation_id: OPERATION_ID,
    type: OperationType.REPLACE,
    workflow_step: WORKFLOW_STEP.STOPPING,
    partition_id: PARTITION_ID,
    source_node_id: NODE_ID,
    target_node_id: PEER_NODE_ID,
  };
  const evidence = ReplicaDispatchReplayReadiness.prototype
    .buildDispatchReplayReadyNodeEvidence.call(
      {
        resolveReplicaOperationOwnerNodeId: (op) => op.target_node_id,
        isDispatchReplayCreateTargetRearmOperation: () => false,
      },
      operationRow,
    );
  t.equal(evidence.phase, 'active_replace_source_removal',
    'STOPPING REPLACE stays replayable on ready-node wakeup');
  t.same(evidence.sourceNodeIds, [NODE_ID],
    'source node restart wakes STOPPING REPLACE');
  t.same(evidence.ownerNodeIds, [PEER_NODE_ID],
    'owner node restart/change wakes STOPPING REPLACE');

  const retryOp = {
    type: OperationType.REPLACE,
    workflowStep: WORKFLOW_STEP.STOPPING,
    partitionId: PARTITION_ID,
    sourceNodeId: NODE_ID,
    targetNodeId: PEER_NODE_ID,
  };
  t.equal(isDispatchRetryOperation(retryOp), true,
    'membership publication retry index includes STOPPING REPLACE');
  const retryEvidence = buildDispatchRetryReadyNodeEvidence(retryOp);
  t.same(retryEvidence.sourceNodeIds, [NODE_ID],
    'membership publication retry index maps source node');
  t.same(retryEvidence.ownerNodeIds, [PEER_NODE_ID],
    'membership publication retry index maps owner node');
  t.equal(
    ReplicaDispatchReplayReadiness.prototype.isDispatchReplayableOperationRow.call(
      {isDispatchReplayCreateTargetRearmOperation: () => false},
      operationRow,
    ),
    true,
    'isDispatchReplayableOperationRow admits STOPPING REPLACE',
  );
  const replayReceiver = {
    isBootstrapTopologyDispatchDeferred: () => false,
    isDispatchReplayCreateTargetRearmOperation: () => false,
    isRuntimeTargetProgressWakeOperation: () => false,
  };
  t.equal(
    ReplicaDispatchReplayReadiness.prototype.shouldExecuteOperationFromDispatchReplay.call(
      replayReceiver,
      operationRow,
    ),
    true,
    'shouldExecuteOperationFromDispatchReplay admits partition STOPPING REPLACE',
  );
  t.equal(
    ReplicaDispatchReplayReadiness.prototype.shouldExecuteOperationFromDispatchReplay.call(
      replayReceiver,
      {...operationRow, entity_type: UNIFIED_SERVICE_TYPE.RUNTIME_SERVICE},
    ),
    false,
    'shouldExecuteOperationFromDispatchReplay does not re-dispatch runtime_service STOPPING REPLACE',
  );

  // End-to-end reconcileOperationDispatch -> rebalanceCoordinator.dispatchOperation reachability
  const dispatchedOperations = [];
  const reconcileReceiver = {
    started: true,
    nodeId: PEER_NODE_ID,
    systemTableCache: {get: () => operationRow},
    resolveOperationDispatchReconcileRow: async () => operationRow,
    isBootstrapTopologyDispatchDeferred: () => false,
    isDispatchReplayCreateTargetRearmOperation: () => false,
    isRuntimeTargetProgressWakeOperation: () => false,
    shouldExecuteOperationFromDispatchReplay(op, ctx) {
      return ReplicaDispatchReplayReadiness.prototype
        .shouldExecuteOperationFromDispatchReplay.call(this, op, ctx);
    },
    buildOperationFromRow: (row) => ({
      operationId: row.operation_id,
      type: row.type,
      workflowStep: row.workflow_step,
      partitionId: row.partition_id,
      sourceNodeId: row.source_node_id,
      targetNodeId: row.target_node_id,
    }),
    isReplicaOperationLocallyOwned: () => true,
    clearDeferredOperationDispatchRetry: () => {},
    operationDispatchDeferredRetries: new Map(),
    resetOperationDispatchDeferralBackoff: () => {},
    deferOperationDispatchRetry: () => false,
    dispatchFailureSignaturesByOperationId: new Map(),
    rebalanceCoordinator: {
      workflowOwner: null,
      dispatchOperation: async (operation) => {
        dispatchedOperations.push(operation);
        return {success: true};
      },
    },
    logger: {debug() {}, info() {}, warn() {}, error() {}},
  };
  await REPLICA_DISPATCH_RECONCILE_CALLBACK_METHODS.reconcileOperationDispatch.call(
    reconcileReceiver,
    OPERATION_ID,
    {row: operationRow},
    ['node_ready_dispatch_retry'],
  );
  t.equal(dispatchedOperations.length, 1,
    'reconcileOperationDispatch reaches rebalanceCoordinator.dispatchOperation for partition STOPPING REPLACE');
  t.equal(dispatchedOperations[0]?.operationId, OPERATION_ID,
    'dispatched exact STOPPING REPLACE operation to coordinator');
  t.end();
});

test('A5: delayed pre-takeover settlement followed by post-takeover cleanup ' +
  'failure hands off from RETIRING to CLEANUP phase without repeating takeover', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-a-handoff-'));
  const cache = new SystemTableCache();
  seedClusterRows(cache);
  const handler = buildHandler(cache, dataDir);

  try {
    handler.initialize();
    await handler.removedReplicaCleanupDebtSweepTask;

    const dbPath = handler.getPartitionDbPath(PARTITION_ID, REPLICA_ID);
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    fs.writeFileSync(dbPath, 'handoff-replica-bytes');
    handler.localServices.set(REPLICA_ID, {
      partitionId: PARTITION_ID, replicaId: REPLICA_ID, async shutdown() {},
    });

    const cleanupOwner = handler.getReplicaCleanupTombstoneOwner();
    handler.getReplicaCleanupTombstoneOwner = () => cleanupOwner;
    const baseTakeOver = cleanupOwner.takeoverRemoving.bind(cleanupOwner);
    let takeoverCalls = 0;
    let takeoverFailuresLeft = 2;
    cleanupOwner.takeoverRemoving = async (...args) => {
      takeoverCalls += 1;
      if (takeoverFailuresLeft > 0) {
        takeoverFailuresLeft -= 1;
        throw new Error('transient_takeover_unavailable');
      }
      return baseTakeOver(...args);
    };

    const baseCleanup = handler.cleanupRemovedReplicaLocalRuntime.bind(handler);
    let cleanupFailuresLeft = 1;
    handler.cleanupRemovedReplicaLocalRuntime = async (...args) => {
      if (cleanupFailuresLeft > 0) {
        cleanupFailuresLeft -= 1;
        throw new Error('transient_disk_busy');
      }
      return baseCleanup(...args);
    };

    const removalFailed = new Promise((resolve) => {
      handler.once(REPLICA_HANDLER_EVENT.REMOVAL_FAILED, resolve);
    });
    await handler.handleMessage({
      correlationId: CORRELATION_ID,
      payload: {
        type: ReplicaOperationMessageType.REMOVE_REPLICA,
        operationType: OperationType.REPLACE,
        operationId: OPERATION_ID,
        partitionId: PARTITION_ID,
        replicaId: REPLICA_ID,
      },
    });
    await removalFailed;

    await waitForCondition(
      () =>
        !fs.existsSync(dbPath) &&
        !cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID) &&
        handler.replicaStateMachine.getState(REPLICA_ID) === null &&
        handler.getLocalReplica(REPLICA_ID)?.status === ReplicaStatus.REMOVED,
      'delayed retiring takeover hands off to cleanup retry and completes',
      1500,
    );
    t.equal(takeoverFailuresLeft, 0, 'retried past both pre-takeover failures');
    t.equal(cleanupFailuresLeft, 0, 'retried past post-takeover cleanup failure');
    t.equal(takeoverCalls, 3, 'takeover succeeded once and was not repeated after handoff');
  } finally {
    await handler.shutdown();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});

test('A6: concurrent REMOVE_REPLICA during active retiring continuation does not ' +
  'corrupt localReplicas from REMOVED back to ACTIVE', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-a-concurrent-remove-'));
  const cache = new SystemTableCache();
  const createdAt = Date.now() - 5000;
  seedClusterRows(cache, {status: ReplicaStatus.REMOVING, createdAt});

  const dbPath = path.join(dataDir, 'partitions', PARTITION_ID, `${REPLICA_ID}.db`);
  fs.mkdirSync(path.dirname(dbPath), {recursive: true});
  fs.writeFileSync(dbPath, 'concurrent-removing-bytes');

  const handler = buildHandler(cache, dataDir);
  const cleanupOwner = handler.getReplicaCleanupTombstoneOwner();
  handler.getReplicaCleanupTombstoneOwner = () => cleanupOwner;
  const baseTakeOver = cleanupOwner.takeoverRemoving.bind(cleanupOwner);
  let takeoverBegan = false;
  let releaseTakeOver;
  cleanupOwner.takeoverRemoving = async (...args) => {
    takeoverBegan = true;
    await new Promise((r) => {
      releaseTakeOver = r;
    });
    return baseTakeOver(...args);
  };

  try {
    handler.initialize();
    await handler.removedReplicaCleanupDebtSweepTask;
    await waitForCondition(
      () => takeoverBegan,
      'startup retiring continuation enters takeoverRemoving',
      1500,
    );

    // Concurrent REMOVE_REPLICA arrives while startup retiring continuation is in flight.
    const response = await handler.handleMessage({
      correlationId: CORRELATION_ID,
      payload: {
        type: ReplicaOperationMessageType.REMOVE_REPLICA,
        operationType: OperationType.REPLACE,
        operationId: OPERATION_ID,
        partitionId: PARTITION_ID,
        replicaId: REPLICA_ID,
      },
    });
    t.equal(response.status, 'in_progress',
      'concurrent REMOVE_REPLICA observes active retiring continuation as in_progress');

    releaseTakeOver();
    await waitForCondition(
      () =>
        !fs.existsSync(dbPath) &&
        !cache.get(SYSTEM_TABLE_NAME.SERVICES, REPLICA_ID) &&
        handler.replicaStateMachine.getState(REPLICA_ID) === null,
      'retiring continuation completes cleanly',
      1500,
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    t.equal(handler.getLocalReplica(REPLICA_ID)?.status, ReplicaStatus.REMOVED,
      'localReplicas remains REMOVED and is never overwritten back to ACTIVE');
  } finally {
    releaseTakeOver?.();
    await handler.shutdown();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});
