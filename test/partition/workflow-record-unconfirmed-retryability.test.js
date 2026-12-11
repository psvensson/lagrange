/**
 * Comprehensive deterministic witnesses for Track 1:
 *   1. Pre-START UNCONFIRMED on split & merge defers cleanly and retries to
 *      completion with zero cleanup deadlock.
 *   2. Post-START UNCONFIRMED on split & merge auto-promotes to retryable
 *      FAILED via promoteStartedExecutionDeferral, tears down dirty targets,
 *      and succeeds on Attempt 2 with fresh target partition IDs.
 *   3. Post-cutover UNCONFIRMED never rewinds SPLIT_CUTOVER_ACTIVE or
 *      MERGE_CUTOVER_ACTIVE.
 *   4. Strict non-retryability for REFUSED, SUPERSEDED, explicit
 *      retryable:false, and UNCONFIRMED wrapping CDC_ERROR_CODE.SHUT_DOWN
 *      (both thrown Error and resolved {success: false, errorCode} submission),
 *      preserving retryable:false across JSON serialization roundtrips.
 *   5. transitionRefusedError on UNCONFIRMED preserves cause and never emits
 *      misleading STALE_FENCE_TOKEN; renewWorkflowOwnershipCore preserves
 *      recordChangeOutcome and cause.
 *   6. Single-flight durable mirror resumption guard prevents concurrent
 *      startOrResumeSplitReplicationFromDurable /
 *      startOrResumeMergeReplicationFromDurable calls from triggering
 *      duplicate authoritative reads or duplicate emit*SourceAck storms.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {TABLES} from '../../src/constants/index.js';
import {CDC_ERROR_CODE} from '../../src/cdc/cdc-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  isControlPlaneWriterShutDown,
} from '../../src/control-plane/control-plane-error-classification.js';
import {
  PARTICIPANT_ACK_FIELD,
  WORKFLOW_ERROR_MSG,
} from '../../src/workflow/workflow-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from '../../src/partition/partition-constants.js';
import {
  SPLIT_ACK_STATUS,
  SPLIT_PARTICIPANT_PREFIX,
} from '../../src/partition/split-ack-constants.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from '../../src/partition/merge-ack-constants.js';
import {
  RECORD_CHANGE_OUTCOME,
  recordChangeErrorCause,
  recordChangeRefusedError,
} from '../../src/partition/managed-workflow-record-store.js';
import {
  isRetryableManagedSplitExecutionFailure,
  isRetryableManagedSplitTransition,
  resolvePersistedFailureRetryableField,
} from '../../src/partition/managed-split-retry-policy.js';
import {
  assertWorkflowRecordHeld,
  renewWorkflowOwnershipCore,
} from '../../src/partition/managed-workflow-ownership-core.js';
import {PartitionService} from '../../src/partition/partition-service.js';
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
  openView,
  parsePartitionTransition,
  readAuthoritativelyFrom,
  recordingLogger,
} from './workflow-record-sqlite-world.js';

const SOURCE = 'users-p1';
const TABLE_ID = 'tbl-users';
const NO_TIMERS = Object.freeze({setTimeout: () => null, clearTimeout() {}});
const tapContextOf = (t) => ({teardown: (fn) => t.after(fn)});

function createSplitOwner(store, clock, overrides = {}) {
  const view = openView(store);
  const log = recordingLogger();
  const built = buildWorkflow({
    cdcIntegrationService: store.cdcFor('split-owner'),
    getTableInfo: () => view.row(),
    listTableInfos: () => view.list(),
    getPartitionInfo: (id) => store.partitionRow(id),
    listTablePartitionRows: () => store.partitionIds().map((id) => store.partitionRow(id)),
    parsePartitionTransition,
    logger: log.logger,
    now: () => clock.now,
    groupRetirementScheduler: NO_TIMERS,
    groupRetirementLeaseScheduler: NO_TIMERS,
    ...overrides,
  });
  built.workflow.workflowOwnerId = 'owner-split-test';
  readAuthoritativelyFrom(built.workflow, store);
  return {...built, view, log};
}

function createMergeOwner(store, clock, overrides = {}) {
  const view = openView(store);
  const log = recordingLogger();
  const built = buildMergeWorkflow({
    cdcIntegrationService: store.cdcFor('merge-owner'),
    getTableInfo: () => view.row(),
    listTableInfos: () => view.list(),
    getPartitionInfo: (id) => store.partitionRow(id),
    listTablePartitionRows: () => store.partitionIds().map((id) => store.partitionRow(id)),
    parsePartitionTransition,
    logger: log.logger,
    now: () => clock.now,
    groupRetirementScheduler: NO_TIMERS,
    groupRetirementLeaseScheduler: NO_TIMERS,
    ...overrides,
  });
  built.workflow.workflowOwnerId = 'owner-merge-test';
  readAuthoritativelyFrom(built.workflow, store);
  return {...built, view, log};
}

function injectOneUnconfirmedTablesWrite(workflow, predicate, response = {
  success: true, affectedRows: 0,
}) {
  const cdc = workflow.getCDCIntegrationService();
  const realUpdate = cdc.updateSystemTableRow.bind(cdc);
  const realRead = workflow.readAuthoritativeWorkflowRecord.bind(workflow);
  let injected = false;
  let authoritativeDown = false;
  workflow.readAuthoritativeWorkflowRecord = async (...args) => {
    if (authoritativeDown) throw new Error('tables owner unreachable');
    return realRead(...args);
  };
  cdc.updateSystemTableRow = async (tableName, where, data, options) => {
    if (!injected && tableName === TABLES.TABLES && predicate(data)) {
      injected = true;
      authoritativeDown = true;
      try {
        if (response instanceof Error) {
          throw response;
        }
        return response;
      } finally {
        queueMicrotask(() => {
          authoritativeDown = false;
        });
      }
    }
    return realUpdate(tableName, where, data, options);
  };
  return () => injected;
}

test('split pre-START UNCONFIRMED defers cleanly and retries to backfilling', async () => {
  const store = openRecordStore({partitions: [{partition_id: SOURCE}]});
  const clock = {now: 1000};
  const {workflow} = createSplitOwner(store, clock);
  const didInject = injectOneUnconfirmedTablesWrite(
    workflow,
    (data) => data?.partition_transition_state === PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
  );

  const first = await workflow.execute(SOURCE);
  assert.equal(didInject(), true, 'setup: injected UNCONFIRMED on SPLIT_PREPARING');
  assert.equal(first.success, false);
  assert.equal(first.state, PARTITION_TRANSITION_STATE.DEFERRED);
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.DEFERRED);
  assert.equal(store.metadata().failure?.retryable, true);
  assert.equal(store.metadata().failure?.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);

  clock.now = Date.parse(store.metadata().retry.nextAttemptAt) + 1000;
  const second = await workflow.execute(SOURCE);
  assert.equal(second.success, true, 'retry after pre-START UNCONFIRMED completes cleanly');
  assert.equal(
    store.tablesRow().partition_transition_state,
    PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
  );
});

for (const [label, predicate] of [
  ['MERGE_PREPARING', (data) =>
    data?.partition_transition_state === PARTITION_TRANSITION_STATE.MERGE_PREPARING],
  ['markTargetProvisioningDispatched', (data) =>
    String(data?.partition_transition_metadata || '').includes('"dispatched"')],
  ['TARGET_PROVISIONED', (data) =>
    String(data?.partition_transition_metadata || '').includes('"target_provisioned"')],
]) {
  test(`merge pre-START UNCONFIRMED at ${label} defers cleanly and retries`, async () => {
    const store = openRecordStore({
      partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
    });
    const clock = {now: 1000};
    const {workflow} = createMergeOwner(store, clock);
    const didInject = injectOneUnconfirmedTablesWrite(workflow, predicate);
    const candidate = {
      leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
      rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
    };

    const first = await workflow.execute(candidate);
    assert.equal(didInject(), true, `setup: injected UNCONFIRMED at ${label}`);
    assert.equal(first.success, false);
    assert.equal(first.state, PARTITION_TRANSITION_STATE.DEFERRED);
    assert.equal(
      store.tablesRow().partition_transition_state,
      PARTITION_TRANSITION_STATE.DEFERRED,
    );
    assert.equal(store.metadata().failure?.retryable, true);
    assert.equal(
      store.metadata().failure?.recordChangeOutcome,
      RECORD_CHANGE_OUTCOME.UNCONFIRMED,
    );

    clock.now = Date.parse(store.metadata().retry.nextAttemptAt) + 1000;
    const second = await workflow.execute(candidate);
    assert.equal(second.success, true, `merge retry after ${label} UNCONFIRMED succeeds`);
    assert.equal(
      store.tablesRow().partition_transition_state,
      PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
    );
  });
}

test('split post-START UNCONFIRMED auto-promotes to retryable FAILED, clears ' +
  'cleanup, and succeeds on Attempt 2 with fresh targets', async (t) => {
  const store = await openDescriptorRecordStore(tapContextOf(t), {
    partitions: [{partition_id: SOURCE}],
  });
  const clock = {now: 1000};
  let planSeq = 0;
  let startCalls = 0;
  const {workflow} = createSplitOwner(store, clock, {
    listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
    readCommittedGroupMembers: async (id) => ({
      replicaIds: [`${id}-r1`], nodeIdsByReplicaId: {},
    }),
    deliverReplicaRemoval: async () => ({status: 'completed'}),
    confirmSplitReplicationStart: async () => false,
    startSplitReplicationOnSourcePartition: async (partitionId, tableId, tableName, metadata) => {
      startCalls += 1;
      if (startCalls === 1) {
        await workflow.reserveSourceMirrorCustody(
          WORKFLOW_FAMILY.SPLIT, partitionId, metadata, tableId, tableName,
        );
        await workflow.acknowledgeSourceParticipant(metadata.workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
          [PARTICIPANT_ACK_FIELD.STATUS]: SPLIT_ACK_STATUS.SNAPSHOT_STARTED,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: metadata.workflowAttempt,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: metadata.workflowFenceToken,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        }, {metadata, tableId, tableName});
        throw recordChangeRefusedError(metadata.workflowId, {
          outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
          submitError: null,
        });
      }
    },
  });
  workflow.buildManagedSplitPlan = async () => {
    planSeq += 1;
    return {
      medianKey: 'k50',
      leftPartition: {partitionId: `${TABLE_ID}_u_${planSeq}_l`, keyRange: {start: null, end: 'k50'}},
      rightPartition: {partitionId: `${TABLE_ID}_u_${planSeq}_r`, keyRange: {start: 'k50', end: null}},
    };
  };

  const first = await workflow.execute(SOURCE);
  assert.equal(first.success, false);
  assert.equal(first.state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.metadata().failure?.retryable, true);
  assert.equal(store.metadata().failure?.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  const [left1, right1] = store.metadata().targetPartitionIds;

  // Release owed mirror custody grant, then run child cleanup teardown.
  const releasedMeta = {...store.metadata(), mirrorCustodyGrants: []};
  store.db.prepare(
    'UPDATE tables SET partition_transition_metadata = ?, ' +
    'partition_transition_generation = partition_transition_generation + 1 WHERE table_id = ?',
  ).run(JSON.stringify(releasedMeta), TABLE_ID);
  await workflow.resumeAbortedSplitCleanup(
    first.workflowId, workflow.resolveWorkflowState(first.workflowId),
  );
  assert.deepEqual(store.metadata().splitDescriptorCleanup.pendingChildren, []);

  clock.now = Date.parse(store.metadata().retry.nextAttemptAt) + 1000;
  const second = await workflow.execute(SOURCE);
  assert.equal(second.success, true);
  assert.notEqual(second.targetPartitionIds[0], left1);
  assert.notEqual(second.targetPartitionIds[1], right1);
});

test('merge post-START UNCONFIRMED auto-promotes to retryable FAILED, clears ' +
  'cleanup, and succeeds on Attempt 2 with a fresh target', async () => {
  const store = openRecordStore({
    partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
  });
  const clock = {now: 1000};
  let startCalls = 0;
  const {workflow} = createMergeOwner(store, clock, {
    listPartitionServiceRows: (id) => [{partition_id: id, replica_id: `${id}-r1`, node_id: 'n1'}],
    readCommittedGroupMembers: async (id) => ({
      replicaIds: [`${id}-r1`], nodeIdsByReplicaId: {},
    }),
    deliverReplicaRemoval: async () => ({status: 'completed'}),
    confirmMergeReplicationStart: async () => false,
    startMergeReplicationOnSourcePartition: async (sourceId, tableId, tableName, metadata) => {
      startCalls += 1;
      if (startCalls === 1) {
        const normalizedMeta = {
          ...metadata, targetPartitionId: metadata.targetPartitionIds[0],
        };
        const reserved = await workflow.reserveSourceMirrorCustody(
          WORKFLOW_FAMILY.MERGE, sourceId, normalizedMeta, tableId, tableName,
        );
        assert.equal(reserved, true, 'setup: source 0 reserved mirror custody');
        const acked = await workflow.acknowledgeMergeSourceParticipant(metadata.workflowId, {
          [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]: buildMergeSourceParticipantKey(sourceId),
          [PARTICIPANT_ACK_FIELD.STATUS]: MERGE_ACK_STATUS.SNAPSHOT_STARTED,
          [PARTICIPANT_ACK_FIELD.ATTEMPT]: metadata.workflowAttempt,
          [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: metadata.workflowFenceToken,
          [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: clock.now,
        }, {metadata: normalizedMeta, tableId, tableName});
        assert.equal(acked.result, 'accepted', 'setup: source 0 acknowledged SNAPSHOT_STARTED');
        return;
      }
      if (startCalls === 2) {
        throw recordChangeRefusedError(metadata.workflowId, {
          outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
          submitError: null,
        });
      }
    },
  });
  const candidate = {
    leftPartitionId: FIXTURE_LEFT_PARTITION_ID,
    rightPartitionId: FIXTURE_RIGHT_PARTITION_ID,
  };

  const first = await workflow.execute(candidate);
  assert.equal(first.success, false);
  assert.equal(first.state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
  assert.equal(store.metadata().failure?.retryable, true);
  assert.equal(store.metadata().failure?.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  const target1 = store.metadata().targetPartitionIds[0];

  const releasedMeta = {...store.metadata(), mirrorCustodyGrants: []};
  store.db.prepare(
    'UPDATE tables SET partition_transition_metadata = ?, ' +
    'partition_transition_generation = partition_transition_generation + 1 WHERE table_id = ?',
  ).run(JSON.stringify(releasedMeta), TABLE_ID);
  await workflow.teardownAbortedMergeTarget(
    first.workflowId, workflow.resolveWorkflowState(first.workflowId),
  );
  assert.deepEqual(store.metadata().mergeTargetCleanup.pendingTargets, []);

  clock.now = Date.parse(store.metadata().retry.nextAttemptAt) + 1000;
  const second = await workflow.execute(candidate);
  assert.equal(second.success, true);
  assert.notEqual(second.targetPartitionId, target1, 'Attempt 2 mints a fresh merge target');
});

test(
  'post-cutover UNCONFIRMED never rewinds SPLIT_CUTOVER_ACTIVE or MERGE_CUTOVER_ACTIVE',
  async () => {
    const splitStore = openRecordStore({partitions: [{partition_id: SOURCE}]});
    const clock = {now: 1000};
    const {workflow: splitWf} = createSplitOwner(splitStore, clock);
    await splitWf.workflowCoordinator.registerWorkflowFromRead({
      workflowId: 'wf-split-post-cutover', ownerKey: SOURCE, tableId: TABLE_ID,
      tableName: 'users', partitionId: SOURCE,
      status: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
      metadata: {
        [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: 'wf-split-post-cutover',
        [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]: SOURCE,
        [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
        [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: ['l', 'r'],
      },
      createdAt: 1000, updatedAt: 1000,
    }, splitStore.tablesRow());
    const splitOutcome = await splitWf.handleRetryablePostAdmissionExecutionFailure({
      workflowId: 'wf-split-post-cutover', partitionId: SOURCE, tableId: TABLE_ID,
      tableName: 'users', targetVersion: 2, retryMetadata: {}, admission: null,
      error: recordChangeRefusedError('wf-split-post-cutover', {
        outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED, submitError: null,
      }),
    });
    assert.equal(splitOutcome.state, PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE);
    assert.equal(
      splitStore.tablesRow().partition_transition_state,
      PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
    );
    assert.equal(splitStore.metadata().postCutoverIncidents.length, 1);

    const mergeStore = openRecordStore({
      partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
    });
    const {workflow: mergeWf} = createMergeOwner(mergeStore, clock);
    await mergeWf.workflowCoordinator.registerWorkflowFromRead({
      workflowId: 'wf-merge-post-cutover', ownerKey: 'merge-k', tableId: TABLE_ID,
      tableName: 'users', partitionId: FIXTURE_LEFT_PARTITION_ID,
      status: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
      metadata: {
        [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: 'wf-merge-post-cutover',
        [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS]: [
          FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID,
        ],
        [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
        [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: ['merged-p'],
      },
      createdAt: 1000, updatedAt: 1000,
    }, mergeStore.tablesRow());
    const mergeOutcome = await mergeWf.handleRetryablePostAdmissionExecutionFailure({
      workflowId: 'wf-merge-post-cutover',
      sourcePartitionIds: [FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID],
      tableId: TABLE_ID, tableName: 'users', targetVersion: 2,
      retryMetadata: {}, admission: null,
      error: recordChangeRefusedError('wf-merge-post-cutover', {
        outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED, submitError: null,
      }),
    });
    assert.equal(mergeOutcome.state, PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE);
    assert.equal(
      mergeStore.tablesRow().partition_transition_state,
      PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
    );
    assert.equal(mergeStore.metadata().postCutoverIncidents.length, 1);
  },
);

test('strict non-retryability: REFUSED, SUPERSEDED, and UNCONFIRMED wrapping ' +
  'CDC_ERROR_CODE.SHUT_DOWN (thrown Error and resolved failed submission) persist ' +
  'retryable=false and stay non-retryable after JSON roundtrip', async () => {
  for (const outcome of [RECORD_CHANGE_OUTCOME.REFUSED, RECORD_CHANGE_OUTCOME.SUPERSEDED]) {
    const err = recordChangeRefusedError('wf-strict', {outcome, refusal: {reason: 'stale_fence'}});
    assert.equal(isRetryableManagedSplitExecutionFailure(err), false,
      `${outcome} must be strictly non-retryable`);
    assert.deepEqual(
      resolvePersistedFailureRetryableField(err),
      {retryable: false},
      `${outcome} must resolve persisted failure field to {retryable: false}`,
    );
  }
  const transientUnconfirmed = recordChangeRefusedError('wf-strict', {
    outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
    submitError: new Error('transient write failure'),
  });
  assert.deepEqual(
    resolvePersistedFailureRetryableField(transientUnconfirmed),
    {retryable: true},
    'transient UNCONFIRMED resolves persisted failure field to {retryable: true}',
  );
  assert.deepEqual(resolvePersistedFailureRetryableField(new Error('plain error')), {});
  assert.deepEqual(resolvePersistedFailureRetryableField(null), {});

  const thrownShutdown = Object.assign(new Error('CDC closed'), {code: CDC_ERROR_CODE.SHUT_DOWN});
  const resolvedShutdown = {
    success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'CDC shut down',
  };
  assert.equal(recordChangeErrorCause({submitError: thrownShutdown}), thrownShutdown);
  assert.equal(
    recordChangeErrorCause({submitError: null, submission: resolvedShutdown}),
    resolvedShutdown,
  );
  assert.equal(
    recordChangeErrorCause({submitError: null, submission: {success: true, affectedRows: 0}}),
    undefined,
  );

  for (const [label, write] of [
    ['thrown SHUT_DOWN', {outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED, submitError: thrownShutdown}],
    ['resolved SHUT_DOWN submission', {
      outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED, submitError: null, submission: resolvedShutdown,
    }],
    ['non-retryable cause', {
      outcome: RECORD_CHANGE_OUTCOME.UNCONFIRMED,
      submitError: Object.assign(new Error('fatal'), {retryable: false}),
    }],
  ]) {
    const err = recordChangeRefusedError('wf-nonretry', write);
    assert.equal(isRetryableManagedSplitExecutionFailure(err), false,
      `${label}: must be non-retryable`);
    assert.deepEqual(
      resolvePersistedFailureRetryableField(err),
      {retryable: false},
      `${label}: resolvePersistedFailureRetryableField must return {retryable: false}`,
    );
    if (label.includes('SHUT_DOWN')) {
      assert.equal(isControlPlaneWriterShutDown(err), true,
        `${label}: isControlPlaneWriterShutDown must detect cause`);
    }

    // Verify split and merge persistExecutionFailure stamp retryable=false so
    // JSON roundtrip losing Error.cause NEVER turns the row retryable.
    const splitStore = openRecordStore({partitions: [{partition_id: SOURCE}]});
    const {workflow: splitWf} = createSplitOwner(splitStore, {now: 1000});
    await splitWf.workflowCoordinator.registerWorkflowFromRead({
      workflowId: 'wf-split-nr', ownerKey: SOURCE, tableId: TABLE_ID,
      tableName: 'users', partitionId: SOURCE,
      status: PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
      metadata: {workflowId: 'wf-split-nr', sourcePartitionId: SOURCE, targetPartitionVersion: 2},
      createdAt: 1000, updatedAt: 1000,
    }, splitStore.tablesRow());
    await splitWf.persistExecutionFailure('wf-split-nr', err);
    const splitRow = splitStore.tablesRow();
    const splitMeta = JSON.parse(splitRow.partition_transition_metadata);
    assert.equal(splitMeta.failure.retryable, false, `split ${label}: stamps retryable=false`);
    assert.equal(splitMeta.failure.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
    assert.equal(
      isRetryableManagedSplitTransition({
        state: splitRow.partition_transition_state, metadata: splitMeta,
      }),
      false,
      `split ${label}: JSON-roundtripped row remains strictly non-retryable`,
    );

    const mergeStore = openRecordStore({
      partitions: Object.values(createDefaultPartitionInfos()).map((row) => ({...row})),
    });
    const {workflow: mergeWf} = createMergeOwner(mergeStore, {now: 1000});
    await mergeWf.workflowCoordinator.registerWorkflowFromRead({
      workflowId: 'wf-merge-nr', ownerKey: 'm-k', tableId: TABLE_ID,
      tableName: 'users', partitionId: FIXTURE_LEFT_PARTITION_ID,
      status: PARTITION_TRANSITION_STATE.MERGE_PREPARING,
      metadata: {
        workflowId: 'wf-merge-nr',
        sourcePartitionIds: [FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID],
        targetPartitionVersion: 2,
      },
      createdAt: 1000, updatedAt: 1000,
    }, mergeStore.tablesRow());
    await mergeWf.persistExecutionFailure('wf-merge-nr', err);
    const mergeRow = mergeStore.tablesRow();
    const mergeMeta = JSON.parse(mergeRow.partition_transition_metadata);
    assert.equal(mergeMeta.failure.retryable, false, `merge ${label}: stamps retryable=false`);
    assert.equal(mergeMeta.failure.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
    assert.equal(
      isRetryableManagedSplitTransition({
        state: mergeRow.partition_transition_state, metadata: mergeMeta,
      }),
      false,
      `merge ${label}: JSON-roundtripped row remains strictly non-retryable`,
    );
  }
});

test('transitionRefusedError and renewWorkflowOwnershipCore preserve cause ' +
  'on UNCONFIRMED without emitting misleading STALE_FENCE_TOKEN', async () => {
  const store = openRecordStore({partitions: [{partition_id: SOURCE}]});
  const clock = {now: 1000};
  const {workflow} = createSplitOwner(store, clock);
  const {workflow: reg} = await workflow.workflowCoordinator.registerWorkflowFromRead({
    workflowId: 'wf-trans-unconfirmed', ownerKey: SOURCE, tableId: TABLE_ID,
    tableName: 'users', partitionId: SOURCE,
    status: PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
    metadata: {
      workflowId: 'wf-trans-unconfirmed', sourcePartitionId: SOURCE, targetPartitionVersion: 2,
    },
    createdAt: 1000, updatedAt: 1000,
  }, store.tablesRow());

  const shutdownSubmission = {
    success: false, errorCode: CDC_ERROR_CODE.SHUT_DOWN, error: 'writer down',
  };
  const cdc = workflow.getCDCIntegrationService();
  cdc.updateSystemTableRow = async () => shutdownSubmission;
  workflow.readAuthoritativeWorkflowRecord = async () => {
    throw new Error('authoritative reader down');
  };

  const transErr = await workflow.workflowCoordinator.transitionStep(
    'wf-trans-unconfirmed',
    {
      nextStep: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
      reason: 'advance',
      fenceToken: reg.fenceToken,
      ownerId: reg.workflowOwnerId,
    },
    (current) => ({...current, status: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING}),
  ).then(() => null, (error) => error);
  assert.ok(transErr, 'UNCONFIRMED transitionStep throws');
  assert.equal(transErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.notEqual(transErr.message, WORKFLOW_ERROR_MSG.STALE_FENCE_TOKEN,
    'UNCONFIRMED transition must NOT emit misleading STALE_FENCE_TOKEN');
  assert.equal(transErr.cause?.success, false, 'transitionRefusedError preserves failed submission');
  assert.equal(transErr.cause?.errorCode, CDC_ERROR_CODE.SHUT_DOWN);
  assert.equal(isControlPlaneWriterShutDown(transErr), true);

  const renewErr = await renewWorkflowOwnershipCore(
    workflow, 'wf-trans-unconfirmed', 'ownership lost',
  ).then(() => null, (error) => error);
  assert.ok(renewErr, 'UNCONFIRMED renewWorkflowOwnershipCore throws');
  assert.equal(renewErr.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.equal(renewErr.superseded, false);
  assert.equal(renewErr.cause?.success, false,
    'renewWorkflowOwnershipCore preserves failed submission');
  assert.equal(renewErr.cause?.errorCode, CDC_ERROR_CODE.SHUT_DOWN);
  assert.equal(isControlPlaneWriterShutDown(renewErr), true);

  // Probe 6: thrown submitError on claimWorkflow shapes UNCONFIRMED with cause,
  // superseded=false, and preserves retryable vs non-retryable classification.
  const transientSubmit = new Error('transient tables write failed');
  cdc.updateSystemTableRow = async () => {
    throw transientSubmit;
  };
  const heldTransient = await assertWorkflowRecordHeld(
    workflow, 'wf-trans-unconfirmed', new Set([PARTITION_TRANSITION_STATE.SPLIT_PREPARING]),
  ).then(() => null, (error) => error);
  assert.ok(heldTransient, 'thrown transient submitError rejects assertWorkflowRecordHeld');
  assert.equal(heldTransient.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.equal(heldTransient.cause, transientSubmit);
  assert.equal(heldTransient.superseded, false);
  assert.deepEqual(heldTransient.unacknowledged, []);
  assert.equal(isRetryableManagedSplitExecutionFailure(heldTransient), true);

  const renewTransient = await renewWorkflowOwnershipCore(
    workflow, 'wf-trans-unconfirmed', 'ownership lost',
  ).then(() => null, (error) => error);
  assert.ok(renewTransient, 'thrown transient submitError rejects renewWorkflowOwnershipCore');
  assert.equal(renewTransient.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
  assert.equal(renewTransient.cause, transientSubmit);
  assert.equal(renewTransient.superseded, false);
  assert.equal(isRetryableManagedSplitExecutionFailure(renewTransient), true);

  for (const [label, fatalSubmit] of [
    ['SHUT_DOWN', Object.assign(new Error('CDC closed'), {code: CDC_ERROR_CODE.SHUT_DOWN})],
    ['retryable=false', Object.assign(new Error('fatal write error'), {retryable: false})],
  ]) {
    cdc.updateSystemTableRow = async () => {
      throw fatalSubmit;
    };
    const heldFatal = await assertWorkflowRecordHeld(
      workflow, 'wf-trans-unconfirmed', new Set([PARTITION_TRANSITION_STATE.SPLIT_PREPARING]),
    ).then(() => null, (error) => error);
    assert.equal(heldFatal.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
    assert.equal(heldFatal.cause, fatalSubmit);
    assert.equal(heldFatal.superseded, false);
    assert.equal(isRetryableManagedSplitExecutionFailure(heldFatal), false,
      `assertWorkflowRecordHeld ${label}: must stay non-retryable`);
    const renewFatal = await renewWorkflowOwnershipCore(
      workflow, 'wf-trans-unconfirmed', 'ownership lost',
    ).then(() => null, (error) => error);
    assert.equal(renewFatal.recordChangeOutcome, RECORD_CHANGE_OUTCOME.UNCONFIRMED);
    assert.equal(renewFatal.cause, fatalSubmit);
    assert.equal(renewFatal.superseded, false);
    assert.equal(isRetryableManagedSplitExecutionFailure(renewFatal), false,
      `renewWorkflowOwnershipCore ${label}: must stay non-retryable`);
  }
});

test('single-flight durable mirror resumption guard deduplicates concurrent ' +
  'startOrResumeSplitReplicationFromDurable and ' +
  'startOrResumeMergeReplicationFromDurable calls when handle is null', async () => {
  const proto = PartitionService.prototype;

  // Split retiring source: concurrent calls while emitSplitSourceAck is in flight
  // must join one promise and emit CLEANUP_COMPLETED exactly ONCE.
  let splitEmitCalls = 0;
  let releaseSplitEmit = null;
  const splitCtx = {
    partitionId: SOURCE,
    tableId: TABLE_ID,
    role: RAFT_ROLE.LEADER,
    isShutdown: false,
    splitReplication: null,
    mergeReplication: null,
    pendingSplitReplicationResumePromise: null,
    logger: {debug() {}, info() {}, warn() {}, error() {}},
    normalizeSplitTransitionMetadata: proto.normalizeSplitTransitionMetadata,
    systemTableCache: {
      getAll: (table) => (table === TABLES.TABLES ? [{
        table_id: TABLE_ID,
        partition_transition_state: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
        partition_transition_metadata: JSON.stringify({
          workflowId: 'wf-split-sf', workflowAttempt: 1, workflowFenceToken: 3,
          primaryKeyColumn: 'id', sourcePartitionId: SOURCE, splitKey: 'm',
          targetPartitionIds: ['l', 'r'], targetPartitionVersion: 2,
          participants: {
            [SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION]: {
              status: SPLIT_ACK_STATUS.CLEANUP_COMPLETED, fenceToken: 3,
            },
          },
        }),
      }] : []),
    },
    emitSplitSourceAck: () => {
      splitEmitCalls += 1;
      return new Promise((resolve) => {
        releaseSplitEmit = () => resolve({result: 'duplicate'});
      });
    },
  };
  const splitCalls = Array.from({length: 12}, () =>
    proto.startOrResumeSplitReplicationFromDurable.call(splitCtx));
  assert.equal(splitCalls.every((p) => p === splitCalls[0]), true,
    'all concurrent split callers share the exact single-flight promise');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(splitEmitCalls, 1, 'emitSplitSourceAck called exactly once across 12 callers');
  releaseSplitEmit();
  const splitResults = await Promise.all(splitCalls);
  assert.deepEqual(splitResults, Array(12).fill(false));
  assert.equal(splitCtx.pendingSplitReplicationResumePromise, null,
    'in-flight split promise cleared in finally');

  // A subsequent call after completion starts a fresh resumption.
  const nextSplit = proto.startOrResumeSplitReplicationFromDurable.call(splitCtx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(splitEmitCalls, 2, 'subsequent call after settlement runs normally');
  releaseSplitEmit();
  await nextSplit;

  // Merge retiring source: concurrent calls while emitMergeSourceAck is in flight
  // must join one promise and emit SOURCE_MIRROR_REMOVED exactly ONCE.
  let mergeEmitCalls = 0;
  let releaseMergeEmit = null;
  const mergeCtx = {
    partitionId: FIXTURE_LEFT_PARTITION_ID,
    tableId: TABLE_ID,
    role: RAFT_ROLE.LEADER,
    isShutdown: false,
    splitReplication: null,
    mergeReplication: null,
    pendingMergeReplicationResumePromise: null,
    logger: {debug() {}, info() {}, warn() {}, error() {}},
    normalizeMergeTransitionMetadata: proto.normalizeMergeTransitionMetadata,
    systemTableCache: {
      getAll: (table) => (table === TABLES.TABLES ? [{
        table_id: TABLE_ID,
        partition_transition_state: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
        partition_transition_metadata: JSON.stringify({
          workflowId: 'wf-merge-sf', workflowAttempt: 1, workflowFenceToken: 4,
          primaryKeyColumn: 'id',
          sourcePartitionIds: [FIXTURE_LEFT_PARTITION_ID, FIXTURE_RIGHT_PARTITION_ID],
          targetPartitionIds: ['users-merged'], targetPartitionVersion: 2,
          participants: {
            [buildMergeSourceParticipantKey(FIXTURE_LEFT_PARTITION_ID)]: {
              status: MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED, fenceToken: 4,
            },
          },
        }),
      }] : []),
    },
    emitMergeSourceAck: () => {
      mergeEmitCalls += 1;
      return new Promise((resolve) => {
        releaseMergeEmit = () => resolve({result: 'duplicate'});
      });
    },
  };
  const mergeCalls = Array.from({length: 12}, () =>
    proto.startOrResumeMergeReplicationFromDurable.call(mergeCtx));
  assert.equal(mergeCalls.every((p) => p === mergeCalls[0]), true,
    'all concurrent merge callers share the exact single-flight promise');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(mergeEmitCalls, 1, 'emitMergeSourceAck called exactly once across 12 callers');
  releaseMergeEmit();
  const mergeResults = await Promise.all(mergeCalls);
  assert.deepEqual(mergeResults, Array(12).fill(false));
  assert.equal(mergeCtx.pendingMergeReplicationResumePromise, null,
    'in-flight merge promise cleared in finally');
});
