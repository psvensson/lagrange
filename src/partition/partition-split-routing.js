import {SQL} from '../constants/index.js';
import {
  PARTITION_DESCRIPTOR_EPOCH_ERROR_MSG,
  PARTITION_SPLIT_MIRROR_ORIGIN,
} from './partition-constants.js';
import {
  buildPartitionDescriptorEpochDecision,
  isPartitionDescriptorEpochAccepted,
} from './partition-descriptor-epoch-contract.js';
import {
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_OPERATION,
  PARTITION_SERVICE_SQL_FRAGMENT,
  PARTITION_SERVICE_TYPE,
} from './partition-service-constants.js';
import {
  resolveSplitTargetPartitionId,
} from './split-key-comparator.js';
import {
  PARTITION_BOUNDARY_KEY_TYPE,
  decodePartitionBoundaryValue,
  resolveDeclaredPrimaryKeyColumns,
} from './partition-boundary-representation.js';
import {
  extractDataFromParameterizedSQL,
  extractDeleteDataFromSQL,
  extractInsertDataFromSQL,
  extractUpdateDataFromSQL,
  hasSqlParameterPlaceholders,
} from './partition-sql-parser.js';
import {
  extractLexedDmlTargetTableName,
  extractLexedSqlMutationType,
} from './partition-statement-admission.js';
import {
  attachMirroredWriteErrorMetadata,
  dispatchSplitPartitionSnapshotRows,
} from './partition-snapshot-backfill-retry.js';


const SPLIT_ROUTING_LITERAL = Object.freeze({
  OBJECT: 'object',
  STRING: 'string',
});
const SPLIT_ROUTING_SQL = Object.freeze({
  REPLACE: 'REPLACE',
  CASE: 'CASE',
  WHEN_THEN_PLACEHOLDER: 'WHEN ? THEN ?',
  END: 'END',
  EQUALS_PLACEHOLDER: ' = ?',
  OR: ' OR ',
  SPACE: ' ',
  COLON: ':',
});
const SPLIT_MIRROR_IDENTITY_FIELD = Object.freeze({
  ENTRY_ID: 'entryId',
  OPERATION_ID: 'operationId',
  IDEMPOTENCY_KEY: 'idempotencyKey',
});
const SPLIT_SNAPSHOT_MAX_BIND_VARIABLES = 32_766;
const SQL_SELECT_SUBQUERY_PATTERN = /\bSELECT\b/iu;
const SPLIT_DML_MUTATION_KINDS = Object.freeze(new Set([
  PARTITION_SERVICE_OPERATION.INSERT,
  PARTITION_SERVICE_OPERATION.UPSERT,
  PARTITION_SERVICE_OPERATION.UPDATE,
  PARTITION_SERVICE_OPERATION.DELETE,
]));

function copyNonEmptyStringField(target, field, value) {
  if (typeof value === SPLIT_ROUTING_LITERAL.STRING && value.length > 0) {
    target[field] = value;
  }
}

/**
 * Preserve the source write's idempotency identity through the mirror:
 * the child partition's replay registry keys on entryId, so an ambiguous
 * executor retry of a mirrored write must arrive with the SAME identity
 * or it applies twice.
 * @param {Object} entry - Applied source write entry.
 * @return {Object} Identity fields for executeOnPartition executionOptions.
 */
export function extractSplitMirrorIdentity(entry) {
  const identity = {};
  copyNonEmptyStringField(identity, SPLIT_MIRROR_IDENTITY_FIELD.ENTRY_ID, entry?.entryId);
  copyNonEmptyStringField(identity, SPLIT_MIRROR_IDENTITY_FIELD.OPERATION_ID, entry?.operationId);
  copyNonEmptyStringField(
    identity, SPLIT_MIRROR_IDENTITY_FIELD.IDEMPOTENCY_KEY, entry?.idempotencyKey,
  );
  return identity;
}

function hasOwnedProperty(record, propertyName) {
  if (!record || typeof record !== SPLIT_ROUTING_LITERAL.OBJECT) return false;
  return Object.prototype.hasOwnProperty.call(record, propertyName);
}

