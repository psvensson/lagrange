/**
 * P1 witnesses for Quest organic-partition-adaptation-liveness-and-efficiency:
 * closing all 5 verified 7-node retirement/bystander contention storms and
 * the 60s SPLIT_CUTOVER_ACTIVE deferred dissolution stall.
 *
 * B1 7-node (1 owner + 6 bystanders) split cutover -> async 3-replica
 *    dissolution (INITIATED -> services status='removing' CDC ticks ->
 *    partition_cleanup/DELETE -> COMPLETED) -> terminal clear with CDC lag:
 *    - 0 bystander claimWorkflow or authoritative tables RPCs while foreign
 *      lease is live;
 *    - 0 redundant MEMBER_ROW_CHANGED REMOVE_REPLICA re-drives on
 *      service_type='partition', status='removing';
 *    - 0 level-50 ERROR logs and no spurious DISSOLUTION_FAILED write during
 *      healthy async dissolution;
 *    - 0 'Workflow record change refused' WARNs and 0 'ownership claim
 *      refused with no live foreign lease' WARNs when bystanders observe
 *      lagging expired-lease CDC after terminal clear (and no duplicate
 *      claim RPC).
 * B2 Separation of healthy async IN_PROGRESS vs genuine failures on both
 *    split source dissolution and aborted split child teardown.
 * B3 Fix 2D: SPLIT_CUTOVER_ACTIVE with pending mirrorCustodyGrants, stale
 *    local projection, or transient authoritative read unavailability arms a
 *    bounded deferred re-check on the current owner and completes promptly
 *    without waiting for 60s lease expiry (and cleans up timers on abandon/
 *    shutdown).
 */
import {test} from '../../src/test-helpers/tap.js';
import {CDC_OPERATION, SERVICE_TYPE, TABLES} from '../../src/constants/index.js';
import {ReplicaOperationResponseStatus} from
  '../../src/rebalancer/replica-operation-constants.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {
  MANAGED_SPLIT_LOG_MSG,
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {ManagedSplitWorkflow} from '../../src/partition/managed-split-workflow.js';
import {
  openRecordStore,
  openView,
  parsePartitionTransition,
  readAuthoritativelyFrom,
  recordingLogger,
} from './workflow-record-sqlite-world.js';

const TABLE_ID = 'tbl-users';
const SOURCE_ID = 'users-p1';
const CHILD_LEFT = 'users-p1-left';
const CHILD_RIGHT = 'users-p1-right';
const WORKFLOW_ID = 'wf-storm-1';
const SOURCE_KEY = SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION;
const NOW = 1_000_000;
const LEASE_MS = 60_000;
const NO_TIMERS = Object.freeze({setTimeout: () => null, clearTimeout() {}});

