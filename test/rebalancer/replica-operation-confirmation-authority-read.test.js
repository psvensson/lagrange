import {createFixtureSystemMutationPort} from './test-helpers.js';
import {unavailableRetainedRepairPorts} from '../test-helpers/retained-repair-ports.js';
import {test} from '../../src/test-helpers/tap.js';
import {createTestCoordinator} from './test-helpers.js';
import {ERRORS, WORKFLOW_STEP} from '../../src/constants/index.js';
import {SERVICE_TYPE} from '../../src/constants/service.js';
import {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE,
  CONTROL_PLANE_READ_LEADER_MODE,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {ReplicaOperationRepository} from '../../src/rebalancer/replica-operation-repository.js';
import {
  REPLICA_OPERATION_UPDATE_DISPOSITION,
} from '../../src/rebalancer/replica-operation-update-disposition.js';
import {CREATE_ADMISSION_ERROR_CODE, ReplicaCreateAdmissionOwner} from
  '../../src/node/replica-create-admission-owner.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {
  buildReplicaCreateAdmissionToken,
  buildReplicaCreateAttemptToken,
} from '../../src/rebalancer/replica-create-admission-token.js';
import {
  runTerminalTransitionRepairAttempt,
} from '../../src/rebalancer/operation-workflow-terminal-transition-repair.js';

const TEST_NODE_ID = 'node-a';
const TEST_TARGET_NODE_ID = 'node-b';
const TEST_OPERATION_ID = 'op-confirm-authority';
const TEST_PARTITION_ID = 'replica_operations-p1';
const TEST_REPLICA_ID = 'replica_operations-p1-r5';
const TEST_CREATED_AT_MS = 1_000;
const TEST_TERMINAL_AT_MS = 2_000;
const TEST_RETRY_DELAY_MS = 1;
const TEST_VISIBILITY_TIMEOUT_MS = 0;

function makeRow(overrides = {}) {
  return {
    operation_id: TEST_OPERATION_ID,
    type: OperationType.ADD,
    partition_id: TEST_PARTITION_ID,
    replica_id: TEST_REPLICA_ID,
    source_node_id: TEST_NODE_ID,
    target_node_id: TEST_TARGET_NODE_ID,
    status: ReplicaStatus.ACTIVE,
    workflow_step: WORKFLOW_STEP.ACTIVE,
    created_at: TEST_CREATED_AT_MS,
    updated_at: TEST_TERMINAL_AT_MS,
    completed_at: TEST_TERMINAL_AT_MS,
    error_message: null,
    steps_history: JSON.stringify([
      {step: WORKFLOW_STEP.ACTIVE, timestamp: TEST_TERMINAL_AT_MS},
    ]),
    entity_type: SERVICE_TYPE.PARTITION,
    entity_id: TEST_PARTITION_ID,
    ...overrides,
  };
}

function createRepository(readAuthoritativeRows,
  executeQuery = async () => ({success: true, changes: 1})) {
  const gateway = {
    submitMutation: createFixtureSystemMutationPort(executeQuery),
    readAuthoritativeRows,
    executeQuery,
  };
  return new ReplicaOperationRepository({
    ...unavailableRetainedRepairPorts(),
    nodeId: TEST_NODE_ID,
    systemTableCache: {
      get: () => null,
      getAll: () => [],
      filter: () => [],
    },
    cdcIntegrationService: {},
    controlPlaneSystemTableGateway: gateway,
    authoritativeVisibilityTimeoutMs: TEST_VISIBILITY_TIMEOUT_MS,
    authoritativeVisibilityRetryDelayMs: TEST_RETRY_DELAY_MS,
    logger: {info() {}, warn() {}, error() {}, debug() {}},
  });
}

function cloneOperation(operation) {
  return {
    ...operation,
    stepsHistory: Array.isArray(operation.stepsHistory) ?
      operation.stepsHistory.map((entry) => ({...entry})) :
      [],
  };
}

function createRepairOwner(t, repository, projectedOperation) {
  // Keep production workflow construction and terminal release. Only the
  // repository observation transport below substitutes local/authority timing.
  const coordinator = createTestCoordinator({
    nodeId: TEST_NODE_ID,
    setTimeoutFn: () => ({armed: true}),
    clearTimeoutFn: () => {},
  });
  t.teardown(() => coordinator.shutdown());
  const owner = coordinator.workflowOwner;
  owner.repository = repository;
  owner.terminalTransitionRepairStateByOperationId.set(projectedOperation.operationId, {
    projectedOperation: cloneOperation(projectedOperation),
    persistenceRepair: true,
    persistOptions: {},
    attempt: 0,
  });
  return owner;
}

