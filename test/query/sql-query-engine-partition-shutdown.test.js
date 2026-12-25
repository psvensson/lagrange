/**
 * SQL shutdown and automatic partition evaluation lifecycle regressions.
 *
 * Uses real SQLQueryEngine, TableCreationService, PartitionSplitMergeManager,
 * KeyRangeManager, PartitionWriteTraffic, createManagedSplitMetricsProvider,
 * SeedCleanupHandler, JoinCleanupHandler, and createSqlRuntimeComposition with
 * controlled clocks and inventories (no physical split/merge execution).
 */
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {TABLES} from '../../src/constants/index.js';
import {
  PRESSURE_WORK_CLASS,
} from '../../src/control-plane/pressure-governor.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  OperationState,
  PartitionSplitMergeManager,
} from '../../src/partition/partition-split-merge-manager.js';
import {
  KeyRange,
  KeyRangeManager,
} from '../../src/partition/key-range-manager.js';
import {
  createManagedSplitMetricsProvider,
} from '../../src/partition/managed-split-metrics-provider.js';
import {
  PartitionWriteTraffic,
} from '../../src/partition/partition-write-traffic.js';
import {DEFAULT_TABLE_POLICY} from '../../src/policy/policy-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  SPLIT_MERGE_DEFAULT,
  SPLIT_MERGE_EVENT,
  SPLIT_MERGE_LOG_MSG,
  SPLIT_MERGE_MERGE_DECISION,
  SPLIT_MERGE_REASON,
} from '../../src/partition/partition-constants.js';
import {
  SeedCleanupHandler,
} from '../../src/bootstrap/phases/seed-cleanup-handler.js';
import {
  JoinCleanupHandler,
} from '../../src/bootstrap/join-cleanup-handler.js';
import {
  createSqlRuntimeComposition,
} from '../../src/entrypoint-runtime-admin-composition.js';

const NODE_ID = 'local-proof';
const PARTITION_ID = 'tbl-users-p1';
const START = 1_700_000_000_000;
const WINDOW_MS = 60_000;
const DEBOUNCE_MS = 1_000;
const PERIODIC_MS = 300_000;
const HELD_DRAIN_MS = 305_000;
const WRITES = 1080;
const REQUEST = {reasonCode: 'write_activity', partitionIds: [PARTITION_ID]};
const TEST_POLICY = Object.freeze({
  ...DEFAULT_TABLE_POLICY,
  targetReplicaCount: 3,
  minReplicaCount: 2,
});

const ROWS = {
  [TABLES.TABLES]: [{
    table_id: 'tbl-users',
    table_name: 'users',
    active_partition_version: 1,
  }],
  [TABLES.PARTITIONS]: [{
    partition_id: PARTITION_ID,
    table_id: 'tbl-users',
    state: 'NORMAL',
    leader_node_id: NODE_ID,
    partition_version: 1,
  }],
};
const systemCache = {
  getAll: (name) => ROWS[name] ?? [],
  find: (name, predicate) => (ROWS[name] ?? []).find(predicate),
  get: () => null,
};

await ConfigurationManager.getInstance().initialize({node: {id: NODE_ID}});
await LoggingService.getInstance().initialize({level: 'error'});

async function advance(ms) {
  mock.timers.tick(ms);
  await new Promise(setImmediate);
}

async function advanceBySeconds(totalMs) {
  const stepMs = 1_000;
  let elapsed = 0;
  while (elapsed < totalMs) {
    const chunk = Math.min(stepMs, totalMs - elapsed);
    await advance(chunk);
    elapsed += chunk;
  }
}

function createSilentLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

function armedTimerCount(manager) {
  return [
    manager.evaluationTimer,
    manager.requestedEvaluationTimer,
    manager.deferredRetryEvaluationTimer,
  ].filter(Boolean).length;
}

function createEngine(cache = systemCache) {
  return new SQLQueryEngine({
    nodeId: NODE_ID,
    systemCache: cache,
    migrationAutoWire: false,
    autoStartDistributedTransactionRecovery: false,
  });
}

