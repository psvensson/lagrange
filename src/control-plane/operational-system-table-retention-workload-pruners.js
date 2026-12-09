import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {
  OPERATIONAL_RETENTION_SQL,
  PRUNABLE_PARTICIPANT_STATUS_LIST,
  PRUNABLE_SCHEMA_OPERATION_STATUS_LIST,
  PRUNABLE_TRANSACTION_STATUS_LIST,
  PRUNABLE_WASM_OPERATION_STATE_LIST,
  PRUNABLE_WRITE_OPERATION_STATUS_LIST,
  RETENTION_AUTHORITY_STATE,
  RETENTION_TABLE_OUTCOME,
} from './operational-system-table-retention-constants.js';
import {
  buildRetentionTableOutcome,
  buildSqlPlaceholders,
  distinctNonEmptyFieldValues,
  groupRowsByField,
  isSchemaMigrationPartitionSafeToPrune,
  isSqlParticipantSafeToPrune,
  isSqlTransactionSafeToPrune,
  isSqlWriteOperationSafeToPrune,
  mapRowsByField,
} from './operational-system-table-retention-safety.js';

const FIELD_TRANSACTION_ID = 'transaction_id';
const FIELD_PARTICIPANT_ID = 'participant_id';
const FIELD_OPERATION_ID = 'operation_id';
const FIELD_JOB_ID = 'job_id';
const FIELD_MIGRATION_ID = 'migration_id';

function resolveMigrationPartitionsCursor(rows, batchSize) {
  if (rows.length < batchSize) {
    return null;
  }
  const last = rows[rows.length - 1];
  return {
    updatedAt: last.updated_at,
    migrationId: last.migration_id,
    partitionId: last.partition_id,
  };
}

async function readParentTransactionsById(owner, transactionIds) {
  if (transactionIds.length === 0) {
    return {state: RETENTION_AUTHORITY_STATE.READY, map: new Map()};
  }
  const sql = OPERATIONAL_RETENTION_SQL.SELECT_SQL_TRANSACTIONS_BY_IDS_PREFIX +
    buildSqlPlaceholders(transactionIds.length) +
    OPERATIONAL_RETENTION_SQL.SQL_CLOSING_PAREN;
  const result = await owner.readOwnerFactTable(
    SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
    sql,
    transactionIds,
  );
  return result.state === RETENTION_AUTHORITY_STATE.READY ?
    {
      state: RETENTION_AUTHORITY_STATE.READY,
      map: mapRowsByField(result.rows, FIELD_TRANSACTION_ID),
    } :
    {state: RETENTION_AUTHORITY_STATE.UNAVAILABLE, map: new Map()};
}

async function pruneSqlTransactionChildTable(owner, config, cutoffMs) {
  const {tableName, selectSql, statusList, keyField, predicate} = config;
  const candidates = await owner.readOwnerFactTable(
    tableName,
    selectSql,
    [...statusList, cutoffMs, owner.batchSize],
  );
  if (candidates.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      {error: candidates.error},
    );
  }
  if (candidates.rows.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const txIds = distinctNonEmptyFieldValues(candidates.rows, FIELD_TRANSACTION_ID);
  const parents = await readParentTransactionsById(owner, txIds);
  if (parents.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
  }
  const eligibleIds = candidates.rows
    .filter((row) => predicate(row, cutoffMs, parents.map))
    .map((row) => row[keyField]);
  if (eligibleIds.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleted = await owner.deleteNonPropagatedBySingleKey(
    tableName,
    keyField,
    eligibleIds,
  );
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.PRUNED, deleted);
}

const PARTICIPANTS_CHILD_CONFIG = Object.freeze({
  tableName: SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS,
  selectSql: OPERATIONAL_RETENTION_SQL.SELECT_SQL_TRANSACTION_PARTICIPANTS,
  statusList: PRUNABLE_PARTICIPANT_STATUS_LIST,
  keyField: FIELD_PARTICIPANT_ID,
  predicate: isSqlParticipantSafeToPrune,
});

const WRITE_OPS_CHILD_CONFIG = Object.freeze({
  tableName: SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS,
  selectSql: OPERATIONAL_RETENTION_SQL.SELECT_SQL_WRITE_OPERATIONS,
  statusList: PRUNABLE_WRITE_OPERATION_STATUS_LIST,
  keyField: FIELD_OPERATION_ID,
  predicate: isSqlWriteOperationSafeToPrune,
});

async function pruneSqlTransactionParticipants(owner, cutoffMs) {
  return pruneSqlTransactionChildTable(owner, PARTICIPANTS_CHILD_CONFIG, cutoffMs);
}

async function pruneSqlWriteOperations(owner, cutoffMs) {
  return pruneSqlTransactionChildTable(owner, WRITE_OPS_CHILD_CONFIG, cutoffMs);
}

