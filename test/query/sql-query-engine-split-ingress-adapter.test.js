/**
 * SQLQueryEngine — thin ingress adapter for split requests.
 *
 * Task 5.3: Proves SQLQueryEngine delegates split lifecycle to
 * ManagedSplitWorkflow and does not own split state.
 *
 * Uses ManagedSplitWorkflow as the canonical split lifecycle owner.
 * Requirements: 2, 3, 7, 8
 * Design: §3, Phase 3
 */

import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {test} from '../../src/test-helpers/tap.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  ManagedSplitTopologyAdapter,
} from '../../src/partition/managed-split-topology-adapter.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  CONTROL_PLANE_READINESS_DIMENSION,
} from '../../src/control-plane/control-plane-readiness-constants.js';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {createCommittedServeEligibilityOwner} from '../control-plane/serve-eligibility-test-support.js';
import {createCanonicalSystemCache} from
  '../test-helpers/canonical-system-metadata-seed.js';
const config = ConfigurationManager.getInstance();
config.initialize();

/**
 * Minimal mock system cache for split-related tests.
 * @param {Array} tables - Table metadata rows.
 * @param {Array} partitions - Partition metadata rows.
 * @param {Array} [services] - Service metadata rows.
 * @return {Object} Mock system cache.
 */
function createMockSystemCache(tables, partitions, services) {
  return createCanonicalSystemCache({
    tables,
    partitions,
    services: services || partitions.map((p) => ({
      service_id: p.partition_id,
      service_type: 'partition',
      partition_id: p.partition_id,
      node_id: 'test-node',
      raft_role: 'leader',
      address: `test-node/partition/${p.partition_id}`,
      status: 'active',
    })),
  });
}

// ---------------------------------------------------------------------------
// 1. Fail-closed: executeManagedSplit rejects when workflow owner lacks execute
// ---------------------------------------------------------------------------

test('executeManagedSplit fails closed when workflow owner lacks execute',
  async (t) => {
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      managedSplitWorkflow: {},
    });

    await t.rejects(
      engine.executeManagedSplit('users-p1'),
      /failed to start partition split/i,
      'must fail closed — no fallback when the canonical owner is invalid',
    );
  });

// ---------------------------------------------------------------------------
// 2. Pure delegation: executeManagedSplit forwards to workflow owner
// ---------------------------------------------------------------------------

test('executeManagedSplit delegates to ManagedSplitWorkflow.execute ' +
  'without owning split state', async (t) => {
  const systemTableWrites = [];
  const mockCDCService = {
    async updateSystemTableRow(tableName, key, fields) {
      systemTableWrites.push({tableName, key, fields});
      return {success: true, affectedRows: 1};
    },
    async insertSystemTableRow(tableName, row) {
      systemTableWrites.push({tableName, row});
      return {success: true};
    },
  };

  const workflowCalls = [];
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    cdcIntegrationService: mockCDCService,
    managedSplitWorkflow: {
      async execute(partitionId) {
        workflowCalls.push(partitionId);
        return {success: true, partitionId};
      },
    },
  });

  const result = await engine.executeManagedSplit('users-p1');

  t.equal(workflowCalls.length, 1, 'workflow owner must be called exactly once');
  t.same(workflowCalls, ['users-p1']);
  t.same(result, {success: true, partitionId: 'users-p1'});

  const splitStateWrites = systemTableWrites.filter((w) =>
    w.fields?.partition_transition_state !== undefined ||
    w.row?.partition_transition_state !== undefined,
  );
  t.equal(
    splitStateWrites.length,
    0,
    'SQLQueryEngine must not write partition_transition_state — ' +
    'uses ManagedSplitWorkflow as the canonical split lifecycle owner',
  );
});

// ---------------------------------------------------------------------------
// 3. No fallback: workflow owner errors propagate without alternate path
// ---------------------------------------------------------------------------

test('executeManagedSplit propagates workflow owner errors without fallback',
  async (t) => {
    const ownerError = new Error('workflow-owner-rejection');
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      managedSplitWorkflow: {
        async execute(_partitionId) {
          throw ownerError;
        },
      },
    });

    await t.rejects(
      engine.executeManagedSplit('users-p1'),
      /workflow-owner-rejection/,
      'must propagate the owner error — no alternate split path',
    );
  });