function createManualScheduler() {
  const armed = [];
  return {
    armed,
    setTimeout(callback, delayMs) {
      const timer = {callback, delayMs, cleared: false};
      armed.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    pending() {
      return armed.filter((timer) => !timer.cleared);
    },
    fireNext() {
      const next = armed.find((timer) => !timer.cleared);
      if (!next) return false;
      next.cleared = true;
      next.callback();
      return true;
    },
    fireAll() {
      for (const timer of [...armed.filter((item) => !item.cleared)]) {
        timer.cleared = true;
        timer.callback();
      }
    },
  };
}

async function flushTurns(count = 40) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function seedSplitRow(store, {
  workflowId = WORKFLOW_ID,
  ownerId,
  fenceToken = 3,
  workflowAttempt = 1,
  leaseExpiresAt = NOW + LEASE_MS,
  status = PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
  sourceStatus = SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
  mirrorCustodyGrants = [],
  generation = 1,
  extraMetadata = {},
}) {
  const metadata = {
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: workflowId,
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ATTEMPT]: workflowAttempt,
    [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]: SOURCE_ID,
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [CHILD_LEFT, CHILD_RIGHT],
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
    splitDescriptorBaseVersion: 1,
    splitIssuedChildren: [CHILD_LEFT, CHILD_RIGHT],
    splitIssuedSiblings: [],
    participants: {
      [SOURCE_KEY]: {
        workflowId,
        participantId: SOURCE_KEY,
        participantKey: SOURCE_KEY,
        status: sourceStatus,
        fenceToken,
        acknowledgedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      },
      [SPLIT_PARTICIPANT_PREFIX.LEFT_CHILD]: {
        workflowId,
        participantId: SPLIT_PARTICIPANT_PREFIX.LEFT_CHILD,
        participantKey: SPLIT_PARTICIPANT_PREFIX.LEFT_CHILD,
        status: SPLIT_ACK_STATUS.CHILD_PROVISIONED,
        fenceToken,
        acknowledgedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      },
      [SPLIT_PARTICIPANT_PREFIX.RIGHT_CHILD]: {
        workflowId,
        participantId: SPLIT_PARTICIPANT_PREFIX.RIGHT_CHILD,
        participantKey: SPLIT_PARTICIPANT_PREFIX.RIGHT_CHILD,
        status: SPLIT_ACK_STATUS.CHILD_PROVISIONED,
        fenceToken,
        acknowledgedAt: NOW,
        createdAt: NOW,
        updatedAt: NOW,
      },
    },
    workflowOwnerId: ownerId,
    workflowFenceToken: fenceToken,
    workflowLeaseExpiresAt: leaseExpiresAt,
    ...(mirrorCustodyGrants.length > 0 ? {mirrorCustodyGrants} : {}),
    ...extraMetadata,
  };
  store.db.prepare(
    'UPDATE tables SET active_partition_version = 2, pending_partition_version = NULL, ' +
    'partition_transition_state = ?, partition_transition_metadata = ?, ' +
    'partition_transition_generation = ? WHERE table_id = ?',
  ).run(status, JSON.stringify(metadata), generation, TABLE_ID);
  return store.tablesRow();
}

function createClusterNode(store, nodeId, clock, {
  members,
  deliverReplicaRemoval,
  onSplitCompleted = () => {},
} = {}) {
  const view = openView(store);
  const log = recordingLogger();
  const debugLogs = [];
  const logger = {
    ...log.logger,
    debug(message, fields) {
      debugLogs.push({level: 'debug', message, fields});
    },
  };
  const scheduler = createManualScheduler();
  const listeners = new Set();
  const owner = new ManagedSplitWorkflow({
    nodeId,
    workflowOwnerId: `owner-${nodeId}`,
    cdcIntegrationService: store.cdcFor(nodeId),
    getTableInfo: () => view.row(),
    listTableInfos: () => view.list(),
    getPartitionInfo: (id) => store.partitionRow(id),
    listTablePartitionRows: () => store.partitionIds().map((id) => store.partitionRow(id)),
    listPartitionServiceRows: (id) => members.map((member) => ({
      service_id: member.replicaId,
      replica_id: member.replicaId,
      partition_id: id,
      node_id: member.nodeId,
      service_type: SERVICE_TYPE.PARTITION,
      status: ReplicaStatus.ACTIVE,
    })),
    readCommittedGroupMembers: async () => ({
      replicaIds: members.map((member) => member.replicaId),
      nodeIdsByReplicaId: Object.fromEntries(
        members.map((member) => [member.replicaId, member.nodeId]),
      ),
    }),
    deliverReplicaRemoval,
    observeSystemRows: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    parsePartitionTransition,
    splitCompletionListener: onSplitCompleted,
    resolveProvisionTargetNodeIds: () => [],
    getRoutablePartitionServiceNodeIds: () => [],
    calculateQuorumReplicaCount: () => 1,
    waitForTablePartitionMetadata: async () => {},
    provisionInitialTablePartition: async () => {},
    startSplitReplicationOnSourcePartition: async () => {},
    logger,
    now: () => clock.now,
    workflowLeaseMs: LEASE_MS,
    groupRetirementScheduler: scheduler,
    groupRetirementLeaseScheduler: NO_TIMERS,
  });
  readAuthoritativelyFrom(owner, store);

  let authoritativeReads = 0;
  const realAuthRead = owner.readAuthoritativeWorkflowRecord.bind(owner);
  owner.readAuthoritativeWorkflowRecord = async (...args) => {
    authoritativeReads += 1;
    return realAuthRead(...args);
  };

  let claimCalls = 0;
  const realClaim = owner.workflowCoordinator.claimWorkflow.bind(owner.workflowCoordinator);
  owner.workflowCoordinator.claimWorkflow = async (...args) => {
    claimCalls += 1;
    return realClaim(...args);
  };

  return {
    nodeId,
    owner,
    view,
    log,
    debugLogs,
    scheduler,
    emit(tableName, operation, row) {
      for (const listener of [...listeners]) {
        listener(tableName, operation, row);
      }
    },
    getAuthoritativeReads: () => authoritativeReads,
    getClaimCalls: () => claimCalls,
    resetCounters() {
      authoritativeReads = 0;
      claimCalls = 0;
    },
  };
}

