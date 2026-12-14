// Discriminating witnesses for partial genesis founding generation abort:
// when any sibling founder ADD of a multi-founder GENESIS FOUND generation
// terminally fails while zero founders reached ACTIVE, both the answering
// leader's fresh-create release owner (decideFreshCreateRelease) and the
// workflow recovery owner (reconcileOperationLifecycle) abort the remaining
// incomplete founders instead of hanging until the 300s SYNCING timeout.
import assert from 'node:assert/strict';
import {afterEach, test} from 'node:test';

import {
  SERVICE_STATUS,
  UNIFIED_SERVICE_TYPE,
  WORKFLOW_STEP,
} from '../../src/constants/index.js';
import {createParticipantReleaseAuthorizationOwner} from
  '../../src/node/participant-release-authorization-owner.js';
import {
  ReplicaCreateAdmissionOwner,
} from '../../src/node/replica-create-admission-owner.js';
import {
  PARTICIPANT_CUTOVER_OUTCOME as OUTCOME,
} from '../../src/partition/partition-participant-transaction-cutover-constants.js';
import {genesisStamp} from '../../src/raft/raft-committed-membership-stamp.js';
import {
  FOUNDING_COHORT_ABORT_REASON,
  findFailedFoundingCohortSibling,
  formatFoundingCohortAbortError,
  foundingCohortRecordFromSqlRow,
  readMultiFounderPartitionAdd,
} from '../../src/rebalancer/founding-cohort-abort-policy.js';
import {OPERATION_RECONCILE_OUTCOME} from
  '../../src/rebalancer/operation-workflow-reconcile-outcome.js';
import {buildOperationTransitionOutcome} from
  '../../src/rebalancer/operation-workflow-transition-outcome.js';
import {REPLICA_OPERATION_UPDATE_DISPOSITION} from
  '../../src/rebalancer/replica-operation-update-disposition.js';
import {PLACEMENT_TRANSITION_KIND} from
  '../../src/rebalancer/replica-placement-owner-constants.js';
import {
  OPERATION_METADATA_KEY,
  OperationType,
  ReplicaStatus,
} from '../../src/rebalancer/replica-status.js';
import {
  createTestCoordinator,
} from './test-helpers.js';

const PARTITION = 'tbl-split-child_p_left';
const ENTRY_GEN1 = 'placement-owner:node-a:admit:tbl-split-child_p_left:gen-1';
const ENTRY_GEN0 = 'placement-owner:node-a:admit:tbl-split-child_p_left:gen-0';
const FOUNDING_INTENT = 'split-workflow:tbl-split-child_p_left';
const GENESIS_FOUNDERS = Object.freeze(['founder-0', 'founder-1', 'founder-2']);
const FOUNDER_NODES = Object.freeze({
  'founder-0': 'node-a',
  'founder-1': 'node-b',
  'founder-2': 'node-c',
});

function buildFounderStepsHistory({
  entryId = ENTRY_GEN1,
  transitionKind = PLACEMENT_TRANSITION_KIND.FOUND,
  founders = GENESIS_FOUNDERS,
  founderNodes = FOUNDER_NODES,
} = {}) {
  return [
    {
      step: WORKFLOW_STEP.PENDING,
      timestamp: 1000,
      [OPERATION_METADATA_KEY.PLACEMENT_ADMISSION]: {
        entryId,
        transitionKind,
        placementClass: 'USER',
        repair: false,
        formationLatchEpoch: 1,
        foundingIntentId: transitionKind === PLACEMENT_TRANSITION_KIND.FOUND ?
          FOUNDING_INTENT : null,
      },
      [OPERATION_METADATA_KEY.BOOTSTRAP_MEMBERSHIP]:
        genesisStamp(founders, founderNodes),
    },
  ];
}

