import {UNIFIED_SERVICE_TYPE} from '../constants/unified-service-lifecycle.js';
import {WORKFLOW_STEP} from '../constants/workflow.js';
import {GLOBAL_INDEX_STATE} from '../index-management/index-constants.js';
import {getGlobalIndexDatasetName} from '../index-management/global-index-dataset-manager.js';
import {CREATE_ADMISSION_STATE} from '../node/replica-create-admission-state.js';
import {
  OperationType,
  REPLICA_OPERATION_SUPERSEDED_STATUS,
  ReplicaStatus,
  isTerminalReplicaOperationRecord,
} from '../rebalancer/replica-operation-progress.js';
import {isIncompleteOperationRowStep} from
  '../rebalancer/replica-operation-step-policy.js';
import {
  ReplicaOperationField,
  isGenesisFoundingCreateOperation,
} from '../rebalancer/replica-operation-constants.js';
import {readOriginalCreateBootstrapMembership} from
  '../rebalancer/replica-status.js';
import {MEMBERSHIP_OBLIGATION} from
  '../rebalancer/replica-operation-message-group-membership-permit.js';
import {
  parseFailedCreateCleanupOperationId,
  parseFailedCreateRemoveOperationId,
} from '../rebalancer/failed-create-cleanup-token.js';
import {RESERVATION_STATUS} from '../rebalancer/storage-capacity-constants.js';
import {
  cleanupReceiptOperationId,
  isCleanupTombstoneRow,
} from '../node/replica-cleanup-tombstone-owner.js';
import {
  PARTICIPANT_STATUS,
  WRITE_OPERATION_STATUS,
} from '../query/distributed/distributed-transaction-coordinator-constants.js';
import {isFullyTerminalTransactionRow} from
  '../query/distributed/distributed-transaction-recovery-authority.js';
import {SCHEMA_PROVISIONING_JOB_STATUS} from '../query/schema-provisioning-job-constants.js';
import {MIGRATION_TERMINAL_STATUSES} from '../migration/migration-constants.js';
import {
  FORMATION_PUBLICATION_ID,
  FORMATION_PUBLICATION_KIND,
  PRUNABLE_PUBLICATION_STATUS_SET,
  REPLICA_OPERATION_PRUNE_DECISION,
} from './operational-system-table-retention-constants.js';

const DECISION_ELIGIBLE = Object.freeze({
  eligible: true,
  reason: REPLICA_OPERATION_PRUNE_DECISION.ELIGIBLE,
});
const EMPTY_HISTORY_RESULT = Object.freeze({
  valid: true,
  history: Object.freeze([]),
});
const CORRUPT_HISTORY_RESULT = Object.freeze({
  valid: false,
  history: Object.freeze([]),
});
const IDENTITY_DOT_SEPARATOR = '.';
const IDENTITY_QUALIFIER_SEPARATOR = ':';
const PLACEHOLDER_TOKEN = '?';
const SQL_PLACEHOLDER_SEPARATOR = ', ';

function protectedDecision(reason) {
  return Object.freeze({eligible: false, reason});
}

function isNonEmptyText(value) {
  return typeof value === 'string' && value.length > 0;
}

function parseStepsHistoryStrict(rawHistory) {
  if (rawHistory === null || rawHistory === undefined || rawHistory === '') {
    return EMPTY_HISTORY_RESULT;
  }
  if (Array.isArray(rawHistory)) {
    return {valid: true, history: rawHistory};
  }
  if (typeof rawHistory !== 'string') {
    return CORRUPT_HISTORY_RESULT;
  }
  try {
    const parsed = JSON.parse(rawHistory);
    return Array.isArray(parsed) ?
      {valid: true, history: parsed} :
      CORRUPT_HISTORY_RESULT;
  } catch {
    return CORRUPT_HISTORY_RESULT;
  }
}