// ---------------------------------------------------------------------------
// 4. Callback injection: helpers are injected, not independent owners
// ---------------------------------------------------------------------------

/**
 * Create a single-partition users cache for split workflow tests.
 * @return {object}
 */
function createSingleUsersSplitCache() {
  return createMockSystemCache(
    [{
      table_id: 'tbl-users',
      table_name: 'users',
      partition_key: 'id',
      active_partition_version: 1,
      partition_transition_state: null,
      partition_transition_metadata: null,
    }],
    [{
      partition_id: 'users-p1',
      table_id: 'tbl-users',
      table_name: 'users',
      partition_key_start: null,
      partition_key_end: null,
      partition_version: 1,
      replica_count: 1,
      leader_node_id: 'node-a',
    }],
  );
}

test('split helper methods are injected into ManagedSplitWorkflow as ' +
  'callbacks, not independent state owners', (t) => {
  const cache = createSingleUsersSplitCache();

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    nodeId: 'node-a',
    systemCache: cache,
    messageRouter: {deliver: async () => (buildDeliveryEnvelope({acknowledged: true}))},
    partitionSplitMergeManager: {
      async splitPartition() {
        return {
          medianKey: 'm',
          leftPartition: {
            partitionId: 'users-p-left',
            keyRange: {start: null, end: 'm'},
          },
          rightPartition: {
            partitionId: 'users-p-right',
            keyRange: {start: 'm', end: null},
          },
        };
      },
    },
  });

  const workflow = engine.managedSplitWorkflow;

  t.ok(workflow, 'ManagedSplitWorkflow must be created');
  t.ok(
    workflow.topologyAdapter instanceof ManagedSplitTopologyAdapter,
    'ManagedSplitWorkflow must receive one canonical topology adapter',
  );
  t.equal(
    typeof workflow.buildManagedSplitPlan,
    'function',
    'buildManagedSplitPlan injected as callback',
  );
  t.equal(
    typeof workflow.startSplitReplicationOnSourcePartition,
    'function',
    'startSplitReplicationOnSourcePartition injected as callback',
  );
  t.equal(
    typeof workflow.provisionInitialTablePartition,
    'function',
    'provisionInitialTablePartition injected as callback',
  );

  t.notOk(
    workflow.cdcIntegrationService,
    'workflow must not receive cdcIntegrationService directly — ' +
    'system table writes are owned by the workflow, not by callbacks',
  );
  t.equal(
    workflow.transactionCoordinator,
    engine.transactionCoordinator,
    'ManagedSplitWorkflow must use SQLQueryEngine transaction coordinator',
  );

  t.end();
});

test('split source routability helper uses control-plane recovery eligibility ' +
  'dimension for owner-path convergence', (t) => {
  const cache = createSingleUsersSplitCache();
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner({
      projectedDimensions: {controlPlaneRecoveryEligible: true, repairEligible: true},
    }),
    nodeId: 'node-a',
    systemCache: cache,
    messageRouter: {deliver: async () => (buildDeliveryEnvelope({acknowledged: true}))},
  });
  const observedCalls = [];
  engine.queryExecutor = {
    getRoutablePartitionServices(partitionId, readinessDimension) {
      observedCalls.push({partitionId, readinessDimension});
      return [{
        partition_id: partitionId,
        node_id: 'node-a',
        status: 'active',
        address: `node-a/partition/${partitionId}`,
      }];
    },
  };

  const nodeIds =
    engine.managedSplitWorkflow.getRoutablePartitionServiceNodeIds('users-p1');
  const systemNodeIds =
    engine.managedSplitWorkflow.getRoutablePartitionServiceNodeIds('tables-p1');

  t.same(
    observedCalls,
    [
      {
        partitionId: 'users-p1',
        readinessDimension:
          CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
      },
      {
        partitionId: 'tables-p1',
        readinessDimension:
          CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE,
      },
    ],
    'ManagedSplitWorkflow source-routability ingress uses SERVE_ELIGIBLE for ' +
    'user partitions and CONTROL_PLANE_RECOVERY_ELIGIBLE for system partitions',
  );
  t.same(
    nodeIds,
    ['node-a'],
    'ManagedSplitWorkflow source-routability ingress must return the routed ' +
    'node cohort from the query executor',
  );
  t.same(systemNodeIds, ['node-a']);

  t.end();
});

