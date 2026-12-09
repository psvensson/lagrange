import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {SCHEMA_PROVISIONING_JOB_STATUS} from '../query/schema-provisioning-job-constants.js';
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
  buildIncompleteGsiDatasetNameSet,
  buildRetentionTableOutcome,
  buildSqlPlaceholders,
  distinctNonEmptyFieldValues,
  groupRowsByField,
  isSchemaMigrationPartitionSafeToPrune,
  isSchemaOperationSafeToPrune,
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

function buildSingleKeyCursor(keyField) {
  return (row) => ({updatedAt: row.updated_at, key: row[keyField]});
}

function migrationPartitionCursorFromRow(row) {
  return {
    updatedAt: row.updated_at,
    migrationId: row.migration_id,
    partitionId: row.partition_id,
  };
}

function filterRowsBounded(rows, remainingBudget, predicate, extractItem) {
  const eligibleItems = [];
  let lastProcessedRow = null;
  let truncated = false;
  let protectedCount = 0;

  for (const row of rows) {
    if (eligibleItems.length >= remainingBudget) {
      truncated = true;
      break;
    }
    lastProcessedRow = row;
    if (predicate(row)) {
      eligibleItems.push(extractItem(row));
    } else {
      protectedCount += 1;
    }
  }
  return {
    authorityUnavailable: false,
    eligibleItems,
    lastProcessedRow,
    truncated,
    protectedCount,
  };
}

function finalizeNonPropagatedEmptyOrUnavailable(owner, tableName, scan) {
  if (scan.authorityUnavailable) {
    return buildRetentionTableOutcome(
      tableName,
      RETENTION_TABLE_OUTCOME.SKIPPED_AUTHORITY_UNAVAILABLE,
      0,
      scan.error ? {error: scan.error} : {},
    );
  }
  if (!scan.holdCursor) {
    owner.setTableCursor(tableName, scan.nextCursor);
  }
  return buildRetentionTableOutcome(tableName, RETENTION_TABLE_OUTCOME.NO_CANDIDATES);
}

async function finishNonPropagatedSingleKeyPrune(owner, tableName, keyField, scan) {
  if (scan.authorityUnavailable || scan.collected.length === 0) {
    return finalizeNonPropagatedEmptyOrUnavailable(owner, tableName, scan);
  }
  const deleteSummary = await owner.deleteNonPropagatedBySingleKey(
    tableName,
    keyField,
    scan.collected,
  );
  if (deleteSummary.executed && !scan.holdCursor) {
    owner.setTableCursor(tableName, scan.nextCursor);
  }
  return buildRetentionTableOutcome(
    tableName,
    deleteSummary.executed ?
      RETENTION_TABLE_OUTCOME.PRUNED :
      RETENTION_TABLE_OUTCOME.SKIPPED_NOT_LEADER,
    deleteSummary.deleted,
  );
}

async function readExistingParentTransactionIds(owner, transactionIds) {
  if (transactionIds.length === 0) {
    return {state: RETENTION_AUTHORITY_STATE.READY, ids: new Set()};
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
      ids: new Set(distinctNonEmptyFieldValues(result.rows, FIELD_TRANSACTION_ID)),
    } :
    {state: RETENTION_AUTHORITY_STATE.UNAVAILABLE, ids: new Set()};
}

function readSingleKeyCursorPage(owner, config, cutoffMs, cursor) {
  const sql = cursor ? config.afterCursorSql : config.initialSql;
  const params = cursor ?
    [
      ...config.statusList,
      cutoffMs,
      cursor.updatedAt,
      cursor.updatedAt,
      cursor.key,
      owner.batchSize,
    ] :
    [...config.statusList, cutoffMs, owner.batchSize];
  return owner.readOwnerFactTable(config.tableName, sql, params);
}

async function pruneSqlTransactionChildTable(owner, config, cutoffMs) {
  const {tableName, keyField, predicate} = config;
  const scan = await owner.scanBoundedCursorPages({
    tableName,
    readPage: (cursor) => readSingleKeyCursorPage(owner, config, cutoffMs, cursor),
    cursorFromRow: buildSingleKeyCursor(keyField),
    evaluatePage: async (rows, remainingBudget) => {
      const txIds = distinctNonEmptyFieldValues(rows, FIELD_TRANSACTION_ID);
      const parents = await readExistingParentTransactionIds(owner, txIds);
      if (parents.state !== RETENTION_AUTHORITY_STATE.READY) {
        return {authorityUnavailable: true, eligibleItems: []};
      }
      return filterRowsBounded(
        rows,
        remainingBudget,
        (row) => predicate(row, cutoffMs, parents.ids),
        (row) => row[keyField],
      );
    },
  });
  return finishNonPropagatedSingleKeyPrune(owner, tableName, keyField, scan);
}