function resolveSplitOperationType(entry) {
  if (SPLIT_DML_MUTATION_KINDS.has(entry?.mutationKind)) return entry.mutationKind;
  if (SPLIT_DML_MUTATION_KINDS.has(entry?.type)) return entry.type;
  if (typeof entry?.sql === SPLIT_ROUTING_LITERAL.STRING) {
    const admittedKind = extractLexedSqlMutationType(entry.sql);
    if (admittedKind !== null) return admittedKind;
  }
  return entry?.type || PARTITION_SERVICE_OPERATION.QUERY;
}

function resolvePrimaryKeyColumns(primaryKeyColumn) {
  return resolveDeclaredPrimaryKeyColumns({primaryKey: primaryKeyColumn});
}

function resolveRoutingMetadata(metadata, pkCols) {
  if (pkCols.length <= 1 || metadata?.splitKey === null || metadata?.splitKey === void 0) {
    return metadata;
  }
  const decodedSplitKey = decodePartitionBoundaryValue(
    metadata.splitKey, PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
  );
  return decodedSplitKey === metadata.splitKey ?
    metadata :
    {...metadata, splitKey: decodedSplitKey};
}

function readRequiredRowColumn(row, column) {
  if (!hasOwnedProperty(row, column)) {
    throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
  }
  const value = row[column];
  if (value === null || value === void 0) {
    throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
  }
  return value;
}

function extractRowRoutingKey(row, pkCols) {
  if (pkCols.length === 0) {
    throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
  }
  if (pkCols.length === 1) return readRequiredRowColumn(row, pkCols[0]);
  return pkCols.map((column) => readRequiredRowColumn(row, column));
}

function extractOptionalRecordRoutingKey(record, pkCols) {
  if (!record || pkCols.length === 0) return void 0;
  if (pkCols.length === 1) {
    return hasOwnedProperty(record, pkCols[0]) ? record[pkCols[0]] : void 0;
  }
  const tuple = [];
  for (const column of pkCols) {
    if (!hasOwnedProperty(record, column)) return void 0;
    const value = record[column];
    if (value === null || value === void 0) return void 0;
    tuple.push(value);
  }
  return tuple;
}

function extractRoutingKeyFromSql(entry, pkCols, tableName) {
  const operationType = resolveSplitOperationType(entry);
  let extracted = {};
  if (entry?.sql) {
    const params = Array.isArray(entry.params) ? entry.params : [];
    if (params.length > 0 && hasSqlParameterPlaceholders(entry.sql)) {
      extracted = extractDataFromParameterizedSQL(entry.sql, params, tableName, operationType);
    } else if (
      operationType === PARTITION_SERVICE_OPERATION.INSERT ||
      operationType === PARTITION_SERVICE_OPERATION.UPSERT
    ) {
      extracted = extractInsertDataFromSQL(entry.sql, tableName);
    } else if (operationType === PARTITION_SERVICE_OPERATION.UPDATE) {
      extracted = extractUpdateDataFromSQL(entry.sql, tableName);
    } else if (operationType === PARTITION_SERVICE_OPERATION.DELETE) {
      extracted = extractDeleteDataFromSQL(entry.sql);
    }
  }
  return extractOptionalRecordRoutingKey(extracted, pkCols);
}

function cloneOptionalObject(value) {
  return value && typeof value === SPLIT_ROUTING_LITERAL.OBJECT ?
    {...value} :
    value;
}

function cloneAffectedRowsPatch(affectedRows) {
  if (!Array.isArray(affectedRows)) return {};
  return {affectedRows: affectedRows.map((row) => ({...row}))};
}

export function cloneSplitEntry(entry) {
  return {
    ...entry,
    params: Array.isArray(entry?.params) ? [...entry.params] : [],
    ...cloneAffectedRowsPatch(entry?.affectedRows),
    ...(Array.isArray(entry?.settledTargetPartitionIds) ?
      {settledTargetPartitionIds: [...entry.settledTargetPartitionIds]} :
      {}),
    data: cloneOptionalObject(entry?.data),
    whereClause: cloneOptionalObject(entry?.whereClause),
  };
}