function buildFounderSqlRow({
  operationId,
  replicaId,
  targetNodeId,
  status = ReplicaStatus.SYNCING,
  workflowStep = WORKFLOW_STEP.SYNCING,
  completedAt = null,
  createAdmissionState = 'MATERIALIZED',
  entryId = ENTRY_GEN1,
  transitionKind = PLACEMENT_TRANSITION_KIND.FOUND,
  founders = GENESIS_FOUNDERS,
  founderNodes = FOUNDER_NODES,
}) {
  return {
    operation_id: operationId,
    type: OperationType.ADD,
    entity_type: UNIFIED_SERVICE_TYPE.PARTITION,
    entity_id: PARTITION,
    partition_id: PARTITION,
    replica_id: replicaId,
    source_node_id: 'node-a',
    target_node_id: targetNodeId,
    status,
    workflow_step: workflowStep,
    created_at: 1000,
    updated_at: 2000,
    completed_at: completedAt,
    lease_expires_at: 60000,
    error_message: status === ReplicaStatus.FAILED ? 'Timeout in CREATING step' : null,
    create_admission_state: createAdmissionState,
    create_admission_token: `admission-${replicaId}`,
    create_admission_attempt_token: `attempt-${replicaId}`,
    create_admission_attempt_seq: 1,
    create_admission_replica_created_at: 1000,
    steps_history: JSON.stringify(buildFounderStepsHistory({
      entryId, transitionKind, founders, founderNodes,
    })),
  };
}

function buildFounderOperation(sqlRow) {
  return {
    operationId: sqlRow.operation_id,
    type: sqlRow.type,
    entityType: sqlRow.entity_type,
    entityId: sqlRow.entity_id,
    partitionId: sqlRow.partition_id,
    replicaId: sqlRow.replica_id,
    sourceNodeId: sqlRow.source_node_id,
    targetNodeId: sqlRow.target_node_id,
    status: sqlRow.status,
    workflowStep: sqlRow.workflow_step,
    createdAt: sqlRow.created_at,
    updatedAt: sqlRow.updated_at,
    completedAt: sqlRow.completed_at,
    leaseExpiresAt: sqlRow.lease_expires_at,
    errorMessage: sqlRow.error_message,
    createAdmissionState: sqlRow.create_admission_state,
    createAdmissionToken: sqlRow.create_admission_token,
    createAdmissionAttemptToken: sqlRow.create_admission_attempt_token,
    createAdmissionAttemptSeq: sqlRow.create_admission_attempt_seq,
    createAdmissionReplicaCreatedAt: sqlRow.create_admission_replica_created_at,
    stepsHistory: JSON.parse(sqlRow.steps_history),
  };
}

function identityForRow(row) {
  return Object.freeze({
    operationId: row.operation_id,
    replicaId: row.replica_id,
    partitionId: row.partition_id,
    targetNodeId: row.target_node_id,
    admissionToken: row.create_admission_token,
    attemptToken: row.create_admission_attempt_token,
    attemptSeq: row.create_admission_attempt_seq,
    replicaCreatedAt: row.create_admission_replica_created_at,
  });
}

function createDynamicOpsGateway({rows, getRowSetComplete, getFailPartitionQuery}) {
  return {
    async readAuthoritativeRows(tableName, sql, params) {
      assert.equal(tableName, 'replica_operations');
      if (sql.includes('WHERE operation_id = ?')) {
        return {
          success: true,
          rows: rows().filter((r) => r.operation_id === params[0]),
          rowSetComplete: true,
        };
      }
      const failFn = getFailPartitionQuery();
      if (failFn) return failFn();
      return {
        success: true,
        rows: rows().filter((r) =>
          r.entity_type === params[0] && r.partition_id === params[1]),
        rowSetComplete: getRowSetComplete(),
      };
    },
  };
}

const coordinatorsToClean = [];
afterEach(async () => {
  while (coordinatorsToClean.length > 0) {
    const coord = coordinatorsToClean.pop();
    if (typeof coord?.stop === 'function') await coord.stop();
  }
});

