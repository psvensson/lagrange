/**
 * The record changes' own preconditions, each applied to the RECORD at the
 * change's turn even when this owner's projection is older (option A): the
 * provisioning mark flips only while the record is preparing and before its
 * target's group froze a member set; a frozen member set never changes; the
 * answered (dissolved) ids only grow. In each case the record moves under
 * the owner (another write lands between its read and its change), so the
 * change's compare-and-swap is refused, the authoritative record re-read and
 * the SAME change re-applied to it - where its precondition decides.
 *
 * Real ManagedSplitWorkflow, production CDC and gateway, real SQLite store
 * (workflow-record-sqlite-world.js).
 */
import {fixtureSplitReadyCheckpoint} from './source-mirror-reservation-fixture.js';
import {test} from '../../src/test-helpers/tap.js';
import {markTargetProvisioningDispatched} from
  '../../src/partition/target-provisioning-mark.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';
import {registerFromRecordAsRead} from './workflow-record-test-support.js';
import {
  openDescriptorRecordStore,
  openRecordStore,
  openView,
  parsePartitionTransition,
  readAuthoritativelyFrom,
  turns,
} from './workflow-record-sqlite-world.js';

const SOURCE = 'users-p1';
const LEFT = 'users-p-left';
const RIGHT = 'users-p-right';
const LEFT_KEY = 'left-child';
const NO_TIMERS = Object.freeze({setTimeout: () => null, clearTimeout() {}});

function buildRecordOwner(store) {
  const view = openView(store);
  const {workflow} = buildWorkflow({cdcIntegrationService: store.cdcFor('A'),
    getTableInfo: () => view.row(), listTableInfos: () => view.list(),
    getPartitionInfo: (id) => store.partitionRow(id),
    listTablePartitionRows: () => store.partitionIds().map(store.partitionRow),
    parsePartitionTransition, now: () => 1000,
    logger: {debug() {}, info() {}, warn() {}, error() {}},
    groupRetirementScheduler: NO_TIMERS,
    groupRetirementLeaseScheduler: NO_TIMERS});
  workflow.workflowOwnerId = 'owner-A';
  readAuthoritativelyFrom(workflow, store);
  return {view, workflow};
}

async function ownerOf(status, marks) {
  const store = openRecordStore({partitions: [SOURCE, LEFT, RIGHT].map(
    (partitionId) => ({partition_id: partitionId}))});
  const {view, workflow} = buildRecordOwner(store);
  const workflowId = 'split-preconditions';
  await registerFromRecordAsRead(workflow, {workflowId, ownerKey: SOURCE,
    tableId: store.tableId, tableName: 'users', partitionId: SOURCE, status,
    metadata: {workflowId, sourcePartitionId: SOURCE,
      targetPartitionVersion: 2, targetPartitionIds: [LEFT, RIGHT],
      targetProvisioning: marks}, createdAt: 1000, updatedAt: 1000});
  return {store, view, workflow, workflowId};
}

async function failedIssuedSplit(t) {
  const store = await openDescriptorRecordStore(t, {partitions: [{partition_id: SOURCE}]});
  const {workflow} = buildRecordOwner(store);
  const {workflowId} = await workflow.execute(SOURCE);
  workflow.resolveWorkflowState(workflowId);
  await workflow.persistExecutionFailure(workflowId, new Error('fixture source stopped'));
  t.same(store.metadata().targetProvisioning, {[LEFT]: 'dispatched', [RIGHT]: 'dispatched'});
  t.same(store.metadata().splitDescriptorCleanup.pendingChildren, [LEFT, RIGHT]);
  return {store, workflow, workflowId};
}

// Another writer's change lands on the record (the owner's projection does
// not see it): the left child's checkpoint gains `fields`.
function landForeignCheckpoint(store, fields) {
  const metadata = store.metadata();
  const left = metadata.participants[LEFT_KEY];
  left.checkpoint = {...(left.checkpoint || {}), ...fields};
  store.db.prepare('UPDATE tables SET partition_transition_metadata = ? ' +
    'WHERE table_id = ?').run(JSON.stringify(metadata), store.tableId);
}