function makeReadRouter({localRows, authorityRows, readModes}) {
  return async (_tableName, _sql, _params, options = {}) => {
    readModes.push(options.authoritativeReadMode);
    if (
      options.authoritativeReadMode ===
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY
    ) {
      return {success: true, rows: localRows};
    }
    if (
      options.authoritativeReadMode ===
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED_SQL_FALLBACK
    ) {
      return {success: true, rows: authorityRows};
    }
    return {success: true, rows: []};
  };
}

test(
  'terminal repair confirms through authority when the local ledger row is stale',
  async (t) => {
    const readModes = [];
    const terminalRow = makeRow();
    const staleLocalRow = makeRow({
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.PENDING,
      updated_at: TEST_CREATED_AT_MS,
      completed_at: null,
    });
    const repository = createRepository(makeReadRouter({
      localRows: [staleLocalRow],
      authorityRows: [terminalRow],
      readModes,
    }));
    const projectedOperation = repository.rowToOperation(terminalRow);
    const owner = createRepairOwner(t, repository, projectedOperation);

    await runTerminalTransitionRepairAttempt(owner, projectedOperation.operationId);

    t.equal(
      owner.terminalTransitionRepairStateByOperationId.has(projectedOperation.operationId),
      false,
      'authority-confirmed terminal visibility should clear the retained repair state',
    );
    t.ok(
      readModes.includes(
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED_SQL_FALLBACK,
      ),
      'a stale local confirmation must escalate to the ledger authority',
    );
  },
);

test(
  'terminal repair confirms through authority when no local ledger row exists',
  async (t) => {
    const readModes = [];
    const terminalRow = makeRow({operation_id: 'op-confirm-authority-missing-local'});
    const repository = createRepository(makeReadRouter({
      localRows: [],
      authorityRows: [terminalRow],
      readModes,
    }));
    const projectedOperation = repository.rowToOperation(terminalRow);
    const owner = createRepairOwner(t, repository, projectedOperation);

    await runTerminalTransitionRepairAttempt(owner, projectedOperation.operationId);

    t.equal(
      owner.terminalTransitionRepairStateByOperationId.has(projectedOperation.operationId),
      false,
      'missing local ledger visibility should not strand a confirmed authority row',
    );
    t.ok(
      readModes.includes(
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED_SQL_FALLBACK,
      ),
      'an empty local confirmation must escalate to the ledger authority',
    );
  },
);

test(
  'terminal repair remains unconfirmed when the ledger authority lacks the row',
  async (t) => {
    const readModes = [];
    const terminalRow = makeRow({operation_id: 'op-confirm-authority-absent'});
    const staleLocalRow = makeRow({
      operation_id: terminalRow.operation_id,
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.PENDING,
      updated_at: TEST_CREATED_AT_MS,
      completed_at: null,
    });
    const repository = createRepository(makeReadRouter({
      localRows: [staleLocalRow],
      authorityRows: [],
      readModes,
    }));
    const projectedOperation = repository.rowToOperation(terminalRow);
    const owner = createRepairOwner(t, repository, projectedOperation);

    await t.rejects(runTerminalTransitionRepairAttempt(owner, projectedOperation.operationId),
      {code: 'OPERATION_PERSISTENCE_CONFIRMATION_UNRESOLVED', operationWriteCommitted: true},
      'a changed-row answer with unavailable authority stays explicitly unresolved');

    t.equal(
      owner.terminalTransitionRepairStateByOperationId.has(projectedOperation.operationId),
      true,
      'missing authority rows must keep repair armed instead of claiming success',
    );
    t.ok(
      readModes.includes(
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED_SQL_FALLBACK,
      ),
      'the no-weakening case should still prove it checked the authority',
    );
  },
);

test(
  'a failed escalated read must not erase local terminal-conflict evidence',
  async (t) => {
    const readModes = [];
    const projectedRow = makeRow({operation_id: 'op-conflict-guard-read-fail'});
    // A DIFFERENT durable terminal state already won locally.
    const conflictingLocalRow = makeRow({
      operation_id: projectedRow.operation_id,
      status: 'failed',
      workflow_step: WORKFLOW_STEP.FAILED,
      updated_at: TEST_TERMINAL_AT_MS + 1,
      completed_at: TEST_TERMINAL_AT_MS + 1,
    });
    const repository = createRepository(async (_tableName, _sql, _params, options = {}) => {
      readModes.push(options.authoritativeReadMode);
      if (
        options.authoritativeReadMode ===
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY
      ) {
        return {success: true, rows: [conflictingLocalRow]};
      }
      // Escalated read is unreachable (pressure-deferred / transport failure).
      return {success: false, rows: [], error: 'Message timeout'};
    });
    const projectedOperation = repository.rowToOperation(projectedRow);

    const rejected =
      await repository.shouldRejectConflictingTerminalTransitionMutation(
        projectedOperation,
      );

    t.equal(
      rejected,
      true,
      'a locally visible different terminal row must reject even when the escalated read fails',
    );
    t.ok(
      readModes.includes(
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED_SQL_FALLBACK,
      ),
      'the guard escalated before falling back to local evidence',
    );
  },
);

