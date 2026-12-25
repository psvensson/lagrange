/**
 * Split/merge two-candidate shutdown budget discipline, non-success outcome
 * preservation, per-candidate pressure / capacity preflight controls,
 * complete event-listener lifetime (SQL shutdown vs release/GC vs explicit
 * disposal), and SQLite-backed recovered terminal SPLIT_COMPLETED delivery.
 */
import {mock} from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import {test} from '../../src/test-helpers/tap.js';
import {SERVICE_TYPE} from '../../src/constants/index.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  OperationState,
  PartitionSplitMergeManager,
} from '../../src/partition/partition-split-merge-manager.js';
import {DEFAULT_TABLE_POLICY} from '../../src/policy/policy-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  SPLIT_MERGE_EVENT,
  SPLIT_MERGE_LOG_MSG,
  SPLIT_MERGE_REASON,
} from '../../src/partition/partition-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {
  PARTICIPANT_ACK_FIELD,
  WORKFLOW_CLAIM_RESULT,
} from '../../src/workflow/workflow-constants.js';
import {
  STABILIZATION_RESET_TRIGGER,
} from '../../src/rebalancer/rebalancer-constants.js';
import {
  ADMISSION_DECISION,
} from '../../src/rebalancer/storage-capacity-constants.js';
import {
  UnifiedRebalancer,
} from '../../src/rebalancer/unified-rebalancer.js';
import {
  withNodeReadinessService,
} from '../helpers/readiness-service-fixture.js';
import {
  fixtureSplitReadyCheckpoint,
} from './source-mirror-reservation-fixture.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {
  openDescriptorRecordStore,
  openView,
  parsePartitionTransition,
  readAuthoritativelyFrom,
} from './workflow-record-sqlite-world.js';

const NODE_ID = 'node-a';
const START = 1_700_000_000_000;
const WAIT_MS = 5_000;
const RETRY_DELAY_MS = 5_000;
const TEST_POLICY = Object.freeze({
  ...DEFAULT_TABLE_POLICY,
  targetReplicaCount: 3,
  minReplicaCount: 2,
});
const idleScheduler = {setTimeout: () => null, clearTimeout() {}};
const ALL_MANAGER_EVENTS = Object.freeze(Object.values(SPLIT_MERGE_EVENT));

await ConfigurationManager.getInstance().initialize({node: {id: NODE_ID}});
await LoggingService.getInstance().initialize({level: 'error'});

function armedTimerCount(manager) {
  return [
    manager.evaluationTimer,
    manager.requestedEvaluationTimer,
    manager.deferredRetryEvaluationTimer,
  ].filter(Boolean).length;
}

function within(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`timed out: ${label}`)),
      WAIT_MS,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function buildTwoCandidateInventory(kind, nowMs = Date.now()) {
  const old = nowMs - 86_400_000;
  const ranges = kind === 'split' ?
    [[null, null]] :
    [[null, '500'], ['500', null]];
  return ['a', 'b'].flatMap((table) =>
    ranges.map(([start, end], index) => ({
      partition_id: `${table}-p${index + 1}`,
      table_id: `tbl-${table}`,
      table_name: table,
      partition_key_start: start,
      partition_key_end: end,
      partition_version: 1,
      replica_count: 3,
      size_bytes: 4096,
      leader_node_id: NODE_ID,
      state: 'NORMAL',
      created_at: old,
      updated_at: old,
    })),
  );
}

function attachCaptureLogger(manager) {
  const logs = {info: [], warn: [], error: []};
  manager.logger = {
    debug() {},
    info(message, fields) {
      logs.info.push({message, fields});
    },
    warn(message, fields) {
      logs.warn.push({message, fields});
    },
    error(message, fields) {
      logs.error.push({message, fields});
    },
  };
  return logs;
}

function candidateKey(kind, arg) {
  return kind === 'split' ? arg : `${arg.leftId}:${arg.rightId}`;
}