test('Case 1: pure founding-cohort abort policy discriminates failed sibling vs negative controls', () => {
  const row0 = foundingCohortRecordFromSqlRow(buildFounderSqlRow({
    operationId: 'op-gen1-0', replicaId: 'founder-0', targetNodeId: 'node-a',
  }));
  const row1 = foundingCohortRecordFromSqlRow(buildFounderSqlRow({
    operationId: 'op-gen1-1', replicaId: 'founder-1', targetNodeId: 'node-b',
  }));
  const row2Creating = foundingCohortRecordFromSqlRow(buildFounderSqlRow({
    operationId: 'op-gen1-2', replicaId: 'founder-2', targetNodeId: 'node-c',
    status: ReplicaStatus.CREATING, workflowStep: WORKFLOW_STEP.CREATING,
  }));
  const row2Failed = foundingCohortRecordFromSqlRow(buildFounderSqlRow({
    operationId: 'op-gen1-2', replicaId: 'founder-2', targetNodeId: 'node-c',
    status: ReplicaStatus.FAILED, workflowStep: WORKFLOW_STEP.FAILED,
    completedAt: 5000, createAdmissionState: 'CLOSED',
  }));
  const row1Active = foundingCohortRecordFromSqlRow(buildFounderSqlRow({
    operationId: 'op-gen1-1', replicaId: 'founder-1', targetNodeId: 'node-b',
    status: ReplicaStatus.ACTIVE, workflowStep: WORKFLOW_STEP.ACTIVE,
    completedAt: 4500, createAdmissionState: 'ACTIVE',
  }));
  const rowGen0Failed = foundingCohortRecordFromSqlRow(buildFounderSqlRow({
    operationId: 'op-gen0-2', replicaId: 'founder-old', targetNodeId: 'node-c',
    status: ReplicaStatus.FAILED, workflowStep: WORKFLOW_STEP.FAILED,
    completedAt: 900, createAdmissionState: 'CLOSED', entryId: ENTRY_GEN0,
  }));

  assert.equal(findFailedFoundingCohortSibling(row0, [row0, row1, row2Creating]), null,
    'in-flight sibling must not abort cohort');
  assert.equal(findFailedFoundingCohortSibling(row0, [row0, row1, rowGen0Failed]), null,
    'older failed founding generation must not abort newer generation');
  assert.equal(findFailedFoundingCohortSibling(row0, [row0, row1Active, row2Failed]), null,
    'generation with an ACTIVE founder must not be aborted');

  const singleFounder = foundingCohortRecordFromSqlRow(buildFounderSqlRow({
    operationId: 'op-rf1-0', replicaId: 'founder-0', targetNodeId: 'node-a',
    founders: ['founder-0'], founderNodes: {'founder-0': 'node-a'},
  }));
  assert.equal(readMultiFounderPartitionAdd(singleFounder), null,
    'single-founder RF=1 partition is not a multi-founder cohort');

  const placementAdd = foundingCohortRecordFromSqlRow(buildFounderSqlRow({
    operationId: 'op-place-0', replicaId: 'founder-0', targetNodeId: 'node-a',
    transitionKind: PLACEMENT_TRANSITION_KIND.PLACEMENT,
  }));
  assert.equal(readMultiFounderPartitionAdd(placementAdd), null,
    'non-FOUND placement ADD is not a founding cohort');

  const abort = findFailedFoundingCohortSibling(row0, [row0, row1, row2Failed]);
  assert.deepEqual(abort, {
    entryId: ENTRY_GEN1,
    failedOperationId: 'op-gen1-2',
    failedReplicaId: 'founder-2',
  });
  assert.match(formatFoundingCohortAbortError(abort), /gen-1.*op-gen1-2/);
});

