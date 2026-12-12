/**
 * Track A Witness 2:
 * - Class E: Foreign-owner CATCHUP_READY bounded cutover wait (CDC wake,
 *   bumped-fence acceptance for the same (workflowId, workflowAttempt), and
 *   fail-closed on abort/superseded/attempt-mismatch/lower-fence/deadline).
 * - Classes C & D: Typed transient retryability on pre-submission child
 *   routing unavailability (NOT_LEADER when routable services exist,
 *   PARTITION_ROUTE_UNAVAILABLE when candidates are readiness-filtered, and
 *   strict fail-closed when superseded or missing partition record).
 * - Snapshot backfill side-effect plan skips size update & split evaluation.
 */
import {fixtureSplitReadyCheckpoint} from './source-mirror-reservation-fixture.js';
import {test} from '../../src/test-helpers/tap.js';
import {TABLES} from '../../src/constants/index.js';
import {
  PARTITION_SPLIT_MIRROR_ORIGIN,
  PARTITION_TRANSITION_STATE,
  PARTITION_TRANSITION_METADATA_FIELD,
} from '../../src/partition/partition-constants.js';
import {
  PARTITION_WRITE_LEADERSHIP_REFUSAL,
} from '../../src/partition/partition-service-constants.js';
import {
  PARTITION_ROUTE_UNAVAILABLE_FAILURE_CODE,
  buildPartitionWriteSideEffectPlan,
  isTransientWriteFailure,
} from '../../src/partition/partition-write-kernel.js';
import {
  attachMirroredWriteErrorMetadata,
  routeSnapshotBatchWithRetry,
} from '../../src/partition/partition-snapshot-backfill-retry.js';
import {
  ManagedSplitWorkflow,
} from '../../src/partition/managed-split-workflow.js';
import {
  PARTICIPANT_ACK_FIELD,
  PARTICIPANT_ACK_RESULT,
} from '../../src/workflow/workflow-constants.js';
import {SPLIT_ACK_STATUS} from '../../src/partition/split-ack-constants.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {
  QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
} from '../../src/query/query-execution-budget.js';
import {dispositionOf} from
  '../../src/query/sql-query-engine-participant-wire.js';
import {
  buildDeliveryEnvelope,
} from '../../src/transport/transport-semantic-outcome.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  createCommittedServeEligibilityOwner,
  serveEligibilityAnswer,
} from '../control-plane/serve-eligibility-test-support.js';
import {
  createAdmissionResult,
  createTransactionCoordinator,
} from './managed-split-workflow-test-helpers.js';
import {
  openDescriptorRecordStore,
  openView,
  parsePartitionTransition,
  readAuthoritativelyFrom,
  recordingLogger,
  turns,
} from './workflow-record-sqlite-world.js';

ConfigurationManager.getInstance().initialize();

const SOURCE = 'users-p1';
const LEFT_CHILD = 'users-p-left';
const RIGHT_CHILD = 'users-p-right';
const LEASE_MS = 60_000;

function createScheduler() {
  const armed = [];
  return {
    pending: () => armed.filter((timer) => !timer.cleared),
    setTimeout(fn, ms) {
      const entry = {fn, ms, cleared: false};
      armed.push(entry);
      return entry;
    },
    clearTimeout(entry) {
      if (entry) entry.cleared = true;
    },
  };
}

function createTablesBus(store) {
  const listeners = new Set();
  const emit = () => {
    if (!store.db?.open) return;
    const row = store.tablesRow();
    for (const listener of [...listeners]) {
      listener(TABLES.TABLES, 'UPDATE', {...row});
    }
  };
  return {listeners, emit};
}

const PROVISION_NODES = Object.freeze(['node-a', 'node-b', 'node-c']);
const ROUTABLE_NODES = Object.freeze(['node-a', 'node-b']);

