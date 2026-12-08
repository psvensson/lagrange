/**
 * Cross-node split & merge workflow cutover handoff, lease-expiry fence-upgrade
 * takeover, multi-grant terminal custody release, and spin-loop suppression
 * regression witnesses.
 *
 * Exercises the exact production failure class from Lab Gate #3 (2026-12-08):
 *   1. Split live foreign owner: Owner A prepares split and exits execute(),
 *      source leader on Node B runs real backfill/catchup and writes
 *      CATCHUP_READY through Node B's ManagedSplitWorkflow; Node B makes 0
 *      ownership-claim writes, throws 0 OWNERSHIP_LOST errors, and does not
 *      spin on cadence redrive ticks; CDC wakes Owner A to cut over at fence f;
 *      Node B resumes at SPLIT_CUTOVER_ACTIVE, flushes retained writes, emits
 *      CLEANUP_COMPLETED and releases custody; Owner A refreshes its in-memory
 *      projection via renew, dissolves the source, and clears the transition.
 *   2. Split dead foreign owner: Owner A prepares split at fence f and dies;
 *      Node B respects the live lease (0 claim writes, 0 spin, 1 lease timer);
 *      at leaseExpiresAt + 1 Node B claims fence f+1 and cuts over at f+1;
 *      Node B's stopped source worker resumes across fence f -> f+1, upgrades
 *      its durable SQLite custody pin to f+1, delivers post-catchup writes,
 *      emits CLEANUP_COMPLETED at f+1, drains BOTH grants [f, f+1], dissolves
 *      the source, and clears the transition.
 *   3. Merge cross-node (live owner with stale in-memory projection, dead owner
 *      lease-expiry takeover with isStoppedMergeWorker fence-upgrade resume &
 *      multi-grant [f, f+1] release, and pre-cutover source failure abort).
 */
import {test} from '../../src/test-helpers/tap.js';
import {TABLES} from '../../src/constants/index.js';
import {
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  ManagedSplitWorkflow,
} from '../../src/partition/managed-split-workflow.js';
import {
  ManagedMergeWorkflow,
} from '../../src/partition/managed-merge-workflow.js';
import {
  PARTICIPANT_ACK_FIELD,
} from '../../src/workflow/workflow-constants.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from '../../src/partition/merge-ack-constants.js';
import {
  SPLIT_ACK_STATUS,
} from '../../src/partition/split-ack-constants.js';
import {
  WAIT_BOUND_SPENT_EVENT,
} from '../../src/logging/wait-bound-spent.js';
import {
  reconcileFailedMirrorCustody,
  redriveFailedMirrorRelease,
} from '../../src/partition/partition-mirror-custody-lifecycle.js';
import {
  readDurableMirrorRetentionCustodyIn,
} from '../../src/partition/partition-mirror-effect-retention.js';
import {
  resumeFixtureParticipantAdmission,
} from '../test-helpers/participant-transaction-fixture.js';
import {
  createAdmissionResult,
  createTransactionCoordinator,
} from './managed-split-workflow-test-helpers.js';
import {
  FIXTURE_LEFT_PARTITION_ID,
  FIXTURE_RIGHT_PARTITION_ID,
  createDefaultPartitionInfos,
} from './managed-merge-workflow-test-helpers.js';
import {admittedMirrorSource} from './source-mirror-reservation-fixture.js';
import {
  openDescriptorRecordStore,
  openRecordStore,
  openView,
  parsePartitionTransition,
  readAuthoritativelyFrom,
  recordingLogger,
  turns,
} from './workflow-record-sqlite-world.js';

const SOURCE = 'users-p1';
const LEFT_CHILD = 'users-p-left';
const RIGHT_CHILD = 'users-p-right';
const LEASE_MS = 60_000;