async function scenario(t, run) {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START,
  });
  let manager;
  try {
    const engine = createEngine();
    const writeTraffic = new PartitionWriteTraffic();
    const service = {
      partitionId: PARTITION_ID,
      isLeader: true,
      leadershipTenure: Object.freeze({term: 1}),
      getSplitDataSize: () => 0,
      writeTraffic,
    };
    const provider = createManagedSplitMetricsProvider({
      partitionServices: new Map([[PARTITION_ID, service]]),
    });
    const seen = {scans: 0, metrics: [], splits: [], held: null};
    manager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      listPartitions: async (...args) => {
        seen.scans += 1;
        const partitions = await engine.listManagedSplitPartitions(...args);
        await seen.held;
        return partitions;
      },
      listOutstandingSplitProposals: (...args) =>
        engine.listOutstandingManagedSplitProposals(...args),
      getPartitionMetrics: async (...args) => {
        const metrics = await provider(...args);
        seen.metrics.push(metrics);
        return metrics;
      },
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
      executeSplitCandidate: async (partitionId) => {
        seen.splits.push({partitionId, at: Date.now() - START});
        return {success: true};
      },
    });
    const errors = mock.method(manager.logger, 'error');
    engine.setPartitionSplitMergeManager(manager);

    writeTraffic.record(1);
    manager.requestEvaluation(REQUEST);
    await advance(DEBOUNCE_MS);
    assert.equal(seen.metrics.at(-1).queriesPerMinute, null);
    assert.equal(seen.metrics.at(-1).trafficObservedMs, 0);
    await advance(WINDOW_MS - DEBOUNCE_MS);
    writeTraffic.record(WRITES);
    manager.requestEvaluation(REQUEST);
    assert.deepEqual(seen.splits, []);

    await run({engine, manager, seen});
    t.equal(errors.mock.callCount(), 0);
  } finally {
    await manager?.shutdown();
    mock.timers.reset();
    mock.restoreAll();
  }
}

test('live SQL engine dispatches the queued split', (t) =>
  scenario(t, async ({engine, seen}) => {
    await advance(DEBOUNCE_MS);
    t.equal(seen.metrics.at(-1).queriesPerMinute, WRITES);
    t.equal(seen.metrics.at(-1).trafficObservedMs, WINDOW_MS);
    t.same(seen.splits, [{
      partitionId: PARTITION_ID,
      at: WINDOW_MS + DEBOUNCE_MS,
    }]);
    await engine.shutdown();
  }));

test('SQL shutdown cancels a queued evaluation', (t) =>
  scenario(t, async ({engine, manager, seen}) => {
    const scansBefore = seen.scans;
    await engine.shutdown();
    await advance(DEBOUNCE_MS);
    t.equal(seen.scans, scansBefore);
    t.same(seen.splits, []);
    t.equal(manager.isShutdown, true);
    t.equal(armedTimerCount(manager), 0);
  }));

test('SQL shutdown suppresses a held split evaluation', (t) =>
  scenario(t, async ({engine, manager, seen}) => {
    const scansBefore = seen.scans;
    let release;
    seen.held = new Promise((resolve) => {
      release = resolve;
    });
    await advance(DEBOUNCE_MS);
    assert.equal(seen.scans, scansBefore + 1);
    await engine.shutdown();
    release();
    await advance(0);
    t.same(seen.splits, []);
    t.equal(manager.isShutdown, true);
    t.equal(manager.state, OperationState.IDLE);
  }));

test('SQL shutdown stops coalesced/deferred/periodic work before delayed ' +
  'transaction drain and stays stopped after a second SQL shutdown',
async (t) => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START,
  });
  let manager;
  try {
    const engine = createEngine();
    const drainHold = Promise.withResolvers();
    engine.transactionCoordinator.awaitAllPendingTransactionRecordWork = () =>
      drainHold.promise;
    const scans = [];
    const calls = [];
    manager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      listPartitions: async () => {
        scans.push(Date.now() - START);
        return engine.listManagedSplitPartitions();
      },
      getPartitionMetrics: async () => ({
        sizeBytes: 4096,
        queriesPerMinute: 1200,
      }),
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
      executeSplitCandidate: async (partitionId) => {
        calls.push(partitionId);
        return {success: true};
      },
    });
    engine.setPartitionSplitMergeManager(manager);

    // Coalesced reactive requests merge context under one timer, while
    // independent deferred obligations retain their own distinct due times.
    const queueWork = () => {
      manager.requestEvaluation(REQUEST);
      manager.requestEvaluation({
        reasonCode: 'partition_size_changed',
        partitionIds: ['tbl-users-p2'],
      });
      manager.scheduleDeferredManagedSplitRetry(PARTITION_ID, {
        nextAttemptAt: new Date(Date.now() + 3_000).toISOString(),
      });
      manager.scheduleMergeTrafficSpanFollowUp(PARTITION_ID, 'tbl-users-p2');
    };
    queueWork();
    t.same(
      manager.requestedEvaluation,
      {
        reasonCodes: ['write_activity', 'partition_size_changed'],
        partitionIds: [PARTITION_ID, 'tbl-users-p2'],
      },
      'live reactive requests coalesce into one batch',
    );
    t.equal(manager.deferredEvaluationObligations.size, 2,
      'two independent deferred obligations retained');
    t.equal(
      manager.deferredRetryEvaluationDueAtMs,
      START + 3_000,
      'earliest deferred due time drives the deferred timer',
    );
    t.equal(armedTimerCount(manager), 3, 'periodic, reactive, and deferred armed');

    // Begin shutdown while transaction drain blocks past 301s (> periodic);
    // automatic work must already be stopped before drain completes.
    const closing = engine.shutdown();
    await new Promise(setImmediate);
    t.equal(manager.isShutdown, true, 'manager stopped before drain finishes');
    t.equal(armedTimerCount(manager), 0, 'all timers cleared before drain');
    t.equal(manager.deferredEvaluationObligations.size, 0);
    t.equal(manager.requestedEvaluation, null);
    await advanceBySeconds(HELD_DRAIN_MS);
    t.same(scans, [], 'zero scans during 305s delayed transaction drain');
    t.same(calls, [], 'zero executor entries during delayed drain');

    drainHold.resolve();
    await closing;

    // Offer all four triggers after 1st SQL shutdown.
    queueWork();
    manager.startPeriodicEvaluation();
    t.equal(manager.isShutdown, true, 'stays stopped after 1st shutdown');
    t.equal(armedTimerCount(manager), 0, 'no timer armed after 1st shutdown');
    t.equal(manager.deferredEvaluationObligations.size, 0);
    t.equal(manager.requestedEvaluation, null);
    await advanceBySeconds(PERIODIC_MS + 5_000);
    t.same(scans, [], 'zero scans after 1st post-shutdown rearm attempts');
    t.same(calls, [], 'zero executor entries after 1st post-shutdown rearm');

    // Second SQL shutdown must stay idempotent and MUST NOT clear isShutdown;
    // offer all four triggers again and observe both arming and execution.
    await engine.shutdown();
    t.equal(manager.isShutdown, true, 'stays stopped after 2nd SQL shutdown');
    queueWork();
    manager.startPeriodicEvaluation();
    manager.flushDeferredRetryEvaluation();
    t.equal(armedTimerCount(manager), 0, 'no timer armed after 2nd SQL shutdown');
    t.equal(manager.deferredEvaluationObligations.size, 0,
      'zero obligations retained after 2nd SQL shutdown');
    t.equal(manager.requestedEvaluation, null,
      'zero reactive request retained after 2nd SQL shutdown');
    await advanceBySeconds(PERIODIC_MS + 5_000);
    t.same(scans, [], 'zero scans after 2nd SQL shutdown rearm attempts');
    t.same(calls, [], 'zero executor entries after 2nd SQL shutdown rearm');
  } finally {
    manager?.shutdown();
    mock.timers.reset();
  }
});

