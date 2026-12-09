/**
 * Guard tests for ManagedMergeWorkflow admission gating and lifecycle
 * start: admission refusals (non-adjacent, over-threshold, already in
 * transition, critical partition, missing leadership), and the durable
 * lifecycle progression ADMISSION_PENDING -> MERGE_PREPARING ->
 * MERGE_BACKFILLING with target provisioning and per-source replication
 * start.
 */

import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';
import {TABLES} from '../../src/constants/index.js';
import {
  MANAGED_MERGE_ERROR_MSG,
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  SPLIT_MERGE_ID,
} from '../../src/partition/partition-constants.js';
import {
  MERGE_ACK_STATUS,
  MERGE_PARTICIPANT_PREFIX,
} from '../../src/partition/merge-ack-constants.js';
import {
  STORAGE_ADMISSION_DECISION_TYPE,
} from '../../src/rebalancer/storage-admission-constants.js';
import {
  TIMEOUT_BUDGET_CLASSIFICATION,
  createTimeoutBudget,
  createTimeoutBudgetError,
} from '../../src/control-plane/timeout-budget.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  createAdmissionResult,
} from './managed-split-workflow-test-helpers.js';
import {
  FIXTURE_LEFT_PARTITION_ID,
  FIXTURE_RIGHT_PARTITION_ID,
  FIXTURE_TABLE_ID,
  FIXTURE_TABLE_NAME,
  buildMergeWorkflow,
  createDefaultPartitionInfos,
} from './managed-merge-workflow-test-helpers.js';

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'test-node'}});
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

function buildMergeCandidate() {
  return {
    leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
    rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
  };
}

function findTransitionStates(updateCalls) {
  return updateCalls
    .filter((call) => call.tableName === TABLES.TABLES)
    .map((call) => call.data.partition_transition_state)
    .filter(Boolean);
}

const NON_RETRYABLE_EXECUTION_ERROR =
  'non-retryable merge execution failure';

test('managed merge - successful start runs the durable lifecycle in ' +
    'order and starts both source mirrors', async (t) => {
  const fixture = buildMergeWorkflow();
  const result = await fixture.workflow.execute(buildMergeCandidate());

  t.equal(result.success, true);
  t.same(result.sourcePartitionIds, [
    FIXTURE_LEFT_PARTITION_ID,
    FIXTURE_RIGHT_PARTITION_ID,
  ]);
  t.equal(result.targetVersion, 2);
  t.ok(result.targetPartitionId.startsWith(
    `${FIXTURE_TABLE_ID}${SPLIT_MERGE_ID.PARTITION_SEPARATOR}`,
  ));
  t.ok(result.targetPartitionId.endsWith(SPLIT_MERGE_ID.MERGED_SUFFIX));

  const transitionStates = findTransitionStates(fixture.updateCalls);
  const preparingIndex = transitionStates.indexOf(
    PARTITION_TRANSITION_STATE.MERGE_PREPARING,
  );
  const backfillingIndex = transitionStates.indexOf(
    PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
  );
  t.equal(transitionStates[0],
    PARTITION_TRANSITION_STATE.ADMISSION_PENDING);
  t.ok(preparingIndex > 0);
  t.ok(backfillingIndex > preparingIndex);

  // Merged descriptor collapses the two source ranges at the next epoch.
  const partitionInsert = fixture.insertCalls.find(
    (call) => call.tableName === TABLES.PARTITIONS,
  );
  t.ok(partitionInsert);
  t.equal(partitionInsert.row.partition_id, result.targetPartitionId);
  t.equal(partitionInsert.row.partition_key_start, null);
  t.equal(partitionInsert.row.partition_key_end, null);
  t.equal(partitionInsert.row.partition_version, 2);

  // Target raft group provisioned before source replication starts.
  t.equal(fixture.provisionCalls.length, 1);
  t.equal(
    fixture.provisionCalls[0].partitionId,
    result.targetPartitionId,
  );

  t.equal(fixture.provisionCalls[0].partitionWorkflowId, result.workflowId,
    'the durable merge owner names the target provisioning');

  // Both sources received the merge replication start with fan-in
  // metadata pointing at the single merged target.
  t.equal(fixture.startMergeCalls.length, 2);
  t.same(
    fixture.startMergeCalls.map((call) => call.partitionId).sort(),
    [FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID],
  );
  for (const startCall of fixture.startMergeCalls) {
    t.same(
      startCall.transitionMetadata[
        PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS
      ],
      [FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID],
    );
    t.same(
      startCall.transitionMetadata[
        PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS
      ],
      [result.targetPartitionId],
    );
  }

  // TARGET_PROVISIONED participant ack persisted durably.
  const persistedMetadata = JSON.parse(
    fixture.durableTableRow.partition_transition_metadata,
  );
  const participants = persistedMetadata[
    PARTITION_TRANSITION_METADATA_FIELD.PARTICIPANTS
  ];
  t.equal(
    participants[MERGE_PARTICIPANT_PREFIX.MERGED_TARGET].status,
    MERGE_ACK_STATUS.TARGET_PROVISIONED,
  );
});