function isNoOpSplitEntry(entry) {
  if (entry?.changes === 0) {
    return true;
  }
  return Array.isArray(entry?.affectedRows) && entry.affectedRows.length === 0;
}

function groupAffectedRowsByTargetPartition(
  affectedRows,
  primaryKeyColumn,
  metadata,
) {
  const pkCols = resolvePrimaryKeyColumns(primaryKeyColumn);
  const routingMetadata = resolveRoutingMetadata(metadata, pkCols);
  const rowsByPartition = new Map();
  for (const row of affectedRows) {
    const routingKey = extractRowRoutingKey(row, pkCols);
    const targetPartitionId = resolveSplitTargetPartitionId(
      routingKey,
      routingMetadata,
    );
    const partitionRows = rowsByPartition.get(targetPartitionId) || [];
    partitionRows.push(row);
    rowsByPartition.set(targetPartitionId, partitionRows);
  }
  return rowsByPartition;
}

function shouldProjectAffectedRowsToChildren(entry, rowsByPartition) {
  if (rowsByPartition.size > 1 || entry.affectedRows.length > 1) {
    return true;
  }
  return SQL_SELECT_SUBQUERY_PATTERN.test(String(entry?.sql || ''));
}

function resolveSplitEntryTableName(entry, options = {}) {
  if (options.tableName) {
    return options.tableName;
  }
  if (entry?.tableName) {
    return entry.tableName;
  }
  return extractLexedDmlTargetTableName(entry?.sql);
}

function buildCompositeProjectedDeleteBatches(partitionRows, pkCols, tableName) {
  const tuplePredicate =
    `${PARTITION_SERVICE_SQL_FRAGMENT.OPEN_PAREN}` +
    pkCols
      .map((column) => `${column}${SPLIT_ROUTING_SQL.EQUALS_PLACEHOLDER}`)
      .join(PARTITION_SERVICE_SQL_FRAGMENT.AND) +
    `${PARTITION_SERVICE_SQL_FRAGMENT.CLOSE_PAREN}`;
  const rowLimit = Math.max(
    1,
    Math.floor(SPLIT_SNAPSHOT_MAX_BIND_VARIABLES / pkCols.length),
  );
  const batches = [];
  for (let offset = 0; offset < partitionRows.length; offset += rowLimit) {
    const proposalRows = partitionRows.slice(offset, offset + rowLimit);
    const whereClause = proposalRows
      .map(() => tuplePredicate)
      .join(SPLIT_ROUTING_SQL.OR);
    batches.push({
      sql: `${SQL.DELETE_FROM} ${tableName} ${SQL.WHERE} ${whereClause}`,
      params: proposalRows.flatMap((row) =>
        pkCols.map((column) => row[column]),
      ),
    });
  }
  return batches;
}

function buildProjectedDeleteBatches(
  partitionRows,
  primaryKeyColumn,
  tableName,
) {
  const pkCols = resolvePrimaryKeyColumns(primaryKeyColumn);
  if (pkCols.length > 1) {
    return buildCompositeProjectedDeleteBatches(partitionRows, pkCols, tableName);
  }
  const singlePkCol = pkCols[0] || primaryKeyColumn;
  const batches = [];
  for (
    let offset = 0;
    offset < partitionRows.length;
    offset += SPLIT_SNAPSHOT_MAX_BIND_VARIABLES
  ) {
    const proposalRows = partitionRows.slice(
      offset,
      offset + SPLIT_SNAPSHOT_MAX_BIND_VARIABLES,
    );
    const keys = proposalRows.map((row) => row[singlePkCol]);
    if (keys.length === 1) {
      batches.push({
        sql:
          `${SQL.DELETE_FROM} ${tableName} ` +
          `${SQL.WHERE} ${singlePkCol}${SPLIT_ROUTING_SQL.EQUALS_PLACEHOLDER}`,
        params: keys,
      });
    } else {
      const placeholders = keys
        .map(() => PARTITION_SERVICE_SQL_FRAGMENT.QUESTION_MARK)
        .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
      batches.push({
        sql:
          `${SQL.DELETE_FROM} ${tableName} ` +
          `${SQL.WHERE} ${singlePkCol} ${SQL.IN} (${placeholders})`,
        params: keys,
      });
    }
  }
  return batches;
}