const leftCheckpoint = (store) =>
  store.metadata().participants[LEFT_KEY]?.checkpoint || {};

test('the provisioning mark never flips on an aborted record (no create may ' +
  'follow an abort)', async (t) => {
  const {store, workflow, workflowId} = await ownerOf('split_preparing',
    {[LEFT]: 'none', [RIGHT]: 'none'});
  await workflow.persistExecutionFailure(workflowId, new Error('aborted'));
  t.equal(store.tablesRow().partition_transition_state, 'failed', 'setup');
  const landed = store.writes.filter((write) => write.changes > 0).length;
  await t.rejects(markTargetProvisioningDispatched(workflow, workflowId,
    LEFT), /refused/u, 'the flip is refused typed');
  t.equal(store.metadata().targetProvisioning[LEFT], 'none',
    'the mark stays NONE');
  t.equal(store.writes.filter((write) => write.changes > 0).length, landed,
    'nothing was written');
});

test('the provisioning mark never flips once its group froze a member set, ' +
  'even when the freeze landed under this owner', async (t) => {
  const {store, workflow, workflowId} = await ownerOf('split_preparing',
    {[LEFT]: 'none', [RIGHT]: 'none'});
  landForeignCheckpoint(store, {requiredReplicaIds: [],
    neverProvisioned: true});
  await t.rejects(markTargetProvisioningDispatched(workflow, workflowId,
    LEFT), /refused/u, 'the flip is refused typed on the re-read record');
  t.equal(store.metadata().targetProvisioning[LEFT], 'none',
    'the mark stays NONE beside the frozen never-provisioned set');
});

// An aborted record whose LEFT child was provisioned (DISPATCHED): its
// teardown freezes and retires the child's members.
function arrangeTeardown(workflow, {members, answer, onRead, onDeliver}) {
  workflow.readCommittedGroupMembers = async () => {
    onRead?.();
    return {replicaIds: members, nodeIdsByReplicaId: {}};
  };
  workflow.listPartitionServiceRows = (partitionId) => members.map(
    (replicaId) => ({partition_id: partitionId, replica_id: replicaId,
      node_id: `n-${replicaId}`}));
  const delivered = [];
  workflow.deliverReplicaRemoval = async ({message}) => {
    const replicaId = message?.replicaId;
    delivered.push(replicaId);
    onDeliver?.(replicaId);
    return answer(replicaId);
  };
  return delivered;
}

test('a frozen member set never changes: a freeze from an older projection ' +
  'is refused on the record, nothing is sent', async (t) => {
  const {store, workflow, workflowId} = await failedIssuedSplit(t);
  // The committed configuration this owner reads now has three members;
  // meanwhile another write froze two on the record.
  const delivered = arrangeTeardown(workflow, {members: ['r1', 'r2', 'r3'],
    answer: () => null,
    onRead: () => landForeignCheckpoint(store, {
      requiredReplicaIds: ['r1', 'r2']})});
  await workflow.teardownAbortedSplitChild(workflowId,
    workflow.resolveWorkflowState(workflowId), LEFT);
  await turns(50);
  t.same(leftCheckpoint(store).requiredReplicaIds, ['r1', 'r2'],
    'the frozen set is unchanged');
  t.same(delivered.filter((id) => id === 'r3'), [],
    'nothing was sent to a member outside the frozen set');
  t.ok(store.partitionIds().includes(LEFT), 'the child row survives');
  t.ok(store.metadata().splitDescriptorCleanup.pendingChildren.includes(LEFT));
});