test(
  'the escalated confirmation read is pinned to the ledger authority leader',
  async (t) => {
    const escalatedReads = [];
    const terminalRow = makeRow({operation_id: 'op-leader-pin'});
    const repository = createRepository(async (_tableName, _sql, _params, options = {}) => {
      if (
        options.authoritativeReadMode ===
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_LOCAL_ONLY
      ) {
        return {success: true, rows: []};
      }
      escalatedReads.push(options);
      return {success: true, rows: [terminalRow]};
    });
    const projectedOperation = repository.rowToOperation(terminalRow);
    const owner = createRepairOwner(t, repository, projectedOperation);

    await runTerminalTransitionRepairAttempt(owner, projectedOperation.operationId);

    t.ok(escalatedReads.length > 0, 'the escalated read must run');
    t.ok(
      escalatedReads.every((options) =>
        options.leaderMode === CONTROL_PLANE_READ_LEADER_MODE.PREFERRED),
      'every escalated read must pin to the partition leader so a self-stale replica cannot serve it',
    );
  },
);

test(
  'composed workflow UPDATE confirmation and CREATE admission progression preserve both write visibility and physical permission boundaries',
  async (t) => {
    const admissionToken = buildReplicaCreateAdmissionToken({
      operationId: TEST_OPERATION_ID,
      operationType: OperationType.ADD,
      entityType: SERVICE_TYPE.PARTITION,
      entityId: TEST_PARTITION_ID,
      partitionId: TEST_PARTITION_ID,
      replicaId: TEST_REPLICA_ID,
      targetNodeId: TEST_TARGET_NODE_ID,
      workflowUpdatedAt: TEST_CREATED_AT_MS,
    });
    const attemptToken = buildReplicaCreateAttemptToken(admissionToken, 1);
    let authoritativeRow = makeRow({
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.SENDING,
      updated_at: TEST_CREATED_AT_MS,
      completed_at: null,
      create_admission_state: null,
      create_admission_token: null,
      create_admission_replica_created_at: null,
      create_admission_attempt_token: null,
      create_admission_previous_attempt_token: null,
      create_admission_attempt_seq: null,
      create_admission_workflow_updated_at: null,
      create_admission_owner_incarnation: null,
    });
    let admissionOwner = null;
    let claimedEvidence = null;

    const sharedGateway = {
      readAuthoritativeRows: async (tableName) => {
        if (tableName === 'nodes') {
          return {
            success: true,
            rows: [{node_id: TEST_TARGET_NODE_ID, boot_incarnation: 1}],
          };
        }
        return {
          success: true,
          rows: [{...authoritativeRow}],
        };
      },
      updateSystemTableRow: async (_table, whereClause, data) => {
        const matches = Object.entries(whereClause).every(([col, val]) =>
          (authoritativeRow[col] ?? null) === val);
        if (!matches) {
          return {success: true, changes: 0, partitionResult: {affectedRows: 0}};
        }
        authoritativeRow = {...authoritativeRow, ...data};
        return {success: true, changes: 1, partitionResult: {affectedRows: 1}};
      },
      submitMutation: async (mutation) => {
        const data = mutation?.data || {};
        authoritativeRow = {...authoritativeRow, ...data};
        // Before the workflow writer's confirmation read runs, the actual
        // ReplicaCreateAdmissionOwner advances ADMITTED -> MATERIALIZED.
        if (admissionOwner && claimedEvidence) {
          claimedEvidence = await admissionOwner.markMaterialized(claimedEvidence);
        }
        return {success: true, partitionResult: {affectedRows: 1}};
      },
      cdcIntegrationService: {
        insertSystemTableRow: async () => ({success: true}),
        updateSystemTableRow: async () => ({success: true}),
      },
    };

    admissionOwner = new ReplicaCreateAdmissionOwner({
      nodeId: TEST_TARGET_NODE_ID,
      ownerIncarnation: 1,
      gateway: sharedGateway,
    });
    claimedEvidence = await admissionOwner.claim({
      operationId: TEST_OPERATION_ID,
      operationType: OperationType.ADD,
      entityType: SERVICE_TYPE.PARTITION,
      entityId: TEST_PARTITION_ID,
      partitionId: TEST_PARTITION_ID,
      replicaId: TEST_REPLICA_ID,
      targetNodeId: TEST_TARGET_NODE_ID,
      admissionToken,
      workflowUpdatedAt: TEST_CREATED_AT_MS,
      attemptToken,
      attemptSeq: 1,
    });
    t.equal(
      claimedEvidence?.admissionState,
      CREATE_ADMISSION_STATE.ADMITTED,
      'admission owner claims ADMITTED on the shared row',
    );

    const repository = new ReplicaOperationRepository({
      ...unavailableRetainedRepairPorts(),
      nodeId: TEST_NODE_ID,
      systemTableCache: {get: () => null, getAll: () => [], filter: () => []},
      cdcIntegrationService: {},
      controlPlaneSystemTableGateway: sharedGateway,
      authoritativeVisibilityTimeoutMs: TEST_VISIBILITY_TIMEOUT_MS,
      authoritativeVisibilityRetryDelayMs: TEST_RETRY_DELAY_MS,
      logger: {info() {}, warn() {}, error() {}, debug() {}},
    });
    const callerSnapshot = repository.rowToOperation({...authoritativeRow});
    const workflowUpdate = {
      ...callerSnapshot,
      status: ReplicaStatus.SYNCING,
      workflowStep: WORKFLOW_STEP.SYNCING,
      updatedAt: TEST_TERMINAL_AT_MS,
    };

    const updateResult = await repository.persistOperationUpdate(
      workflowUpdate,
      {disableSystemWriteSession: true},
    );
    t.equal(updateResult.persisted, true, 'workflow UPDATE confirms despite concurrent admission progression');
    t.equal(
      updateResult.disposition,
      REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
      'workflow UPDATE reports UPDATED disposition',
    );
    t.equal(
      claimedEvidence?.admissionState,
      CREATE_ADMISSION_STATE.MATERIALIZED,
      'admission owner concurrently advanced to MATERIALIZED',
    );

    // Stale admission work still receives no physical permission from the admission owner.
    const staleEvidence = {
      ...claimedEvidence,
      admissionToken: `${admissionToken}-stale`,
    };
    await t.rejects(
      admissionOwner.markProgress(staleEvidence, CREATE_ADMISSION_STATE.ACTIVE),
      {code: CREATE_ADMISSION_ERROR_CODE.STALE},
      'stale admission token still receives no permission from ReplicaCreateAdmissionOwner',
    );
  },
);