function buildCompositeProjectedUpdateBatches(
  partitionRows,
  nonPkColumns,
  pkCols,
  tableName,
) {
  const setClause = nonPkColumns
    .map((column) => `${column}${SPLIT_ROUTING_SQL.EQUALS_PLACEHOLDER}`)
    .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
  const whereClause = pkCols
    .map((column) => `${column}${SPLIT_ROUTING_SQL.EQUALS_PLACEHOLDER}`)
    .join(PARTITION_SERVICE_SQL_FRAGMENT.AND);
  const sql =
    `${SQL.UPDATE} ${tableName} ${SQL.SET} ${setClause} ` +
    `${SQL.WHERE} ${whereClause}`;
  return partitionRows.map((row) => ({
    sql,
    params: [
      ...nonPkColumns.map((column) => row[column]),
      ...pkCols.map((column) => row[column]),
    ],
  }));
}

function buildProjectedUpdateBatches(
  entry,
  partitionRows,
  primaryKeyColumn,
  tableName,
) {
  const pkCols = resolvePrimaryKeyColumns(primaryKeyColumn);
  const pkColSet = new Set(pkCols);
  const columns = Object.keys(partitionRows[0] || {});
  const nonPkColumns = columns.filter((column) => !pkColSet.has(column));
  if (nonPkColumns.length === 0) {
    if (!entry?.sql) {
      throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
    }
    return [{sql: entry.sql, params: Array.isArray(entry.params) ? entry.params : []}];
  }
  if (pkCols.length > 1) {
    return buildCompositeProjectedUpdateBatches(
      partitionRows,
      nonPkColumns,
      pkCols,
      tableName,
    );
  }
  const singlePkCol = pkCols[0] || primaryKeyColumn;
  const bindsPerRow = 2 * nonPkColumns.length + 1;
  const rowLimit = Math.max(
    1,
    Math.floor(SPLIT_SNAPSHOT_MAX_BIND_VARIABLES / bindsPerRow),
  );
  const batches = [];
  for (let offset = 0; offset < partitionRows.length; offset += rowLimit) {
    const proposalRows = partitionRows.slice(offset, offset + rowLimit);
    if (proposalRows.length === 1) {
      const row = proposalRows[0];
      const setClause = nonPkColumns
        .map((column) => `${column}${SPLIT_ROUTING_SQL.EQUALS_PLACEHOLDER}`)
        .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
      batches.push({
        sql:
          `${SQL.UPDATE} ${tableName} ${SQL.SET} ${setClause} ` +
          `${SQL.WHERE} ${singlePkCol}${SPLIT_ROUTING_SQL.EQUALS_PLACEHOLDER}`,
        params: [
          ...nonPkColumns.map((column) => row[column]),
          row[singlePkCol],
        ],
      });
    } else {
      const whenClauses = proposalRows
        .map(() => SPLIT_ROUTING_SQL.WHEN_THEN_PLACEHOLDER)
        .join(SPLIT_ROUTING_SQL.SPACE);
      const setClause = nonPkColumns
        .map(
          (column) =>
            `${column} = ${SPLIT_ROUTING_SQL.CASE} ${singlePkCol} ` +
            `${whenClauses} ${SPLIT_ROUTING_SQL.END}`,
        )
        .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
      const inPlaceholders = proposalRows
        .map(() => PARTITION_SERVICE_SQL_FRAGMENT.QUESTION_MARK)
        .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
      batches.push({
        sql:
          `${SQL.UPDATE} ${tableName} ${SQL.SET} ${setClause} ` +
          `${SQL.WHERE} ${singlePkCol} ${SQL.IN} (${inPlaceholders})`,
        params: [
          ...nonPkColumns.flatMap((column) =>
            proposalRows.flatMap((row) => [row[singlePkCol], row[column]]),
          ),
          ...proposalRows.map((row) => row[singlePkCol]),
        ],
      });
    }
  }
  return batches;
}

