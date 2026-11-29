// Fixture projections consume the production result builders. They do not
// replace repository authority in persistence or reconstruction witnesses.
import {TABLES, WORKFLOW_STEP} from '../../src/constants/index.js';
import {CREATE_ADMISSION_STATE} from '../../src/node/replica-create-admission-state.js';
import {canonicalRetainedPlacementRepair} from
  '../../src/partition/partition-placement-retained-repair.js';
import {
  buildReplicaCreateAdmissionToken, buildReplicaCreateAttemptToken,
} from '../../src/rebalancer/replica-create-admission-token.js';
import {
  getWorkflowSteps, isTerminalStep, ReplicaStatus, WORKFLOW_STEP_TO_STATUS,
} from '../../src/rebalancer/replica-operation-progress.js';
import {PLACEMENT_STATEMENT_VALIDITY} from
  '../../src/rebalancer/replica-placement-owner-admission-statement.js';
import {PLACEMENT_OUTCOME} from '../../src/rebalancer/replica-placement-owner-constants.js';
import {createOperationAt} from '../../src/rebalancer/replica-status.js';
import {normalizeRebalancerEntityIdentity} from '../../src/rebalancer/rebalancer-entity-identity.js';
import {buildOperationUpdateOutcome} from '../../src/rebalancer/replica-operation-update-outcome.js';
import {buildOperationTransitionOutcome} from '../../src/rebalancer/operation-workflow-transition-outcome.js';
import {REPLICA_OPERATION_UPDATE_DISPOSITION} from '../../src/rebalancer/replica-operation-update-disposition.js';
import {buildCanonicalReplicaOperationRow, buildReplicaOperationWakeRow} from
  '../../src/rebalancer/replica-operation-repository-mutation-row-methods.js';
import {decodeReplicaOperationRow} from '../../src/rebalancer/replica-operation-repository-row-methods.js';

// A preexisting fixture operation carries the latest committed step and its
// timestamp. Alternate or malformed histories should be supplied explicitly.
function workflowFixtureHistory(step, timestamp) {
  return [{step, timestamp}];
}

// The operation record the coordinator creates: the one record builder at
// `createdAt`, stamped with the entity identity the coordinator's ingress
// normalizes (the partition unless the case names another entity). Its
// durable row is buildCanonicalReplicaOperationRow(record, lease).
function buildCreatedOperationFixture({createdAt, entityType, entityId, ...params}) {
  return {
    ...createOperationAt(params, createdAt),
    ...normalizeRebalancerEntityIdentity({entityType, entityId, partitionId: params.partitionId}),
  };
}

// That record after its owner committed `workflowStep` at `updatedAt`: the
// status the step maps to, the step appended to the producer history, and,
// for a terminal step, the completion time the owner's terminal commit sets.
function advanceOperationFixture(operation, workflowStep, updatedAt = operation.updatedAt) {
  const failed = workflowStep === WORKFLOW_STEP.FAILED;
  return {
    ...operation,
    workflowStep,
    status: failed ? ReplicaStatus.FAILED : WORKFLOW_STEP_TO_STATUS[workflowStep],
    updatedAt,
    completedAt: isTerminalStep(operation.type, workflowStep) ? updatedAt : null,
    stepsHistory: [...operation.stepsHistory, ...workflowFixtureHistory(workflowStep, updatedAt)],
  };
}

// The coordinator-created record after its owner committed each step of its
// type's workflow up to `workflowStep`, all at `committedAt`.
function buildCommittedOperationFixture(params, workflowStep, committedAt) {
  const steps = getWorkflowSteps(params.type);
  const reached = steps.indexOf(workflowStep);
  if (reached < 0) {
    throw new Error(`${workflowStep} is not a ${params.type} workflow step`);
  }
  return steps.slice(1, reached + 1).reduce(
    (operation, step) => advanceOperationFixture(operation, step, committedAt),
    buildCreatedOperationFixture({...params, createdAt: committedAt}));
}

// The record the repository's reads (rowToOperation, queryIncompleteOperations)
// answer once `operation` is durable: the one row decoder over the one row builder.
function readBackOperationFixture(operation, leaseExpiresAt = null) {
  return decodeReplicaOperationRow(buildCanonicalReplicaOperationRow(operation, leaseExpiresAt));
}

// The row a wake (direct dispatch wake-up, ready-node retry, cache or CDC
// replay) is expected to carry for `operation`. Its column set is the
// canonical row's: every wake producer builds it through
// buildReplicaOperationWakeRow (4f347ca3f, e8f4bdb84). `assertedColumns`
// restates as literals every column the test is about; a name outside the
// canonical column set is refused, so a renamed or dropped column fails here.
function expectedOperationWakeRow(operation, assertedColumns) {
  const row = buildReplicaOperationWakeRow(operation);
  const unknown = Object.keys(assertedColumns).filter((column) => !Object.hasOwn(row, column));
  if (unknown.length > 0) {
    throw new Error(`not a canonical replica_operations column: ${unknown.join(', ')}`);
  }
  return {...row, ...assertedColumns};
}