test('periodic evaluation fires beyond 700 simulated seconds, supports live ' +
  'pause/resume, and stops permanently on SQL shutdown', async (t) => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START,
  });
  let manager;
  try {
    const engine = createEngine();
    const scanTimesMs = [];
    const splitTimesMs = [];
    manager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      listPartitions: async () => {
        scanTimesMs.push(Date.now() - START);
        return engine.listManagedSplitPartitions();
      },
      getPartitionMetrics: async () => ({
        sizeBytes: 4096,
        queriesPerMinute: 1200,
      }),
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
      executeSplitCandidate: async () => {
        splitTimesMs.push(Date.now() - START);
        return {success: true};
      },
    });
    engine.setPartitionSplitMergeManager(manager);

    // Three periodic firings reach 900s (> 700 simulated seconds).
    await advanceBySeconds(PERIODIC_MS * 3);
    t.same(
      scanTimesMs,
      [PERIODIC_MS, PERIODIC_MS * 2, PERIODIC_MS * 3],
      'three periodic firings observed through 900s',
    );
    t.same(splitTimesMs, scanTimesMs, 'live periodic evaluations execute splits');

    // Live pause suppresses periodic firings while stopped.
    manager.stopPeriodicEvaluation();
    t.equal(Boolean(manager.evaluationTimer), false, 'periodic paused live');
    await advanceBySeconds(PERIODIC_MS + 50_000);
    t.equal(scanTimesMs.length, 3, 'zero periodic firings while paused');

    // Live resume restores periodic firings.
    manager.startPeriodicEvaluation();
    t.equal(Boolean(manager.evaluationTimer), true, 'periodic resumed live');
    await advanceBySeconds(PERIODIC_MS);
    t.equal(scanTimesMs.length, 4, '4th periodic firing runs after resume');
    t.equal(splitTimesMs.length, 4, 'resumed firing dispatches split');

    // SQL shutdown permanently stops periodic firings and refuses restart.
    await engine.shutdown();
    manager.startPeriodicEvaluation();
    t.equal(armedTimerCount(manager), 0, 'periodic cannot restart after shutdown');
    await advanceBySeconds(PERIODIC_MS * 2 + 50_000);
    t.equal(scanTimesMs.length, 4, 'zero periodic firings after SQL shutdown');
    t.equal(splitTimesMs.length, 4, 'zero split dispatches after SQL shutdown');
  } finally {
    manager?.shutdown();
    mock.timers.reset();
  }
});

