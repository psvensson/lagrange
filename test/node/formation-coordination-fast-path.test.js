import assert from 'node:assert/strict';
import {test} from 'node:test';

import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {ReplicaCreateAdmissionOwner} from '../../src/node/replica-create-admission-owner.js';
import {
  pendingReplicaIdentityRecord,
  recordReplicaIdentity,
} from '../../src/node/replica-prior-existence.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {ReplicaDispatchOperationExecution} from
  '../../src/control-plane/replica-dispatch-operation-execution.js';

const OP_ID = 'op-formation-fast-path-1';
const NODE_ID = 'node-1';
const TARGET_NODE_ID = 'node-2';
const PARTITION_ID = 'services-p1';
const REPLICA_ID = 'replace-replica-fast-path-1';

test('B1: recordReplicaIdentity invokes onPersisted before releasing identityRecorded', async () => {
  const events = [];
  const record = pendingReplicaIdentityRecord({
    existed: false,
    skipLifecycleStatusPersistence: false,
  });
  let persistedRole = null;
  const roleUpdates = [];

  record.recorded.then(() => {
    events.push('recorded_resolved');
    if (persistedRole !== 'learner') {
      roleUpdates.push('learner');
    }
  });

  const handler = {
    nodeId: TARGET_NODE_ID,
    logger: {warn() {}, info() {}, error() {}, debug() {}},
    replicaStateMachine: {getState: () => null},
    async persistReplicaStatusWithRetry(replicaId, status) {
      events.push(`persist:${replicaId}:${status}`);
    },
  };

  await recordReplicaIdentity(
    handler,
    REPLICA_ID,
    PARTITION_ID,
    record,
    () => true,
    () => {
      events.push('on_persisted');
      persistedRole = 'learner';
    },
  );
  await record.recorded;

  assert.deepEqual(events, [
    `persist:${REPLICA_ID}:${ReplicaStatus.SYNCING}`,
    'on_persisted',
    'recorded_resolved',
  ]);
  assert.deepEqual(
    roleUpdates,
    [],
    'no redundant role write fires when SYNCING already persisted learner role',
  );
});

test('B1 anchor: role update still fires if live role moved before identityRecorded settled', async () => {
  const record = pendingReplicaIdentityRecord({
    existed: false,
    skipLifecycleStatusPersistence: false,
  });
  let persistedRole = null;
  let liveRole = 'learner';
  const roleUpdates = [];

  record.recorded.then(() => {
    if (persistedRole !== liveRole) {
      roleUpdates.push(liveRole);
    }
  });

  const handler = {
    nodeId: TARGET_NODE_ID,
    logger: {warn() {}, info() {}, error() {}, debug() {}},
    replicaStateMachine: {getState: () => null},
    async persistReplicaStatusWithRetry() {
      // Simulate learner promoting to follower while SYNCING persist was in flight.
      liveRole = 'follower';
    },
  };

  await recordReplicaIdentity(
    handler,
    REPLICA_ID,
    PARTITION_ID,
    record,
    () => true,
    () => {
      if (liveRole === 'learner') {
        persistedRole = 'learner';
      }
    },
  );
  await record.recorded;

  assert.deepEqual(
    roleUpdates,
    ['follower'],
    'role update still publishes when live role diverged from initial learner role',
  );
});

test('B2: stale PENDING/SENDING dispatch failure suppresses once authoritative row reached CREATING', () => {
  const service = Object.create(ReplicaDispatchOperationExecution.prototype);
  service.isReplicaOperationLocallyOwned = () => true;
  service.isDispatchReplayableOperationRow = (row) =>
    row.workflow_step === WORKFLOW_STEP.PENDING ||
    row.workflow_step === WORKFLOW_STEP.SENDING ||
    row.workflow_step === WORKFLOW_STEP.CREATING;

  const pendingRow = {
    operation_id: OP_ID,
    workflow_step: WORKFLOW_STEP.PENDING,
    status: 'pending',
    updated_at: 100,
    source_node_id: NODE_ID,
    target_node_id: TARGET_NODE_ID,
  };
  const sendingRow = {
    ...pendingRow,
    workflow_step: WORKFLOW_STEP.SENDING,
    updated_at: 110,
  };
  const creatingRow = {
    ...pendingRow,
    workflow_step: WORKFLOW_STEP.CREATING,
    status: 'creating',
    updated_at: 120,
  };

  assert.equal(
    service.shouldSuppressDispatchFailureFromAuthoritativeRow(pendingRow, creatingRow),
    true,
    'stale PENDING dispatch failure is suppressed once authoritative row is CREATING',
  );
  assert.equal(
    service.shouldSuppressDispatchFailureFromAuthoritativeRow(sendingRow, creatingRow),
    true,
    'stale SENDING dispatch failure is suppressed once authoritative row is CREATING',
  );
  assert.equal(
    service.shouldSuppressDispatchFailureFromAuthoritativeRow(creatingRow, creatingRow),
    false,
    'anchor: genuine CREATING re-arm failure is not suppressed',
  );
  assert.equal(
    service.shouldSuppressDispatchFailureFromAuthoritativeRow(pendingRow, pendingRow),
    false,
    'anchor: unchanged PENDING row is not suppressed',
  );
});

