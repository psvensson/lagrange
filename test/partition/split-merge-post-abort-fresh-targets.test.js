import assert from 'node:assert/strict';
import {test} from '../../src/test-helpers/tap.js';
import {
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from '../../src/partition/merge-ack-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {
  CONTROL_PLANE_MUTATION_OPERATION,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {
  TIMEOUT_BUDGET_CLASSIFICATION,
} from '../../src/control-plane/timeout-budget.js';
import {
  MERGE_TARGET_CLEANUP_PENDING,
} from '../../src/partition/managed-merge-target-cleanup.js';
import {
  FOUNDING_STATE,
  censusRowOf,
  readFoundingAnswer,
  refusalOfFoundingAnswer,
} from '../../src/partition/partition-placement-admission-decision.js';
import {UNIFIED_SERVICE_TYPE} from '../../src/constants/unified-service-lifecycle.js';
import {WORKFLOW_STEP} from '../../src/constants/workflow.js';
import {
  OPERATION_METADATA_KEY,
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-operation-progress.js';
import {
  PLACEMENT_REFUSAL,
  PLACEMENT_TRANSITION_KIND,
} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {foundingIntentIdOf} from '../../src/query/sql-query-engine-provisioning-admission-methods.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {
  FIXTURE_LEFT_PARTITION_ID,
  FIXTURE_RIGHT_PARTITION_ID,
  buildMergeWorkflow,
  createDefaultPartitionInfos,
} from './managed-merge-workflow-test-helpers.js';
import {
  openDescriptorRecordStore,
  openRecordStore,
  parsePartitionTransition,
  readAuthoritativelyFrom,
} from './workflow-record-sqlite-world.js';

const SOURCE = 'users-p1';
const TABLE_ID = 'tbl-users';

function buildActiveFounderCensusRows(partitionId, workflowId, nodeIds) {
  const foundingIntentId = foundingIntentIdOf(workflowId, partitionId);
  const replicaIds = nodeIds.map((nodeId) => `${partitionId}-${nodeId}`);
  const founderNodeIds = Object.fromEntries(
    nodeIds.map((nodeId, idx) => [replicaIds[idx], nodeId]),
  );
  const stamp = genesisStamp(replicaIds, founderNodeIds);
  return nodeIds.map((nodeId, idx) => censusRowOf({
    operation_id: `pl-${partitionId}-100-${idx}`,
    type: OperationType.ADD,
    partition_id: partitionId,
    entity_type: UNIFIED_SERVICE_TYPE.PARTITION,
    entity_id: partitionId,
    replica_id: replicaIds[idx],
    source_replica_id: null,
    target_node_id: nodeId,
    copy_source_node_id: null,
    target_claim_key: null,
    workflow_step: WORKFLOW_STEP.ACTIVE,
    status: ReplicaStatus.ACTIVE,
    completed_at: 2000,
    steps_history: JSON.stringify([{
      [OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP]: stamp,
      [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
        entryId: `entry-${partitionId}`,
        transitionKind: PLACEMENT_TRANSITION_KIND.FOUND,
        foundingIntentId,
      },
    }]),
  }));
}

test('split retry after FAILED cleanup mints fresh child IDs instead of hitting ALREADY_FOUNDED on retired founders',
  async (t) => {
    const store = await openDescriptorRecordStore(t, {partitions: [{partition_id: SOURCE}]});
    let planSeq = 0;
    const planSplit = async () => {
      planSeq += 1;
      return {
        medianKey: 'k50',
        leftPartition: {
          partitionId: `${TABLE_ID}_p_attempt${planSeq}_left`,
          keyRange: {start: null, end: 'k50'},
        },
        rightPartition: {
          partitionId: `${TABLE_ID}_p_attempt${planSeq}_right`,
          keyRange: {start: 'k50', end: null},
        },
      };
    };
    const clock = {now: 1000};
    const provisionedPartitionIds = [];
    const {workflow} = buildWorkflow({
      workflowOwnerId: 'owner-a',
      now: () => clock.now,
      cdcIntegrationService: store.cdcFor('owner-a'),
      getTableInfo: store.tablesRow,
      listTableInfos: () => [store.tablesRow()],
      getPartitionInfo: store.partitionRow,
      listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
      parsePartitionTransition,
      listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
      readCommittedGroupMembers: async (id) => [`${id}-r1`],
      deliverReplicaRemoval: async () => ({status: 'completed'}),
      provisionInitialTablePartition: async ({partitionId}) => {
        provisionedPartitionIds.push(partitionId);
      },
    });
    readAuthoritativelyFrom(workflow, store);
    workflow.buildManagedSplitPlan = planSplit;

    const first = await workflow.execute(SOURCE);
    assert.equal(first.success, true);
    const [left1, right1] = first.targetPartitionIds;
    assert.equal(left1, `${TABLE_ID}_p_attempt1_left`);
    assert.equal(right1, `${TABLE_ID}_p_attempt1_right`);

    // Attempt 1's founding ADD rows reached WORKFLOW_STEP.ACTIVE in replica_operations.
    const census = [
      ...buildActiveFounderCensusRows(left1, first.workflowId, ['n1', 'n2', 'n3']),
      ...buildActiveFounderCensusRows(right1, first.workflowId, ['n1', 'n2', 'n3']),
    ];
    const deadFoundingAnswer = readFoundingAnswer(census, {
      partitionId: left1,
      entityType: UNIFIED_SERVICE_TYPE.PARTITION,
      entityId: left1,
      foundingIntentId: foundingIntentIdOf(first.workflowId, left1),
    });
    assert.equal(deadFoundingAnswer.state, FOUNDING_STATE.FOUNDED,
      'retired Attempt 1 child still has ACTIVE founder ADD rows in replica_operations');
    const left1IntentId = foundingIntentIdOf(first.workflowId, left1);
    assert.equal(
      refusalOfFoundingAnswer(deadFoundingAnswer, left1IntentId)?.reason,
      PLACEMENT_REFUSAL.ALREADY_FOUNDED,
      'reusing Attempt 1 child ID would collide with ALREADY_FOUNDED',
    );

    // Abort Attempt 1 via pre-cutover source failure and finish aborted-child teardown.
    const meta1 = store.metadata();
    const ack = await workflow.acknowledgeSourceParticipant(first.workflowId, {
      participantKey: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
      status: SPLIT_ACK_STATUS.BACKFILL_FAILED,
      attempt: meta1.workflowAttempt,
      fenceToken: meta1.workflowFenceToken,
      acknowledgedAt: clock.now,
    });
    assert.equal(ack.result, 'accepted');
    await workflow.settleSplitOwnerLaneForWorkflow(first.workflowId);
    assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
    assert.deepEqual(store.metadata().splitDescriptorCleanup.pendingChildren, []);

    // Retry after FAILED cleanup must plan fresh child IDs with UNFOUNDED census state.
    clock.now += 1000;
    const second = await workflow.execute(SOURCE);
    assert.equal(second.success, true);
    const [left2, right2] = second.targetPartitionIds;
    assert.equal(planSeq, 2, 'retry after FAILED must re-plan fresh child IDs');
    assert.notEqual(left2, left1);
    assert.notEqual(right2, right1);
    assert.deepEqual(provisionedPartitionIds.slice(-2), [left2, right2]);
    for (const freshId of [left2, right2]) {
      const freshAnswer = readFoundingAnswer(census, {
        partitionId: freshId,
        entityType: UNIFIED_SERVICE_TYPE.PARTITION,
        entityId: freshId,
        foundingIntentId: foundingIntentIdOf(second.workflowId, freshId),
      });
      assert.equal(freshAnswer.state, FOUNDING_STATE.UNFOUNDED,
        `fresh child ${freshId} is UNFOUNDED in replica_operations`);
      assert.equal(
        refusalOfFoundingAnswer(freshAnswer, foundingIntentIdOf(second.workflowId, freshId)),
        null,
      );
    }
    assert.deepEqual(
      store.metadata().targetProvisioning,
      {[left2]: 'dispatched', [right2]: 'dispatched'},
    );
  });

test('split resolvePersistedSplitPlan returns null for FAILED but resumes DEFERRED and BLOCKED',
  async (t) => {
    const {workflow} = buildWorkflow({parsePartitionTransition});
    const makeTransition = (state) => ({
      state,
      metadata: {
        splitKey: 'm',
        targetPartitionIds: ['tbl-users_p_old_left', 'tbl-users_p_old_right'],
        targetProvisioning: {
          'tbl-users_p_old_left': 'dispatched',
          'tbl-users_p_old_right': 'none',
        },
      },
    });
    assert.equal(
      workflow.resolvePersistedSplitPlan(makeTransition(PARTITION_TRANSITION_STATE.FAILED), {}),
      null,
      'FAILED split must not reuse retired child IDs',
    );
    for (const state of [PARTITION_TRANSITION_STATE.DEFERRED, PARTITION_TRANSITION_STATE.BLOCKED]) {
      const resumed = workflow.resolvePersistedSplitPlan(makeTransition(state), {});
      assert.ok(resumed, `${state} split must still resume its persisted plan`);
      assert.equal(resumed.leftPartition.partitionId, 'tbl-users_p_old_left');
      assert.equal(resumed.rightPartition.partitionId, 'tbl-users_p_old_right');
    }
    t.pass();
  });

test('merge resolveMergedPartitionId mints fresh target after FAILED but reuses for DEFERRED and BLOCKED',
  async (t) => {
    const {workflow} = buildMergeWorkflow({});
    const oldTarget = `${TABLE_ID}_p_deadbeef_merged`;
    const makeTransition = (state) => ({
      state,
      metadata: {
        sourcePartitionIds: ['tbl-users-p1', 'tbl-users-p2'],
        targetPartitionIds: [oldTarget],
        targetProvisioning: {[oldTarget]: 'dispatched'},
      },
    });
    const afterFailed = workflow.resolveMergedPartitionId(
      TABLE_ID,
      makeTransition(PARTITION_TRANSITION_STATE.FAILED),
    );
    assert.notEqual(afterFailed, oldTarget, 'FAILED merge must mint a fresh target partition ID');
    assert.match(afterFailed, /^tbl-users_p_[0-9a-f]{8}_merged$/u);
    const census = buildActiveFounderCensusRows(oldTarget, 'merge-wf-1', ['n1', 'n2', 'n3']);
    assert.equal(
      readFoundingAnswer(census, {
        partitionId: afterFailed,
        entityType: UNIFIED_SERVICE_TYPE.PARTITION,
        entityId: afterFailed,
        foundingIntentId: foundingIntentIdOf('merge-wf-1', afterFailed),
      }).state,
      FOUNDING_STATE.UNFOUNDED,
    );
    for (const state of [PARTITION_TRANSITION_STATE.DEFERRED, PARTITION_TRANSITION_STATE.BLOCKED]) {
      assert.equal(
        workflow.resolveMergedPartitionId(TABLE_ID, makeTransition(state)),
        oldTarget,
        `${state} merge must continue reusing its persisted target partition ID`,
      );
    }
    t.pass();
  });

test('merge retry after FAILED is refused until aborted target teardown completes, then mints fresh ID',
  async (_t) => {
    const store = openRecordStore({
      partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
    });
    const clock = {now: 1000};
    let allowRemoval = false;
    const noTimers = {setTimeout: () => null, clearTimeout() {}};
    const {workflow} = buildMergeWorkflow({
      workflowOwnerId: 'owner-m',
      now: () => clock.now,
      cdcIntegrationService: store.cdcFor('owner-m'),
      getTableInfo: store.tablesRow,
      listTableInfos: () => [store.tablesRow()],
      getPartitionInfo: store.partitionRow,
      listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
      parsePartitionTransition,
      resolveActivePartitionVersion: (row) => Number(row?.active_partition_version) || 1,
      groupRetirementScheduler: noTimers,
      groupRetirementLeaseScheduler: noTimers,
      listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
      readCommittedGroupMembers: async (id) => [`${id}-r1`],
      deliverReplicaRemoval: async () => {
        if (!allowRemoval) {
          throw new Error('target node temporarily unreachable');
        }
        return {status: 'completed'};
      },
    });
    readAuthoritativelyFrom(workflow, store);

    const candidate = {
      leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
      rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
    };
    const first = await workflow.execute(candidate);
    assert.equal(first.success, true);
    const target1 = first.targetPartitionId;
    assert.ok(store.partitionRow(target1), 'Attempt 1 target descriptor exists');
    assert.deepEqual(store.metadata().mergeIssuedTargets, [target1]);

    // Abort Attempt 1 while replica removal fails transiently -> cleanup remains pending.
    const meta1 = store.metadata();
    await workflow.acknowledgeMergeSourceParticipant(first.workflowId, {
      participantKey: buildMergeSourceParticipantKey(FIXTURE_LEFT_PARTITION_ID),
      status: MERGE_ACK_STATUS.BACKFILL_FAILED,
      attempt: meta1.workflowAttempt,
      fenceToken: meta1.workflowFenceToken,
      acknowledgedAt: clock.now,
    });
    await workflow.settleMergeOwnerLaneForWorkflow(first.workflowId);
    assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
    assert.deepEqual(store.metadata().mergeTargetCleanup.pendingTargets, [target1]);
    assert.ok(store.partitionRow(target1), 'target1 row remains while teardown is incomplete');

    // Retry while teardown is pending MUST be refused (merge-target-cleanup-pending).
    clock.now += 1000;
    const blocked = await workflow.execute(candidate);
    assert.equal(blocked.success, false);
    assert.equal(blocked.reason, MERGE_TARGET_CLEANUP_PENDING);
    assert.equal(store.metadata().workflowAttempt, meta1.workflowAttempt,
      'refused retry must not supersede attempt 1 while target1 is unretired');
    assert.ok(store.partitionRow(target1), 'target1 row untouched by refused retry');

    // Allow replica removal, but simulate a non-throwing {success: false} DELETE refusal ->
    // teardown MUST NOT checkpoint cleanup or unblock retry while target1 row remains.
    allowRemoval = true;
    const origDelete = workflow.deleteSourcePartitionMetadata.bind(workflow);
    workflow.deleteSourcePartitionMetadata = async () => ({
      success: false,
      error: 'partitions leader unavailable for delete',
    });
    await workflow.teardownAbortedMergeTarget(
      first.workflowId,
      workflow.resolveWorkflowState(first.workflowId),
    );
    assert.ok(store.partitionRow(target1), 'target1 row remains after failed non-throwing delete');
    assert.deepEqual(store.metadata().mergeTargetCleanup.pendingTargets, [target1],
      'non-throwing delete failure must keep target1 pending in mergeTargetCleanup');
    clock.now += 1000;
    const stillBlocked = await workflow.execute(candidate);
    assert.equal(stillBlocked.success, false);
    assert.equal(stillBlocked.reason, MERGE_TARGET_CLEANUP_PENDING);

    // Restore delete and allow teardown to commit -> target1 deleted, pendingTargets becomes [].
    workflow.deleteSourcePartitionMetadata = origDelete;
    await workflow.teardownAbortedMergeTarget(
      first.workflowId,
      workflow.resolveWorkflowState(first.workflowId),
    );
    assert.equal(store.partitionRow(target1), null, 'target1 row deleted once teardown succeeds');
    assert.deepEqual(store.metadata().mergeTargetCleanup.pendingTargets, []);
    assert.deepEqual(store.metadata().mergeTargetCleanup.completedTargets, [target1]);

    // Retry now succeeds with a fresh target ID (no ALREADY_FOUNDED or overlapping epoch-2 rows).
    clock.now += 1000;
    const second = await workflow.execute(candidate);
    assert.equal(second.success, true);
    const target2 = second.targetPartitionId;
    assert.notEqual(target2, target1, 'post-cleanup merge retry must mint a fresh target ID');
    assert.equal(store.partitionRow(target1), null);
    assert.ok(store.partitionRow(target2));
    assert.equal(
      store.partitionIds().filter((id) => store.partitionRow(id)?.partition_version === 2).length,
      1,
      'only the fresh target exists at epoch 2',
    );
    const census = buildActiveFounderCensusRows(target1, first.workflowId, ['n1', 'n2', 'n3']);
    assert.equal(
      readFoundingAnswer(census, {
        partitionId: target2,
        entityType: UNIFIED_SERVICE_TYPE.PARTITION,
        entityId: target2,
        foundingIntentId: foundingIntentIdOf(second.workflowId, target2),
      }).state,
      FOUNDING_STATE.UNFOUNDED,
    );
  });

test('split DEFERRED -> ADMISSION_PENDING -> FAILED preserves issued children for cleanup before retry',
  async (t) => {
    const store = await openDescriptorRecordStore(t, {partitions: [{partition_id: SOURCE}]});
    let planSeq = 0;
    const planSplit = async () => {
      planSeq += 1;
      return {
        medianKey: 'k50',
        leftPartition: {
          partitionId: `${TABLE_ID}_p_def${planSeq}_left`,
          keyRange: {start: null, end: 'k50'},
        },
        rightPartition: {
          partitionId: `${TABLE_ID}_p_def${planSeq}_right`,
          keyRange: {start: 'k50', end: null},
        },
      };
    };
    const clock = {now: 1000};
    let provisionAttempt = 0;
    let failProbeInAttempt2 = false;
    const noTimers = {setTimeout: () => null, clearTimeout() {}};
    const {workflow} = buildWorkflow({
      workflowOwnerId: 'owner-d',
      now: () => clock.now,
      cdcIntegrationService: store.cdcFor('owner-d'),
      getTableInfo: store.tablesRow,
      listTableInfos: () => [store.tablesRow()],
      getPartitionInfo: store.partitionRow,
      listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
      parsePartitionTransition,
      groupRetirementScheduler: noTimers,
      groupRetirementLeaseScheduler: noTimers,
      listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
      readCommittedGroupMembers: async (id) => [`${id}-r1`],
      deliverReplicaRemoval: async () => ({status: 'completed'}),
      provisionInitialTablePartition: async () => {
        provisionAttempt += 1;
        if (provisionAttempt === 1) {
          throw Object.assign(new Error('Timed out waiting for routable partition service'), {
            timeoutClassification: {
              classification: TIMEOUT_BUDGET_CLASSIFICATION.PUBLICATION_WAIT_TIMEOUT,
            },
          });
        }
      },
    });
    readAuthoritativelyFrom(workflow, store);
    workflow.buildManagedSplitPlan = planSplit;
    const origProbe = workflow.probeChildProvisioningAdmissions.bind(workflow);
    workflow.probeChildProvisioningAdmissions = async (...args) => {
      if (failProbeInAttempt2) {
        failProbeInAttempt2 = false;
        throw Object.assign(new Error('Split absolute deadline exhausted'), {
          timeoutClassification: {
            classification: TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
          },
        });
      }
      return origProbe(...args);
    };

    // Attempt 1 inserts [left1, right1] at split_descriptor_attempt=1 then hits DEFERRED.
    const first = await workflow.execute(SOURCE);
    assert.equal(first.success, false);
    assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.DEFERRED);
    const attempt1 = store.metadata().workflowAttempt;
    const [left1, right1] = store.metadata().targetPartitionIds;
    assert.equal(store.partitionRow(left1).split_descriptor_attempt, attempt1);
    assert.equal(store.partitionRow(right1).split_descriptor_attempt, attempt1);
    assert.deepEqual(store.metadata().splitIssuedChildren, [left1, right1]);
    assert.deepEqual(
      store.metadata().splitIssuedChildAttempts,
      {[left1]: [attempt1], [right1]: [attempt1]},
    );

    // Attempt 2 resumes DEFERRED in ADMISSION_PENDING and fails BEFORE SPLIT_PREPARING.
    clock.now = Date.parse(store.metadata().retry.nextAttemptAt) + 1000;
    failProbeInAttempt2 = true;
    await assert.rejects(
      workflow.execute(SOURCE, {timeoutBudget: {remainingMs: () => 1}}),
      /Split absolute deadline exhausted/,
    );
    assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
    const attempt2 = store.metadata().workflowAttempt;
    assert.ok(attempt2 > attempt1, 'Attempt 2 must have a strictly greater workflowAttempt');
    assert.deepEqual(store.metadata().splitIssuedChildren, [left1, right1],
      'Attempt 2 must preserve previously-issued children across DEFERRED resume');
    assert.deepEqual(
      store.metadata().splitIssuedChildAttempts,
      {[left1]: [attempt1], [right1]: [attempt1]},
    );
    assert.deepEqual(store.metadata().splitDescriptorCleanup.pendingChildren, [left1, right1],
      'FAILED in ADMISSION_PENDING must still owe cleanup of Attempt 1 issued children');

    // Attempt 3 MUST be refused while Attempt 1 issued children remain uncleaned.
    clock.now += 1000;
    const blocked = await workflow.execute(SOURCE);
    assert.equal(blocked.success, false);
    assert.equal(blocked.reason, 'split-descriptor-cleanup-pending');
    assert.ok(store.partitionRow(left1), 'left1 still present before teardown');

    // Teardown under Attempt 2 deletes [left1, right1] using their attempt-1 descriptor intents.
    await workflow.teardownAbortedSplitChildren(
      store.metadata().workflowId,
      workflow.recoverWorkflowState(store.metadata().workflowId),
    );
    assert.equal(store.partitionRow(left1), null, 'left1 deleted by attempt-1 descriptor receipt');
    assert.equal(store.partitionRow(right1), null, 'right1 deleted by attempt-1 descriptor receipt');
    assert.deepEqual(store.metadata().splitDescriptorCleanup.pendingChildren, []);

    // Attempt 3 now replans fresh children with ZERO orphaned Attempt-1 rows at epoch 2.
    clock.now += 1000;
    const third = await workflow.execute(SOURCE);
    assert.equal(third.success, true);
    const [left3, right3] = third.targetPartitionIds;
    assert.equal(planSeq, 2);
    assert.notEqual(left3, left1);
    assert.notEqual(right3, right1);
    assert.deepEqual(
      store.partitionIds()
        .filter((id) => store.partitionRow(id)?.partition_version === 2)
        .sort(),
      [left3, right3].sort(),
    );
  });

