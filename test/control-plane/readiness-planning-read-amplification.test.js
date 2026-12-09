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
