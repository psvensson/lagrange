// Canonical policy for aborting an unreleasable partial genesis founding
// generation. Before a partition's first write origin exists, participant
// release requires every committed genesis member to answer INSPECT/PAUSE/
// ENABLE/RESUME. Once any founding ADD of the same (partitionId, entryId)
// generation terminally fails while zero founders of that generation reached
// ACTIVE, the remaining incomplete founders of that generation can never
// release and must fail so failed-create cleanup can return the partition to
// UNFOUNDED for a fresh founding generation.
import {UNIFIED_SERVICE_TYPE} from '../constants/unified-service-lifecycle.js';
import {WORKFLOW_STEP} from '../constants/workflow.js';
import {readStateField} from '../utils/state-field-read.js';
import {COMMITTED_MEMBERSHIP_STAMP_KIND} from
  '../raft/raft-committed-membership-constants.js';
import {PLACEMENT_TRANSITION_KIND} from './replica-placement-owner-constants.js';
import {
  OperationType,
  ReplicaStatus,
  readOriginalCreateBootstrapMembership,
  readOriginalCreatePlacementAdmission,
} from './replica-status.js';

const FOUNDING_COHORT_ABORT_REASON = 'create_operation_founding_cohort_failed';

function nonemptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function foundingCohortRecordFromSqlRow(row) {
  if (!row || typeof row !== 'object') return null;
  return Object.freeze({
    operationId: row.operation_id ?? null,
    partitionId: row.partition_id ?? null,
    entityType: row.entity_type ?? null,
    type: row.type ?? null,
    replicaId: row.replica_id ?? null,
    status: readStateField(row.status),
    workflowStep: readStateField(row.workflow_step),
    completedAt: row.completed_at ?? null,
    stepsHistory: row.steps_history ?? null,
  });
}

function foundingCohortRecordFromOperation(operation) {
  if (!operation || typeof operation !== 'object') return null;
  return Object.freeze({
    operationId: operation.operationId ?? null,
    partitionId: operation.partitionId ?? null,
    entityType: operation.entityType ?? null,
    type: operation.type ?? null,
    replicaId: operation.replicaId ?? null,
    status: readStateField(operation.status),
    workflowStep: readStateField(operation.workflowStep),
    completedAt: operation.completedAt ?? null,
    stepsHistory: operation.stepsHistory ?? null,
  });
}

function readFoundingEntryId(record) {
  if (!record ||
      record.entityType !== UNIFIED_SERVICE_TYPE.PARTITION ||
      record.type !== OperationType.ADD ||
      !nonemptyString(record.partitionId) ||
      !nonemptyString(record.operationId)) {
    return null;
  }
  const admission = readOriginalCreatePlacementAdmission(record.stepsHistory);
  if (admission?.transitionKind !== PLACEMENT_TRANSITION_KIND.FOUND ||
      !nonemptyString(admission.entryId)) {
    return null;
  }
  return admission.entryId;
}

function readMultiFounderPartitionAdd(record) {
  const entryId = readFoundingEntryId(record);
  if (entryId === null) return null;
  const bootstrap = readOriginalCreateBootstrapMembership(record.stepsHistory);
  if (bootstrap?.kind !== COMMITTED_MEMBERSHIP_STAMP_KIND.GENESIS ||
      !Array.isArray(bootstrap.founders) ||
      bootstrap.founders.length <= 1) {
    return null;
  }
  return Object.freeze({
    partitionId: record.partitionId,
    operationId: record.operationId,
    entryId,
    founderCount: bootstrap.founders.length,
  });
}

function isActivatedFounder(record) {
  return record.workflowStep === WORKFLOW_STEP.ACTIVE ||
    record.status === ReplicaStatus.ACTIVE;
}

function isTerminallyFailedFounder(record) {
  return record.workflowStep === WORKFLOW_STEP.FAILED &&
    record.status === ReplicaStatus.FAILED &&
    record.completedAt !== null &&
    record.completedAt !== undefined;
}

function findFailedFoundingCohortSibling(ownRecord, partitionRecords) {
  const meta = readMultiFounderPartitionAdd(ownRecord);
  if (meta === null || !Array.isArray(partitionRecords)) return null;
  const cohort = partitionRecords.filter((candidate) =>
    candidate !== null &&
    candidate.partitionId === meta.partitionId &&
    readFoundingEntryId(candidate) === meta.entryId);
  if (cohort.some(isActivatedFounder)) return null;
  const failedSibling = cohort.find((candidate) =>
    candidate.operationId !== meta.operationId &&
    isTerminallyFailedFounder(candidate));
  if (!failedSibling) return null;
  return Object.freeze({
    entryId: meta.entryId,
    failedOperationId: failedSibling.operationId,
    failedReplicaId: failedSibling.replicaId ?? null,
  });
}

function formatFoundingCohortAbortError(abort) {
  return `Founding generation ${abort.entryId} aborted: ` +
    `sibling founder ${abort.failedOperationId} failed`;
}

export {
  FOUNDING_COHORT_ABORT_REASON,
  findFailedFoundingCohortSibling,
  formatFoundingCohortAbortError,
  foundingCohortRecordFromOperation,
  foundingCohortRecordFromSqlRow,
  readMultiFounderPartitionAdd,
};
