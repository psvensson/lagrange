/**
 * Early node cleanup before SQLQueryEngine.shutdown(): automatic partition
 * split/merge evaluation gap reproduction and paired lifecycle invariants.
 *
 * Drives BOTH real SeedCleanupHandler.cleanup() and real
 * JoinCleanupHandler.cleanup() with a real SQLQueryEngine and an attached real
 * PartitionSplitMergeManager under fake time. Holds real intervening awaited
 * dependencies AFTER signalShutdownToQueryAndCdc() and BEFORE
 * sqlQueryEngine.shutdown(), and explicitly separates seed's earlier
 * settleInfrastructureAcquisitions() phase.
 */
import assert from 'node:assert/strict';
import {mock, test} from 'node:test';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {TABLES} from '../../src/constants/index.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  DEFAULT_SPLIT_STORAGE_THRESHOLD,
  OperationState,
  PartitionSplitMergeManager,
} from '../../src/partition/partition-split-merge-manager.js';
import {
  PRESSURE_WORK_CLASS,
} from '../../src/control-plane/pressure-governor.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  SPLIT_MERGE_EVENT,
} from '../../src/partition/partition-constants.js';
import {DEFAULT_TABLE_POLICY} from '../../src/policy/policy-constants.js';
import {
  SeedCleanupHandler,
} from '../../src/bootstrap/phases/seed-cleanup-handler.js';
import {
  JoinCleanupHandler,
} from '../../src/bootstrap/join-cleanup-handler.js';

const NODE_ID = 'node-early-cleanup-proof';
const TABLE_ID = 'tbl-orders';
const PARTITION_A = 'tbl-orders-p1';
const PARTITION_B = 'tbl-orders-p2';
const START_MS = 1_700_000_000_000;
const DEBOUNCE_MS = 1_000;
const PERIODIC_MS = 300_000;
const SPLIT_TRIGGER_BYTES = DEFAULT_SPLIT_STORAGE_THRESHOLD + 1;
const REQUEST_CONTEXT = Object.freeze({
  reasonCode: 'write_activity',
  partitionIds: [PARTITION_A],
});
const TEST_POLICY = Object.freeze({
  ...DEFAULT_TABLE_POLICY,
  targetReplicaCount: 3,
  minReplicaCount: 2,
});
const LATE_COMPLETION_PAYLOAD = Object.freeze({
  success: true,
  originalPartitionId: PARTITION_A,
  leftPartition: Object.freeze({partitionId: `${PARTITION_A}-left`}),
  rightPartition: Object.freeze({partitionId: `${PARTITION_A}-right`}),
});

await ConfigurationManager.getInstance().initialize({node: {id: NODE_ID}});
await LoggingService.getInstance().initialize({level: 'error'});

function createSilentLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function createSystemCache(partitionIds = [PARTITION_A], tableOverrides = {}) {
  const rows = {
    [TABLES.TABLES]: [{
      table_id: TABLE_ID,
      table_name: 'orders',
      active_partition_version: 1,
      ...tableOverrides,
    }],
    [TABLES.PARTITIONS]: partitionIds.map((partitionId) => ({
      partition_id: partitionId,
      table_id: TABLE_ID,
      state: 'NORMAL',
      leader_node_id: NODE_ID,
      partition_version: 1,
    })),
  };
  return {
    rows,
    getAll: (name) => rows[name] ?? [],
    find: (name, predicate) => (rows[name] ?? []).find(predicate),
    get: () => null,
  };
}

function armedTimerCount(manager) {
  return [
    manager.evaluationTimer,
    manager.requestedEvaluationTimer,
    manager.deferredRetryEvaluationTimer,
  ].filter(Boolean).length;
}

async function flushMicrotasks() {
  await new Promise(setImmediate);
  await new Promise(setImmediate);
}

async function advanceFakeTime(ms) {
  if (ms > 0) {
    mock.timers.tick(ms);
  }
  await flushMicrotasks();
}

/**
 * Create a real SQLQueryEngine + attached real PartitionSplitMergeManager with
 * canonical timeline instrumentation:
 * [signal, timer, executorEntry, enteredResult, finalSqlShutdown, lateCompletion]
 */
