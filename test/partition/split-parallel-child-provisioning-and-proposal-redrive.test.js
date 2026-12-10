import {test} from '../../src/test-helpers/tap.js';
import {
  DEFAULT_TABLE_POLICY,
} from '../../src/policy/policy-constants.js';
import {
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  PartitionSplitMergeManager,
} from '../../src/partition/partition-split-merge-manager.js';
import {
  describeOutstandingSplitProposal,
} from '../../src/partition/partition-split-merge-manager-proposal-methods.js';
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

test('W3b: failover leader schedules exact lease-expiry re-drive for foreign-leased ' +
  'SPLIT_PREPARING without spurious own-leader wakes, and budget-overflow follow-up ' +
  'only runs after IDLE when progress was made (never spinning on failure)', async (t) => {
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

  // 1. Absent localWorkflowOwnerId (e.g. cache wake without owner identity) and
  // matching own localWorkflowOwnerId both return null (no spurious owning-leader wake),
  // whereas a distinct failover localWorkflowOwnerId schedules exact lease-expiry wake.
  const parsed = parseTablePartitionTransition(foreignPreparingRow);
  t.equal(
    describeOutstandingSplitProposal(parsed, {tableId: 'tbl-orders', nowMs}),
    null,
    'absent localWorkflowOwnerId does not treat live SPLIT_PREPARING as foreign',
  );
  t.equal(
    describeOutstandingSplitProposal(parsed, {
      tableId: 'tbl-orders', nowMs, localWorkflowOwnerId: 'dead-node-split',
    }),
    null,
    'live owner does not treat its own SPLIT_PREPARING as pending',
  );
  const foreignProposal = describeOutstandingSplitProposal(parsed, {
    tableId: 'tbl-orders', nowMs, localWorkflowOwnerId: 'new-leader-split',
  });
  t.ok(foreignProposal, 'failover leader sees foreign-leased SPLIT_PREPARING proposal');
  t.equal(foreignProposal?.retryDue, false, 'does not steal before lease expiry');
  t.equal(Date.parse(foreignProposal?.nextAttemptAt), leaseExpiresAt,
    'arms exact wake at leaseExpiresAt');

  // 2. Manager arms deferred timer at leaseExpiresAt and re-drives IMMEDIATELY
  // after lease expiry without waiting 60s for evaluationIntervalMs.
  let currentNow = nowMs;
  const executed = [];
  let pendingWhileEvaluating = null;
  let activeProposals = () => {
    const p1 = describeOutstandingSplitProposal(
      parsed,
      {tableId: 'tbl-orders', nowMs: currentNow, localWorkflowOwnerId: 'new-leader-split'},
    );
    return p1 ? [{...p1, localLeader: true}] : [];
  };
  let shouldFailExecution = false;
  const manager = new PartitionSplitMergeManager({
    nodeId: 'new-leader-node',
    now: () => currentNow,
    reactiveEvaluationDebounceMs: 15,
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
    listOutstandingSplitProposals: () => activeProposals(),
    executeSplitCandidate: async (partitionId) => {
      pendingWhileEvaluating = manager.getEvaluationDiagnostics().requestedEvaluationPending;
      executed.push(partitionId);
      if (shouldFailExecution) {
        throw new Error('transient split execution failure');
      }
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

    // 3. Budget overflow WITH progress: 2 due proposals, budget=1 -> must NOT call
    // requestEvaluation while state===EVALUATING, then MUST schedule follow-up after
    // returning to IDLE and automatically execute orders-p2!
    executed.length = 0;
    const dueQueue = [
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
    ];
    activeProposals = () => dueQueue.filter((item) => !executed.includes(item.partitionId));
    await manager.evaluateAllPartitions();
    t.equal(pendingWhileEvaluating, false,
      'requestEvaluation is NEVER called while state === EVALUATING (no busy-spin)');
    t.equal(manager.getEvaluationDiagnostics().requestedEvaluationPending, true,
      'follow-up evaluation scheduled after IDLE when budget overflow made progress');
    await new Promise((resolve) => setTimeout(resolve, 80));
    t.same(executed, ['orders-p1', 'orders-p2'],
      'overflow proposal automatically executed via post-IDLE follow-up');

    // 4. Budget overflow WITHOUT progress (redrives[0] fails): must NOT busy-spin!
    executed.length = 0;
    shouldFailExecution = true;
    activeProposals = () => dueQueue;
    await manager.evaluateAllPartitions();
    t.same(executed, ['orders-p1'], 'only first candidate attempted within budget=1');
    t.equal(manager.getEvaluationDiagnostics().requestedEvaluationPending, false,
      'no immediate follow-up busy-spin when zero splits succeeded in this pass');
  } finally {
    manager.shutdown();
  }
});