function buildProjectedUpsertBatches(partitionRows, tableName) {
  const columns = Object.keys(partitionRows[0] || {});
  if (columns.length === 0) {
    throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
  }
  const columnList = columns.join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
  const placeholders = columns
    .map(() => PARTITION_SERVICE_SQL_FRAGMENT.QUESTION_MARK)
    .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
  const rowLimit = resolveSplitSnapshotBatchRowLimit(
    columns,
    partitionRows.length,
  );
  const batches = [];
  for (let offset = 0; offset < partitionRows.length; offset += rowLimit) {
    const proposalRows = partitionRows.slice(offset, offset + rowLimit);
    const values = proposalRows
      .map(() => `(${placeholders})`)
      .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
    batches.push({
      sql:
        `${SQL.INSERT_OR_REPLACE_INTO} ${tableName} (${columnList}) ` +
        `${SQL.VALUES} ${values}`,
      params: proposalRows.flatMap((row) =>
        columns.map((column) => row[column]),
      ),
    });
  }
  return batches;
}

function buildProjectedChildBatches(
  entry,
  partitionRows,
  primaryKeyColumn,
  tableName,
) {
  const operationType = resolveSplitOperationType(entry);
  if (operationType === PARTITION_SERVICE_OPERATION.DELETE) {
    return buildProjectedDeleteBatches(
      partitionRows,
      primaryKeyColumn,
      tableName,
    );
  }
  if (operationType === PARTITION_SERVICE_OPERATION.UPDATE) {
    return buildProjectedUpdateBatches(
      entry,
      partitionRows,
      primaryKeyColumn,
      tableName,
    );
  }
  if (
    operationType === PARTITION_SERVICE_OPERATION.INSERT ||
    operationType === PARTITION_SERVICE_OPERATION.UPSERT
  ) {
    return buildProjectedUpsertBatches(partitionRows, tableName);
  }
  throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
}

async function routeProjectedSplitChildWrites(
  entry,
  rowsByPartition,
  metadata,
  options = {},
) {
  const tableName = resolveSplitEntryTableName(entry, options);
  if (!tableName) {
    throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
  }
  const baseIdentity = extractSplitMirrorIdentity(entry);
  const settledPartitions = Array.isArray(entry?.settledTargetPartitionIds) ?
    new Set(entry.settledTargetPartitionIds) :
    new Set();

  for (const [partitionId, partitionRows] of rowsByPartition) {
    if (settledPartitions.has(partitionId)) {
      continue;
    }
    const batches = buildProjectedChildBatches(
      entry,
      partitionRows,
      metadata.primaryKeyColumn,
      tableName,
    );
    for (let index = 0; index < batches.length; index += 1) {
      assertSplitRoutingDescriptorEpoch(metadata, options);
      const chunkIdentity =
        index === 0 || !baseIdentity.entryId ?
          baseIdentity :
          {
            ...baseIdentity,
            entryId: `${baseIdentity.entryId}${SPLIT_ROUTING_SQL.COLON}${index}`,
          };
      await routeSplitMirroredWrite(
        partitionId,
        batches[index].sql,
        batches[index].params,
        {
          ...chunkIdentity,
          ...options,
        },
      );
    }
    settledPartitions.add(partitionId);
    if (entry && !Object.isFrozen(entry)) {
      entry.settledTargetPartitionIds = [...settledPartitions];
    }
  }
}

export async function replaySplitEntry(entry, metadata, options = {}) {
  assertSplitRoutingDescriptorEpoch(metadata, options);
  if (isNoOpSplitEntry(entry)) {
    return;
  }
  if (Array.isArray(entry?.affectedRows) && entry.affectedRows.length > 0) {
    const rowsByPartition = groupAffectedRowsByTargetPartition(
      entry.affectedRows,
      metadata.primaryKeyColumn,
      metadata,
    );
    if (shouldProjectAffectedRowsToChildren(entry, rowsByPartition)) {
      await routeProjectedSplitChildWrites(
        entry,
        rowsByPartition,
        metadata,
        options,
      );
      return;
    }
  }
  const routingKey = extractSplitRoutingKey(
    entry,
    metadata.primaryKeyColumn,
    {...options, metadata},
  );
  const pkCols = resolvePrimaryKeyColumns(metadata.primaryKeyColumn);
  const routingMetadata = resolveRoutingMetadata(metadata, pkCols);
  const targetPartitionId = resolveSplitTargetPartitionId(
    routingKey,
    routingMetadata,
  );
  await routeSplitMirroredWrite(
    targetPartitionId,
    entry.sql,
    entry.params || [],
    {
      ...extractSplitMirrorIdentity(entry),
      ...options,
    },
  );
}