test('SQL shutdown preserves live pressure deferral and durable proposal ' +
  'recovery (continuation, not-yet-due, refused, spent, overflow redrive) ' +
  'while suppressing post-close handoffs', async (t) => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START,
  });
  const managers = [];
  try {
    const buildProposalRow = ({
      tableId, tableName, partitionId, workflowId, attemptCount, nextAttemptAt,
    }) => ({
      table_id: tableId,
      table_name: tableName,
      active_partition_version: 1,
      partition_transition_state: PARTITION_TRANSITION_STATE.DEFERRED,
      partition_transition_metadata: JSON.stringify({
        [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: workflowId,
        [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]: partitionId,
        [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [
          `${partitionId}-l`,
          `${partitionId}-r`,
        ],
        [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
        [PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY]: 'm',
        [PARTITION_TRANSITION_METADATA_FIELD.PRIMARY_KEY_COLUMN]: 'id',
        [PARTITION_TRANSITION_METADATA_FIELD.RETRY]: {
          attemptCount,
          nextAttemptAt,
        },
      }),
    });

    // 1. Background pressure continuation (READINESS) + refused system proposal
    //    + spent proposal + held continuation across shutdown.
    const proposalRows = {
      [TABLES.TABLES]: [
        buildProposalRow({
          tableId: 'tbl-users',
          tableName: 'users',
          partitionId: PARTITION_ID,
          workflowId: 'wf-durable-1',
          attemptCount: 1,
          nextAttemptAt: new Date(START - 1_000).toISOString(),
        }),
        buildProposalRow({
          tableId: 'tbl-sys',
          tableName: 'tables',
          partitionId: 'tables-p1',
          workflowId: 'wf-refused-sys',
          attemptCount: 1,
          nextAttemptAt: new Date(START - 1_000).toISOString(),
        }),
        buildProposalRow({
          tableId: 'tbl-spent',
          tableName: 'spent_tbl',
          partitionId: 'tbl-spent-p1',
          workflowId: 'wf-spent-1',
          attemptCount: SPLIT_MERGE_DEFAULT.OUTSTANDING_SPLIT_MAX_ATTEMPTS,
          nextAttemptAt: new Date(START - 1_000).toISOString(),
        }),
      ],
      [TABLES.PARTITIONS]: [
        ...ROWS[TABLES.PARTITIONS],
        {
          partition_id: 'tables-p1',
          table_id: 'tbl-sys',
          state: 'NORMAL',
          leader_node_id: NODE_ID,
          partition_version: 1,
        },
        {
          partition_id: 'tbl-spent-p1',
          table_id: 'tbl-spent',
          state: 'NORMAL',
          leader_node_id: NODE_ID,
          partition_version: 1,
        },
      ],
    };
    const proposalCache = {
      getAll: (name) => proposalRows[name] ?? [],
      find: (name, predicate) => (proposalRows[name] ?? []).find(predicate),
      get: () => null,
    };
    const engine = createEngine(proposalCache);
    let holdInventory = null;
    const executed = [];
    const warnLogs = [];
    const manager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      listPartitions: async () => {
        const list = await engine.listManagedSplitPartitions();
        await holdInventory;
        return list;
      },
      listOutstandingSplitProposals: () =>
        engine.listOutstandingManagedSplitProposals(),
      getPartitionMetrics: async () => ({sizeBytes: 0, queriesPerMinute: 0}),
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      pressureGovernor: {
        configure() {},
        evaluate: ({workClass} = {}) => (
          workClass === 'background' ?
            {action: 'defer', retryAfterMs: 5_000} :
            {action: 'allow', retryAfterMs: 0}
        ),
      },
      executeSplitCandidate: async (partitionId, options) => {
        executed.push({
          partitionId,
          workClass: options?.workClass || null,
        });
        return {success: true};
      },
    });
    managers.push(manager);
    manager.logger = {
      debug() {},
      info() {},
      warn(message, fields) {
        warnLogs.push({message, fields});
      },
      error() {},
    };
    engine.setPartitionSplitMergeManager(manager);

    const livePressureResult = await manager.evaluateAllPartitions();
    t.equal(livePressureResult.reason, SPLIT_MERGE_REASON.CONTROL_PLANE_BACKPRESSURE);
    t.same(
      executed,
      [{partitionId: PARTITION_ID, workClass: PRESSURE_WORK_CLASS.READINESS}],
      'durable proposal continuation runs under READINESS while refused/spent stay excluded',
    );
    t.ok(
      warnLogs.some(({message}) =>
        message === SPLIT_MERGE_LOG_MSG.OUTSTANDING_SPLIT_REFUSED),
      'refused system-table proposal logged once',
    );
    t.equal(Boolean(manager.requestedEvaluationTimer), true,
      'background pressure arms coalesced retry while live');

    // Pause a second continuation across shutdown: zero post-close handoffs,
    // zero timers, durable row intact.
    const held = Promise.withResolvers();
    holdInventory = held.promise;
    const inflight = manager.evaluateAllPartitions();
    await new Promise(setImmediate);
    await engine.shutdown();
    held.resolve();
    const closedResult = await inflight;
    t.same(closedResult.executedSplits, []);
    t.same(closedResult.splitDeferred, []);
    t.equal(executed.length, 1, 'no second executor entry after shutdown');
    t.equal(armedTimerCount(manager), 0);
    t.equal(
      proposalRows[TABLES.TABLES][0].partition_transition_state,
      PARTITION_TRANSITION_STATE.DEFERRED,
      'stopping volatile evaluation never clears durable proposal state',
    );

    // 2. Not-yet-due durable proposal schedules deferred retry live and arms
    //    zero timers when inventory completes after SQL shutdown.
    const futureRows = {
      [TABLES.TABLES]: [buildProposalRow({
        tableId: 'tbl-users',
        tableName: 'users',
        partitionId: PARTITION_ID,
        workflowId: 'wf-future-1',
        attemptCount: 1,
        nextAttemptAt: new Date(START + 15_000).toISOString(),
      })],
      [TABLES.PARTITIONS]: ROWS[TABLES.PARTITIONS],
    };
    const futureCache = {
      getAll: (name) => futureRows[name] ?? [],
      find: (name, predicate) => (futureRows[name] ?? []).find(predicate),
      get: () => null,
    };
    const futureEngine = createEngine(futureCache);
    let holdFuture = null;
    const futureManager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      listPartitions: async () => {
        await holdFuture;
        return futureEngine.listManagedSplitPartitions();
      },
      listOutstandingSplitProposals: () =>
        futureEngine.listOutstandingManagedSplitProposals(),
      getPartitionMetrics: async () => ({sizeBytes: 0, queriesPerMinute: 0}),
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
      executeSplitCandidate: async () => ({success: true}),
    });
    managers.push(futureManager);
    futureEngine.setPartitionSplitMergeManager(futureManager);
    await futureManager.evaluateAllPartitions();
    t.equal(futureManager.deferredEvaluationObligations.size, 1,
      'not-yet-due proposal arms deferred obligation live');
    const futureGate = Promise.withResolvers();
    holdFuture = futureGate.promise;
    const futureEval = futureManager.evaluateAllPartitions();
    await new Promise(setImmediate);
    await futureEngine.shutdown();
    futureGate.resolve();
    await futureEval;
    t.equal(futureManager.deferredEvaluationObligations.size, 0,
      'not-yet-due proposal arms zero obligations after shutdown');
    t.equal(armedTimerCount(futureManager), 0);

    // 3. Overflow redrive (2 due proposals, budget=1): live schedules overflow
    //    requestEvaluation for 2nd; stopped during 1st schedules none.
    const twoProposalRows = {
      [TABLES.TABLES]: [
        buildProposalRow({
          tableId: 'tbl-a',
          tableName: 'a',
          partitionId: 'a-p1',
          workflowId: 'wf-a',
          attemptCount: 1,
          nextAttemptAt: new Date(START - 1_000).toISOString(),
        }),
        buildProposalRow({
          tableId: 'tbl-b',
          tableName: 'b',
          partitionId: 'b-p1',
          workflowId: 'wf-b',
          attemptCount: 1,
          nextAttemptAt: new Date(START - 1_000).toISOString(),
        }),
      ],
      [TABLES.PARTITIONS]: [
        {
          partition_id: 'a-p1',
          table_id: 'tbl-a',
          state: 'NORMAL',
          leader_node_id: NODE_ID,
          partition_version: 1,
        },
        {
          partition_id: 'b-p1',
          table_id: 'tbl-b',
          state: 'NORMAL',
          leader_node_id: NODE_ID,
          partition_version: 1,
        },
      ],
    };
    const twoCache = {
      getAll: (name) => twoProposalRows[name] ?? [],
      find: (name, predicate) => (twoProposalRows[name] ?? []).find(predicate),
      get: () => null,
    };
    for (const stopDuringFirst of [false, true]) {
      const ovEngine = createEngine(twoCache);
      const reached = Promise.withResolvers();
      const release = Promise.withResolvers();
      const ovExecuted = [];
      const ovManager = new PartitionSplitMergeManager({
        nodeId: NODE_ID,
        maxAutoExecuteSplitsPerEvaluation: 1,
        listPartitions: () => ovEngine.listManagedSplitPartitions(),
        listOutstandingSplitProposals: () =>
          ovEngine.listOutstandingManagedSplitProposals(),
        getPartitionMetrics: async () => ({sizeBytes: 0, queriesPerMinute: 0}),
        tablePolicyService: {
          getPolicyForPartition: async () => ({...TEST_POLICY}),
        },
        pressureGovernor: {
          configure() {},
          evaluate: () => ({action: 'allow', retryAfterMs: 0}),
        },
        executeSplitCandidate: async (partitionId) => {
          ovExecuted.push(partitionId);
          if (stopDuringFirst && ovExecuted.length === 1) {
            reached.resolve();
            await release.promise;
          }
          return {success: true};
        },
      });
      managers.push(ovManager);
      ovEngine.setPartitionSplitMergeManager(ovManager);
      const ovEval = ovManager.evaluateAllPartitions();
      if (stopDuringFirst) {
        await reached.promise;
        await ovEngine.shutdown();
        release.resolve();
      }
      const ovResult = await ovEval;
      if (!stopDuringFirst) {
        t.same(ovExecuted, ['a-p1'], 'overflow live: executes 1st proposal');
        t.equal(ovResult.splitDeferred.length, 1, 'overflow live: defers 2nd');
        t.same(
          ovManager.requestedEvaluation?.partitionIds,
          ['b-p1'],
          'overflow live: schedules redrive for 2nd proposal',
        );
        await ovEngine.shutdown();
      } else {
        t.same(ovExecuted, ['a-p1'], 'overflow stopped: executes 1st only');
        t.same(ovResult.splitDeferred, [], 'overflow stopped: zero deferral');
        t.equal(ovManager.requestedEvaluation, null,
          'overflow stopped: zero overflow redrive scheduled');
        t.equal(armedTimerCount(ovManager), 0);
      }
    }
  } finally {
    for (const manager of managers) {
      manager.shutdown();
    }
    mock.timers.reset();
  }
});