async function runBudgetBatchScenario(t, kind, mode) {
  const rows = buildTwoCandidateInventory(kind);
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const hold = async () => {
    reached.resolve();
    await release.promise;
  };
  const enteredIds = [];
  const execute = async (arg) => {
    enteredIds.push(candidateKey(kind, arg));
    if (mode === 'entered' && enteredIds.length === 1) {
      await hold();
    }
    return {success: true, workflowId: `${kind}-${enteredIds.length}`};
  };
  const engine = new SQLQueryEngine({
    nodeId: NODE_ID,
    migrationAutoWire: false,
    autoStartDistributedTransactionRecovery: false,
  });
  const manager = new PartitionSplitMergeManager({
    nodeId: NODE_ID,
    maxAutoExecuteSplitsPerEvaluation: 1,
    maxAutoExecuteMergesPerEvaluation: 1,
    pressureGovernor: {
      configure() {},
      evaluate: () => ({action: 'allow', retryAfterMs: 0}),
    },
    tablePolicyService: {
      getPolicyForPartition: async () => ({...TEST_POLICY}),
    },
    listPartitions: async () => {
      if (mode === 'held') {
        await hold();
      }
      return [...rows];
    },
    getPartitionMetrics: async () => ({
      sizeBytes: 4096,
      queriesPerMinute: kind === 'split' ? 1200 : 0,
    }),
    executeSplitCandidate: execute,
    executeMergeCandidate: execute,
  });
  const logs = attachCaptureLogger(manager);
  const splitDeferredEvents = [];
  manager.on(SPLIT_MERGE_EVENT.SPLIT_DEFERRED, (payload) => {
    splitDeferredEvents.push(payload);
  });
  engine.setPartitionSplitMergeManager(manager);
  manager.startPeriodicEvaluation();

  try {
    const evaluation = manager.evaluateAllPartitions();
    if (mode !== 'live') {
      await within(reached.promise, `${kind} ${mode} gate`);
      await within(engine.shutdown(), `${kind} ${mode} shutdown`);
      release.resolve();
    }
    const result = await within(evaluation, `${kind} ${mode} evaluation`);
    if (mode === 'live') {
      await within(engine.shutdown(), `${kind} live shutdown`);
    }
    await new Promise(setImmediate);

    const prefix = kind === 'split' ? 'Split' : 'Merge';
    const candidates = result[`${kind}Candidates`].length;
    const executed = result[`executed${prefix}s`].length;
    const deferred = result[`${kind}Deferred`];
    const expectedWarnMsg = kind === 'split' ?
      SPLIT_MERGE_LOG_MSG.SPLIT_DEFERRED_BACKPRESSURE :
      SPLIT_MERGE_LOG_MSG.MERGE_EXECUTION_DEFERRED;

    t.equal(candidates, 2, `${kind} ${mode}: both candidates discovered`);
    t.same([...result.splitErrors, ...result.mergeErrors], [], 'zero errors');
    t.same(logs.error, [], `${kind} ${mode}: zero error logs`);
    if (mode === 'live') {
      t.equal(enteredIds.length, 1, `${kind} live: enters 1`);
      t.equal(executed, 1, `${kind} live: executes 1`);
      t.same(
        deferred.map(({reason}) => reason),
        [SPLIT_MERGE_REASON.CONTROL_PLANE_BACKPRESSURE],
        `${kind} live: defers 2nd candidate under budget`,
      );
      t.same(
        logs.warn.map(({message}) => message),
        [expectedWarnMsg],
        `${kind} live: logs warn-level budget deferral`,
      );
      if (kind === 'split') {
        t.same(
          splitDeferredEvents,
          [{
            partitionId: 'b-p1',
            reason: SPLIT_MERGE_REASON.CONTROL_PLANE_BACKPRESSURE,
          }],
          'split live: emits SPLIT_DEFERRED for budget-deferred 2nd candidate',
        );
      }
    } else if (mode === 'held') {
      t.same(enteredIds, [], `${kind} held: zero post-shutdown executor entries`);
      t.equal(executed, 0, `${kind} held: zero executed`);
      t.same(deferred, [], `${kind} held: zero spurious budget deferrals`);
      t.same(splitDeferredEvents, [], `${kind} held: zero SPLIT_DEFERRED events`);
      t.same(logs.warn, [], `${kind} held: zero deferral warnings`);
    } else {
      t.equal(enteredIds.length, 1, `${kind} entered: only entered callback ran`);
      t.equal(executed, 1, `${kind} entered: entered callback result kept`);
      t.same(deferred, [], `${kind} entered: zero spurious budget deferrals`);
      t.same(splitDeferredEvents, [], `${kind} entered: zero SPLIT_DEFERRED events`);
      t.same(logs.warn, [], `${kind} entered: zero deferral warnings`);
    }
    t.same(
      {
        isShutdown: manager.isShutdown,
        state: manager.state,
        timers: armedTimerCount(manager),
        obligations: manager.deferredEvaluationObligations.size,
      },
      {isShutdown: true, state: OperationState.IDLE, timers: 0, obligations: 0},
      `${kind} ${mode}: clean stopped manager state`,
    );
  } finally {
    release.resolve();
    manager.shutdown();
  }
}

for (const kind of ['split', 'merge']) {
  for (const mode of ['live', 'held', 'entered']) {
    test(`two-candidate budget batch (${kind} / ${mode})`, (t) =>
      runBudgetBatchScenario(t, kind, mode));
  }
}

function buildFirstCandidateOutcome(kind, firstOutcome) {
  const nextAttemptAt = new Date(Date.now() + RETRY_DELAY_MS).toISOString();
  if (firstOutcome === 'ownership') {
    return {
      success: false,
      state: PARTITION_TRANSITION_STATE.DEFERRED,
      ownership: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
      reason: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
      retryScheduled: true,
      nextAttemptAt,
      retry: {nextAttemptAt},
    };
  }
  if (firstOutcome === 'deferred') {
    return {
      success: false,
      state: PARTITION_TRANSITION_STATE.DEFERRED,
      reason: 'admission_deferred',
      retryScheduled: true,
      nextAttemptAt,
      retry: {nextAttemptAt},
    };
  }
  if (firstOutcome === 'failed') {
    return {
      success: false,
      state: PARTITION_TRANSITION_STATE.FAILED,
      error: `${kind}_workflow_rejected`,
      workflowId: `wf-${kind}-1`,
    };
  }
  if (firstOutcome === 'thrown') {
    throw new Error(`${kind}_executor_boom`);
  }
  return {success: true, workflowId: `wf-${kind}-1`};
}