function createSqlPartitionHarness(options = {}) {
  const systemCache = options.systemCache || createSystemCache(options.partitionIds);
  const timeline = [];
  const detailEvents = [];
  const executorEntries = [];
  const enteredResults = [];
  const lateCompletions = [];
  let scanCount = 0;
  let workflowShutdownCalls = 0;
  let txDrainCalls = 0;
  let tableCreationShutdownCalls = 0;
  let heldInventoryPromise = null;

  const engine = new SQLQueryEngine({
    nodeId: NODE_ID,
    systemCache,
    migrationAutoWire: false,
    autoStartDistributedTransactionRecovery: false,
  });

  const origMarkExecutor = engine.queryExecutor.markShuttingDown.bind(engine.queryExecutor);
  engine.queryExecutor.markShuttingDown = (...args) => {
    const firstSignal = !engine.queryExecutor.isShuttingDownRequested();
    if (firstSignal) {
      timeline.push('signal');
    }
    detailEvents.push('queryExecutor.markShuttingDown');
    return origMarkExecutor(...args);
  };

  if (engine.managedSplitWorkflow) {
    const origWorkflowShutdown =
      engine.managedSplitWorkflow.shutdown.bind(engine.managedSplitWorkflow);
    engine.managedSplitWorkflow.shutdown = (...args) => {
      workflowShutdownCalls += 1;
      detailEvents.push('managedSplitWorkflow.shutdown');
      return origWorkflowShutdown(...args);
    };
  }

  const origTxDrain = engine.transactionCoordinator
    .awaitAllPendingTransactionRecordWork?.bind(engine.transactionCoordinator);
  engine.transactionCoordinator.awaitAllPendingTransactionRecordWork = async (...args) => {
    txDrainCalls += 1;
    detailEvents.push('transactionCoordinator.drain');
    return origTxDrain ? origTxDrain(...args) : undefined;
  };

  const origTableShutdown =
    engine.tableCreationService.shutdown.bind(engine.tableCreationService);
  engine.tableCreationService.shutdown = async (...args) => {
    tableCreationShutdownCalls += 1;
    detailEvents.push('tableCreationService.shutdown');
    return origTableShutdown(...args);
  };

  const origEngineShutdown = engine.shutdown.bind(engine);
  engine.shutdown = async (...args) => {
    timeline.push('finalSqlShutdown');
    detailEvents.push('sqlQueryEngine.shutdown');
    return origEngineShutdown(...args);
  };

  const manager = options.attachManager === false ? null : new PartitionSplitMergeManager({
    nodeId: NODE_ID,
    maxAutoExecuteSplitsPerEvaluation: options.maxAutoExecuteSplitsPerEvaluation ?? 1,
    listPartitions: async (...args) => {
      scanCount += 1;
      const partitions = await engine.listManagedSplitPartitions(...args);
      if (heldInventoryPromise) {
        await heldInventoryPromise;
      }
      return partitions;
    },
    listOutstandingSplitProposals: (...args) =>
      engine.listOutstandingManagedSplitProposals(...args),
    getPartitionMetrics: async () => ({
      sizeBytes: options.sizeBytes ?? SPLIT_TRIGGER_BYTES,
      queriesPerMinute: null,
    }),
    tablePolicyService: {
      getPolicyForPartition: async () => ({...TEST_POLICY}),
    },
    pressureGovernor: {
      configure() {},
      evaluate: () => ({action: 'allow', retryAfterMs: 0}),
    },
    executeSplitCandidate: async (partitionId, execOptions) => {
      const entry = {
        partitionId,
        atMs: Date.now() - START_MS,
        isContinuation: Boolean(execOptions?.isContinuation),
      };
      executorEntries.push(entry);
      timeline.push('executorEntry');
      detailEvents.push(`executorEntry:${partitionId}`);
      const result = options.onExecuteSplit ?
        await options.onExecuteSplit(partitionId, execOptions) :
        {success: true, partitionId, workflowId: `wf-${partitionId}`};
      enteredResults.push(result);
      timeline.push('enteredResult');
      detailEvents.push(`enteredResult:${partitionId}`);
      return result;
    },
  });

  if (manager) {
    const origEval = manager.evaluateAllPartitions.bind(manager);
    manager.evaluateAllPartitions = async (preflightOptions = {}) => {
      const trigger = preflightOptions?.triggerReason;
      if (trigger === 'reactive_request' || trigger === 'periodic_timer') {
        timeline.push('timer');
        detailEvents.push(`timer:${trigger}`);
      }
      return origEval(preflightOptions);
    };
    engine.setPartitionSplitMergeManager(manager);
    if (engine.managedSplitWorkflow) {
      engine.managedSplitWorkflow.splitCompletionListener = (result) => {
        manager.emit(SPLIT_MERGE_EVENT.SPLIT_COMPLETED, result);
      };
    }
    manager.on(SPLIT_MERGE_EVENT.SPLIT_COMPLETED, (payload) => {
      lateCompletions.push(payload);
      timeline.push('lateCompletion');
      detailEvents.push('lateCompletion');
    });
  }

  const cdc = {
    sqlQueryEngine: engine,
    markShuttingDownCount: 0,
    listenersRemoved: false,
    markShuttingDown() {
      this.markShuttingDownCount += 1;
      detailEvents.push('cdc.markShuttingDown');
    },
    removeAllListeners() {
      this.listenersRemoved = true;
      detailEvents.push('cdc.removeAllListeners');
    },
  };

  return {
    engine,
    manager,
    cdc,
    systemCache,
    timeline,
    detailEvents,
    executorEntries,
    enteredResults,
    lateCompletions,
    getScanCount: () => scanCount,
    getWorkflowShutdownCalls: () => workflowShutdownCalls,
    getTxDrainCalls: () => txDrainCalls,
    getTableCreationShutdownCalls: () => tableCreationShutdownCalls,
    setHeldInventoryPromise(promise) {
      heldInventoryPromise = promise;
    },
    emitLateCompletion(payload = LATE_COMPLETION_PAYLOAD) {
      engine.managedSplitWorkflow?.splitCompletionListener?.(payload);
    },
  };
}

function buildSeedHandler(harness, overrides = {}) {
  const noop = () => {};
  const asyncNoop = async () => {};
  const nullFn = () => null;
  let isShuttingDown = false;
  let releasedEngine = undefined;
  let sqlEngineRef = Object.hasOwn(overrides, 'sqlQueryEngine') ?
    overrides.sqlQueryEngine : harness.engine;
  let cdcRef = Object.hasOwn(overrides, 'cdcIntegrationService') ?
    overrides.cdcIntegrationService : harness.cdc;
  let rebalanceCoord = overrides.rebalanceCoordinator ?? {
    shutdown: async () => {
      harness.detailEvents.push('rebalanceCoordinator.shutdown');
    },
  };

  const handler = new SeedCleanupHandler({
    delegates: {
      getNodeId: () => NODE_ID,
      getLogger: () => createSilentLogger(),
      setIsShuttingDown: (value) => {
        isShuttingDown = value;
        harness.detailEvents.push(`seed.setIsShuttingDown:${value}`);
      },
      settleInfrastructureAcquisitions: overrides.settleInfrastructureAcquisitions || (async () => {
        harness.detailEvents.push('seed.settleInfrastructureAcquisitions');
      }),
      getMessageGroupServices: () => new Map(),
      getPartitionServices: () => new Map(),
      clearNodeReadyRebalanceState: () => {
        harness.detailEvents.push('seed.clearNodeReadyRebalanceState');
      },
      stopUnifiedLifecycleOwners: () => {
        harness.detailEvents.push('seed.stopUnifiedLifecycleOwners');
      },
      getRebalanceCoordinator: () => rebalanceCoord,
      clearRebalanceCoordinator: () => {
        rebalanceCoord = null;
        harness.detailEvents.push('seed.clearRebalanceCoordinator');
      },
      getLatencyTopology: nullFn,
      setLatencyTopology: noop,
      getServiceRuntimeLifecycle: () => overrides.serviceRuntimeLifecycle || {
        shutdown: async () => {
          harness.detailEvents.push('seed.serviceRuntimeLifecycle.shutdown');
        },
      },
      clearRuntimeServiceHandler: overrides.clearRuntimeServiceHandler || (async () => {
        harness.detailEvents.push('seed.clearRuntimeServiceHandler');
      }),
      stopAndClearControlPlaneServices: () => {
        harness.detailEvents.push('seed.stopAndClearControlPlaneServices');
      },
      clearRpcClient: overrides.clearRpcClient || (async () => {
        harness.detailEvents.push('seed.clearRpcClient');
      }),
      getCdcIntegrationService: () => cdcRef,
      getSqlQueryEngine: () => sqlEngineRef,
      releaseSqlQueryEngine: (released) => {
        releasedEngine = released;
        if (sqlEngineRef === released) {
          sqlEngineRef = null;
        }
        harness.detailEvents.push('seed.releaseSqlQueryEngine');
      },
      clearReplicaStateMachine: asyncNoop,
      getSystemTableWriter: nullFn,
      setSystemTableWriter: noop,
      clearEpochManager: noop,
      clearReplicaHandler: asyncNoop,
      getMessageRouter: nullFn,
      resetPartitionReplicas: noop,
      resetMessageGroupReplicas: noop,
      getTransport: nullFn,
      setTransport: noop,
      setMessageRouter: noop,
      closeOriginalSeedAttempt: noop,
    },
  });

  return {
    handler,
    getIsShuttingDown: () => isShuttingDown,
    getReleasedEngine: () => releasedEngine,
    getSqlEngineRef: () => sqlEngineRef,
    setCdcRef: (value) => {
      cdcRef = value;
    },
  };
}

