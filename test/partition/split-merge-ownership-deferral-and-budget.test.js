import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  buildManagedOwnershipRefusalOutcome,
  isRetryableManagedSplitTransition,
  resolveManagedTransitionDeferral,
} from '../../src/partition/managed-split-retry-policy.js';
import {
  describeOutstandingSplitProposal,
} from '../../src/partition/partition-split-merge-manager-proposal-methods.js';
import {
  PartitionSplitMergeManager,
} from '../../src/partition/partition-split-merge-manager.js';
import {
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  SQLQueryEnginePartitionRoutingReadiness,
} from '../../src/query/sql-query-engine-partition-routing-readiness.js';
import {
  RecordProjectedWorkflowCoordinator,
} from '../../src/partition/managed-workflow-record-coordinator.js';
import {
  ManagedSplitWorkflowOwnershipMethods,
} from '../../src/partition/managed-split-workflow-ownership-methods.js';
import {
  ManagedMergeWorkflowExecutionGateMethods,
} from '../../src/partition/managed-merge-workflow-execution-gate-methods.js';
import {
  WORKFLOW_CLAIM_RESULT,
} from '../../src/workflow/workflow-constants.js';
import {
  RECORD_CHANGE_OUTCOME,
  RECORD_CHANGE_REFUSAL,
} from '../../src/partition/managed-workflow-record-store.js';

const NOW_MS = 1_700_000_000_000;

test('Bug 2: resolveManagedTransitionDeferral gates cleanup, mirror release, and foreign leases', () => {
  const mirrorPending = {
    state: PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
    metadata: {
      sourcePartitionId: 'p1',
      workflowLeaseExpiresAt: NOW_MS - 1000,
      mirrorCustodyGrants: [{partitionId: 'p1', fence: 1, acquired: true}],
    },
  };
  assert.equal(
    isRetryableManagedSplitTransition(mirrorPending, NOW_MS),
    false,
    'expired pre-cutover transition with unreleased mirror grant is not abandonable',
  );
  assert.equal(
    resolveManagedTransitionDeferral(mirrorPending, {nowMs: NOW_MS})?.reason,
    RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING,
  );

  const splitCleanupPending = {
    state: PARTITION_TRANSITION_STATE.FAILED,
    metadata: {
      workflowId: 'wf-split-cleanup',
      workflowAttempt: 1,
      sourcePartitionId: 'p1',
      splitIssuedChildren: ['p1-left', 'p1-right'],
      splitIssuedSiblings: [],
      splitDescriptorCleanup: {
        tableId: 'tbl-1',
        workflowAttempt: 1,
        decisionFence: 1,
        pendingChildren: ['p1-left', 'p1-right'],
        pendingSiblings: [],
        receipts: [],
      },
      failure: {retryable: true, message: 'transient'},
    },
  };
  const splitDeferral = resolveManagedTransitionDeferral(splitCleanupPending, {
    nowMs: NOW_MS,
    tableId: 'tbl-1',
  });
  assert.equal(splitDeferral?.reason, 'split-descriptor-cleanup-pending');
  assert.ok(Date.parse(splitDeferral.nextAttemptAt) > NOW_MS);

  const proposal = describeOutstandingSplitProposal(splitCleanupPending, {
    tableId: 'tbl-1',
    nowMs: NOW_MS,
    localWorkflowOwnerId: 'node-2-split',
  });
  assert.equal(proposal.retryDue, false, 'cleanup-pending proposal is not due');
  assert.equal(proposal.deferralReason, 'split-descriptor-cleanup-pending');

  const mergeCleanupPending = {
    state: PARTITION_TRANSITION_STATE.FAILED,
    metadata: {
      workflowId: 'wf-merge-cleanup',
      workflowAttempt: 1,
      sourcePartitionIds: ['p1', 'p2'],
      mergeIssuedTargets: ['p-merged'],
      mergeTargetCleanup: {
        tableId: 'tbl-1',
        workflowAttempt: 1,
        decisionFence: 1,
        pendingTargets: ['p-merged'],
        completedTargets: [],
      },
      failure: {retryable: true, message: 'transient'},
    },
  };
  assert.equal(
    resolveManagedTransitionDeferral(mergeCleanupPending, {
      nowMs: NOW_MS,
      tableId: 'tbl-1',
    })?.reason,
    'merge-target-cleanup-pending',
  );

  const foreignLease = {
    state: PARTITION_TRANSITION_STATE.DEFERRED,
    metadata: {
      sourcePartitionId: 'p1',
      workflowOwnerId: 'node-1-split',
      workflowLeaseExpiresAt: NOW_MS + 15_000,
    },
  };
  const foreignDeferral = resolveManagedTransitionDeferral(foreignLease, {
    nowMs: NOW_MS,
    tableId: 'tbl-1',
    localWorkflowOwnerId: 'node-2-split',
  });
  assert.equal(foreignDeferral?.reason, WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER);
  assert.equal(
    foreignDeferral.nextAttemptAt,
    new Date(NOW_MS + 15_000).toISOString(),
  );
});