const SQL_TRANSACTIONS_CURSOR_CONFIG = Object.freeze({
  tableName: SYSTEM_TABLE_NAME.SQL_TRANSACTIONS,
  initialSql: OPERATIONAL_RETENTION_SQL.SELECT_SQL_TRANSACTIONS_INITIAL,
  afterCursorSql: OPERATIONAL_RETENTION_SQL.SELECT_SQL_TRANSACTIONS_AFTER_CURSOR,
  statusList: PRUNABLE_TRANSACTION_STATUS_LIST,
});

const PARTICIPANTS_CHILD_CONFIG = Object.freeze({
  tableName: SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS,
  initialSql: OPERATIONAL_RETENTION_SQL.SELECT_SQL_TRANSACTION_PARTICIPANTS_INITIAL,
  afterCursorSql:
    OPERATIONAL_RETENTION_SQL.SELECT_SQL_TRANSACTION_PARTICIPANTS_AFTER_CURSOR,
  statusList: PRUNABLE_PARTICIPANT_STATUS_LIST,
  keyField: FIELD_PARTICIPANT_ID,
  predicate: isSqlParticipantSafeToPrune,
});

const WRITE_OPS_CHILD_CONFIG = Object.freeze({
  tableName: SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS,
  initialSql: OPERATIONAL_RETENTION_SQL.SELECT_SQL_WRITE_OPERATIONS_INITIAL,
  afterCursorSql: OPERATIONAL_RETENTION_SQL.SELECT_SQL_WRITE_OPERATIONS_AFTER_CURSOR,
  statusList: PRUNABLE_WRITE_OPERATION_STATUS_LIST,
  keyField: FIELD_OPERATION_ID,
  predicate: isSqlWriteOperationSafeToPrune,
});

async function readTransactionChildrenForPage(owner, txIds) {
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
    return {state: RETENTION_AUTHORITY_STATE.UNAVAILABLE};
  }
  return {
    state: RETENTION_AUTHORITY_STATE.READY,
    participantsByTxId: groupRowsByField(participantsRead.rows, FIELD_TRANSACTION_ID),
    writeOpsByTxId: groupRowsByField(writeOpsRead.rows, FIELD_TRANSACTION_ID),
  };
}

async function pruneSqlTransactions(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.SQL_TRANSACTIONS;
  const scan = await owner.scanBoundedCursorPages({
    tableName,
    readPage: (cursor) => readSingleKeyCursorPage(
      owner,
      SQL_TRANSACTIONS_CURSOR_CONFIG,
      cutoffMs,
      cursor,
    ),
    cursorFromRow: buildSingleKeyCursor(FIELD_TRANSACTION_ID),
    evaluatePage: async (rows, remainingBudget) => {
      const txIds = distinctNonEmptyFieldValues(rows, FIELD_TRANSACTION_ID);
      const children = await readTransactionChildrenForPage(owner, txIds);
      if (children.state !== RETENTION_AUTHORITY_STATE.READY) {
        return {authorityUnavailable: true, eligibleItems: []};
      }
      return filterRowsBounded(
        rows,
        remainingBudget,
        (txRow) => isSqlTransactionSafeToPrune(
          txRow,
          cutoffMs,
          children.participantsByTxId,
          children.writeOpsByTxId,
        ),
        (txRow) => txRow.transaction_id,
      );
    },
  });
  return finishNonPropagatedSingleKeyPrune(
    owner,
    tableName,
    FIELD_TRANSACTION_ID,
    scan,
  );
}

async function pruneSqlTransactionParticipants(owner, cutoffMs) {
  return pruneSqlTransactionChildTable(owner, PARTICIPANTS_CHILD_CONFIG, cutoffMs);
}

async function pruneSqlWriteOperations(owner, cutoffMs) {
  return pruneSqlTransactionChildTable(owner, WRITE_OPS_CHILD_CONFIG, cutoffMs);
}

function readSchemaOperationsPage(owner, cutoffMs, cursor) {
  const sql = cursor ?
    OPERATIONAL_RETENTION_SQL.SELECT_SCHEMA_OPERATIONS_AFTER_CURSOR :
    OPERATIONAL_RETENTION_SQL.SELECT_SCHEMA_OPERATIONS_INITIAL;
  const params = cursor ?
    [
      ...PRUNABLE_SCHEMA_OPERATION_STATUS_LIST,
      cutoffMs,
      cutoffMs,
      cursor.updatedAt,
      cursor.updatedAt,
      cursor.key,
      owner.batchSize,
    ] :
    [...PRUNABLE_SCHEMA_OPERATION_STATUS_LIST, cutoffMs, cutoffMs, owner.batchSize];
  return owner.readOwnerFactTable(SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS, sql, params);
}