function buildJoinHandler(harness, overrides = {}) {
  const noop = () => {};
  const nullFn = () => null;
  let cdcRef = Object.hasOwn(overrides, 'cdcIntegrationService') ?
    overrides.cdcIntegrationService : harness.cdc;
  const sqlEngineRef = Object.hasOwn(overrides, 'sqlQueryEngine') ?
    overrides.sqlQueryEngine : harness.engine;
  let rebalanceCoord = overrides.rebalanceCoordinator ?? {
    controlPlaneReadinessService: overrides.readinessService || {
      shutdown: async () => {
        harness.detailEvents.push('join.readinessService.shutdown');
      },
      membershipPublicationService: {
        stopOwnerMembershipDriver: () => {
          harness.detailEvents.push('join.stopOwnerMembershipDriver');
        },
      },
    },
    shutdown: async () => {
      harness.detailEvents.push('join.rebalanceCoordinator.shutdown');
    },
  };
  let replicaHandler = overrides.replicaHandler ?? {
    unregisterFromRouter: noop,
    shutdown: async () => {
      harness.detailEvents.push('join.replicaHandler.shutdown');
    },
  };
  let rpcClient = overrides.rpcClient ?? {
    shutdown: async () => {
      harness.detailEvents.push('join.rpcClient.shutdown');
    },
  };

  // Match real NodeJoiningService._buildJoinCleanupDelegates() by default
  // (engine discovered via cdcIntegrationService.sqlQueryEngine), while also
  // allowing explicit getSqlQueryEngine when requested.
  const delegates = {
    getLogger: () => createSilentLogger(),
    getMessageGroupServices: () => new Map(),
    getPartitionServices: () => new Map(),
    stopJoiningLifecycleOwners: () => {
      harness.detailEvents.push('join.stopJoiningLifecycleOwners');
    },
    getRebalanceCoordinator: () => rebalanceCoord,
    setRebalanceCoordinator: (value) => {
      rebalanceCoord = value;
    },
    getLatencyTopology: nullFn,
    setLatencyTopology: noop,
    getMessageRouter: nullFn,
    setMessageRouter: noop,
    getTransport: nullFn,
    setTransport: noop,
    releaseReplicaLifecycleOwner: nullFn,
    getReplicaHandler: () => replicaHandler,
    setReplicaHandler: (value) => {
      replicaHandler = value;
    },
    getReplicaStateMachine: nullFn,
    setReplicaStateMachine: noop,
    getServiceRuntimeLifecycle: () => overrides.serviceRuntimeLifecycle || {
      shutdown: async () => {
        harness.detailEvents.push('join.serviceRuntimeLifecycle.shutdown');
      },
    },
    getRpcClient: () => rpcClient,
    setRpcClient: (value) => {
      rpcClient = value;
    },
    getCdcIntegrationService: () => cdcRef,
    setCdcIntegrationService: (value) => {
      cdcRef = value;
      harness.detailEvents.push(`join.setCdcIntegrationService:${value === null ? 'null' : 'set'}`);
    },
    getHeartbeatService: nullFn,
    setHeartbeatService: noop,
    getLeaseService: nullFn,
    setLeaseService: noop,
    getEndpointService: nullFn,
    setEndpointService: noop,
    getDispatchService: nullFn,
    setDispatchService: noop,
    setControlPlaneSystemTableGateway: noop,
  };
  if (overrides.includeGetSqlQueryEngine === true) {
    delegates.getSqlQueryEngine = () => sqlEngineRef;
  }

  const handler = new JoinCleanupHandler({nodeId: NODE_ID, delegates});
  return {
    handler,
    getCdcRef: () => cdcRef,
    setRpcClient: (value) => {
      rpcClient = value;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. SeedCleanupHandler.cleanup() — queued & periodic evaluation gap
// ---------------------------------------------------------------------------
test('SeedCleanupHandler.cleanup() stops queued and periodic partition ' +
  'evaluation at early signal before held intervening waits', async () => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START_MS,
  });
  let harness;
  try {
    harness = createSqlPartitionHarness();
    const {engine, manager, cdc, timeline} = harness;
    const enteredRebalancerWait = Promise.withResolvers();
    const releaseRebalancerWait = Promise.withResolvers();

    // Queue a reactive evaluation alongside the auto-started periodic timer.
    manager.requestEvaluation(REQUEST_CONTEXT);
    assert.equal(armedTimerCount(manager), 2, 'periodic + reactive timers armed');

    const seed = buildSeedHandler(harness, {
      rebalanceCoordinator: {
        shutdown: async () => {
          harness.detailEvents.push('rebalanceCoordinator.shutdown.enter');
          enteredRebalancerWait.resolve();
          await releaseRebalancerWait.promise;
          harness.detailEvents.push('rebalanceCoordinator.shutdown.exit');
        },
      },
    });

    const cleanupPromise = seed.handler.cleanup();
    await enteredRebalancerWait.promise;

    // Intervening wait is held AFTER signalShutdownToQueryAndCdc() and BEFORE
    // sqlQueryEngine.shutdown(). Verify full SQL disposal has NOT moved early.
    assert.equal(cdc.markShuttingDownCount, 1, 'CDC marked shutting down at signal');
    assert.equal(engine.queryExecutor.isShuttingDownRequested(), true,
      'QueryExecutor marked shutting down at signal');
    assert.equal(engine.isShutDown, false,
      'full SQL disposal must not run before intervening waits settle');
    assert.equal(harness.getWorkflowShutdownCalls(), 0,
      'workflow teardown must remain in final sqlQueryEngine.shutdown()');
    assert.equal(harness.getTxDrainCalls(), 0,
      'transaction drain must remain in final sqlQueryEngine.shutdown()');
    assert.equal(cdc.sqlQueryEngine, engine,
      'CDC retains sqlQueryEngine reference until final SQL shutdown');

    const isShutdownDuringWait = manager.isShutdown;
    const timersDuringWait = armedTimerCount(manager);

    // Advance fake time across BOTH reactive debounce and periodic interval
    // while quiesceRebalancers() is still awaiting rebalanceCoordinator.shutdown().
    await advanceFakeTime(DEBOUNCE_MS);
    await advanceFakeTime(PERIODIC_MS);

    releaseRebalancerWait.resolve();
    await cleanupPromise;
    harness.emitLateCompletion();

    assert.deepEqual(
      timeline,
      ['signal', 'finalSqlShutdown', 'lateCompletion'],
      'expected zero post-signal timers or executor entries before final SQL ' +
        `shutdown; observed timeline=${JSON.stringify(timeline)} ` +
        `isShutdownDuringWait=${isShutdownDuringWait} ` +
        `timersDuringWait=${timersDuringWait}`,
    );
    assert.equal(isShutdownDuringWait, true,
      'manager stopped immediately at early signal before intervening wait');
    assert.equal(timersDuringWait, 0,
      'all automatic timers cleared at early signal before intervening wait');
    assert.equal(harness.executorEntries.length, 0,
      'zero split executor entries after early signal');
  } finally {
    harness?.manager?.shutdown();
    mock.timers.reset();
    mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------
// 2. SeedCleanupHandler.cleanup() — held inventory scan resolving during wait
// ---------------------------------------------------------------------------
test('SeedCleanupHandler.cleanup() suppresses a held partition inventory ' +
  'scan resolving during held intervening wait', async () => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START_MS,
  });
  let harness;
  try {
    harness = createSqlPartitionHarness();
    const {manager, timeline} = harness;
    const inventoryHold = Promise.withResolvers();
    const enteredLifecycleWait = Promise.withResolvers();
    const releaseLifecycleWait = Promise.withResolvers();

    harness.setHeldInventoryPromise(inventoryHold.promise);
    const inFlightEval = manager.evaluateAllPartitions();
    await flushMicrotasks();
    assert.equal(harness.getScanCount(), 1, 'held scan paused in listPartitions()');
    assert.equal(manager.state, OperationState.EVALUATING);

    const seed = buildSeedHandler(harness, {
      serviceRuntimeLifecycle: {
        shutdown: async () => {
          harness.detailEvents.push('serviceRuntimeLifecycle.shutdown.enter');
          enteredLifecycleWait.resolve();
          await releaseLifecycleWait.promise;
          harness.detailEvents.push('serviceRuntimeLifecycle.shutdown.exit');
        },
      },
    });

    const cleanupPromise = seed.handler.cleanup();
    await enteredLifecycleWait.promise;

    // Resolve the held inventory scan WHILE cleanup is still awaiting
    // serviceRuntimeLifecycle.shutdown() (post-signal, pre-SQL-shutdown).
    inventoryHold.resolve();
    const evalResult = await inFlightEval;
    await advanceFakeTime(DEBOUNCE_MS);

    releaseLifecycleWait.resolve();
    await cleanupPromise;
    harness.emitLateCompletion();

    assert.deepEqual(
      timeline,
      ['signal', 'finalSqlShutdown', 'lateCompletion'],
      'held scan must not enter executor during post-signal intervening wait; ' +
        `observed timeline=${JSON.stringify(timeline)}`,
    );
    assert.deepEqual(evalResult.executedSplits, []);
    assert.deepEqual(evalResult.splitDeferred, []);
    assert.deepEqual(evalResult.splitErrors, []);
    assert.equal(manager.state, OperationState.IDLE);
  } finally {
    harness?.manager?.shutdown();
    mock.timers.reset();
    mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------
// 3. JoinCleanupHandler.cleanup() — queued & periodic evaluation gap
// ---------------------------------------------------------------------------
test('JoinCleanupHandler.cleanup() stops queued and periodic partition ' +
  'evaluation at early signal before held intervening waits', async () => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START_MS,
  });
  let harness;
  try {
    harness = createSqlPartitionHarness();
    const {engine, manager, cdc, timeline} = harness;
    const enteredReadinessWait = Promise.withResolvers();
    const releaseReadinessWait = Promise.withResolvers();
    let replicaSawEngineRef = null;

    manager.requestEvaluation(REQUEST_CONTEXT);
    assert.equal(armedTimerCount(manager), 2, 'periodic + reactive timers armed');

    const join = buildJoinHandler(harness, {
      readinessService: {
        shutdown: async () => {
          harness.detailEvents.push('join.readinessService.shutdown.enter');
          enteredReadinessWait.resolve();
          await releaseReadinessWait.promise;
          harness.detailEvents.push('join.readinessService.shutdown.exit');
        },
        membershipPublicationService: {
          stopOwnerMembershipDriver: () => {
            harness.detailEvents.push('join.stopOwnerMembershipDriver');
          },
        },
      },
      replicaHandler: {
        unregisterFromRouter() {},
        shutdown: async () => {
          replicaSawEngineRef = cdc.sqlQueryEngine;
          harness.detailEvents.push('join.replicaHandler.shutdown');
        },
      },
    });

    const cleanupPromise = join.handler.cleanup();
    await enteredReadinessWait.promise;

    assert.equal(cdc.markShuttingDownCount, 1, 'CDC marked shutting down at signal');
    assert.equal(engine.queryExecutor.isShuttingDownRequested(), true,
      'QueryExecutor marked shutting down at signal');
    assert.equal(engine.isShutDown, false,
      'full SQL disposal must not run before join intervening waits');
    assert.equal(harness.getWorkflowShutdownCalls(), 0);
    assert.equal(harness.getTxDrainCalls(), 0);

    const isShutdownDuringWait = manager.isShutdown;
    const timersDuringWait = armedTimerCount(manager);

    // Advance fake time across debounce + periodic interval while
    // shutdownReadinessAndPublicationServices() is held.
    await advanceFakeTime(DEBOUNCE_MS);
    await advanceFakeTime(PERIODIC_MS);

    releaseReadinessWait.resolve();
    await cleanupPromise;
    harness.emitLateCompletion();

    assert.equal(replicaSawEngineRef, engine,
      'replicaHandler.shutdown() still observes intact sqlQueryEngine reference');
    assert.deepEqual(
      timeline,
      ['signal', 'finalSqlShutdown', 'lateCompletion'],
      'expected zero post-signal timers or executor entries before final SQL ' +
        `shutdown on join cleanup; observed timeline=${JSON.stringify(timeline)} ` +
        `isShutdownDuringWait=${isShutdownDuringWait} ` +
        `timersDuringWait=${timersDuringWait}`,
    );
    assert.equal(isShutdownDuringWait, true);
    assert.equal(timersDuringWait, 0);
    assert.equal(harness.executorEntries.length, 0);
  } finally {
    harness?.manager?.shutdown();
    mock.timers.reset();
    mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------
// 4. JoinCleanupHandler.cleanup() — held inventory scan resolving during wait
// ---------------------------------------------------------------------------
test('JoinCleanupHandler.cleanup() suppresses a held partition inventory ' +
  'scan resolving during held releaseReplicaLifecycleOwner wait', async () => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START_MS,
  });
  let harness;
  try {
    harness = createSqlPartitionHarness();
    const {manager, timeline} = harness;
    const inventoryHold = Promise.withResolvers();
    const enteredReplicaWait = Promise.withResolvers();
    const releaseReplicaWait = Promise.withResolvers();

    harness.setHeldInventoryPromise(inventoryHold.promise);
    const inFlightEval = manager.evaluateAllPartitions();
    await flushMicrotasks();
    assert.equal(harness.getScanCount(), 1);
    assert.equal(manager.state, OperationState.EVALUATING);

    const join = buildJoinHandler(harness, {
      includeGetSqlQueryEngine: true,
      replicaHandler: {
        unregisterFromRouter() {},
        shutdown: async () => {
          harness.detailEvents.push('join.replicaHandler.shutdown.enter');
          enteredReplicaWait.resolve();
          await releaseReplicaWait.promise;
          harness.detailEvents.push('join.replicaHandler.shutdown.exit');
        },
      },
    });

    const cleanupPromise = join.handler.cleanup();
    await enteredReplicaWait.promise;

    inventoryHold.resolve();
    const evalResult = await inFlightEval;
    await advanceFakeTime(DEBOUNCE_MS);

    releaseReplicaWait.resolve();
    await cleanupPromise;
    harness.emitLateCompletion();

    assert.deepEqual(
      timeline,
      ['signal', 'finalSqlShutdown', 'lateCompletion'],
      'held scan must not enter executor during join post-signal wait; ' +
        `observed timeline=${JSON.stringify(timeline)}`,
    );
    assert.deepEqual(evalResult.executedSplits, []);
    assert.deepEqual(evalResult.splitDeferred, []);
    assert.deepEqual(evalResult.splitErrors, []);
    assert.equal(manager.state, OperationState.IDLE);
  } finally {
    harness?.manager?.shutdown();
    mock.timers.reset();
    mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------
// 5. Phase-separation control: seed's pre-signal settleInfrastructureAcquisitions
// ---------------------------------------------------------------------------
test('SeedCleanupHandler.cleanup() keeps pre-signal ' +
  'settleInfrastructureAcquisitions strictly separate from the post-signal ' +
  'cutoff', async () => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START_MS,
  });
  let harness;
  try {
    harness = createSqlPartitionHarness();
    const {engine, manager, cdc, timeline, detailEvents} = harness;
    const enteredInfraSettle = Promise.withResolvers();
    const releaseInfraSettle = Promise.withResolvers();
    const enteredRebalancerWait = Promise.withResolvers();
    const releaseRebalancerWait = Promise.withResolvers();

    manager.requestEvaluation(REQUEST_CONTEXT);
    const seed = buildSeedHandler(harness, {
      settleInfrastructureAcquisitions: async () => {
        detailEvents.push('seed.infraSettle.enter');
        enteredInfraSettle.resolve();
        await releaseInfraSettle.promise;
        detailEvents.push('seed.infraSettle.exit');
      },
      rebalanceCoordinator: {
        shutdown: async () => {
          detailEvents.push('seed.rebalancerWait.enter');
          enteredRebalancerWait.resolve();
          await releaseRebalancerWait.promise;
          detailEvents.push('seed.rebalancerWait.exit');
        },
      },
    });

    const cleanupPromise = seed.handler.cleanup();
    await enteredInfraSettle.promise;

    // During settleInfrastructureAcquisitions(), cleanup has revoked seed
    // acquisition (setIsShuttingDown(true)) but has NOT reached
    // signalShutdownToQueryAndCdc() yet.
    assert.equal(seed.getIsShuttingDown(), true,
      'setIsShuttingDown(true) runs before settleInfrastructureAcquisitions()');
    assert.equal(cdc.markShuttingDownCount, 0,
      'CDC is not signaled during pre-signal settleInfrastructureAcquisitions()');
    assert.equal(engine.queryExecutor.isShuttingDownRequested(), false,
      'QueryExecutor is not signaled during pre-signal settleInfrastructureAcquisitions()');
    assert.equal(manager.isShutdown, false,
      'PartitionSplitMergeManager is not stopped during pre-signal phase');

    // A timer firing during settleInfrastructureAcquisitions() happens strictly
    // BEFORE signalShutdownToQueryAndCdc().
    await advanceFakeTime(DEBOUNCE_MS);
    assert.deepEqual(
      timeline,
      ['timer', 'executorEntry', 'enteredResult'],
      'pre-signal timer/entry occurs strictly before signal',
    );

    // Release pre-signal settlement -> signal fires -> pause on post-signal wait.
    releaseInfraSettle.resolve();
    await enteredRebalancerWait.promise;

    const infraExitIdx = detailEvents.indexOf('seed.infraSettle.exit');
    const cdcSignalIdx = detailEvents.indexOf('cdc.markShuttingDown');
    const execSignalIdx = detailEvents.indexOf('queryExecutor.markShuttingDown');
    const rebalancerIdx = detailEvents.indexOf('seed.rebalancerWait.enter');
    assert.ok(infraExitIdx >= 0 && cdcSignalIdx > infraExitIdx,
      'CDC signal follows settleInfrastructureAcquisitions()');
    assert.ok(execSignalIdx > cdcSignalIdx && rebalancerIdx > execSignalIdx,
      'QueryExecutor signal follows CDC signal and precedes quiesceRebalancers()');
    assert.equal(engine.isShutDown, false,
      'SQLQueryEngine.shutdown() still waits behind quiesceRebalancers()');

    releaseRebalancerWait.resolve();
    await cleanupPromise;
    assert.equal(engine.isShutDown, true);
  } finally {
    harness?.manager?.shutdown();
    mock.timers.reset();
    mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------
// 6. Paired invariant: entered work completes with actual result, unentered
//    candidate blocked at signal, listeners survive until explicit disposal
// ---------------------------------------------------------------------------
for (const mode of ['seed', 'join']) {
  test(`${mode} cleanup preserves entered executor result, blocks unentered ` +
    'second candidate at early signal, and keeps listeners until explicit ' +
    'disposal', async () => {
    mock.timers.enable({
      apis: ['Date', 'setTimeout', 'setInterval'],
      now: START_MS,
    });
    let harness;
    try {
      const firstEntered = Promise.withResolvers();
      const releaseFirst = Promise.withResolvers();
      const firstActualResult = {
        success: true,
        partitionId: PARTITION_A,
        workflowId: `wf-entered-${mode}`,
      };
      harness = createSqlPartitionHarness({
        partitionIds: [PARTITION_A, PARTITION_B],
        maxAutoExecuteSplitsPerEvaluation: 2,
        onExecuteSplit: async (partitionId) => {
          if (partitionId === PARTITION_A) {
            firstEntered.resolve();
            return releaseFirst.promise;
          }
          return {success: true, partitionId, workflowId: `wf-unwanted-${mode}`};
        },
      });
      const {manager, timeline} = harness;
      const deferredEvents = [];
      const evalCompletedEvents = [];
      manager.on(SPLIT_MERGE_EVENT.SPLIT_DEFERRED, (ev) => deferredEvents.push(ev));
      manager.on(SPLIT_MERGE_EVENT.EVALUATION_COMPLETED, (ev) => evalCompletedEvents.push(ev));

      // Enter PARTITION_A BEFORE cleanup begins.
      const inFlightEval = manager.evaluateAllPartitions();
      await firstEntered.promise;
      assert.deepEqual(
        harness.executorEntries.map((entry) => entry.partitionId),
        [PARTITION_A],
        'first candidate already entered before cleanup',
      );

      const enteredWait = Promise.withResolvers();
      const releaseWait = Promise.withResolvers();
      const cleanupPromise = mode === 'seed' ?
        buildSeedHandler(harness, {
          rebalanceCoordinator: {
            shutdown: async () => {
              enteredWait.resolve();
              await releaseWait.promise;
            },
          },
        }).handler.cleanup() :
        buildJoinHandler(harness, {
          replicaHandler: {
            unregisterFromRouter() {},
            shutdown: async () => {
              enteredWait.resolve();
              await releaseWait.promise;
            },
          },
        }).handler.cleanup();

      await enteredWait.promise;

      // Finish the already-entered PARTITION_A work WHILE cleanup is still held
      // before finalSqlShutdown.
      releaseFirst.resolve(firstActualResult);
      const evalResult = await inFlightEval;

      // Listeners must survive early signal (still attached during wait).
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_COMPLETED), 1);
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_DEFERRED), 1);
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.EVALUATION_COMPLETED), 1);

      releaseWait.resolve();
      await cleanupPromise;

      // Listeners must STILL survive final sqlQueryEngine.shutdown().
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_COMPLETED), 1,
        'SPLIT_COMPLETED listener preserved across SQL shutdown');
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_DEFERRED), 1,
        'SPLIT_DEFERRED listener preserved across SQL shutdown');
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.EVALUATION_COMPLETED), 1,
        'EVALUATION_COMPLETED listener preserved across SQL shutdown');

      harness.emitLateCompletion();
      assert.deepEqual(harness.lateCompletions, [LATE_COMPLETION_PAYLOAD],
        'late terminal completion still reaches listener after SQL shutdown');

      // Explicit disposal alone removes listeners.
      manager.shutdown();
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_COMPLETED), 0,
        'explicit manager.shutdown() removes SPLIT_COMPLETED listener');
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_DEFERRED), 0);
      assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.EVALUATION_COMPLETED), 0);
      harness.emitLateCompletion();
      assert.equal(harness.lateCompletions.length, 1,
        'post-disposal completion no longer reaches removed listeners');

      assert.deepEqual(
        timeline,
        ['executorEntry', 'signal', 'enteredResult', 'finalSqlShutdown', 'lateCompletion'],
        `${mode} must finish entered candidate and block unentered second ` +
          `candidate; observed timeline=${JSON.stringify(timeline)}`,
      );
      assert.deepEqual(evalResult.executedSplits, [firstActualResult],
        'entered candidate keeps its exact actual result');
      assert.deepEqual(evalResult.splitDeferred, [],
        'unentered candidate receives no bogus deferral');
      assert.deepEqual(deferredEvents, [],
        'unentered candidate emits no SPLIT_DEFERRED event');
      assert.equal(evalCompletedEvents.length, 1);
    } finally {
      harness?.manager?.shutdown();
      mock.timers.reset();
      mock.restoreAll();
    }
  });
}

