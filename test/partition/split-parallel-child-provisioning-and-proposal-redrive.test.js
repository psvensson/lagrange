import {test} from '../../src/test-helpers/tap.js';
import {TABLES} from '../../src/constants/index.js';
import {
  DEFAULT_TABLE_POLICY,
} from '../../src/policy/policy-constants.js';
import {
  PARTITION_TRANSITION_STATE,
  SPLIT_MERGE_REASON,
} from '../../src/partition/partition-constants.js';
import {
  PartitionSplitMergeManager,
} from '../../src/partition/partition-split-merge-manager.js';
import {
  describeOutstandingSplitProposal,
} from '../../src/partition/partition-split-merge-manager-proposal-methods.js';
import {
  defineTableCreationSplitMergeCoordination,
} from '../../src/query/table-creation-service-split-merge-coordination.js';
import {
  parseTablePartitionTransition,
} from '../../src/partition/partition-transition-row.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {
  openDescriptorRecordStore,
  readAuthoritativelyFrom,
} from './workflow-record-sqlite-world.js';

const SOURCE = 'users-p1';
const LEFT = 'users-p-left';
const RIGHT = 'users-p-right';
const BARRIER_TIMEOUT_MS = 500;

test('W3a: ManagedSplitWorkflow provisions left and right split children concurrently ' +
  'only after both DISPATCHED marks are durable', async (t) => {
  const store = await openDescriptorRecordStore(t, {partitions: [{partition_id: SOURCE}]});
  const entered = [];
  const marksAtProvisionStart = {};
  const bothEntered = Promise.withResolvers();

  const {workflow} = buildWorkflow({
    workflowOwnerId: 'owner-parallel',
    cdcIntegrationService: store.cdcFor('owner-parallel'),
    getTableInfo: store.tablesRow,
    listTableInfos: () => [store.tablesRow()],
    getPartitionInfo: store.partitionRow,
    listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
    parsePartitionTransition: parseTablePartitionTransition,
    provisionInitialTablePartition: async ({partitionId}) => {
      entered.push(partitionId);
      marksAtProvisionStart[partitionId] =
        store.metadata()?.targetProvisioning?.[partitionId] ?? null;
      if (entered.length === 2) {
        bothEntered.resolve();
      }
      // Under sequential provisioning, the first child awaits the second child
      // forever and hits this timeout — proving parallel overlap (red-on-revert).
      await Promise.race([
        bothEntered.promise,
        new Promise((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error('children provisioned sequentially instead of concurrently')),
            BARRIER_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    },
  });
  readAuthoritativelyFrom(workflow, store);

  const result = await workflow.execute(SOURCE);
  t.equal(result.success, true, 'split succeeds with concurrent child provisioning');
  t.same([...entered].sort(), [LEFT, RIGHT].sort(),
    'both left and right children entered provisioning concurrently');
  t.equal(marksAtProvisionStart[LEFT], 'dispatched',
    'left DISPATCHED mark durable before left provisioning starts');
  t.equal(marksAtProvisionStart[RIGHT], 'dispatched',
    'right DISPATCHED mark durable before right provisioning starts');
});

test('W3b: failover leader immediately schedules deferred re-drive for foreign-leased ' +
  'SPLIT_PREPARING proposal and overflow due proposals trigger immediate follow-up ' +
  'without waiting 60s for evaluationIntervalMs', async (t) => {
  const nowMs = Date.now();
  const leaseExpiresAt = nowMs + 60;
  const foreignPreparingRow = {
    table_id: 'tbl-orders',
    partition_transition_state: PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
    partition_transition_metadata: JSON.stringify({
      workflowId: 'split-tbl-orders-orders-p1-v2',
      sourcePartitionId: 'orders-p1',
      workflowOwnerId: 'dead-node-split',
      workflowLeaseExpiresAt: leaseExpiresAt,
      splitKey: 'k50',
      targetPartitionIds: ['orders-p1-left', 'orders-p1-right'],
    }),
  };

  // 1. On leader election (PARTITIONS cache update on new leader), coordination
  // must see the foreign-leased pre-cutover split and wake the manager immediately.
  class CoordinationProbe {}
  defineTableCreationSplitMergeCoordination(CoordinationProbe);
  const probe = new CoordinationProbe();
  const requests = [];
  probe.tablePolicyByTableId = new Map();
  probe.partitionSizeByPartitionId = new Map();
  probe.logger = {debug() {}};
  probe.systemCache = {
    get: (tableName, key) =>
      (tableName === TABLES.TABLES && key === 'tbl-orders' ? foreignPreparingRow : null),
  };
  probe.partitionSplitMergeManager = {
    requestEvaluation: (context) => requests.push(context),
  };
  probe.onSystemTableCacheChange(TABLES.PARTITIONS, 'UPDATE', {
    partition_id: 'orders-p1',
    table_id: 'tbl-orders',
    leader_node_id: 'new-leader-node',
  });
  t.same(requests, [{
    reasonCode: SPLIT_MERGE_REASON.OUTSTANDING_SPLIT_PROPOSAL,
    partitionId: 'orders-p1',
  }], 'leader election wakes manager immediately for foreign-leased SPLIT_PREPARING');

  // 2. Owner-side describeOutstandingSplitProposal returns null for our OWN live split,
  // but returns a deferred proposal at leaseExpiresAt for a FOREIGN owner.
  const ownProposal = describeOutstandingSplitProposal(
    parseTablePartitionTransition(foreignPreparingRow),
    {tableId: 'tbl-orders', nowMs, localWorkflowOwnerId: 'dead-node-split'},
  );
  t.equal(ownProposal, null, 'live owner does not treat its own SPLIT_PREPARING as pending');

  const foreignProposal = describeOutstandingSplitProposal(
    parseTablePartitionTransition(foreignPreparingRow),
    {tableId: 'tbl-orders', nowMs, localWorkflowOwnerId: 'new-leader-split'},
  );
  t.ok(foreignProposal, 'failover leader sees foreign-leased SPLIT_PREPARING proposal');
  t.equal(foreignProposal?.retryDue, false, 'does not steal before lease expiry');
  t.equal(Date.parse(foreignProposal?.nextAttemptAt), leaseExpiresAt,
    'arms exact wake at leaseExpiresAt');

  // 3. Manager schedules deferred timer at leaseExpiresAt and re-drives IMMEDIATELY
  // after lease expiry without waiting for evaluationIntervalMs (60s).
  let currentNow = nowMs;
  const executed = [];
  const manager = new PartitionSplitMergeManager({
    nodeId: 'new-leader-node',
    now: () => currentNow,
    reactiveEvaluationDebounceMs: 10,
    maxAutoExecuteSplitsPerEvaluation: 1,
    pressureGovernor: {configure() {}, evaluate: () => ({action: 'allow'})},
    tablePolicyService: {
      getPolicyForPartition: async () => ({
        ...DEFAULT_TABLE_POLICY,
        targetReplicaCount: 3,
        minReplicaCount: 2,
      }),
    },
    listPartitions: () => [
      {partition_id: 'orders-p1', table_id: 'tbl-orders', size_bytes: 10, created_at: 1},
      {partition_id: 'orders-p2', table_id: 'tbl-orders-2', size_bytes: 10, created_at: 1},
    ],
    getPartitionMetrics: () => ({sizeBytes: 10, queriesPerMinute: null}),
    listOutstandingSplitProposals: () => {
      const p1 = describeOutstandingSplitProposal(
        parseTablePartitionTransition(foreignPreparingRow),
        {tableId: 'tbl-orders', nowMs: currentNow, localWorkflowOwnerId: 'new-leader-split'},
      );
      return p1 ? [{...p1, localLeader: true}] : [];
    },
    executeSplitCandidate: async (partitionId) => {
      executed.push(partitionId);
      return {success: true, partitionId};
    },
  });
  try {
    await manager.evaluateAllPartitions();
    t.same(executed, [], 'not executed before lease expiry');
    t.equal(
      manager.getEvaluationDiagnostics().deferredRetryEvaluationDueAtMs,
      leaseExpiresAt,
      'deferred timer armed for exact lease expiry',
    );

    // Advance past lease expiry and wait for the scheduled timer (<300ms, never 60s).
    currentNow = leaseExpiresAt + 5;
    await new Promise((resolve) => setTimeout(resolve, 140));
    t.same(executed, ['orders-p1'],
      'failover leader re-drove proposal immediately at lease expiry without 60s wait');

    // 4. Budget overflow: 2 due post-abort FAILED proposals with budget=1 schedules
    // an immediate coalesced follow-up evaluation instead of waiting 60s.
    const overflowRedrives = manager.resolveOutstandingSplitRedrives(
      [
        {
          partitionId: 'orders-p1',
          workflowId: 'wf-1',
          state: PARTITION_TRANSITION_STATE.FAILED,
          attemptCount: 1,
          retryDue: true,
          localLeader: true,
        },
        {
          partitionId: 'orders-p2',
          workflowId: 'wf-2',
          state: PARTITION_TRANSITION_STATE.FAILED,
          attemptCount: 1,
          retryDue: true,
          localLeader: true,
        },
      ],
      new Set(['orders-p1', 'orders-p2']),
    );
    t.same(overflowRedrives, ['orders-p1', 'orders-p2']);
    t.equal(
      manager.getEvaluationDiagnostics().requestedEvaluationPending,
      true,
      'overflow post-abort proposal immediately schedules coalesced follow-up evaluation',
    );
  } finally {
    manager.shutdown();
  }
});