test('the answered ids only grow: an answer recorded from an older ' +
  'projection keeps the ids the record already holds', async (t) => {
  const {store, workflow, workflowId} = await failedIssuedSplit(t);
  landForeignCheckpoint(store, {requiredReplicaIds: ['r1', 'r2']});
  workflow.workflowCoordinator.removeWorkflow(workflowId);
  workflow.resolveWorkflowState(workflowId);
  // r1 answers; just before, another write recorded r2's answer.
  arrangeTeardown(workflow, {members: ['r1', 'r2'],
    answer: (replicaId) => (replicaId === 'r1' ?
      {status: 'completed'} : null),
    onDeliver: (replicaId) => {
      if (replicaId === 'r1') {
        landForeignCheckpoint(store, {dissolvedReplicaIds: ['r2']});
      }
    }});
  await workflow.teardownAbortedSplitChild(workflowId,
    workflow.resolveWorkflowState(workflowId), LEFT);
  await turns(50);
  t.same([...(leftCheckpoint(store).dissolvedReplicaIds || [])].sort(),
    ['r1', 'r2'], 'both answers are on the record');
  // Retirement may need the next pass to observe both checkpointed replies.
  if (store.metadata().splitDescriptorCleanup.pendingChildren.includes(LEFT)) {
    await workflow.teardownAbortedSplitChild(workflowId, workflow.resolveWorkflowState(workflowId),
      LEFT);
  }
  t.same(store.partitionDeletesBy('A').filter((id) => id === LEFT), [LEFT]);
  t.ok(store.metadata().splitDescriptorCleanup.receipts.some((receipt) =>
    receipt.partitionId === LEFT && receipt.disposition === 'deleted'));
});

// Land a foreign change of the record's state or a participant's status.
function landForeign(store, {state, participant}) {
  const metadata = store.metadata();
  if (participant) {
    metadata.participants[participant.key] = {
      ...metadata.participants[participant.key], ...participant.fields};
  }
  store.db.prepare('UPDATE tables SET partition_transition_metadata = ?, ' +
    'partition_transition_state = COALESCE(?, partition_transition_state) ' +
    'WHERE table_id = ?').run(JSON.stringify(metadata), state ?? null,
    store.tableId);
}

test('a pre-built update is refused: updateWorkflow takes only a change ' +
  'function', async (t) => {
  const {store, workflow, workflowId} = await ownerOf('split_preparing',
    {[LEFT]: 'none', [RIGHT]: 'none'});
  const before = store.tablesRow();
  await t.rejects(workflow.workflowCoordinator.updateWorkflow(workflowId,
    {status: 'split_backfilling'}), TypeError, 'refused typed');
  t.same(store.tablesRow(), before, 'nothing was written');
});

test('an owner-recorded outcome is the owner\'s: a stale owner records ' +
  'nothing on another owner\'s record', async (t) => {
  const {store, workflow, workflowId} = await ownerOf('split_preparing',
    {[LEFT]: 'none', [RIGHT]: 'none'});
  // Another owner claimed the record (fence 2); this owner's copy is at 1.
  const metadata = store.metadata();
  metadata.workflowOwnerId = 'owner-B';
  metadata.workflowFenceToken = 2;
  store.db.prepare('UPDATE tables SET partition_transition_metadata = ? ' +
    'WHERE table_id = ?').run(JSON.stringify(metadata), store.tableId);
  const before = store.tablesRow();
  await t.rejects(workflow.workflowCoordinator.acknowledgeOwnerOutcome(
    workflowId, {participantKey: LEFT_KEY, status: 'child_provisioned',
      fenceToken: 1, acknowledgedAt: 1000}), 'refused');
  t.same(store.tablesRow(), before, 'the other owner\'s record is untouched');
});

test('an acknowledgement is checked against the RECORD\'s participant, not ' +
  'the projection', async (t) => {
  const {store, workflow, workflowId} = await ownerOf('split_backfilling',
    {[LEFT]: 'dispatched', [RIGHT]: 'dispatched'});
  // The source's start landed on the record under this owner.
  landForeign(store, {participant: {key: 'source-partition',
    fields: {status: 'snapshot_started', acknowledgedAt: 999}}});
  const result = await workflow.workflowCoordinator.acknowledgeParticipant(
    workflowId, {participantKey: 'source-partition',
      status: 'backfill_progress', fenceToken: 1, acknowledgedAt: 1000});
  t.equal(result.result, 'accepted',
    'snapshot_started -> backfill_progress is valid on the record');
  t.equal(store.metadata().participants['source-partition'].status,
    'backfill_progress', 'and it is on the record');
});