test('Case 2: decideFreshCreateRelease refuses doomed multi-founder cohort via real ReplicaCreateAdmissionOwner and local leader', async () => {
  const row0 = buildFounderSqlRow({
    operationId: 'op-gen1-0', replicaId: 'founder-0', targetNodeId: 'node-a',
  });
  const row1 = buildFounderSqlRow({
    operationId: 'op-gen1-1', replicaId: 'founder-1', targetNodeId: 'node-b',
  });
  let row2 = buildFounderSqlRow({
    operationId: 'op-gen1-2', replicaId: 'founder-2', targetNodeId: 'node-c',
    status: ReplicaStatus.CREATING, workflowStep: WORKFLOW_STEP.CREATING,
  });
  const olderGenFailed = buildFounderSqlRow({
    operationId: 'op-gen0-2', replicaId: 'founder-old', targetNodeId: 'node-c',
    status: ReplicaStatus.FAILED, workflowStep: WORKFLOW_STEP.FAILED,
    completedAt: 900, createAdmissionState: 'CLOSED', entryId: ENTRY_GEN0,
  });
  const rows = () => [olderGenFailed, row0, row1, row2];
  const leader = {
    partitionId: PARTITION,
    replicaId: 'founder-0',
    memberIds: [...GENESIS_FOUNDERS],
    hasWriteOrigin: false,
  };
  const request = {partitionId: PARTITION, createAdmissionIdentity: identityForRow(row0)};

  let rowSetComplete = true;
  let failPartitionQuery = null;
  const realAdmissionOwner = new ReplicaCreateAdmissionOwner({
    nodeId: 'node-a',
    ownerIncarnation: 1,
    gateway: createDynamicOpsGateway({
      rows,
      getRowSetComplete: () => rowSetComplete,
      getFailPartitionQuery: () => failPartitionQuery,
    }),
  });
  const authOwner = createParticipantReleaseAuthorizationOwner({
    getReplicaCreateAdmissionOwner: () => realAdmissionOwner,
  });

  // 2a. All 3 gen-1 founders still open (gen-0 failed sibling ignored) -> authorized.
  assert.equal(await authOwner.decideFreshCreateRelease(request, leader), null);

  // 2b. Sibling op-gen1-2 fails terminally -> non-retryable OPERATOR_REQUIRED refusal.
  row2 = buildFounderSqlRow({
    operationId: 'op-gen1-2', replicaId: 'founder-2', targetNodeId: 'node-c',
    status: ReplicaStatus.FAILED, workflowStep: WORKFLOW_STEP.FAILED,
    completedAt: 5000, createAdmissionState: 'CLOSED',
  });
  const refusal = await authOwner.decideFreshCreateRelease(request, leader);
  assert.equal(refusal?.outcome, OUTCOME.OPERATOR_REQUIRED);
  assert.equal(refusal.reason, FOUNDING_COHORT_ABORT_REASON);
  assert.equal(refusal.retryAfterMs, undefined, 'doomed founding cohort must not retry');

  // 2c. Negative control: post-origin leader (hasWriteOrigin: true) is NOT refused.
  assert.equal(
    await authOwner.decideFreshCreateRelease(request, {...leader, hasWriteOrigin: true}),
    null,
  );

  // 2d. Fail-closed on incomplete/unavailable partition operations read -> retryable UNAVAILABLE.
  rowSetComplete = false;
  const incompleteAnswer = await authOwner.decideFreshCreateRelease(request, leader);
  assert.equal(incompleteAnswer?.outcome, OUTCOME.UNAVAILABLE);
  assert.equal(incompleteAnswer.missingFact, 'create_admission_authority');
  assert.ok(Number.isSafeInteger(incompleteAnswer.retryAfterMs));
  rowSetComplete = true;

  failPartitionQuery = () => ({success: false, outcome: 'owner_not_ready', error: 'busy'});
  const deferredAnswer = await authOwner.decideFreshCreateRelease(request, leader);
  assert.equal(deferredAnswer?.outcome, OUTCOME.UNAVAILABLE);
  assert.equal(deferredAnswer.authorityOutcome, 'owner_not_ready');
  failPartitionQuery = null;

  // 2e. Local committed replica_operations-p1 leader path (no gateway RPC).
  let localQueryCount = 0;
  const localOpsService = {
    partitionId: 'replica_operations-p1',
    initialized: true,
    isShutdown: false,
    raft: {
      observeCurrentAuthority: () => ({
        outcome: 'CORE_OK', role: 'leader', currentTermApplied: true,
        commitIndex: 5, appliedIndex: 5,
      }),
    },
    async executeQuery(sql, params) {
      localQueryCount += 1;
      if (sql.includes('WHERE operation_id = ?')) {
        return {success: true, rows: rows().filter((r) => r.operation_id === params[0])};
      }
      return {
        success: true,
        rows: rows().filter((r) =>
          r.entity_type === params[0] && r.partition_id === params[1]),
      };
    },
  };
  const localAuthOwner = createParticipantReleaseAuthorizationOwner({
    localServices: new Map([['ops-r1', localOpsService]]),
    getReplicaCreateAdmissionOwner() {
      throw new Error('gateway must not be called when local committed ops leader exists');
    },
  });
  const localRefusal = await localAuthOwner.decideFreshCreateRelease(request, leader);
  assert.equal(localRefusal?.outcome, OUTCOME.OPERATOR_REQUIRED);
  assert.equal(localRefusal.reason, FOUNDING_COHORT_ABORT_REASON);
  assert.equal(localQueryCount, 2);
});