function allLogsOf(nodes, level, pattern) {
  return nodes.flatMap((node) =>
    node.log.lines.filter((line) => line.level === level && pattern.test(line.message)));
}

test('B1 7-node bystander contention and async dissolution storm closure', async (t) => {
  const store = openRecordStore({
    partitions: [
      {partition_id: SOURCE_ID, partition_version: 1},
      {partition_id: CHILD_LEFT, partition_version: 2},
      {partition_id: CHILD_RIGHT, partition_version: 2},
    ],
  });
  const clock = {now: NOW};
  const members = [
    {replicaId: 'r1', nodeId: 'node-1'},
    {replicaId: 'r2', nodeId: 'node-2'},
    {replicaId: 'r3', nodeId: 'node-3'},
  ];

  // Track REMOVE_REPLICA deliveries and switch replies from INITIATED -> COMPLETED.
  const deliveries = [];
  const replicaReplyStatus = new Map(
    members.map((member) => [member.replicaId, ReplicaOperationResponseStatus.INITIATED]),
  );
  const completedWorkflows = [];

  const ownerNode = createClusterNode(store, 'node-0', clock, {
    members,
    deliverReplicaRemoval: async ({nodeId, message}) => {
      deliveries.push({nodeId, replicaId: message.replicaId});
      return {
        status: replicaReplyStatus.get(message.replicaId),
        replicaId: message.replicaId,
        nodeId,
      };
    },
    onSplitCompleted: (event) => completedWorkflows.push(event.workflowId),
  });
  const bystanders = Array.from({length: 6}, (_, index) =>
    createClusterNode(store, `node-${index + 1}`, clock, {
      members,
      deliverReplicaRemoval: async () => {
        throw new Error('bystander must never dispatch REMOVE_REPLICA');
      },
    }));
  const allNodes = [ownerNode, ...bystanders];

  // Seed SPLIT_CUTOVER_ACTIVE owned by node-0 with a live lease.
  const initialRow = seedSplitRow(store, {
    ownerId: ownerNode.owner.workflowOwnerId,
    fenceToken: 3,
    leaseExpiresAt: NOW + LEASE_MS,
  });
  ownerNode.owner.resolveWorkflowState(WORKFLOW_ID);

  // 1. All 6 bystanders observe multiple tables CDC ticks while node-0 holds a live lease.
  for (let tick = 0; tick < 3; tick += 1) {
    for (const bystander of bystanders) {
      bystander.emit(TABLES.TABLES, CDC_OPERATION.UPDATE, {...initialRow});
    }
    await flushTurns();
  }
  const bystanderClaimsDuringLease = bystanders.reduce(
    (sum, node) => sum + node.getClaimCalls(), 0);
  const bystanderAuthReadsDuringLease = bystanders.reduce(
    (sum, node) => sum + node.getAuthoritativeReads(), 0);
  t.equal(bystanderClaimsDuringLease, 0,
    'zero bystander claimWorkflow calls while foreign lease is live');
  t.equal(bystanderAuthReadsDuringLease, 0,
    'zero bystander authoritative tables RPCs while foreign lease is live');
  for (const bystander of bystanders) {
    t.equal(bystander.scheduler.pending().length, 1,
      `${bystander.nodeId} armed exactly 1 foreign-lease wait timer`);
  }

  // 2. Owner drives async 3-replica dissolution (all 3 reply INITIATED).
  const firstRun = await ownerNode.owner.finalizeSplitDissolutionIfReady(WORKFLOW_ID);
  await flushTurns();
  t.equal(firstRun, false, 'first pass pauses cleanly while async removals are INITIATED');
  t.equal(deliveries.length, 3, 'exactly one initial REMOVE_REPLICA per replica');
  t.same(
    ownerNode.log.lines.filter((line) => line.level === 'error'),
    [],
    'zero level-50 ERROR logs on owner during healthy async dissolution',
  );
  const metaAfterInitiated = JSON.parse(store.tablesRow().partition_transition_metadata);
  t.equal(
    metaAfterInitiated.participants[SOURCE_KEY].status,
    SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
    'healthy async INITIATED does not write spurious DISSOLUTION_FAILED to tables',
  );

  // 3. Burst of services status='removing' CDC updates (3 per replica = 9 updates).
  for (let tick = 0; tick < 3; tick += 1) {
    for (const member of members) {
      ownerNode.emit(TABLES.SERVICES, CDC_OPERATION.UPDATE, {
        service_id: member.replicaId,
        replica_id: member.replicaId,
        partition_id: SOURCE_ID,
        node_id: member.nodeId,
        service_type: SERVICE_TYPE.PARTITION,
        status: ReplicaStatus.REMOVING,
      });
    }
    await flushTurns();
  }
  t.equal(deliveries.length, 3,
    'zero redundant MEMBER_ROW_CHANGED re-drives while services row is partition/removing');

  // 4. Replicas finish async removal: partition_cleanup on r1, DELETE on r2/r3.
  for (const member of members) {
    replicaReplyStatus.set(member.replicaId, ReplicaOperationResponseStatus.COMPLETED);
  }
  ownerNode.emit(TABLES.SERVICES, CDC_OPERATION.UPDATE, {
    service_id: 'r1',
    replica_id: 'r1',
    partition_id: SOURCE_ID,
    node_id: 'node-1',
    service_type: SERVICE_TYPE.PARTITION_CLEANUP,
    status: 'cleanup_owned',
  });
  ownerNode.emit(TABLES.SERVICES, CDC_OPERATION.DELETE, {
    service_id: 'r2',
    replica_id: 'r2',
    partition_id: SOURCE_ID,
    node_id: 'node-2',
    service_type: SERVICE_TYPE.PARTITION,
    status: ReplicaStatus.REMOVING,
  });
  ownerNode.emit(TABLES.SERVICES, CDC_OPERATION.DELETE, {
    service_id: 'r3',
    replica_id: 'r3',
    partition_id: SOURCE_ID,
    node_id: 'node-3',
    service_type: SERVICE_TYPE.PARTITION,
    status: ReplicaStatus.REMOVING,
  });
  await flushTurns(80);
  t.same(completedWorkflows, [WORKFLOW_ID],
    'partition_cleanup and DELETE events drove dissolution to SPLIT_COMPLETED');
  t.equal(store.tablesRow().partition_transition_state, null,
    'tables transition state cleared to null');
  t.equal(store.partitionRow(SOURCE_ID), null,
    'source partition descriptor deleted');

  // 5. CDC lag after terminal clear: bystanders still hold the stale retiring row
  //    in their local views when node-0's lease expires and they attempt fresh claim.
  const staleExpiredRow = {
    ...initialRow,
    partition_transition_metadata: JSON.stringify({
      ...JSON.parse(initialRow.partition_transition_metadata),
      workflowLeaseExpiresAt: NOW - 1,
    }),
  };
  for (const bystander of bystanders) {
    bystander.resetCounters();
    bystander.view.freeze(staleExpiredRow);
    bystander.emit(TABLES.TABLES, CDC_OPERATION.UPDATE, staleExpiredRow);
  }
  await flushTurns(80);

  for (const bystander of bystanders) {
    t.ok(bystander.getClaimCalls() <= 1,
      `${bystander.nodeId} issued at most 1 claim against cleared record ` +
      `(${bystander.getClaimCalls()}), zero duplicate re-claims`);
  }
  t.same(
    allLogsOf(allNodes, 'warn', /Workflow record change refused/u),
    [],
    'zero false-alarm Workflow record change refused WARNs across all 7 nodes',
  );
  t.same(
    allLogsOf(allNodes, 'warn', /ownership claim refused with no live foreign lease/u),
    [],
    'zero spurious ownership claim refused with no live foreign lease WARNs',
  );
  t.same(
    allLogsOf(allNodes, 'error', /./u),
    [],
    'zero level-50 ERROR logs across all 7 nodes during healthy lifecycle',
  );

  for (const node of allNodes) node.owner.shutdown();
});

