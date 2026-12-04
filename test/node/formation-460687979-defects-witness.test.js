/**
 * Deterministic local failing witness suite for the proven product defects
 * introduced by commit 460687979 ("perf(formation): remove redundant
 * control-plane RPCs, Raft writes, and non-leader reservation sweeps").
 *
 * Exercises real production owners (ReplicaHandler, ReplicaStateMachine,
 * ReplicaCreateAdmissionOwner, RebalanceCoordinator,
 * OperationWorkflowRecoveryTimeout) over real SQLite-backed control-plane
 * authorities.
 *
 * Expected behavior:
 * - On 3af9551a0 (with 460687979): ALL witnesses FAIL, proving each defect.
 * - On 26da12407 (pre-460687979) or once properly repaired: ALL witnesses PASS.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  INITIAL_PARTITION_IDS,
  SYSTEM_TABLE_NAME,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {NUM, TABLES, WORKFLOW_STEP} from '../../src/constants/index.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {CREATE_ADMISSION_ERROR_CODE, ReplicaCreateAdmissionOwner} from
  '../../src/node/replica-create-admission-owner.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {observeReplicaIdentity} from '../../src/node/replica-prior-existence.js';
import {buildFailedCreateCleanupToken} from
  '../../src/rebalancer/failed-create-cleanup-token.js';
import {normalizeRebalancerEntityIdentity} from
  '../../src/rebalancer/rebalancer-entity-identity.js';
import {
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  createOperation,
  OperationType,
  ReplicaStatus,
  WORKFLOW_STEP_TO_STATUS,
} from '../../src/rebalancer/replica-status.js';
import {SQL} from '../../src/rebalancer/replica-operation-repository.js';
import {REPLICA_OPERATION_UPDATE_DISPOSITION} from
  '../../src/rebalancer/replica-operation-update-disposition.js';
import {
  RESERVATION_STATUS,
  STORAGE_CAPACITY_DEFAULT,
} from '../../src/rebalancer/storage-capacity-constants.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  createHandlerFixture,
  operationRow,
  routedCreateRequest,
  sqlOperationsAuthority,
  targetLifecycle,
} from '../test-helpers/replica-create-admission-recovery-fixture.js';
import {installCommittedOperationMutationFixture} from
  '../rebalancer/operation-outcome-fixture.js';
import {
  createCoordinatorSqlStore,
  createMockControlPlaneSystemTableGateway,
  createTestCoordinator,
} from '../rebalancer/test-helpers.js';

function initRebalancerConfig() {
  ConfigurationManager.resetInstance();
  ConfigurationManager.getInstance().initialize({
    rebalancer: {
      minimumReplicaBytes: NUM.TEN,
      partitionReplicaOverheadBytes: NUM.FIVE,
      storageReservationTtlMs: STORAGE_CAPACITY_DEFAULT.RESERVATION_TTL_MS,
    },
  });
}

async function seedOrphanedActiveReservation(coordinator, store, operationId, partitionId) {
  const input = {
    operationId,
    type: OperationType.ADD,
    partitionId,
    replicaId: `${partitionId}-r2`,
    sourceNodeId: coordinator.nodeId,
    targetNodeId: 'node-target-1',
  };
  const operation = {
    ...createOperation(input),
    ...normalizeRebalancerEntityIdentity(input),
  };
  assert.equal(await coordinator.repository.persistNewOperation(operation), true);
  const stepsHistory = [...operation.stepsHistory];
  for (const step of [WORKFLOW_STEP.SENDING, WORKFLOW_STEP.CREATING, WORKFLOW_STEP.SYNCING]) {
    const prior = stepsHistory.at(-1);
    stepsHistory.push({step, previousStep: prior.step, timestamp: prior.timestamp + 1});
  }
  const syncing = {
    ...operation,
    workflowStep: WORKFLOW_STEP.SYNCING,
    status: WORKFLOW_STEP_TO_STATUS[WORKFLOW_STEP.SYNCING],
    updatedAt: stepsHistory.at(-1).timestamp,
    stepsHistory,
  };
  const outcome = await coordinator.repository.persistOperationUpdate(syncing, {
    expectedWorkflowStep: operation.workflowStep,
  });
  assert.equal(outcome.disposition, REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED);
  await coordinator.createReservationForOperation(syncing, {
    resolvedEntitySizeBytes: NUM.HUNDRED,
  });
  // Delete the operation row so the active reservation is confirmed-absent (orphan).
  const deleted = store.submitMutation({
    operation: 'delete',
    tableName: TABLES.REPLICA_OPERATIONS,
    whereClause: {operation_id: operationId},
  });
  assert.equal(deleted.partitionResult.affectedRows, 1);
  return `res-${operationId}`;
}

test('W1 (Priority 1): preObservedLifecycle single-shot dispatch skips CREATING resume after async FAILED yield', async (t) => {
  // Seed create_admission_state: null so startup recovery barrier completes
  // cleanly with zero background tasks, then arm MATERIALIZED durably.
  const row = operationRow({
    create_admission_state: null,
    create_admission_owner_incarnation: 102,
  });
  const failedRow = targetLifecycle(row, {
    status: ReplicaStatus.FAILED,
    previous_state: ReplicaStatus.CREATING,
    cleanup_token: null,
  });
  const fixture = await createHandlerFixture({
    row,
    targetRow: failedRow,
    authorityFor: (cache) => sqlOperationsAuthority(cache, [row]),
  });
  const {handler, authority} = fixture;
  const invalidTransitions = [];
  handler.replicaStateMachine.on('transitionError', (ev) => invalidTransitions.push(ev));
  t.after(async () => {
    fixture.releaseFactory();
    await handler.shutdown();
    authority.close();
  });
  handler.initialize();
  await handler.awaitReplicaCreateAdmissionRecoveryBarrier();

  // Arm durable MATERIALIZED admission state and acquire evidence.
  await authority.gateway.updateSystemTableRow(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    {operation_id: row.operation_id},
    {create_admission_state: CREATE_ADMISSION_STATE.MATERIALIZED},
  );
  const owner = handler.getReplicaCreateAdmissionOwner();
  const evidence = await owner.takeoverRetained(authority.read(row.operation_id));
  assert.equal(evidence.admissionState, CREATE_ADMISSION_STATE.MATERIALIZED);

  // Step 1: Prior-existence check observes the FAILED row (never opened).
  const identity = await observeReplicaIdentity(handler, row.replica_id, false);
  assert.equal(identity.existed, false);
  const preObservedLifecycle = identity.observation ?? null;
  if (preObservedLifecycle) {
    assert.equal(preObservedLifecycle.row.status, ReplicaStatus.FAILED);
  }

  // Step 2: While restartFailedReplicaCreateStatus yields on
  // fenceFailedReplicaCreateRuntime, the durable SERVICES row for this same
  // attempt advances to CREATING.
  const origFence = handler.fenceFailedReplicaCreateRuntime.bind(handler);
  handler.fenceFailedReplicaCreateRuntime = async (...args) => {
    await origFence(...args);
    await authority.lifecycleStore.adapters.updateSystemTableRow(
      SYSTEM_TABLE_NAME.SERVICES,
      {service_id: row.replica_id, status: ReplicaStatus.FAILED},
      {status: ReplicaStatus.CREATING, state_entered_at: 25, updated_at: 25},
    );
  };

  // Step 3: persistReplicaCreateInitialStatus must adopt the durable CREATING
  // row via fresh observation after restartFailedReplicaCreateStatus yields
  // and returns false — never fall through to an invalid failed->creating write.
  const persisted = await handler.persistReplicaCreateInitialStatus({
    operationId: row.operation_id,
    partitionId: row.partition_id,
    replicaId: row.replica_id,
    pendingStatusPersisted: true,
    createAdmissionEvidence: evidence,
    createAttemptToken: evidence.attemptToken,
    preObservedLifecycle,
  });

  assert.equal(
    persisted,
    true,
    'resumePersistedCreateStatus must re-observe CREATING after async FAILED yield',
  );
  assert.equal(
    invalidTransitions.length,
    0,
    `expected zero invalid transitions, saw: ${JSON.stringify(invalidTransitions)}`,
  );
  assert.equal(handler.replicaStateMachine.getState(row.replica_id)?.state, ReplicaStatus.CREATING);
});

test('W2A (Priority 2): buildAppliedAdvanceEvidence fabricates operationTerminal=false when completed_at is non-null, breaking terminal failed-create cleanup custody', async (t) => {
  // Seed create_admission_state: null so startup recovery barrier completes
  // cleanly with zero background tasks, then arm MATERIALIZED durably.
  const row = operationRow({
    create_admission_state: null,
    create_admission_owner_incarnation: 102,
    completed_at: null,
  });
  const failedRow = targetLifecycle(row, {
    status: ReplicaStatus.FAILED,
    previous_state: ReplicaStatus.CREATING,
    cleanup_token: null,
  });
  const fixture = await createHandlerFixture({
    row,
    targetRow: failedRow,
    authorityFor: (cache) => sqlOperationsAuthority(cache, [row]),
  });
  const {handler, authority} = fixture;
  t.after(async () => {
    fixture.releaseFactory();
    await handler.shutdown();
    authority.close();
  });
  handler.initialize();
  await handler.awaitReplicaCreateAdmissionRecoveryBarrier();

  // Arm durable MATERIALIZED admission state and acquire valid open evidence
  // (operationTerminal === false).
  await authority.gateway.updateSystemTableRow(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    {operation_id: row.operation_id},
    {create_admission_state: CREATE_ADMISSION_STATE.MATERIALIZED},
  );
  const owner = handler.getReplicaCreateAdmissionOwner();
  const openEvidence = await owner.takeoverRetained(authority.read(row.operation_id));
  assert.equal(openEvidence.admissionState, CREATE_ADMISSION_STATE.MATERIALIZED);
  assert.equal(openEvidence.operationTerminal, false);

  // Coordinator durably marks the operation terminal FAILED (completed_at != null).
  await authority.gateway.updateSystemTableRow(
    SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
    {operation_id: row.operation_id, completed_at: null},
    {completed_at: 500, status: ReplicaStatus.FAILED, workflow_step: WORKFLOW_STEP.FAILED},
  );

  // Re-entry through the real handler path (retained recovery / internal handoff):
  // reconcileCreateAdmissionLifecycle advances admission MATERIALIZED -> FAILED,
  // and terminalFailedCreateResponse MUST observe operationTerminal === true,
  // claim failed-create cleanup, refuse physical start, and return ERROR.
  const request = {
    ...routedCreateRequest(row),
    createAdmissionEvidence: openEvidence,
  };
  const response = await handler.handleCreateReplica(request);

  assert.equal(
    response.status,
    ReplicaOperationResponseStatus.ERROR,
    `terminal FAILED operation must be refused with ERROR, got: ${JSON.stringify(response)}`,
  );
  assert.equal(
    fixture.physicalStarts(),
    0,
    'terminal FAILED operation must never start a physical worker',
  );
  const durableService = authority.lifecycleStore.durableRow(
    SYSTEM_TABLE_NAME.SERVICES,
    row.replica_id,
  );
  assert.equal(
    durableService.cleanup_token,
    buildFailedCreateCleanupToken(row.operation_id),
    'terminalFailedCreateResponse must claim failed-create cleanup token',
  );
});

test('W2B-1 (Priority 2): claim() must observe post-CAS CLOSED admission instead of returning fabricated ADMITTED evidence', async () => {
  const storedRow = operationRow({
    workflow_step: WORKFLOW_STEP.SENDING,
    create_admission_state: null,
    create_admission_token: null,
    create_admission_replica_created_at: null,
    create_admission_attempt_token: null,
    create_admission_previous_attempt_token: null,
    create_admission_attempt_seq: null,
    create_admission_workflow_updated_at: null,
    create_admission_owner_incarnation: null,
  });
  let closedAfterClaim = false;
  const gateway = {
    async readAuthoritativeRows(_table, sql) {
      if (sql.includes('FROM nodes')) {
        return {success: true, rows: [{node_id: storedRow.target_node_id, boot_incarnation: 102}]};
      }
      return {success: true, rows: [{...storedRow}]};
    },
    async updateSystemTableRow(_table, _where, data) {
      Object.assign(storedRow, data);
      // Simulate a concurrent close() committing right after the ADMITTED CAS
      // applied, before the post-CAS observation finishes.
      if (!closedAfterClaim && data.create_admission_state === CREATE_ADMISSION_STATE.ADMITTED) {
        closedAfterClaim = true;
        storedRow.create_admission_state = CREATE_ADMISSION_STATE.CLOSED;
      }
      return {success: true, outcome: 'applied', affectedRows: 1};
    },
  };
  const owner = new ReplicaCreateAdmissionOwner({
    gateway,
    nodeId: storedRow.target_node_id,
    ownerIncarnation: 102,
    now: () => 50,
  });
  await assert.rejects(
    () => owner.claim({
      operationId: storedRow.operation_id,
      operationType: OperationType.ADD,
      entityType: storedRow.entity_type,
      entityId: storedRow.entity_id,
      partitionId: storedRow.partition_id,
      replicaId: storedRow.replica_id,
      admissionToken: 'adm-closed-race',
      attemptToken: 'adm-closed-race:attempt:1',
      attemptSeq: 1,
      workflowUpdatedAt: storedRow.updated_at,
    }),
    (error) => error?.code === CREATE_ADMISSION_ERROR_CODE.STALE,
    'claim() must refuse an admission that was concurrently CLOSED after CAS apply',
  );
});

test('W2B-2 (Priority 2): claim() must not fabricate ADMITTED evidence on settledReplay outcome_not_retained when row is CLOSED', async () => {
  const storedRow = operationRow({
    workflow_step: WORKFLOW_STEP.SENDING,
    create_admission_state: CREATE_ADMISSION_STATE.CLOSED,
    create_admission_owner_incarnation: 102,
  });
  const gateway = {
    async readAuthoritativeRows(_table, sql) {
      if (sql.includes('FROM nodes')) {
        return {success: true, rows: [{node_id: storedRow.target_node_id, boot_incarnation: 102}]};
      }
      return {success: true, rows: [{...storedRow}]};
    },
    async updateSystemTableRow() {
      // Exact partition-write-kernel settledReplay shape when affectedRows is
      // unknown (e.g. replayed 0-row CAS whose original outcome wasn't retained).
      return {
        success: true,
        outcome: 'applied',
        settledReplay: 'outcome_not_retained',
      };
    },
  };
  const owner = new ReplicaCreateAdmissionOwner({
    gateway,
    nodeId: storedRow.target_node_id,
    ownerIncarnation: 102,
    now: () => 50,
  });
  await assert.rejects(
    () => owner.claim({
      operationId: storedRow.operation_id,
      operationType: OperationType.ADD,
      entityType: storedRow.entity_type,
      entityId: storedRow.entity_id,
      partitionId: storedRow.partition_id,
      replicaId: storedRow.replica_id,
      admissionToken: 'adm-settled-replay',
      attemptToken: 'adm-settled-replay:attempt:1',
      attemptSeq: 1,
      workflowUpdatedAt: storedRow.updated_at,
    }),
    (error) => error?.code === CREATE_ADMISSION_ERROR_CODE.STALE,
    'claim() must read back authoritative row on settledReplay outcome_not_retained',
  );
});

test('W3A (Priority 3): observeActiveReservationVisibilities fans out unbounded concurrent linearizable reads', async () => {
  initRebalancerConfig();
  const store = createCoordinatorSqlStore({});
  const sqlQueryEngine = {executeQuery: async (sql, params) => store.execute(sql, params)};
  const gateway = createMockControlPlaneSystemTableGateway(sqlQueryEngine);
  gateway.submitMutation = (mutation) => store.submitMutation(mutation);
  installCommittedOperationMutationFixture(gateway);

  const origRead = gateway.readAuthoritativeRows.bind(gateway);
  let activeVisibilityReads = 0;
  let maxConcurrentVisibilityReads = 0;
  let armed = false;

  gateway.readAuthoritativeRows = async (table, sql, params, options) => {
    if (armed && table === TABLES.REPLICA_OPERATIONS && sql === SQL.SELECT_OPERATION_BY_ID) {
      activeVisibilityReads += 1;
      maxConcurrentVisibilityReads = Math.max(
        maxConcurrentVisibilityReads,
        activeVisibilityReads,
      );
      try {
        await new Promise((resolve) => setImmediate(resolve));
        return await origRead(table, sql, params, options);
      } finally {
        activeVisibilityReads -= 1;
      }
    }
    return origRead(table, sql, params, options);
  };

  const coordinator = createTestCoordinator({
    nodeId: 'reconcile-w3a-node',
    sqlQueryEngine,
    controlPlaneSystemTableGateway: gateway,
    cdcIntegrationService: gateway.cdcIntegrationService,
  });

  try {
    for (let i = 0; i < 8; i += 1) {
      await seedOrphanedActiveReservation(
        coordinator, store, `op-orphan-a-${i}`, `p-orphan-a-${i}`,
      );
    }
    armed = true;
    await coordinator.reconcileReservations();

    assert.ok(
      maxConcurrentVisibilityReads <= 4,
      `visibility observation concurrency must be bounded (<=4), observed unbounded fan-out: ${maxConcurrentVisibilityReads}`,
    );
  } finally {
    try {
      await coordinator.shutdown();
    } finally {
      store.suspend();
      ConfigurationManager.resetInstance();
    }
  }
});

test('W3B (Priority 3): fail-fast Promise.all aborts whole reservation sweep before releasing any healthy orphans on a single rejection', async () => {
  initRebalancerConfig();
  const store = createCoordinatorSqlStore({});
  const sqlQueryEngine = {executeQuery: async (sql, params) => store.execute(sql, params)};
  const gateway = createMockControlPlaneSystemTableGateway(sqlQueryEngine);
  gateway.submitMutation = (mutation) => store.submitMutation(mutation);
  installCommittedOperationMutationFixture(gateway);

  const origRead = gateway.readAuthoritativeRows.bind(gateway);
  const FAIL_OP_ID = 'op-orphan-b-7';
  let armed = false;

  gateway.readAuthoritativeRows = async (table, sql, params, options) => {
    if (armed && table === TABLES.REPLICA_OPERATIONS && sql === SQL.SELECT_OPERATION_BY_ID) {
      await new Promise((resolve) => setImmediate(resolve));
      if (params?.[0] === FAIL_OP_ID) {
        throw new Error('simulated transient single-row visibility rejection');
      }
      return origRead(table, sql, params, options);
    }
    return origRead(table, sql, params, options);
  };

  const coordinator = createTestCoordinator({
    nodeId: 'reconcile-w3b-node',
    sqlQueryEngine,
    controlPlaneSystemTableGateway: gateway,
    cdcIntegrationService: gateway.cdcIntegrationService,
  });

  try {
    const reservationIds = [];
    for (let i = 0; i < 8; i += 1) {
      reservationIds.push(await seedOrphanedActiveReservation(
        coordinator, store, `op-orphan-b-${i}`, `p-orphan-b-${i}`,
      ));
    }
    armed = true;
    await coordinator.reconcileReservations().catch(() => null);

    // A rejection on op-orphan-b-7 must not prevent releasing op-orphan-b-0..6
    // (on 26da12407 sequential loop releases 0..6 before hitting 7).
    const released = reservationIds.filter((id) => {
      const r = store.execute(
        'SELECT status FROM storage_reservations WHERE reservation_id = ?',
        [id],
      ).rows[0];
      return r?.status === RESERVATION_STATUS.RELEASED;
    });
    assert.equal(
      released.length,
      7,
      `expected 7 healthy orphan reservations released despite 1 rejection, got ${released.length}`,
    );
  } finally {
    try {
      await coordinator.shutdown();
    } finally {
      store.suspend();
      ConfigurationManager.resetInstance();
    }
  }
});

test('W4 (Priority 4): follower skip stamps lastReservationReconcileAtMs, starving periodic sweep for 30s after failover to leader', async () => {
  initRebalancerConfig();
  const clock = new VirtualTimeSource({startMs: 100_000});
  const store = createCoordinatorSqlStore({});
  const sqlQueryEngine = {executeQuery: async (sql, params) => store.execute(sql, params)};
  const gateway = createMockControlPlaneSystemTableGateway(sqlQueryEngine);
  gateway.submitMutation = (mutation) => store.submitMutation(mutation);
  installCommittedOperationMutationFixture(gateway);

  let currentRole = RAFT_ROLE.FOLLOWER;
  const resPartitionId = INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.STORAGE_RESERVATIONS];
  const services = new Map([[
    'storage-res-r2',
    {
      partitionId: resPartitionId,
      isShutdown: false,
      raft: {readStatus: () => ({role: currentRole})},
    },
  ]]);
  gateway.cdcIntegrationService.partitionServicesProvider = () => services;

  const coordinator = createTestCoordinator({
    nodeId: 'reconcile-w4-node',
    sqlQueryEngine,
    controlPlaneSystemTableGateway: gateway,
    cdcIntegrationService: gateway.cdcIntegrationService,
    timeSource: clock,
  });

  try {
    const reservationId = await seedOrphanedActiveReservation(
      coordinator, store, 'op-orphan-failover', 'p-orphan-failover',
    );
    // Tick 1 at t=100_000 while this node is a FOLLOWER of storage_reservations-p1.
    await coordinator.workflowOwner.reconcilePeriodicReservations();

    // 1s later: leadership fails over to this node!
    clock.advance(1000);
    currentRole = RAFT_ROLE.LEADER;

    // Tick 2 at t=101_000 as the newly elected LEADER of storage_reservations-p1:
    // periodic reconciliation must run immediately instead of being throttled for
    // the next 29s by the skipped follower tick's timestamp.
    await coordinator.workflowOwner.reconcilePeriodicReservations();

    const finalRow = store.execute(
      'SELECT status FROM storage_reservations WHERE reservation_id = ?',
      [reservationId],
    ).rows[0];
    assert.equal(
      finalRow?.status,
      RESERVATION_STATUS.RELEASED,
      'newly elected storage_reservations-p1 leader must not be throttled for 30s by a prior skipped follower tick',
    );
  } finally {
    try {
      await coordinator.shutdown();
    } finally {
      store.suspend();
      ConfigurationManager.resetInstance();
    }
  }
});