const UNLOADED_GSI_AUTHORITY = Object.freeze({
  loaded: false,
  state: RETENTION_AUTHORITY_STATE.UNAVAILABLE,
  datasets: null,
});

async function loadIncompleteGsiDatasets(owner) {
  const indicesRead = await owner.readOwnerFactTable(
    SYSTEM_TABLE_NAME.INDICES,
    OPERATIONAL_RETENTION_SQL.SELECT_INDICES_STATE,
    [],
  );
  return indicesRead.state === RETENTION_AUTHORITY_STATE.READY ?
    {
      loaded: true,
      state: RETENTION_AUTHORITY_STATE.READY,
      datasets: buildIncompleteGsiDatasetNameSet(indicesRead.rows),
    } :
    {
      loaded: true,
      state: RETENTION_AUTHORITY_STATE.UNAVAILABLE,
      datasets: null,
    };
}

async function pruneSchemaOperations(owner, cutoffMs) {
  const tableName = SYSTEM_TABLE_NAME.SCHEMA_OPERATIONS;
  let gsiAuthority = UNLOADED_GSI_AUTHORITY;

  const scan = await owner.scanBoundedCursorPages({
    tableName,
    readPage: (cursor) => readSchemaOperationsPage(owner, cutoffMs, cursor),
    cursorFromRow: buildSingleKeyCursor(FIELD_JOB_ID),
    evaluatePage: async (rows, remainingBudget) => {
      const hasSucceeded = rows.some(
        (row) => row.status === SCHEMA_PROVISIONING_JOB_STATUS.SUCCEEDED,
      );
      if (hasSucceeded && !gsiAuthority.loaded) {
        gsiAuthority = await loadIncompleteGsiDatasets(owner);
      }
      if (hasSucceeded && gsiAuthority.state !== RETENTION_AUTHORITY_STATE.READY) {
        return {authorityUnavailable: true, eligibleItems: []};
      }
      const datasets = gsiAuthority.datasets;
      return filterRowsBounded(
        rows,
        remainingBudget,
        (row) => isSchemaOperationSafeToPrune(row, cutoffMs, datasets),
        (row) => row.job_id,
      );
    },
  });
  return finishNonPropagatedSingleKeyPrune(owner, tableName, FIELD_JOB_ID, scan);
}

function readMigrationPartitionsPage(owner, cutoffMs, cursor) {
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
  const scan = await owner.scanBoundedCursorPages({
    tableName,
    readPage: (cursor) => readMigrationPartitionsPage(owner, cutoffMs, cursor),
    cursorFromRow: migrationPartitionCursorFromRow,
    evaluatePage: async (rows, remainingBudget) => {
      const migrationIds = distinctNonEmptyFieldValues(rows, FIELD_MIGRATION_ID);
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
        return {authorityUnavailable: true, eligibleItems: []};
      }
      const migrationsById = mapRowsByField(parentsRead.rows, FIELD_MIGRATION_ID);
      return filterRowsBounded(
        rows,
        remainingBudget,
        (row) => isSchemaMigrationPartitionSafeToPrune(row, cutoffMs, migrationsById),
        (row) => row,
      );
    },
  });
  if (scan.authorityUnavailable || scan.collected.length === 0) {
    return finalizeNonPropagatedEmptyOrUnavailable(owner, tableName, scan);
  }
  const deleteSummary = await owner.deleteNonPropagatedMigrationPartitions(
    scan.collected,
  );
  if (deleteSummary.executed && !scan.holdCursor) {
    owner.setTableCursor(tableName, scan.nextCursor);
  }
  return buildRetentionTableOutcome(
    tableName,
    deleteSummary.executed ?
      RETENTION_TABLE_OUTCOME.PRUNED :
      RETENTION_TABLE_OUTCOME.SKIPPED_NOT_LEADER,
    deleteSummary.deleted,
  );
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
  const deleteSummary = await owner.deleteNonPropagatedBySingleKey(
    tableName,
    FIELD_OPERATION_ID,
    eligibleIds,
  );
  return buildRetentionTableOutcome(
    tableName,
    deleteSummary.executed ?
      RETENTION_TABLE_OUTCOME.PRUNED :
      RETENTION_TABLE_OUTCOME.SKIPPED_NOT_LEADER,
    deleteSummary.deleted,
  );
}

export {
  pruneSchemaMigrationPartitions,
  pruneSchemaOperations,
  pruneSqlTransactionParticipants,
  pruneSqlTransactions,
  pruneSqlWriteOperations,
  pruneWasmOperations,
};
