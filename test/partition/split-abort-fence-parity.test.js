import {fixtureSplitReadyCheckpoint} from './source-mirror-reservation-fixture.js';
import {openDescriptorRecordStore, openRecordStore, parsePartitionTransition, readAuthoritativelyFrom, turns} from
  './workflow-record-sqlite-world.js';
import {registerFromRecordAsRead} from './workflow-record-test-support.js';
import {test} from '../../src/test-helpers/tap.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  SPLIT_PARTICIPANT_PREFIX,
  SPLIT_ACK_STATUS,
} from '../../src/partition/split-ack-constants.js';
import {
  PARTICIPANT_ACK_FIELD,
} from '../../src/workflow/workflow-constants.js';
import {
  buildWorkflow,
} from './managed-split-workflow-test-helpers.js';

const WORKFLOW_ID = 'split-abort-fence-parity';
const SOURCE_PARTITION_ID = 'users-p1';

function buildAbortingRecord() {
  return {
    workflowId: WORKFLOW_ID,
    ownerKey: SOURCE_PARTITION_ID,
    tableId: 'tbl-users',
    tableName: 'users',
    partitionId: SOURCE_PARTITION_ID,
    status: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
    metadata: {
      [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: WORKFLOW_ID,
      [PARTITION_TRANSITION_METADATA_FIELD.PRIMARY_KEY_COLUMN]: 'id',
      [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]:
        SOURCE_PARTITION_ID,
      [PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY]: 'm',
      [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [
        'users-p-left',
        'users-p-right',
      ],
      [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: 2,
    },
    createdAt: 1000,
    updatedAt: 1000,
    participants: new Map(),
  };
}

async function registerClaimedWorkflow(workflow) {
  const record = buildAbortingRecord();
  await registerFromRecordAsRead(workflow, record);
  const ownershipClaim = await workflow.claimSplitWorkflowOwnership(
    WORKFLOW_ID,
  );
  return ownershipClaim.workflow.fenceToken;
}

async function driveSourceFailureAck(workflow, workflowId, fenceToken) {
  const result = await workflow.acknowledgeSourceParticipant(workflowId, {
    [PARTICIPANT_ACK_FIELD.ATTEMPT]: workflow.resolveWorkflowState(
      workflowId).metadata.workflowAttempt,
    [PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]:
      SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
    [PARTICIPANT_ACK_FIELD.STATUS]: SPLIT_ACK_STATUS.SNAPSHOT_FAILED,
    [PARTICIPANT_ACK_FIELD.FENCE_TOKEN]: fenceToken,
    [PARTICIPANT_ACK_FIELD.ACKNOWLEDGED_AT]: 1001,
  });
  // The abort is FIFO-serialized on the owner lane (deliberately not
  // awaited by the ack path): flush the lane so the abort lands.
  await workflow.runSerializedOwnerStep(
    SOURCE_PARTITION_ID,
    async () => null,
  );
  return result;
}

test('abort-transition-fenced: the split abort persists FAILED through ' +
'the fenced transition path — the durable row carries the renewed ' +
'fence/owner triple, not fenceToken: null', async (t) => {
  const removals = [];
  const {workflow, durableRow} = buildWorkflow({
    listPartitionServiceRows: (id) => [{replica_id: id + '-r1', node_id: 'node-a'}],
    deliverReplicaRemoval: async ({message}) => {
      removals.push(message);
      return {status: 'completed'};
    },
  });
  await registerClaimedWorkflow(workflow);

  await driveSourceFailureAck(
    workflow, WORKFLOW_ID,
    workflow.workflowCoordinator.getWorkflowById(WORKFLOW_ID).fenceToken,
  );

  const abortedWorkflow =
    workflow.workflowCoordinator.getWorkflowById(WORKFLOW_ID);
  t.equal(
    abortedWorkflow.status,
    PARTITION_TRANSITION_STATE.FAILED,
    'the fenced abort persisted the FAILED status',
  );
  t.equal(
    durableRow.partition_transition_state,
    PARTITION_TRANSITION_STATE.FAILED,
    'the durable row carries the FAILED transition',
  );
  t.equal(
    durableRow.pending_partition_version,
    null,
    'the abort withdraws the pending epoch in the same mutation',
  );
  const persisted = JSON.parse(durableRow.partition_transition_metadata);
  t.same(persisted.targetPartitionIds, ['users-p-left', 'users-p-right']);
  t.same(persisted.splitIssuedChildren, [], 'registering planned IDs alone issued no descriptors');
  t.same(removals, [], 'planned IDs alone authorize no REMOVE');
  t.same(persisted.splitDescriptorCleanup.receipts, [], 'no destination receipt for unissued work');
  t.equal(
    persisted[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_FENCE_TOKEN],
    abortedWorkflow.fenceToken,
    'the durable abort row carries the claim fence token (never null)',
  );
  t.equal(
    persisted[PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_OWNER_ID],
    workflow.workflowOwnerId,
    'the durable abort row carries the owner identity',
  );
  const transitionHistory = abortedWorkflow.transitionHistory || [];
  const abortEntry = transitionHistory.find((entry) =>
    entry.nextStep === PARTITION_TRANSITION_STATE.FAILED);
  t.ok(abortEntry, 'the abort transition is recorded in the history');
  t.equal(
    abortEntry.fenceToken,
    abortedWorkflow.fenceToken,
    'the abort history entry is fence-stamped like every other ' +
    'transition',
  );
});

test('abort-dissolution-acks-fenced: the post-abort owner-recorded ' +
'teardown path runs under the same claim fence (abort children torn ' +
'down fence-stamped through F14 dissolution acks)', async (t) => {
  const store = await openDescriptorRecordStore(t,
    {partitions: [{partition_id: SOURCE_PARTITION_ID}]});
  const removedReplicas = [];
  const {workflow, provisionCalls} = buildWorkflow({
    cdcIntegrationService: store.cdcFor('A'),
    getTableInfo: () => store.tablesRow(),
    listTableInfos: () => [store.tablesRow()],
    getPartitionInfo: (id) => store.partitionRow(id),
    listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
    parsePartitionTransition,
    listPartitionServiceRows: (partitionId) => ([
      {replica_id: `${partitionId}-r1`, node_id: 'node-a'},
    ]),
    deliverReplicaRemoval: async (request) => {
      removedReplicas.push(request.message);
      return {status: 'completed'};
    },
  });
  readAuthoritativelyFrom(workflow, store);
  const started = await workflow.execute(SOURCE_PARTITION_ID);
  t.equal(started.success, true);
  const {workflowId} = started;
  const {workflowAttempt: attempt, splitIssuedChildren: issued} = store.metadata();
  t.same(issued, ['users-p-left', 'users-p-right']);
  t.same(provisionCalls.map(({partitionId}) => partitionId), issued);
  t.same(issued.map((id) => store.partitionRow(id).split_descriptor_attempt), [attempt, attempt]);
  workflow.resolveWorkflowState(workflowId);
  const claim = await workflow.claimSplitWorkflowOwnership(workflowId);
  t.equal(claim.accepted, true);
  const fenceToken = claim.workflow.fenceToken;
  const failure = await driveSourceFailureAck(workflow, workflowId, fenceToken);
  t.equal(failure.result, 'accepted');

  t.equal(
    removedReplicas.length,
    2,
    'the abort tears down both never-authoritative children',
  );
  t.same(removedReplicas.map(({partitionId, replicaId, groupRetirement}) =>
    [partitionId, replicaId, groupRetirement.workflowId, groupRetirement.attempt,
      groupRetirement.fenceToken]),
  issued.map((id) => [id, id + '-r1', workflowId, attempt, fenceToken]));
  const terminal = store.metadata();
  t.equal(terminal.splitDescriptorCleanup.decisionFence, fenceToken);
  t.same(terminal.splitDescriptorCleanup.pendingChildren, []);
  t.same(terminal.splitDescriptorCleanup.receipts, issued.map((partitionId) => ({
    action: 'finalizeChild', tableId: store.tableId, partitionId, workflowId, workflowAttempt: attempt,
    disposition: 'deleted',
  })));
  t.same(issued.map((id) => store.partitionRow(id)), [null, null]);
  const abortedWorkflow = workflow.resolveWorkflowState(workflowId);
  t.equal(
    abortedWorkflow.fenceToken,
    fenceToken,
    'the workflow fence is unchanged by the abort+teardown lane — the ' +
    'teardown acks stamp against the same claim fence',
  );
});

test('cross-process-abort-cutover-exclusion: a stale-fenced abort ' +
'transition write is rejected by the storage-backed fence assert — a ' +
'superseded owner cannot interleave an abort with a fenced cutover',
async (t) => {
  const {workflow, durableRow} = buildWorkflow({});
  const record = buildAbortingRecord();
  await registerFromRecordAsRead(workflow, record);
  const claim = await workflow.claimSplitWorkflowOwnership(WORKFLOW_ID);
  const supersededFence = claim.workflow.fenceToken;

  // The fence advances (a renewed claim by the current owner mints the
  // next epoch), leaving the old fence superseded.
  const renewedClaim = await workflow.claimSplitWorkflowOwnership(
    WORKFLOW_ID,
  );
  t.equal(
    renewedClaim.workflow.fenceToken,
    supersededFence + 1,
    'the renewed claim advances the fence epoch',
  );

  // An abort transition stamped with the superseded fence must be
  // rejected by the storage-backed assertTransitionFence: the live
  // workflow and the durable row stay at the pre-abort phase.
  let fenceError = null;
  try {
    await workflow.workflowCoordinator.transitionStep(
      WORKFLOW_ID,
      {
        nextStep: PARTITION_TRANSITION_STATE.FAILED,
        reason: PARTITION_TRANSITION_STATE.FAILED,
        fenceToken: supersededFence,
        ownerId: workflow.workflowOwnerId,
      },
      {status: PARTITION_TRANSITION_STATE.FAILED},
    );
  } catch (error) {
    fenceError = error;
  }
  t.ok(
    fenceError,
    'the stale-fenced abort transition write is rejected',
  );
  const liveWorkflow =
    workflow.workflowCoordinator.getWorkflowById(WORKFLOW_ID);
  t.equal(
    liveWorkflow.status,
    PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
    'the rejected abort never mutated the live workflow',
  );
  t.equal(
    durableRow.partition_transition_state,
    PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
    'the rejected abort never persisted to the durable row',
  );
  t.equal(
    liveWorkflow.fenceToken,
    supersededFence + 1,
    'the fence epoch is untouched by the rejected write',
  );
});

test('cross-process-abort-cutover-exclusion: the abort step carries the ' +
'renewed fence through buildSplitAbortStepResult, so a queued abort ' +
'executing after a fence advance is fence-rejected at persist',
async (t) => {
  const {workflow} = buildWorkflow({});
  const record = buildAbortingRecord();
  await registerFromRecordAsRead(workflow, record);
  const claim = await workflow.claimSplitWorkflowOwnership(WORKFLOW_ID);
  const supersededFence = claim.workflow.fenceToken;

  // The abort step result built with the superseded ownership stamps
  // the transition exactly like the phase-advance path (nextStep +
  // fenceToken + ownerId): handing it to the coordinator AFTER the
  // fence advanced must reject — this is the abort/cutover interleave
  // the F18 residual closes.
  const abortStepResult = workflow.buildSplitAbortStepResult(
    WORKFLOW_ID,
    SPLIT_ACK_STATUS.SNAPSHOT_FAILED,
    workflow.workflowCoordinator.getWorkflowById(WORKFLOW_ID),
    {ownership: {fenceToken: supersededFence,
      ownerId: workflow.workflowOwnerId}},
  );
  t.equal(
    abortStepResult.nextStep,
    PARTITION_TRANSITION_STATE.FAILED,
    'the abort step result drives the FAILED transition',
  );
  t.equal(
    abortStepResult.fenceToken,
    supersededFence,
    'the abort step result carries the claim fence token',
  );
  t.equal(
    abortStepResult.ownerId,
    workflow.workflowOwnerId,
    'the abort step result carries the owner identity',
  );

  await workflow.claimSplitWorkflowOwnership(WORKFLOW_ID);
  let fenceError = null;
  try {
    await workflow.workflowCoordinator.transitionStep(
      WORKFLOW_ID,
      {
        nextStep: abortStepResult.nextStep,
        reason: abortStepResult.reason,
        fenceToken: abortStepResult.fenceToken,
        ownerId: abortStepResult.ownerId,
      },
      abortStepResult.updates,
    );
  } catch (error) {
    fenceError = error;
  }
  t.ok(
    fenceError,
    'the queued abort is fence-rejected once the fence has advanced',
  );
  t.equal(
    workflow.workflowCoordinator.getWorkflowById(WORKFLOW_ID).status,
    PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING,
    'the rejected abort never landed',
  );
});

test('an accepted split failure survives a lost ACK and a new owner fence', async (t) => {
  const store = openRecordStore();
  t.teardown(() => store.db.close());
  let now = 1000;
  function build(holder) {
    const {workflow} = buildWorkflow({workflowOwnerId: holder, now: () => now,
      cdcIntegrationService: store.cdcFor(holder), parsePartitionTransition,
      listTableInfos: () => [store.tablesRow()], getTableInfo: () => store.tablesRow()});
    readAuthoritativelyFrom(workflow, store);
    return workflow;
  }
  const original = build('first-holder');
  const fenceToken = await registerClaimedWorkflow(original);
  const attempt = store.metadata().workflowAttempt;
  const ack = {participantKey: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION,
    status: SPLIT_ACK_STATUS.SNAPSHOT_FAILED, fenceToken, attempt};
  const coordinator = original.workflowCoordinator;
  const acknowledge = coordinator.acknowledgeParticipant.bind(coordinator);
  coordinator.acknowledgeParticipant = async (...args) => {
    const accepted = await acknowledge(...args);
    t.equal(accepted.result, 'accepted');
    throw new Error('reply lost after participant ACK committed');
  };
  await t.rejects(original.acknowledgeSourceParticipant(WORKFLOW_ID, ack),
    /reply lost after participant ACK committed/);
  const authorization = store.metadata().splitSourceFailure;
  t.same(authorization, {workflowId: WORKFLOW_ID, workflowAttempt: attempt,
    participantKey: ack.participantKey, status: ack.status, fenceToken});
  t.equal(store.tablesRow().partition_transition_state,
    PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING);
  t.equal(await original.reserveSourceMirrorCustody('split', SOURCE_PARTITION_ID, store.metadata(), store.tableId, 'users'),
    false, 'a pending accepted failure cannot admit new physical source custody');
  t.same(store.metadata().mirrorCustodyGrants ?? [], []);
  const denied = await coordinator.registerWorkflowFromRead(buildAbortingRecord(),
    store.tablesRow());
  t.equal(denied.reason, 'split-source-failure-pending');
  now = store.metadata().workflowLeaseExpiresAt + 1;
  const restarted = build('next-holder');
  for (let i = 0; i < 500 &&
      store.tablesRow().partition_transition_state !== PARTITION_TRANSITION_STATE.FAILED; i++) {
    await turns(1);
  }
  await restarted.settleSplitOwnerLaneForWorkflow(WORKFLOW_ID);
  t.equal(store.tablesRow().partition_transition_state, PARTITION_TRANSITION_STATE.FAILED);
  const terminal = store.metadata();
  t.ok(terminal.workflowFenceToken > fenceToken);
  t.equal(terminal.splitDescriptorCleanup.decisionFence, terminal.workflowFenceToken);
  t.same(terminal.failure.sourceFailure, authorization);
  t.same(terminal.splitSourceFailure, authorization);
  t.equal(terminal.workflowAttempt, attempt);
  t.equal(await restarted.abortSplitOnSourceFailure(WORKFLOW_ID,
    {...authorization, workflowAttempt: attempt + 1}),
  false, 'a different attempt cannot claim this decision');
});

test('lost CATCHUP_READY reply cannot authorize an earlier backfill failure', async (t) => {
  const {workflow, durableRow} = buildWorkflow({});
  const fenceToken = await registerClaimedWorkflow(workflow);
  const coordinator = workflow.workflowCoordinator;
  const send = (status) => workflow.acknowledgeSourceParticipant(WORKFLOW_ID, {
    participantKey: SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION, status, fenceToken,
    ...(status === SPLIT_ACK_STATUS.CATCHUP_READY ?
      {checkpoint: fixtureSplitReadyCheckpoint(
        JSON.parse(durableRow.partition_transition_metadata))} : {})});
  t.equal((await send(SPLIT_ACK_STATUS.SNAPSHOT_STARTED)).result, 'accepted');
  const acknowledge = coordinator.acknowledgeParticipant.bind(coordinator);
  coordinator.acknowledgeParticipant = async (...args) => {
    const result = await acknowledge(...args);
    t.equal(result.result, 'accepted');
    throw new Error('lost accepted checkpoint reply');
  };
  await t.rejects(send(SPLIT_ACK_STATUS.CATCHUP_READY), /lost accepted checkpoint reply/);
  coordinator.acknowledgeParticipant = acknowledge;
  const committed = durableRow.partition_transition_metadata;
  t.equal((await send(SPLIT_ACK_STATUS.BACKFILL_FAILED)).result, 'invalid_transition');
  t.equal(durableRow.partition_transition_metadata, committed);
  t.equal(JSON.parse(committed).participants[SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION].status,
    SPLIT_ACK_STATUS.CATCHUP_READY);
});