function isRowStrictlyTerminalReplicaOperation(row) {
  if (!row || typeof row !== 'object') {
    return false;
  }
  if (!Number.isFinite(row.completed_at)) {
    return false;
  }
  if (isIncompleteOperationRowStep(row.type, row.workflow_step)) {
    return false;
  }
  if (row.type === OperationType.GROWTH_PROMOTE &&
      row.workflow_step === WORKFLOW_STEP.ACTIVE &&
      row.status !== ReplicaStatus.ACTIVE) {
    return false;
  }
  return isTerminalReplicaOperationRecord(row);
}

function hasUnresolvedMembershipObligation(row) {
  const obligationState = row.message_group_membership_obligation_state;
  const hasLane = isNonEmptyText(row.message_group_membership_lane_key);
  if (obligationState === null || obligationState === undefined || obligationState === '') {
    return hasLane;
  }
  return obligationState !== MEMBERSHIP_OBLIGATION.SETTLED;
}

function hasUnclosedCreateAdmission(row) {
  const admissionState = row.create_admission_state;
  if (admissionState === null || admissionState === undefined || admissionState === '') {
    return false;
  }
  return admissionState !== CREATE_ADMISSION_STATE.CLOSED;
}

function isFailedOrSupersededCreateOrReplaceRow(row) {
  const isCreateType =
    row.type === OperationType.ADD || row.type === OperationType.REPLACE;
  if (!isCreateType) {
    return false;
  }
  return row.status === ReplicaStatus.FAILED ||
    row.workflow_step === WORKFLOW_STEP.FAILED ||
    row.status === REPLICA_OPERATION_SUPERSEDED_STATUS ||
    row.workflow_step === WORKFLOW_STEP.SUPERSEDED;
}

function isActiveFounderCreateRow(row, history) {
  const bootstrapMembership = readOriginalCreateBootstrapMembership(history);
  const founder = isGenesisFoundingCreateOperation({
    type: row.type,
    [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]: bootstrapMembership,
  });
  if (!founder) {
    return false;
  }
  return row.workflow_step === WORKFLOW_STEP.ACTIVE ||
    row.status === ReplicaStatus.ACTIVE;
}

function addCleanupTokenReference(operationIds, cleanupToken) {
  const receiptOpId = cleanupReceiptOperationId(cleanupToken);
  if (isNonEmptyText(receiptOpId)) {
    operationIds.add(receiptOpId);
  }
  const failedCreateOpId = parseFailedCreateCleanupOperationId(cleanupToken);
  if (isNonEmptyText(failedCreateOpId)) {
    operationIds.add(failedCreateOpId);
  }
  const failedRemoveOpId = parseFailedCreateRemoveOperationId(cleanupToken);
  if (isNonEmptyText(failedRemoveOpId)) {
    operationIds.add(failedRemoveOpId);
  }
}

/**
 * Build an immutable index from authoritative `services` rows for replica_operations
 * safety invariants #4 (failed/superseded create live service) and #5 (tombstones).
 * @param {Array<Object>} serviceRows - Complete authoritative rows from `services`.
 * @return {Object} Frozen service reference sets.
 */
function buildAuthoritativeServicesReferenceIndex(serviceRows) {
  const liveServiceReplicaIds = new Set();
  const tombstoneReplicaIds = new Set();
  const referencedOperationIds = new Set();

  for (const row of serviceRows) {
    if (!row || typeof row !== 'object') {
      continue;
    }
    if (isNonEmptyText(row.service_id)) {
      liveServiceReplicaIds.add(row.service_id);
    }
    if (isNonEmptyText(row.replica_id)) {
      liveServiceReplicaIds.add(row.replica_id);
    }
    if (isCleanupTombstoneRow(row)) {
      if (isNonEmptyText(row.service_id)) {
        tombstoneReplicaIds.add(row.service_id);
      }
      if (isNonEmptyText(row.replica_id)) {
        tombstoneReplicaIds.add(row.replica_id);
      }
    }
    if (isNonEmptyText(row.cleanup_token)) {
      addCleanupTokenReference(referencedOperationIds, row.cleanup_token);
    }
  }

  return Object.freeze({
    liveServiceReplicaIds,
    tombstoneReplicaIds,
    referencedOperationIds,
  });
}