test('Bug 2: listManagedSplitPartitions excludes foreign-leased and cleanup-pending tables', () => {
  const foreignLeaseTable = {
    table_id: 'tbl-foreign',
    active_partition_version: 1,
    partition_transition_state: PARTITION_TRANSITION_STATE.DEFERRED,
    partition_transition_metadata: JSON.stringify({
      sourcePartitionId: 'tbl-foreign-p1',
      workflowOwnerId: 'node-remote-split',
      workflowLeaseExpiresAt: NOW_MS + 30_000,
    }),
  };
  const readyTable = {
    table_id: 'tbl-ready',
    active_partition_version: 1,
    partition_transition_state: null,
    partition_transition_metadata: null,
  };
  const fakeEngine = {
    systemCache: {
      getAll: (table) => (table === 'tables' ?
        [foreignLeaseTable, readyTable] :
        [
          {partition_id: 'tbl-foreign-p1', table_id: 'tbl-foreign', partition_version: 1},
          {partition_id: 'tbl-ready-p1', table_id: 'tbl-ready', partition_version: 1},
        ]),
    },
    managedSplitWorkflow: {workflowOwnerId: 'node-local-split'},
    managedMergeWorkflow: {workflowOwnerId: 'node-local-merge'},
    nowFn: () => NOW_MS,
    parsePartitionTransition: (row) => (row.partition_transition_state ? {
      state: row.partition_transition_state,
      metadata: JSON.parse(row.partition_transition_metadata),
    } : null),
    resolveActivePartitionVersion: () => 1,
    isLocalManagedSplitLeader: () => true,
    isPartitionVisibleForRouting: () => true,
    isManagedSplitRetryDue:
      SQLQueryEnginePartitionRoutingReadiness.prototype.isManagedSplitRetryDue,
  };

  const listed = SQLQueryEnginePartitionRoutingReadiness.prototype
    .listManagedSplitPartitions.call(fakeEngine);
  assert.deepEqual(
    listed.map((row) => row.partition_id),
    ['tbl-ready-p1'],
    'foreign-leased table is excluded while healthy sibling table remains eligible',
  );
});

test('Bug 2: start-time ownership/cleanup refusals return typed DEFERRED outcome for split and merge', () => {
  const splitOwner = Object.create(ManagedSplitWorkflowOwnershipMethods.prototype);
  const splitLogs = [];
  splitOwner.logger = {info: (msg, fields) => splitLogs.push({msg, fields})};
  splitOwner.now = () => NOW_MS;

  const splitRefusal = splitOwner.refuseSplitOwnershipAtStart(
    'wf-split-1',
    'p1',
    {
      refusal: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
      reason: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
      recordOwnerId: 'node-1-split',
      recordLeaseExpiresAt: NOW_MS + 20_000,
    },
    null,
  );
  assert.equal(splitRefusal.success, false);
  assert.equal(splitRefusal.state, PARTITION_TRANSITION_STATE.DEFERRED);
  assert.equal(splitRefusal.ownership, WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER);
  assert.equal(splitRefusal.reason, WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER);
  assert.equal(splitRefusal.retryScheduled, true);
  assert.equal(splitRefusal.nextAttemptAt, new Date(NOW_MS + 20_000).toISOString());
  assert.equal(splitLogs[0].fields.reason, WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER);

  const mergeOwner = Object.create(ManagedMergeWorkflowExecutionGateMethods.prototype);
  const mergeLogs = [];
  mergeOwner.logger = {info: (msg, fields) => mergeLogs.push({msg, fields})};
  mergeOwner.now = () => NOW_MS;

  const mergeRefusal = mergeOwner.refuseMergeOwnershipAtStart(
    'wf-merge-1',
    ['p1', 'p2'],
    {
      refusal: 'merge-target-cleanup-pending',
      reason: 'merge-target-cleanup-pending',
    },
    null,
  );
  assert.equal(mergeRefusal.success, false);
  assert.equal(mergeRefusal.state, PARTITION_TRANSITION_STATE.DEFERRED);
  assert.equal(mergeRefusal.ownership, 'merge-target-cleanup-pending');
  assert.equal(mergeRefusal.reason, 'merge-target-cleanup-pending');
  assert.equal(mergeRefusal.retryScheduled, true);
  assert.ok(Date.parse(mergeRefusal.nextAttemptAt) > NOW_MS);
  assert.equal(mergeLogs[0].fields.reason, 'merge-target-cleanup-pending');

  // Verify coordinator refusal outcome helper preserves typed precondition reasons.
  const outcome = buildManagedOwnershipRefusalOutcome({
    nowMs: NOW_MS,
    registration: {
      refusal: RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING,
      reason: RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING,
    },
  });
  assert.equal(outcome.state, PARTITION_TRANSITION_STATE.DEFERRED);
  assert.equal(outcome.reason, RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING);
  assert.ok(RecordProjectedWorkflowCoordinator);
  assert.ok(RECORD_CHANGE_OUTCOME);
});