export function assertSplitRoutingDescriptorEpoch(metadata, options = {}) {
  const descriptorEpochEvidence = options.descriptorEpochEvidence || null;
  if (!descriptorEpochEvidence) {
    // Epoch evidence must never fail OPEN on an in-flight mirror: a
    // cold-cache gap fails closed post-cutover and defers pre-cutover,
    // never silently skipping validation. Callers without transition
    // context (no mirror in flight) keep the legacy skip-validation
    // behavior — there is nothing to fence.

    if (options.evidenceGapFailsClosed === true) {
      throw new Error(PARTITION_DESCRIPTOR_EPOCH_ERROR_MSG.MISSING_EVIDENCE);
    }
    if (options.evidenceGapDefers === true) {
      const deferError = new Error(
        PARTITION_DESCRIPTOR_EPOCH_ERROR_MSG.MISSING_EVIDENCE,
      );
      deferError.deferRetry = true;
      throw deferError;
    }
    return null;
  }
  const decision = buildPartitionDescriptorEpochDecision({
    ...descriptorEpochEvidence,
    splitMetadata: metadata,
    requireRouteTargetVersion: true,
  });
  if (!isPartitionDescriptorEpochAccepted(decision)) {
    throw new Error(PARTITION_DESCRIPTOR_EPOCH_ERROR_MSG.STALE_ROUTE);
  }
  return decision;
}

export async function routeSplitMirroredWrite(
  partitionId,
  sql,
  params,
  options = {},
) {
  const queryExecutor = options.queryExecutor || null;
  if (
    !queryExecutor ||
    typeof queryExecutor.executeOnPartition !== PARTITION_SERVICE_TYPE.FUNCTION
  ) {
    throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
  }

  const executionOptions = {
    splitMirrorOrigin:
      options.splitMirrorOrigin || PARTITION_SPLIT_MIRROR_ORIGIN.SOURCE,
  };
  copyNonEmptyStringField(
    executionOptions,
    SPLIT_MIRROR_IDENTITY_FIELD.ENTRY_ID,
    options.entryId,
  );
  copyNonEmptyStringField(
    executionOptions,
    SPLIT_MIRROR_IDENTITY_FIELD.OPERATION_ID,
    options.operationId,
  );
  copyNonEmptyStringField(
    executionOptions,
    SPLIT_MIRROR_IDENTITY_FIELD.IDEMPOTENCY_KEY,
    options.idempotencyKey,
  );
  if (Number.isSafeInteger(options.snapshotTargetPartitionVersion) &&
      options.snapshotTargetPartitionVersion > 0) {
    executionOptions.snapshotTargetPartitionVersion =
      options.snapshotTargetPartitionVersion;
  }
  const result = await queryExecutor.executeOnPartition(
    partitionId,
    sql,
    params,
    false,
    true,
    false,
    executionOptions,
  );
  if (!result?.success) {
    throw attachMirroredWriteErrorMetadata(
      new Error(
        result?.error || PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED,
      ),
      result,
    );
  }
}