function evaluateFounderSafety(row, history, livePartitionIds) {
  if (!isActiveFounderCreateRow(row, history)) {
    return null;
  }
  if (row.entity_type !== UNIFIED_SERVICE_TYPE.PARTITION) {
    return protectedDecision(REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_LIVE_FOUNDER);
  }
  if (!(livePartitionIds instanceof Set)) {
    return protectedDecision(
      REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_FOUNDER_AUTHORITY_UNAVAILABLE,
    );
  }
  if (livePartitionIds.has(row.partition_id) ||
      (isNonEmptyText(row.entity_id) && livePartitionIds.has(row.entity_id))) {
    return protectedDecision(REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_LIVE_FOUNDER);
  }
  return null;
}

function evaluateServicesAndTombstoneSafety(row, servicesIndex) {
  if (!servicesIndex) {
    return protectedDecision(
      REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_SERVICES_AUTHORITY_UNAVAILABLE,
    );
  }
  if (servicesIndex.referencedOperationIds.has(row.operation_id)) {
    return protectedDecision(REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_ACTIVE_TOMBSTONE);
  }
  if (isNonEmptyText(row.replica_id) &&
      servicesIndex.tombstoneReplicaIds.has(row.replica_id)) {
    return protectedDecision(REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_ACTIVE_TOMBSTONE);
  }
  if (isFailedOrSupersededCreateOrReplaceRow(row) &&
      isNonEmptyText(row.replica_id) &&
      servicesIndex.liveServiceReplicaIds.has(row.replica_id)) {
    return protectedDecision(
      REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_FAILED_CREATE_LIVE_SERVICE,
    );
  }
  return null;
}

function evaluateStaticReplicaOperationGuards(row, cutoffMs) {
  if (!isRowStrictlyTerminalReplicaOperation(row)) {
    return protectedDecision(REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_NON_TERMINAL);
  }
  if (row.completed_at > cutoffMs) {
    return protectedDecision(REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_WITHIN_TTL);
  }
  if (isNonEmptyText(row.target_claim_key)) {
    return protectedDecision(REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_TARGET_CLAIM_KEY);
  }
  if (hasUnresolvedMembershipObligation(row)) {
    return protectedDecision(
      REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_MEMBERSHIP_OBLIGATION,
    );
  }
  if (hasUnclosedCreateAdmission(row)) {
    return protectedDecision(
      REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_UNCLOSED_CREATE_ADMISSION,
    );
  }
  return null;
}

/**
 * Evaluate all canonical safety invariants before deleting a `replica_operations` row.
 * @param {Object} row - Candidate row from `replica_operations`.
 * @param {Object} context
 * @param {number} context.cutoffMs - Inclusive terminal grace cutoff (`now - retentionMs`).
 * @param {Set<string>|null} context.livePartitionIds - Authoritative live `partitions` IDs.
 * @param {Object|null} context.servicesIndex - Index from `buildAuthoritativeServicesReferenceIndex`.
 * @return {{eligible: boolean, reason: string}}
 */
function evaluateReplicaOperationPruneSafety(row, context) {
  const staticBlock = evaluateStaticReplicaOperationGuards(row, context.cutoffMs);
  if (staticBlock) {
    return staticBlock;
  }
  const parsed = parseStepsHistoryStrict(row.steps_history);
  if (!parsed.valid) {
    return protectedDecision(REPLICA_OPERATION_PRUNE_DECISION.PROTECTED_CORRUPT_HISTORY);
  }
  const founderBlock = evaluateFounderSafety(
    row,
    parsed.history,
    context.livePartitionIds,
  );
  if (founderBlock) {
    return founderBlock;
  }
  const serviceBlock = evaluateServicesAndTombstoneSafety(
    row,
    context.servicesIndex,
  );
  if (serviceBlock) {
    return serviceBlock;
  }
  return DECISION_ELIGIBLE;
}