test('managed merge - refuses non-adjacent source partitions', async (t) => {
  const partitionInfos = createDefaultPartitionInfos();
  partitionInfos[FIXTURE_RIGHT_PARTITION_ID].partition_key_start = 'zzz';
  const fixture = buildMergeWorkflow({partitionInfos});

  await t.rejects(
    fixture.workflow.execute(buildMergeCandidate()),
    new Error(MANAGED_MERGE_ERROR_MSG.NOT_ADJACENT),
  );
  t.equal(fixture.startMergeCalls.length, 0);
});

test('managed merge - refuses identical or missing source ids', async (t) => {
  const fixture = buildMergeWorkflow();

  t.throws(
    () => fixture.workflow.execute({
      leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
      rightPartitionId: FIXTURE_LEFT_PARTITION_ID,
    }),
    new Error(MANAGED_MERGE_ERROR_MSG.SOURCE_PARTITIONS_REQUIRED),
  );
  t.throws(
    () => fixture.workflow.execute({
      leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
    }),
    new Error(MANAGED_MERGE_ERROR_MSG.SOURCE_PARTITIONS_REQUIRED),
  );
});

test('managed merge - refuses source partitions from different tables',
  async (t) => {
    const partitionInfos = createDefaultPartitionInfos();
    partitionInfos[FIXTURE_RIGHT_PARTITION_ID].table_id = 'tbl-other';
    const fixture = buildMergeWorkflow({partitionInfos});

    await t.rejects(
      fixture.workflow.execute(buildMergeCandidate()),
      new Error(MANAGED_MERGE_ERROR_MSG.TABLE_MISMATCH),
    );
  });

test('managed merge - refuses while another transition is in progress',
  async (t) => {
    const fixture = buildMergeWorkflow({
      parsePartitionTransition: () => ({
        state: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
        metadata: {},
      }),
    });

    await t.rejects(
      fixture.workflow.execute(buildMergeCandidate()),
      new Error(MANAGED_MERGE_ERROR_MSG.ALREADY_IN_PROGRESS),
    );
    t.equal(fixture.startMergeCalls.length, 0);
  });

test('managed merge - refuses when combined size exceeds the merge ' +
    'threshold', async (t) => {
  const fixture = buildMergeWorkflow({
    mergeStorageThresholdBytes: 100,
  });

  await t.rejects(
    fixture.workflow.execute(buildMergeCandidate()),
    new Error(MANAGED_MERGE_ERROR_MSG.OVER_THRESHOLD),
  );
  t.equal(fixture.updateCalls.length, 0);
});

test('managed merge - refuses critical system partitions', async (t) => {
  const fixture = buildMergeWorkflow({
    isSystemTablePartitionId: (partitionId) =>
      partitionId === FIXTURE_LEFT_PARTITION_ID,
  });

  await t.rejects(
    fixture.workflow.execute(buildMergeCandidate()),
    new Error(MANAGED_MERGE_ERROR_MSG.CRITICAL_PARTITION),
  );
});

