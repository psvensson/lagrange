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
import {setTimeout as delay} from 'node:timers/promises';
import {test} from '../../src/test-helpers/tap.js';
import {TABLES} from '../../src/constants/index.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from '../../src/partition/partition-constants.js';
import {
  MIRROR_CUSTODY_FORMAT,
  MIRROR_RETENTION_CUSTODY_ACTION,
} from '../../src/partition/partition-committed-statement-outcome-constants.js';
import {PARTITION_SERVICE_OPERATION} from '../../src/partition/partition-service-constants.js';
import {readSourceTransactionExclusion} from
  '../../src/partition/partition-source-transaction-exclusion.js';
import {normalizeMergeTransitionMetadataForService} from
  '../../src/partition/partition-service-merge-replication-state.js';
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
  FIXTURE_SIBLING_PARTITION_ID,
  createDefaultPartitionInfos,
  createThreePartitionInfos,
} from './managed-merge-workflow-test-helpers.js';
import {
  admittedMirrorSource,
  fixtureSourceReadyCheckpoint,
  sourceReadyCheckpoint,
} from './source-mirror-reservation-fixture.js';
import {restartOverCommittedCommands} from './partition-rs-raft-restart-fixture.js';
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
const FOREIGN_CUTOVER_DEADLINE_MS = 5000;