function createScheduler() {
  const scheduler = {
    armed: [],
    setTimeout(fn, ms) {
      const timer = {fn, ms, cleared: false};
      scheduler.armed.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    pending() {
      return scheduler.armed.filter((timer) => !timer.cleared);
    },
    fireAll() {
      for (const timer of scheduler.pending()) {
        timer.cleared = true;
        timer.fn();
      }
    },
  };
  return scheduler;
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
  store.observers.push((write) => {
    if (write.changes > 0 && /UPDATE\s+tables\b/iu.test(write.sql)) {
      setImmediate(emit);
    }
  });
  return {listeners, emit};
}

function createSplitNode({store, bus, name, clock, scheduler, onStartSplit}) {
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
    listTablePartitionRows: () => store.partitionIds().map((id) => store.partitionRow(id)),
    resolveActivePartitionVersion: (row) => Number(row?.active_partition_version) || 1,
    parsePartitionTransition,
    isLocalManagedMergeLeader: () => true,
    isLocalManagedSplitLeader: () => true,
    buildManagedSplitPlan: async () => ({
      medianKey: 'm',
      leftPartition: {partitionId: LEFT_CHILD, keyRange: {start: null, end: 'm'}},
      rightPartition: {partitionId: RIGHT_CHILD, keyRange: {start: 'm', end: null}},
    }),
    calculateQuorumReplicaCount: () => 2,
    resolveProvisionTargetNodeIds: () => ['node-a', 'node-b', 'node-c'],
    getRoutablePartitionServiceNodeIds: () => ['node-a', 'node-b'],
    storageAdmissionService: {async checkSplit() {
      return createAdmissionResult();
    }},
    waitForTablePartitionMetadata: async () => {},
    probeInitialTablePartitionProvisioning: async (ctx) => ({
      existingRoutableNodeIds: [],
      candidateTargetNodeIds: [...(ctx?.targetNodeIds || [])],
      admittedTargetNodeIds: [...(ctx?.targetNodeIds || [])],
      rejectedTargetNodePlans: [],
      maximumProvisionableReplicaCount: (ctx?.targetNodeIds || []).length,
    }),
    provisionInitialTablePartition: async () => {},
    startSplitReplicationOnSourcePartition: onStartSplit || (async () => {}),
    resolveSplitChildLeaderRoutingEvidence: () => ({
      leaderNodeId: 'node-a', routableNodeIds: ['node-a', 'node-b'],
    }),
    listPartitionServiceRows: (partitionId) => [
      {partition_id: partitionId, replica_id: `${partitionId}-r1`, node_id: 'node-a'},
    ],
    readCommittedGroupMembers: async (partitionId) => [`${partitionId}-r1`],
    deliverReplicaRemoval: async () => ({status: 'completed'}),
    observeSystemRows: (listener) => {
      const scoped = (...args) => {
        if (!state.dead) listener(...args);
      };
      bus.listeners.add(scoped);
      return () => bus.listeners.delete(scoped);
    },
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

function createMergeNode({store, bus, name, clock, scheduler, onStartMerge}) {
  const view = openView(store);
  const log = recordingLogger();
  const state = {dead: false};
  const workflow = new ManagedMergeWorkflow({
    nodeId: `node-${name}`,
    workflowOwnerId: `owner-${name}`,
    cdcIntegrationService: store.cdcFor(name),
    getTableInfo: () => view.row(),
    listTableInfos: () => view.list(),
    getPartitionInfo: (id) => store.partitionRow(id),
    listTablePartitionRows: () => store.partitionIds().map((id) => store.partitionRow(id)),
    resolveActivePartitionVersion: (row) => Number(row?.active_partition_version) || 1,
    parsePartitionTransition,
    isLocalManagedMergeLeader: () => true,
    resolveProvisionTargetNodeIds: () => ['node-a', 'node-b', 'node-c'],
    getRoutablePartitionServiceNodeIds: () => ['node-a', 'node-b'],
    calculateQuorumReplicaCount: () => 2,
    storageAdmissionService: {async checkSplit() {
      return createAdmissionResult({operationType: 'partition_merge'});
    }},
    waitForTablePartitionMetadata: async () => {},
    probeInitialTablePartitionProvisioning: async (ctx) => ({
      existingRoutableNodeIds: [],
      candidateTargetNodeIds: [...(ctx?.targetNodeIds || [])],
      admittedTargetNodeIds: [...(ctx?.targetNodeIds || [])],
      rejectedTargetNodePlans: [],
      maximumProvisionableReplicaCount: (ctx?.targetNodeIds || []).length,
    }),
    provisionInitialTablePartition: async () => {},
    startMergeReplicationOnSourcePartition: onStartMerge || (async () => {}),
    listPartitionServiceRows: (partitionId) => [
      {partition_id: partitionId, replica_id: `${partitionId}-r1`, node_id: 'node-a'},
    ],
    readCommittedGroupMembers: async (partitionId) => [`${partitionId}-r1`],
    deliverReplicaRemoval: async () => ({status: 'completed'}),
    observeSystemRows: (listener) => {
      const scoped = (...args) => {
        if (!state.dead) listener(...args);
      };
      bus.listeners.add(scoped);
      return () => bus.listeners.delete(scoped);
    },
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

function projectStoreToSourceCache(source, store) {
  const sync = (notifyTables = false) => {
    if (!store.db?.open) return;
    const row = store.tablesRow();
    if (row) {
      source.systemTableCache.applySystemTableChange(TABLES.TABLES, 'UPDATE', {...row});
      if (notifyTables) {
        setImmediate(() => {
          if (store.db?.open && !source.isShutdown) {
            source.handleSystemTableCacheChange(TABLES.TABLES, 'UPDATE', {...row});
          }
        });
      }
    }
    for (const id of store.partitionIds()) {
      const part = store.partitionRow(id);
      if (part) {
        source.systemTableCache.applySystemTableChange(TABLES.PARTITIONS, 'UPDATE', {...part});
      }
    }
  };
  sync(false);
  store.observers.push((write) => {
    if (write.changes > 0) sync(/UPDATE\s+tables\b/iu.test(write.sql));
  });
  return sync;
}

async function waitUntil(predicate, maxTurns = 400) {
  for (let i = 0; i < maxTurns; i += 1) {
    if (predicate()) return true;
    await turns(1);
  }
  return predicate();
}

test('cross-node split with live foreign owner cuts over via CDC without spin and completes dissolution',
  async (t) => {
    const store = await openDescriptorRecordStore(t, {
      partitions: [{partition_id: SOURCE, leader_node_id: 'n1'}],
    });
    const bus = createTablesBus(store);
    const clock = {now: 10_000};
    const schedulerA = createScheduler();
    const schedulerB = createScheduler();

    const source = await admittedMirrorSource(t, SOURCE, [
      {name: 'id', type: 'TEXT', primaryKey: true},
    ]);
    await resumeFixtureParticipantAdmission(source);
    await source.executeQuery('INSERT INTO users (id) VALUES (?)', ['a'], {entryId: 'seed-a'});
    await source.executeQuery('INSERT INTO users (id) VALUES (?)', ['z'], {entryId: 'seed-z'});
    const mirroredWrites = [];
    let startDeliveryMeta = null;

    const nodeA = createSplitNode({
      store, bus, name: 'A', clock, scheduler: schedulerA,
      onStartSplit: async (_pid, _tid, _tname, metadata) => {
        startDeliveryMeta = metadata;
      },
    });
    const nodeB = createSplitNode({store, bus, name: 'B', clock, scheduler: schedulerB});
    t.teardown(() => {
      nodeA.workflow.shutdown();
      nodeB.workflow.shutdown();
    });

    projectStoreToSourceCache(source, store);
    source.sqlQueryEngine = {
      managedSplitWorkflow: nodeB.workflow,
      queryExecutor: {
        async executeOnPartition(partitionId, sql, params) {
          mirroredWrites.push({partitionId, sql, params});
          return {success: true};
        },
      },
    };

    // Pause CDC to Owner A temporarily so we can prove Node B makes 0 claim
    // writes and 0 cadence spins while Owner A holds a live lease.
    nodeA.state.dead = true;
    const prepared = await nodeA.workflow.execute(SOURCE);
    t.equal(prepared.success, true, 'Owner A prepared split and exited execute()');
    const initialFence = startDeliveryMeta.workflowFenceToken;

    const started = await source.handleStartSplitReplication({
      tableId: source.tableId, tableName: source.tableName, transitionMetadata: startDeliveryMeta,
    });
    t.equal(started.success, true, 'Node B started split replication');
    await source.splitReplicationRun;

    const metaAfterCatchup = store.metadata();
    t.equal(store.tablesRow().partition_transition_state,
      PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
      'record stays pre-cutover until Owner A observes CATCHUP_READY');
    t.equal(metaAfterCatchup.participants['source-partition'].status,
      SPLIT_ACK_STATUS.CATCHUP_READY, 'Node B durably recorded CATCHUP_READY');
    t.equal(metaAfterCatchup.workflowOwnerId, 'owner-A', 'Owner A retains ownership');
    t.equal(metaAfterCatchup.workflowFenceToken, initialFence, 'fence unchanged while Owner A live');
    t.equal(schedulerB.pending().length, 1, 'Node B armed one bounded foreign-lease timer');
    t.equal(nodeB.log.lines.filter((line) => /OWNERSHIP_LOST|active_owner/iu.test(line.message))
      .length, 0, 'Node B logged zero ownership-loss errors');

    // Repeated cadence redrive ticks on Node B while Owner A holds a live lease
    // must NOT spin-restart the stopped split worker.
    const writesBeforeRedrive = store.tablesWritesBy('B').length;
    for (let tick = 0; tick < 5; tick += 1) {
      redriveFailedMirrorRelease(source);
      await turns(5);
    }
    t.equal(store.tablesWritesBy('B').length, writesBeforeRedrive,
      'zero spin-loop writes on Node B while awaiting live foreign owner cutover');

    // Commit a live write on Node B during the cross-node cutover handoff.
    await source.executeQuery('INSERT INTO users (id) VALUES (?)', ['b'], {entryId: 'handoff-b'});

    // Unpause CDC to Owner A and deliver the CATCHUP_READY row.
    nodeA.state.dead = false;
    bus.emit();
    const cutoverLanded = await waitUntil(() =>
      store.tablesRow().partition_transition_state ===
        PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE);
    t.equal(cutoverLanded, true, 'Owner A woke on CDC and drove SPLIT_CUTOVER_ACTIVE');
    t.equal(store.metadata().workflowFenceToken, initialFence,
      'Owner A drove cutover at its original fence');
    t.equal(store.tablesRow().active_partition_version, 2, 'epoch promoted to version 2');

    // Node B observes SPLIT_CUTOVER_ACTIVE via cache change -> resumes worker,
    // delivers the handoff write, emits CLEANUP_COMPLETED, releases custody ->
    // Owner A wakes on CDC (syncing its stale in-memory projection via renew),
    // dissolves the source, and clears the transition.
    redriveFailedMirrorRelease(source);
    const settled = await waitUntil(() =>
      store.tablesRow().partition_transition_state === null);
    t.equal(settled, true, 'Owner A synced projection, dissolved source, and cleared transition');
    t.equal(readDurableMirrorRetentionCustodyIn(source.db), null,
      'Node B released durable mirror retention custody');
    t.equal(store.partitionRow(SOURCE), null, 'retired source descriptor deleted');
    t.ok(mirroredWrites.some((entry) => entry.params.includes('b')),
      'post-catchup write during cutover handoff was replayed to child');
    // Allow the cleared-row CDC notification to reach Node B.
    await turns(10);
    // B1 guard: healthy cross-node completion clears all armed foreign-lease
    // timers on Node B and emits zero spurious wait_bound_spent ERRORs.
    t.equal(schedulerB.pending().length, 0,
      'B1: all foreign-lease timers on Node B cleared after transition settled');
    t.equal(
      nodeB.log.lines.filter((line) => line.fields?.event === WAIT_BOUND_SPENT_EVENT).length,
      0,
      'B1: zero spurious wait_bound_spent ERRORs on healthy cross-node split',
    );
  });

test('cross-node split dead-owner lease takeover upgrades fence and drains all grants',
  async (t) => {
    const store = await openDescriptorRecordStore(t, {
      partitions: [{partition_id: SOURCE, leader_node_id: 'n1'}],
    });
    const bus = createTablesBus(store);
    const clock = {now: 10_000};
    const schedulerA = createScheduler();
    const schedulerB = createScheduler();

    const source = await admittedMirrorSource(t, SOURCE, [
      {name: 'id', type: 'TEXT', primaryKey: true},
    ]);
    await resumeFixtureParticipantAdmission(source);
    await source.executeQuery('INSERT INTO users (id) VALUES (?)', ['a'], {entryId: 'seed-a'});
    const mirroredWrites = [];
    let startDeliveryMeta = null;

    const nodeA = createSplitNode({
      store, bus, name: 'A', clock, scheduler: schedulerA,
      onStartSplit: async (_pid, _tid, _tname, metadata) => {
        startDeliveryMeta = metadata;
      },
    });
    const nodeB = createSplitNode({store, bus, name: 'B', clock, scheduler: schedulerB});
    t.teardown(() => {
      nodeA.workflow.shutdown();
      nodeB.workflow.shutdown();
    });

    projectStoreToSourceCache(source, store);
    source.sqlQueryEngine = {
      managedSplitWorkflow: nodeB.workflow,
      queryExecutor: {
        async executeOnPartition(partitionId, sql, params) {
          mirroredWrites.push({partitionId, sql, params});
          return {success: true};
        },
      },
    };

    const prepared = await nodeA.workflow.execute(SOURCE);
    t.equal(prepared.success, true, 'Owner A prepared split');
    const initialFence = startDeliveryMeta.workflowFenceToken;
    // Owner A dies immediately after dispatching START_SPLIT_REPLICATION.
    nodeA.state.dead = true;

    await source.handleStartSplitReplication({
      tableId: source.tableId, tableName: source.tableName, transitionMetadata: startDeliveryMeta,
    });
    await source.splitReplicationRun;

    const initialPin = readDurableMirrorRetentionCustodyIn(source.db);
    t.equal(initialPin?.workflowFenceToken, initialFence,
      'source holds durable custody pin at initial fence');
    const leaseExpiresAt = store.metadata().workflowLeaseExpiresAt;
    t.equal(schedulerB.pending().length, 1, 'Node B armed one lease-expiry timer');

    // Expire Owner A's lease and fire Node B's lease timer.
    clock.now = leaseExpiresAt + 1;
    schedulerB.fireAll();
    const tookOverCutover = await waitUntil(() =>
      store.tablesRow().partition_transition_state ===
        PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE);
    t.equal(tookOverCutover, true, 'Node B took over after lease expiry and applied cutover');
    const takeoverFence = store.metadata().workflowFenceToken;
    t.equal(takeoverFence, initialFence + 1, 'takeover bumped fence monotonically (f -> f+1)');
    t.equal(store.metadata().workflowOwnerId, 'owner-B', 'Node B owns the workflow');

    // Live write committed after takeover cutover must be replayed on resume.
    await source.executeQuery('INSERT INTO users (id) VALUES (?)', ['c'], {entryId: 'takeover-c'});

    // Redrive on Node B resumes stopped split worker across fence f -> f+1,
    // upgrades local pin, emits CLEANUP_COMPLETED at f+1, drains BOTH grants
    // [f, f+1], dissolves the source, and clears the transition.
    redriveFailedMirrorRelease(source);
    const settled = await waitUntil(() =>
      store.tablesRow().partition_transition_state === null);
    t.equal(settled, true, 'takeover split drained [f, f+1] grants, dissolved source, and cleared');
    t.equal(readDurableMirrorRetentionCustodyIn(source.db), null,
      'durable SQLite custody pin released');
    t.equal(store.partitionRow(SOURCE), null, 'source descriptor deleted');
    t.ok(mirroredWrites.some((entry) => entry.params.includes('c')),
      'post-takeover live write delivered to child');
  });

test('cross-node merge handles live-owner cutover, dead-owner fence-upgrade takeover, and source-failure abort',
  async (t) => {
    // Subcase A: Live foreign owner holds stale in-memory projection from source 1;
    // source 2 reports CATCHUP_READY on Node B -> CDC wakes Owner A -> cutover lands.
    {
      const partitions = Object.values(createDefaultPartitionInfos()).map((row) => ({
        ...row,
        leader_node_id: 'n1',
      }));
      const store = openRecordStore({partitions});
      t.teardown(() => store.db.close());
      const bus = createTablesBus(store);
      const clock = {now: 10_000};
      const schedulerA = createScheduler();
      const schedulerB = createScheduler();
      const nodeA = createMergeNode({store, bus, name: 'A', clock, scheduler: schedulerA});
      const nodeB = createMergeNode({store, bus, name: 'B', clock, scheduler: schedulerB});
      t.teardown(() => {
        nodeA.workflow.shutdown();
        nodeB.workflow.shutdown();
      });

      const prepared = await nodeA.workflow.execute({
        leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
        rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
      });
      t.equal(prepared.success, true, 'merge-A: Owner A prepared merge');
      const workflowId = prepared.workflowId;
      const {workflowFenceToken: fence, workflowAttempt: attempt} = store.metadata();

      // Source 1 reports CATCHUP_READY on Owner A (leaving Owner A with an
      // in-memory projection where source 2 is still unacknowledged).
      for (const status of [MERGE_ACK_STATUS.SNAPSHOT_STARTED, MERGE_ACK_STATUS.CATCHUP_READY]) {
        await nodeA.workflow.acknowledgeMergeSourceParticipant(workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]:
            buildMergeSourceParticipantKey(FIXTURE_LEFT_PARTITION_ID),
          [PARTICIPANT_ACK_FIELD.STATUS]: status,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fence,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        });
      }
      t.ok(nodeA.workflow.workflowCoordinator.getWorkflowById(workflowId),
        'merge-A: Owner A holds live in-memory projection from source 1');

      // Source 2 reports CATCHUP_READY on Node B (non-owner).
      for (const status of [MERGE_ACK_STATUS.SNAPSHOT_STARTED, MERGE_ACK_STATUS.CATCHUP_READY]) {
        await nodeB.workflow.acknowledgeMergeSourceParticipant(workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]:
            buildMergeSourceParticipantKey(FIXTURE_RIGHT_PARTITION_ID),
          [PARTICIPANT_ACK_FIELD.STATUS]: status,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fence,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        });
      }
      const cutoverLanded = await waitUntil(() =>
        store.tablesRow().partition_transition_state ===
          PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE);
      t.equal(cutoverLanded, true,
        'merge-A: Owner A synced stale projection on CDC and drove MERGE_CUTOVER_ACTIVE');
      t.equal(store.metadata().workflowFenceToken, fence,
        'merge-A: Owner A drove cutover at its original fence');
    }

    // Subcase B: Dead foreign owner -> Node B takes over at fence f+1 -> real
    // merge source worker resumes across fence f -> f+1 and drains [f, f+1] grants.
    {
      const partitions = Object.values(createDefaultPartitionInfos()).map((row) => ({
        ...row,
        leader_node_id: 'n1',
      }));
      const store = openRecordStore({partitions});
      t.teardown(() => store.db.close());
      const bus = createTablesBus(store);
      const clock = {now: 10_000};
      const schedulerA = createScheduler();
      const schedulerB = createScheduler();
      const sourceRight = await admittedMirrorSource(t, FIXTURE_RIGHT_PARTITION_ID, [
        {name: 'id', type: 'TEXT', primaryKey: true},
      ]);
      await resumeFixtureParticipantAdmission(sourceRight);
      await sourceRight.executeQuery('INSERT INTO users (id) VALUES (?)', ['r1'], {entryId: 'm-r1'});
      let startMeta = null;

      const nodeA = createMergeNode({
        store, bus, name: 'A', clock, scheduler: schedulerA,
        onStartMerge: async (pid, _tid, _tname, metadata) => {
          if (pid === FIXTURE_RIGHT_PARTITION_ID) startMeta = metadata;
        },
      });
      const nodeB = createMergeNode({store, bus, name: 'B', clock, scheduler: schedulerB});
      t.teardown(() => {
        nodeA.workflow.shutdown();
        nodeB.workflow.shutdown();
      });

      projectStoreToSourceCache(sourceRight, store);
      sourceRight.sqlQueryEngine = {
        managedMergeWorkflow: nodeB.workflow,
        queryExecutor: {async executeOnPartition() {
          return {success: true};
        }},
      };

      const prepared = await nodeA.workflow.execute({
        leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
        rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
      });
      t.equal(prepared.success, true, 'merge-B: Owner A prepared merge');
      const workflowId = prepared.workflowId;
      const initialFence = startMeta.workflowFenceToken;
      const attempt = startMeta.workflowAttempt;

      // Source 1 already caught up; then Owner A dies.
      for (const status of [MERGE_ACK_STATUS.SNAPSHOT_STARTED, MERGE_ACK_STATUS.CATCHUP_READY]) {
        await nodeA.workflow.acknowledgeMergeSourceParticipant(workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]:
            buildMergeSourceParticipantKey(FIXTURE_LEFT_PARTITION_ID),
          [PARTICIPANT_ACK_FIELD.STATUS]: status,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: initialFence,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        });
      }
      nodeA.state.dead = true;

      // Start real source 2 worker on Node B; it will emit CATCHUP_READY and
      // enter waitForMergeCutoverActivation while Owner A's lease is live.
      const started = await sourceRight.handleStartMergeReplication({
        tableId: sourceRight.tableId, tableName: sourceRight.tableName,
        transitionMetadata: startMeta,
      });
      t.equal(started.success, true, 'merge-B: source 2 started');
      const caughtUp = await waitUntil(() =>
        store.metadata().participants[buildMergeSourceParticipantKey(FIXTURE_RIGHT_PARTITION_ID)]
          ?.status === MERGE_ACK_STATUS.CATCHUP_READY);
      t.equal(caughtUp, true, 'merge-B: source 2 recorded CATCHUP_READY');

      // Expire Owner A's lease and fire Node B's lease timer -> Node B claims
      // fence f+1 and applies MERGE_CUTOVER_ACTIVE.
      clock.now = store.metadata().workflowLeaseExpiresAt + 1;
      schedulerB.fireAll();
      const cutoverLanded = await waitUntil(() =>
        store.tablesRow().partition_transition_state ===
          PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE);
      t.equal(cutoverLanded, true, 'merge-B: Node B took over and applied MERGE_CUTOVER_ACTIVE');
      const takeoverFence = store.metadata().workflowFenceToken;
      t.equal(takeoverFence, initialFence + 1, 'merge-B: fence upgraded to f+1');

      // Source 2 observes cutover, hits STALE_FENCE on fence f, stops cleanly as
      // isStoppedMergeWorker, and redrive resumes it at f+1 draining [f, f+1].
      await sourceRight.mergeReplicationRun;
      redriveFailedMirrorRelease(sourceRight);
      const released = await waitUntil(() =>
        readDurableMirrorRetentionCustodyIn(sourceRight.db) === null &&
        (store.metadata().mirrorCustodyGrants ?? []).length === 0);
      t.equal(released, true,
        'merge-B: resumed source 2 upgraded pin to f+1 and drained all [f, f+1] grants');
      t.equal(
        store.metadata().participants[buildMergeSourceParticipantKey(FIXTURE_RIGHT_PARTITION_ID)]
          ?.status,
        MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED,
        'merge-B: source 2 durably acknowledged SOURCE_MIRROR_REMOVED at fence f+1',
      );
    }

    // Subcase C: Cross-node merge pre-cutover source failure on Node B wakes
    // live Owner A via CDC to abort fail-safe.
    {
      const partitions = Object.values(createDefaultPartitionInfos()).map((row) => ({
        ...row,
        leader_node_id: 'n1',
      }));
      const store = openRecordStore({partitions});
      t.teardown(() => store.db.close());
      const bus = createTablesBus(store);
      const clock = {now: 10_000};
      const schedulerA = createScheduler();
      const schedulerB = createScheduler();
      const nodeA = createMergeNode({store, bus, name: 'A', clock, scheduler: schedulerA});
      const nodeB = createMergeNode({store, bus, name: 'B', clock, scheduler: schedulerB});
      t.teardown(() => {
        nodeA.workflow.shutdown();
        nodeB.workflow.shutdown();
      });

      const prepared = await nodeA.workflow.execute({
        leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
        rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
      });
      t.equal(prepared.success, true, 'merge-C: Owner A prepared merge');
      const workflowId = prepared.workflowId;
      const {workflowFenceToken: fence, workflowAttempt: attempt} = store.metadata();

      for (const status of [MERGE_ACK_STATUS.SNAPSHOT_STARTED, MERGE_ACK_STATUS.BACKFILL_FAILED]) {
        await nodeB.workflow.acknowledgeMergeSourceParticipant(workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]:
            buildMergeSourceParticipantKey(FIXTURE_RIGHT_PARTITION_ID),
          [PARTICIPANT_ACK_FIELD.STATUS]: status,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fence,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        });
      }
      const aborted = await waitUntil(() =>
        store.tablesRow().partition_transition_state === PARTITION_TRANSITION_STATE.FAILED);
      t.equal(aborted, true, 'merge-C: Owner A woke on CDC and aborted merge fail-safe');
      t.equal(nodeB.log.lines.filter((line) => /ABORT_DISPATCH_FAILED/iu.test(line.message))
        .length, 0, 'merge-C: Node B logged zero abort-dispatch errors');
    }
  });