function completeServicesFixtureRead(rows) {
  return {success: true, rowSetComplete: true, rows};
}

function installServicesAuthorityFixture(gateway, answer) {
  const read = gateway.readAuthoritativeRows.bind(gateway);
  gateway.readAuthoritativeRows = (table, sql, params, options) =>
    table === TABLES.SERVICES ?
      answer(sql, params, options) :
      read(table, sql, params, options);
  return () => {
    gateway.readAuthoritativeRows = read;
  };
}

// A coordinator SQL-store fixture already routes submitMutation through the
// production planner. Advertise the same CDC ingress capability as that owner.
function installCommittedOperationMutationFixture(gateway) {
  gateway.cdcIntegrationService = {
    insertSystemTableRow: (tableName, row) =>
      gateway.submitMutation({operation: 'insert', tableName, row}),
    updateSystemTableRow: (tableName, whereClause, data) =>
      gateway.submitMutation({operation: 'update', tableName, whereClause, data}),
  };
}

function buildTerminalOperationFixtureOutcome(operation, {
  failed = false,
  disposition = REPLICA_OPERATION_UPDATE_DISPOSITION.UPDATED,
  persisted = true,
  completedAt = Date.now(),
} = {}) {
  const step = failed ? WORKFLOW_STEP.FAILED : getWorkflowSteps(operation.type).at(-1);
  const projected = {...operation, workflowStep: step,
    status: failed ? ReplicaStatus.FAILED : WORKFLOW_STEP_TO_STATUS[step],
    updatedAt: completedAt, completedAt};
  return buildOperationTransitionOutcome(buildOperationUpdateOutcome({
    persisted, disposition, operation: projected,
  }));
}

function pickDefined(...candidates) {
  return candidates.find((candidate) => candidate !== undefined && candidate !== null);
}

function buildFirstCreateGrantFixture(operationOrRequest = {}, options = {}) {
  const operationId = pickDefined(
    operationOrRequest.operationId,
    operationOrRequest.operation_id,
  );
  const replicaId = pickDefined(
    operationOrRequest.replicaId,
    operationOrRequest.replica_id,
  );
  const targetNodeId = pickDefined(
    options.targetNodeId,
    operationOrRequest.targetNodeId,
    operationOrRequest.target_node_id,
    operationOrRequest.nodeId,
  );
  const workflowUpdatedAt = pickDefined(
    options.workflowUpdatedAt,
    operationOrRequest.createAdmissionWorkflowUpdatedAt,
    operationOrRequest.create_admission_workflow_updated_at,
    operationOrRequest.updatedAt,
    operationOrRequest.updated_at,
  );
  const admissionToken = pickDefined(
    operationOrRequest.createAdmissionToken,
    operationOrRequest.create_admission_token,
  ) || buildReplicaCreateAdmissionToken({
    operationId,
    replicaId,
    targetNodeId,
    workflowUpdatedAt,
  });
  const attemptSeq = pickDefined(
    operationOrRequest.createAdmissionAttemptSeq,
    operationOrRequest.create_admission_attempt_seq,
    1,
  );
  const attemptToken = pickDefined(
    operationOrRequest.createAdmissionAttemptToken,
    operationOrRequest.create_admission_attempt_token,
  ) || buildReplicaCreateAttemptToken(admissionToken, attemptSeq);
  const replicaCreatedAt = pickDefined(
    options.replicaCreatedAt,
    operationOrRequest.createAdmissionReplicaCreatedAt,
    operationOrRequest.create_admission_replica_created_at,
    workflowUpdatedAt,
  );
  const ownerIncarnation = pickDefined(
    options.ownerIncarnation,
    operationOrRequest.createAdmissionOwnerIncarnation,
    operationOrRequest.create_admission_owner_incarnation,
    1,
  );
  const state = options.state || CREATE_ADMISSION_STATE.ADMITTED;
  const operationFields = {
    createAdmissionState: state,
    createAdmissionToken: admissionToken,
    createAdmissionReplicaCreatedAt: replicaCreatedAt,
    createAdmissionAttemptToken: attemptToken,
    createAdmissionAttemptSeq: attemptSeq,
    createAdmissionWorkflowUpdatedAt: workflowUpdatedAt,
    createAdmissionOwnerIncarnation: ownerIncarnation,
  };
  const rowColumns = {
    create_admission_state: state,
    create_admission_token: admissionToken,
    create_admission_replica_created_at: replicaCreatedAt,
    create_admission_attempt_token: attemptToken,
    create_admission_attempt_seq: attemptSeq,
    create_admission_workflow_updated_at: workflowUpdatedAt,
    create_admission_owner_incarnation: ownerIncarnation,
  };
  return {operationId, operationFields, rowColumns};
}

