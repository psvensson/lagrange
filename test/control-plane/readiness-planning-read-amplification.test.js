import {test} from '../../src/test-helpers/tap.js';
import {
  createActiveNode,
  createCache,
  createMessageGroupService,
  createPublicationService,
} from './control-plane-readiness-service-test-support.js';
import {
  CONTROL_PLANE_PUBLICATION_MODE,
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../src/control-plane/control-plane-readiness-constants.js';
import {
  MEMBERSHIP_PUBLICATION_PLANNING_SOURCE,
} from '../../src/control-plane/control-plane-readiness-service.js';
import {
  MembershipPublicationCoordinator,
} from '../../src/control-plane/membership-publication-coordinator.js';
import {
  MEMBERSHIP_PUBLICATION_KIND,
  MEMBERSHIP_PUBLICATION_STATUS,
} from '../../src/control-plane/membership-publication-row-contract.js';
import {
  SystemTableCache,
  CDC_OPERATIONS,
} from '../../src/cache/system-table-cache.js';

import {
  readSharedNodeRows,
} from '../../src/control-plane/readiness-planning-formation-source.js';
import {
  COLUMN,
  SERVICE_STATUS,
  STATE,
  TABLES,
} from '../../src/constants/index.js';

import {createReadinessServiceForTest} from '../helpers/readiness-service-fixture.js';
const READ_AMPLIFICATION_NOW_MS = 620000;
const NODE_COUNT = 3;

function createCountingService() {
  const nodeIds = Array.from(
    {length: NODE_COUNT},
    (_, index) => `node-${index}`,
  );
  const cache = createCache({
    nodes: nodeIds.map((id) => createActiveNode(id)),
    services: [createMessageGroupService(nodeIds[0])],
  });
  const counters = {getAllNodeReads: 0, nodeRowVisits: 0};
  const originalGetAll = cache.getAll.bind(cache);
  cache.getAll = (tableName) => {
    const rows = originalGetAll(tableName);
    if (tableName !== TABLES.NODES) return rows;
    counters.getAllNodeReads += 1;
    return new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/u.test(key)) counters.nodeRowVisits++;
        return Reflect.get(target, key, receiver);
      },
    });
  };
  const service = createReadinessServiceForTest({
    nodeId: nodeIds[0],
    systemTableCache: cache,
    cdcGroupPropagationService: createPublicationService({
      currentMode: CONTROL_PLANE_PUBLICATION_MODE.GROUPED,
      reasonCode: null,
      enteredAt: '2026-03-04T00:00:00.000Z',
      recentTransitions: [],
    }),
    now: () => READ_AMPLIFICATION_NOW_MS,
  });
  return {service, cache, counters, nodeIds};
}

test('planning reads share one frozen node-row view instead of strict ' +
  'copies', async (t) => {
  const {service, cache} = createCountingService();
  const shared = cache.getAll(TABLES.NODES);
  const rows = readSharedNodeRows(service);
  t.equal(rows.length, NODE_COUNT, 'every cached node row is served');
  t.equal(rows[0], shared[0],
    'the planning read serves the cache’s own shared rows by reference ' +
      'instead of strict-copying the table per call (the production cache ' +
      'deep-freezes these rows via readView; the test stub does not)');
  t.end();
});

test('one planning enqueue performs one node-table read and the consumed ' +
  'bootstrap never rescans', async (t) => {
  const {service, cache, counters, nodeIds} = createCountingService();
  const owner = service.readinessPlanningSnapshotOwner;
  t.ok(owner, 'the readiness planning snapshot owner is installed');

  counters.getAllNodeReads = 0;
  counters.nodeRowVisits = 0;
  owner.enqueueOwnerKeys('read-amplification-regression');
  t.equal(counters.getAllNodeReads, 1,
    'one enqueue reads the node table exactly once for the owner list and ' +
      'both formation keys');

  t.equal(counters.nodeRowVisits, NODE_COUNT,
    'a global enqueue visits each node row once even when no node is joining');

  owner.initialBootstrapConsumed = true;
  counters.getAllNodeReads = 0;
  t.equal(owner.canConsumeInitialBootstrap(nodeIds[0]), false,
    'a consumed bootstrap answers false');
  t.equal(counters.getAllNodeReads, 0,
    'a consumed bootstrap short-circuits before any node-table scan');

  counters.getAllNodeReads = 0;
  cache.applySystemTableChange(TABLES.NODES, 'UPDATE', {
    [COLUMN.NODE_ID]: nodeIds[1],
    status: 'active',
    revision: 2,
  });
  service.getNodeReadinessSync(nodeIds[1]);
  t.ok(counters.getAllNodeReads <= 3,
    'one cache change plus one readiness read stay within three node-table ' +
      `reads (observed ${counters.getAllNodeReads})`);
  t.end();
});

