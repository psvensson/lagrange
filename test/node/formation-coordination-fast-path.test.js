import assert from 'node:assert/strict';
import {test} from 'node:test';

import {WORKFLOW_STEP} from '../../src/constants/index.js';
import {INITIAL_PARTITION_IDS, SYSTEM_TABLE_NAME} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {ReplicaCreateAdmissionOwner} from '../../src/node/replica-create-admission-owner.js';
import {assignReplicaHandlerCreateStatusMethods} from
  '../../src/node/replica-handler-create-status-methods.js';
import {
  observeReplicaIdentity,
  pendingReplicaIdentityRecord,
  recordReplicaIdentity,
} from '../../src/node/replica-prior-existence.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';
import {shouldSkipPeriodicReservationReconcile} from
  '../../src/rebalancer/rebalance-coordinator-reservation-adoption.js';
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

test('B4: applied claim and advance skip post-write readOperation and try current admissionState first', async () => {
  let bootReads = 0;
  let opReads = 0;
  const updateExpectedStates = [];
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
        bootReads += 1;
        return {success: true, rows: [{node_id: TARGET_NODE_ID, boot_incarnation: 7}]};
      }
      opReads += 1;
      return {success: true, rows: [storedRow]};
    },
    async updateSystemTableRow(_table, where, data) {
      updateExpectedStates.push(where.create_admission_state);
      if (where.create_admission_state !== storedRow.create_admission_state) {
        return {success: true, outcome: 'no_op', changes: 0};
      }
      Object.assign(storedRow, data);
      return {success: true, outcome: 'applied', changes: 1};
    },
  };
  const owner = new ReplicaCreateAdmissionOwner({
    gateway,
    nodeId: TARGET_NODE_ID,
    ownerIncarnation: 7,
    now: () => 50,
  });
  const admitted = await owner.claim({
    operationId: OP_ID,
    operationType: 'ADD',
    entityType: 'partition',
    entityId: PARTITION_ID,
    partitionId: PARTITION_ID,
    replicaId: REPLICA_ID,
    admissionToken: 'admission-b4',
    attemptToken: 'attempt-b4',
    attemptSeq: 1,
    workflowUpdatedAt: 11,
  });
  assert.equal(admitted.admissionState, CREATE_ADMISSION_STATE.ADMITTED);
  assert.equal(opReads, 0, 'applied claim skips redundant readOperation');
  assert.equal(bootReads, 2, 'claim still verifies boot incarnation before and after write');

  const materialized = await owner.markMaterialized(admitted);
  assert.equal(materialized.admissionState, CREATE_ADMISSION_STATE.MATERIALIZED);
  assert.equal(opReads, 0, 'applied markMaterialized skips redundant readOperation');

  const active = await owner.markProgress(materialized, CREATE_ADMISSION_STATE.ACTIVE);
  assert.equal(active.admissionState, CREATE_ADMISSION_STATE.ACTIVE);
  assert.equal(opReads, 0, 'applied markProgress skips redundant readOperation');

  const closed = await owner.close(active);
  assert.equal(closed.admissionState, CREATE_ADMISSION_STATE.CLOSED);
  assert.equal(opReads, 0, 'applied close skips redundant readOperation');
  assert.deepEqual(
    updateExpectedStates,
    [
      null,
      CREATE_ADMISSION_STATE.ADMITTED,
      CREATE_ADMISSION_STATE.MATERIALIZED,
      CREATE_ADMISSION_STATE.ACTIVE,
    ],
    'every state advance matches on its first CAS write with zero wasted ADMITTED writes',
  );
  assert.equal(bootReads, 8, 'all 4 transitions keep pre-write and post-write boot fences');
});