function assertLiveSecondEntryOutcome(t, ctx) {
  const {
    kind, firstOutcome, enteredIds, firstKey, secondKey,
    executed, deferred, errors, manager, splitDeferredEvents,
  } = ctx;
  t.same(
    enteredIds,
    [firstKey, secondKey],
    `${kind} ${firstOutcome} live: enters both candidates`,
  );
  if (firstOutcome === 'success') {
    t.equal(executed.length, 2, 'live: both candidates execute');
    t.same(deferred, [], 'live: zero deferrals');
    t.same(errors, [], 'live: zero errors');
    return;
  }
  if (firstOutcome === 'ownership' || firstOutcome === 'deferred') {
    const expectedReason = firstOutcome === 'ownership' ?
      WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER :
      'admission_deferred';
    t.equal(executed.length, 1, 'live: 2nd candidate succeeds');
    t.same(deferred.map(({reason}) => reason), [expectedReason],
      'live: 1st entered deferral recorded');
    t.same(errors, [], 'live: zero errors');
    t.ok(armedTimerCount(manager) >= 1, 'live: deferred retry timer armed');
    if (kind === 'split') {
      t.same(splitDeferredEvents, [{partitionId: 'a-p1', reason: expectedReason}]);
    }
    return;
  }
  t.equal(executed.length, 1, 'live: 2nd candidate still enters under budget 2');
  t.same(deferred, [], 'live: zero deferrals');
  t.equal(errors.length, 1, 'live: 1st error recorded');
}

function assertStoppedSecondEntryOutcome(t, ctx) {
  const {
    kind, firstOutcome, enteredIds, firstKey, executed, deferred, errors,
    manager, logs, splitDeferredEvents, mergeFailedEvents,
  } = ctx;
  t.same(
    enteredIds,
    [firstKey],
    `${kind} ${firstOutcome} stopped: 2nd candidate never entered`,
  );
  t.equal(armedTimerCount(manager), 0, 'stopped: zero timers armed');
  t.equal(manager.deferredEvaluationObligations.size, 0,
    'stopped: zero deferred obligations retained');
  if (firstOutcome === 'success') {
    t.equal(executed.length, 1, 'stopped: 1st success preserved');
    t.same(deferred, [], 'stopped: unentered 2nd gets zero deferral');
    t.same(errors, [], 'stopped: zero errors');
    t.same(splitDeferredEvents, [], 'stopped: zero SPLIT_DEFERRED events');
    return;
  }
  if (firstOutcome === 'ownership' || firstOutcome === 'deferred') {
    const expectedReason = firstOutcome === 'ownership' ?
      WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER :
      'admission_deferred';
    t.same(executed, [], 'stopped: unentered 2nd gets zero success');
    t.same(deferred.map(({reason}) => reason), [expectedReason],
      'stopped: 1st entered deferral kept, 2nd unentered gets zero deferral');
    t.same(errors, [], 'stopped: zero errors');
    t.equal(logs.warn.length, 1, 'stopped: only 1st deferral warned');
    if (kind === 'split') {
      t.same(
        splitDeferredEvents,
        [{partitionId: 'a-p1', reason: expectedReason}],
        'stopped: SPLIT_DEFERRED emitted only for entered 1st candidate',
      );
    }
    return;
  }
  const expectedError = firstOutcome === 'failed' ?
    `${kind}_workflow_rejected` :
    `${kind}_executor_boom`;
  t.same(executed, [], 'stopped: unentered 2nd gets zero success');
  t.same(deferred, [], 'stopped: unentered 2nd gets zero deferral');
  t.same(errors.map(({error}) => error), [expectedError],
    'stopped: 1st entered error kept, 2nd unentered gets zero error');
  t.equal(logs.error.length, 1, 'stopped: only 1st error logged');
  t.same(splitDeferredEvents, [], 'stopped: zero SPLIT_DEFERRED events');
  if (kind === 'merge' && firstOutcome === 'failed') {
    t.equal(mergeFailedEvents.length, 1, 'stopped: MERGE_FAILED emitted for 1st');
  }
}

/**
 * S05 paired control: stop during a first candidate that leaves a second
 * entry possible while live — covers non-consuming ownership deferral under
 * budget=1, budget=2 success, entered deferral, entered failure return, and
 * entered thrown error for both merge and split.
 */
