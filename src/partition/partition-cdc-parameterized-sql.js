/**
 * Parameterized SQL helpers for PartitionCDCGenerator.
 */

import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {
  getSystemCachePrimaryKeyFields,
  hasSystemCacheKeyDescriptor,
  resolvePrimaryKeyLookupEntries,
} from '../cache/system-cache-key-descriptor.js';
import {trackSyncSection} from '../diagnostics/event-loop-gap-watchdog.js';
import {
  extractDataFromParameterizedSQL,
  extractUpdateWhereColumns,
} from './partition-sql-parser.js';
import {admitCdcRowFetchLog} from './partition-cdc-log-throttle.js';
import {
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_SERVICE_OPERATION,
} from './partition-service-constants.js';

const CDC_SYNC_SECTION = Object.freeze({
  INSERT_ROW_FETCH: 'cdc_insert_row_fetch',
  UPDATE_ROW_FETCH: 'cdc_update_row_fetch',
});

/**
 * Extract data from parameterized INSERT SQL.
 * @param {Object} options - Extraction dependencies.
 * @param {string} options.sql - SQL statement.
 * @param {Array} options.params - Parameter values.
 * @param {string} options.tableName - Table name.
 * @param {Object} options.logger - Logger instance.
 * @param {Function} options.fetchInsertRow - Row fetch callback.
 * @return {Object} Extracted data.
 */
export function extractParamInsertData({
  sql,
  params,
  tableName,
  db = null,
  logger,
  fetchInsertRow,
}) {
  const data = extractDataFromParameterizedSQL(
    sql,
    params,
    tableName,
    PARTITION_SERVICE_OPERATION.INSERT,
    logger,
    db,
  );
  const columns = Object.keys(data);
  if (columns.length === 0) {
    return {};
  }

  const lookupEntries = resolvePrimaryKeyLookupEntries(tableName, columns, data);
  const keyColumn = lookupEntries.length > 0 ? lookupEntries[0][0] : columns[0];
  return fetchInsertRow(tableName, keyColumn, data[keyColumn], data);
}

/**
 * Extract data from parameterized UPDATE SQL.
 * @param {Object} options - Extraction dependencies.
 * @param {string} options.sql - SQL statement.
 * @param {Array} options.params - Parameter values.
 * @param {string} options.tableName - Table name.
 * @param {Object|null} [options.db] - Optional SQLite database handle.
 * @param {Object} options.logger - Logger instance.
 * @param {Function} options.fetchUpdatedRow - Row fetch callback.
 * @return {Object} Extracted data.
 */
function hasIncompleteCompositePrimaryKey(tableName, row) {
  if (!hasSystemCacheKeyDescriptor(tableName)) {
    return false;
  }
  const pkFields = getSystemCachePrimaryKeyFields(tableName);
  if (pkFields.length <= 1) {
    return false;
  }
  return resolvePrimaryKeyLookupEntries(tableName, [], row).length !== pkFields.length;
}

export function extractParamUpdateData({
  sql,
  params,
  tableName,
  db = null,
  logger,
  fetchUpdatedRow,
}) {
  const data = extractDataFromParameterizedSQL(
    sql,
    params,
    tableName,
    PARTITION_SERVICE_OPERATION.UPDATE,
    logger,
    db,
  );
  if (Object.keys(data).length === 0) {
    return {};
  }

  const whereColumns = extractUpdateWhereColumns(sql);
  const whereClause = {};
  for (const col of whereColumns) {
    if (Object.prototype.hasOwnProperty.call(data, col)) {
      whereClause[col] = data[col];
    }
  }

  if (hasIncompleteCompositePrimaryKey(tableName, whereClause)) {
    return {};
  }

  const authoritativeRow = fetchUpdatedRow(tableName, whereClause);
  if (authoritativeRow) {
    return authoritativeRow;
  }

  return data;
}