test(
  'operation visibility permits legitimate membership-lane release and rejects negative identity controls',
  async (t) => {
    const repository = createRepository(async () => ({success: true, rows: []}));
    const baseExpected = repository.rowToOperation(makeRow({
      type: OperationType.REPLACE,
      status: ReplicaStatus.SYNCING,
      workflow_step: WORKFLOW_STEP.SYNCING,
      updated_at: TEST_TERMINAL_AT_MS,
      completed_at: null,
      source_replica_id: 'mg-p1-r1',
      message_group_membership_lane_key: 'message-group:mg-p1',
      message_group_membership_phase: 'source_removal_proposal_in_flight',
      message_group_membership_obligation_state: 'unknown',
      message_group_membership_identity: '{"groupId":"mg-p1"}',
      create_admission_state: CREATE_ADMISSION_STATE.ADMITTED,
      create_admission_token: 'adm-token-1',
      create_admission_attempt_seq: 2,
    }));

    const releasedMembershipObserved = {
      ...baseExpected,
      messageGroupMembershipLaneKey: null,
      messageGroupMembershipPhase: 'source_removed',
      messageGroupMembershipObligationState: 'settled',
      messageGroupRemovalStamp: '{"term":2}',
    };
    t.equal(
      repository.isReplicaOperationVisibilitySatisfied(
        baseExpected,
        releasedMembershipObserved,
      ),
      true,
      'legitimate membership-lane release to NULL with settled obligation satisfies visibility',
    );

    const negativeCases = [
      ['different operationId', {...baseExpected, operationId: 'op-other'}],
      ['different replicaId', {...baseExpected, replicaId: 'r-other'}],
      ['different workflowStep', {...baseExpected, workflowStep: WORKFLOW_STEP.CREATING}],
      ['different status', {...baseExpected, status: ReplicaStatus.CREATING}],
      ['older workflow updatedAt', {...baseExpected, updatedAt: TEST_TERMINAL_AT_MS - 1}],
      ['different admission token', {...baseExpected, createAdmissionToken: 'adm-other'}],
      ['lower admission attemptSeq', {...baseExpected, createAdmissionAttemptSeq: 1}],
      ['different sourceReplicaId', {...baseExpected, sourceReplicaId: 'mg-p1-r9'}],
      ['different membership identity', {...baseExpected, messageGroupMembershipIdentity: '{"groupId":"other"}'}],
      [
        'unsettled cleared membership lane key',
        {
          ...baseExpected,
          messageGroupMembershipLaneKey: null,
          messageGroupMembershipObligationState: 'unknown',
        },
      ],
    ];
    for (const [label, observed] of negativeCases) {
      t.equal(
        repository.isReplicaOperationVisibilitySatisfied(baseExpected, observed),
        false,
        `visibility rejects ${label}`,
      );
    }

    const pendingExpected = {
      ...baseExpected,
      workflowStep: WORKFLOW_STEP.PENDING,
      status: ReplicaStatus.PENDING,
    };
    t.equal(
      repository.isReplicaOperationVisibilitySatisfied(pendingExpected, {
        ...pendingExpected,
        createAdmissionState: CREATE_ADMISSION_STATE.MATERIALIZED,
      }),
      false,
      'initial PENDING comparison remains strict on admission fields',
    );
  },
);