test('getAllNodeReadinessSync reuses warm owner snapshots and memoizes ' +
  'DIRECT_PUBLICATION_ROW across readinessSnapshotGeneration advances',
async (t) => {
  const {service, cache, nodeIds} = createCountingService();
  t.teardown(() => service.shutdown());
  const owner = service.readinessPlanningSnapshotOwner;
  let buildCount = 0;
  const origBuild = service.buildNodeReadinessSyncCurrent;
  service.buildNodeReadinessSyncCurrent = function(...args) {
    buildCount += 1;
    return origBuild.apply(this, args);
  };

  // Cold DIRECT_PUBLICATION_ROW builds each node once, then repeated calls
  // (including across readinessSnapshotGeneration increments) reuse the memo.
  const firstBulk = service.getAllNodeReadinessSync({
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  });
  t.equal(firstBulk.length, NODE_COUNT, 'cold bulk read returns all nodes');
  t.equal(buildCount, NODE_COUNT, 'cold bulk read builds each node once');

  buildCount = 0;
  service.readinessSnapshotGeneration += 1;
  service.getAllNodeReadinessSync({
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  });
  t.equal(
    buildCount,
    0,
    'repeated DIRECT_PUBLICATION_ROW bulk read after readinessSnapshotGeneration advance builds 0 times',
  );

  // Semantic node row change invalidates memo for the changed node.
  cache.applySystemTableChange(TABLES.NODES, 'UPDATE', {
    [COLUMN.NODE_ID]: nodeIds[0],
    status: 'active',
    revision: 9,
  });
  service.getAllNodeReadinessSync({
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  });
  t.equal(
    buildCount,
    1,
    'single node row update invalidates only the affected node in direct-publication memo',
  );

  // Warm owner_answer completed snapshots satisfy same-mode owner_answer reads
  // with 0 builds without cross-serving DIRECT_PUBLICATION_ROW.
  for (const nodeId of nodeIds) {
    owner.reconcile(nodeId, {options: {}});
  }
  await owner.queue.awaitCurrentWorkIdle();
  service.directPublicationReadinessMemoByNodeId?.clear();
  service.lastReadinessSnapshotByNodeId?.clear();
  buildCount = 0;
  const warmOwnerBulk = service.getAllNodeReadinessSync({});
  t.equal(warmOwnerBulk.length, NODE_COUNT, 'warm owner_answer bulk read returns all nodes');
  t.equal(
    buildCount,
    0,
    'warm owner snapshots satisfy same-mode owner_answer bulk read with 0 builds',
  );
  t.end();
});