async function runSecondEntryControl(t, {kind, firstOutcome, budget, stopDuringFirst}) {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START,
  });
  let manager;
  const release = Promise.withResolvers();
  try {
    const rows = buildTwoCandidateInventory(kind, START);
    const reached = Promise.withResolvers();
    const enteredIds = [];
    const firstKey = kind === 'split' ? 'a-p1' : 'a-p1:a-p2';
    const secondKey = kind === 'split' ? 'b-p1' : 'b-p1:b-p2';

    const execute = async (arg) => {
      enteredIds.push(candidateKey(kind, arg));
      if (enteredIds.length > 1) return {success: true, workflowId: `wf-${kind}-2`};
      if (stopDuringFirst) {
        reached.resolve();
        await release.promise;
      }
      return buildFirstCandidateOutcome(kind, firstOutcome);
    };

    const engine = new SQLQueryEngine({
      nodeId: NODE_ID,
      migrationAutoWire: false,
      autoStartDistributedTransactionRecovery: false,
    });
    manager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      maxAutoExecuteSplitsPerEvaluation: budget,
      maxAutoExecuteMergesPerEvaluation: budget,
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      listPartitions: async () => [...rows],
      getPartitionMetrics: async () => ({
        sizeBytes: 4096,
        queriesPerMinute: kind === 'split' ? 1200 : 0,
      }),
      executeSplitCandidate: execute,
      executeMergeCandidate: execute,
    });
    const logs = attachCaptureLogger(manager);
    const splitDeferredEvents = [];
    const mergeFailedEvents = [];
    manager.on(SPLIT_MERGE_EVENT.SPLIT_DEFERRED, (payload) => {
      splitDeferredEvents.push(payload);
    });
    manager.on(SPLIT_MERGE_EVENT.MERGE_FAILED, (payload) => {
      mergeFailedEvents.push(payload);
    });
    engine.setPartitionSplitMergeManager(manager);

    const evaluation = manager.evaluateAllPartitions();
    if (stopDuringFirst) {
      await reached.promise;
      await engine.shutdown();
      release.resolve();
    }
    const result = await evaluation;

    const prefix = kind === 'split' ? 'Split' : 'Merge';
    const outcomeCtx = {
      kind, firstOutcome, enteredIds, firstKey, secondKey,
      executed: result[`executed${prefix}s`],
      deferred: result[`${kind}Deferred`],
      errors: result[`${kind}Errors`],
      manager, logs, splitDeferredEvents, mergeFailedEvents,
    };
    if (!stopDuringFirst) {
      assertLiveSecondEntryOutcome(t, outcomeCtx);
      await engine.shutdown();
    } else {
      assertStoppedSecondEntryOutcome(t, outcomeCtx);
    }
    t.equal(manager.isShutdown, true);
    t.equal(manager.state, OperationState.IDLE);
  } finally {
    release.resolve();
    manager?.shutdown();
    mock.timers.reset();
  }
}

const SECOND_ENTRY_MATRIX = Object.freeze([
  {kind: 'merge', firstOutcome: 'ownership', budget: 1},
  {kind: 'split', firstOutcome: 'ownership', budget: 1},
  {kind: 'merge', firstOutcome: 'success', budget: 2},
  {kind: 'split', firstOutcome: 'success', budget: 2},
  {kind: 'merge', firstOutcome: 'deferred', budget: 2},
  {kind: 'split', firstOutcome: 'deferred', budget: 2},
  {kind: 'merge', firstOutcome: 'failed', budget: 2},
  {kind: 'split', firstOutcome: 'failed', budget: 2},
  {kind: 'merge', firstOutcome: 'thrown', budget: 2},
  {kind: 'split', firstOutcome: 'thrown', budget: 2},
]);

for (const spec of SECOND_ENTRY_MATRIX) {
  for (const stopDuringFirst of [false, true]) {
    const modeLabel = stopDuringFirst ? 'stopped-during-first' : 'live';
    test(
      `two-candidate non-consuming/non-success control (${spec.kind} ` +
        `${spec.firstOutcome} budget=${spec.budget} / ${modeLabel})`,
      (t) => runSecondEntryControl(t, {...spec, stopDuringFirst}),
    );
  }
}