async function persistCreateGrantFixtureRow(ownerOrCoordinator, repository, grant) {
  if (!grant.operationId) return;
  const gateway = repository?.controlPlaneSystemTableGateway ||
    ownerOrCoordinator?.controlPlaneSystemTableGateway;
  if (typeof gateway?.submitMutation === 'function') {
    await gateway.submitMutation({
      operation: 'update',
      tableName: TABLES.REPLICA_OPERATIONS,
      whereClause: {operation_id: grant.operationId},
      data: grant.rowColumns,
    });
    return;
  }
  const cdc = ownerOrCoordinator?.cdcIntegrationService;
  if (typeof cdc?.updateSystemTableRow === 'function') {
    await cdc.updateSystemTableRow(
      TABLES.REPLICA_OPERATIONS,
      {operation_id: grant.operationId},
      grant.rowColumns,
    );
  }
}

function updateCachedCreateGrantFixtureRow(cache, grant) {
  if (!grant.operationId) return;
  const currentCached = cache?.get?.(TABLES.REPLICA_OPERATIONS, grant.operationId);
  if (!currentCached) return;
  if (typeof cache.set === 'function') {
    cache.set(TABLES.REPLICA_OPERATIONS, grant.operationId, {
      ...currentCached,
      ...grant.rowColumns,
    });
  } else {
    Object.assign(currentCached, grant.rowColumns);
  }
}

function applyCreateGrantFixtureToOperation(operationOrRequest, grant, options) {
  if (
    options.mutateOperation !== false &&
    operationOrRequest &&
    typeof operationOrRequest === 'object' &&
    Object.hasOwn(operationOrRequest, 'workflowStep')
  ) {
    Object.assign(operationOrRequest, grant.operationFields);
  }
}

async function grantFirstCreateAdmissionFixture(
  ownerOrCoordinator,
  operationOrRequest,
  options = {},
) {
  const repository = ownerOrCoordinator?.repository || ownerOrCoordinator;
  const cache = ownerOrCoordinator?.systemTableCache || repository?.systemTableCache;
  const operationId = pickDefined(
    operationOrRequest?.operationId,
    operationOrRequest?.operation_id,
  );
  const cachedRow = operationId ? cache?.get?.(TABLES.REPLICA_OPERATIONS, operationId) : null;
  const grant = buildFirstCreateGrantFixture(
    {...cachedRow, ...operationOrRequest},
    options,
  );
  applyCreateGrantFixtureToOperation(operationOrRequest, grant, options);
  await persistCreateGrantFixtureRow(ownerOrCoordinator, repository, grant);
  updateCachedCreateGrantFixtureRow(cache, grant);
  return grant;
}

function installRetainedPlacementRepairFixture(
  coordinator,
  {
    nodeId = 'test-node-1',
    replicaId = 'replica_operations-p1-r1',
  } = {},
) {
  const repository = coordinator?.repository || coordinator;
  const owner = Object.freeze({nodeId, replicaId});
  repository.resolveRetainedPlacementRepairRoute = () => ({
    state: 'local',
    nodeId,
    replicaId,
  });
  repository.prepareRetainedPlacementRepair = async (operation) => {
    const canonical = canonicalRetainedPlacementRepair({operation});
    if (canonical.validity !== PLACEMENT_STATEMENT_VALIDITY.VALID) {
      return {state: 'unavailable', reason: 'retained_identity_changed'};
    }
    return {
      state: 'prepared',
      owner,
      body: canonical.statement,
    };
  };
  repository.repairRetainedPlacement = async ({entryId, body}) => {
    const row = buildCanonicalReplicaOperationRow(
      body.operation,
      body.operation.ownerLeaseExpiresAt ?? null,
    );
    await repository.controlPlaneSystemTableGateway.submitMutation({
      operation: 'insert',
      tableName: TABLES.REPLICA_OPERATIONS,
      row,
    });
    return {
      success: true,
      committed: true,
      entryId,
      partitionId: 'replica_operations-p1',
      logIndex: 1,
      term: 1,
      placementResult: {
        outcome: PLACEMENT_OUTCOME.ADMITTED,
        operationIds: [body.operation.operationId],
      },
    };
  };
}

export {
  advanceOperationFixture,
  buildCommittedOperationFixture,
  buildCreatedOperationFixture,
  buildFirstCreateGrantFixture,
  buildTerminalOperationFixtureOutcome,
  completeServicesFixtureRead,
  expectedOperationWakeRow,
  grantFirstCreateAdmissionFixture,
  installCommittedOperationMutationFixture,
  installRetainedPlacementRepairFixture,
  installServicesAuthorityFixture,
  readBackOperationFixture,
  workflowFixtureHistory,
};