test('Case 3: RebalanceCoordinator reconcileOperationLifecycle aborts stranded SYNCING founder when sibling failed and respects M2 ACTIVE + incomplete-read guards', async () => {
  const row0 = buildFounderSqlRow({
    operationId: 'op-gen1-0', replicaId: 'founder-0', targetNodeId: 'node-a',
  });
  const row1 = buildFounderSqlRow({
    operationId: 'op-gen1-1', replicaId: 'founder-1', targetNodeId: 'node-b',
  });
  const row2Failed = buildFounderSqlRow({
    operationId: 'op-gen1-2', replicaId: 'founder-2', targetNodeId: 'node-c',
    status: ReplicaStatus.FAILED, workflowStep: WORKFLOW_STEP.FAILED,
    completedAt: 5000, createAdmissionState: 'CLOSED',
  });
  const rowGen0Failed = buildFounderSqlRow({
    operationId: 'op-gen0-2', replicaId: 'founder-old', targetNodeId: 'node-c',
    status: ReplicaStatus.FAILED, workflowStep: WORKFLOW_STEP.FAILED,
    completedAt: 900, createAdmissionState: 'CLOSED', entryId: ENTRY_GEN0,
  });

  async function buildScenario({
    serviceStatus = ReplicaStatus.SYNCING,
    partitionOpRows = [row0, row1, row2Failed],
    rowSetComplete = true,
  }) {
    const opsStore = new Map(partitionOpRows.map((r) => [r.operation_id, {...r}]));
    const serviceRow = {
      service_id: 'founder-0',
      service_type: UNIFIED_SERVICE_TYPE.PARTITION,
      partition_id: PARTITION,
      replica_id: 'founder-0',
      node_id: 'node-a',
      status: serviceStatus,
      raft_role: 'follower',
      created_at: 1000,
      updated_at: 2000,
    };
    const executeQuery = async (sql, params = []) => {
      const text = String(sql);
      if (text.includes('FROM replica_operations') && text.includes('entity_type = ?')) {
        const matched = [...opsStore.values()].filter((r) =>
          r.entity_type === params[0] && r.entity_id === params[1]);
        return {success: true, rows: matched, rowSetComplete};
      }
      if (text.includes('FROM replica_operations') && text.includes('operation_id = ?')) {
        const hit = opsStore.get(params[0]);
        return {success: true, rows: hit ? [hit] : [], rowSetComplete: true};
      }
      if (text.includes('FROM services')) {
        return {success: true, rows: [serviceRow], rowSetComplete: true};
      }
      if (text.startsWith('UPDATE replica_operations')) {
        const opId = params[params.length - 1];
        const existing = opsStore.get(opId);
        if (existing) {
          opsStore.set(opId, {
            ...existing,
            status: params[0],
            workflow_step: params[1],
          });
        }
        return {success: true, affectedRows: 1, changes: 1};
      }
      return {success: true, rows: [], affectedRows: 1, changes: 1};
    };
    const coordinator = await createTestCoordinator({
      nodeId: 'node-a',
      sqlQueryEngine: {executeQuery},
    });
    coordinatorsToClean.push(coordinator);
    // Stub repository mutation persistence on the coordinator's real workflowOwner
    // to record committed failOperation / completeOperation outcomes cleanly.
    const failedCalls = [];
    const completedCalls = [];
    const origFail = coordinator.workflowOwner.failOperation.bind(coordinator.workflowOwner);
    const origComplete = coordinator.workflowOwner.completeOperation.bind(
      coordinator.workflowOwner,
    );
    coordinator.workflowOwner.failOperation = async (op, errMsg, opts) => {
      failedCalls.push({operationId: op.operationId, errMsg});
      return origFail(op, errMsg, opts);
    };
    coordinator.workflowOwner.completeOperation = async (op, opts) => {
      completedCalls.push({operationId: op.operationId});
      return origComplete(op, opts);
    };
    coordinator.workflowOwner.persistTerminalOperation = async (op, projected) => {
      Object.assign(op, projected);
      return buildOperationTransitionOutcome({
        persisted: true,
        disposition: REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
        operation: {...op},
      });
    };
    return {coordinator, failedCalls, completedCalls, op0: buildFounderOperation(row0)};
  }

  // 3a. Stranded SYNCING founder with failed sibling in same generation -> fails immediately.
  const aborted = await buildScenario({});
  const abortOutcome = await aborted.coordinator.workflowOwner.reconcileOperationLifecycle(
    aborted.op0, {cause: 'timeout'},
  );
  assert.equal(abortOutcome, OPERATION_RECONCILE_OUTCOME.FAILED);
  assert.equal(aborted.failedCalls.length, 1);
  assert.match(aborted.failedCalls[0].errMsg, /op-gen1-2/);
  assert.equal(aborted.op0.workflowStep, WORKFLOW_STEP.FAILED);

  // 3b. Negative control (M2 guard): target already ACTIVE in services -> completes, never fails.
  const active = await buildScenario({serviceStatus: SERVICE_STATUS.ACTIVE});
  const activeOutcome = await active.coordinator.workflowOwner.reconcileOperationLifecycle(
    active.op0, {cause: 'timeout'},
  );
  assert.equal(activeOutcome, OPERATION_RECONCILE_OUTCOME.COMPLETED);
  assert.equal(active.failedCalls.length, 0);
  assert.equal(active.completedCalls.length, 1);

  // 3c. Negative control: incomplete authoritative entity read -> WAITING, never fails.
  const incomplete = await buildScenario({rowSetComplete: false});
  const incompleteOutcome =
    await incomplete.coordinator.workflowOwner.reconcileOperationLifecycle(
      incomplete.op0, {cause: 'timeout'},
    );
  assert.equal(incompleteOutcome, OPERATION_RECONCILE_OUTCOME.WAITING);
  assert.equal(incomplete.failedCalls.length, 0);

  // 3d. Negative control: only an older failed generation exists -> WAITING, never fails.
  const olderOnly = await buildScenario({partitionOpRows: [row0, row1, rowGen0Failed]});
  const olderOutcome =
    await olderOnly.coordinator.workflowOwner.reconcileOperationLifecycle(
      olderOnly.op0, {cause: 'timeout'},
    );
  assert.equal(olderOutcome, OPERATION_RECONCILE_OUTCOME.WAITING);
  assert.equal(olderOnly.failedCalls.length, 0);
});