test('Bug 2: ownership/cleanup deferral does not log L50 or burn split/merge budget', async () => {
  const errorLogs = [];
  const warnLogs = [];
  const executedSplits = [];
  const executedMerges = [];

  const manager = new PartitionSplitMergeManager({
    nodeId: 'node-1',
    now: () => NOW_MS,
    maxAutoExecuteSplitsPerEvaluation: 1,
    maxAutoExecuteMergesPerEvaluation: 1,
    logger: {
      info() {},
      debug() {},
      warn: (msg, fields) => warnLogs.push({msg, fields}),
      error: (msg, fields) => errorLogs.push({msg, fields}),
    },
    executeSplitCandidate: async (partitionId) => {
      executedSplits.push(partitionId);
      if (partitionId === 'p-contended') {
        return {
          success: false,
          partitionId,
          workflowId: 'wf-1',
          state: PARTITION_TRANSITION_STATE.DEFERRED,
          ownership: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
          reason: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
          retryScheduled: true,
          nextAttemptAt: new Date(NOW_MS + 10_000).toISOString(),
          retry: {nextAttemptAt: new Date(NOW_MS + 10_000).toISOString()},
        };
      }
      return {success: true, partitionId, workflowId: 'wf-2'};
    },
    executeMergeCandidate: async (candidate) => {
      executedMerges.push(candidate.leftId);
      if (candidate.leftId === 'm1-left') {
        return {
          success: false,
          sourcePartitionIds: [candidate.leftId, candidate.rightId],
          workflowId: 'wf-m1',
          state: PARTITION_TRANSITION_STATE.DEFERRED,
          ownership: 'merge-target-cleanup-pending',
          reason: 'merge-target-cleanup-pending',
          retryScheduled: true,
          nextAttemptAt: new Date(NOW_MS + 5_000).toISOString(),
          retry: {nextAttemptAt: new Date(NOW_MS + 5_000).toISOString()},
        };
      }
      return {success: true, leftId: candidate.leftId, rightId: candidate.rightId};
    },
  });
  manager.logger = {
    info() {},
    debug() {},
    warn: (msg, fields) => warnLogs.push({msg, fields}),
    error: (msg, fields) => errorLogs.push({msg, fields}),
  };

  try {
    const splitResults = {
      splitCandidates: ['p-contended', 'p-sibling'],
      executedSplits: [],
      splitDeferred: [],
      splitErrors: [],
    };
    await manager.executeSplitCandidatesWithinBudget(splitResults);
    assert.deepEqual(executedSplits, ['p-contended', 'p-sibling'],
      'contended split refusal must not burn budget and starve sibling partition');
    assert.equal(splitResults.executedSplits.length, 1);
    assert.equal(splitResults.splitErrors.length, 0, 'no split L50 error recorded');
    assert.equal(splitResults.splitDeferred.length, 1);
    assert.equal(splitResults.splitDeferred[0].reason, WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER);

    const mergeResults = {
      mergeCandidates: [
        {leftId: 'm1-left', rightId: 'm1-right'},
        {leftId: 'm2-left', rightId: 'm2-right'},
      ],
      executedMerges: [],
      mergeDeferred: [],
      mergeErrors: [],
    };
    await manager.executeMergeCandidatesWithinBudget(mergeResults);
    assert.deepEqual(executedMerges, ['m1-left', 'm2-left'],
      'contended merge refusal must not burn budget and starve sibling merge');
    assert.equal(mergeResults.executedMerges.length, 1);
    assert.equal(mergeResults.mergeErrors.length, 0, 'no merge L50 error recorded');
    assert.equal(mergeResults.mergeDeferred.length, 1);
    assert.equal(mergeResults.mergeDeferred[0].reason, 'merge-target-cleanup-pending');

    assert.equal(errorLogs.length, 0, 'zero L50 errors logged for ownership/cleanup deferrals');
    assert.ok(warnLogs.length >= 2, 'deferrals logged at warn level with typed reason');
  } finally {
    manager.shutdown();
  }
});