// ---------------------------------------------------------------------------
// 5. Read-only: listManagedSplitPartitions does not mutate split state
// ---------------------------------------------------------------------------

test('listManagedSplitPartitions is read-only and does not mutate ' +
  'split state', (t) => {
  const systemTableWrites = [];
  const cache = createMockSystemCache(
    [{
      table_id: 'tbl-users',
      table_name: 'users',
      partition_key: 'id',
      active_partition_version: 1,
      partition_transition_state: null,
      partition_transition_metadata: null,
    }],
    [{
      partition_id: 'users-p1',
      table_id: 'tbl-users',
      table_name: 'users',
      partition_key_start: null,
      partition_key_end: null,
      partition_version: 1,
      state: 'NORMAL',
      leader_node_id: 'node-a',
    }],
  );

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    nodeId: 'node-a',
    systemCache: cache,
    cdcIntegrationService: {
      async updateSystemTableRow(tableName, key, fields) {
        systemTableWrites.push({tableName, key, fields});
        return {success: true};
      },
    },
  });

  const result = engine.listManagedSplitPartitions();

  t.ok(Array.isArray(result), 'returns an array');
  t.equal(
    systemTableWrites.length,
    0,
    'listManagedSplitPartitions must not write system tables',
  );

  t.end();
});

test('listManagedSplitPartitions keeps retryable split states eligible ' +
  'only after their retry window opens', (t) => {
  const retryMetadata = (workflowId, nextAttemptAt = null) => JSON.stringify({
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: workflowId,
    [PARTITION_TRANSITION_METADATA_FIELD.RETRY]: nextAttemptAt ?
      {attemptCount: 1, nextAttemptAt, backoffMs: 1000} :
      undefined,
  });
  const cache = createMockSystemCache(
    [
      {
        table_id: 'tbl-normal',
        table_name: 'normal_users',
        partition_key: 'id',
        active_partition_version: 1,
        partition_transition_state: null,
        partition_transition_metadata: null,
      },
      {
        table_id: 'tbl-deferred',
        table_name: 'deferred_users',
        partition_key: 'id',
        active_partition_version: 1,
        partition_transition_state: PARTITION_TRANSITION_STATE.DEFERRED,
        partition_transition_metadata: retryMetadata(
          'wf-deferred',
          '1970-01-01T00:00:00.500Z',
        ),
      },
      {
        table_id: 'tbl-blocked',
        table_name: 'blocked_users',
        partition_key: 'id',
        active_partition_version: 1,
        partition_transition_state: PARTITION_TRANSITION_STATE.BLOCKED,
        partition_transition_metadata: retryMetadata(
          'wf-blocked',
          '1970-01-01T00:00:02.000Z',
        ),
      },
      {
        table_id: 'tbl-active',
        table_name: 'active_users',
        partition_key: 'id',
        active_partition_version: 1,
        partition_transition_state: PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
        partition_transition_metadata: retryMetadata('wf-active'),
      },
    ],
    [
      {
        partition_id: 'normal-p1',
        table_id: 'tbl-normal',
        table_name: 'normal_users',
        partition_key_start: null,
        partition_key_end: null,
        partition_version: 1,
        state: 'NORMAL',
        leader_node_id: 'node-a',
      },
      {
        partition_id: 'deferred-p1',
        table_id: 'tbl-deferred',
        table_name: 'deferred_users',
        partition_key_start: null,
        partition_key_end: null,
        partition_version: 1,
        state: 'NORMAL',
        leader_node_id: 'node-a',
      },
      {
        partition_id: 'blocked-p1',
        table_id: 'tbl-blocked',
        table_name: 'blocked_users',
        partition_key_start: null,
        partition_key_end: null,
        partition_version: 1,
        state: 'NORMAL',
        leader_node_id: 'node-a',
      },
      {
        partition_id: 'active-p1',
        table_id: 'tbl-active',
        table_name: 'active_users',
        partition_key_start: null,
        partition_key_end: null,
        partition_version: 1,
        state: 'NORMAL',
        leader_node_id: 'node-a',
      },
    ],
  );

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    nodeId: 'node-a',
    systemCache: cache,
    nowFn: () => 1000,
  });

  t.same(
    engine.listManagedSplitPartitions().map((partition) => partition.partition_id),
    ['normal-p1', 'deferred-p1'],
    'retryable transition states should stay eligible only when their next retry window is due',
  );

  t.end();
});