function createLiveGuardClusterFixture(t, options = {}) {
  const nowMs = 1_700_000_000_000;
  const nodeIds = options.nodeIds || ['node-1', 'node-2', 'node-3'];
  const cache = new SystemTableCache();
  for (const nodeId of nodeIds) {
    cache.applySystemTableChange(TABLES.NODES, CDC_OPERATIONS.UPSERT, {
      [COLUMN.NODE_ID]: nodeId,
      node_address: `ws://${nodeId}:9000`,
      [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
      [COLUMN.CONNECTION_STATE]: STATE.READY,
      [COLUMN.LAST_HEARTBEAT]: nowMs,
      [COLUMN.READY_LEASE_EXPIRES_AT]: nowMs + 60_000,
      [COLUMN.STORAGE_BUDGET_BYTES]: 20_000_000,
    });
    cache.applySystemTableChange(
      TABLES.SERVICES,
      CDC_OPERATIONS.UPSERT,
      createMessageGroupService(nodeId),
    );
  }
  cache.applySystemTableChange(
    TABLES.CONTROL_PLANE_PUBLICATIONS,
    CDC_OPERATIONS.UPSERT,
    {
      publication_id: 'pub-epoch-1',
      publication_epoch: 1,
      status: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
      published_active_node_ids: JSON.stringify(nodeIds),
      required_ack_node_ids: JSON.stringify(nodeIds),
      acknowledged_node_ids: JSON.stringify(nodeIds),
      priority_partition_summary: JSON.stringify({satisfied: true}),
      created_at: nowMs,
      updated_at: nowMs,
    },
  );
  const readiness = createReadinessServiceForTest({
    nodeId: nodeIds[0],
    systemTableCache: cache,
    cdcGroupPropagationService: createPublicationService({
      currentMode: CONTROL_PLANE_PUBLICATION_MODE.GROUPED,
      reasonCode: null,
      enteredAt: '2026-03-04T00:00:00.000Z',
      recentTransitions: [],
    }),
    messageRouter: {
      getConnectionState: () => 'connected',
      getConnectedNodes: () => new Set(nodeIds),
    },
    ...(options.readinessPlanningScheduleDrainFn ?
      {readinessPlanningScheduleDrainFn: options.readinessPlanningScheduleDrainFn} :
      {}),
    ...(options.nodeLifecycleStateMachine ?
      {nodeLifecycleStateMachine: options.nodeLifecycleStateMachine} :
      {}),
    ...(options.storageAccountingService ?
      {storageAccountingService: options.storageAccountingService} :
      {}),
    now: () => nowMs,
  });
  const coordinator = new MembershipPublicationCoordinator({
    nodeId: nodeIds[0],
    systemTableCache: cache,
    controlPlaneReadinessService: readiness,
    now: () => nowMs,
  });
  readiness.syncOwnerDependencies({membershipPublicationService: coordinator});
  t.teardown(() => {
    coordinator.stopOwnerMembershipDriver?.();
    readiness.shutdown();
  });
  return {nowMs, nodeIds, cache, readiness, coordinator};
}

test('Finding 1: DIRECT_PUBLICATION_ROW and owner_answer snapshots never ' +
  'cross-serve in either direction when priorityControlPlaneRecovery differs',
async (t) => {
  const {nodeIds, readiness, coordinator} = createLiveGuardClusterFixture(t, {
    nodeIds: ['node-1', 'node-2'],
    readinessPlanningScheduleDrainFn: () => null,
  });
  const owner = readiness.readinessPlanningSnapshotOwner;
  // Owner-answer path reports active priority recovery while the direct
  // CONTROL_PLANE_PUBLICATIONS row reports PUBLISHED + satisfied: true.
  coordinator.deriveClusterMembershipCandidateSync = () => ({
    publicationEpoch: 2,
    publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.OPEN,
    publishedActiveNodeIds: nodeIds,
    requiredAckNodeIds: nodeIds,
    acknowledgedNodeIds: [nodeIds[0]],
    priorityPartitionSummary: {satisfied: false},
    priorityRecoveryActive: true,
    publicationRecoveryGate: {
      state: 'priority_spread_pending',
      ready: false,
      active: true,
      publicationEpoch: 2,
      publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.OPEN,
      priorityPartitionSummary: {satisfied: false},
    },
  });

  // Direction A: reconciling ONLY DIRECT_PUBLICATION_ROW into the owner must
  // NEVER satisfy default owner_answer reads.
  const directOptions = {
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  };
  for (const nodeId of nodeIds) {
    owner.reconcile(nodeId, {options: directOptions});
  }
  for (const nodeId of nodeIds) {
    owner.reconcile(nodeId, {options: directOptions});
  }
  t.equal(
    owner.readReusableCompletedSnapshotSync(nodeIds[0], {}, 60_000),
    null,
    'Direction A: DIRECT_PUBLICATION_ROW completed snapshot is not reused for default owner_answer',
  );
  const ownerAnswerBulk = readiness.getAllNodeReadinessSync({});
  t.equal(
    ownerAnswerBulk.find((entry) => entry.nodeId === nodeIds[0])
      ?.priorityControlPlaneRecovery?.active,
    true,
    'Direction A: default owner_answer bulk read preserves active priority recovery',
  );

  // Direction B: warm persisted + completed owner_answer snapshots must NEVER
  // satisfy DIRECT_PUBLICATION_ROW reads. Clear the direct completed variant
  // and retained recovery map so only persisted + completed owner_answer exist.
  owner.completedSnapshotsByOwnerAndBuildKey.clear();
  owner.completedSnapshotsByOwnerKey.clear();
  for (const nodeId of nodeIds) {
    owner.reconcile(nodeId, {options: {}});
  }
  for (const nodeId of nodeIds) {
    owner.reconcile(nodeId, {options: {}});
  }
  readiness.lastActivePriorityRecoveryPlanningSnapshotByNodeId.clear();
  readiness.lastActivePriorityRecoveryPlanningSnapshotAtMsByNodeId.clear();
  t.ok(
    readiness.lastReadinessSnapshotByNodeId.get(nodeIds[0]),
    'owner_answer snapshot is persisted in lastReadinessSnapshotByNodeId',
  );
  t.equal(
    owner.readReusableCompletedSnapshotSync(nodeIds[0], directOptions, 60_000),
    null,
    'Direction B: owner_answer completed snapshot is not reused for DIRECT_PUBLICATION_ROW',
  );
  readiness.directPublicationReadinessMemoByNodeId?.clear();
  const directBulk = readiness.getAllNodeReadinessSync(directOptions);
  t.equal(
    directBulk.find((entry) => entry.nodeId === nodeIds[0])
      ?.priorityControlPlaneRecovery?.active,
    false,
    'Direction B: DIRECT_PUBLICATION_ROW bulk read reads direct row instead of persisted owner_answer',
  );
});

function createCapacityStubForTest(state, withSemanticIdentity) {
  const buildSnapshot = () => ({
    pressureState: state.pressureState,
    usedBytes: state.pressureState === 'hard' ? 19_500_000 : 1_000_000,
    budgetBytes: 20_000_000,
    utilizationPercent: state.pressureState === 'hard' ? 97.5 : 5,
  });
  return {
    getCapacitySnapshotForNode: async () => buildSnapshot(),
    getCapacitySnapshotForNodeSync: () => buildSnapshot(),
    ...(withSemanticIdentity ? {
      subscribeCapacitySemanticChanges: () => () => {},
      getCapacitySemanticIdentity: () => ({
        generation: state.capacityGen,
        semanticSignature: `cap:${state.pressureState}`,
      }),
    } : {}),
  };
}

function assertCapacityInvalidationOnDirectBulk(
  t,
  nodeIds,
  directOptions,
  withSemanticIdentity,
) {
  const state = {pressureState: 'normal', capacityGen: 1};
  const capFixture = createLiveGuardClusterFixture(t, {
    nodeIds,
    storageAccountingService: createCapacityStubForTest(
      state,
      withSemanticIdentity,
    ),
  });
  const beforeHard = capFixture.readiness.getAllNodeReadinessSync(directOptions);
  t.equal(
    beforeHard.find((entry) => entry.nodeId === 'node-1')?.capacity?.pressureState,
    'normal',
    `capacity starts normal (semantic=${withSemanticIdentity})`,
  );
  state.pressureState = 'hard';
  state.capacityGen = 2;
  const afterHard = capFixture.readiness.getAllNodeReadinessSync(directOptions);
  t.equal(
    afterHard.find((entry) => entry.nodeId === 'node-1')?.capacity?.pressureState,
    'hard',
    `capacity normal -> hard invalidates immediately (semantic=${withSemanticIdentity})`,
  );
}

test('Finding 2: directPublicationReadinessMemoByNodeId invalidates on live ' +
  'lifecycle, capacity, retained-recovery, and owner-dependency transitions',
async (t) => {
  // 2A: Lifecycle state ready -> failed + retained priority recovery + owner swap.
  let lifecycleState = 'ready';
  const {nowMs, nodeIds, readiness} = createLiveGuardClusterFixture(t, {
    nodeIds: ['node-1', 'node-2'],
    nodeLifecycleStateMachine: {getState: () => lifecycleState},
  });
  const directOptions = {
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  };
  const firstReady = readiness.getAllNodeReadinessSync(directOptions);
  const localBefore = firstReady.find((entry) => entry.nodeId === 'node-1');
  t.equal(localBefore?.lifecycleState, 'ready', 'initial local lifecycle is ready');
  t.equal(
    localBefore?.dimensions?.[CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE],
    true,
    'initial local node is repairEligible while lifecycle is ready',
  );

  lifecycleState = 'failed';
  const afterFail = readiness.getAllNodeReadinessSync(directOptions);
  const localAfter = afterFail.find((entry) => entry.nodeId === 'node-1');
  t.equal(localAfter?.lifecycleState, 'failed',
    'lifecycle ready -> failed invalidates directPublicationReadinessMemoByNodeId');
  t.equal(
    localAfter?.dimensions?.[CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE],
    false,
    'failed local node is immediately non-repairEligible without cache mutations',
  );

  // Newly stored retained active priority recovery snapshot invalidates memo.
  lifecycleState = 'ready';
  readiness.getAllNodeReadinessSync(directOptions);
  let rebuildsAfterRetained = 0;
  const origBuild = readiness.buildNodeReadinessSyncCurrent;
  readiness.buildNodeReadinessSyncCurrent = function(nodeId, opts) {
    if (nodeId === 'node-1') rebuildsAfterRetained += 1;
    return origBuild.call(this, nodeId, opts);
  };
  readiness.storeActivePriorityRecoveryPlanningSnapshot(
    'node-1',
    Object.freeze({
      nodeId: 'node-1',
      publicationEpoch: 2,
      publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
      priorityRecoveryActive: true,
      publicationRecoveryGate: Object.freeze({
        state: 'priority_spread_pending',
        ready: false,
        active: true,
        publicationEpoch: 2,
        publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
        priorityPartitionSummary: Object.freeze({satisfied: false}),
      }),
    }),
    nowMs,
  );
  const afterRetained = readiness.getAllNodeReadinessSync(directOptions);
  t.equal(
    rebuildsAfterRetained,
    1,
    'storing a retained priority recovery snapshot invalidates directPublicationReadinessMemoByNodeId',
  );
  t.equal(
    afterRetained.find((entry) => entry.nodeId === 'node-1')
      ?.priorityControlPlaneRecovery?.active,
    true,
    'retained priority recovery snapshot takes effect immediately on direct bulk read',
  );
  readiness.buildNodeReadinessSyncCurrent = origBuild;

  // Owner replacement clears directPublicationReadinessMemoByNodeId.
  t.ok(readiness.directPublicationReadinessMemoByNodeId.size > 0,
    'memo populated before dependency swap');
  readiness.syncOwnerDependencies({membershipPublicationService: null});
  t.equal(readiness.directPublicationReadinessMemoByNodeId.size, 0,
    'clearPlanningSourceDerivedMemos clears directPublicationReadinessMemoByNodeId');

  // 2B: Capacity transition normal -> hard with semantic capacity owner AND
  // without semantic capacity tracking (stub accounting must not memoize).
  assertCapacityInvalidationOnDirectBulk(t, nodeIds, directOptions, false);
  assertCapacityInvalidationOnDirectBulk(t, nodeIds, directOptions, true);
});

test('Finding 3: _clusterCandidateBaseSyncMemo invalidates on local lifecycle ' +
  'ready -> failed across publishers, respects saturation, and clears on stop',
async (t) => {
  let lifecycleState = 'ready';
  const {nowMs, readiness, coordinator} = createLiveGuardClusterFixture(t, {
    nodeIds: ['node-1', 'node-2', 'node-3'],
    nodeLifecycleStateMachine: {getState: () => lifecycleState},
  });

  const beforeFail = coordinator.deriveClusterMembershipCandidateSync({
    deferNestedPriorityRecoveryPlanning: true,
    publisherNodeId: 'node-1',
    nowMs,
  });
  t.ok(
    beforeFail.projectedServingNodeIds.includes('node-1'),
    'local node-1 is in projectedServingNodeIds while lifecycle is ready',
  );

  // Flip local nodeLifecycleStateMachine ready -> failed with zero cache writes,
  // then query with a DIFFERENT publisherNodeId ('node-2').
  lifecycleState = 'failed';
  const afterFail = coordinator.deriveClusterMembershipCandidateSync({
    deferNestedPriorityRecoveryPlanning: true,
    publisherNodeId: 'node-2',
    nowMs,
  });
  t.equal(
    afterFail.projectedServingNodeIds.includes('node-1'),
    false,
    'local lifecycle ready -> failed immediately drops node-1 from projectedServingNodeIds for another publisher',
  );
  t.equal(
    afterFail.publishedActiveNodeIds.includes('node-1'),
    false,
    'local lifecycle ready -> failed immediately drops node-1 from publishedActiveNodeIds for another publisher',
  );

  // Saturated token must bypass cluster candidate memoization.
  let readCalls = 0;
  const origRead = coordinator.readPublicationPlanningSnapshotSync;
  coordinator.readPublicationPlanningSnapshotSync = function(...args) {
    readCalls += 1;
    return origRead.apply(this, args);
  };
  readiness.readinessPlanningSnapshotOwner.generationSaturated = true;
  coordinator.deriveClusterMembershipCandidateSync({
    deferNestedPriorityRecoveryPlanning: true,
    publisherNodeId: 'node-2',
    nowMs,
  });
  t.equal(readCalls, 1, 'saturated planning token bypasses cluster candidate memo');

  // stopOwnerMembershipDriver clears both cluster candidate memos.
  t.ok(coordinator._clusterCandidateBaseSyncMemo, 'base memo populated before stop');
  coordinator.stopOwnerMembershipDriver();
  t.equal(
    coordinator._clusterCandidateBaseSyncMemo,
    null,
    'stopOwnerMembershipDriver clears _clusterCandidateBaseSyncMemo',
  );
  t.equal(
    coordinator._clusterCandidateSyncMemoByPublisher.size,
    0,
    'stopOwnerMembershipDriver clears _clusterCandidateSyncMemoByPublisher',
  );
});

test('Finding 4: active priority recovery direct-row bulk reads do not self-poison ' +
  'direct memo or _clusterCandidateBaseSyncMemo across 7 publishers', async (t) => {
  const nodeIds = ['node-1', 'node-2', 'node-3', 'node-4', 'node-5', 'node-6', 'node-7'];
  const {nowMs, cache, readiness, coordinator} = createLiveGuardClusterFixture(t, {
    nodeIds,
    readinessPlanningScheduleDrainFn: () => null,
  });
  cache.applySystemTableChange(
    TABLES.CONTROL_PLANE_PUBLICATIONS,
    CDC_OPERATIONS.UPSERT,
    {
      publication_id: 'pub-epoch-2-active',
      publication_kind: MEMBERSHIP_PUBLICATION_KIND,
      publication_epoch: 2,
      status: MEMBERSHIP_PUBLICATION_STATUS.ACK_PENDING,
      published_active_node_ids: JSON.stringify(nodeIds.slice(0, 3)),
      required_ack_node_ids: JSON.stringify(nodeIds),
      acknowledged_node_ids: JSON.stringify([nodeIds[0]]),
      priority_partition_summary: JSON.stringify({satisfied: false}),
      created_at: nowMs,
      updated_at: nowMs,
    },
  );
  readiness.lastActivePriorityRecoveryPlanningSnapshotByNodeId.clear();
  readiness.lastActivePriorityRecoveryPlanningSnapshotAtMsByNodeId.clear();
  readiness.directPublicationReadinessMemoByNodeId?.clear();
  coordinator.clearClusterCandidateSyncMemos();

  const directOptions = {
    membershipPublicationPlanningSource:
      MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
  };
  let buildCalls = 0;
  const origBuild = readiness.buildNodeReadinessSyncCurrent;
  readiness.buildNodeReadinessSyncCurrent = function(...args) {
    buildCalls += 1;
    return origBuild.apply(this, args);
  };

  // Cold direct bulk read during active priority recovery builds each node once
  // and MUST NOT write back to owner_answer retention storage.
  readiness.getAllNodeReadinessSync(directOptions);
  t.equal(buildCalls, nodeIds.length, 'cold direct bulk read builds each node once');
  t.equal(
    readiness.lastActivePriorityRecoveryPlanningSnapshotByNodeId.size,
    0,
    'DIRECT_PUBLICATION_ROW read never mutates lastActivePriorityRecoveryPlanningSnapshotByNodeId',
  );

  // Second direct bulk read reuses directPublicationReadinessMemoByNodeId with 0 builds.
  buildCalls = 0;
  readiness.getAllNodeReadinessSync(directOptions);
  t.equal(
    buildCalls,
    0,
    'repeated DIRECT_PUBLICATION_ROW bulk read during active priority recovery builds 0 times',
  );

  // Cluster candidate sync derivation populates _clusterCandidateBaseSyncMemo on
  // publisher 1 and reuses it across publishers 2..7 even while owner_answer stores
  // active priority recovery snapshots for earlier nodes.
  let snapshotReadCalls = 0;
  const origReadSnap = coordinator.readPublicationPlanningSnapshotSync;
  coordinator.readPublicationPlanningSnapshotSync = function(...args) {
    snapshotReadCalls += 1;
    return origReadSnap.apply(this, args);
  };
  const firstCandidate = coordinator.deriveClusterMembershipCandidateSync({
    deferNestedPriorityRecoveryPlanning: true,
    publisherNodeId: nodeIds[0],
    nowMs,
  });
  t.equal(snapshotReadCalls, 1, 'first publisher derives base candidate once');
  t.ok(
    coordinator._clusterCandidateBaseSyncMemo,
    '_clusterCandidateBaseSyncMemo is populated during active priority recovery',
  );

  // Storing content-equal active snapshots preserves reference identity; storing
  // fresh active snapshots during active direct publication does not invalidate base memo.
  const activeSnapA = Object.freeze({
    nodeId: nodeIds[0],
    publicationEpoch: 2,
    publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.ACK_PENDING,
    priorityRecoveryActive: true,
    publicationRecoveryGate: Object.freeze({
      state: 'ack_pending',
      ready: false,
      active: true,
      publicationEpoch: 2,
      publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.ACK_PENDING,
    }),
  });
  const activeSnapB = Object.freeze({
    nodeId: nodeIds[0],
    publicationEpoch: 2,
    publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.ACK_PENDING,
    priorityRecoveryActive: true,
    publicationRecoveryGate: Object.freeze({
      state: 'ack_pending',
      ready: false,
      active: true,
      publicationEpoch: 2,
      publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.ACK_PENDING,
    }),
  });
  readiness.storeActivePriorityRecoveryPlanningSnapshot(nodeIds[0], activeSnapA, nowMs);
  readiness.storeActivePriorityRecoveryPlanningSnapshot(nodeIds[0], activeSnapB, nowMs + 50);
  t.equal(
    readiness.getActivePriorityRecoveryPlanningSnapshot(nodeIds[0], nowMs + 50),
    activeSnapA,
    'content-equal active priority recovery store preserves frozen object identity',
  );
  readiness.storeActivePriorityRecoveryPlanningSnapshot(nodeIds[0], firstCandidate, nowMs + 60);

  snapshotReadCalls = 0;
  buildCalls = 0;
  for (let index = 1; index < nodeIds.length; index += 1) {
    const candidate = coordinator.deriveClusterMembershipCandidateSync({
      deferNestedPriorityRecoveryPlanning: true,
      publisherNodeId: nodeIds[index],
      nowMs: nowMs + 60,
    });
    t.equal(
      candidate.publisherNodeId,
      nodeIds[index],
      `projected candidate carries publisherNodeId=${nodeIds[index]}`,
    );
  }
  t.equal(
    snapshotReadCalls,
    0,
    'publishers 2..7 reuse _clusterCandidateBaseSyncMemo with 0 snapshot rebuilds',
  );
  t.equal(
    buildCalls,
    0,
    'publishers 2..7 perform 0 nested direct-publication readiness rebuilds',
  );

  // NB2: transitioning the direct publication row from active recovery to settled PUBLISHED
  // must immediately invalidate directPublicationReadinessMemoByNodeId and pick up a stored
  // active higher-epoch retained snapshot.
  const settledRow = {
    publication_id: 'pub-2',
    publication_kind: MEMBERSHIP_PUBLICATION_KIND,
    publication_epoch: 2,
    status: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
    published_active_node_ids: JSON.stringify(nodeIds),
    required_ack_node_ids: JSON.stringify(nodeIds),
    acknowledged_node_ids: JSON.stringify(nodeIds),
    source_topology_epoch: 2,
    source_snapshot_version: 2,
    priority_partition_summary: JSON.stringify({satisfied: true, degradedPartitionCount: 0}),
  };
  const retainedEpoch3 = Object.freeze({
    nodeId: nodeIds[0],
    publicationEpoch: 3,
    publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.ACK_PENDING,
    priorityRecoveryActive: true,
    publicationRecoveryGate: Object.freeze({
      state: 'ack_pending',
      ready: false,
      active: true,
      publicationEpoch: 3,
      publicationStatus: MEMBERSHIP_PUBLICATION_STATUS.ACK_PENDING,
    }),
  });
  readiness.storeActivePriorityRecoveryPlanningSnapshot(nodeIds[0], retainedEpoch3, nowMs + 70);
  cache.applySystemTableChange(TABLES.CONTROL_PLANE_PUBLICATIONS, 'UPDATE', settledRow);
  const postSettle = readiness.getAllNodeReadinessSync({
    membershipPublicationPlanningSource: MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
    nowMs: nowMs + 70,
  });
  const postSettleNode0 = postSettle.find((snap) => snap.nodeId === nodeIds[0]);
  t.equal(
    postSettleNode0?.priorityControlPlaneRecovery?.active,
    true,
    'settled direct row immediately picks up active higher-epoch retained recovery snapshot',
  );

  // B2: DIRECT_PUBLICATION_ROW read on a PUBLISHED spread-pending row must never poison
  // planningAnswerMemoByInputSnapshot so a subsequent owner_answer read skips retention.
  readiness.lastActivePriorityRecoveryPlanningSnapshotByNodeId.clear();
  readiness.lastActivePriorityRecoveryPlanningSnapshotAtMsByNodeId.clear();
  const spreadPendingPublishedRow = {
    publication_id: 'pub-4',
    publication_kind: MEMBERSHIP_PUBLICATION_KIND,
    publication_epoch: 4,
    status: MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED,
    published_active_node_ids: JSON.stringify(nodeIds),
    required_ack_node_ids: JSON.stringify(nodeIds),
    acknowledged_node_ids: JSON.stringify(nodeIds),
    source_topology_epoch: 4,
    source_snapshot_version: 4,
    priority_partition_summary: JSON.stringify({satisfied: false, degradedPartitionCount: 2}),
  };
  cache.applySystemTableChange(
    TABLES.CONTROL_PLANE_PUBLICATIONS, 'INSERT', spreadPendingPublishedRow,
  );
  const diag = readiness.getMembershipPublicationDiagnosticsSync(nodeIds[0], nowMs + 80);
  readiness.buildDirectMembershipPublicationPlanningAnswer(nodeIds[0], nowMs + 80, diag);
  t.equal(
    readiness.lastActivePriorityRecoveryPlanningSnapshotByNodeId.size,
    0,
    'DIRECT_PUBLICATION_ROW does not populate retained recovery map',
  );
  const directSnap = readiness.buildMembershipPublicationPlanningSnapshot({
    nodeId: nodeIds[0],
    observedAt: nowMs + 80,
    membershipPublication: diag,
  });
  readiness.resolvePriorityRecoveryPlanningAnswer(nodeIds[0], nowMs + 80, directSnap);
  t.equal(
    readiness.lastActivePriorityRecoveryPlanningSnapshotByNodeId.has(nodeIds[0]),
    true,
    'default resolvePriorityRecoveryPlanningAnswer still persists retention after direct read',
  );
});

test('Finding 5: refresh=false sync readiness collapses decisionDimension variants ' +
  'into one canonical build while preserving refresh=true and planningSource isolation',
async (t) => {
  const scheduled = [];
  const {readiness} = createLiveGuardClusterFixture(t, {
    nodeIds: ['node-1', 'node-2'],
    readinessPlanningScheduleDrainFn: (callback) => scheduled.push(callback),
  });
  const owner = readiness.readinessPlanningSnapshotOwner;
  while (scheduled.length > 0) {
    scheduled.shift()();
    await Promise.resolve();
    await Promise.resolve();
  }
  let ownerBuildCalls = 0;
  const origBuild = readiness.buildNodeReadinessSyncCurrent;
  readiness.buildNodeReadinessSyncCurrent = function(nodeId, opts) {
    if (nodeId === 'node-2' && opts?.readinessPlanningOwnerBuild === true) {
      ownerBuildCalls += 1;
    }
    return origBuild.call(this, nodeId, opts);
  };

  owner.recordNodeLivenessChange({nodeId: 'node-2', previousProjection: {}, projection: {}});
  const dimensions = [
    CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
    CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
    CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE,
    CONTROL_PLANE_READINESS_DIMENSION.PLACEMENT_ELIGIBLE,
  ];
  for (const decisionDimension of dimensions) {
    readiness.getNodeReadinessSync('node-2', {decisionDimension});
  }
  while (scheduled.length > 0) {
    scheduled.shift()();
    await Promise.resolve();
    await Promise.resolve();
  }
  t.equal(
    ownerBuildCalls,
    1,
    'all refresh=false decisionDimensions share one canonical sync build per node',
  );
  t.equal(
    owner.buildOptionsByOwnerAndBuildKey.get('node-2').size,
    1,
    'only one build variant is registered for refresh=false across dimensions',
  );
  t.not(
    readiness.buildReadinessEvaluationKey('node-2', {
      allowAuthoritativeRefresh: true,
      decisionDimension: CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
    }),
    readiness.buildReadinessEvaluationKey('node-2', {
      allowAuthoritativeRefresh: true,
      decisionDimension: CONTROL_PLANE_READINESS_DIMENSION.REPAIR_ELIGIBLE,
    }),
    'allowAuthoritativeRefresh=true preserves distinct keys per decisionDimension',
  );
  t.not(
    readiness.buildReadinessEvaluationKey('node-2', {}),
    readiness.buildReadinessEvaluationKey('node-2', {
      membershipPublicationPlanningSource:
        MEMBERSHIP_PUBLICATION_PLANNING_SOURCE.DIRECT_PUBLICATION_ROW,
    }),
    'owner_answer and DIRECT_PUBLICATION_ROW keep distinct build keys',
  );
});

test('Finding 6: liveness source-evidence fast path reuses frozen evidence and ' +
  'invalidates on row, transport, mutable-row, or threshold-crossing transitions',
async (t) => {
  let connected = true;
  const nowRef = {ms: 1_700_000_000_000};
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.NODES, CDC_OPERATIONS.UPSERT, {
    [COLUMN.NODE_ID]: 'node-1',
    node_address: 'ws://node-1:9000',
    [COLUMN.STATUS]: SERVICE_STATUS.ACTIVE,
    [COLUMN.CONNECTION_STATE]: STATE.READY,
    [COLUMN.LAST_HEARTBEAT]: nowRef.ms,
    [COLUMN.READY_LEASE_EXPIRES_AT]: nowRef.ms + 10_000,
  });
  const readiness = createReadinessServiceForTest({
    nodeId: 'node-1',
    systemTableCache: cache,
    messageRouter: {
      getConnectionState: () => (connected ? 'connected' : 'disconnected'),
      getConnectedNodes: () => new Set(connected ? ['node-1'] : []),
    },
    now: () => nowRef.ms,
  });
  t.teardown(() => readiness.shutdown());

  const frozenRow = readiness.getNodeRow('node-1');
  t.equal(Object.isFrozen(frozenRow), true, 'shared cached node row is frozen');
  const firstEvidence = readiness.buildNodeLivenessSourceEvidence('node-1', frozenRow);
  const secondEvidence = readiness.buildNodeLivenessSourceEvidence('node-1', frozenRow);
  t.equal(
    secondEvidence,
    firstEvidence,
    'identical frozen row + transport + reporter reuses the frozen evidence object',
  );

  const firstProjection = readiness.projectNodeLivenessFromRow('node-1', frozenRow, nowRef.ms);
  const secondProjection = readiness.projectNodeLivenessFromRow('node-1', frozenRow, nowRef.ms + 100);
  t.equal(
    secondProjection,
    firstProjection,
    'repeated projection before nextSemanticChangeAtMs returns the cached projection',
  );

  // Crossing lease expiry threshold must reproject immediately.
  const expiredProjection = readiness.projectNodeLivenessFromRow(
    'node-1',
    frozenRow,
    nowRef.ms + 15_000,
  );
  t.not(
    expiredProjection,
    firstProjection,
    'crossing nextSemanticChangeAtMs bypasses fast path and reprojects immediately',
  );

  // Transport disconnect invalidates cached evidence immediately.
  connected = false;
  const disconnectedEvidence = readiness.buildNodeLivenessSourceEvidence('node-1', frozenRow);
  t.not(
    disconnectedEvidence,
    firstEvidence,
    'transport state change invalidates cached liveness evidence',
  );
  t.equal(disconnectedEvidence.transportConnected, false, 'disconnect is reflected');

  // Unfrozen mutable node rows must never hit the frozen evidence cache.
  const mutableRow = {...frozenRow};
  const mutEv1 = readiness.buildNodeLivenessSourceEvidence('node-1', mutableRow);
  mutableRow[COLUMN.LAST_HEARTBEAT] = nowRef.ms + 500;
  const mutEv2 = readiness.buildNodeLivenessSourceEvidence('node-1', mutableRow);
  t.not(mutEv2, mutEv1, 'mutable unfrozen node rows never reuse cached evidence');

  // B4: Proxy / primitive nodeRows never fire traps or enter the cache, cache is bounded,
  // and cache clears on replaceSystemTableCache / node change.
  const proxyTraps = [];
  const proxyRow = new Proxy(frozenRow, {
    isExtensible(target) {
      proxyTraps.push('isExtensible'); return Reflect.isExtensible(target);
    },
    get(target, prop, receiver) {
      proxyTraps.push(`get:${String(prop)}`);
      return Reflect.get(target, prop, receiver);
    },
  });
  readiness.buildNodeLivenessSourceEvidence('node-proxy', proxyRow);
  t.equal(
    proxyTraps.includes('isExtensible'),
    false,
    'resolveLivenessEvidenceCacheKey rejects Proxy nodeRow before Object.isFrozen',
  );
  t.equal(
    readiness.nodeLivenessSourceEvidenceCacheByNodeId?.has('node-proxy'),
    false,
    'Proxy nodeRow is never cached',
  );

  for (let index = 0; index < 320; index += 1) {
    readiness.buildNodeLivenessSourceEvidence(`ephemeral-${index}`, null);
  }
  t.ok(
    (readiness.nodeLivenessSourceEvidenceCacheByNodeId?.size ?? 0) <= 256,
    'nodeLivenessSourceEvidenceCacheByNodeId stays bounded at <= 256 entries (R13)',
  );

  const replacementCache = new SystemTableCache();
  readiness.syncOwnerDependencies({systemTableCache: replacementCache});
  t.equal(
    readiness.nodeLivenessSourceEvidenceCacheByNodeId?.has('ephemeral-319'),
    false,
    'replaceSystemTableCache evicts prior entries from nodeLivenessSourceEvidenceCacheByNodeId',
  );
  t.not(
    readiness.nodeLivenessSourceEvidenceCacheByNodeId?.get('node-1'),
    firstEvidence,
    'replaceSystemTableCache drops prior cached node-1 evidence',
  );
});