export async function routeSplitSnapshotBatch(
  rows,
  columns,
  metadata,
  options = {},
) {
  const pkCols = resolvePrimaryKeyColumns(metadata?.primaryKeyColumn);
  const routingMetadata = resolveRoutingMetadata(metadata, pkCols);
  const rowsByPartition = new Map();
  for (const row of rows) {
    const routingKey = pkCols.length > 1 ?
      extractRowRoutingKey(row, pkCols) :
      row?.[pkCols[0]];
    const partitionId = resolveSplitTargetPartitionId(
      routingKey,
      routingMetadata,
    );
    const partitionRows = rowsByPartition.get(partitionId) || [];
    partitionRows.push(row);
    rowsByPartition.set(partitionId, partitionRows);
  }

  const columnList = columns.join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
  const placeholders = columns
    .map(() => PARTITION_SERVICE_SQL_FRAGMENT.QUESTION_MARK)
    .join(PARTITION_SERVICE_SQL_FRAGMENT.COMMA_SPACE);
  const assertEpoch = () => {
    const descriptorEpochEvidence = options.resolveDescriptorEpochEvidence ?
      options.resolveDescriptorEpochEvidence() :
      options.descriptorEpochEvidence;
    assertSplitRoutingDescriptorEpoch(metadata, {
      ...options,
      descriptorEpochEvidence,
    });
  };
  await Promise.all([...rowsByPartition.entries()].map(
    ([partitionId, partitionRows]) => dispatchSplitPartitionSnapshotRows(
      partitionId,
      partitionRows,
      {
        columns,
        placeholders,
        columnList,
        rowLimit: resolveSplitSnapshotBatchRowLimit(columns, partitionRows.length),
        metadata,
        options,
        assertEpoch,
      },
      (targetId, sql, params, writeOpts) => routeSplitMirroredWrite(
        targetId, sql, params, {
          ...writeOpts,
          splitMirrorOrigin: PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
        },
      ),
    ),
  ));
}

export function resolveSplitSnapshotBatchRowLimit(columns, requestedRows) {
  const columnCount = Array.isArray(columns) ? columns.length : 0;
  const bindLimitedRows = columnCount > 0 ?
    Math.max(1, Math.floor(
      SPLIT_SNAPSHOT_MAX_BIND_VARIABLES / columnCount,
    )) :
    1;
  const configuredRows =
    Number.isInteger(requestedRows) && requestedRows > 0 ?
      requestedRows :
      1;
  return Math.min(configuredRows, bindLimitedRows);
}

// Split-key comparison is owned by split-key-comparator.js (F12): every
// split routing decision (mirror replay, snapshot batching, service
// wrappers) shares exactly one comparator. Never reintroduce a raw
// relational comparison at a call site — mixed-type key spaces must
// reject, never coerce.
export {
  compareSplitKey,
  resolveSplitTargetPartitionId,
} from './split-key-comparator.js';

function extractAffectedRowRoutingKey(entry, pkCols, metadata) {
  if (!Array.isArray(entry?.affectedRows) || entry.affectedRows.length === 0) {
    return void 0;
  }
  const firstKey = extractRowRoutingKey(entry.affectedRows[0], pkCols);
  if (entry.affectedRows.length > 1 && metadata) {
    const routingMetadata = resolveRoutingMetadata(metadata, pkCols);
    const firstTarget = resolveSplitTargetPartitionId(firstKey, routingMetadata);
    for (let i = 1; i < entry.affectedRows.length; i += 1) {
      const nextKey = extractRowRoutingKey(entry.affectedRows[i], pkCols);
      const nextTarget = resolveSplitTargetPartitionId(nextKey, routingMetadata);
      if (nextTarget !== firstTarget) {
        throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
      }
    }
  }
  return firstKey;
}

export function extractSplitRoutingKey(
  entry,
  primaryKeyColumn,
  options = {},
) {
  const pkCols = resolvePrimaryKeyColumns(primaryKeyColumn);
  const affectedRowKey = extractAffectedRowRoutingKey(
    entry,
    pkCols,
    options.metadata,
  );
  if (affectedRowKey !== void 0) {
    return affectedRowKey;
  }
  const whereKey = extractOptionalRecordRoutingKey(entry?.whereClause, pkCols);
  if (whereKey !== void 0) {
    return whereKey;
  }
  const dataKey = extractOptionalRecordRoutingKey(entry?.data, pkCols);
  if (dataKey !== void 0) {
    return dataKey;
  }

  const routingKey = extractRoutingKeyFromSql(
    entry,
    pkCols,
    options.tableName,
  );
  if (routingKey === null || routingKey === void 0) {
    throw new Error(PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED);
  }
  return routingKey;
}