/**
 * Extract data from parameterized DELETE SQL.
 * @param {Object} options - Extraction dependencies.
 * @param {string} options.sql - SQL statement.
 * @param {Array} options.params - Parameter values.
 * @param {string} options.tableName - Table name.
 * @param {Object|null} [options.db] - Optional SQLite database handle.
 * @param {Object} options.logger - Logger instance.
 * @return {Object} Extracted data.
 */
export function extractParamDeleteData({
  sql,
  params,
  tableName,
  db = null,
  logger,
}) {
  return extractDataFromParameterizedSQL(
    sql,
    params,
    tableName,
    PARTITION_SERVICE_OPERATION.DELETE,
    logger,
    db,
  );
}

/**
 * Fetch the stored row after an INSERT/UPSERT so CDC emits canonical data.
 * @param {Object} options - Row fetch dependencies.
 * @param {string} options.tableName - Table name.
 * @param {string|undefined} options.keyColumn - Key column.
 * @param {*} options.keyValue - Key value.
 * @param {Object} options.extractedRow - Extracted CDC row payload.
 * @param {Object} options.db - SQLite database handle.
 * @param {Object} options.logger - Logger instance.
 * @return {Object} Stored row or extracted row.
 */
const SQL_AND_SEPARATOR = ' AND ';

function resolveInsertRowLookupEntries(tableName, keyColumn, keyValue, extractedRow) {
  if (extractedRow && typeof extractedRow === 'object') {
    const entries = resolvePrimaryKeyLookupEntries(
      tableName,
      keyColumn ? [keyColumn] : [],
      extractedRow,
    );
    if (entries.length > 0) {
      return entries;
    }
    if (hasSystemCacheKeyDescriptor(tableName) &&
        getSystemCachePrimaryKeyFields(tableName).length > 1) {
      return [];
    }
  }
  if (!keyColumn || keyValue === null || keyValue === undefined) {
    return [];
  }
  if (hasSystemCacheKeyDescriptor(tableName) &&
      getSystemCachePrimaryKeyFields(tableName).length > 1) {
    return [];
  }
  return [[keyColumn, keyValue]];
}

export function fetchInsertRow({
  tableName,
  keyColumn,
  keyValue,
  extractedRow,
  db,
  logger,
  partitionId = null,
  replicaId = null,
}) {
  if (!db) {
    return extractedRow;
  }
  const lookupEntries = resolveInsertRowLookupEntries(
    tableName,
    keyColumn,
    keyValue,
    extractedRow,
  );
  if (lookupEntries.length === 0) {
    return extractedRow;
  }

  const whereSql = lookupEntries
    .map(([col]) => `${col} = ?`)
    .join(SQL_AND_SEPARATOR);
  const whereValues = lookupEntries.map(([, val]) => val);

  try {
    const row = trackSyncSection(CDC_SYNC_SECTION.INSERT_ROW_FETCH, () => {
      const stmt = db.prepare(
        `SELECT * FROM ${tableName} WHERE ${whereSql}`,
      );
      return stmt.get(...whereValues);
    });
    if (row) {
      if (tableName !== SYSTEM_TABLE_NAME.LOGS) {
        const suppressed = admitCdcRowFetchLog(
          `${PARTITION_SERVICE_LOG_MSG.FETCHED_INSERT_ROW}:${tableName}:${replicaId ?? ''}`,
        );
        if (suppressed !== null) {
          logger.info(PARTITION_SERVICE_LOG_MSG.FETCHED_INSERT_ROW, {
            tableName,
            rowKeys: Object.keys(row),
            // CL-017: which replica's db answered — required to attribute
            // post-churn row divergence between co-located replicas.
            cdcPartitionId: partitionId,
            cdcReplicaId: replicaId,
            suppressedSinceLastEmit: suppressed,
          });
        }
      }
      return row;
    }
  } catch (err) {
    logger.warn(PARTITION_SERVICE_ERROR_MSG.CDC_FETCH_INSERT_FAILED, {
      tableName,
      error: err.message,
      cdcPartitionId: partitionId,
      cdcReplicaId: replicaId,
    });
    throw err;
  }

  return extractedRow;
}