test('per-candidate pressure deferral and capacity preflight refusal preserve ' +
  'live pressure while suppressing unentered candidates after SQL shutdown',
async (t) => {
  mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: START,
  });
  const managers = [];
  try {
    // 1. Per-candidate pressure for both split and merge: live defers 2nd
    //    candidate under pressure (with SPLIT_DEFERRED event & retry timer);
    //    stopping during 1st suppresses 2nd with zero pressure/deferral/timer.
    for (const kind of ['split', 'merge']) {
      for (const stopDuringFirst of [false, true]) {
        const rows = buildTwoCandidateInventory(kind, START);
        const reached = Promise.withResolvers();
        const release = Promise.withResolvers();
        let evalPressureCalls = 0;
        const entered = [];
        const engine = new SQLQueryEngine({
          nodeId: NODE_ID,
          migrationAutoWire: false,
          autoStartDistributedTransactionRecovery: false,
        });
        const manager = new PartitionSplitMergeManager({
          nodeId: NODE_ID,
          maxAutoExecuteSplitsPerEvaluation: 2,
          maxAutoExecuteMergesPerEvaluation: 2,
          pressureGovernor: {
            configure() {},
            evaluate: () => {
              evalPressureCalls += 1;
              // Call 1: evaluation entry check -> allow.
              // Call 2: 1st candidate check -> allow.
              // Call 3+: 2nd candidate check -> per-candidate defer.
              if (evalPressureCalls >= 3) {
                return {action: 'defer', retryAfterMs: 4_000};
              }
              return {action: 'allow', retryAfterMs: 0};
            },
          },
          tablePolicyService: {
            getPolicyForPartition: async () => ({...TEST_POLICY}),
          },
          listPartitions: async () => [...rows],
          getPartitionMetrics: async () => ({
            sizeBytes: 4096,
            queriesPerMinute: kind === 'split' ? 1200 : 0,
          }),
          executeSplitCandidate: async (partitionId) => {
            entered.push(partitionId);
            if (stopDuringFirst && entered.length === 1) {
              reached.resolve();
              await release.promise;
            }
            return {success: true, workflowId: `wf-${partitionId}`};
          },
          executeMergeCandidate: async (candidate) => {
            entered.push(`${candidate.leftId}:${candidate.rightId}`);
            if (stopDuringFirst && entered.length === 1) {
              reached.resolve();
              await release.promise;
            }
            return {success: true, workflowId: `wf-${candidate.leftId}`};
          },
        });
        managers.push(manager);
        attachCaptureLogger(manager);
        const splitDeferredEvents = [];
        manager.on(SPLIT_MERGE_EVENT.SPLIT_DEFERRED, (payload) => {
          splitDeferredEvents.push(payload);
        });
        engine.setPartitionSplitMergeManager(manager);

        const evaluation = manager.evaluateAllPartitions();
        if (stopDuringFirst) {
          await reached.promise;
          await engine.shutdown();
          release.resolve();
        }
        const result = await evaluation;
        const deferred = result[`${kind}Deferred`];
        if (!stopDuringFirst) {
          t.equal(entered.length, 1, `${kind} live pressure: 1st entered, 2nd gated`);
          t.same(
            deferred.map(({reason}) => reason),
            [SPLIT_MERGE_REASON.CONTROL_PLANE_BACKPRESSURE],
            `${kind} live pressure: 2nd candidate deferred by per-candidate pressure`,
          );
          t.ok(armedTimerCount(manager) >= 1,
            `${kind} live pressure: deferred retry timer armed`);
          if (kind === 'split') {
            t.same(splitDeferredEvents, [{
              partitionId: 'b-p1',
              reason: SPLIT_MERGE_REASON.CONTROL_PLANE_BACKPRESSURE,
            }]);
          }
          await engine.shutdown();
        } else {
          t.equal(entered.length, 1, `${kind} stopped pressure: 1st only`);
          t.equal(evalPressureCalls, 2,
            `${kind} stopped pressure: 2nd never reached pressure check`);
          t.same(deferred, [],
            `${kind} stopped pressure: zero pressure deferral for unentered 2nd`);
          t.same(splitDeferredEvents, [],
            `${kind} stopped pressure: zero SPLIT_DEFERRED events`);
          t.equal(armedTimerCount(manager), 0,
            `${kind} stopped pressure: zero timers armed`);
        }
      }
    }

    // 2. Capacity preflight refusal (live DENY) vs held ALLOW across shutdown.
    const rows = buildTwoCandidateInventory('split', START).slice(0, 1);
    const denyEvents = [];
    const denyEngine = new SQLQueryEngine({
      nodeId: NODE_ID,
      migrationAutoWire: false,
      autoStartDistributedTransactionRecovery: false,
    });
    const denyManager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      listPartitions: async () => [...rows],
      getPartitionMetrics: async () => ({sizeBytes: 4096, queriesPerMinute: 1200}),
      storageAccountingService: {
        estimateReplicaBytes: ({sizeBytes}) => sizeBytes * 2,
      },
      storageAdmissionService: {
        checkSplit: async () => ({
          decision: ADMISSION_DECISION.DENY,
          reason: 'node_disk_full',
        }),
      },
      executeSplitCandidate: async () => {
        throw new Error('denied split must never enter executor');
      },
    });
    managers.push(denyManager);
    attachCaptureLogger(denyManager);
    denyManager.on(SPLIT_MERGE_EVENT.SPLIT_DEFERRED, (payload) => {
      denyEvents.push(payload);
    });
    denyEngine.setPartitionSplitMergeManager(denyManager);
    const denyResult = await denyManager.evaluateAllPartitions({
      targetNodeId: 'node-target',
    });
    t.same(denyResult.splitCandidates, [], 'capacity refusal keeps candidate out');
    t.same(
      denyResult.splitDeferred.map(({partitionId, reason}) => ({partitionId, reason})),
      [{partitionId: 'a-p1', reason: SPLIT_MERGE_REASON.INSUFFICIENT_CAPACITY}],
      'capacity refusal recorded in splitDeferred',
    );
    t.same(denyEvents, [{
      partitionId: 'a-p1',
      reason: SPLIT_MERGE_REASON.INSUFFICIENT_CAPACITY,
    }], 'capacity refusal emits SPLIT_DEFERRED');
    await denyEngine.shutdown();

    // Held ALLOW preflight across SQL shutdown: admitted candidate is not
    // dispatched and receives zero budget deferral.
    const preflightReached = Promise.withResolvers();
    const preflightRelease = Promise.withResolvers();
    let heldEntered = 0;
    const heldEvents = [];
    const heldEngine = new SQLQueryEngine({
      nodeId: NODE_ID,
      migrationAutoWire: false,
      autoStartDistributedTransactionRecovery: false,
    });
    const heldManager = new PartitionSplitMergeManager({
      nodeId: NODE_ID,
      pressureGovernor: {
        configure() {},
        evaluate: () => ({action: 'allow', retryAfterMs: 0}),
      },
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      listPartitions: async () => [...rows],
      getPartitionMetrics: async () => ({sizeBytes: 4096, queriesPerMinute: 1200}),
      storageAccountingService: {
        estimateReplicaBytes: ({sizeBytes}) => sizeBytes * 2,
      },
      storageAdmissionService: {
        checkSplit: async () => {
          preflightReached.resolve();
          await preflightRelease.promise;
          return {decision: ADMISSION_DECISION.ALLOW, reason: 'ok'};
        },
      },
      executeSplitCandidate: async () => {
        heldEntered += 1;
        return {success: true};
      },
    });
    managers.push(heldManager);
    attachCaptureLogger(heldManager);
    heldManager.on(SPLIT_MERGE_EVENT.SPLIT_DEFERRED, (payload) => {
      heldEvents.push(payload);
    });
    heldEngine.setPartitionSplitMergeManager(heldManager);
    const heldEval = heldManager.evaluateAllPartitions({targetNodeId: 'node-target'});
    await preflightReached.promise;
    await heldEngine.shutdown();
    preflightRelease.resolve();
    const heldResult = await heldEval;
    t.same(heldResult.splitCandidates, ['a-p1'], 'preflight admitted candidate');
    t.equal(heldEntered, 0, 'held preflight across shutdown enters zero executors');
    t.same(heldResult.splitDeferred, [], 'held preflight across shutdown defers zero');
    t.same(heldEvents, [], 'held preflight emits zero SPLIT_DEFERRED');
  } finally {
    for (const manager of managers) {
      manager.shutdown();
    }
    mock.timers.reset();
  }
});