function buildProvisioningStubs() {
  const probeInitialTablePartitionProvisioning = async (ctx) => {
    const targets = [...(ctx?.targetNodeIds || [])];
    return {
      existingRoutableNodeIds: [],
      candidateTargetNodeIds: targets,
      admittedTargetNodeIds: targets,
      rejectedTargetNodePlans: [],
      maximumProvisionableReplicaCount: targets.length,
    };
  };
  return {
    isLocalManagedSplitLeader: () => true,
    calculateQuorumReplicaCount: () => 2,
    resolveProvisionTargetNodeIds: () => PROVISION_NODES,
    getRoutablePartitionServiceNodeIds: () => ROUTABLE_NODES,
    waitForTablePartitionMetadata: async () => {},
    probeInitialTablePartitionProvisioning,
    provisionInitialTablePartition: async () => {},
    listPartitionServiceRows: (partitionId) => [
      {partition_id: partitionId, replica_id: `${partitionId}-r1`, node_id: 'node-a'},
    ],
    readCommittedGroupMembers: async (partitionId) => ({
      replicaIds: [`${partitionId}-r1`], nodeIdsByReplicaId: {},
    }),
    deliverReplicaRemoval: async () => ({status: 'completed'}),
  };
}

function createScopedRowObserver(bus, state) {
  return (listener) => {
    const wrapped = (...args) => {
      if (!state.dead) listener(...args);
    };
    bus.listeners.add(wrapped);
    return () => bus.listeners.delete(wrapped);
  };
}

function createSplitOwner({store, bus, name, clock, scheduler, onStartSplit}) {
  const view = openView(store);
  const log = recordingLogger();
  const state = {dead: false};
  const workflow = new ManagedSplitWorkflow({
    nodeId: `node-${name}`,
    workflowOwnerId: `owner-${name}`,
    cdcIntegrationService: store.cdcFor(name),
    getTableInfo: () => view.row(),
    listTableInfos: () => view.list(),
    getPartitionInfo: (id) => store.partitionRow(id),
    listTablePartitionRows: () =>
      store.partitionIds().map((id) => store.partitionRow(id)),
    resolveActivePartitionVersion: (row) =>
      Number(row?.active_partition_version) || 1,
    parsePartitionTransition,
    ...buildProvisioningStubs(),
    observeSystemRows: createScopedRowObserver(bus, state),
    buildManagedSplitPlan: async () => ({
      medianKey: 'm',
      leftPartition: {partitionId: LEFT_CHILD, keyRange: {start: null, end: 'm'}},
      rightPartition: {partitionId: RIGHT_CHILD, keyRange: {start: 'm', end: null}},
    }),
    storageAdmissionService: {
      async checkSplit() {
        return createAdmissionResult();
      },
    },
    startSplitReplicationOnSourcePartition: onStartSplit || (async () => {}),
    resolveSplitChildLeaderRoutingEvidence: () => ({
      leaderNodeId: 'node-a', routableNodeIds: ['node-a', 'node-b'],
    }),
    transactionCoordinator: createTransactionCoordinator(() => clock.now),
    logger: log.logger,
    now: () => clock.now,
    workflowLeaseMs: LEASE_MS,
    groupRetirementScheduler: scheduler,
    groupRetirementLeaseScheduler: scheduler,
  });
  readAuthoritativelyFrom(workflow, store);
  return {workflow, log, state, view};
}

