import {splitDescriptorIntentFields} from '../query/split-descriptor-delivery-fields.js';
import {CDC_INTEGRATION_SERVICE_SHARED} from './cdc-integration-service-shared.js';
import {committedWritePosition} from './cdc-committed-write-answer.js';
import {classifyControlPlaneMutationResult} from
  '../control-plane/control-plane-mutation-outcome-classifier.js';
import {
  buildSystemTableBatchUpsert,
  buildSystemTableMutationSqlParts,
  buildSystemTableUpsert,
} from './cdc-system-table-mutation-sql-helpers.js';
import {
  resolveSystemCacheRowMergeKey,
} from '../cache/system-cache-key-descriptor.js';
import {TABLES} from '../constants/index.js';
import {
  CONTROL_PLANE_GATEWAY_ERROR_CODE,
  GATEWAY_ERROR_MSG,
} from
  '../control-plane/control-plane-system-table-gateway-constants.js';

const {
  CDCOperationType,
  CDC_ERROR_MSG,
  CDC_EVENT,
  CDC_LOG_MSG,
  CDC_OPERATION,
  CDC_OPERATION_LABEL,
  SQL,
  buildSystemTableMutationError,
  getSystemCachePrimaryKeyFields,
  hasSystemCacheKeyDescriptor,
  shouldLogTableWriteFailure,
  logSystemTableWriteFailure,
} = CDC_INTEGRATION_SERVICE_SHARED;

const EMPTY_PRIMARY_KEY_VALUE = '';
const FIRST_INDEX = 0;

function isPresentPrimaryKeyValue(value) {
  return value !== undefined &&
    value !== null &&
    value !== EMPTY_PRIMARY_KEY_VALUE;
}

export function resolveSystemTableMutationPrimaryKey(
  context,
  tableName,
  record,
  errorPrefix,
  errorSuffix,
) {
  const hasDescriptor = hasSystemCacheKeyDescriptor(tableName);
  const pkFields = hasDescriptor ?
    getSystemCachePrimaryKeyFields(tableName) :
    [context.getPrimaryKeyField(tableName)];
  const primaryKeyObject = {};
  for (const field of pkFields) {
    const value = record?.[field];
    if (!isPresentPrimaryKeyValue(value)) {
      throw new Error(`${errorPrefix}${field}${errorSuffix}`);
    }
    primaryKeyObject[field] = value;
  }
  const key = hasDescriptor ?
    resolveSystemCacheRowMergeKey(tableName, record) :
    primaryKeyObject[pkFields[FIRST_INDEX]];
  return {
    pkFields,
    pkFieldSet: new Set(pkFields),
    key,
    primaryKeyObject,
  };
}

// A committed DELETE that removed nothing emits no CDC event, so a cache row
// at that key that the committed deletion says is absent would stay stale
// forever. The commit triggers one reconciliation of that projection row
// (an authoritative read through the repair owner); the write's answer never
// waits for it and never reads it (quest
// replica-admission-from-committed-operation, attempt 2: a projection may
// trigger reconciliation, it never answers a write). A conditional delete
// that removed nothing is a failed comparison: the row stands, nothing
// should disappear, and nothing is repaired.
function reconcileZeroRowDeletion(
  context,
  tableName,
  id,
  pkFieldSet,
  whereClause,
  result,
) {
  const effect = classifyControlPlaneMutationResult(result);
  if (!effect.affectedRowsPresent || effect.affectedRows !== 0 ||
      Object.keys(whereClause).some((field) => !pkFieldSet.has(field)) ||
      typeof context.repairCacheVisibilityHole !== 'function') {
    return;
  }
  context.repairCacheVisibilityHole(tableName, id, false, whereClause)
    .catch((error) => {
      context.logger.warn(CDC_LOG_MSG.ZERO_ROW_DELETE_RECONCILE_FAILED, {
        tableName, id, error: error?.message ?? String(error),
        nodeId: context.nodeId});
    });
}

/**
 * Delete a row from a system table.
 * @param {Object} context - Service context.
 * @param {string} tableName - System table name.
 * @param {Object} whereClause - Delete conditions.
 * @param {Object} options - Options.
 * @return {Promise<Object>} Delete result.
 */