test('B2: cutover readiness refusal (lane-time and pre-check) causes zero CDC write storm or duplicate wait_bound_spent',
  async (t) => {
    // Lane-time refusal (Probe B): child leader passes pre-check then refuses
    // inside applySplitCutoverStep after SPLIT_CATCHUP is written.
    {
      const store = await openDescriptorRecordStore(t, {
        partitions: [{partition_id: SOURCE, leader_node_id: 'n1'}],
      });
      const bus = createTablesBus(store);
      const clock = {now: 10_000};
      const schedulerA = createScheduler();
      const schedulerB = createScheduler();
      const nodeA = createSplitNode({store, bus, name: 'A', clock, scheduler: schedulerA});
      const nodeB = createSplitNode({store, bus, name: 'B', clock, scheduler: schedulerB});
      t.teardown(() => {
        nodeA.workflow.shutdown();
        nodeB.workflow.shutdown();
      });
      nodeA.workflow.resolveSplitChildLeaderRoutingEvidence = (childId) => {
        const inCatchup =
          store.tablesRow().partition_transition_state === PARTITION_TRANSITION_STATE.SPLIT_CATCHUP;
        const routable = !(inCatchup && childId === RIGHT_CHILD);
        return {leaderNodeId: 'node-a', routableNodeIds: routable ? ['node-a'] : []};
      };

      const prepared = await nodeA.workflow.execute(SOURCE);
      t.equal(prepared.success, true, 'B2-lane: Owner A prepared split');
      const {workflowId} = prepared;
      const {workflowFenceToken: fence, workflowAttempt: attempt} = store.metadata();
      for (const status of [SPLIT_ACK_STATUS.SNAPSHOT_STARTED, SPLIT_ACK_STATUS.CATCHUP_READY]) {
        await nodeB.workflow.acknowledgeSourceParticipant(workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: 'source-partition',
          [PARTICIPANT_ACK_FIELD.STATUS]: status,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fence,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        });
      }
      const writesAtCatchup = store.tablesWritesBy('A').length;
      await turns(80);
      const writesAfter = store.tablesWritesBy('A').length - writesAtCatchup;
      t.equal(store.tablesRow().partition_transition_state,
        PARTITION_TRANSITION_STATE.SPLIT_CATCHUP,
        'B2-lane: workflow reached SPLIT_CATCHUP and stopped cleanly');
      t.ok(writesAfter <= 4,
        `B2-lane: bounded Owner A writes on lane-time refusal (observed ${writesAfter}, no storm)`);
      const resumeWarns = nodeA.log.lines.filter((line) =>
        /resumed from the durable record/iu.test(line.message));
      t.equal(resumeWarns.length, 1, 'B2-lane: Owner A resumed exactly once (no CDC loop)');
    }

    // Pre-check refusal (Probe B2): child leader unroutable with 0ms budget ->
    // syncLiveAttemptLease renew CDC must not trigger a second readiness wait.
    {
      const store = await openDescriptorRecordStore(t, {
        partitions: [{partition_id: SOURCE, leader_node_id: 'n1'}],
      });
      const bus = createTablesBus(store);
      const clock = {now: 10_000};
      const schedulerA = createScheduler();
      const schedulerB = createScheduler();
      const nodeA = createSplitNode({store, bus, name: 'A', clock, scheduler: schedulerA});
      const nodeB = createSplitNode({store, bus, name: 'B', clock, scheduler: schedulerB});
      t.teardown(() => {
        nodeA.workflow.shutdown();
        nodeB.workflow.shutdown();
      });
      const prepared = await nodeA.workflow.execute(SOURCE);
      t.equal(prepared.success, true, 'B2-precheck: Owner A prepared split');
      nodeA.workflow.resolveSplitChildLeaderRoutingEvidence = () => ({
        leaderNodeId: 'node-a', routableNodeIds: [],
      });
      nodeA.workflow.createExecutionTimeoutBudget = () => ({
        configuredBudgetMs: 0,
        startedAtMs: clock.now,
        deadlineMs: clock.now,
      });
      const {workflowId} = prepared;
      const {workflowFenceToken: fence, workflowAttempt: attempt} = store.metadata();
      for (const status of [SPLIT_ACK_STATUS.SNAPSHOT_STARTED, SPLIT_ACK_STATUS.CATCHUP_READY]) {
        await nodeB.workflow.acknowledgeSourceParticipant(workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: 'source-partition',
          [PARTICIPANT_ACK_FIELD.STATUS]: status,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fence,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        });
      }
      await turns(80);
      const resumeWarns = nodeA.log.lines.filter((line) =>
        /resumed from the durable record/iu.test(line.message));
      const spentErrors = nodeA.log.lines.filter((line) =>
        line.fields?.event === WAIT_BOUND_SPENT_EVENT);
      t.equal(resumeWarns.length, 1, 'B2-precheck: Owner A resumed exactly once');
      t.equal(spentErrors.length, 1,
        'B2-precheck: renew CDC did not trigger a duplicate wait_bound_spent ERROR');
    }
  });