test('B5: observeReplicaIdentity pre-observation collapses 4 services-p1 reads into 1', async () => {
  let serviceReads = 0;
  const persistedStatuses = [];
  let rowStatus = ReplicaStatus.PENDING;
  const gateway = {
    async readAuthoritativeRows() {
      serviceReads += 1;
      return {
        success: true,
        rows: [{
          service_id: REPLICA_ID,
          replica_id: REPLICA_ID,
          partition_id: PARTITION_ID,
          node_id: TARGET_NODE_ID,
          service_type: 'partition',
          address: `${TARGET_NODE_ID}/service/${REPLICA_ID}`,
          status: rowStatus,
          created_at: 100,
          updated_at: 200,
        }],
      };
    },
  };
  class StubReplicaHandler {
    constructor() {
      this.nodeId = TARGET_NODE_ID;
      this.logger = {warn() {}, info() {}, error() {}, debug() {}};
      this.localReplicas = new Map();
      this.tracked = new Map();
      this.replicaStateMachine = {
        getControlPlaneSystemTableGateway: () => gateway,
        observeAuthoritativeReplicaLifecycle: async () => {
          const res = await gateway.readAuthoritativeRows();
          return {available: true, row: res.rows[0]};
        },
        registerReplicaSnapshot: (id, snapshot) => {
          this.tracked.set(id, snapshot);
        },
        getState: (id) => this.tracked.get(id) ?? null,
      };
    }
    getTrackedService() {
      return null;
    }
    setLocalReplica(id, value) {
      this.localReplicas.set(id, value);
    }
    throwIfShuttingDown() {}
    async persistReplicaStatusWithRetry(_id, status) {
      persistedStatuses.push(status);
    }
    async updateReplicaStatus(_id, status) {
      persistedStatuses.push(status);
    }
  }
  assignReplicaHandlerCreateStatusMethods(StubReplicaHandler);

  const handler = new StubReplicaHandler();
  const {existed, observation} = await observeReplicaIdentity(handler, REPLICA_ID, false);
  assert.equal(existed, false);
  assert.equal(serviceReads, 1);

  const ok = await handler.persistReplicaCreateInitialStatus({
    operationId: OP_ID,
    partitionId: PARTITION_ID,
    replicaId: REPLICA_ID,
    pendingStatusPersisted: true,
    preObservedLifecycle: observation,
  });
  assert.equal(ok, true);
  assert.equal(serviceReads, 1, 'PENDING fresh create reuses single pre-observation without 3 extra reads');
  assert.deepEqual(persistedStatuses, [ReplicaStatus.CREATING]);

  // Anchor: SYNCING row still resumes from the single pre-observation without writing CREATING.
  rowStatus = ReplicaStatus.SYNCING;
  serviceReads = 0;
  persistedStatuses.length = 0;
  const syncingObs = await observeReplicaIdentity(handler, REPLICA_ID, false);
  assert.equal(syncingObs.existed, true);
  const resumeOpts = {
    operationId: OP_ID,
    partitionId: PARTITION_ID,
    replicaId: REPLICA_ID,
    pendingStatusPersisted: true,
    preObservedLifecycle: syncingObs.observation,
  };
  assert.equal(await handler.persistReplicaCreateInitialStatus(resumeOpts), true);
  assert.equal(serviceReads, 1, 'SYNCING resume uses single authoritative observation');
  assert.equal(resumeOpts.resumedLifecycleStatus, ReplicaStatus.SYNCING);
  assert.deepEqual(persistedStatuses, []);
});

test('B6: shouldSkipPeriodicReservationReconcile skips only active local non-leader followers', () => {
  const resPartitionId = INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS];
  const makeOwner = (services) => ({
    cdcIntegrationService: {
      partitionServicesProvider: () => services,
    },
  });

  const followerMap = new Map([
    ['res-r2', {
      partitionId: resPartitionId,
      isShutdown: false,
      raft: {readStatus: () => ({role: RAFT_ROLE.FOLLOWER})},
    }],
  ]);
  assert.equal(
    shouldSkipPeriodicReservationReconcile(makeOwner(followerMap)),
    true,
    'local storage_reservations-p1 follower skips redundant periodic sweep',
  );

  const leaderMap = new Map([
    ['res-r1', {
      partitionId: resPartitionId,
      isShutdown: false,
      raft: {readStatus: () => ({role: RAFT_ROLE.LEADER})},
    }],
  ]);
  assert.equal(
    shouldSkipPeriodicReservationReconcile(makeOwner(leaderMap)),
    false,
    'local storage_reservations-p1 leader always runs periodic sweep',
  );

  assert.equal(
    shouldSkipPeriodicReservationReconcile({}),
    false,
    'unwired coordinator retains periodic sweep',
  );

  const shutdownFollowerMap = new Map([
    ['res-r2', {
      partitionId: resPartitionId,
      isShutdown: true,
      raft: {readStatus: () => ({role: RAFT_ROLE.FOLLOWER})},
    }],
  ]);
  assert.equal(
    shouldSkipPeriodicReservationReconcile(makeOwner(shutdownFollowerMap)),
    false,
    'shutdown local replica does not suppress sweep',
  );
});