function openSplitFixtureStore() {
  return openRecordStore({
    partitions: [
      {partition_id: SOURCE_ID, partition_version: 1},
      {partition_id: CHILD_LEFT, partition_version: 2},
      {partition_id: CHILD_RIGHT, partition_version: 2},
    ],
  });
}

test('B2 healthy async IN_PROGRESS logs debug/info while genuine transport ' +
  'failure logs error and records DISSOLUTION_FAILED', async (t) => {
  const store = openSplitFixtureStore();
  const clock = {now: NOW};
  const members = [{replicaId: 'r1', nodeId: 'node-1'}];

  // Part A: aborted split child teardown with INITIATED -> debug log, zero warn/error.
  const abortNode = createClusterNode(store, 'node-abort', clock, {
    members,
    deliverReplicaRemoval: async () => ({
      status: ReplicaOperationResponseStatus.INITIATED,
      replicaId: 'r1',
      nodeId: 'node-1',
    }),
  });
  seedSplitRow(store, {
    ownerId: abortNode.owner.workflowOwnerId,
    status: PARTITION_TRANSITION_STATE.FAILED,
    sourceStatus: SPLIT_ACK_STATUS.SNAPSHOT_FAILED,
    extraMetadata: {
      splitDescriptorCleanup: {
        tableId: TABLE_ID,
        workflowAttempt: 1,
        decisionFence: 3,
        pendingChildren: [CHILD_LEFT],
        pendingSiblings: [],
        receipts: [],
      },
    },
  });
  const abortedLive = abortNode.owner.resolveWorkflowState(WORKFLOW_ID);
  await abortNode.owner.teardownAbortedSplitChild(WORKFLOW_ID, abortedLive, CHILD_LEFT);
  await flushTurns();
  t.same(
    abortNode.log.lines.filter((line) =>
      line.message === MANAGED_SPLIT_LOG_MSG.CHILD_TEARDOWN_FAILED &&
      (line.level === 'warn' || line.level === 'error')),
    [],
    'aborted child async IN_PROGRESS logs zero warn/error for CHILD_TEARDOWN_FAILED',
  );
  t.equal(
    abortNode.debugLogs.some((line) =>
      line.message === MANAGED_SPLIT_LOG_MSG.CHILD_TEARDOWN_FAILED &&
      line.fields?.asyncRemovalInProgress === true),
    true,
    'aborted child async IN_PROGRESS is recorded at debug level',
  );
  abortNode.owner.shutdown();

  // Part B: genuine transport failure during source dissolution logs ERROR and
  // persists DISSOLUTION_FAILED.
  const failStore = openRecordStore({
    partitions: [
      {partition_id: SOURCE_ID, partition_version: 1},
      {partition_id: CHILD_LEFT, partition_version: 2},
      {partition_id: CHILD_RIGHT, partition_version: 2},
    ],
  });
  const failNode = createClusterNode(failStore, 'node-fail', clock, {
    members,
    deliverReplicaRemoval: async () => null,
  });
  seedSplitRow(failStore, {ownerId: failNode.owner.workflowOwnerId});
  failNode.owner.resolveWorkflowState(WORKFLOW_ID);
  await failNode.owner.finalizeSplitDissolutionIfReady(WORKFLOW_ID);
  await flushTurns();
  t.equal(
    failNode.log.lines.some((line) =>
      line.level === 'error' &&
      line.message === MANAGED_SPLIT_LOG_MSG.DISSOLUTION_FAILED),
    true,
    'genuine transport failure logs level-50 ERROR',
  );
  t.equal(
    JSON.parse(failStore.tablesRow().partition_transition_metadata)
      .participants[SOURCE_KEY].status,
    SPLIT_ACK_STATUS.DISSOLUTION_FAILED,
    'genuine transport failure persists DISSOLUTION_FAILED',
  );
  failNode.owner.shutdown();
});