test('B3: acknowledgeMirrorCustodyRelease keeps workflowCoordinator projection synced so dissolution never stalls',
  async (t) => {
    const store = await openDescriptorRecordStore(t, {
      partitions: [{partition_id: SOURCE, leader_node_id: 'n1'}],
    });
    const bus = createTablesBus(store);
    const clock = {now: 10_000};
    const schedulerA = createScheduler();
    const schedulerB = createScheduler();

    const source = await admittedMirrorSource(t, SOURCE, [
      {name: 'id', type: 'TEXT', primaryKey: true},
    ]);
    await resumeFixtureParticipantAdmission(source);
    let startDeliveryMeta = null;

    const nodeA = createSplitNode({
      store, bus, name: 'A', clock, scheduler: schedulerA,
      onStartSplit: async (_pid, _tid, _tname, metadata) => {
        startDeliveryMeta = metadata;
      },
    });
    const nodeB = createSplitNode({store, bus, name: 'B', clock, scheduler: schedulerB});
    t.teardown(() => {
      nodeA.workflow.shutdown();
      nodeB.workflow.shutdown();
    });

    projectStoreToSourceCache(source, store);
    source.sqlQueryEngine = {
      managedSplitWorkflow: nodeB.workflow,
      queryExecutor: {async executeOnPartition() {
        return {success: true};
      }},
    };

    const prepared = await nodeA.workflow.execute(SOURCE);
    t.equal(prepared.success, true, 'B3: Owner A prepared split');
    const {workflowId} = prepared;
    const fence = startDeliveryMeta.workflowFenceToken;
    const attempt = startDeliveryMeta.workflowAttempt;

    await source.handleStartSplitReplication({
      tableId: source.tableId, tableName: source.tableName, transitionMetadata: startDeliveryMeta,
    });
    await source.splitReplicationRun;

    const cutoverLanded = await waitUntil(() =>
      store.tablesRow().partition_transition_state ===
        PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE);
    t.equal(cutoverLanded, true, 'B3: Owner A drove SPLIT_CUTOVER_ACTIVE');

    // Pause CDC to Owner A so its in-memory projection remains at catchup_ready
    // while Node B writes CLEANUP_COMPLETED.
    nodeA.state.dead = true;
    await nodeB.workflow.acknowledgeSourceParticipant(workflowId, {
      [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: 'source-partition',
      [PARTICIPANT_ACK_FIELD.STATUS]: SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
      [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fence,
      [PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt,
      [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
    });
    t.equal(
      nodeA.workflow.workflowCoordinator.getWorkflowById(workflowId)
        ?.participants?.get('source-partition')?.status,
      SPLIT_ACK_STATUS.CATCHUP_READY,
      'B3 setup: Owner A projection lags CLEANUP_COMPLETED',
    );

    // Source leader now reconciles custody directly through Owner A before
    // CLEANUP_COMPLETED CDC arrives on Owner A.
    nodeA.state.dead = false;
    source.sqlQueryEngine = {managedSplitWorkflow: nodeA.workflow};
    await reconcileFailedMirrorCustody(source);
    const settled = await waitUntil(() =>
      store.tablesRow().partition_transition_state === null);
    t.equal(settled, true,
      'B3: Owner A synced projection inside acknowledgeMirrorCustodyRelease and completed dissolution');
    t.equal(readDurableMirrorRetentionCustodyIn(source.db), null,
      'B3: source custody pin released');
  });