test(
  'losing terminal write adopts earlier winner updatedAt so subsequent visibility check accepts the winner',
  async (t) => {
    const earlierWinnerRow = makeRow({
      status: ReplicaStatus.ACTIVE,
      workflow_step: WORKFLOW_STEP.ACTIVE,
      updated_at: TEST_CREATED_AT_MS,
      completed_at: TEST_CREATED_AT_MS,
    });
    const repository = createRepository(async () => ({
      success: true,
      rows: [earlierWinnerRow],
    }));
    const losingProjection = {
      ...repository.rowToOperation(earlierWinnerRow),
      status: ReplicaStatus.FAILED,
      workflowStep: WORKFLOW_STEP.FAILED,
      updatedAt: TEST_TERMINAL_AT_MS + 5_000,
      completedAt: TEST_TERMINAL_AT_MS + 5_000,
      errorMessage: 'late losing failure',
    };

    const result = await repository.persistOperationUpdate(losingProjection, {
      terminalTransition: true,
    });
    t.equal(
      result.disposition,
      REPLICA_OPERATION_UPDATE_DISPOSITION.TERMINAL_ADOPTED,
      'losing writer reports TERMINAL_ADOPTED',
    );
    t.equal(
      losingProjection.updatedAt,
      TEST_CREATED_AT_MS,
      'losing projection adopts the winning terminal updatedAt timestamp',
    );
    t.equal(
      repository.isReplicaOperationVisibilitySatisfied(
        losingProjection,
        repository.rowToOperation(earlierWinnerRow),
      ),
      true,
      'adopted projection accepts the earlier winning row through the timestamp floor check',
    );
  },
);

test(
  'persistNewOperation and confirmReplicaOperationVisibility accept monotonically progressed workflowStep ' +
    'when remote leader advances PENDING -> SENDING / CREATING / ACTIVE mid-insert',
  async (t) => {
    const progressedSteps = [
      [WORKFLOW_STEP.SENDING, ReplicaStatus.PENDING],
      [WORKFLOW_STEP.CREATING, ReplicaStatus.CREATING],
      [WORKFLOW_STEP.SYNCING, ReplicaStatus.SYNCING],
      [WORKFLOW_STEP.ACTIVE, ReplicaStatus.ACTIVE],
      [WORKFLOW_STEP.FAILED, ReplicaStatus.FAILED],
    ];
    for (const [observedStep, observedStatus] of progressedSteps) {
      let authoritativePolls = 0;
      const progressedRow = makeRow({
        type: OperationType.ADD,
        status: observedStatus,
        workflow_step: observedStep,
        created_at: TEST_CREATED_AT_MS,
        updated_at: TEST_CREATED_AT_MS + 120,
        completed_at:
          observedStep === WORKFLOW_STEP.ACTIVE ||
          observedStep === WORKFLOW_STEP.FAILED ?
            TEST_CREATED_AT_MS + 120 :
            null,
        create_admission_state: CREATE_ADMISSION_STATE.MATERIALIZED,
        create_admission_token: 'adm-token-progressed',
        create_admission_attempt_seq: 2,
      });
      const repository = createRepository(async () => {
        authoritativePolls += 1;
        return {
          success: true,
          rows: [progressedRow],
        };
      });
      const pendingInsertOperation = repository.rowToOperation(makeRow({
        type: OperationType.ADD,
        status: ReplicaStatus.PENDING,
        workflow_step: WORKFLOW_STEP.PENDING,
        created_at: TEST_CREATED_AT_MS,
        updated_at: TEST_CREATED_AT_MS,
        completed_at: null,
        create_admission_state: CREATE_ADMISSION_STATE.ADMITTED,
        create_admission_token: 'adm-token-progressed',
        create_admission_attempt_seq: 1,
      }));
      const persisted = await repository.persistNewOperation(
        pendingInsertOperation,
      );
      t.equal(
        persisted,
        true,
        `persistNewOperation confirms immediately when remote leader advanced PENDING -> ${observedStep}`,
      );
      t.equal(
        authoritativePolls,
        1,
        `PENDING -> ${observedStep} confirms on first authoritative poll without 5s retry loop`,
      );
      t.equal(
        repository.isReplicaOperationVisibilitySatisfied(
          pendingInsertOperation,
          {
            ...repository.rowToOperation(progressedRow),
            targetNodeId: 'node-wrong',
          },
        ),
        false,
        `progressed ${observedStep} row with mismatched targetNodeId is rejected`,
      );
      t.equal(
        repository.isReplicaOperationVisibilitySatisfied(
          pendingInsertOperation,
          {
            ...repository.rowToOperation(progressedRow),
            partitionId: 'other-partition-p1',
          },
        ),
        false,
        `progressed ${observedStep} row with mismatched partitionId is rejected`,
      );
    }
  },
);