test('R17 an acknowledgement is checked against the record the change is ' +
  'applied to, never a projection recovered from a stale read',
async (t) => {
  const {store, view, workflow, workflowId} = await ownerOf(
    'split_backfilling', {[LEFT]: 'dispatched', [RIGHT]: 'dispatched'});
  landForeign(store, {participant: {key: 'source-partition',
    fields: {status: 'snapshot_started', acknowledgedAt: 999}}});
  const stale = store.tablesRow();
  landForeign(store, {participant: {key: 'source-partition',
    fields: {status: 'catchup_ready', acknowledgedAt: 1001}}});
  // A restart: the in-memory workflow and its lineage are gone; recovery
  // adopts a projection from a stale view (no lineage), then the view
  // catches up.
  workflow.workflowCoordinator.removeWorkflow(workflowId);
  view.freeze(stale);
  workflow.resolveWorkflowState(workflowId);
  view.thaw();
  t.equal(workflow.workflowCoordinator.getWorkflowById(workflowId)
    .participants.get('source-partition').status, 'snapshot_started',
  'setup: the recovered projection holds the older participant');
  const result = await workflow.workflowCoordinator.acknowledgeParticipant(
    workflowId, {participantKey: 'source-partition',
      status: 'backfill_progress',
      fenceToken: store.metadata().workflowFenceToken, acknowledgedAt: 1002});
  t.not(result.result, 'accepted',
    'refused: catchup_ready -> backfill_progress is no transition of the ' +
    'record\'s participant');
  t.equal(store.metadata().participants['source-partition'].status,
    'catchup_ready', 'the record\'s participant never regresses');
});

test('an acknowledgement of another attempt is stale: its explicit attempt ' +
  'differs, or its fence is below the record\'s attempt', async (t) => {
  const {store, workflow, workflowId} = await ownerOf('split_backfilling',
    {[LEFT]: 'dispatched', [RIGHT]: 'dispatched'});
  const attempt = store.metadata().workflowAttempt;
  t.ok(attempt >= 1, `setup: the record names its attempt (${attempt})`);
  const before = store.tablesRow();
  const ack = (fields) => workflow.workflowCoordinator.acknowledgeParticipant(
    workflowId, {participantKey: 'source-partition',
      status: 'snapshot_started', acknowledgedAt: 1000, ...fields});
  t.equal((await ack({attempt: attempt + 1,
    fenceToken: store.metadata().workflowFenceToken})).result, 'stale_fence',
  'another explicit attempt is stale');
  t.equal((await ack({fenceToken: attempt - 1})).result, 'stale_fence',
    'a fence below the record\'s attempt is an earlier attempt\'s');
  t.same(store.tablesRow(), before, 'nothing was written');
  t.equal((await ack({attempt,
    fenceToken: store.metadata().workflowFenceToken})).result, 'accepted',
  'the attempt\'s own acknowledgement lands');
});

test('D4 the phase guard is total from the cutover on: no change - an ' +
  'owner\'s, a deferral, a registration - moves the record back',
async (t) => {
  const {store, workflow, workflowId} = await ownerOf('split_cutover_active',
    {[LEFT]: 'dispatched', [RIGHT]: 'dispatched'});
  const before = store.tablesRow();
  for (const status of ['split_backfilling', 'deferred', 'failed',
    'admission_pending']) {
    await t.rejects(workflow.workflowCoordinator.updateWorkflow(workflowId,
      (current) => ({...current, status})), /refused/u,
    `cutover -> ${status} is refused`);
  }
  const registration = await workflow.workflowCoordinator
    .registerWorkflowFromRead({workflowId: 'split-over-a-cutover',
      ownerKey: SOURCE, tableId: store.tableId, tableName: 'users',
      partitionId: SOURCE, status: 'admission_pending',
      metadata: {workflowId: 'split-over-a-cutover',
        sourcePartitionId: SOURCE, targetPartitionVersion: 3},
      createdAt: 1000, updatedAt: 1000}, store.tablesRow());
  t.notOk(registration.workflow,
    'a registration over the cutover record is refused');
  t.same(store.tablesRow(), before, 'nothing was written');
  await workflow.workflowCoordinator.updateWorkflow(workflowId,
    (current) => ({...current, status: 'split_source_dissolving'}));
  t.equal(store.tablesRow().partition_transition_state,
    'split_source_dissolving', 'forward is allowed');
});

