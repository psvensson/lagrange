import {SYSTEM_TABLE_NAME} from
  '../bootstrap/system-table-schemas-constants.js';
import {classifyControlPlaneMutationResult} from
  '../control-plane/control-plane-mutation-outcome-classifier.js';
import {
  isAbandonedRotationTerminalFailedAttempt,
  isTerminalFailedCreateOperationState,
} from '../rebalancer/failed-create-cleanup-token.js';
import {hasReplicaCreatePhysicalWorkerForGeneration} from
  './replica-create-process-owner.js';

const CLOSED_ADMISSION_STATE = 'CLOSED';

function nullableSafeInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const normalized = Number(value);
  return Number.isSafeInteger(normalized) ? normalized : null;
}

function lifecycleReplicaId(lifecycle) {
  return lifecycle?.replicaId ?? lifecycle?.replicaIdentity ??
    lifecycle?.serviceId ?? null;
}

function isOpenAdmissionForIncarnation(row, createdAt) {
  return nullableSafeInteger(row.create_admission_replica_created_at) ===
    createdAt && row.create_admission_state !== CLOSED_ADMISSION_STATE;
}

function isDirectAttemptTokenMatch(row, attemptToken) {
  return (row.create_admission_attempt_token ?? null) === attemptToken;
}

function isAbandonedRotationTerminalFailedMatch(row, attemptToken) {
  const terminalFailed = isTerminalFailedCreateOperationState({
    completedAt: row.completed_at,
    workflowStep: row.workflow_step,
    status: row.status,
  });
  return isAbandonedRotationTerminalFailedAttempt({
    terminalFailed,
    admissionState: row.create_admission_state,
    previousAttemptToken: row.create_admission_previous_attempt_token,
  }, attemptToken);
}

function attemptTokenMatches(row, attemptToken) {
  return isDirectAttemptTokenMatch(row, attemptToken) ||
    isAbandonedRotationTerminalFailedMatch(row, attemptToken);
}

function buildCloseAdmissionWhereClause(row, createdAt, attemptToken) {
  const baseWhere = {
    operation_id: row.operation_id,
    create_admission_state: row.create_admission_state,
    create_admission_token: row.create_admission_token,
    create_admission_replica_created_at: createdAt,
    create_admission_attempt_token: row.create_admission_attempt_token,
    create_admission_attempt_seq: row.create_admission_attempt_seq,
  };
  if (isDirectAttemptTokenMatch(row, attemptToken)) {
    return baseWhere;
  }
  return {
    ...baseWhere,
    create_admission_previous_attempt_token: attemptToken,
    status: row.status,
    workflow_step: row.workflow_step,
    completed_at: row.completed_at,
  };
}

function rowRetainsClosedIdentity(current, row, createdAt) {
  const expected = {
    operation_id: row.operation_id,
    type: row.type,
    entity_type: row.entity_type,
    entity_id: row.entity_id,
    partition_id: row.partition_id,
    replica_id: row.replica_id,
    target_node_id: row.target_node_id,
    create_admission_token: row.create_admission_token,
    create_admission_replica_created_at: createdAt,
  };
  return current?.create_admission_state === CLOSED_ADMISSION_STATE &&
    Object.entries(expected).every(([field, value]) =>
      current?.[field] === value);
}

async function closeAdmissionRow(owner, row, createdAt, attemptToken) {
  let result = null;
  try {
    result = await owner.gateway.updateSystemTableRow(
      SYSTEM_TABLE_NAME.REPLICA_OPERATIONS,
      buildCloseAdmissionWhereClause(row, createdAt, attemptToken),
      {
        create_admission_state: CLOSED_ADMISSION_STATE,
        create_admission_owner_incarnation: owner.ownerIncarnation,
      },
      {allowCoalescing: false, deliveryPriority: 'critical',
        workClass: 'critical'},
    );
  } catch (_error) {
    // The answer may have been lost after apply: as for every CAS of this
    // owner, the authoritative read below is the only decision.
    result = null;
  }
  if (classifyControlPlaneMutationResult(result).applied) return true;
  const current = await owner.readOperation(row.operation_id);
  return rowRetainsClosedIdentity(current, row, createdAt);
}

async function closeAdmissionRowInLane(
  owner,
  row,
  createdAt,
  attemptToken,
  generation,
) {
  return owner.runExclusive(row.operation_id, async () => {
    if (owner.activePhysicalWorkerOperationIds.has(row.operation_id) ||
        hasReplicaCreatePhysicalWorkerForGeneration(owner, generation)) {
      return false;
    }
    return closeAdmissionRow(owner, row, createdAt, attemptToken);
  });
}

async function closeReplicaCreateAdmissionForLifecycle(owner, lifecycle) {
  const replicaId = lifecycleReplicaId(lifecycle);
  const replicaCreatedAt = nullableSafeInteger(lifecycle?.createdAt);
  const attemptToken = lifecycle?.createAttemptToken ?? null;
  if (!replicaId || replicaCreatedAt === null) return false;
  if (attemptToken === null) return true;
  const generation = {replicaId, replicaCreatedAt, attemptToken};
  if (hasReplicaCreatePhysicalWorkerForGeneration(owner, generation)) {
    return false;
  }
  const rows = await owner.readReplicaAdmissions(replicaId);
  const sameIncarnation = rows.filter((row) =>
    isOpenAdmissionForIncarnation(row, replicaCreatedAt));
  if (sameIncarnation.some((row) =>
    !attemptTokenMatches(row, attemptToken))) return false;
  const matching = sameIncarnation.filter((row) =>
    attemptTokenMatches(row, attemptToken));
  if (matching.some((row) =>
    owner.activePhysicalWorkerOperationIds.has(row.operation_id))) return false;
  for (const row of matching) {
    if (!await closeAdmissionRowInLane(
      owner, row, replicaCreatedAt, attemptToken, generation)) return false;
  }
  return true;
}

export {closeReplicaCreateAdmissionForLifecycle};