// ---------------------------------------------------------------------------
// 7a. Paired invariant: CDC ordering & partial initialization (Seed + Join)
// ---------------------------------------------------------------------------
test('CDC markShuttingDown ordering and partial initialization remain safe ' +
  'for both SeedCleanupHandler and JoinCleanupHandler', async () => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START_MS,
  });
  let seedNoManager;
  let joinNoManager;
  try {
    // Missing sqlQueryEngine and missing cdcIntegrationService.
    const emptyHarness = createSqlPartitionHarness({attachManager: false});
    const emptySeed = buildSeedHandler(emptyHarness, {
      sqlQueryEngine: null,
      cdcIntegrationService: null,
    });
    await emptySeed.handler.cleanup();
    const emptyJoin = buildJoinHandler(emptyHarness, {
      sqlQueryEngine: null,
      cdcIntegrationService: null,
      includeGetSqlQueryEngine: true,
    });
    await emptyJoin.handler.cleanup();

    // Present sqlQueryEngine without an attached partitionSplitMergeManager.
    seedNoManager = createSqlPartitionHarness({attachManager: false});
    const seedRun = buildSeedHandler(seedNoManager);
    await seedRun.handler.cleanup();
    assert.ok(
      seedNoManager.detailEvents.indexOf('cdc.markShuttingDown') <
        seedNoManager.detailEvents.indexOf('queryExecutor.markShuttingDown'),
      'seed marks CDC shutting down before QueryExecutor',
    );
    assert.ok(
      seedNoManager.detailEvents.indexOf('queryExecutor.markShuttingDown') <
        seedNoManager.detailEvents.indexOf('rebalanceCoordinator.shutdown'),
      'seed signals QueryExecutor before quiesceRebalancers()',
    );
    assert.equal(seedNoManager.engine.isShutDown, true);
    assert.equal(seedRun.getReleasedEngine(), seedNoManager.engine);
    assert.equal(seedNoManager.cdc.sqlQueryEngine, null);

    joinNoManager = createSqlPartitionHarness({attachManager: false});
    const joinRun = buildJoinHandler(joinNoManager);
    await joinRun.handler.cleanup();
    assert.ok(
      joinNoManager.detailEvents.indexOf('cdc.markShuttingDown') <
        joinNoManager.detailEvents.indexOf('queryExecutor.markShuttingDown'),
      'join marks CDC shutting down before QueryExecutor',
    );
    assert.ok(
      joinNoManager.detailEvents.indexOf('queryExecutor.markShuttingDown') <
        joinNoManager.detailEvents.indexOf('join.readinessService.shutdown'),
      'join signals QueryExecutor before readiness shutdown',
    );
    assert.equal(joinNoManager.engine.isShutDown, true);
    assert.equal(joinNoManager.cdc.sqlQueryEngine, null);
    assert.equal(joinRun.getCdcRef(), null);
  } finally {
    await seedNoManager?.engine?.shutdown?.();
    await joinNoManager?.engine?.shutdown?.();
    mock.timers.reset();
    mock.restoreAll();
  }
});