test('B3 Fix 2D: SPLIT_CUTOVER_ACTIVE with pending mirrorCustodyGrants or ' +
  'stale local projection arms bounded deferred re-check and completes ' +
  'without 60s stall', async (t) => {
  const store = openSplitFixtureStore();
  const clock = {now: NOW};
  const members = [{replicaId: 'r1', nodeId: 'node-1'}];
  const completedWorkflows = [];

  const ownerNode = createClusterNode(store, 'node-0', clock, {
    members,
    deliverReplicaRemoval: async ({nodeId, message}) => ({
      status: ReplicaOperationResponseStatus.COMPLETED,
      replicaId: message.replicaId,
      nodeId,
    }),
    onSplitCompleted: (event) => completedWorkflows.push(event.workflowId),
  });

  // Start with a pending source mirror custody grant AND stale CUTOVER_COMPLETED.
  const grantRow = seedSplitRow(store, {
    ownerId: ownerNode.owner.workflowOwnerId,
    sourceStatus: SPLIT_ACK_STATUS.CUTOVER_COMPLETED,
    mirrorCustodyGrants: [{
      grantId: 'grant-1',
      workflowId: WORKFLOW_ID,
      partitionId: SOURCE_ID,
    }],
    generation: 2,
  });
  ownerNode.view.freeze(grantRow);
  ownerNode.owner.resolveWorkflowState(WORKFLOW_ID);

  // Pass 1: transient authoritative read unavailability arms bounded re-check.
  const realAuthRead = ownerNode.owner.readAuthoritativeWorkflowRecord;
  ownerNode.owner.readAuthoritativeWorkflowRecord = async () => {
    throw new Error('transient tables leader hiccup');
  };
  const unavailableResult =
    await ownerNode.owner.finalizeSplitDissolutionIfReady(WORKFLOW_ID);
  t.equal(unavailableResult, false,
    'returns false when authoritative record is temporarily unavailable');
  t.equal(ownerNode.scheduler.pending().length, 1,
    'armed bounded deferred re-check on transient authoritative unavailability');
  t.equal(ownerNode.scheduler.pending()[0].delayMs, 250,
    'first deferred re-check delay is 250ms (never 60s lease stall)');

  // Pass 2: authoritative read recovers, sees pending mirrorCustodyGrants -> keeps re-checking.
  ownerNode.owner.readAuthoritativeWorkflowRecord = realAuthRead;
  ownerNode.scheduler.fireNext();
  await flushTurns();
  t.same(completedWorkflows, [], 'does not dissolve while mirrorCustodyGrants is non-empty');
  t.equal(ownerNode.scheduler.pending().length, 1,
    're-armed bounded deferred re-check while grants are still pending');
  t.equal(ownerNode.scheduler.pending()[0].delayMs, 500,
    'second deferred re-check backs off cleanly to 500ms');

  // Durable record releases grants and lands CLEANUP_COMPLETED WITHOUT any CDC
  // notification to ownerNode (local view stays frozen on the stale row!).
  seedSplitRow(store, {
    ownerId: ownerNode.owner.workflowOwnerId,
    sourceStatus: SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
    mirrorCustodyGrants: [],
    generation: 3,
  });

  // Pass 3: deferred re-check fires, refreshes owned projection from durable
  // record, dissolves source, and reaches terminal SPLIT_COMPLETED!
  ownerNode.scheduler.fireNext();
  await flushTurns(80);
  t.same(completedWorkflows, [WORKFLOW_ID],
    'deferred re-check refreshed stale projection and completed split without CDC wake');
  t.equal(store.tablesRow().partition_transition_state, null,
    'tables transition state cleared after deferred re-check completion');
  t.same(ownerNode.scheduler.pending(), [],
    'deferred re-check timer cleaned up once dissolution proceeded');

  // Verify abandon() clears any pending deferred check timers cleanly.
  ownerNode.owner.groupRetirementRedrive.scheduleDeferredCheck(
    'wf-abandoned', () => {}, {delaysMs: [250], attempt: 1});
  t.equal(ownerNode.scheduler.pending().length, 1, 'setup: deferred check timer armed');
  ownerNode.owner.groupRetirementRedrive.abandon('wf-abandoned');
  t.same(ownerNode.scheduler.pending(), [], 'abandon() clears deferred check timers');

  ownerNode.owner.shutdown();
});