test('every manager event listener survives repeated SQL shutdown, releases ' +
  'via detach/GC without disposal, and clears completely on explicit manager.shutdown()',
async (t) => {
  // 1. All 8 SPLIT_MERGE_EVENT listeners survive 1st and 2nd SQL shutdown,
  //    then clear completely on explicit manager.shutdown().
  const engine = new SQLQueryEngine({
    nodeId: NODE_ID,
    migrationAutoWire: false,
    autoStartDistributedTransactionRecovery: false,
  });
  const manager = new PartitionSplitMergeManager({nodeId: NODE_ID});
  const logs = attachCaptureLogger(manager);
  engine.setPartitionSplitMergeManager(manager);

  const receivedByEvent = Object.fromEntries(
    ALL_MANAGER_EVENTS.map((eventName) => [eventName, []]),
  );
  for (const eventName of ALL_MANAGER_EVENTS) {
    manager.on(eventName, (payload) => {
      receivedByEvent[eventName].push(payload);
    });
  }

  await engine.shutdown();
  await engine.shutdown();
  t.equal(manager.isShutdown, true, 'manager stays stopped after 2nd SQL shutdown');
  for (const eventName of ALL_MANAGER_EVENTS) {
    t.equal(
      manager.listenerCount(eventName),
      1,
      `listener for ${eventName} preserved across repeated SQL shutdown`,
    );
    manager.emit(eventName, {eventName, phase: 'after-sql-shutdown'});
    t.equal(
      receivedByEvent[eventName].length,
      1,
      `listener for ${eventName} still receives events after SQL shutdown`,
    );
  }
  t.same(
    logs.info.filter(({message}) => message === SPLIT_MERGE_LOG_MSG.MANAGER_SHUTDOWN),
    [],
    'SQL shutdown does not log full MANAGER_SHUTDOWN disposal',
  );

  // Explicit manager.shutdown() disposes EVERY event listener.
  manager.shutdown();
  t.same(manager.eventNames(), [], 'explicit manager.shutdown() clears every event');
  for (const eventName of ALL_MANAGER_EVENTS) {
    t.equal(manager.listenerCount(eventName), 0, `${eventName} listener removed`);
    manager.emit(eventName, {eventName, phase: 'after-explicit-disposal'});
    t.equal(
      receivedByEvent[eventName].length,
      1,
      `no delivery for ${eventName} after explicit manager.shutdown()`,
    );
  }
  t.equal(
    logs.info.filter(({message}) => message === SPLIT_MERGE_LOG_MSG.MANAGER_SHUTDOWN)
      .length,
    1,
    'explicit manager.shutdown() logs MANAGER_SHUTDOWN',
  );

  // 2. Listener lifetime via explicit release and reference-drop / GC
  //    (separate from explicit manager.shutdown() disposal).
  const detachEngine = new SQLQueryEngine({
    nodeId: NODE_ID,
    migrationAutoWire: false,
    autoStartDistributedTransactionRecovery: false,
  });
  const detachManager = new PartitionSplitMergeManager({nodeId: NODE_ID});
  detachEngine.setPartitionSplitMergeManager(detachManager);
  const manualHandler = () => {};
  detachManager.on(SPLIT_MERGE_EVENT.SPLIT_COMPLETED, manualHandler);
  await detachEngine.shutdown();
  t.equal(detachManager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_COMPLETED), 1);
  detachManager.off(SPLIT_MERGE_EVENT.SPLIT_COMPLETED, manualHandler);
  t.equal(
    detachManager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_COMPLETED),
    0,
    'explicit listener release works without manager.shutdown()',
  );
  detachEngine.setPartitionSplitMergeManager(null);
  t.equal(detachEngine.partitionSplitMergeManager, null, 'engine reference released');
  t.equal(
    detachEngine.tableCreationService.partitionSplitMergeManager,
    null,
    'tableCreationService reference released',
  );

  // Reference-drop GC witness without calling manager.shutdown():
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  let weakManager;
  let weakListener;
  await (async () => {
    const gcEngine = new SQLQueryEngine({
      nodeId: NODE_ID,
      migrationAutoWire: false,
      autoStartDistributedTransactionRecovery: false,
    });
    const gcManager = new PartitionSplitMergeManager({nodeId: NODE_ID});
    gcEngine.setPartitionSplitMergeManager(gcManager);
    gcManager.startPeriodicEvaluation();
    gcManager.requestEvaluation({reasonCode: 'write_activity', partitionIds: ['p1']});
    const retainedListener = () => {};
    for (const eventName of ALL_MANAGER_EVENTS) {
      gcManager.on(eventName, retainedListener);
    }
    weakManager = new WeakRef(gcManager);
    weakListener = new WeakRef(retainedListener);
    await gcEngine.shutdown();
    // Release engine references without ever calling gcManager.shutdown().
    gcEngine.setPartitionSplitMergeManager(null);
  })();
  for (let attempt = 0; attempt < 5; attempt++) {
    await new Promise(setImmediate);
    gc();
    if (weakManager.deref() === undefined && weakListener.deref() === undefined) {
      break;
    }
  }
  t.equal(
    weakManager.deref(),
    undefined,
    'stopped manager is collectible on reference drop without manager.shutdown()',
  );
  t.equal(
    weakListener.deref(),
    undefined,
    'retained listeners are collectible once manager references are dropped',
  );
});