export async function deleteSystemTableRow(context, tableName, whereClause, options = {}) {
  context.validateTableName(tableName);
  context.validateData(whereClause, CDC_OPERATION_LABEL.DELETE_WHERE);
  const {key: id, pkFieldSet, primaryKeyObject} =
    resolveSystemTableMutationPrimaryKey(
      context,
      tableName,
      whereClause,
      CDC_ERROR_MSG.DELETE_PRIMARY_KEY_PREFIX,
      CDC_ERROR_MSG.DELETE_PRIMARY_KEY_SUFFIX,
    );
  const singleFlightKey = context.buildMutationSingleFlightKey(
    CDC_OPERATION.DELETE,
    tableName,
    id,
    {
      whereClause,
    },
    options,
  );
  context.logger.debug(CDC_LOG_MSG.DELETING_ROW, {
    tableName,
    id,
    nodeId: context.nodeId,
  });
  return context.runCoalescedMutation(singleFlightKey, async () => {
    try {
      const {whereStr, values} =
        buildSystemTableMutationSqlParts(CDC_OPERATION.DELETE, whereClause);
      const sql = `${SQL.DELETE_FROM} ${tableName} ${SQL.WHERE} ${whereStr}`;
      const result = await context.executeSQL(
        sql, values, buildSqlExecutionOptions(options),
      );
      if (!result.success) {
        throw buildSystemTableMutationError(
          result,
          CDC_ERROR_MSG.DELETE_FAILED,
        );
      }
      reconcileZeroRowDeletion(
        context,
        tableName,
        id,
        pkFieldSet,
        whereClause,
        result,
      );
      context.stats.deletes++;
      context.logger.debug(CDC_LOG_MSG.DELETED_ROW, {
        tableName,
        id,
        success: true,
        changes: result.affectedRows,
      });
      context.emit(CDC_EVENT.DELETE, {
        tableName,
        whereClause,
        id,
        result,
      });
      return {
        success: true,
        committed: true,
        position: committedWritePosition(tableName, id, result, true),
        operation: CDCOperationType.DELETE,
        tableName,
        whereClause,
        id,
        partitionResult: result,
      };
    } catch (error) {
      context.stats.failures++;
      if (shouldLogTableWriteFailure(tableName)) {
        logSystemTableWriteFailure(
          context,
          CDC_LOG_MSG.DELETE_FAILED,
          {
            tableName,
            id,
            error: error.message,
            nodeId: context.nodeId,
            causeId:
              typeof options?.causeId === 'string' ?
                options.causeId :
                null,
            operation: CDC_OPERATION.DELETE,
            primaryKey: primaryKeyObject,
          },
          error,
        );
      }
      context.emitErrorEvent({
        operation: CDCOperationType.DELETE,
        tableName,
        whereClause,
        error: error.message,
      });
      throw error;
    }
  });
}

/**
 * Upsert a row in a system table (insert or replace on conflict).
 * @param {Object} context - Service context.
 * @param {string} tableName - System table name.
 * @param {Object} data - Row data to upsert.
 * @param {Object} options - Options.
 * @return {Promise<Object>} Upsert result.
 */
export async function upsertSystemTableRow(context, tableName, data, options = {}) {
  context.validateTableName(tableName);
  if (tableName === TABLES.SERVICES) {
    const error = new Error(GATEWAY_ERROR_MSG.SERVICES_UPSERT_FORBIDDEN);
    error.code = CONTROL_PLANE_GATEWAY_ERROR_CODE.SERVICES_UPSERT_FORBIDDEN;
    throw error;
  }
  context.validateData(data, CDC_OPERATION_LABEL.UPSERT);
  const upsertData = context.prepareInsertData(tableName, data, {
    generatePrimaryKey: false,
    primaryKeyErrorPrefix: CDC_ERROR_MSG.UPSERT_PRIMARY_KEY_PREFIX,
    primaryKeyErrorSuffix: CDC_ERROR_MSG.UPSERT_PRIMARY_KEY_SUFFIX,
  });
  const {key: id, primaryKeyObject} = resolveSystemTableMutationPrimaryKey(
    context,
    tableName,
    upsertData,
    CDC_ERROR_MSG.UPSERT_PRIMARY_KEY_PREFIX,
    CDC_ERROR_MSG.UPSERT_PRIMARY_KEY_SUFFIX,
  );
  const singleFlightKey = context.buildMutationSingleFlightKey(
    CDC_OPERATION.UPSERT,
    tableName,
    id,
    upsertData,
    options,
  );
  context.logger.debug(CDC_LOG_MSG.UPSERTING_ROW, {
    tableName,
    id,
    nodeId: context.nodeId,
  });
  return context.runCoalescedMutation(singleFlightKey, async () => {
    try {
      const {sql, params: values} = buildSystemTableUpsert(tableName, upsertData);
      const result = await context.executeSQL(
        sql, values, buildSqlExecutionOptions(options),
      );
      if (!result.success) {
        throw buildSystemTableMutationError(
          result,
          CDC_ERROR_MSG.UPSERT_FAILED,
        );
      }
      context.stats.updates++;
      context.logger.debug(CDC_LOG_MSG.UPSERTED_ROW, {
        tableName,
        id,
        success: true,
      });
      context.emit(CDC_EVENT.UPSERT, {
        tableName,
        data: upsertData,
        result,
      });
      return {
        success: true,
        committed: true,
        position: committedWritePosition(tableName, id, result),
        operation: CDCOperationType.UPSERT,
        tableName,
        data: upsertData,
        partitionResult: result,
      };
    } catch (error) {
      context.stats.failures++;
      if (shouldLogTableWriteFailure(tableName)) {
        logSystemTableWriteFailure(
          context,
          CDC_LOG_MSG.UPSERT_FAILED,
          {
            tableName,
            id,
            error: error.message,
            nodeId: context.nodeId,
            causeId:
              typeof options?.causeId === 'string' ?
                options.causeId :
                null,
            operation: CDC_OPERATION.UPSERT,
            primaryKey: primaryKeyObject,
          },
          error,
        );
      }
      context.emitErrorEvent({
        operation: CDCOperationType.UPSERT,
        tableName,
        data: upsertData,
        error: error.message,
      });
      throw error;
    }
  });
}