// ---------------------------------------------------------------------------
// 7b. Paired invariant: failed intervening waits (swallowed & propagating)
// ---------------------------------------------------------------------------
for (const mode of ['seed', 'join']) {
  test(`${mode} cleanup preserves error propagation on failed intervening ` +
    'waits while keeping automatic partition evaluation stopped', async () => {
    mock.timers.enable({
      apis: ['Date', 'setTimeout', 'setInterval'],
      now: START_MS,
    });
    let harness;
    try {
      harness = createSqlPartitionHarness();
      const {engine, manager, timeline} = harness;
      manager.requestEvaluation(REQUEST_CONTEXT);
      const rpcFailure = new Error(`${mode}_rpc_shutdown_failed`);
      let failRpc = true;

      if (mode === 'seed') {
        const seed = buildSeedHandler(harness, {
          // Swallowed intervening wait failure (rebalanceCoordinator.shutdown):
          // cleanup must log and continue to clearRpcClient.
          rebalanceCoordinator: {
            shutdown: async () => {
              throw new Error('seed_rebalancer_swallowed_failure');
            },
          },
          // Propagating intervening wait failure (clearRpcClient): rejects
          // before shutdownSqlQueryEngine() is reached.
          clearRpcClient: async () => {
            if (failRpc) {
              throw rpcFailure;
            }
          },
        });

        await assert.rejects(seed.handler.cleanup(), (err) => err === rpcFailure);
        assert.equal(engine.isShutDown, false,
          'failed intervening wait rejected before final SQL shutdown');

        // Advance fake time AFTER cleanup rejected before finalSqlShutdown:
        // early signal must already have stopped automatic evaluation.
        await advanceFakeTime(DEBOUNCE_MS);
        await advanceFakeTime(PERIODIC_MS);

        // Retry cleanup once fault clears -> final SQL shutdown completes.
        failRpc = false;
        await seed.handler.cleanup();
      } else {
        const join = buildJoinHandler(harness, {
          includeGetSqlQueryEngine: true,
          rebalanceCoordinator: {
            controlPlaneReadinessService: {
              shutdown: async () => {},
              membershipPublicationService: {stopOwnerMembershipDriver() {}},
            },
            shutdown: async () => {
              throw new Error('join_rebalancer_swallowed_failure');
            },
          },
          rpcClient: {
            shutdown: async () => {
              if (failRpc) {
                throw rpcFailure;
              }
            },
          },
        });

        await assert.rejects(join.handler.cleanup(), (err) => err === rpcFailure);
        assert.equal(engine.isShutDown, false,
          'failed intervening wait rejected before final SQL shutdown');

        await advanceFakeTime(DEBOUNCE_MS);
        await advanceFakeTime(PERIODIC_MS);

        failRpc = false;
        await join.handler.cleanup();
      }

      assert.equal(engine.isShutDown, true,
        'retried cleanup reaches final SQL shutdown');
      assert.equal(harness.executorEntries.length, 0,
        `${mode} failed intervening wait must leave zero post-signal ` +
          `executor entries; observed timeline=${JSON.stringify(timeline)}`);
      assert.equal(armedTimerCount(manager), 0);
    } finally {
      harness?.manager?.shutdown();
      mock.timers.reset();
      mock.restoreAll();
    }
  });
}