/**
 * Build the set of non-terminal `operation_id`s from authoritative `replica_operations` rows.
 * Matches `StorageCapacityAccountingService.buildLiveOperationIds`.
 * @param {Array<Object>} operationRows
 * @return {Set<string>}
 */
function buildLiveOperationIdSet(operationRows) {
  const liveIds = new Set();
  for (const row of operationRows) {
    if (!row || isTerminalReplicaOperationRecord(row)) {
      continue;
    }
    if (isNonEmptyText(row.operation_id)) {
      liveIds.add(row.operation_id);
    }
  }
  return liveIds;
}

function isReservationStatusPastCutoff(row, cutoffMs) {
  if (row.status === RESERVATION_STATUS.RELEASED) {
    return row.released_at === null ||
      row.released_at === undefined ||
      (Number.isFinite(row.released_at) && row.released_at <= cutoffMs);
  }
  if (row.status === RESERVATION_STATUS.EXPIRED) {
    return Number.isFinite(row.expires_at) && row.expires_at <= cutoffMs;
  }
  return false;
}

/**
 * Determine whether a `storage_reservations` row is safe to delete.
 * @param {Object} row
 * @param {number} cutoffMs
 * @param {Set<string>} liveOperationIds
 * @return {boolean}
 */
function isStorageReservationSafeToPrune(row, cutoffMs, liveOperationIds) {
  if (!row || !isNonEmptyText(row.reservation_id)) {
    return false;
  }
  if (isNonEmptyText(row.operation_id) && liveOperationIds.has(row.operation_id)) {
    return false;
  }
  if (!Number.isFinite(row.updated_at) || row.updated_at > cutoffMs) {
    return false;
  }
  return isReservationStatusPastCutoff(row, cutoffMs);
}

/**
 * Determine whether a `control_plane_publications` row is safe to prune given the
 * retained epoch floor and protected latest published ID.
 * @param {Object} row
 * @param {number} retainedFloorEpoch
 * @param {string|null} protectedLatestPublishedId
 * @return {boolean}
 */
function isPublicationSafeToPrune(row, retainedFloorEpoch, protectedLatestPublishedId) {
  if (!row || !isNonEmptyText(row.publication_id)) {
    return false;
  }
  if (row.publication_id === FORMATION_PUBLICATION_ID ||
      row.publication_kind === FORMATION_PUBLICATION_KIND) {
    return false;
  }
  if (protectedLatestPublishedId !== null &&
      row.publication_id === protectedLatestPublishedId) {
    return false;
  }
  if (!PRUNABLE_PUBLICATION_STATUS_SET.has(row.status)) {
    return false;
  }
  return Number.isFinite(row.publication_epoch) &&
    row.publication_epoch < retainedFloorEpoch;
}

function isWriteOperationTerminalStatus(status) {
  return status === WRITE_OPERATION_STATUS.SUCCEEDED ||
    status === WRITE_OPERATION_STATUS.FAILED;
}

/**
 * Determine whether a `sql_transactions` row is canonically settled terminal
 * per TX1 `isFullyTerminalTransactionRow` with all write operations terminal.
 * @param {Object} txRow
 * @param {number} cutoffMs
 * @param {Map<string, Array<Object>>} participantsByTxId
 * @param {Map<string, Array<Object>>} writeOpsByTxId
 * @return {boolean}
 */
function isSqlTransactionSafeToPrune(txRow, cutoffMs, participantsByTxId, writeOpsByTxId) {
  if (!txRow || !isNonEmptyText(txRow.transaction_id) ||
      !Number.isFinite(txRow.updated_at) || txRow.updated_at > cutoffMs) {
    return false;
  }
  const participants = participantsByTxId.get(txRow.transaction_id) || [];
  if (!isFullyTerminalTransactionRow(txRow, participants)) {
    return false;
  }
  const writeOps = writeOpsByTxId.get(txRow.transaction_id) || [];
  for (const writeOp of writeOps) {
    if (!isWriteOperationTerminalStatus(writeOp.status)) {
      return false;
    }
  }
  return true;
}