test('split DEFERRED -> SPLIT_PREPARING partial descriptor upgrade -> FAILED cleans both attempts',
  async (t) => {
    const store = await openDescriptorRecordStore(t, {partitions: [{partition_id: SOURCE}]});
    let planSeq = 0;
    const planSplit = async () => {
      planSeq += 1;
      return {
        medianKey: 'k50',
        leftPartition: {
          partitionId: `${TABLE_ID}_p_part${planSeq}_left`,
          keyRange: {start: null, end: 'k50'},
        },
        rightPartition: {
          partitionId: `${TABLE_ID}_p_part${planSeq}_right`,
          keyRange: {start: 'k50', end: null},
        },
      };
    };
    const clock = {now: 1000};
    let provisionAttempt = 0;
    let failRightUpgrade = false;
    const noTimers = {setTimeout: () => null, clearTimeout() {}};
    const {workflow} = buildWorkflow({
      workflowOwnerId: 'owner-p',
      now: () => clock.now,
      cdcIntegrationService: store.cdcFor('owner-p'),
      getTableInfo: store.tablesRow,
      listTableInfos: () => [store.tablesRow()],
      getPartitionInfo: store.partitionRow,
      listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
      parsePartitionTransition,
      groupRetirementScheduler: noTimers,
      groupRetirementLeaseScheduler: noTimers,
      listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
      readCommittedGroupMembers: async (id) => [`${id}-r1`],
      deliverReplicaRemoval: async () => ({status: 'completed'}),
      provisionInitialTablePartition: async () => {
        provisionAttempt += 1;
        if (provisionAttempt === 1) {
          throw Object.assign(new Error('Timed out waiting for routable partition service'), {
            timeoutClassification: {
              classification: TIMEOUT_BUDGET_CLASSIFICATION.PUBLICATION_WAIT_TIMEOUT,
            },
          });
        }
      },
    });
    readAuthoritativelyFrom(workflow, store);
    workflow.buildManagedSplitPlan = planSplit;

    const first = await workflow.execute(SOURCE);
    assert.equal(first.success, false);
    const attempt1 = store.metadata().workflowAttempt;
    const [left1, right1] = store.metadata().targetPartitionIds;
    assert.equal(store.partitionRow(left1).split_descriptor_attempt, attempt1);
    assert.equal(store.partitionRow(right1).split_descriptor_attempt, attempt1);

    // Intercept ensureChildPartitionMetadata on Attempt 2 to upgrade left1 to attempt2
    // and then crash before upgrading right1 (leaving left1=attempt2, right1=attempt1).
    const origEnsure = workflow.ensureChildPartitionMetadata.bind(workflow);
    workflow.ensureChildPartitionMetadata = async (args) => {
      if (failRightUpgrade) {
        failRightUpgrade = false;
        await workflow.getControlPlaneSystemTableGateway().submitMutation({
          operation: CONTROL_PLANE_MUTATION_OPERATION.UPDATE,
          tableName: 'partitions',
          whereClause: {
            table_id: args.leftPartitionMetadata.table_id,
            split_descriptor_attempt: attempt1,
            partition_id: left1,
          },
          data: {split_descriptor_attempt: args.leftPartitionMetadata.split_descriptor_attempt},
        }, workflow.buildManagedSplitMutationOptions());
        throw Object.assign(new Error('Split absolute deadline exhausted mid-ensure'), {
          timeoutClassification: {
            classification: TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
          },
        });
      }
      return origEnsure(args);
    };

    clock.now = Date.parse(store.metadata().retry.nextAttemptAt) + 1000;
    failRightUpgrade = true;
    await assert.rejects(
      workflow.execute(SOURCE, {timeoutBudget: {remainingMs: () => 1}}),
      /Split absolute deadline exhausted mid-ensure/,
    );
    assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
    const attempt2 = store.metadata().workflowAttempt;
    assert.ok(attempt2 > attempt1);
    assert.equal(store.partitionRow(left1).split_descriptor_attempt, attempt2);
    assert.equal(store.partitionRow(right1).split_descriptor_attempt, attempt1);
    assert.deepEqual(store.metadata().splitIssuedChildAttempts, {
      [left1]: [attempt1, attempt2],
      [right1]: [attempt1, attempt2],
    });

    // Teardown finalizes attempts [attempt1, attempt2] in ascending order -> both deleted!
    await workflow.teardownAbortedSplitChildren(
      store.metadata().workflowId,
      workflow.recoverWorkflowState(store.metadata().workflowId),
    );
    assert.equal(store.partitionRow(left1), null, 'left1 at attempt2 deleted cleanly');
    assert.equal(store.partitionRow(right1), null, 'right1 at attempt1 deleted cleanly');
    assert.deepEqual(store.metadata().splitDescriptorCleanup.pendingChildren, []);
    const dispositions = Object.fromEntries(
      store.metadata().splitDescriptorCleanup.receipts.map((r) => [
        `${r.partitionId}#${r.workflowAttempt}`,
        r.disposition,
      ]),
    );
    assert.deepEqual(dispositions, {
      [`${left1}#${attempt1}`]: 'superseded',
      [`${left1}#${attempt2}`]: 'deleted',
      [`${right1}#${attempt1}`]: 'deleted',
      [`${right1}#${attempt2}`]: 'absent',
    });

    // Attempt 3 succeeds with fresh children.
    clock.now += 1000;
    const third = await workflow.execute(SOURCE);
    assert.equal(third.success, true);
    assert.equal(planSeq, 2);
    assert.notEqual(third.targetPartitionIds[0], left1);
    assert.notEqual(third.targetPartitionIds[1], right1);
  });