// ---------------------------------------------------------------------------
// 7c. Paired invariant: repeated cleanup() & reclamation
// ---------------------------------------------------------------------------
for (const mode of ['seed', 'join']) {
  test(`${mode} repeated cleanup() is idempotent, prevents timer re-arming, ` +
    'and reclaims references', async () => {
    mock.timers.enable({
      apis: ['Date', 'setTimeout', 'setInterval'],
      now: START_MS,
    });
    let harness;
    try {
      harness = createSqlPartitionHarness();
      const {engine, manager, cdc} = harness;
      manager.requestEvaluation(REQUEST_CONTEXT);
      manager.armDeferredEvaluation(START_MS + 5_000, {
        reasonCode: 'managed_split_retry_due',
        partitionId: PARTITION_A,
      });

      const runner = mode === 'seed' ?
        buildSeedHandler(harness) :
        buildJoinHandler(harness, {includeGetSqlQueryEngine: true});

      await runner.handler.cleanup();
      assert.equal(engine.isShutDown, true);
      assert.equal(cdc.sqlQueryEngine, null, 'CDC engine reference reclaimed');
      if (mode === 'seed') {
        assert.equal(runner.getReleasedEngine(), engine,
          'seed released exact SQL engine reference');
        assert.equal(runner.getSqlEngineRef(), null);
      } else {
        assert.equal(runner.getCdcRef(), null,
          'join cleared CDC integration service reference');
      }

      // Attempt to re-arm all automatic schedulers between repeated cleanups.
      manager.requestEvaluation(REQUEST_CONTEXT);
      manager.startPeriodicEvaluation();
      manager.scheduleDeferredManagedSplitRetry(PARTITION_A, {
        retry: {nextAttemptAt: new Date(START_MS + 10_000).toISOString()},
      });
      manager.scheduleMergeTrafficSpanFollowUp(PARTITION_A, PARTITION_B);

      await runner.handler.cleanup();
      await advanceFakeTime(PERIODIC_MS);

      assert.equal(manager.isShutdown, true,
        `${mode} manager stays stopped after repeated cleanup`);
      assert.equal(armedTimerCount(manager), 0,
        `${mode} zero timers retained or re-armed after repeated cleanup`);
      assert.equal(manager.deferredEvaluationObligations.size, 0);
      assert.equal(manager.requestedEvaluation, null);
      assert.equal(harness.executorEntries.length, 0);
    } finally {
      harness?.manager?.shutdown();
      mock.timers.reset();
      mock.restoreAll();
    }
  });
}

