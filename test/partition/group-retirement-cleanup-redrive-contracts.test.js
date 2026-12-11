/**
 * Regression witnesses for Round 2 Blocker B6:
 *   - R2-A: acknowledgeAbortedSplitDescriptor uncommitted receipt retries;
 *     RECEIPT_CONFLICT and DECISION_MOVED do not.
 *   - R2-B: submitSplitSiblingDescriptor uncommitted receipt retries;
 *     SIBLING_PLAN_MISMATCH and SHUT_DOWN do not.
 *   - R2-C: finalizeAbortedSplitChild transient failure retries;
 *     SHUT_DOWN and retryable=false do not.
 *   - R2-D: dissolveSplitSourcePartition DISSOLUTION_WITNESS_MISSING
 *     (zero rows and null) retries; SHUT_DOWN does not.
 *   - R2-E / R2-E2: teardownAbortedMergeTarget and dissolveMergeSourcePartition
 *     DISSOLUTION_WITNESS_MISSING retry; SHUT_DOWN does not.
 *   - R2-F: Attempt 1 incomplete member retirement -> Attempt 2 retires replica
 *     then hits DISSOLUTION_WITNESS_MISSING stays tracked (not settled), AND
 *     runSplitAbortStep 'did not reach FAILED' stays tracked.
 *   - Native programming errors (TypeError, ReferenceError, RangeError,
 *     SyntaxError) and terminal typed distributed failures (bare or wrapped in
 *     UNCONFIRMED via recordChangeRefusedError / claimWorkflow) never enter
 *     groupRetirementRedrive and resolve persisted retryable=false.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {TABLES} from '../../src/constants/index.js';
import {CDC_ERROR_CODE} from '../../src/cdc/cdc-constants.js';
import {QUERY_RESULT_BUDGET_ERROR_CODE} from '../../src/query/query-result-budget.js';
import {
  ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {
  MERGE_ACK_STATUS,
  MERGE_PARTICIPANT_PREFIX,
  buildMergeSourceParticipantKey,
} from '../../src/partition/merge-ack-constants.js';
import {
  RECORD_CHANGE_OUTCOME,
  recordChangeRefusedError,
} from '../../src/partition/managed-workflow-record-store.js';
import {
  isRetryableDescriptorCleanupResult,
  isRetryableManagedSplitExecutionFailure,
  resolvePersistedFailureRetryableField,
} from '../../src/partition/managed-split-retry-policy.js';
import {
  assertWorkflowRecordHeld,
} from '../../src/partition/managed-workflow-ownership-core.js';
import {
  reportGroupRetirementFailure,
} from '../../src/partition/group-retirement-redrive.js';
import {
  SIBLING_DESCRIPTOR_ACTION,
} from '../../src/partition/partition-sibling-descriptor-effect.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {
  FIXTURE_LEFT_PARTITION_ID,
  FIXTURE_RIGHT_PARTITION_ID,
  buildMergeWorkflow,
  createDefaultPartitionInfos,
} from './managed-merge-workflow-test-helpers.js';
import {
  openRecordStore,
  openView,
  parsePartitionTransition,
  readAuthoritativelyFrom,
  recordingLogger,
} from './workflow-record-sqlite-world.js';

const TABLE_ID = 'tbl-users';
const SOURCE = 'users-p1';
const CHILD_LEFT = 'users-p1-left';
const CHILD_RIGHT = 'users-p1-right';
const SIBLING_ID = 'users-p-sibling';
const MERGE_TARGET = 'users-merged-target';
const NO_TIMERS = Object.freeze({setTimeout: () => null, clearTimeout() {}});

function createManualScheduler() {
  const pending = new Set();
  return {
    pending,
    setTimeout(callback, delayMs) {
      const timer = {callback, delayMs};
      pending.add(timer);
      return timer;
    },
    clearTimeout(timer) {
      pending.delete(timer);
    },
    fireAll() {
      for (const timer of [...pending]) {
        pending.delete(timer);
        timer.callback();
      }
    },
  };
}

async function flushTurns(count = 30) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function buildWorkflowHarness(builder, ownerId, cdcName, store, clock, overrides = {}) {
  const view = openView(store);
  const log = recordingLogger();
  const scheduler = createManualScheduler();
  const built = builder({
    cdcIntegrationService: store.cdcFor(cdcName),
    getTableInfo: () => view.row(),
    listTableInfos: () => view.list(),
    getPartitionInfo: (id) => store.partitionRow(id),
    listTablePartitionRows: () => store.partitionIds().map((id) => store.partitionRow(id)),
    listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
    readCommittedGroupMembers: async (id) => ({
      replicaIds: [`${id}-r1`], nodeIdsByReplicaId: {[`${id}-r1`]: 'n1'},
    }),
    deliverReplicaRemoval: async () => ({status: 'completed'}),
    parsePartitionTransition,
    logger: log.logger,
    now: () => clock.now,
    groupRetirementScheduler: scheduler,
    groupRetirementLeaseScheduler: NO_TIMERS,
    ...overrides,
  });
  built.workflow.workflowOwnerId = ownerId;
  readAuthoritativelyFrom(built.workflow, store);
  return {...built, scheduler, view, log};
}

function buildSplitHarness(store, clock, overrides = {}) {
  return buildWorkflowHarness(
    buildWorkflow, 'owner-split-b6', 'split-owner', store, clock, overrides,
  );
}

function buildMergeHarness(store, clock, overrides = {}) {
  return buildWorkflowHarness(
    buildMergeWorkflow, 'owner-merge-b6', 'merge-owner', store, clock, overrides,
  );
}

function openFailedSplitChildCase(workflowId, clock) {
  const store = openRecordStore({
    partitions: [{partition_id: SOURCE}, {partition_id: CHILD_LEFT}, {partition_id: CHILD_RIGHT}],
  });
  const harness = buildSplitHarness(store, clock);
  seedSplitRecord(store, harness.workflow.workflowOwnerId, {
    workflowId,
    status: PARTITION_TRANSITION_STATE.FAILED,
    pendingChildren: [CHILD_LEFT],
    receipts: [childReceipt(workflowId, CHILD_RIGHT, 'deleted')],
  });
  return {...harness, store, live: harness.workflow.resolveWorkflowState(workflowId)};
}

function seedSplitRecord(store, ownerId, {
  workflowId,
  status,
  workflowAttempt = 1,
  fenceToken = 1,
  pendingChildren = [],
  pendingSiblings = [],
  receipts = [],
  splitIssuedSiblings = [],
  sourceStatus = SPLIT_ACK_STATUS.SNAPSHOT_FAILED,
  extraMetadata = {},
}) {
  const participants = {
    [SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION]: {
      workflowId,
      participantId: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
      participantKey: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
      status: sourceStatus,
      fenceToken,
      acknowledgedAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
    },
    [SPLIT_PARTICIPANT_PREFIX.LEFT_CHILD]: {
      workflowId,
      participantId: SPLIT_PARTICIPANT_PREFIX.LEFT_CHILD,
      participantKey: SPLIT_PARTICIPANT_PREFIX.LEFT_CHILD,
      status: SPLIT_ACK_STATUS.CHILD_PROVISIONED,
      fenceToken,
      acknowledgedAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
    },
    [SPLIT_PARTICIPANT_PREFIX.RIGHT_CHILD]: {
      workflowId,
      participantId: SPLIT_PARTICIPANT_PREFIX.RIGHT_CHILD,
      participantKey: SPLIT_PARTICIPANT_PREFIX.RIGHT_CHILD,
      status: SPLIT_ACK_STATUS.CHILD_PROVISIONED,
      fenceToken,
      acknowledgedAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
    },
  };
  const issuedChildren = [CHILD_LEFT, CHILD_RIGHT];
  const metadata = {
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: workflowId,
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ATTEMPT]: workflowAttempt,
    [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]: SOURCE,
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: issuedChildren,
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
    splitDescriptorBaseVersion: 1,
    splitIssuedChildren: issuedChildren,
    splitIssuedSiblings,
    participants,
    workflowOwnerId: ownerId,
    workflowFenceToken: fenceToken,
    workflowLeaseExpiresAt: 61_000,
    ...(status === PARTITION_TRANSITION_STATE.FAILED ? {
      splitDescriptorCleanup: {
        tableId: TABLE_ID,
        workflowAttempt,
        decisionFence: fenceToken,
        pendingChildren,
        pendingSiblings,
        receipts,
      },
    } : {}),
    ...extraMetadata,
  };
  store.db.prepare(
    'UPDATE tables SET partition_transition_state = ?, ' +
    'partition_transition_metadata = ?, partition_transition_generation = 1 ' +
    'WHERE table_id = ?',
  ).run(status, JSON.stringify(metadata), TABLE_ID);
}

function seedMergeRecord(store, ownerId, {
  workflowId,
  status,
  workflowAttempt = 1,
  fenceToken = 1,
  pendingTargets = [MERGE_TARGET],
}) {
  const leftKey = buildMergeSourceParticipantKey(FIXTURE_LEFT_PARTITION_ID);
  const rightKey = buildMergeSourceParticipantKey(FIXTURE_RIGHT_PARTITION_ID);
  const participants = {
    [leftKey]: {
      workflowId, participantId: leftKey, participantKey: leftKey,
      status: MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED,
      fenceToken, acknowledgedAt: 1000, createdAt: 1000, updatedAt: 1000,
    },
    [rightKey]: {
      workflowId, participantId: rightKey, participantKey: rightKey,
      status: MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED,
      fenceToken, acknowledgedAt: 1000, createdAt: 1000, updatedAt: 1000,
    },
    [MERGE_PARTICIPANT_PREFIX.MERGED_TARGET]: {
      workflowId,
      participantId: MERGE_PARTICIPANT_PREFIX.MERGED_TARGET,
      participantKey: MERGE_PARTICIPANT_PREFIX.MERGED_TARGET,
      status: MERGE_ACK_STATUS.TARGET_PROVISIONED,
      fenceToken, acknowledgedAt: 1000, createdAt: 1000, updatedAt: 1000,
    },
  };
  const metadata = {
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: workflowId,
    [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ATTEMPT]: workflowAttempt,
    [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS]: [
      FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID,
    ],
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [MERGE_TARGET],
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
    mergeIssuedTargets: [MERGE_TARGET],
    participants,
    workflowOwnerId: ownerId,
    workflowFenceToken: fenceToken,
    workflowLeaseExpiresAt: 61_000,
    ...(status === PARTITION_TRANSITION_STATE.FAILED ? {
      mergeTargetCleanup: {
        tableId: TABLE_ID,
        workflowAttempt,
        decisionFence: fenceToken,
        pendingTargets,
        completedTargets: [],
      },
    } : {}),
  };
  store.db.prepare(
    'UPDATE tables SET partition_transition_state = ?, ' +
    'partition_transition_metadata = ?, partition_transition_generation = 1 ' +
    'WHERE table_id = ?',
  ).run(status, JSON.stringify(metadata), TABLE_ID);
}

function childReceipt(workflowId, partitionId, disposition = 'deleted', workflowAttempt = 1) {
  return {
    action: 'finalizeChild',
    tableId: TABLE_ID,
    workflowId,
    workflowAttempt,
    partitionId,
    disposition,
  };
}

function interceptPartitionDelete(workflow, handler) {
  const gateway = workflow.getControlPlaneSystemTableGateway();
  const realSubmit = gateway.submitMutation.bind(gateway);
  gateway.submitMutation = async (mutation, options) => {
    if (mutation?.tableName === TABLES.PARTITIONS) {
      return handler(mutation, options, realSubmit);
    }
    return realSubmit(mutation, options);
  };
}

test('R2-A: teardownAbortedSplitChild tracks uncommitted cleanup receipt ' +
  'and rejects RECEIPT_CONFLICT without entering redrive', async () => {
  const workflowId = 'wf-r2-a';
  const clock = {now: 2000};
  const {workflow, scheduler, store, live} = openFailedSplitChildCase(workflowId, clock);

  let deleteResult = {
    success: true,
    partitionResult: {
      success: true,
      committed: false,
      splitDescriptorReceipt: childReceipt(workflowId, CHILD_LEFT, 'deleted'),
    },
  };
  interceptPartitionDelete(workflow, async () => deleteResult);

  await workflow.teardownAbortedSplitChild(workflowId, live, CHILD_LEFT);
  await flushTurns();
  const tracked = workflow.groupRetirementRedrive.unacknowledged();
  assert.equal(tracked.length, 1, 'uncommitted receipt stays tracked in groupRetirementRedrive');
  assert.equal(tracked[0].partitionId, CHILD_LEFT);
  assert.equal(tracked[0].attempts, 2, 'immediate FAILED_ACK redrive ran');
  assert.equal(scheduler.pending.size, 1, 'fallback timer armed for uncommitted receipt');

  // Once a committed receipt arrives on retry, the tracked entry settles cleanly.
  deleteResult = {
    success: true,
    partitionResult: {
      success: true,
      committed: true,
      logIndex: 4,
      term: 1,
      splitDescriptorReceipt: childReceipt(workflowId, CHILD_LEFT, 'deleted'),
    },
  };
  scheduler.fireAll();
  await flushTurns();
  assert.deepEqual(workflow.groupRetirementRedrive.unacknowledged(), [],
    'committed receipt settles groupRetirementRedrive');
  assert.deepEqual(store.metadata().splitDescriptorCleanup.pendingChildren, []);

  // Negative controls: RECEIPT_CONFLICT and DECISION_MOVED must NOT enter redrive.
  const {
    workflow: conflictWf,
    scheduler: conflictSched,
    live: conflictLive,
  } = openFailedSplitChildCase('wf-r2-a-conflict', clock);
  const conflictErr = await conflictWf.acknowledgeAbortedSplitDescriptor(
    conflictLive,
    CHILD_RIGHT,
    {
      success: true,
      committed: true,
      logIndex: 5,
      term: 1,
      splitDescriptorReceipt: childReceipt('wf-r2-a-conflict', CHILD_RIGHT, 'absent'),
    },
  ).then(() => null, (error) => error);
  assert.ok(conflictErr, 'RECEIPT_CONFLICT throws');
  assert.equal(conflictErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.REFUSED);
  assert.equal(conflictErr.refusal?.reason, 'split-descriptor-cleanup-receipt-conflict');
  assert.equal(isRetryableManagedSplitExecutionFailure(conflictErr), false);
  const reported = reportGroupRetirementFailure(conflictWf.groupRetirementRedrive, {
    workflowId: 'wf-r2-a-conflict',
    partitionId: CHILD_RIGHT,
    attempt: 1,
    error: conflictErr,
    redrive: async () => {},
  });
  assert.equal(reported, false, 'RECEIPT_CONFLICT must not enter groupRetirementRedrive');
  assert.deepEqual(conflictWf.groupRetirementRedrive.unacknowledged(), []);
  assert.equal(conflictSched.pending.size, 0);

  // DECISION_MOVED (superseded attempt): settles cleanly and never tracks.
  const movedSnapshot = {
    ...conflictLive,
    metadata: {
      ...conflictLive.metadata,
      workflowAttempt: 2,
      splitDescriptorCleanup: {
        ...conflictLive.metadata.splitDescriptorCleanup,
        workflowAttempt: 2,
        decisionFence: 2,
        pendingChildren: [CHILD_LEFT, CHILD_RIGHT],
        receipts: [],
      },
    },
  };
  const movedErr = await conflictWf.acknowledgeAbortedSplitDescriptor(
    movedSnapshot,
    CHILD_LEFT,
    {
      success: true,
      committed: true,
      logIndex: 6,
      term: 1,
      splitDescriptorReceipt: childReceipt('wf-r2-a-conflict', CHILD_LEFT, 'deleted', 2),
    },
  ).then(() => null, (error) => error);
  assert.ok(movedErr, 'DECISION_MOVED throws');
  assert.equal(movedErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.SUPERSEDED);
  assert.equal(movedErr.superseded, true);
  reportGroupRetirementFailure(conflictWf.groupRetirementRedrive, {
    workflowId: 'wf-r2-a-conflict',
    partitionId: CHILD_LEFT,
    attempt: 2,
    error: movedErr,
    redrive: async () => {},
  });
  assert.deepEqual(conflictWf.groupRetirementRedrive.unacknowledged(), []);
  assert.equal(conflictSched.pending.size, 0);
});

test('R2-B: finalizeAbortedSplitSibling tracks uncommitted sibling receipt ' +
  'and rejects SIBLING_PLAN_MISMATCH and SHUT_DOWN', async () => {
  const workflowId = 'wf-r2-b';
  const siblingSubject = {
    partitionId: SIBLING_ID, priorAttempt: 0, priorVersion: 1, targetVersion: 2,
  };
  const store = openRecordStore({
    partitions: [{partition_id: SOURCE}, {partition_id: SIBLING_ID}],
  });
  const clock = {now: 2000};
  const {workflow, scheduler} = buildSplitHarness(store, clock);
  seedSplitRecord(store, workflow.workflowOwnerId, {
    workflowId,
    status: PARTITION_TRANSITION_STATE.FAILED,
    pendingChildren: [],
    pendingSiblings: [SIBLING_ID],
    receipts: [
      childReceipt(workflowId, CHILD_LEFT, 'deleted'),
      childReceipt(workflowId, CHILD_RIGHT, 'deleted'),
    ],
    splitIssuedSiblings: [siblingSubject],
  });
  const live = workflow.resolveWorkflowState(workflowId);

  let siblingSubmission = {
    success: true,
    partitionResult: {
      success: true,
      committed: false,
      splitDescriptorReceipt: {
        action: SIBLING_DESCRIPTOR_ACTION.FINALIZE,
        tableId: TABLE_ID,
        workflowId,
        workflowAttempt: 1,
        ...siblingSubject,
        disposition: 'restored',
      },
    },
  };
  interceptPartitionDelete(workflow, async () => siblingSubmission);

  await workflow.finalizeAbortedSplitSibling(live, siblingSubject);
  await flushTurns();
  assert.equal(workflow.groupRetirementRedrive.unacknowledged().length, 1,
    'uncommitted sibling receipt stays tracked in groupRetirementRedrive');
  assert.equal(workflow.groupRetirementRedrive.unacknowledged()[0].partitionId, SIBLING_ID);
  assert.equal(scheduler.pending.size, 1);

  // Negative control 1: SHUT_DOWN (top-level and inside partitionResult) settles and stops.
  for (const shutdownResp of [
    {success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'CDC down'},
    {
      success: true,
      partitionResult: {success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'CDC down'},
    },
  ]) {
    siblingSubmission = shutdownResp;
    await workflow.finalizeAbortedSplitSibling(live, siblingSubject);
    await flushTurns();
    assert.deepEqual(workflow.groupRetirementRedrive.unacknowledged(), [],
      'SHUT_DOWN sibling result settles and is not tracked');
    assert.equal(scheduler.pending.size, 0);
  }

  // Negative control 2: SIBLING_PLAN_MISMATCH is explicitly non-retryable.
  await workflow.finalizeAbortedSplitSibling(live, {
    ...siblingSubject, priorAttempt: 99,
  });
  await flushTurns();
  assert.deepEqual(workflow.groupRetirementRedrive.unacknowledged(), [],
    'SIBLING_PLAN_MISMATCH must not enter groupRetirementRedrive');
  assert.equal(scheduler.pending.size, 0);
});

test('R2-C: teardownAbortedSplitChild via finalizeAbortedSplitChild tracks ' +
  'LEADER_UNAVAILABLE and rejects SHUT_DOWN / retryable=false', async () => {
  const workflowId = 'wf-r2-c';
  const clock = {now: 2000};
  const {workflow, scheduler, live} = openFailedSplitChildCase(workflowId, clock);

  let deleteResult = {
    success: false, errorCode: 'LEADER_UNAVAILABLE', error: 'leader temporarily unavailable',
  };
  interceptPartitionDelete(workflow, async () => deleteResult);

  await workflow.teardownAbortedSplitChild(workflowId, live, CHILD_LEFT);
  await flushTurns();
  assert.equal(workflow.groupRetirementRedrive.unacknowledged().length, 1,
    'LEADER_UNAVAILABLE child finalization stays tracked in groupRetirementRedrive');
  assert.equal(workflow.groupRetirementRedrive.unacknowledged()[0].partitionId, CHILD_LEFT);
  assert.equal(scheduler.pending.size, 1);

  for (const terminalResult of [
    {success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'CDC shut down'},
    {success: false, retryable: false, error: 'non-retryable descriptor refusal'},
  ]) {
    deleteResult = terminalResult;
    await workflow.teardownAbortedSplitChild(workflowId, live, CHILD_LEFT);
    await flushTurns();
    assert.deepEqual(workflow.groupRetirementRedrive.unacknowledged(), [],
      `terminal child result (${terminalResult.errorCode || 'retryable=false'}) must not track`);
    assert.equal(scheduler.pending.size, 0);
  }
});

test('R2-D: dissolveSplitSourcePartition tracks DISSOLUTION_WITNESS_MISSING ' +
  '(affectedRows=0 and null) and rejects SHUT_DOWN', async () => {
  for (const [label, missingWitness] of [
    ['zero affectedRows', {success: true, affectedRows: 0}],
    ['null witness', null],
  ]) {
    const workflowId = `wf-r2-d-${label.replace(/\s+/gu, '-')}`;
    const store = openRecordStore({partitions: [{partition_id: SOURCE}]});
    const clock = {now: 2000};
    const {workflow, scheduler} = buildSplitHarness(store, clock);
    seedSplitRecord(store, workflow.workflowOwnerId, {
      workflowId,
      status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
      sourceStatus: SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
    });
    workflow.resolveWorkflowState(workflowId);

    let witnessResponse = missingWitness;
    workflow.deletePartitionMetadata = async () => witnessResponse;

    await workflow.dissolveSplitSourcePartition(workflowId);
    await flushTurns();
    const tracked = workflow.groupRetirementRedrive.unacknowledged();
    assert.equal(tracked.length, 1, `${label}: DISSOLUTION_WITNESS_MISSING stays tracked`);
    assert.equal(tracked[0].partitionId, SOURCE);
    assert.equal(scheduler.pending.size, 1);

    witnessResponse = {success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'CDC down'};
    await workflow.dissolveSplitSourcePartition(workflowId);
    await flushTurns();
    assert.deepEqual(workflow.groupRetirementRedrive.unacknowledged(), [],
      `${label}: SHUT_DOWN witness settles and is not tracked`);
    assert.equal(scheduler.pending.size, 0);
  }
});

test('R2-E & R2-E2: teardownAbortedMergeTarget and dissolveMergeSourcePartition ' +
  'track DISSOLUTION_WITNESS_MISSING and reject SHUT_DOWN', async () => {
  const clock = {now: 2000};

  // R2-E: teardownAbortedMergeTarget
  const targetStore = openRecordStore({
    partitions: [
      ...Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
      {partition_id: MERGE_TARGET},
    ],
  });
  const {workflow: targetWf, scheduler: targetSched} = buildMergeHarness(targetStore, clock);
  seedMergeRecord(targetStore, targetWf.workflowOwnerId, {
    workflowId: 'wf-r2-e-target',
    status: PARTITION_TRANSITION_STATE.FAILED,
    pendingTargets: [MERGE_TARGET],
  });
  const targetLive = targetWf.resolveWorkflowState('wf-r2-e-target');
  let targetDeleteResult = {success: false, error: 'partition delete failed'};
  interceptPartitionDelete(targetWf, async () => targetDeleteResult);

  await targetWf.teardownAbortedMergeTarget('wf-r2-e-target', targetLive);
  await flushTurns();
  assert.equal(targetWf.groupRetirementRedrive.unacknowledged().length, 1,
    'R2-E: failed merge target delete stays tracked');
  assert.equal(targetWf.groupRetirementRedrive.unacknowledged()[0].partitionId, MERGE_TARGET);
  assert.equal(targetSched.pending.size, 1);

  targetDeleteResult = {success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'CDC down'};
  await targetWf.teardownAbortedMergeTarget('wf-r2-e-target', targetLive);
  await flushTurns();
  assert.deepEqual(targetWf.groupRetirementRedrive.unacknowledged(), [],
    'R2-E: SHUT_DOWN merge target delete settles and stops');
  assert.equal(targetSched.pending.size, 0);

  // R2-E2: dissolveMergeSourcePartition
  const sourceStore = openRecordStore({
    partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
  });
  const {workflow: sourceWf, scheduler: sourceSched} = buildMergeHarness(sourceStore, clock);
  seedMergeRecord(sourceStore, sourceWf.workflowOwnerId, {
    workflowId: 'wf-r2-e2-source',
    status: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
  });
  sourceWf.resolveWorkflowState('wf-r2-e2-source');
  let sourceDeleteWitness = {success: true, affectedRows: 0};
  interceptPartitionDelete(sourceWf, async () => sourceDeleteWitness);

  await sourceWf.dissolveMergeSourcePartition('wf-r2-e2-source', FIXTURE_LEFT_PARTITION_ID);
  await flushTurns();
  const trackedSources = sourceWf.groupRetirementRedrive.unacknowledged();
  assert.ok(trackedSources.some((entry) => entry.partitionId === FIXTURE_LEFT_PARTITION_ID),
    'R2-E2: zero-row merge source dissolution witness stays tracked');
  assert.ok(sourceSched.pending.size >= 1);

  sourceDeleteWitness = {success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'CDC down'};
  await sourceWf.dissolveMergeSourcePartition('wf-r2-e2-source', FIXTURE_LEFT_PARTITION_ID);
  await sourceWf.dissolveMergeSourcePartition('wf-r2-e2-source', FIXTURE_RIGHT_PARTITION_ID);
  await flushTurns();
  assert.deepEqual(sourceWf.groupRetirementRedrive.unacknowledged(), [],
    'R2-E2: SHUT_DOWN merge source dissolution witness settles and stops');
  assert.equal(sourceSched.pending.size, 0);
});

test('R2-F: Attempt 1 unacknowledged member -> Attempt 2 DISSOLUTION_WITNESS_MISSING ' +
  'stays tracked until healed, AND runSplitAbortStep did-not-reach-FAILED stays tracked',
async () => {
  const clock = {now: 2000};
  const store = openRecordStore({partitions: [{partition_id: SOURCE}]});
  let deliveryCalls = 0;
  let witnessResponse = {success: true, affectedRows: 0};
  const {workflow, scheduler} = buildSplitHarness(store, clock, {
    deliverReplicaRemoval: async () => {
      deliveryCalls += 1;
      return deliveryCalls === 1 ? null : {status: 'completed'};
    },
  });
  seedSplitRecord(store, workflow.workflowOwnerId, {
    workflowId: 'wf-r2-f-dissolve',
    status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    sourceStatus: SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
  });
  workflow.resolveWorkflowState('wf-r2-f-dissolve');
  interceptPartitionDelete(workflow, async () => witnessResponse);

  // Attempt 1 fails replica removal -> FAILED_ACK runs Attempt 2 -> replica
  // retires, then hits DISSOLUTION_WITNESS_MISSING; entry MUST NOT be settled!
  await workflow.dissolveSplitSourcePartition('wf-r2-f-dissolve');
  await flushTurns();
  assert.equal(deliveryCalls, 2, 'Attempt 1 and Attempt 2 both delivered');
  const midTracked = workflow.groupRetirementRedrive.unacknowledged();
  assert.equal(midTracked.length, 1,
    'Attempt 2 DISSOLUTION_WITNESS_MISSING must keep entry tracked instead of settling');
  assert.equal(midTracked[0].partitionId, SOURCE);
  assert.deepEqual(midTracked[0].unacknowledgedReplicaIds, []);
  assert.equal(midTracked[0].attempts, 2);
  assert.equal(scheduler.pending.size, 1);

  // Heal witness on fallback timer -> reaches terminal and settles cleanly.
  witnessResponse = {success: true, affectedRows: 1};
  scheduler.fireAll();
  await flushTurns();
  assert.deepEqual(workflow.groupRetirementRedrive.unacknowledged(), [],
    'healed witness settles groupRetirementRedrive');
  assert.equal(store.tablesRow().partition_transition_state, null,
    'terminal transition clear completed after witness healed');

  // R2-F part 2: runSplitAbortStep 'did not reach FAILED' stays tracked in redrive.
  const abortStore = openRecordStore({partitions: [{partition_id: SOURCE}]});
  const {workflow: abortWf, scheduler: abortSched} = buildSplitHarness(abortStore, clock);
  const auth = {
    workflowId: 'wf-r2-f-abort',
    workflowAttempt: 1,
    participantKey: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
    status: SPLIT_ACK_STATUS.BACKFILL_FAILED,
    fenceToken: 1,
  };
  seedSplitRecord(abortStore, abortWf.workflowOwnerId, {
    workflowId: 'wf-r2-f-abort',
    status: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
    sourceStatus: SPLIT_ACK_STATUS.BACKFILL_FAILED,
    extraMetadata: {splitSourceFailure: auth},
  });
  abortWf.resolveWorkflowState('wf-r2-f-abort');
  // Simulate step runner returning without landing FAILED (still SPLIT_BACKFILLING).
  abortWf.workflowStepRunner.runStep = async () => 'aborted';

  const abortErr = await abortWf.abortSplitOnSourceFailure('wf-r2-f-abort', auth)
    .then(() => null, (error) => error);
  assert.ok(abortErr, 'abortSplitOnSourceFailure rejects when record did not reach FAILED');
  assert.match(abortErr.message, /Managed split abort did not reach FAILED/u);
  assert.equal(abortErr.retryable, true);
  await flushTurns();
  const abortTracked = abortWf.groupRetirementRedrive.unacknowledged();
  assert.equal(abortTracked.length, 1,
    'runSplitAbortStep did-not-reach-FAILED stays tracked in groupRetirementRedrive');
  assert.equal(abortTracked[0].partitionId, SOURCE);
  assert.equal(abortSched.pending.size, 1);
});

test('native programming errors and terminal typed distributed failures never ' +
  'retry or enter groupRetirementRedrive even when wrapped in UNCONFIRMED', async () => {
  const clock = {now: 2000};
  const store = openRecordStore({partitions: [{partition_id: SOURCE}]});
  const {workflow, scheduler} = buildSplitHarness(store, clock);
  seedSplitRecord(store, workflow.workflowOwnerId, {
    workflowId: 'wf-native-err',
    status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    sourceStatus: SPLIT_ACK_STATUS.CLEANUP_COMPLETED,
  });
  workflow.resolveWorkflowState('wf-native-err');

  // Verify direct isRetryableDescriptorCleanupResult contract.
  for (const retryableResult of [
    null,
    undefined,
    {success: true, affectedRows: 0},
    {committed: false},
    {success: false, errorCode: 'LEADER_UNAVAILABLE'},
    {success: false},
  ]) {
    assert.equal(isRetryableDescriptorCleanupResult(retryableResult), true,
      `expected retryable cleanup result for ${JSON.stringify(retryableResult)}`);
  }

  const terminalDistributedFailures = [
    {
      firstFailedParticipant: {errorCode: QUERY_RESULT_BUDGET_ERROR_CODE.BYTES_EXHAUSTED},
    },
    {
      participantFailures: [{errorCode: ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE}],
    },
    {
      participantFailures: [{
        committed: true, outcome: 'statement_failed', failureCode: 'SQLITE_CONSTRAINT',
      }],
    },
  ];
  const nativeErrors = [
    new TypeError('cannot read properties of undefined'),
    new ReferenceError('missing symbol'),
    new RangeError('out of bounds'),
    new SyntaxError('unexpected token'),
  ];

  for (const terminal of [...nativeErrors, ...terminalDistributedFailures]) {
    assert.equal(isRetryableDescriptorCleanupResult(terminal), false);
    assert.equal(isRetryableDescriptorCleanupResult({
      success: true, partitionResult: terminal,
    }), false);
    assert.equal(isRetryableManagedSplitExecutionFailure(terminal), false);
    assert.deepEqual(resolvePersistedFailureRetryableField(terminal), {retryable: false});

    const wrappedUnconfirmed = recordChangeRefusedError('wf-native-err', {
      outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
      submitError: terminal,
    });
    assert.equal(isRetryableManagedSplitExecutionFailure(wrappedUnconfirmed), false,
      'UNCONFIRMED wrapping native/terminal error must be non-retryable');
    assert.deepEqual(
      resolvePersistedFailureRetryableField(wrappedUnconfirmed),
      {retryable: false},
    );
    const reported = reportGroupRetirementFailure(workflow.groupRetirementRedrive, {
      workflowId: 'wf-native-err',
      partitionId: SOURCE,
      error: wrappedUnconfirmed,
      redrive: async () => {},
    });
    assert.equal(reported, false);
  }
  assert.deepEqual(workflow.groupRetirementRedrive.unacknowledged(), []);
  assert.equal(scheduler.pending.size, 0);

  // Real unconfirmedClaimError path via claimWorkflow + assertWorkflowRecordHeld
  // when gateway throws TypeError and authoritative read fails.
  const cdc = workflow.getCDCIntegrationService();
  const thrownTypeError = new TypeError('gateway null deref');
  cdc.updateSystemTableRow = async () => {
    throw thrownTypeError;
  };
  workflow.readAuthoritativeWorkflowRecord = async () => {
    throw new Error('authoritative reader down');
  };
  const heldErr = await assertWorkflowRecordHeld(
    workflow, 'wf-native-err', new Set([PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE]),
  ).then(() => null, (error) => error);
  assert.ok(heldErr, 'assertWorkflowRecordHeld throws unconfirmedClaimError');
  assert.equal(heldErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.equal(heldErr.cause, thrownTypeError);
  assert.equal(isRetryableManagedSplitExecutionFailure(heldErr), false);
  assert.deepEqual(resolvePersistedFailureRetryableField(heldErr), {retryable: false});
  const claimReported = reportGroupRetirementFailure(workflow.groupRetirementRedrive, {
    workflowId: 'wf-native-err',
    partitionId: SOURCE,
    error: heldErr,
    redrive: async () => {},
  });
  assert.equal(claimReported, false,
    'TypeError wrapped inside unconfirmedClaimError must never enter redrive');
  assert.deepEqual(workflow.groupRetirementRedrive.unacknowledged(), []);
  assert.equal(scheduler.pending.size, 0);
});