test('edge paths: empty inventory, keyRangeManager merge discovery, and busy ' +
  'evaluation across SQL shutdown', async (t) => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START,
  });
  const managers = [];
  try {
    // 1. Empty inventory: live and held across SQL shutdown.
    let holdEmpty = null;
    let emptySplitCalls = 0;
    const emptyEngine = createEngine();
    const emptyManager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      listPartitions: async () => {
        await holdEmpty;
        return [];
      },
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
      executeSplitCandidate: async () => {
        emptySplitCalls += 1;
        return {success: true};
      },
    });
    managers.push(emptyManager);
    emptyEngine.setPartitionSplitMergeManager(emptyManager);
    const liveEmpty = await emptyManager.evaluateAllPartitions();
    t.equal(liveEmpty.evaluated, true, 'empty inventory live evaluates cleanly');
    t.equal(liveEmpty.partitionsEvaluated, 0);
    t.equal(emptySplitCalls, 0);

    const emptyGate = Promise.withResolvers();
    holdEmpty = emptyGate.promise;
    const heldEmptyEval = emptyManager.evaluateAllPartitions();
    await new Promise(setImmediate);
    await emptyEngine.shutdown();
    emptyGate.resolve();
    const heldEmpty = await heldEmptyEval;
    t.equal(heldEmpty.evaluated, true, 'empty inventory held completes cleanly');
    t.equal(heldEmpty.partitionsEvaluated, 0);
    t.equal(emptyManager.state, OperationState.IDLE);
    t.equal(armedTimerCount(emptyManager), 0);

    // 2. Real KeyRangeManager path + merge-eligible keyRangeManager collaborator.
    const old = START - 86_400_000;
    const realKrm = new KeyRangeManager('tbl-kr');
    realKrm.addPartition('kr-p1', new KeyRange(null, '500'));
    realKrm.addPartition('kr-p2', new KeyRange('500', null));
    const krRows = [
      {
        partition_id: 'kr-p1',
        table_id: 'tbl-kr',
        partition_key_start: null,
        partition_key_end: '500',
        size_bytes: 1024,
        created_at: old,
      },
      {
        partition_id: 'kr-p2',
        table_id: 'tbl-kr',
        partition_key_start: '500',
        partition_key_end: null,
        size_bytes: 1024,
        created_at: old,
      },
    ];
    const realKrmEngine = createEngine();
    const realKrmManager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      keyRangeManager: realKrm,
      listPartitions: async () => [...krRows],
      getPartitionMetrics: async () => ({sizeBytes: 1024, queriesPerMinute: 0}),
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
    });
    managers.push(realKrmManager);
    realKrmEngine.setPartitionSplitMergeManager(realKrmManager);
    const realKrmResult = await realKrmManager.evaluateAllPartitions();
    t.same(
      realKrmResult.mergeIneligible,
      [{
        leftId: 'kr-p1',
        rightId: 'kr-p2',
        reason: SPLIT_MERGE_MERGE_DECISION.PARTITION_AGE_UNKNOWN,
      }],
      'real KeyRangeManager entries traverse keyRangeManager branch cleanly',
    );
    await realKrmEngine.shutdown();

    // Enriched keyRangeManager collaborator (paired live vs held across shutdown).
    for (const stopHeld of [false, true]) {
      const heldGate = Promise.withResolvers();
      const krmMerges = [];
      const krmEngine = createEngine();
      const krmManager = new PartitionSplitMergeManager({
        nodeId: NODE_ID,
        keyRangeManager: {
          getSortedPartitions: () => krRows.map((row) => ({
            ...row,
            partitionId: row.partition_id,
          })),
        },
        listPartitions: async () => {
          if (stopHeld) {
            await heldGate.promise;
          }
          return [...krRows];
        },
        getPartitionMetrics: async () => ({sizeBytes: 1024, queriesPerMinute: 0}),
        tablePolicyService: {
          getPolicyForPartition: async () => ({...TEST_POLICY}),
        },
        pressureGovernor: {
          configure() {},
          evaluate: () => ({action: 'allow', retryAfterMs: 0}),
        },
        executeMergeCandidate: async (candidate) => {
          krmMerges.push(candidate);
          return {success: true};
        },
      });
      managers.push(krmManager);
      krmEngine.setPartitionSplitMergeManager(krmManager);
      const krmEval = krmManager.evaluateAllPartitions();
      if (stopHeld) {
        await new Promise(setImmediate);
        await krmEngine.shutdown();
        heldGate.resolve();
      }
      const krmResult = await krmEval;
      t.same(krmResult.mergeCandidates, [{leftId: 'kr-p1', rightId: 'kr-p2'}],
        `keyRangeManager (${stopHeld ? 'held' : 'live'}) discovered merge pair`);
      if (!stopHeld) {
        t.equal(krmMerges.length, 1, 'keyRangeManager live: enters merge executor');
        await krmEngine.shutdown();
      } else {
        t.equal(krmMerges.length, 0, 'keyRangeManager held: zero merge entries');
        t.same(krmResult.mergeDeferred, [], 'keyRangeManager held: zero deferrals');
      }
    }

    // 3. Busy evaluation: concurrent evaluateAllPartitions returns BUSY;
    //    flushRequestedEvaluation re-queues live, stays stopped after shutdown.
    const busyGate = Promise.withResolvers();
    const busyEngine = createEngine();
    const busyManager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      listPartitions: async () => {
        await busyGate.promise;
        return [];
      },
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
    });
    managers.push(busyManager);
    busyEngine.setPartitionSplitMergeManager(busyManager);
    const firstEval = busyManager.evaluateAllPartitions();
    await new Promise(setImmediate);
    t.equal(busyManager.state, OperationState.EVALUATING);
    const busyReturn = await busyManager.evaluateAllPartitions();
    t.same(
      busyReturn,
      {evaluated: false, reason: SPLIT_MERGE_REASON.BUSY},
      'concurrent evaluation while busy returns typed BUSY outcome',
    );
    busyManager.requestedEvaluation = {
      reasonCodes: ['write_activity'],
      partitionIds: [PARTITION_ID],
    };
    await busyManager.flushRequestedEvaluation();
    t.equal(Boolean(busyManager.requestedEvaluationTimer), true,
      'busy live flush re-queues via requestEvaluation');

    await busyEngine.shutdown();
    t.equal(armedTimerCount(busyManager), 0, 'shutdown clears busy re-queued timer');
    busyManager.requestedEvaluation = {
      reasonCodes: ['late_write'],
      partitionIds: [PARTITION_ID],
    };
    await busyManager.flushRequestedEvaluation();
    t.equal(armedTimerCount(busyManager), 0,
      'busy flush after shutdown refuses to re-arm timer');
    t.equal(busyManager.requestedEvaluation, null);
    busyGate.resolve();
    await firstEval;
    t.equal(busyManager.state, OperationState.IDLE);
  } finally {
    for (const manager of managers) {
      manager.shutdown();
    }
    mock.timers.reset();
  }
});