test(
  'an applied insert confirmed against a progressed row records the confirmed ' +
    'row in the incomplete-operation observation, never the superseded PENDING write',
  async (t) => {
    const progressedSteps = [
      [WORKFLOW_STEP.CREATING, ReplicaStatus.CREATING, false],
      [WORKFLOW_STEP.ACTIVE, ReplicaStatus.ACTIVE, true],
      [WORKFLOW_STEP.FAILED, ReplicaStatus.FAILED, true],
    ];
    for (const [observedStep, observedStatus, terminal] of progressedSteps) {
      const progressedRow = makeRow({
        type: OperationType.ADD,
        status: observedStatus,
        workflow_step: observedStep,
        created_at: TEST_CREATED_AT_MS,
        updated_at: TEST_CREATED_AT_MS + 120,
        completed_at: terminal ? TEST_CREATED_AT_MS + 120 : null,
      });
      const repository = createRepository(async () => ({
        success: true,
        rows: [progressedRow],
      }));
      const pendingInsertOperation = repository.rowToOperation(makeRow({
        type: OperationType.ADD,
        status: ReplicaStatus.PENDING,
        workflow_step: WORKFLOW_STEP.PENDING,
        created_at: TEST_CREATED_AT_MS,
        updated_at: TEST_CREATED_AT_MS,
        completed_at: null,
      }));
      t.equal(
        await repository.persistNewOperation(pendingInsertOperation),
        true,
        `the applied insert confirms against PENDING -> ${observedStep}`,
      );
      const observed = repository.lastIncompleteOperationObservation
        .filter((entry) => entry.operationId === TEST_OPERATION_ID)
        .map((entry) => entry.workflowStep);
      t.same(
        observed,
        terminal ? [] : [observedStep],
        `PENDING -> ${observedStep}: the observation holds the confirmed row`,
      );
    }
  },
);

// Exact CAS (isReplicaOperationVisibilitySatisfied): wherever a write did
// not apply, or is not known to have applied, the durable row confirms it
// only when it IS that write. A row that has progressed past the write is
// someone else's state; only an applied write's confirmation
// (isAppliedReplicaOperationWriteVisible) accepts monotonic progression. Each
// zero-change / recovery site refuses the progressed row and accepts the
// exact one, so making the CAS monotonic fails these tests.
const CAS_OPERATION_ID = 'op-exact-cas';
const CAS_WRITE_AT_MS = TEST_CREATED_AT_MS + 10;
const CAS_PROGRESSED_AT_MS = TEST_CREATED_AT_MS + 120;

// The writer's write: an ADD advancing PENDING -> SENDING.
function casWriteRow() {
  return makeRow({
    operation_id: CAS_OPERATION_ID,
    status: ReplicaStatus.PENDING,
    workflow_step: WORKFLOW_STEP.SENDING,
    updated_at: CAS_WRITE_AT_MS,
    completed_at: null,
  });
}

// The durable row a remote owner moved past the write (monotonically).
function casProgressedRow(workflowStep, status, terminal) {
  return makeRow({
    operation_id: CAS_OPERATION_ID,
    status,
    workflow_step: workflowStep,
    updated_at: CAS_PROGRESSED_AT_MS,
    completed_at: terminal ? CAS_PROGRESSED_AT_MS : null,
  });
}

function rowsRepository(row, executeQuery) {
  return createRepository(async () => ({success: true, rows: [row]}),
    executeQuery);
}

test('exact CAS: a zero-change expected-step update against a row that ' +
  'progressed past it is REFUSED, never an idempotent replay ' +
  '(resolveZeroChangeOperationUpdate)', async (t) => {
  const zeroChange = async () => ({success: true, changes: 0});
  const progressed = rowsRepository(
    casProgressedRow(WORKFLOW_STEP.CREATING, ReplicaStatus.CREATING, false),
    zeroChange);
  const refused = await progressed.persistOperationUpdate(
    progressed.rowToOperation(casWriteRow()),
    {expectedWorkflowStep: WORKFLOW_STEP.PENDING});
  t.equal(refused.persisted, false);
  t.equal(refused.disposition, REPLICA_OPERATION_UPDATE_DISPOSITION.REFUSED,
    'SENDING written, CREATING durable: the CAS lost');

  const exact = rowsRepository(casWriteRow(), zeroChange);
  const replay = await exact.persistOperationUpdate(
    exact.rowToOperation(casWriteRow()),
    {expectedWorkflowStep: WORKFLOW_STEP.PENDING});
  t.equal(replay.persisted, true);
  t.equal(replay.disposition,
    REPLICA_OPERATION_UPDATE_DISPOSITION.IDEMPOTENT_REPLAY,
    'control: the durable row IS the write');
});