async function pruneSqlTransactions(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.SQL_TRANSACTIONS;
  const candidates = await owner.readOwnerFactTable(
    tableName,
    OPERATIONAL_RETENTION_SQL.SELECT_SQL_TRANSACTIONS,
    [...PRUNABLE_TRANSACTION_STATUS_LIST, cutoffMs, owner.batchSize],
  );
  if (candidates.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      {error: candidates.error},
    );
  }
  if (candidates.rows.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const txIds = distinctNonEmptyFieldValues(candidates.rows, FIELD_TRANSACTION_ID);
  const placeholders = buildSqlPlaceholders(txIds.length);
  const participantsSql =
    OPERATIONAL_RETENTION_SQL.SELECT_SQL_PARTICIPANTS_BY_TX_IDS_PREFIX +
    placeholders +
    OPERATIONAL_RETENTION_SQL.SQL_CLOSING_PAREN;
  const writeOpsSql =
    OPERATIONAL_RETENTION_SQL.SELECT_SQL_WRITE_OPS_BY_TX_IDS_PREFIX +
    placeholders +
    OPERATIONAL_RETENTION_SQL.SQL_CLOSING_PAREN;
  const [participantsRead, writeOpsRead] = await Promise.all([
    owner.readOwnerFactTable(
      SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS,
      participantsSql,
      txIds,
    ),
    owner.readOwnerFactTable(
      SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS,
      writeOpsSql,
      txIds,
    ),
  ]);
  if (participantsRead.state !== RETENTION_AUTHORITY_STATE.READY ||
      writeOpsRead.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
  }
  const participantsByTxId = groupRowsByField(
    participantsRead.rows,
    FIELD_TRANSACTION_ID,
  );
  const writeOpsByTxId = groupRowsByField(writeOpsRead.rows, FIELD_TRANSACTION_ID);
  const eligibleIds = candidates.rows
    .filter((txRow) => isSqlTransactionSafeToPrune(
      txRow,
      cutoffMs,
      participantsByTxId,
      writeOpsByTxId,
    ))
    .map((txRow) => txRow.transaction_id);
  if (eligibleIds.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleted = await owner.deleteNonPropagatedBySingleKey(
    tableName,
    FIELD_TRANSACTION_ID,
    eligibleIds,
  );
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.PRUNED, deleted);
}

async function pruneSchemaOperations(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS;
  const candidates = await owner.readOwnerFactTable(
    tableName,
    OPERATIONAL_RETENTION_SQL.SELECT_SCHEMA_OPERATIONS,
    [...PRUNABLE_SCHEMA_OPERATION_STATUS_LIST, cutoffMs, cutoffMs, owner.batchSize],
  );
  if (candidates.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      {error: candidates.error},
    );
  }
  const eligibleIds = distinctNonEmptyFieldValues(candidates.rows, FIELD_JOB_ID);
  if (eligibleIds.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleted = await owner.deleteNonPropagatedBySingleKey(
    tableName,
    FIELD_JOB_ID,
    eligibleIds,
  );
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.PRUNED, deleted);
}

async function readMigrationPartitionsPage(owner, cutoffMs) {
  const cursor = owner.migrationPartitionsCursor;
  const sql = cursor ?
    OPERATIONAL_RETENTION_SQL.SELECT_SCHEMA_MIGRATION_PARTITIONS_AFTER_CURSOR :
    OPERATIONAL_RETENTION_SQL.SELECT_SCHEMA_MIGRATION_PARTITIONS;
  const params = cursor ?
    [
      cutoffMs,
      cursor.updatedAt,
      cursor.updatedAt,
      cursor.migrationId,
      cursor.migrationId,
      cursor.partitionId,
      owner.batchSize,
    ] :
    [cutoffMs, owner.batchSize];
  return owner.readOwnerFactTable(
    SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS,
    sql,
    params,
  );
}

async function pruneSchemaMigrationPartitions(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.SCHEMA_MIGRATION_PARTITIONS;
  const candidates = await readMigrationPartitionsPage(owner, cutoffMs);
  if (candidates.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      {error: candidates.error},
    );
  }
  if (candidates.rows.length === 0) {
    owner.migrationPartitionsCursor = null;
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const migrationIds = distinctNonEmptyFieldValues(candidates.rows, FIELD_MIGRATION_ID);
  const parentsSql =
    OPERATIONAL_RETENTION_SQL.SELECT_SCHEMA_MIGRATIONS_BY_IDS_PREFIX +
    buildSqlPlaceholders(migrationIds.length) +
    OPERATIONAL_RETENTION_SQL.SQL_CLOSING_PAREN;
  const parentsRead = await owner.readOwnerFactTable(
    SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS,
    parentsSql,
    migrationIds,
  );
  if (parentsRead.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
    );
  }
  owner.migrationPartitionsCursor = resolveMigrationPartitionsCursor(
    candidates.rows,
    owner.batchSize,
  );
  const migrationsById = mapRowsByField(parentsRead.rows, FIELD_MIGRATION_ID);
  const eligibleRows = candidates.rows.filter((row) =>
    isSchemaMigrationPartitionSafeToPrune(row, cutoffMs, migrationsById),
  );
  if (eligibleRows.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleted = await owner.deleteNonPropagatedMigrationPartitions(eligibleRows);
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.PRUNED, deleted);
}

async function pruneWasmOperations(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.WASM_OPERATIONS;
  const candidates = await owner.readOwnerFactTable(
    tableName,
    OPERATIONAL_RETENTION_SQL.SELECT_WASM_OPERATIONS,
    [...PRUNABLE_WASM_OPERATION_STATE_LIST, cutoffMs, owner.batchSize],
  );
  if (candidates.state !== RETENTION_AUTHORITY_STATE.READY) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      {error: candidates.error},
    );
  }
  const eligibleIds = distinctNonEmptyFieldValues(candidates.rows, FIELD_OPERATION_ID);
  if (eligibleIds.length === 0) {
    return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
  }
  const deleted = await owner.deleteNonPropagatedBySingleKey(
    tableName,
    FIELD_OPERATION_ID,
    eligibleIds,
  );
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.PRUNED, deleted);
}

export {
  pruneSchemaMigrationPartitions,
  pruneSchemaOperations,
  pruneSqlTransactionParticipants,
  pruneSqlTransactions,
  pruneSqlWriteOperations,
  pruneWasmOperations,
};