// ---------------------------------------------------------------------------
// 7d. Paired invariant: durable proposal replay untouched (Seed + Join)
// ---------------------------------------------------------------------------
for (const mode of ['seed', 'join']) {
  test(`${mode} early cleanup stops volatile redrive during intervening wait ` +
    'while leaving durable split proposal replay untouched', async () => {
    mock.timers.enable({
      apis: ['Date', 'setTimeout', 'setInterval'],
      now: START_MS,
    });
    let harness;
    let successorManager;
    try {
      const durableMetadata = JSON.stringify({
        [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: `wf-durable-${mode}`,
        [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]: PARTITION_A,
        [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [
          `${PARTITION_A}-left`,
          `${PARTITION_A}-right`,
        ],
        [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
        [PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY]: 'm',
        [PARTITION_TRANSITION_METADATA_FIELD.PRIMARY_KEY_COLUMN]: 'id',
      });
      const proposalCache = createSystemCache([PARTITION_A], {
        partition_transition_state: PARTITION_TRANSITION_STATE.DEFERRED,
        partition_transition_metadata: durableMetadata,
      });

      harness = createSqlPartitionHarness({
        systemCache: proposalCache,
        sizeBytes: 0,
      });
      const {manager, timeline} = harness;
      const inventoryHold = Promise.withResolvers();
      const enteredWait = Promise.withResolvers();
      const releaseWait = Promise.withResolvers();

      harness.setHeldInventoryPromise(inventoryHold.promise);
      const inFlightEval = manager.evaluateAllPartitions();
      await flushMicrotasks();

      const cleanupPromise = mode === 'seed' ?
        buildSeedHandler(harness, {
          rebalanceCoordinator: {
            shutdown: async () => {
              enteredWait.resolve();
              await releaseWait.promise;
            },
          },
        }).handler.cleanup() :
        buildJoinHandler(harness, {
          replicaHandler: {
            unregisterFromRouter() {},
            shutdown: async () => {
              enteredWait.resolve();
              await releaseWait.promise;
            },
          },
        }).handler.cleanup();

      await enteredWait.promise;
      inventoryHold.resolve();
      const evalResult = await inFlightEval;
      releaseWait.resolve();
      await cleanupPromise;

      assert.deepEqual(
        timeline,
        ['signal', 'finalSqlShutdown'],
        `${mode} durable proposal continuation must not enter executor during ` +
          `post-signal wait; observed timeline=${JSON.stringify(timeline)}`,
      );
      assert.deepEqual(evalResult.executedSplits, []);
      assert.equal(
        proposalCache.rows[TABLES.TABLES][0].partition_transition_state,
        PARTITION_TRANSITION_STATE.DEFERRED,
        'durable proposal state remains untouched',
      );
      assert.equal(
        proposalCache.rows[TABLES.TABLES][0].partition_transition_metadata,
        durableMetadata,
        'durable proposal metadata remains untouched',
      );

      // Simulate restart/recovery: a fresh engine + manager on the same
      // durable table state still discovers and redrives the proposal.
      const successorEntries = [];
      const successorEngine = new SQLQueryEngine({
        nodeId: NODE_ID,
        systemCache: proposalCache,
        migrationAutoWire: false,
        autoStartDistributedTransactionRecovery: false,
      });
      successorManager = new PartitionSplitMergeManager({
        nodeId: NODE_ID,
        listPartitions: () => successorEngine.listManagedSplitPartitions(),
        listOutstandingSplitProposals: () =>
          successorEngine.listOutstandingManagedSplitProposals(),
        getPartitionMetrics: async () => ({sizeBytes: 0, queriesPerMinute: null}),
        tablePolicyService: {
          getPolicyForPartition: async () => ({...TEST_POLICY}),
        },
        pressureGovernor: {
          configure() {},
          evaluate: () => ({action: 'allow', retryAfterMs: 0}),
        },
        executeSplitCandidate: async (partitionId, execOptions) => {
          successorEntries.push({
            partitionId,
            workClass: execOptions?.workClass || null,
          });
          return {success: true, partitionId};
        },
      });
      const replayResult = await successorManager.evaluateAllPartitions();
      assert.deepEqual(successorEntries, [
        {partitionId: PARTITION_A, workClass: PRESSURE_WORK_CLASS.READINESS},
      ], 'fresh manager after restart still replays the durable proposal');
      assert.equal(replayResult.executedSplits.length, 1);
      await successorEngine.shutdown();
    } finally {
      successorManager?.shutdown();
      harness?.manager?.shutdown();
      mock.timers.reset();
      mock.restoreAll();
    }
  });
}

// ---------------------------------------------------------------------------
// 8. Direct SQLQueryEngine.shutdown() backstop without prior handler signal
// ---------------------------------------------------------------------------
test('direct SQLQueryEngine.shutdown() without prior handler signal still ' +
  'stops QueryExecutor and PartitionSplitMergeManager via backstop', async () => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START_MS,
  });
  let harness;
  try {
    harness = createSqlPartitionHarness();
    const {engine, manager, timeline} = harness;
    const inventoryHold = Promise.withResolvers();

    manager.requestEvaluation(REQUEST_CONTEXT);
    assert.equal(armedTimerCount(manager), 2, 'periodic + reactive timers armed');

    harness.setHeldInventoryPromise(inventoryHold.promise);
    const inFlightEval = manager.evaluateAllPartitions();
    await flushMicrotasks();
    assert.equal(manager.state, OperationState.EVALUATING);

    // Call engine.shutdown() directly without prior markShuttingDown().
    await engine.shutdown();
    assert.equal(engine.isShutDown, true);
    assert.equal(engine.queryExecutor.isShuttingDownRequested(), true,
      'backstop marks QueryExecutor shutting down');
    assert.equal(manager.isShutdown, true,
      'backstop stops automatic partition evaluation');
    assert.equal(armedTimerCount(manager), 0,
      'backstop clears all automatic timers');

    inventoryHold.resolve();
    const evalResult = await inFlightEval;
    await advanceFakeTime(DEBOUNCE_MS);
    await advanceFakeTime(PERIODIC_MS);

    assert.deepEqual(evalResult.executedSplits, []);
    assert.deepEqual(evalResult.splitDeferred, []);
    assert.equal(harness.executorEntries.length, 0);
    assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_COMPLETED), 1,
      'backstop preserves terminal listeners until explicit disposal');

    harness.emitLateCompletion();
    assert.deepEqual(
      timeline,
      ['finalSqlShutdown', 'signal', 'lateCompletion'],
      `direct shutdown backstop timeline=${JSON.stringify(timeline)}`,
    );
    manager.shutdown();
    assert.equal(manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_COMPLETED), 0);
  } finally {
    harness?.manager?.shutdown();
    mock.timers.reset();
    mock.restoreAll();
  }
});