test('exact CAS: an expected-step write is refused before it is sent when ' +
  'the durable row progressed past it to a terminal state ' +
  '(shouldRejectExpectedWorkflowStepMutation)', async (t) => {
  const progressed = rowsRepository(
    casProgressedRow(WORKFLOW_STEP.ACTIVE, ReplicaStatus.ACTIVE, true));
  t.equal(await progressed.shouldRejectExpectedWorkflowStepMutation(
    progressed.rowToOperation(casWriteRow()), WORKFLOW_STEP.PENDING), true,
  'SENDING written, ACTIVE (terminal) durable: refused');

  const exact = rowsRepository(casWriteRow());
  t.equal(await exact.shouldRejectExpectedWorkflowStepMutation(
    exact.rowToOperation(casWriteRow()), WORKFLOW_STEP.PENDING), false,
  'control: the durable row IS the write');
});

test('exact CAS: a durable terminal row that progressed past a write is a ' +
  'conflicting terminal, never the write itself ' +
  '(queryConflictingTerminalAuthorityOperation)', async (t) => {
  // Production terminal writers carry a terminal row, which the monotonic
  // predicate never treats as progressed; this pins the guard's own CAS for
  // any write it is asked about.
  const progressed = rowsRepository(
    casProgressedRow(WORKFLOW_STEP.FAILED, ReplicaStatus.FAILED, true));
  const conflict = await progressed.queryConflictingTerminalAuthorityOperation(
    progressed.rowToOperation(casWriteRow()));
  t.equal(conflict?.workflowStep, WORKFLOW_STEP.FAILED,
    'SENDING written, FAILED (terminal) durable: the terminal won');

  const exactTerminalRow = casProgressedRow(WORKFLOW_STEP.FAILED,
    ReplicaStatus.FAILED, true);
  const exact = rowsRepository(exactTerminalRow);
  t.equal(await exact.queryConflictingTerminalAuthorityOperation(
    exact.rowToOperation(exactTerminalRow)), null,
  'control: the durable terminal IS the write');
});

test('exact CAS: a retryable failed mutation is not recovered by a durable ' +
  'row that progressed past the write (recoverPersistedReplicaOperationUpdate)',
async (t) => {
  const retryableFailure = {
    success: false,
    error: ERRORS.NO_LEADER_AVAILABLE_FOR_WRITE,
    deferRetry: true,
  };
  for (const [step, status, terminal] of [
    [WORKFLOW_STEP.CREATING, ReplicaStatus.CREATING, false],
    [WORKFLOW_STEP.ACTIVE, ReplicaStatus.ACTIVE, true],
  ]) {
    const progressed = rowsRepository(casProgressedRow(step, status, terminal));
    t.equal(await progressed.recoverPersistedReplicaOperationUpdate(
      progressed.rowToOperation(casWriteRow()), retryableFailure), false,
    `SENDING written, ${step} durable: the failed write is not recovered`);
  }
  const exact = rowsRepository(casWriteRow());
  t.equal(await exact.recoverPersistedReplicaOperationUpdate(
    exact.rowToOperation(casWriteRow()), retryableFailure), true,
  'control: the durable row IS the write, so it landed');
});