function createScheduler() {
  const armed = [];
  const deadlineRegistered = Promise.withResolvers();
  const pending = () => armed.filter((timer) => !timer.cleared);
  return {
    armed,
    pending,
    deadlineRegistered: deadlineRegistered.promise,
    setTimeout(fn, ms) {
      const entry = {fn, ms, cleared: false};
      armed.push(entry);
      if (ms === FOREIGN_CUTOVER_DEADLINE_MS) deadlineRegistered.resolve(entry);
      return entry;
    },
    clearTimeout(entry) {
      if (entry) entry.cleared = true;
    },
    fireAll() {
      pending().forEach((entry) => {
        entry.cleared = true;
        entry.fn();
      });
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
  store.observers.push((write) => {
    if (write.changes > 0 && /UPDATE\s+tables\b/iu.test(write.sql)) {
      setImmediate(emit);
    }
  });
  return {listeners, emit};
}

function baseWorkflowDeps({store, bus, name, clock, scheduler, view, log, state}) {
  return {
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
    calculateQuorumReplicaCount: () => 2,
    resolveProvisionTargetNodeIds: () => ['node-a', 'node-b', 'node-c'],
    getRoutablePartitionServiceNodeIds: () => ['node-a', 'node-b'],
    waitForTablePartitionMetadata: async () => {},
    probeInitialTablePartitionProvisioning: async (ctx) => ({
      existingRoutableNodeIds: [],
      candidateTargetNodeIds: [...(ctx?.targetNodeIds || [])],
      admittedTargetNodeIds: [...(ctx?.targetNodeIds || [])],
      rejectedTargetNodePlans: [],
      maximumProvisionableReplicaCount: (ctx?.targetNodeIds || []).length,
    }),
    provisionInitialTablePartition: async () => {},
    listPartitionServiceRows: (partitionId) => [
      {partition_id: partitionId, replica_id: `${partitionId}-r1`, node_id: 'node-a'},
    ],
    readCommittedGroupMembers: async (partitionId) => ({
      replicaIds: [`${partitionId}-r1`], nodeIdsByReplicaId: {},
    }),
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
  };
}

function createSplitNode({store, bus, name, clock, scheduler, onStartSplit}) {
  const view = openView(store);
  const log = recordingLogger();
  const state = {dead: false};
  const workflow = new ManagedSplitWorkflow({
    ...baseWorkflowDeps({store, bus, name, clock, scheduler, view, log, state}),
    isLocalManagedSplitLeader: () => true,
    buildManagedSplitPlan: async () => ({
      medianKey: 'm',
      leftPartition: {partitionId: LEFT_CHILD, keyRange: {start: null, end: 'm'}},
      rightPartition: {partitionId: RIGHT_CHILD, keyRange: {start: 'm', end: null}},
    }),
    storageAdmissionService: {async checkSplit() {
      return createAdmissionResult();
    }},
    startSplitReplicationOnSourcePartition: onStartSplit || (async () => {}),
    resolveSplitChildLeaderRoutingEvidence: () => ({
      leaderNodeId: 'node-a', routableNodeIds: ['node-a', 'node-b'],
    }),
  });
  readAuthoritativelyFrom(workflow, store);
  return {workflow, log, state, view};
}

function createMergeNode({store, bus, name, clock, scheduler, onStartMerge}) {
  const view = openView(store);
  const log = recordingLogger();
  const state = {dead: false};
  const workflow = new ManagedMergeWorkflow({
    ...baseWorkflowDeps({store, bus, name, clock, scheduler, view, log, state}),
    storageAdmissionService: {async checkSplit() {
      return createAdmissionResult({operationType: 'partition_merge'});
    }},
    startMergeReplicationOnSourcePartition: onStartMerge || (async () => {}),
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

// The source cannot settle while its remote owner is paused. Drive the
// receiving workflow's cutover wait to its deadline, leaving its longer
// ownership-lease timer armed for the takeover scenario.
async function expireForeignCutoverWait(t, scheduler, work) {
  // The real source closes its detached snapshot asynchronously before
  // CATCHUP_READY. Event-loop turns cannot bound when that I/O completes.
  const guard = new AbortController();
  let deadline;
  try {
    deadline = await Promise.race([
      scheduler.deadlineRegistered,
      work.then(() => null),
      delay(FOREIGN_CUTOVER_DEADLINE_MS, null, {signal: guard.signal}),
    ]);
  } finally {
    guard.abort();
  }
  t.ok(deadline && !deadline.cleared, 'the owner scheduler holds the cutover deadline');
  if (!deadline || deadline.cleared) throw new Error('cutover deadline was not scheduled');
  const poll = scheduler.pending().find((timer) => timer.ms === 100);
  t.ok(poll, 'the same scheduler holds the cutover observation poll');
  if (!poll) throw new Error('cutover observation poll was not scheduled');
  poll.cleared = true;
  poll.fn();
  t.ok(scheduler.pending().some((timer) => timer.ms === 100), 'pending cutover re-arms its poll');
  deadline.cleared = true;
  deadline.fn();
}

async function setupCrossNodeSplitPair(t, seedEntries) {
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
  for (const [id, entryId] of seedEntries) {
    await source.executeQuery('INSERT INTO users (id) VALUES (?)', [id], {entryId});
  }
  const mirroredWrites = [];
  const delivery = {startMeta: null};
  const nodeA = createSplitNode({
    store, bus, name: 'A', clock, scheduler: schedulerA,
    onStartSplit: async (_pid, _tid, _tname, metadata) => {
      delivery.startMeta = metadata;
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
  return {
    store, bus, clock, schedulerA, schedulerB, source, mirroredWrites, delivery, nodeA, nodeB,
  };
}

function setupCrossNodeMergePair(t, {onStartMerge} = {}) {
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
  const nodeA = createMergeNode({
    store, bus, name: 'A', clock, scheduler: schedulerA, onStartMerge,
  });
  const nodeB = createMergeNode({store, bus, name: 'B', clock, scheduler: schedulerB});
  t.teardown(() => {
    nodeA.workflow.shutdown();
    nodeB.workflow.shutdown();
  });
  return {store, bus, clock, schedulerA, schedulerB, nodeA, nodeB};
}

function sourceAck(store, clock, family, partitionId, status) {
  const metadata = store.metadata();
  const split = family === WORKFLOW_FAMILY.SPLIT;
  const readyStatus = split ? SPLIT_ACK_STATUS.CATCHUP_READY : MERGE_ACK_STATUS.CATCHUP_READY;
  return {
    [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: split ? 'source-partition' :
      buildMergeSourceParticipantKey(partitionId),
    [PARTICIPANT_ACK_FIELD.STATUS]: status,
    [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: metadata.workflowFenceToken,
    [PARTICIPANT_ACK_FIELD.ATTEMPT]: metadata.workflowAttempt,
    [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
    ...(status === readyStatus ? {[PARTICIPANT_ACK_FIELD.CHECKPOINT]:
      fixtureSourceReadyCheckpoint(partitionId, metadata, family)} : {}),
  };
}

test('cross-node split with live foreign owner cuts over via CDC without spin and completes dissolution',
  async (t) => {
    const {store, bus, schedulerB, source, mirroredWrites, delivery, nodeA, nodeB} =
      await setupCrossNodeSplitPair(t, [['a', 'seed-a'], ['z', 'seed-z']]);

    // Pause CDC to Owner A temporarily so we can prove Node B makes 0 claim
    // writes and 0 cadence spins while Owner A holds a live lease.
    nodeA.state.dead = true;
    const prepared = await nodeA.workflow.execute(SOURCE);
    t.equal(prepared.success, true, 'Owner A prepared split and exited execute()');
    const initialFence = delivery.startMeta.workflowFenceToken;

    const started = await source.handleStartSplitReplication({
      tableId: source.tableId, tableName: source.tableName, transitionMetadata: delivery.startMeta,
    });
    t.equal(started.success, true, 'Node B started split replication');
    await expireForeignCutoverWait(t, schedulerB, source.splitReplicationRun);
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
    const {store, clock, schedulerB, source, mirroredWrites, delivery, nodeA} =
      await setupCrossNodeSplitPair(t, [['a', 'seed-a']]);

    const prepared = await nodeA.workflow.execute(SOURCE);
    t.equal(prepared.success, true, 'Owner A prepared split');
    const initialFence = delivery.startMeta.workflowFenceToken;
    // Owner A dies immediately after dispatching START_SPLIT_REPLICATION.
    nodeA.state.dead = true;

    await source.handleStartSplitReplication({
      tableId: source.tableId, tableName: source.tableName, transitionMetadata: delivery.startMeta,
    });
    await expireForeignCutoverWait(t, schedulerB, source.splitReplicationRun);
    await source.splitReplicationRun;

    const initialPin = readDurableMirrorRetentionCustodyIn(source.db);
    const initialCertificate = readSourceTransactionExclusion(source);
    t.equal(initialPin?.workflowFenceToken, initialFence,
      'source holds durable custody pin at initial fence');
    t.ok(initialCertificate, 'source persisted its first successful PIN coordinate');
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
    const promotedCertificate = readSourceTransactionExclusion(source);
    t.equal(promotedCertificate?.custody.workflowFenceToken, takeoverFence,
      'promoted source records the successor fence after replay retention ends');
    t.equal(promotedCertificate?.pinIndex, initialCertificate?.pinIndex,
      'higher fence retains the first PIN index');
    t.equal(promotedCertificate?.pinTerm, initialCertificate?.pinTerm,
      'higher fence retains the first PIN term');
    t.equal(store.partitionRow(SOURCE), null, 'source descriptor deleted');
    t.ok(mirroredWrites.some((entry) => entry.params.includes('c')),
      'post-takeover live write delivered to child');
  });

test('cross-node merge handles live-owner cutover, dead-owner fence-upgrade takeover, and source-failure abort',
  async (t) => {
    // Subcase A: Live foreign owner holds stale in-memory projection from source 1;
    // source 2 reports CATCHUP_READY on Node B -> CDC wakes Owner A -> cutover lands.
    {
      const {store, clock, nodeA, nodeB} = setupCrossNodeMergePair(t);

      const prepared = await nodeA.workflow.execute({
        leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
        rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
      });
      t.equal(prepared.success, true, 'merge-A: Owner A prepared merge');
      const workflowId = prepared.workflowId;
      const {workflowFenceToken: fence} = store.metadata();

      // Source 1 reports CATCHUP_READY on Owner A (leaving Owner A with an
      // in-memory projection where source 2 is still unacknowledged).
      for (const status of [MERGE_ACK_STATUS.SNAPSHOT_STARTED, MERGE_ACK_STATUS.CATCHUP_READY]) {
        await nodeA.workflow.acknowledgeMergeSourceParticipant(workflowId,
          sourceAck(store, clock, WORKFLOW_FAMILY.MERGE, FIXTURE_LEFT_PARTITION_ID, status));
      }
      t.ok(nodeA.workflow.workflowCoordinator.getWorkflowById(workflowId),
        'merge-A: Owner A holds live in-memory projection from source 1');

      // Source 2 reports CATCHUP_READY on Node B (non-owner).
      for (const status of [MERGE_ACK_STATUS.SNAPSHOT_STARTED, MERGE_ACK_STATUS.CATCHUP_READY]) {
        await nodeB.workflow.acknowledgeMergeSourceParticipant(workflowId,
          sourceAck(store, clock, WORKFLOW_FAMILY.MERGE, FIXTURE_RIGHT_PARTITION_ID, status));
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
      let startMeta = null;
      const {store, clock, schedulerB, nodeA, nodeB} = setupCrossNodeMergePair(t, {
        onStartMerge: async (pid, _tid, _tname, metadata) => {
          if (pid === FIXTURE_RIGHT_PARTITION_ID) startMeta = metadata;
        },
      });
      const sourceRight = await admittedMirrorSource(t, FIXTURE_RIGHT_PARTITION_ID, [
        {name: 'id', type: 'TEXT', primaryKey: true},
      ]);
      await resumeFixtureParticipantAdmission(sourceRight);
      await sourceRight.executeQuery('INSERT INTO users (id) VALUES (?)', ['r1'], {entryId: 'm-r1'});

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

      // Source 1 already caught up; then Owner A dies.
      for (const status of [MERGE_ACK_STATUS.SNAPSHOT_STARTED, MERGE_ACK_STATUS.CATCHUP_READY]) {
        await nodeA.workflow.acknowledgeMergeSourceParticipant(workflowId,
          sourceAck(store, clock, WORKFLOW_FAMILY.MERGE, FIXTURE_LEFT_PARTITION_ID, status));
      }
      nodeA.state.dead = true;

      // Start real source 2 worker on Node B; it will emit CATCHUP_READY and
      // enter waitForMergeCutoverActivation while Owner A's lease is live.
      const started = await sourceRight.handleStartMergeReplication({
        tableId: sourceRight.tableId, tableName: sourceRight.tableName,
        transitionMetadata: startMeta,
      });
      t.equal(started.success, true, 'merge-B: source 2 started');
      const caughtUp = await waitForCommittedStoreState(store, () =>
        store.metadata().participants[buildMergeSourceParticipantKey(FIXTURE_RIGHT_PARTITION_ID)]
          ?.status === MERGE_ACK_STATUS.CATCHUP_READY);
      t.equal(caughtUp, true, 'merge-B: source 2 recorded CATCHUP_READY');

      // Expire Owner A's lease and fire Node B's lease timer -> Node B claims
      // fence f+1 and applies MERGE_CUTOVER_ACTIVE.
      const leaseExpiresAt = store.metadata().workflowLeaseExpiresAt;
      const leaseWait = leaseExpiresAt - clock.now;
      const leaseTimer = () => schedulerB.pending().find((timer) => timer.ms === leaseWait);
      t.ok(await waitUntil(leaseTimer), 'Node B armed the foreign owner lease before expiry');
      const timer = leaseTimer();
      if (!timer) throw new Error('foreign owner lease was not scheduled');
      clock.now = leaseExpiresAt + 1;
      timer.cleared = true;
      timer.fn();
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
      const {store, clock, nodeA, nodeB} = setupCrossNodeMergePair(t);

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
      for (const status of [SPLIT_ACK_STATUS.SNAPSHOT_STARTED, SPLIT_ACK_STATUS.CATCHUP_READY]) {
        const acknowledgement = nodeB.workflow.acknowledgeSourceParticipant(workflowId,
          sourceAck(store, clock, WORKFLOW_FAMILY.SPLIT, SOURCE, status));
        if (status === SPLIT_ACK_STATUS.CATCHUP_READY) {
          await expireForeignCutoverWait(t, schedulerB, acknowledgement);
        }
        await acknowledgement;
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
      for (const status of [SPLIT_ACK_STATUS.SNAPSHOT_STARTED, SPLIT_ACK_STATUS.CATCHUP_READY]) {
        const acknowledgement = nodeB.workflow.acknowledgeSourceParticipant(workflowId,
          sourceAck(store, clock, WORKFLOW_FAMILY.SPLIT, SOURCE, status));
        if (status === SPLIT_ACK_STATUS.CATCHUP_READY) {
          await expireForeignCutoverWait(t, schedulerB, acknowledgement);
        }
        await acknowledgement;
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

async function restartWithSourcePin(t, id, metadata, family, certified) {
  const {workflowId, workflowAttempt, workflowFenceToken, targetPartitionVersion} = metadata;
  const pin = {
    type: PARTITION_SERVICE_OPERATION.MIRROR_RETENTION_CUSTODY,
    action: certified ? MIRROR_RETENTION_CUSTODY_ACTION.CERTIFY :
      MIRROR_RETENTION_CUSTODY_ACTION.PIN,
    entryId: `retained-mirror-pin-${id}`,
    partitionId: id,
    custody: {format: MIRROR_CUSTODY_FORMAT, barrierIndex: 0, family,
      workflowId, workflowAttempt, workflowFenceToken, targetPartitionVersion},
    timestamp: '1',
    proposedBy: `${id}-r1`,
    proposedAt: 1,
  };
  const fixture = await restartOverCommittedCommands({
    partitionId: id, tableId: 'tbl-users', tableName: 'users', nodeId: 'n1',
    schema: {columns: [{name: 'id', type: 'TEXT', primaryKey: true}]},
    systemTableCache: new SystemTableCache(),
  }, [pin]);
  t.teardown(fixture.dispose);
  const source = fixture.restarted;
  source.startElection();
  await turnChainValue(source.raft.campaign());
  t.equal(source.raft.readStatus().role, RAFT_ROLE.LEADER, 'restarted source leads its own group');
  await resumeFixtureParticipantAdmission(source);
  const index = fixture.committed[0].index;
  const checkpoint = certified ? sourceReadyCheckpoint(source, metadata, family, index) :
    {snapshotBarrierIndex: index, replayWatermarkIndex: index};
  return {source, checkpoint};
}

async function openHistoricalRecoveryWorld(t, family) {
  const split = family === WORKFLOW_FAMILY.SPLIT;
  const sourceIds = split ? [SOURCE] : [FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID];
  const partitions = split ? [{partition_id: SOURCE, leader_node_id: 'n1'}] :
    Object.values(createThreePartitionInfos()).map((row) => ({...row, leader_node_id: 'n1'}));
  const store = split ? await openDescriptorRecordStore(t, {partitions}) :
    openRecordStore({partitions});
  if (!split) t.teardown(() => store.db.close());
  const bus = createTablesBus(store);
  const clock = {now: 10_000};
  const createNode = split ? createSplitNode : createMergeNode;
  const makeOwner = () => createNode({store, bus, clock, name: 'A', scheduler: createScheduler()});
  const execute = (workflow) => split ? workflow.execute(SOURCE) :
    workflow.execute({leftPartitionId: sourceIds[0], rightPartitionId: sourceIds[1]});
  return {store, clock, sourceIds, makeOwner, execute};
}

async function prepareHistoricalSources(t, world, family, owner, workflowId) {
  const {store, clock, sourceIds} = world;
  const split = family === WORKFLOW_FAMILY.SPLIT;
  const acknowledge = (ack) => split ? owner.acknowledgeSourceParticipant(workflowId, ack) :
    owner.acknowledgeMergeSourceParticipant(workflowId, ack);
  const started = split ? SPLIT_ACK_STATUS.SNAPSHOT_STARTED : MERGE_ACK_STATUS.SNAPSHOT_STARTED;
  const sources = [];
  for (const [offset, id] of sourceIds.entries()) {
    const metadata = store.metadata();
    const startMetadata = split ? metadata :
      normalizeMergeTransitionMetadataForService({partitionId: id}, metadata);
    const reserved = await owner.reserveSourceMirrorCustody(family, id,
      startMetadata, 'tbl-users', 'users');
    t.equal(reserved, true, `${id} reserved custody`);
    await acknowledge(sourceAck(store, clock, family, id, started));
    sources.push(await restartWithSourcePin(t, id, store.metadata(), family, offset > 0));
  }
  return sources;
}

function persistHistoricalReady(t, store, family, sources) {
  const split = family === WORKFLOW_FAMILY.SPLIT;
  const persisted = store.metadata();
  const targetIds = persisted.targetPartitionIds;
  const ready = split ? SPLIT_ACK_STATUS.CATCHUP_READY : MERGE_ACK_STATUS.CATCHUP_READY;
  for (const {source, checkpoint} of sources) {
    const key = split ? 'source-partition' : buildMergeSourceParticipantKey(source.partitionId);
    persisted.participants[key] = {...persisted.participants[key], status: ready, checkpoint};
  }
  // Reconstruct the retained TABLES bytes written by the old producer.
  // The first source has only an old-format PIN and two cursors.
  const historicalState = split ? PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING :
    PARTITION_TRANSITION_STATE.MERGE_CATCHUP;
  store.db.prepare('UPDATE tables SET partition_transition_metadata = ?, ' +
    'partition_transition_state = ? WHERE table_id = ?')
    .run(JSON.stringify(persisted), historicalState, store.tableId);
  t.notOk(sources[0].checkpoint.sourceTransactionExclusion, 'first source has historical READY');
  if (!split) {
    t.equal(sources[1].checkpoint.sourceTransactionExclusion.partitionId,
      FIXTURE_RIGHT_PARTITION_ID,
      'the second merge source has its own certified READY');
    store.db.prepare('UPDATE partitions SET partition_version = ? WHERE partition_id = ?')
      .run(persisted.targetPartitionVersion, FIXTURE_SIBLING_PARTITION_ID);
    store.observers.push((write) => {
      if (write.changes > 0 && /^DELETE FROM partitions\b/u.test(write.sql) &&
          targetIds.includes(write.params.at(-1))) {
        t.equal(store.partitionRow(FIXTURE_SIBLING_PARTITION_ID)?.partition_version, 1,
          'target teardown observes the sibling already restored to the old routing epoch');
      }
    });
  }
  return persisted;
}

function historicalCleanupIsComplete(store, targetIds) {
  if (store.tablesRow().partition_transition_state !== PARTITION_TRANSITION_STATE.FAILED ||
      targetIds.some((id) => store.partitionRow(id))) return false;
  const {splitDescriptorCleanup, mergeTargetCleanup, mirrorCustodyGrants} = store.metadata();
  const pending = [
    splitDescriptorCleanup?.pendingChildren,
    mergeTargetCleanup?.pendingTargets,
    mergeTargetCleanup?.pendingSiblings,
    mirrorCustodyGrants,
  ];
  return !pending.some((items) => items?.length);
}

async function waitForCommittedStoreState(store, predicate) {
  if (predicate()) return true;
  const observed = Promise.withResolvers();
  const guard = new AbortController();
  const onWrite = () => {
    if (predicate()) observed.resolve(true);
  };
  store.observers.push(onWrite);
  try {
    return await Promise.race([
      observed.promise,
      delay(FOREIGN_CUTOVER_DEADLINE_MS, false, {signal: guard.signal}),
    ]);
  } finally {
    guard.abort();
    store.observers.splice(store.observers.indexOf(onWrite), 1);
  }
}

async function retryHistoricalSources(t, world, family, owner, persisted, sources) {
  const {store, execute} = world;
  const retry = await execute(owner);
  t.equal(retry.success, true, `a clean retry can issue a fresh attempt (${retry.reason ?? retry.error ?? 'started'})`);
  t.ok(store.metadata().workflowAttempt > persisted.workflowAttempt, 'retry has a new attempt');
  const request = {tableId: 'tbl-users', tableName: 'users', transitionMetadata: store.metadata()};
  for (const {source} of sources) {
    const result = family === WORKFLOW_FAMILY.SPLIT ?
      await source.handleStartSplitReplication(request) :
      await source.handleStartMergeReplication(request);
    t.equal(result.success, true, `retry starts with a new certified source PIN (${result.reasonCode ?? result.error ?? 'started'})`);
  }
  t.ok(
    await waitForCommittedStoreState(store, () => store.tablesRow().active_partition_version === 2),
    'only the retry with certified images promotes the target epoch',
  );
}

for (const family of [WORKFLOW_FAMILY.SPLIT, WORKFLOW_FAMILY.MERGE]) {
  test(`restarted ${family} owner aborts an uncertified READY image, cleans up and safely retries`,
    async (t) => {
      const split = family === WORKFLOW_FAMILY.SPLIT;
      const world = await openHistoricalRecoveryWorld(t, family);
      const {store, makeOwner, execute} = world;
      const original = makeOwner();
      t.teardown(() => original.workflow.shutdown());
      const before = await execute(original.workflow);
      t.equal(before.success, true, 'original workflow issued its replacement descriptor plan');
      const sources = await prepareHistoricalSources(
        t, world, family, original.workflow, before.workflowId);
      original.workflow.shutdown();
      const persisted = persistHistoricalReady(t, store, family, sources);

      const restarted = makeOwner();
      t.teardown(() => restarted.workflow.shutdown());
      for (const {source} of sources) {
        projectStoreToSourceCache(source, store);
        source.sqlQueryEngine = {
          [split ? 'managedSplitWorkflow' : 'managedMergeWorkflow']: restarted.workflow,
          queryExecutor: {async executeOnPartition() {
            return {success: true};
          }},
        };
      }
      const cleaned = await waitUntil(() => historicalCleanupIsComplete(
        store, persisted.targetPartitionIds));
      t.equal(cleaned, true, 'owner start withdraws and cleans up the old plan and grants');
      t.equal(store.tablesRow().active_partition_version, 1, 'historical READY never promotes routing');
      t.equal(store.tablesRow().pending_partition_version, null, 'the unsafe target epoch was withdrawn');
      if (!split) {
        const sibling = store.partitionRow(FIXTURE_SIBLING_PARTITION_ID);
        t.equal(sibling?.partition_version, 1, 'cleanup restored the partially promoted sibling');
        t.equal(sibling?.split_descriptor_attempt, persisted.workflowAttempt,
          'the restored sibling records the cleanup attempt');
      }
      for (const {source} of sources) {
        t.equal(store.partitionRow(source.partitionId)?.partition_version, 1, 'source stays routable');
        t.equal(readSourceTransactionExclusion(source), null, 'aborted source releases its certificate');
        t.equal(readDurableMirrorRetentionCustodyIn(source.db), null, 'source releases its original pin');
      }

      await retryHistoricalSources(t, world, family, restarted.workflow, persisted, sources);
    });
}