/**
 * Determine whether a `sql_transaction_participants` row is safe to delete.
 * Participants may ONLY be pruned once their parent `sql_transactions` row is
 * already absent and their status is canonically discharged (`COMMITTED` or
 * `ROLLED_BACK`; `FAILED` participants still require rollback re-drive).
 * @param {Object} row
 * @param {number} cutoffMs
 * @param {Set<string>} existingTxIds
 * @return {boolean}
 */
function isSqlParticipantSafeToPrune(row, cutoffMs, existingTxIds) {
  if (!row || !isNonEmptyText(row.participant_id)) {
    return false;
  }
  if (!Number.isFinite(row.updated_at) || row.updated_at > cutoffMs) {
    return false;
  }
  if (row.status !== PARTICIPANT_STATUS.COMMITTED &&
      row.status !== PARTICIPANT_STATUS.ROLLED_BACK) {
    return false;
  }
  return !(isNonEmptyText(row.transaction_id) && existingTxIds.has(row.transaction_id));
}

/**
 * Determine whether a `sql_write_operations` row is safe to delete.
 * Transaction-linked write operations are pruned only after their parent
 * `sql_transactions` row is already absent.
 * @param {Object} row
 * @param {number} cutoffMs
 * @param {Set<string>} existingTxIds
 * @return {boolean}
 */
function isSqlWriteOperationSafeToPrune(row, cutoffMs, existingTxIds) {
  if (!row || !isNonEmptyText(row.operation_id)) {
    return false;
  }
  if (!isWriteOperationTerminalStatus(row.status)) {
    return false;
  }
  if (!Number.isFinite(row.updated_at) || row.updated_at > cutoffMs) {
    return false;
  }
  return !(isNonEmptyText(row.transaction_id) && existingTxIds.has(row.transaction_id));
}

/**
 * Build the set of global index dataset names (`__idx_<table>_<index>`) whose
 * catalog state in `indices` is not yet `READ_WRITE`.
 * @param {Array<Object>} indexRows - Authoritative rows from `indices`.
 * @return {Set<string>}
 */
function buildIncompleteGsiDatasetNameSet(indexRows) {
  const datasets = new Set();
  for (const row of indexRows) {
    if (!row || typeof row !== 'object' || row.state === GLOBAL_INDEX_STATE.READ_WRITE) {
      continue;
    }
    if (isNonEmptyText(row.table_name) && isNonEmptyText(row.index_name)) {
      datasets.add(getGlobalIndexDatasetName(row.table_name, row.index_name));
    }
  }
  return datasets;
}

function extractIdentityDatasetName(tableIdentityKey) {
  if (!isNonEmptyText(tableIdentityKey)) {
    return null;
  }
  const dotIndex = tableIdentityKey.indexOf(IDENTITY_DOT_SEPARATOR);
  const withoutNamespace = dotIndex >= 0 ?
    tableIdentityKey.slice(dotIndex + 1) :
    tableIdentityKey;
  const colonIndex = withoutNamespace.indexOf(IDENTITY_QUALIFIER_SEPARATOR);
  return colonIndex >= 0 ?
    withoutNamespace.slice(0, colonIndex) :
    withoutNamespace;
}

function isSchemaOperationWithinCutoff(row, cutoffMs) {
  if (!Number.isFinite(row.updated_at) || row.updated_at > cutoffMs) {
    return false;
  }
  return row.completed_at === null ||
    row.completed_at === undefined ||
    (Number.isFinite(row.completed_at) && row.completed_at <= cutoffMs);
}