test('late CREATE TABLE direct scan finishes reads with zero executor entries ' +
  'and getEvaluationDiagnostics documents absence of stopped indicator',
async (t) => {
  const old = Date.now() - 86_400_000;
  const rows = [
    {
      partition_id: 'late-p1',
      table_id: 'tbl-late',
      partition_key_start: null,
      partition_key_end: '500',
      size_bytes: 4096,
      created_at: old,
    },
    {
      partition_id: 'late-p2',
      table_id: 'tbl-late',
      partition_key_start: '500',
      partition_key_end: null,
      size_bytes: 4096,
      created_at: old,
    },
  ];
  const engine = createEngine();
  let scanCount = 0;
  let metricsReads = 0;
  let policyReads = 0;
  let splitCalls = 0;
  let mergeCalls = 0;
  const splitDeferredEvents = [];
  const manager = new PartitionSplitMergeManager({
    nodeId: NODE_ID,
    listPartitions: async () => {
      scanCount += 1;
      return [...rows];
    },
    getPartitionMetrics: async (partitionId) => {
      metricsReads += 1;
      return {
        sizeBytes: 4096,
        queriesPerMinute: partitionId === 'late-p1' ? 1200 : 0,
      };
    },
    tablePolicyService: {
      getPolicyForPartition: async () => {
        policyReads += 1;
        return {...TEST_POLICY};
      },
    },
    pressureGovernor: {
      configure() {},
      evaluate: () => ({action: 'allow', retryAfterMs: 0}),
    },
    executeSplitCandidate: async () => {
      splitCalls += 1;
      return {success: true};
    },
    executeMergeCandidate: async () => {
      mergeCalls += 1;
      return {success: true};
    },
  });
  manager.on(SPLIT_MERGE_EVENT.SPLIT_DEFERRED, (payload) => {
    splitDeferredEvents.push(payload);
  });
  engine.setPartitionSplitMergeManager(manager);

  try {
    await engine.shutdown();
    // Bounded contract: late CREATE TABLE calls evaluateSplitMergeLifecycle()
    // -> evaluateAllPartitions() directly. Reads complete, zero executors enter.
    await engine.tableCreationService.evaluateSplitMergeLifecycle();
    t.equal(scanCount, 1, 'direct CREATE TABLE scan still reads inventory');
    t.ok(metricsReads >= 2, 'direct scan completes partition metrics reads');
    t.ok(policyReads >= 2, 'direct scan completes policy reads');
    t.equal(splitCalls, 0, 'zero split executor entries after SQL shutdown');
    t.equal(mergeCalls, 0, 'zero merge executor entries after SQL shutdown');
    t.same(splitDeferredEvents, [], 'zero SPLIT_DEFERRED events');
    t.equal(armedTimerCount(manager), 0, 'zero timers armed');
    t.equal(manager.state, OperationState.IDLE);

    // Known diagnostic limitation: getEvaluationDiagnostics() does not expose
    // isShutdown/stopped in this bounded contract.
    const diagnostics = manager.getEvaluationDiagnostics();
    t.equal(diagnostics.state, OperationState.IDLE);
    t.equal(Object.hasOwn(diagnostics, 'isShutdown'), false,
      'getEvaluationDiagnostics currently omits isShutdown (recorded limitation)');
    t.equal(Object.hasOwn(diagnostics, 'stopped'), false,
      'getEvaluationDiagnostics currently omits stopped (recorded limitation)');
  } finally {
    manager.shutdown();
  }
});