function prepareBatchUpsertRows(context, tableName, rows) {
  return rows.map((row) => {
    context.validateData(row, CDC_OPERATION_LABEL.UPSERT);
    const prepared = context.prepareInsertData(tableName, row, {
      generatePrimaryKey: false,
      primaryKeyErrorPrefix: CDC_ERROR_MSG.UPSERT_PRIMARY_KEY_PREFIX,
      primaryKeyErrorSuffix: CDC_ERROR_MSG.UPSERT_PRIMARY_KEY_SUFFIX,
    });
    const primaryKey = resolveSystemTableMutationPrimaryKey(
      context,
      tableName,
      prepared,
      CDC_ERROR_MSG.UPSERT_PRIMARY_KEY_PREFIX,
      CDC_ERROR_MSG.UPSERT_PRIMARY_KEY_SUFFIX,
    );
    return {prepared, primaryKey};
  });
}

function buildSqlExecutionOptions(options = {}) {
  return {
    ...splitDescriptorIntentFields(options),
    queryTimeoutMs: options?.queryTimeoutMs,
    cancellationToken: options?.cancellationToken || null,
    sessionId: options?.sessionId,
    disableSystemWriteSession: options?.disableSystemWriteSession,
    coalescingKey: options?.coalescingKey,
    recoveryCandidateSelectionKey: options?.recoveryCandidateSelectionKey,
    idempotencyKey: options?.idempotencyKey,
    routingReadinessDimension: options?.routingReadinessDimension,
    workloadClass: options?.workloadClass,
    workClass: options?.workClass,
    pressureRetryAfterMs: options?.pressureRetryAfterMs,
    deliveryPriority: options?.deliveryPriority,
    deliverySource: options?.deliverySource,
    replacePendingKey: options?.replacePendingKey,
  };
}

/**
 * Upsert multiple rows in a single multi-row SQL statement on a system table.
 * @param {Object} context - Service context.
 * @param {string} tableName - System table name.
 * @param {Array<Object>} rows - Non-empty list of rows with identical columns.
 * @param {Object} [options={}] - Options.
 * @return {Promise<Object>} Batch upsert result.
 */
export async function upsertSystemTableRows(context, tableName, rows, options = {}) {
  context.validateTableName(tableName);
  if (tableName === TABLES.SERVICES) {
    const error = new Error(GATEWAY_ERROR_MSG.SERVICES_UPSERT_FORBIDDEN);
    error.code = CONTROL_PLANE_GATEWAY_ERROR_CODE.SERVICES_UPSERT_FORBIDDEN;
    throw error;
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(GATEWAY_ERROR_MSG.MUTATION_ROW_REQUIRED);
  }
  const preparedEntries = prepareBatchUpsertRows(context, tableName, rows);
  const preparedRows = preparedEntries.map((entry) => entry.prepared);
  const firstPrimaryKey = preparedEntries[FIRST_INDEX].primaryKey;
  const firstId = firstPrimaryKey.key;
  try {
    const {sql, params} = buildSystemTableBatchUpsert(tableName, preparedRows);
    const result = await context.executeSQL(sql, params, buildSqlExecutionOptions(options));
    if (!result.success) {
      throw buildSystemTableMutationError(result, CDC_ERROR_MSG.UPSERT_FAILED);
    }
    context.stats.updates += preparedRows.length;
    for (const data of preparedRows) {
      context.emit(CDC_EVENT.UPSERT, {tableName, data, result});
    }
    return {
      success: true,
      committed: true,
      position: committedWritePosition(tableName, firstId, result),
      operation: CDCOperationType.UPSERT,
      tableName,
      rows: preparedRows,
      partitionResult: result,
    };
  } catch (error) {
    context.stats.failures++;
    if (shouldLogTableWriteFailure(tableName)) {
      logSystemTableWriteFailure(context, CDC_LOG_MSG.UPSERT_FAILED, {
        tableName,
        id: firstId,
        batchSize: preparedRows.length,
        error: error.message,
        nodeId: context.nodeId,
        causeId: typeof options?.causeId === 'string' ? options.causeId : null,
        operation: CDC_OPERATION.UPSERT,
        primaryKey: firstPrimaryKey.primaryKeyObject,
      }, error);
    }
    context.emitErrorEvent({
      operation: CDCOperationType.UPSERT,
      tableName,
      data: preparedRows[FIRST_INDEX],
      error: error.message,
    });
    throw error;
  }
}