test('QueryExecutor quorum-gap routing repair triggers on minimumRoutableCount shortfall ' +
  'and ManagedMergeTopologyAdapter routes user partitions via SERVE_ELIGIBLE',
async (t) => {
  const {QueryExecutor} = await import('../../src/query/query-executor.js');
  const {ManagedMergeTopologyAdapter} = await import(
    '../../src/partition/managed-merge-topology-adapter.js'
  );
  const executor = new QueryExecutor({
    nodeId: 'node-a',
    systemCache: createMockSystemCache([], []),
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
  });
  const deniedPeerSnapshot = {
    partitionId: 'users-p1',
    reasonCode: 'routable',
    routableServiceCount: 1,
    activeAddressedServiceCount: 2,
    serviceRowCount: 2,
    leaderKnown: true,
    canonicalLeaderNodeId: 'node-a',
    canonicalLeaderServiceCount: 1,
    deniedByNodeId: {'node-b': {reason: 'serve_eligibility_unavailable'}},
    routingReadinessDimension: CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
  };
  t.same(
    executor.collectAllFilteredRoutingRepairNodeIds(deniedPeerSnapshot),
    [],
    'default minimumRoutableCount=1 keeps existing single-route behavior',
  );
  t.same(
    executor.collectAllFilteredRoutingRepairNodeIds(deniedPeerSnapshot, {
      minimumRoutableCount: 2,
    }),
    ['node-b'],
    'minimumRoutableCount=2 collects denied peer nodes when routable count is below quorum',
  );
  const missingPeerSnapshot = {
    ...deniedPeerSnapshot,
    activeAddressedServiceCount: 1,
    deniedByNodeId: {},
  };
  t.equal(
    executor.shouldRepairCanonicalLeaderServiceGap(missingPeerSnapshot),
    false,
    'default minimumRoutableCount=1 does not trigger service-gap overlay refresh when leader is present',
  );
  t.equal(
    executor.shouldRepairCanonicalLeaderServiceGap(missingPeerSnapshot, {
      minimumRoutableCount: 2,
    }),
    true,
    'minimumRoutableCount=2 triggers service-gap overlay refresh when active services are below quorum',
  );

  const mergeObserved = [];
  const mergeRepairs = [];
  const mergeStubEngine = {
    getPartitionInfo: () => null,
    getTableInfo: () => null,
    parsePartitionTransition: () => null,
    isLocalManagedSplitLeader: () => true,
    resolveActivePartitionVersion: () => 1,
    resolveProvisionTargetNodeIds: () => [],
    getRoutablePartitionServiceNodeIds(partitionId, dim) {
      mergeObserved.push({partitionId, dim});
      return ['node-a', 'node-b'];
    },
    async maybeAwaitPartitionRoutingRepair(partitionId, dim, opts) {
      mergeRepairs.push({partitionId, dim, minimumRoutableCount: opts.minimumRoutableCount});
      return true;
    },
    calculateQuorumReplicaCount: () => 2,
    createControlPlaneTimeoutBudget: () => ({}),
    waitForTablePartitionMetadata: async () => {},
    probeInitialTablePartitionProvisioning: async () => ({}),
    provisionInitialTablePartition: async () => ({}),
  };
  const mergeAdapter = new ManagedMergeTopologyAdapter({sqlQueryEngine: mergeStubEngine});
  mergeAdapter.getRoutablePartitionServiceNodeIds('users-p1');
  mergeAdapter.getRoutablePartitionServiceNodeIds('tables-p1');
  await mergeAdapter.repairPartitionRouting('users-p1', {minimumRoutableCount: 2});
  t.same(mergeObserved, [
    {partitionId: 'users-p1', dim: CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE},
    {partitionId: 'tables-p1', dim: CONTROL_PLANE_READINESS_DIMENSION.CONTROL_PLANE_RECOVERY_ELIGIBLE},
  ]);
  t.same(mergeRepairs, [{
    partitionId: 'users-p1',
    dim: CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
    minimumRoutableCount: 2,
  }]);
  t.throws(
    () => new ManagedMergeTopologyAdapter({
      sqlQueryEngine: {...mergeStubEngine, maybeAwaitPartitionRoutingRepair: null},
    }),
    /ManagedMergeTopologyAdapter requires sqlQueryEngine\.maybeAwaitPartitionRoutingRepair\(\)/,
    'ManagedMergeTopologyAdapter fails fast when maybeAwaitPartitionRoutingRepair is missing',
  );
});