function makeSourceAck(status, fence, attempt, now, metadata) {
  return {
    [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: 'source-partition',
    [PARTICIPANT_ACK_FIELD.STATUS]: status,
    [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fence,
    [PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt,
    [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: now,
    ...(status === SPLIT_ACK_STATUS.CATCHUP_READY ? {[PARTICIPANT_ACK_FIELD.CHECKPOINT]:
      fixtureSplitReadyCheckpoint({
        ...metadata, workflowFenceToken: fence, workflowAttempt: attempt,
      })} : {}),
  };
}

async function openTwoOwnerSplitPair(t, startNow) {
  const store = await openDescriptorRecordStore(t, {
    partitions: [{partition_id: SOURCE, leader_node_id: 'n1'}],
  });
  const bus = createTablesBus(store);
  const clock = {now: startNow};
  const nodeA = createSplitOwner({
    store, bus, name: 'A', clock, scheduler: createScheduler(),
  });
  const schedulerB = createScheduler();
  const nodeB = createSplitOwner({
    store, bus, name: 'B', clock, scheduler: schedulerB,
  });
  t.teardown(() => {
    nodeA.workflow.shutdown();
    nodeB.workflow.shutdown();
  });
  return {store, bus, clock, nodeA, nodeB, schedulerB};
}

test('Class E: foreign-owner CATCHUP_READY waits for live owner cutover via CDC ' +
  'and accepts bumped-fence SPLIT_CUTOVER_ACTIVE for the same (workflowId, attempt)',
async (t) => {
  const {store, bus, clock, nodeA, nodeB} = await openTwoOwnerSplitPair(t, 20_000);

  const prepared = await nodeA.workflow.execute(SOURCE);
  t.equal(prepared.success, true);
  const {workflowId} = prepared;
  const {workflowFenceToken: fence, workflowAttempt: attempt} = store.metadata();

  await nodeB.workflow.acknowledgeSourceParticipant(
    workflowId, makeSourceAck(SPLIT_ACK_STATUS.SNAPSHOT_STARTED, fence, attempt, clock.now),
  );

  // Schedule Owner A to observe CATCHUP_READY and apply cutover 50ms later
  // (simulating real cross-node CDC latency of 1-2s).
  const cutoverTimer = setTimeout(() => {
    bus.emit();
    setTimeout(() => bus.emit(), 40);
  }, 50);
  t.teardown(() => clearTimeout(cutoverTimer));

  // Notify Node B whenever store mutates `tables`.
  store.observers.push((write) => {
    if (write.changes > 0 && /UPDATE\s+tables\b/iu.test(write.sql)) {
      setImmediate(() => {
        if (store.tablesRow()?.partition_transition_state ===
            PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) {
          bus.emit();
        }
      });
    }
  });

  const catchupAck = await nodeB.workflow.acknowledgeSourceParticipant(
    workflowId,
    makeSourceAck(SPLIT_ACK_STATUS.CATCHUP_READY, fence, attempt, clock.now, store.metadata()),
  );
  t.equal(catchupAck.result, PARTICIPANT_ACK_RESULT.ACCEPTED);
  t.equal(catchupAck.splitCutoverApplied, true,
    'live foreign owner advancing to SPLIT_CUTOVER_ACTIVE resolves splitCutoverApplied=true');

  // Bumped-fence SPLIT_CUTOVER_ACTIVE on same (workflowId, attempt) -> accepted!
  const bumpedMeta = {...store.metadata(), workflowFenceToken: fence + 1};
  store.db.prepare(
    'UPDATE tables SET partition_transition_metadata = ?, ' +
    'partition_transition_generation = partition_transition_generation + 1 ' +
    'WHERE table_id = ?',
  ).run(JSON.stringify(bumpedMeta), store.tablesRow().table_id);
  nodeB.workflow.workflowCoordinator.removeWorkflow(workflowId);
  nodeB.workflow.workflowRecordLineages?.delete(workflowId);

  const dupBumped = await nodeB.workflow.acknowledgeSourceParticipant(
    workflowId,
    makeSourceAck(SPLIT_ACK_STATUS.CATCHUP_READY, fence, attempt, clock.now, store.metadata()),
  );
  // Duplicate eventId replays against the bumped-fence SPLIT_CUTOVER_ACTIVE row
  // for the same (workflowId, attempt) and confirms splitCutoverApplied=true.
  t.equal(dupBumped.result, PARTICIPANT_ACK_RESULT.DUPLICATE);
  t.equal(dupBumped.splitCutoverApplied, true,
    'duplicate ack on real bumped-fence SPLIT_CUTOVER_ACTIVE returns splitCutoverApplied=true');

  // Directly exercise reactToSplitCutoverOnAck when SPLIT_CUTOVER_ACTIVE has
  // bumped fence (fence + 1 >= ackFence) for the SAME (workflowId, attempt),
  // vs negative controls: different attempt and lower fence.
  const stubOwner = (state) => ({
    cutoverWaitSignal: nodeB.workflow.cutoverWaitSignal,
    workflowOwnerId: 'owner-B',
    resolveWorkflowState: () => state,
    workflowCoordinator: {
      acknowledgeParticipant: async () => ({result: PARTICIPANT_ACK_RESULT.DUPLICATE}),
    },
    logger: nodeB.log.logger,
    isSplitWorkflowStateUnavailable: (wf) => !wf || !wf.workflowId,
  });
  const invokeAck = (ownerStub, ackPayload) =>
    ManagedSplitWorkflow.prototype.acknowledgeSourceParticipant.call(
      ownerStub, workflowId, ackPayload,
    );

  const bumpedSameAttempt = await invokeAck(stubOwner({
    workflowId,
    status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    fenceToken: fence + 1,
    workflowOwnerId: 'owner-A',
    metadata: {workflowId, workflowAttempt: attempt},
  }), makeSourceAck(SPLIT_ACK_STATUS.CATCHUP_READY, fence, attempt, clock.now, store.metadata()));
  t.equal(bumpedSameAttempt.splitCutoverApplied, true,
    'bumped fenceToken >= ackFence for same (workflowId, attempt) returns splitCutoverApplied=true');

  const wrongAttempt = await invokeAck(stubOwner({
    workflowId,
    status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    fenceToken: fence + 1,
    workflowOwnerId: 'owner-A',
    metadata: {workflowId, workflowAttempt: attempt + 1},
  }), makeSourceAck(SPLIT_ACK_STATUS.CATCHUP_READY, fence, attempt, clock.now, store.metadata()));
  t.equal(wrongAttempt.splitCutoverApplied, false,
    'negative control: different workflowAttempt fails closed even at higher fence');

  const lowerFence = await invokeAck(stubOwner({
    workflowId,
    status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    fenceToken: fence - 1,
    workflowOwnerId: 'owner-A',
    metadata: {workflowId, workflowAttempt: attempt},
  }), makeSourceAck(SPLIT_ACK_STATUS.CATCHUP_READY, fence, attempt, clock.now, store.metadata()));
  t.equal(lowerFence.splitCutoverApplied, false,
    'negative control: lower fenceToken < ackFence fails closed');
});

test('Class E negative controls: foreign-owner wait fails closed immediately on ' +
  'FAILED, superseded/cleared transition, and bounded lease expiry',
async (t) => {
  for (const scenario of ['failed', 'cleared', 'expired']) {
    const {store, bus, clock, nodeA, nodeB, schedulerB} = await openTwoOwnerSplitPair(t, 30_000);
    nodeA.state.dead = true;

    const prepared = await nodeA.workflow.execute(SOURCE);
    const {workflowId} = prepared;
    const {workflowFenceToken: fence, workflowAttempt: attempt} = store.metadata();
    await nodeB.workflow.acknowledgeSourceParticipant(
      workflowId, makeSourceAck(SPLIT_ACK_STATUS.SNAPSHOT_STARTED, fence, attempt, clock.now),
    );

    if (scenario === 'expired') {
      // Short remaining lease so wait expires cleanly in 60ms.
      const shortMeta = {...store.metadata(), workflowLeaseExpiresAt: clock.now + 60};
      store.db.prepare(
        'UPDATE tables SET partition_transition_metadata = ?, ' +
        'partition_transition_generation = partition_transition_generation + 1 ' +
        'WHERE table_id = ?',
      ).run(JSON.stringify(shortMeta), store.tablesRow().table_id);
      nodeB.workflow.workflowCoordinator.removeWorkflow(workflowId);
      nodeB.workflow.workflowRecordLineages?.delete(workflowId);
    } else {
      const timer = setTimeout(() => {
        if (scenario === 'failed') {
          store.db.prepare(
            'UPDATE tables SET partition_transition_state = ?, ' +
            'partition_transition_generation = partition_transition_generation + 1 ' +
            'WHERE table_id = ?',
          ).run(PARTITION_TRANSITION_STATE.FAILED, store.tablesRow().table_id);
        } else {
          store.db.prepare(
            'UPDATE tables SET partition_transition_state = NULL, ' +
            'partition_transition_metadata = NULL, ' +
            'partition_transition_generation = partition_transition_generation + 1 ' +
            'WHERE table_id = ?',
          ).run(store.tablesRow().table_id);
        }
        bus.emit();
      }, 30);
      t.teardown(() => clearTimeout(timer));
    }

    const startMs = Date.now();
    const waiting = nodeB.workflow.acknowledgeSourceParticipant(
      workflowId,
      makeSourceAck(SPLIT_ACK_STATUS.CATCHUP_READY, fence, attempt, clock.now, store.metadata()),
    );
    if (scenario === 'expired') {
      await turns();
      const cutoverDeadline = schedulerB.pending().filter((timer) => timer.ms === 60).at(-1);
      t.ok(cutoverDeadline, 'the receiving workflow owns its remaining-lease deadline');
      clock.now += 60;
      cutoverDeadline.fn();
    }
    const res = await waiting;
    const elapsedMs = Date.now() - startMs;
    t.equal(res.splitCutoverApplied, false, `${scenario}: fails closed`);
    t.ok(elapsedMs < 2000, `${scenario}: exited promptly without hanging (${elapsedMs}ms)`);
  }
});

test('a default SQL managed split workflow uses its engine clock and scheduler', async (t) => {
  const timeSource = new VirtualTimeSource({startMs: 1200});
  for (const nowFn of [undefined, () => timeSource.now() + 2700]) {
    const engine = new SQLQueryEngine({
      timeSource, nowFn, nodeId: 'clocked-split', tablePartitionProvisioningTimeoutMs: 1000,
      systemCache: new SystemTableCache(),
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      autoStartDistributedTransactionRecovery: false,
    });
    try {
      const workflow = engine.managedSplitWorkflow;
      const start = nowFn ? nowFn() : timeSource.now();
      t.equal(workflow.now(), start);
      const transition = {state: PARTITION_TRANSITION_STATE.DEFERRED, metadata: {
        [PARTITION_TRANSITION_METADATA_FIELD.RETRY]: {
          nextAttemptAt: new Date(start + 1000).toISOString(),
        },
      }};
      const budget = workflow.createExecutionTimeoutBudget();
      t.equal(budget.startedAtMs, start, 'the topology adapter and workflow share one clock');
      const allocate = () => engine.allocateControlPlaneTimeoutBudget({
        timeoutBudget: budget, requestedBudgetMs: 1000, minimumBudgetMs: 1,
      });
      t.equal(allocate().configuredBudgetMs, 1000);
      t.equal(engine.isManagedSplitRetryDue(transition), false);
      timeSource.advance(999);
      t.equal(allocate().configuredBudgetMs, 1, 'one millisecond remains for the child operation');
      t.equal(engine.isManagedSplitRetryDue(transition), false, 'retry stays deferred');
      timeSource.advance(1);
      t.equal(engine.isManagedSplitRetryDue(transition), true, 'retry becomes due at its deadline');
      t.throws(allocate, 'the same instant exhausts the split execution budget');
      let calls = 0;
      workflow.groupRetirementRedrive.scheduleDeferredCheck('retirement', () => {
        calls += 1;
      }, {attempt: 1, delaysMs: [5]});
      timeSource.advance(4);
      await Promise.resolve();
      t.equal(calls, 0);
      timeSource.advance(1);
      await Promise.resolve();
      t.equal(calls, 1, 'source dissolution redrive is paced by the supplied scheduler');
    } finally {
      await engine.shutdown();
    }
  }
});

test('shutting down the receiving workflow settles its pending foreign cutover wait', async (t) => {
  const {store, bus, clock, nodeA, nodeB, schedulerB} = await openTwoOwnerSplitPair(t, 30_000);
  const prepared = await nodeA.workflow.execute(SOURCE);
  nodeA.state.dead = true;
  const {workflowFenceToken: fence, workflowAttempt: attempt} = store.metadata();
  const ack = (status) => nodeB.workflow.acknowledgeSourceParticipant(prepared.workflowId,
    makeSourceAck(status, fence, attempt, clock.now, store.metadata()));
  await ack(SPLIT_ACK_STATUS.SNAPSHOT_STARTED);
  const initialListeners = new Set(bus.listeners);
  const waiting = ack(SPLIT_ACK_STATUS.CATCHUP_READY);
  await turns();
  const waitListeners = [...bus.listeners].filter((listener) => !initialListeners.has(listener));
  const pending = schedulerB.pending();
  t.equal(waitListeners.length, 1, 'the foreign row observation is live');
  t.ok(pending.some((timer) => timer.ms === 100) && pending.some((timer) => timer.ms === 5000));
  nodeB.workflow.shutdown();
  t.equal((await waiting).splitCutoverApplied, false, 'shutdown settles without advancing time');
  t.equal(schedulerB.pending().length, 0, 'all receiving timers are released');
  t.notOk(bus.listeners.has(waitListeners[0]), 'the receiving row observer was released');
  const before = store.tablesWritesBy('B').length;
  clock.now += LEASE_MS;
  for (const timer of pending) timer.fn();
  bus.emit();
  await turns();
  t.equal(store.tablesWritesBy('B').length, before, 'stale wakeups after shutdown do no work');
  t.equal((await ack(SPLIT_ACK_STATUS.CATCHUP_READY)).splitCutoverApplied, false);
  t.equal(schedulerB.pending().length, 0, 'redelivery cannot arm a retired workflow');
});

test('synchronous observation and a failed subscription retain no foreign cutover wait', async (t) => {
  for (const throws of [false, true]) {
    const {store, clock, nodeA, nodeB, schedulerB} = await openTwoOwnerSplitPair(t, 30_000);
    const prepared = await nodeA.workflow.execute(SOURCE);
    nodeA.state.dead = true;
    const {workflowFenceToken: fence, workflowAttempt: attempt} = store.metadata();
    await nodeB.workflow.acknowledgeSourceParticipant(prepared.workflowId,
      makeSourceAck(SPLIT_ACK_STATUS.SNAPSHOT_STARTED, fence, attempt, clock.now));
    let detached = 0;
    const error = new Error('row subscription unavailable');
    nodeB.workflow.observeSystemRows = (observe) => {
      if (throws) throw error;
      store.db.prepare('UPDATE tables SET partition_transition_state = ?, ' +
        'partition_transition_generation = partition_transition_generation + 1 WHERE table_id = ?')
        .run(PARTITION_TRANSITION_STATE.FAILED, store.tablesRow().table_id);
      observe(TABLES.TABLES, 'UPDATE', store.tablesRow());
      return () => {
        detached += 1;
      };
    };
    const pending = nodeB.workflow.acknowledgeSourceParticipant(prepared.workflowId,
      makeSourceAck(SPLIT_ACK_STATUS.CATCHUP_READY, fence, attempt, clock.now, store.metadata()));
    if (throws) {
      await t.rejects(pending, error);
    } else {
      t.equal((await pending).splitCutoverApplied, false);
      t.equal(detached, 1, 'a synchronous result releases the observer when subscribe returns');
    }
    t.equal(schedulerB.pending().filter((timer) => [100, 5000].includes(timer.ms)).length, 0);
  }
});

test('Classes C & D: pre-submission child route unavailability stamps typed ' +
  'transient failureCodes when active and fails closed when superseded/absent',
async (t) => {
  const buildExecutor = ({partitions, services, serveEligible = true}) => {
    let deliveries = 0;
    const systemCache = {
      partitions,
      services,
      get(type, key) {
        if (type === 'partitions') {
          return this.partitions.find((p) => p.partition_id === key) || null;
        }
        return null;
      },
      filter(type, predicate) {
        if (type === 'services') return this.services.filter(predicate);
        if (type === 'partitions') return this.partitions.filter(predicate);
        return [];
      },
    };
    const messageRouter = {
      deliver: async () => {
        deliveries += 1;
        return buildDeliveryEnvelope({acknowledged: true}, {success: true, rows: [], changes: 1});
      },
    };
    const executor = new QueryExecutor({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner({
        defaultAnswer: serveEligibilityAnswer(serveEligible),
      }),
      messageRouter,
      systemCache,
    });
    executor.queryTimeoutMs = 15;
    executor.leaderRetryDelayMs = 5;
    return {executor, systemCache, getDeliveries: () => deliveries};
  };

  // Class C: partition record exists, not superseded, routable services exist,
  // but leader_node_id is temporarily missing/electing -> typed NOT_LEADER
  // (without impersonating leader-originated deferRetry on participant BEGIN).
  {
    const {executor, systemCache} = buildExecutor({
      partitions: [{partition_id: 'child-p1', leader_node_id: null, state: 'NORMAL'}],
      services: [{
        service_id: 'child-p1-r1', service_type: 'partition', partition_id: 'child-p1',
        node_id: 'node-1', raft_role: 'follower', address: 'node-1/partition/child-p1-r1',
        status: 'active',
      }],
    });
    const first = await executor.executeOnPartition(
      'child-p1', 'INSERT INTO users (id) VALUES (?)', [1], false, false, false,
    );
    t.equal(first.success, false);
    t.equal(first.deliveryDisposition,
      QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE);
    t.equal(first.failureCode, PARTITION_WRITE_LEADERSHIP_REFUSAL.NOT_LEADER);
    t.equal(first.deferRetry, false);
    t.equal(dispositionOf(first), null,
      'pre-submission NOT_LEADER carries no participant disposition (neither DEFER nor REFUSED)');

    const err = attachMirroredWriteErrorMetadata(new Error(first.error), first);
    t.equal(isTransientWriteFailure(err), true,
      'Class C pre-submission missing-leader error is classified transient');

    // End-to-end through routeSnapshotBatchWithRetry: retries and succeeds once leader lands.
    let attempts = 0;
    const timeSource = new VirtualTimeSource();
    const retryArmed = Promise.withResolvers();
    const clock = {
      now: () => timeSource.now(),
      setTimeout(fn, delayMs) {
        const handle = timeSource.setTimeout(fn, delayMs);
        retryArmed.resolve();
        return handle;
      },
    };
    const delivery = routeSnapshotBatchWithRetry(async () => {
      attempts += 1;
      if (attempts === 2) {
        systemCache.partitions[0].leader_node_id = 'node-1';
        systemCache.services[0].raft_role = 'leader';
      }
      const res = await executor.executeOnPartition(
        'child-p1', 'INSERT INTO users (id) VALUES (?)', [1], false, false, false,
      );
      if (!res.success) throw attachMirroredWriteErrorMetadata(new Error(res.error), res);
      return res;
    }, {timeSource: clock, baseDelayMs: 10, maxDelayMs: 10, maxAttempts: 3});
    await retryArmed.promise;
    t.equal(timeSource.pendingTimerCount(), 1, 'the source owns the snapshot retry delay');
    timeSource.advance(9);
    t.equal(attempts, 1, 'backfill does not retry early');
    timeSource.advance(1);
    const retried = await delivery;
    t.equal(retried.success, true, 'Class C retry succeeds once child leader publishes');
    t.equal(attempts, 2);
  }

  // Class D: partition record exists, not superseded, all candidates filtered out
  // by readiness/routing -> typed PARTITION_ROUTE_UNAVAILABLE (without deferRetry).
  {
    const {executor} = buildExecutor({
      partitions: [{partition_id: 'child-p2', leader_node_id: 'node-1', state: 'NORMAL'}],
      services: [{
        service_id: 'child-p2-r1', service_type: 'partition', partition_id: 'child-p2',
        node_id: 'node-1', raft_role: 'leader', address: 'node-1/partition/child-p2-r1',
        status: 'active',
      }],
      serveEligible: false,
    });
    const res = await executor.executeOnPartition(
      'child-p2', 'INSERT INTO users (id) VALUES (?)', [2], false, false, false,
    );
    t.equal(res.success, false);
    t.equal(res.deliveryDisposition,
      QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE);
    t.equal(res.failureCode, PARTITION_ROUTE_UNAVAILABLE_FAILURE_CODE);
    t.equal(res.deferRetry, false);
    t.equal(dispositionOf(res), null,
      'pre-submission PARTITION_ROUTE_UNAVAILABLE carries no participant disposition');
    t.equal(isTransientWriteFailure({failureCode: PARTITION_ROUTE_UNAVAILABLE_FAILURE_CODE}), true,
      'PARTITION_ROUTE_UNAVAILABLE is directly transient in partition-write-kernel');
    const err = attachMirroredWriteErrorMetadata(new Error(res.error), res);
    t.equal(isTransientWriteFailure(err), true);
  }

  // Negative control 1: superseded partition fails closed (never transient/deferRetry).
  {
    const {executor} = buildExecutor({
      partitions: [{
        partition_id: 'child-old', table_id: 'tbl-1', partition_version: 1,
        leader_node_id: null, state: 'NORMAL',
      }],
      services: [],
    });
    executor.isPartitionExplicitlySupersededInCache = () => true;
    let attempts = 0;
    await t.rejects(routeSnapshotBatchWithRetry(async () => {
      attempts += 1;
      const res = await executor.executeOnPartition(
        'child-old', 'INSERT INTO users (id) VALUES (?)', [3], false, false, false,
      );
      t.equal(res.failureCode, undefined, 'superseded partition carries no transient failureCode');
      t.equal(res.deferRetry, false, 'superseded partition never sets deferRetry');
      throw attachMirroredWriteErrorMetadata(new Error(res.error), res);
    }, {baseDelayMs: 0, maxDelayMs: 0, maxAttempts: 4}), 'superseded route fails closed');
    t.equal(attempts, 1, 'superseded partition performs zero retries');
  }

  // Negative control 2: absent partition record fails closed (never transient/deferRetry).
  {
    const {executor} = buildExecutor({partitions: [], services: []});
    let attempts = 0;
    await t.rejects(routeSnapshotBatchWithRetry(async () => {
      attempts += 1;
      const res = await executor.executeOnPartition(
        'child-missing', 'INSERT INTO users (id) VALUES (?)', [4], false, false, false,
      );
      t.equal(res.failureCode, undefined, 'absent partition carries no transient failureCode');
      t.equal(res.deferRetry, false, 'absent partition never sets deferRetry');
      throw attachMirroredWriteErrorMetadata(new Error(res.error), res);
    }, {baseDelayMs: 0, maxDelayMs: 0, maxAttempts: 4}), 'absent partition fails closed');
    t.equal(attempts, 1, 'absent partition performs zero retries');
  }
});

test('buildPartitionWriteSideEffectPlan skips size update and split evaluation ' +
  'on SNAPSHOT backfill writes while preserving them for ordinary writes',
async (t) => {
  const execOk = {success: true, changes: 10};
  const snapPlan = buildPartitionWriteSideEffectPlan({
    type: 'INSERT',
    sql: 'INSERT OR REPLACE INTO users (id) VALUES (?)',
    params: ['u1'],
    splitMirrorOrigin: PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
  }, execOk);
  t.equal(snapPlan.scheduleSizeUpdate, false,
    'snapshot backfill write skips scheduleSizeUpdate');
  t.equal(snapPlan.requestManagedSplitEvaluation, false,
    'snapshot backfill write skips requestManagedSplitEvaluation');
  t.ok(snapPlan.splitReplicationEntry !== null,
    'snapshot backfill write keeps mirror entry structure');

  const normalPlan = buildPartitionWriteSideEffectPlan({
    type: 'INSERT',
    sql: 'INSERT INTO users (id) VALUES (?)',
    params: ['u2'],
  }, execOk);
  t.equal(normalPlan.scheduleSizeUpdate, true,
    'ordinary write retains scheduleSizeUpdate');
  t.equal(normalPlan.requestManagedSplitEvaluation, true,
    'ordinary write retains requestManagedSplitEvaluation');
});