test('B3: revalidatePhysicalWorker runs boot check and operation read concurrently', async () => {
  let bootEntered;
  const bootEnteredPromise = new Promise((resolve) => {
    bootEntered = resolve;
  });
  let opEntered;
  const opEnteredPromise = new Promise((resolve) => {
    opEntered = resolve;
  });
  let releaseBoth;
  const barrier = new Promise((resolve) => {
    releaseBoth = resolve;
  });
  let activeConcurrentReads = 0;
  let maxConcurrentReads = 0;

  const storedRow = {
    operation_id: OP_ID,
    type: 'ADD',
    entity_type: 'partition',
    entity_id: PARTITION_ID,
    partition_id: PARTITION_ID,
    target_node_id: TARGET_NODE_ID,
    replica_id: REPLICA_ID,
    workflow_step: WORKFLOW_STEP.SENDING,
    status: 'pending',
    updated_at: 11,
    completed_at: null,
    create_admission_token: null,
    create_admission_attempt_token: null,
    create_admission_attempt_seq: null,
    create_admission_owner_incarnation: null,
    create_admission_replica_created_at: null,
    create_admission_state: null,
    create_admission_previous_attempt_token: null,
    create_admission_workflow_updated_at: null,
  };
  const gateway = {
    async readAuthoritativeRows(_table, sql) {
      if (sql.includes('FROM nodes')) {
        return {success: true, rows: [{node_id: TARGET_NODE_ID, boot_incarnation: 7}]};
      }
      return {success: true, rows: [storedRow]};
    },
    async updateSystemTableRow(_table, _where, data) {
      Object.assign(storedRow, data);
      return {success: true, outcome: 'applied'};
    },
  };
  const owner = new ReplicaCreateAdmissionOwner({
    gateway,
    nodeId: TARGET_NODE_ID,
    ownerIncarnation: 7,
    now: () => 50,
  });
  const evidence = await owner.claim({
    operationId: OP_ID,
    operationType: 'ADD',
    entityType: 'partition',
    entityId: PARTITION_ID,
    partitionId: PARTITION_ID,
    replicaId: REPLICA_ID,
    admissionToken: 'admission-1',
    attemptToken: 'attempt-1',
    attemptSeq: 1,
    workflowUpdatedAt: 11,
  });
  const claim = await owner.claimPhysicalWorker(evidence);
  assert.ok(claim);

  const origBoot = owner.requireCurrentBootIncarnation.bind(owner);
  const origRead = owner.readOperation.bind(owner);
  owner.requireCurrentBootIncarnation = async () => {
    activeConcurrentReads += 1;
    maxConcurrentReads = Math.max(maxConcurrentReads, activeConcurrentReads);
    bootEntered();
    await barrier;
    activeConcurrentReads -= 1;
    return origBoot();
  };
  owner.readOperation = async (id) => {
    activeConcurrentReads += 1;
    maxConcurrentReads = Math.max(maxConcurrentReads, activeConcurrentReads);
    opEntered();
    await barrier;
    activeConcurrentReads -= 1;
    return origRead(id);
  };

  const revalidation = owner.revalidatePhysicalWorker(claim);
  await Promise.all([bootEnteredPromise, opEnteredPromise]);
  assert.equal(
    maxConcurrentReads,
    2,
    'both boot incarnation and operation row reads overlap concurrently',
  );
  releaseBoth();
  assert.equal(await revalidation, true);
});