test('QueryExecutor post-overlay routing repair forwards minimumRoutableCount options ' +
  'to drive SERVE_ELIGIBLE refresh for newly discovered denied quorum peers',
async (t) => {
  const {TABLES} = await import('../../src/constants/index.js');
  const {
    SERVE_ELIGIBILITY_DECISION,
    SERVE_ELIGIBILITY_STATE,
  } = await import('../../src/control-plane/serve-eligibility-owner.js');
  const {seedCanonicalSystemMetadata} = await import(
    '../test-helpers/canonical-system-metadata-seed.js'
  );
  const partitionId = 'users-quorum-overlay-p1';
  const leaderServiceRow = {
    service_id: `${partitionId}-r1`,
    replica_id: `${partitionId}-r1`,
    partition_id: partitionId,
    service_type: 'partition',
    status: 'active',
    node_id: 'node-a',
    raft_role: 'leader',
    address: 'node-a/partition/users-quorum-overlay-p1',
  };
  const peerServiceRow = {
    service_id: `${partitionId}-r2`,
    replica_id: `${partitionId}-r2`,
    partition_id: partitionId,
    service_type: 'partition',
    status: 'active',
    node_id: 'node-b',
    raft_role: 'follower',
    address: 'node-b/partition/users-quorum-overlay-p1',
  };
  const systemCache = createCanonicalSystemCache({
    [TABLES.PARTITIONS]: [{
      partition_id: partitionId,
      table_id: 'tbl-users',
      table_name: 'users',
      leader_node_id: 'node-a',
    }],
    [TABLES.SERVICES]: [leaderServiceRow],
  });
  let peerServeRefreshed = false;
  let readServeEligibilityCount = 0;
  const engine = new SQLQueryEngine({
    nodeId: 'node-a',
    systemCache,
    messageRouter: {deliver: async () => buildDeliveryEnvelope({acknowledged: true})},
    controlPlaneReadinessService: {
      answerServeEligibility(nodeId) {
        if (nodeId === 'node-a' || (nodeId === 'node-b' && peerServeRefreshed)) {
          return {
            state: SERVE_ELIGIBILITY_STATE.READY,
            decision: SERVE_ELIGIBILITY_DECISION.ELIGIBLE,
            epoch: 2,
            reasons: [],
          };
        }
        return {
          state: SERVE_ELIGIBILITY_STATE.READY,
          decision: SERVE_ELIGIBILITY_DECISION.NOT_ELIGIBLE,
          epoch: 1,
          reasons: ['epoch_behind'],
        };
      },
      async readServeEligibility() {
        readServeEligibilityCount += 1;
        peerServeRefreshed = true;
        return {epoch: 2};
      },
    },
  });
  const executor = engine.queryExecutor;
  executor.refreshRoutingMetadataOverlay = async () => {
    seedCanonicalSystemMetadata(systemCache, {[TABLES.SERVICES]: [peerServiceRow]});
    return true;
  };
  const initialSnapshot = executor.getPartitionRoutingSnapshot(
    partitionId,
    CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
  );
  t.equal(initialSnapshot.routableServiceCount, 1);

  const repaired = await executor.maybeAwaitDeniedPartitionRoutingRepair(
    initialSnapshot,
    {allowReadinessAuthoritativeRefresh: true, minimumRoutableCount: 2},
  );
  t.equal(repaired, true, 'combined overlay + post-overlay serve-eligibility repair succeeds');
  t.equal(
    readServeEligibilityCount,
    1,
    'post-overlay repair forwards minimumRoutableCount=2 and refreshes newly discovered denied peer',
  );
  t.equal(
    executor.getPartitionRoutingSnapshot(
      partitionId,
      CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE,
    ).routableServiceCount,
    2,
    'both leader and peer are SERVE_ELIGIBLE routable after combined quorum-gap repair',
  );
});