function createStabilizationRebalancer(entityId, {stopped = false} = {}) {
  const rebalancer = new UnifiedRebalancer(
    withNodeReadinessService('UnifiedRebalancer', {
      entityId,
      entityType: SERVICE_TYPE.PARTITION,
      nodeId: NODE_ID,
      systemTableCache: {
        getAll: () => [],
        get: () => null,
        find: () => null,
        onCacheChange() {},
        offCacheChange() {},
      },
      cdcIntegrationService: {
        subscribe() {},
        unsubscribe() {},
      },
      tablePolicyService: {
        getPolicyForPartition: async () => ({...TEST_POLICY}),
      },
      messageRouter: {
        register() {},
        unregister() {},
        send: async () => ({}),
      },
      rebalanceCoordinator: {
        on() {},
        off() {},
        getOperationsForEntity: () => [],
      },
      stabilizationPeriodMs: 60_000,
      setTimeoutFn: (fn, delay) => ({fn, delay, cleared: false}),
      clearTimeoutFn: (handle) => {
        if (handle) {
          handle.cleared = true;
        }
      },
    }),
  );
  rebalancer.isLeader = true;
  if (stopped) {
    rebalancer.shutdown();
  }
  return rebalancer;
}

for (const shutdownDuringClear of [false, true]) {
  const label = shutdownDuringClear ?
    'SQL shutdown during terminal clear' :
    'live engine';
  test(`recovered split terminal notification (${label})`, async (t) => {
    const store = await openDescriptorRecordStore(t, {
      partitions: [{partition_id: 'users-p1'}, {partition_id: 'users-p3'}],
    });
    const view = openView(store);
    const {workflow} = buildWorkflow({
      cdcIntegrationService: store.cdcFor('A'),
      getTableInfo: () => view.row(),
      listTableInfos: () => view.list(),
      getPartitionInfo: (id) => store.partitionRow(id),
      parsePartitionTransition,
      topologyAdapter: null,
      listTablePartitionRows: () =>
        store.partitionIds().map((id) => store.partitionRow(id)),
      groupRetirementScheduler: idleScheduler,
      groupRetirementLeaseScheduler: idleScheduler,
    });
    readAuthoritativelyFrom(workflow, store);
    workflow.readCommittedGroupMembers = async () => ({
      replicaIds: ['r1'],
      nodeIdsByReplicaId: {},
    });
    workflow.listPartitionServiceRows = (partitionId) => [{
      partition_id: partitionId,
      replica_id: 'r1',
      node_id: 'n-r1',
    }];
    workflow.deliverReplicaRemoval = async () => ({status: 'completed'});

    const engine = new SQLQueryEngine({
      nodeId: NODE_ID,
      migrationAutoWire: false,
      autoStartDistributedTransactionRecovery: false,
    });
    const manager = new PartitionSplitMergeManager({nodeId: NODE_ID});
    engine.setPartitionSplitMergeManager(manager);
    engine.managedSplitWorkflow = workflow;

    const callbacks = [];
    const observed = [];
    const childRebalancers = new Map();
    workflow.splitCompletionListener = (result) => {
      callbacks.push(result);
      manager.emit(SPLIT_MERGE_EVENT.SPLIT_COMPLETED, result);
    };
    manager.on(SPLIT_MERGE_EVENT.SPLIT_COMPLETED, (result) => {
      observed.push(result);
      for (const childId of [
        result?.leftPartition?.partitionId,
        result?.rightPartition?.partitionId,
      ].filter(Boolean)) {
        childRebalancers.get(childId)?.recordStateChange(
          STABILIZATION_RESET_TRIGGER.SPLIT_COMPLETED,
        );
      }
    });

    const reached = Promise.withResolvers();
    const released = Promise.withResolvers();
    const persistClear = workflow.persistTerminalTransitionClear.bind(workflow);
    let childIds;
    workflow.persistTerminalTransitionClear = async (...args) => {
      childIds = store.metadata()[
        PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS
      ];
      childRebalancers.set(
        childIds[0],
        createStabilizationRebalancer(childIds[0], {stopped: false}),
      );
      childRebalancers.set(
        childIds[1],
        createStabilizationRebalancer(childIds[1], {stopped: true}),
      );
      reached.resolve();
      await released.promise;
      return persistClear(...args);
    };

    let closing;
    const close = () =>
      within(closing ??= engine.shutdown(), 'engine shutdown');
    t.teardown(async () => {
      released.resolve();
      await close();
      for (const rebalancer of childRebalancers.values()) {
        rebalancer.shutdown();
      }
      manager.shutdown();
    });

    const {workflowId} = await within(workflow.execute('users-p1'), 'execute');
    const fenceToken = store.metadata().workflowFenceToken;
    const acknowledge = (status) => {
      workflow.workflowCoordinator.removeWorkflow(workflowId);
      return workflow.acknowledgeSourceParticipant(workflowId, {
        [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]:
          SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
        [PARTICIPANT_ACK_FIELD.STATUS]: status,
        [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fenceToken,
        [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: 1000,
        ...(status === SPLIT_ACK_STATUS.CATCHUP_READY ?
          {[PARTICIPANT_ACK_FIELD.CHECKPOINT]:
            fixtureSplitReadyCheckpoint(store.metadata())} :
          {}),
      });
    };
    for (const status of [
      SPLIT_ACK_STATUS.SNAPSHOT_STARTED,
      SPLIT_ACK_STATUS.CATCHUP_READY,
      SPLIT_ACK_STATUS.CUTOVER_APPLIED,
    ]) {
      const ack = await within(acknowledge(status), status);
      t.equal(ack.result, 'accepted', `${status} accepted`);
    }

    const cleanup = acknowledge(SPLIT_ACK_STATUS.CLEANUP_COMPLETED);
    await within(
      Promise.race([
        reached.promise,
        cleanup.then(() => {
          if (!childIds) {
            throw new Error('cleanup finished without a terminal clear');
          }
        }),
      ]),
      'terminal clear hold',
    );
    if (shutdownDuringClear) {
      await close();
      await engine.shutdown();
      t.equal(manager.isShutdown, true, 'automatic evaluation stopped');
    }
    t.same([callbacks.length, observed.length], [0, 0], 'no early delivery');
    t.ok(
      store.tablesRow().partition_transition_state !== null,
      'terminal clear is still pending',
    );
    released.resolve();
    const ack = await within(cleanup, 'cleanup acknowledgement');
    if (!shutdownDuringClear) {
      await close();
    }

    t.equal(ack.result, 'accepted', 'cleanup accepted');
    t.equal(
      store.tablesRow().partition_transition_state,
      null,
      'terminal transition cleared',
    );
    t.notOk(store.partitionIds().includes('users-p1'), 'source row removed');
    t.equal(callbacks.length, 1, 'workflow callback fired once');
    t.equal(observed.length, 1, 'manager observer fired once');
    t.equal(childIds.length, 2, 'two child partition ids recorded');
    t.same(
      [
        observed[0]?.leftPartition?.partitionId,
        observed[0]?.rightPartition?.partitionId,
      ],
      childIds,
      'observer received both child ids',
    );

    const activeChild = childRebalancers.get(childIds[0]);
    const stoppedChild = childRebalancers.get(childIds[1]);
    t.equal(activeChild.isShuttingDown, false, 'active child is live');
    t.equal(stoppedChild.isShuttingDown, true, 'stopped child is shutting down');
    t.ok(
      activeChild.stabilizationTimer !== null,
      'active child rebalancer received stabilization reset',
    );
    t.equal(
      stoppedChild.stabilizationTimer,
      null,
      'stopped child rebalancer was never resurrected by late delivery',
    );

    // Explicit manager.shutdown() disposes listeners cleanly.
    manager.shutdown();
    t.equal(
      manager.listenerCount(SPLIT_MERGE_EVENT.SPLIT_COMPLETED),
      0,
      'explicit manager.shutdown() removes listeners',
    );
    manager.emit(SPLIT_MERGE_EVENT.SPLIT_COMPLETED, observed[0]);
    t.equal(observed.length, 1, 'no delivery after explicit manager.shutdown()');
  });
}