test('seed cleanup, join cleanup, and failed runtime composition stop ' +
  'automatic partition evaluation through SQLQueryEngine.shutdown',
async (t) => {
  // 1. SeedCleanupHandler.shutdownSqlQueryEngine
  const seedEngine = createEngine();
  const seedManager = new PartitionSplitMergeManager({nodeId: NODE_ID});
  seedEngine.setPartitionSplitMergeManager(seedManager);
  seedManager.startPeriodicEvaluation();
  seedManager.requestEvaluation(REQUEST);
  const seedHandler = new SeedCleanupHandler({
    delegates: {
      getLogger: () => createSilentLogger(),
      getNodeId: () => NODE_ID,
      getCdcIntegrationService: () => null,
      getSqlQueryEngine: () => seedEngine,
      releaseSqlQueryEngine() {},
    },
  });
  await seedHandler.shutdownSqlQueryEngine(seedHandler.delegates);
  t.equal(seedManager.isShutdown, true, 'seed cleanup stops manager');
  t.equal(armedTimerCount(seedManager), 0, 'seed cleanup clears timers');
  seedManager.shutdown();

  // 2. JoinCleanupHandler.shutdownCdcSqlQueryEngine
  const joinEngine = createEngine();
  const joinManager = new PartitionSplitMergeManager({nodeId: NODE_ID});
  joinEngine.setPartitionSplitMergeManager(joinManager);
  joinManager.startPeriodicEvaluation();
  joinManager.requestEvaluation(REQUEST);
  const joinHandler = new JoinCleanupHandler({
    nodeId: NODE_ID,
    delegates: {
      getLogger: () => createSilentLogger(),
      getNodeId: () => NODE_ID,
      getCdcIntegrationService: () => null,
      getSqlQueryEngine: () => joinEngine,
    },
  });
  await joinHandler.shutdownCdcSqlQueryEngine();
  t.equal(joinManager.isShutdown, true, 'join cleanup stops manager');
  t.equal(armedTimerCount(joinManager), 0, 'join cleanup clears timers');
  joinManager.shutdown();

  // 3. Failed createSqlRuntimeComposition cleans up its attached manager
  //    through sqlQueryEngine.shutdown() in the composition catch path.
  let capturedManager = null;
  const origSet = SQLQueryEngine.prototype.setPartitionSplitMergeManager;
  SQLQueryEngine.prototype.setPartitionSplitMergeManager = function(mgr) {
    capturedManager = mgr;
    return origSet.call(this, mgr);
  };
  try {
    await t.rejects(
      createSqlRuntimeComposition({
        nodeId: NODE_ID,
        logger: createSilentLogger(),
        messageRouter: {
          register() {},
          unregister() {},
          send: async () => ({}),
        },
        systemTableCache: systemCache,
        partitionServices: new Map(),
        owner: {
          cdcIntegrationService: null,
          rebalanceCoordinator: null,
          tablePolicyService: {
            getPolicyForPartition: async () => ({...TEST_POLICY}),
          },
          get replicaHandler() {
            throw new Error('forced_composition_failure_after_manager');
          },
        },
      }),
      /forced_composition_failure_after_manager/u,
    );
  } finally {
    SQLQueryEngine.prototype.setPartitionSplitMergeManager = origSet;
  }
  t.ok(capturedManager !== null, 'composition attached manager before failing');
  t.equal(
    capturedManager.isShutdown,
    true,
    'failed composition stops attached manager via sqlQueryEngine.shutdown()',
  );
  t.equal(armedTimerCount(capturedManager), 0);
  capturedManager.shutdown();
});