test('managed merge - requires local leadership of the left source',
  async (t) => {
    const fixture = buildMergeWorkflow({
      isLocalManagedMergeLeader: () => false,
    });

    await t.rejects(
      fixture.workflow.execute(buildMergeCandidate()),
      new Error(MANAGED_MERGE_ERROR_MSG.LEADER_REQUIRED),
    );
  });

test('managed merge - denied capacity admission persists a retryable ' +
    'deferral instead of starting', async (t) => {
  const fixture = buildMergeWorkflow({
    storageAdmissionService: {
      async checkSplit() {
        return createAdmissionResult({
          allowed: false,
          decisionType: STORAGE_ADMISSION_DECISION_TYPE.DEFERRED,
          eligibleNodeIds: [],
          blockingReasons: ['capacity'],
        });
      },
    },
  });

  const result = await fixture.workflow.execute(buildMergeCandidate());
  t.equal(result.success, false);
  t.equal(result.state, PARTITION_TRANSITION_STATE.DEFERRED);
  t.ok(result.retry?.nextAttemptAt);
  t.equal(fixture.startMergeCalls.length, 0);
  t.equal(fixture.provisionCalls.length, 0);
  t.equal(
    fixture.durableTableRow.partition_transition_state,
    PARTITION_TRANSITION_STATE.DEFERRED,
  );
});

test('managed merge - candidate aliases {leftId, rightId} are accepted',
  async (t) => {
    const fixture = buildMergeWorkflow();
    const result = await fixture.workflow.execute({
      leftId: FIXTURE_LEFT_PARTITION_ID,
      rightId: FIXTURE_RIGHT_PARTITION_ID,
    });
    t.equal(result.success, true);
    t.equal(result.tableName, FIXTURE_TABLE_NAME);
  });

test('managed merge - missing workflow uses explicit unavailable state while ' +
    'preserving public failure outcomes', async (t) => {
  const fixture = buildMergeWorkflow();
  const missingWorkflowId = 'missing-merge-workflow';

  await t.rejects(
    fixture.workflow.advanceMergePhase(
      missingWorkflowId,
      PARTITION_TRANSITION_STATE.MERGE_PREPARING,
    ),
    new Error(MANAGED_MERGE_ERROR_MSG.WORKFLOW_NOT_FOUND),
  );
  t.equal(await fixture.workflow.abortMergeOnSourceFailure(
    missingWorkflowId,
    MERGE_ACK_STATUS.SNAPSHOT_FAILED,
  ), false);
  t.equal(await fixture.workflow.applyMergeCutoverIfReady(
    missingWorkflowId,
  ), false);
  t.equal(await fixture.workflow.finalizeMergeDissolutionIfReady(
    missingWorkflowId,
  ), false);
  t.equal(await fixture.workflow.completeMergeTerminalIfDissolved(
    missingWorkflowId,
  ), false);
  await fixture.workflow.settleMergeOwnerLaneForWorkflow(missingWorkflowId);
  t.pass('missing owner lane settles without creating workflow state');
});

test('managed merge - non-retryable post-admission failure still persists ' +
    'FAILED and rethrows', async (t) => {
  const fixture = buildMergeWorkflow({
    startMergeReplicationOnSourcePartition: async () => {
      throw new Error(NON_RETRYABLE_EXECUTION_ERROR);
    },
  });

  await t.rejects(
    fixture.workflow.execute(buildMergeCandidate()),
    new Error(NON_RETRYABLE_EXECUTION_ERROR),
  );
  t.equal(
    fixture.durableTableRow.partition_transition_state,
    PARTITION_TRANSITION_STATE.FAILED,
  );
  const failure = JSON.parse(
    fixture.durableTableRow.partition_transition_metadata,
  )[PARTITION_TRANSITION_METADATA_FIELD.FAILURE];
  t.equal(failure.message, NON_RETRYABLE_EXECUTION_ERROR);
  t.equal(failure.retryable, undefined);
});