test('the terminal clear clears only the state its caller finished in',
  async (t) => {
    const earlier = await ownerOf('split_source_dissolving',
      {[LEFT]: 'dispatched', [RIGHT]: 'dispatched'});
    const projection = earlier.workflow.resolveWorkflowState(earlier.workflowId);
    // The delayed completion names this workflow ID and the state its
    // caller finished. The receiving owner has an actual FAILED decision.
    const {store, workflow, workflowId} = await ownerOf('split_preparing',
      {[LEFT]: 'none', [RIGHT]: 'none'});
    await workflow.persistExecutionFailure(workflowId, new Error('aborted'));
    t.same(store.metadata().splitDescriptorCleanup.pendingChildren, []);
    t.equal(workflowId, projection.workflowId);
    await t.rejects(workflow.persistTerminalTransitionClear(projection),
      /refused/u, 'refused typed');
    t.equal(store.tablesRow().partition_transition_state, 'failed',
      'the record is not cleared');
  });

test('the cutover re-checks its precondition on the record: a source ' +
  'failure that lands after the step\'s own check refuses it', async (t) => {
  const store = await openDescriptorRecordStore(t, {partitions: [SOURCE, 'users-p3'].map(
    (partitionId) => ({partition_id: partitionId}))});
  const view = openView(store);
  const {workflow} = buildWorkflow({cdcIntegrationService: store.cdcFor('A'),
    getTableInfo: () => view.row(), listTableInfos: () => view.list(),
    getPartitionInfo: (id) => store.partitionRow(id),
    parsePartitionTransition, topologyAdapter: null, now: () => 1000,
    listTablePartitionRows: () => store.partitionIds()
      .map((id) => store.partitionRow(id)),
    logger: {debug() {}, info() {}, warn() {}, error() {}},
    groupRetirementScheduler: NO_TIMERS,
    groupRetirementLeaseScheduler: NO_TIMERS});
  workflow.workflowOwnerId = 'owner-A';
  readAuthoritativelyFrom(workflow, store);
  const {workflowId} = await workflow.execute(SOURCE);
  const {workflowAttempt: attempt, workflowFenceToken: fence} = store.metadata();
  const ack = (status) => workflow.acknowledgeSourceParticipant(workflowId, {
    participantKey: 'source-partition', status, attempt, fenceToken: fence,
    ...(status === 'catchup_ready' ? {checkpoint: fixtureSplitReadyCheckpoint(store.metadata())} : {}),
    acknowledgedAt: 1000});
  // Between the step's own (projection) check and its CUTOVER change - the
  // sibling carry-forward - the source's failure lands on the record.
  const promote = workflow.promoteSiblingPartitionVersion.bind(workflow);
  let siblingReceipt;
  let failureAck;
  workflow.promoteSiblingPartitionVersion = async (issued, subject) => {
    const answer = await promote(issued, subject);
    siblingReceipt = answer.splitDescriptorReceipt;
    failureAck = await ack('cutover_failed');
    return answer;
  };
  await ack('snapshot_started');
  await ack('catchup_ready');
  await workflow.runSerializedOwnerStep(SOURCE, async () => {});
  t.equal(siblingReceipt?.partitionId, 'users-p3', 'PARTITIONS committed the issued sibling promotion');
  t.equal(failureAck?.result, 'accepted');
  t.same(store.metadata().splitSourceFailure, {workflowId, workflowAttempt: attempt,
    participantKey: 'source-partition', status: 'cutover_failed', fenceToken: fence});
  t.equal(store.tablesRow().partition_transition_state, 'failed');
  t.equal(store.tablesRow().active_partition_version, 1, 'the cutover never lands on a failed source');
});