/**
 * Determine whether a `schema_operations` row is safe to delete without
 * stranding an incomplete global secondary index recovery.
 * @param {Object} row
 * @param {number} cutoffMs
 * @param {Set<string>|null} incompleteGsiDatasets
 * @return {boolean}
 */
function isSchemaOperationSafeToPrune(row, cutoffMs, incompleteGsiDatasets) {
  if (!row || !isNonEmptyText(row.job_id) || !isSchemaOperationWithinCutoff(row, cutoffMs)) {
    return false;
  }
  if (row.status === SCHEMA_PROVISIONING_JOB_STATUS.FAILED) {
    return true;
  }
  if (row.status !== SCHEMA_PROVISIONING_JOB_STATUS.SUCCEEDED ||
      !(incompleteGsiDatasets instanceof Set)) {
    return false;
  }
  if (isNonEmptyText(row.table_name) && incompleteGsiDatasets.has(row.table_name)) {
    return false;
  }
  const identityDataset = extractIdentityDatasetName(row.table_identity_key);
  return !(isNonEmptyText(identityDataset) && incompleteGsiDatasets.has(identityDataset));
}

/**
 * Determine whether a `schema_migration_partitions` row is safe to delete based
 * on its authoritative parent row in `schema_migrations`.
 * @param {Object} row
 * @param {number} cutoffMs
 * @param {Map<string, Object>} migrationsById
 * @return {boolean}
 */
function isSchemaMigrationPartitionSafeToPrune(row, cutoffMs, migrationsById) {
  if (!row || !isNonEmptyText(row.migration_id) || !isNonEmptyText(row.partition_id)) {
    return false;
  }
  if (!Number.isFinite(row.updated_at) || row.updated_at > cutoffMs) {
    return false;
  }
  const parent = migrationsById.get(row.migration_id);
  if (!parent || !MIGRATION_TERMINAL_STATUSES.has(parent.status)) {
    return false;
  }
  if (parent.active_lane_key !== null && parent.active_lane_key !== undefined) {
    return false;
  }
  const settledAt = Number.isFinite(parent.completed_at) ?
    parent.completed_at :
    parent.updated_at;
  return Number.isFinite(settledAt) && settledAt <= cutoffMs;
}

function buildSqlPlaceholders(count) {
  return Array.from({length: count}, () => PLACEHOLDER_TOKEN)
    .join(SQL_PLACEHOLDER_SEPARATOR);
}

function buildRetentionTableOutcome(tableName, outcome, deleted = 0, extra = {}) {
  return Object.freeze({
    tableName,
    outcome,
    deleted,
    ...extra,
  });
}

function groupRowsByField(rows, fieldName) {
  const grouped = new Map();
  for (const row of rows) {
    const key = row?.[fieldName];
    if (!isNonEmptyText(key)) {
      continue;
    }
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push(row);
  }
  return grouped;
}

function mapRowsByField(rows, fieldName) {
  const mapped = new Map();
  for (const row of rows) {
    const key = row?.[fieldName];
    if (isNonEmptyText(key)) {
      mapped.set(key, row);
    }
  }
  return mapped;
}

function distinctNonEmptyFieldValues(rows, fieldName) {
  const values = new Set();
  for (const row of rows) {
    const value = row?.[fieldName];
    if (isNonEmptyText(value)) {
      values.add(value);
    }
  }
  return [...values];
}

export {
  buildAuthoritativeServicesReferenceIndex,
  buildIncompleteGsiDatasetNameSet,
  buildLiveOperationIdSet,
  buildRetentionTableOutcome,
  buildSqlPlaceholders,
  distinctNonEmptyFieldValues,
  evaluateReplicaOperationPruneSafety,
  groupRowsByField,
  isPublicationSafeToPrune,
  isSchemaMigrationPartitionSafeToPrune,
  isSchemaOperationSafeToPrune,
  isSqlParticipantSafeToPrune,
  isSqlTransactionSafeToPrune,
  isSqlWriteOperationSafeToPrune,
  isStorageReservationSafeToPrune,
  mapRowsByField,
};