test('ManagedSplitWorkflow repairs source quorum before admission and gives each ' +
  'child a fresh default provisioning budget without starving the right sibling',
async (t) => {
  const {buildWorkflow, createAdmissionResult} = await import(
    '../partition/managed-split-workflow-test-helpers.js'
  );
  const {TimeoutPolicy} = await import('../../src/workflow/timeout-policy.js');
  const {getRemainingBudgetMs} = await import(
    '../../src/control-plane/timeout-budget.js'
  );
  let clock = 10_000;
  let repaired = false;
  const repairCalls = [];
  const childBudgets = [];
  const {workflow} = buildWorkflow({
    now: () => clock,
    getRoutablePartitionServiceNodeIds: () => (repaired ? ['node-a', 'node-b'] : ['node-a']),
    repairPartitionRouting: async (partitionId, options) => {
      repairCalls.push({partitionId, minimumRoutableCount: options.minimumRoutableCount});
      repaired = true;
      return true;
    },
    createExecutionTimeoutBudget: () =>
      new TimeoutPolicy({operationName: 'split-test', now: () => clock})
        .createTopLevelBudget({configuredBudgetMs: 30_000}),
    storageAdmissionService: {
      async checkSplit(payload) {
        const hasQuorum =
          payload.sourceRoutableNodeIds.length >= payload.minimumRoutableSourceCount;
        return createAdmissionResult({
          admitted: hasQuorum,
          blockingReasons: hasQuorum ? [] : ['source_quorum_not_routable'],
          requiredReplicaCount: 2,
          eligibleNodeIds: payload.targetNodeIds,
        });
      },
    },
    provisionInitialTablePartition: async (context) => {
      childBudgets.push({
        partitionId: context.partitionId,
        remainingMs: getRemainingBudgetMs(context.timeoutBudget, {now: () => clock}),
        routingReadinessDimension: context.routingReadinessDimension,
      });
      // Left child consumes 28s of its 30s budget; right child must still get 30s.
      clock += 28_000;
      return {partitionId: context.partitionId};
    },
  });

  const result = await workflow.execute('users-p1');
  t.equal(result.success, true, 'split succeeds after bounded quorum-gap repair');
  t.same(repairCalls, [{partitionId: 'users-p1', minimumRoutableCount: 2}],
    'bounded source routing repair ran before failing admission');
  t.equal(childBudgets.length, 2);
  t.equal(childBudgets[0].remainingMs, 30_000);
  t.equal(childBudgets[1].remainingMs, 30_000,
    'right child receives its own fresh 30s default budget instead of inheriting 2s');
  t.equal(childBudgets[0].routingReadinessDimension,
    CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE);
  t.equal(childBudgets[1].routingReadinessDimension,
    CONTROL_PLANE_READINESS_DIMENSION.SERVE_ELIGIBLE);
});

test('ManagedSplitWorkflow shares an explicit caller timeoutBudget across both children',
  async (t) => {
    const {buildWorkflow} = await import(
      '../partition/managed-split-workflow-test-helpers.js'
    );
    const {TimeoutPolicy} = await import('../../src/workflow/timeout-policy.js');
    const {getRemainingBudgetMs} = await import(
      '../../src/control-plane/timeout-budget.js'
    );
    let clock = 20_000;
    const childBudgets = [];
    const callerTimeoutBudget = new TimeoutPolicy({
      operationName: 'caller-split-test',
      now: () => clock,
    }).createTopLevelBudget({configuredBudgetMs: 30_000});
    const {workflow} = buildWorkflow({
      now: () => clock,
      getRoutablePartitionServiceNodeIds: () => ['node-a', 'node-b'],
      provisionInitialTablePartition: async (context) => {
        childBudgets.push({
          partitionId: context.partitionId,
          remainingMs: getRemainingBudgetMs(context.timeoutBudget, {now: () => clock}),
        });
        clock += 12_000;
        return {partitionId: context.partitionId};
      },
    });

    const result = await workflow.execute('users-p1', {
      timeoutBudget: callerTimeoutBudget,
    });
    t.equal(result.success, true);
    t.equal(childBudgets.length, 2);
    t.equal(childBudgets[0].remainingMs, 30_000);
    t.equal(
      childBudgets[1].remainingMs,
      18_000,
      'explicit caller timeoutBudget remains strictly shared across left and right children',
    );
  });