test('managed merge - fails closed at binding time when required topology ' +
    'bindings are absent', (t) => {
  const {ManagedMergeWorkflow} = t.context || {};
  void ManagedMergeWorkflow;
  t.throws(
    () => buildMergeWorkflow({
      resolveProvisionTargetNodeIds: null,
    }),
    /resolveProvisionTargetNodeIds/,
    'missing required merge topology binding throws at construction',
  );
  t.throws(
    () => buildMergeWorkflow({
      startMergeReplicationOnSourcePartition: null,
    }),
    /startMergeReplicationOnSourcePartition/,
    'missing required merge effect binding throws at construction',
  );
  t.end();
});

test('managed merge defers internal ABSOLUTE_DEADLINE_EXHAUSTED timeouts but preserves ' +
    'caller timeoutBudget TIMEOUT rejection', async (t) => {
  const buildDeadlineError = () => {
    const budget = createTimeoutBudget({configuredBudgetMs: 100, now: () => 1_000});
    return createTimeoutBudgetError({
      budget,
      classification: TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
      now: () => 1_100,
    });
  };
  const internalFixture = buildMergeWorkflow({
    provisionInitialTablePartition: async () => {
      throw buildDeadlineError();
    },
  });
  const deferredResult = await internalFixture.workflow.execute(buildMergeCandidate());
  t.equal(deferredResult.success, false);
  t.equal(deferredResult.state, PARTITION_TRANSITION_STATE.DEFERRED,
    'internal merge attempt deadline exhaustion defers cleanly to DEFERRED');
  t.equal(internalFixture.durableTableRow.partition_transition_state,
    PARTITION_TRANSITION_STATE.DEFERRED,
    'durable table row persists DEFERRED rather than FAILED');

  const callerFixture = buildMergeWorkflow({
    provisionInitialTablePartition: async () => {
      throw buildDeadlineError();
    },
  });
  const callerBudget = createTimeoutBudget({configuredBudgetMs: 100, now: () => 1_000});
  await t.rejects(
    callerFixture.workflow.execute(buildMergeCandidate(), {timeoutBudget: callerBudget}),
    {errorCode: 'TIMEOUT'},
    'explicit caller-owned timeoutBudget expiry still rejects with errorCode TIMEOUT',
  );
});

test('managed merge strips partition_transition_metadata from ' +
  'provisionInitialTablePartition tableMetadata', async (t) => {
  const provisionedContexts = [];
  const fixture = buildMergeWorkflow({
    durableTableRow: {
      table_id: FIXTURE_TABLE_ID,
      table_name: FIXTURE_TABLE_NAME,
      schema_definition: JSON.stringify({
        columns: [{name: 'id', type: 'TEXT', primaryKey: true}],
      }),
      partition_key: 'id',
      table_policies: JSON.stringify({targetReplicaCount: 3}),
      partition_count: 2,
      active_partition_version: 1,
      pending_partition_version: null,
      partition_transition_state: null,
      partition_transition_metadata: null,
      partition_transition_generation: 4,
      created_at: 100,
      updated_at: 200,
    },
    provisionInitialTablePartition: async (context) => {
      provisionedContexts.push(context);
    },
  });

  const result = await fixture.workflow.execute(buildMergeCandidate());
  t.equal(result.success, true, 'merge preparation succeeds');
  t.equal(provisionedContexts.length, 1, 'merged target was provisioned');
  const meta = provisionedContexts[0].tableMetadata;
  t.ok(meta, 'projected tableMetadata is passed to merge target provisioning');
  t.equal('partition_transition_metadata' in meta, false,
    'partition_transition_metadata is excluded');
  t.equal('pending_partition_version' in meta, false,
    'pending_partition_version is excluded');
  t.equal('partition_transition_state' in meta, false,
    'partition_transition_state is excluded');
  t.equal('partition_transition_generation' in meta, false,
    'partition_transition_generation is excluded');
  t.equal(meta.table_id, FIXTURE_TABLE_ID);
  t.equal(meta.table_name, FIXTURE_TABLE_NAME);
  t.ok(meta.schema_definition, 'schema_definition is preserved');
  t.ok(Buffer.byteLength(JSON.stringify(meta)) < 2048,
    'projected merge bootstrap tableMetadata stays well below 2 KB');
});