test('same-step update (e.g. bootstrap dispatch-hold release) never falsely ' +
  'confirms against a stale local follower row under same-ms or cross-node ' +
  'clock skew, and escalates to leader confirmation cleanly', async (t) => {
  for (const [label, releasedUpdatedAt] of [
    ['same-millisecond updatedAt', TEST_CREATED_AT_MS],
    ['clock-skewed earlier updatedAt', TEST_CREATED_AT_MS - 480],
  ]) {
    const preReleaseRow = makeRow({
      operation_id: 'op-hold-release',
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: TEST_CREATED_AT_MS,
      updated_at: TEST_CREATED_AT_MS,
      completed_at: null,
      steps_history: JSON.stringify([{
        step: WORKFLOW_STEP.PENDING,
        timestamp: TEST_CREATED_AT_MS,
        dispatchHold: 'bootstrap_topology_dispatch_deferred',
      }]),
    });
    const releasedRow = makeRow({
      operation_id: 'op-hold-release',
      status: ReplicaStatus.PENDING,
      workflow_step: WORKFLOW_STEP.PENDING,
      created_at: TEST_CREATED_AT_MS,
      updated_at: releasedUpdatedAt,
      completed_at: null,
      steps_history: JSON.stringify([{
        step: WORKFLOW_STEP.PENDING,
        timestamp: TEST_CREATED_AT_MS,
        replicaIds: ['r1', 'r2', 'r3'],
      }]),
    });

    const readModes = [];
    const repository = createRepository(
      makeReadRouter({
        localRows: [preReleaseRow],
        authorityRows: [releasedRow],
        readModes,
      }),
      async () => ({success: true, changes: 1}),
    );

    const releasedOp = repository.rowToOperation(releasedRow);
    const outcome = await repository.persistOperationUpdate(releasedOp, {
      expectedWorkflowStep: WORKFLOW_STEP.PENDING,
      expectedStepsHistory: JSON.parse(preReleaseRow.steps_history),
    });

    t.equal(outcome.persisted, true, `${label}: update confirmed as persisted`);
    t.equal(
      outcome.disposition,
      REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
      `${label}: disposition is UPDATED (never UPDATE_NOT_CONFIRMED)`,
    );
    t.same(
      outcome.operation.stepsHistory,
      releasedOp.stepsHistory,
      `${label}: confirmed row comes from leader, not stale local follower`,
    );
    t.ok(
      readModes.includes(
        CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED_SQL_FALLBACK,
      ),
      `${label}: stale local follower read escalated to leader authority`,
    );
  }
});

test('same-step confirmation fails closed when observed stepsHistory is missing ' +
  'and confirms cleanly on genuine monotonic same-step progression', async (t) => {
  const expectedHistory = [{
    step: WORKFLOW_STEP.PENDING,
    timestamp: TEST_CREATED_AT_MS,
    replicaIds: ['r1', 'r2', 'r3'],
  }];
  const missingHistoryLocalRow = makeRow({
    operation_id: 'op-missing-history',
    status: ReplicaStatus.PENDING,
    workflow_step: WORKFLOW_STEP.PENDING,
    created_at: TEST_CREATED_AT_MS,
    updated_at: TEST_CREATED_AT_MS + 10,
    completed_at: null,
    steps_history: JSON.stringify([]),
  });
  const monotonicAuthorityRow = makeRow({
    operation_id: 'op-missing-history',
    status: ReplicaStatus.PENDING,
    workflow_step: WORKFLOW_STEP.PENDING,
    created_at: TEST_CREATED_AT_MS,
    updated_at: TEST_CREATED_AT_MS + 20,
    completed_at: null,
    steps_history: JSON.stringify(expectedHistory),
  });
  const stripHistoryForLocalRow = (repo) => {
    const original = repo.rowToOperation.bind(repo);
    repo.rowToOperation = (row) => {
      const op = original(row);
      if (row === missingHistoryLocalRow) {
        return {...op, stepsHistory: undefined};
      }
      return op;
    };
  };

  // 1. Missing observed stepsHistory locally MUST fail closed and escalate to leader authority.
  const escalateModes = [];
  const escalatingRepo = createRepository(
    makeReadRouter({
      localRows: [missingHistoryLocalRow],
      authorityRows: [monotonicAuthorityRow],
      readModes: escalateModes,
    }),
    async () => ({success: true, changes: 1}),
  );
  stripHistoryForLocalRow(escalatingRepo);
  const expectedOp = escalatingRepo.rowToOperation(monotonicAuthorityRow);
  const confirmed = await escalatingRepo.persistOperationUpdate(expectedOp, {
    expectedWorkflowStep: WORKFLOW_STEP.PENDING,
  });
  t.equal(confirmed.persisted, true, 'confirmed after escalating past missing local stepsHistory');
  t.equal(confirmed.disposition, REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED);
  t.same(confirmed.operation.stepsHistory, expectedHistory);
  t.ok(
    escalateModes.includes(
      CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_PREFERRED_SQL_FALLBACK,
    ),
    'missing local stepsHistory escalated to authoritative leader read instead of failing open',
  );

  // 2. If the authoritative leader row ALSO lacks stepsHistory when expected carries one,
  //    confirmation must fail closed (refuse to claim UPDATED).
  const failClosedRepo = createRepository(
    makeReadRouter({
      localRows: [missingHistoryLocalRow],
      authorityRows: [missingHistoryLocalRow],
      readModes: [],
    }),
    async () => ({success: true, changes: 1}),
  );
  stripHistoryForLocalRow(failClosedRepo);
  await t.rejects(
    failClosedRepo.persistOperationUpdate(expectedOp, {
      expectedWorkflowStep: WORKFLOW_STEP.PENDING,
    }),
    {code: 'OPERATION_PERSISTENCE_CONFIRMATION_UNRESOLVED'},
    'missing authoritative stepsHistory fails closed instead of confirming',
  );
});