/**
 * Fetch the stored row after an UPDATE so CDC emits canonical data.
 * @param {Object} options - Row fetch dependencies.
 * @param {string} options.tableName - Table name.
 * @param {Object} options.whereClause - WHERE clause values.
 * @param {Object} options.db - SQLite database handle.
 * @param {Object} options.logger - Logger instance.
 * @return {Object|null} Stored row or null.
 */
function resolveUpdatedRowLookupEntries(tableName, whereClause) {
  if (!whereClause || typeof whereClause !== 'object') {
    return [];
  }
  if (hasSystemCacheKeyDescriptor(tableName)) {
    const pkFields = getSystemCachePrimaryKeyFields(tableName);
    const pkEntries = resolvePrimaryKeyLookupEntries(tableName, [], whereClause);
    if (pkEntries.length === pkFields.length) {
      return pkEntries;
    }
    if (pkFields.length > 1) {
      return [];
    }
  }
  return Object.entries(whereClause)
    .filter(([_key, value]) => value !== null && value !== undefined);
}

export function fetchUpdatedRow({
  tableName,
  whereClause,
  db,
  logger,
  partitionId = null,
  replicaId = null,
}) {
  if (!db) {
    return null;
  }

  const entries = resolveUpdatedRowLookupEntries(tableName, whereClause);
  if (entries.length === 0) {
    return null;
  }

  if (tableName !== SYSTEM_TABLE_NAME.LOGS) {
    const [keyColumn, keyValue] = entries[0];
    const suppressed = admitCdcRowFetchLog(
      `${PARTITION_SERVICE_LOG_MSG.FETCHING_UPDATE_ROW}:${tableName}:${replicaId ?? ''}`,
    );
    if (suppressed !== null) {
      logger.info(PARTITION_SERVICE_LOG_MSG.FETCHING_UPDATE_ROW, {
        tableName,
        keyColumn,
        keyValue,
        cdcPartitionId: partitionId,
        cdcReplicaId: replicaId,
        suppressedSinceLastEmit: suppressed,
      });
    }
  }

  const whereSql = entries
    .map(([key]) => `${key} = ?`)
    .join(' AND ');
  const whereValues = entries.map(([_key, value]) => value);

  try {
    const row = trackSyncSection(CDC_SYNC_SECTION.UPDATE_ROW_FETCH, () => {
      const stmt = db.prepare(
        `SELECT * FROM ${tableName} WHERE ${whereSql}`,
      );
      return stmt.get(...whereValues);
    });
    if (row) {
      if (tableName !== SYSTEM_TABLE_NAME.LOGS) {
        const suppressed = admitCdcRowFetchLog(
          `${PARTITION_SERVICE_LOG_MSG.FETCHED_UPDATE_ROW}:${tableName}:${replicaId ?? ''}`,
        );
        if (suppressed !== null) {
          logger.info(PARTITION_SERVICE_LOG_MSG.FETCHED_UPDATE_ROW, {
            tableName,
            rowKeys: Object.keys(row),
            cdcPartitionId: partitionId,
            cdcReplicaId: replicaId,
            suppressedSinceLastEmit: suppressed,
          });
        }
      }
      return row;
    }

    if (tableName !== SYSTEM_TABLE_NAME.LOGS) {
      const [keyColumn, keyValue] = entries[0];
      logger.warn(PARTITION_SERVICE_ERROR_MSG.CDC_NO_ROW_UPDATE, {
        tableName,
        keyColumn,
        keyValue,
        // CL-017: the divergence witness — which replica's db lacks the row.
        cdcPartitionId: partitionId,
        cdcReplicaId: replicaId,
      });
    }
  } catch (err) {
    logger.warn(PARTITION_SERVICE_ERROR_MSG.CDC_FETCH_UPDATE_FAILED, {
      cdcPartitionId: partitionId,
      cdcReplicaId: replicaId,
      tableName,
      error: err.message,
    });
    throw err;
  }

  return null;
}
