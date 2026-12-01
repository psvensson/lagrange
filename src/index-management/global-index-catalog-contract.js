/**
 * Global Secondary Index catalog contract and lifecycle state machine.
 * Owns GSI catalog schema representation, state transition invariants,
 * read/write visibility gates, and Release 0.3 non-unique boundary enforcement.
 *
 * Requirements: Stage C1 (RM-0.3-qs-non-unique-gsi).
 */

import {QUERY_ERROR_CODE} from '../query/query-constants.js';
import {
  GLOBAL_INDEX_ERROR_CODE,
  GLOBAL_INDEX_ERROR_MSG,
  GLOBAL_INDEX_SQL_STATE,
  GLOBAL_INDEX_STATE,
  INDEX_TYPE,
} from './index-constants.js';

const LOCAL_STR_COMMA = ',';
const LOCAL_STR_STRING = 'string';
const EXPECTED_ACTIVE_GLOBAL_INDEX_SIGNATURE_FIELD =
  'expectedActiveGlobalIndexSignature';
const STALE_INDEX_CATALOG_ERROR_MSG =
  'Write rejected: routed active global index catalog signature is stale ' +
  'against the locally authoritative catalog';
const INDEX_CATALOG_CACHE_UNAVAILABLE_MSG =
  'Write rejected: local index catalog cache is unavailable to validate ' +
  'active global index signature';
const DDL_CAPTURE_TABLE_INDEX = 3;
const DDL_CAPTURE_COLUMNS_INDEX = 4;
const TRANSIENT_GSI_ERROR_CODES = new Set([
  GLOBAL_INDEX_ERROR_CODE.PARTICIPANT_UNAVAILABLE,
  GLOBAL_INDEX_ERROR_CODE.PARTITIONS_UNAVAILABLE,
  QUERY_ERROR_CODE.TIMEOUT,
  QUERY_ERROR_CODE.PROVISIONING_UNAVAILABLE,
  'AUTHORITY_UNAVAILABLE',
  'FORMATION_NOT_LATCHED',
  'NOT_LEADER',
  'STALE_LEADER',
  'ECONNREFUSED',
  'UNAVAILABLE',
]);

export {
  GLOBAL_INDEX_ERROR_MSG,
  GLOBAL_INDEX_SQL_STATE,
  GLOBAL_INDEX_STATE,
};

// State transition graph for global index lifecycle
const VALID_TRANSITIONS = Object.freeze({
  [GLOBAL_INDEX_STATE.CREATING]: Object.freeze([
    GLOBAL_INDEX_STATE.WRITE_ONLY,
    GLOBAL_INDEX_STATE.DROPPING,
    GLOBAL_INDEX_STATE.FAILED,
  ]),
  [GLOBAL_INDEX_STATE.WRITE_ONLY]: Object.freeze([
    GLOBAL_INDEX_STATE.BACKFILLING,
    GLOBAL_INDEX_STATE.DROPPING,
    GLOBAL_INDEX_STATE.FAILED,
  ]),
  [GLOBAL_INDEX_STATE.BACKFILLING]: Object.freeze([
    GLOBAL_INDEX_STATE.READ_WRITE,
    GLOBAL_INDEX_STATE.DROPPING,
    GLOBAL_INDEX_STATE.FAILED,
  ]),
  [GLOBAL_INDEX_STATE.READ_WRITE]: Object.freeze([
    GLOBAL_INDEX_STATE.DROPPING,
    GLOBAL_INDEX_STATE.FAILED,
  ]),
  [GLOBAL_INDEX_STATE.DROPPING]: Object.freeze([
    GLOBAL_INDEX_STATE.FAILED,
  ]),
  [GLOBAL_INDEX_STATE.FAILED]: Object.freeze([
    GLOBAL_INDEX_STATE.DROPPING,
  ]),
});

/**
 * Check whether a state transition is permitted by the GSI lifecycle machine.
 * @param {string} fromState - Current state.
 * @param {string} toState - Proposed next state.
 * @return {boolean} True if allowed.
 */
export function isValidGlobalIndexStateTransition(fromState, toState) {
  if (fromState === toState) {
    return true;
  }
  const allowed = VALID_TRANSITIONS[fromState];
  return Boolean(allowed && allowed.includes(toState));
}

/**
 * Assert that a state transition is permitted, throwing a typed error if not.
 * @param {string} fromState - Current state.
 * @param {string} toState - Proposed next state.
 * @throws {Error} If transition is invalid.
 */
export function assertValidGlobalIndexStateTransition(fromState, toState) {
  if (!isValidGlobalIndexStateTransition(fromState, toState)) {
    throw new Error(
      `${GLOBAL_INDEX_ERROR_MSG.INVALID_STATE_TRANSITION}${fromState} -> ${toState}`,
    );
  }
}

/**
 * Check whether an index in the given state must be synchronously maintained on write.
 * True for WRITE_ONLY, BACKFILLING, and READ_WRITE.
 * @param {string} state - Index state.
 * @return {boolean} True if writes should maintain this index.
 */
export function maintainsOnWrite(state) {
  return (
    state === GLOBAL_INDEX_STATE.WRITE_ONLY ||
    state === GLOBAL_INDEX_STATE.BACKFILLING ||
    state === GLOBAL_INDEX_STATE.READ_WRITE
  );
}

/**
 * Check whether an index in the given state is readable by the query planner.
 * True ONLY for READ_WRITE.
 * @param {string} state - Index state.
 * @return {boolean} True if planner can select this index.
 */
export function isReadableByPlanner(state) {
  return state === GLOBAL_INDEX_STATE.READ_WRITE;
}

/**
 * Assert that a global index definition is supported under Release 0.3.
 * Specifically enforces RM-0.3-qs-non-unique-gsi: cross-partition unique
 * indexes fail closed with 0A000 / UNSUPPORTED_SQL_FEATURE.
 * @param {Object} definition
 * @param {boolean} [definition.isUnique=false]
 * @param {boolean} [definition.isGlobal=true]
 * @param {string[]} [definition.columnNames=[]]
 * @param {string|string[]} [definition.basePartitionKey]
 */
export function assertSupportedGlobalIndexDefinition(definition = {}) {
  const isGlobal = definition.isGlobal !== false;
  const isUnique = Boolean(definition.isUnique);

  if (isGlobal && isUnique) {
    const error = new Error(
      GLOBAL_INDEX_ERROR_MSG.CROSS_PARTITION_UNIQUE_DEFERRED,
    );
    error.code = QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE;
    error.sqlState = GLOBAL_INDEX_SQL_STATE.FEATURE_NOT_SUPPORTED;
    throw error;
  }
}

export function parseGlobalIndexDdl(ddl) {
  const match = String(ddl).match(
    /CREATE\s+(UNIQUE\s+)?GLOBAL\s+INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([^\s]+)\s+ON\s+([^\s(]+)\s*\(([^)]+)\)/i,
  );
  if (!match) {
    throw new Error(`Invalid CREATE GLOBAL INDEX DDL statement: ${ddl}`);
  }
  const isUnique = Boolean(match[1]);
  const ifNotExists = /CREATE\s+(?:UNIQUE\s+)?GLOBAL\s+INDEX\s+IF\s+NOT\s+EXISTS\b/i.test(ddl);
  const indexName = match[2].trim().replace(/^[`"']|[`"']$/g, '');
  const tableName = match[DDL_CAPTURE_TABLE_INDEX].trim().replace(/^[`"']|[`"']$/g, '');
  const columnNames = match[DDL_CAPTURE_COLUMNS_INDEX].split(LOCAL_STR_COMMA).map((c) => {
    return c.trim().replace(/^[`"']|[`"']$/g, '');
  });

  return {
    indexName,
    tableName,
    columnNames,
    isGlobal: true,
    isUnique,
    ifNotExists,
  };
}

function validateGlobalIndexRecordOptions(options) {
  if (!options?.tableName) {
    throw new Error(GLOBAL_INDEX_ERROR_MSG.TABLE_NAME_REQUIRED);
  }
  if (!options?.indexName) {
    throw new Error(GLOBAL_INDEX_ERROR_MSG.INDEX_NAME_REQUIRED);
  }
  if (!Array.isArray(options.columnNames) || options.columnNames.length === 0) {
    throw new Error(GLOBAL_INDEX_ERROR_MSG.COLUMN_NAMES_REQUIRED);
  }
}

/**
 * Create a new normalized GSI catalog record.
 * @param {Object} options
 * @return {Object} Catalog row object.
 */
export function createGlobalIndexRecord(options = {}) {
  validateGlobalIndexRecordOptions(options);

  const isGlobal = options.isGlobal !== undefined ? options.isGlobal : 1;
  const isUnique = options.isUnique !== undefined ? options.isUnique : 0;
  const createdAt = options.createdAt || Date.now();
  const updatedAt = options.updatedAt || createdAt;

  assertSupportedGlobalIndexDefinition({
    isGlobal: Boolean(isGlobal),
    isUnique: Boolean(isUnique),
    columnNames: options.columnNames,
  });

  return {
    index_id: options.indexId,
    table_id: options.tableId || options.tableName,
    table_name: options.tableName,
    index_name: options.indexName,
    column_names: JSON.stringify(options.columnNames),
    index_type: options.indexType || INDEX_TYPE.BTREE,
    is_global: isGlobal ? 1 : 0,
    is_unique: isUnique ? 1 : 0,
    state: options.state || GLOBAL_INDEX_STATE.CREATING,
    backfill_cursor_partition_id: null,
    backfill_cursor_pk: null,
    backfill_total_rows: 0,
    error_message: null,
    created_at: createdAt,
    updated_at: updatedAt,
  };
}

function parseColumnNames(rawColumnNames) {
  if (Array.isArray(rawColumnNames)) {
    return rawColumnNames;
  }
  if (typeof rawColumnNames === 'string') {
    try {
      return JSON.parse(rawColumnNames);
    } catch (_err) {
      return rawColumnNames.split(LOCAL_STR_COMMA).map((c) => c.trim());
    }
  }
  return [];
}

function resolveBackfillTotalRows(row) {
  if (row.backfill_total_rows !== undefined) {
    return Number(row.backfill_total_rows);
  }
  if (row.backfillTotalRows !== undefined) {
    return Number(row.backfillTotalRows);
  }
  return 0;
}

function extractIdentifiers(row) {
  return {
    indexId: row.index_id || row.indexId,
    tableId: row.table_id || row.tableId,
    tableName: row.table_name || row.tableName,
    indexName: row.index_name || row.indexName,
  };
}

function extractTimestampsAndErrors(row) {
  return {
    errorMessage: row.error_message || row.errorMessage || null,
    createdAt: row.created_at || row.createdAt,
    updatedAt: row.updated_at || row.updatedAt,
  };
}

function extractBackfillCursors(row) {
  return {
    backfillCursorPartitionId:
      row.backfill_cursor_partition_id || row.backfillCursorPartitionId || null,
    backfillCursorPk:
      row.backfill_cursor_pk || row.backfillCursorPk || null,
    backfillTotalRows: resolveBackfillTotalRows(row),
  };
}

/**
 * Normalize an index catalog row into a structured object.
 * @param {Object} row - Raw row from indices table.
 * @return {Object} Normalized metadata object.
 */
export function normalizeGlobalIndexRecord(row) {
  if (!row) {
    return null;
  }

  return {
    ...extractIdentifiers(row),
    columnNames: parseColumnNames(row.column_names),
    indexType: row.index_type || row.indexType || INDEX_TYPE.BTREE,
    isGlobal: row.is_global !== undefined ? Boolean(row.is_global) : true,
    isUnique: Boolean(row.is_unique),
    state: row.state || GLOBAL_INDEX_STATE.CREATING,
    ...extractBackfillCursors(row),
    ...extractTimestampsAndErrors(row),
  };
}

/**
 * Resolve final outcome object after a backfill run or interruption.
 * @param {Object} context
 * @return {Object}
 */
export function resolveBackfillOutcome(context) {
  const {isCurrent, isInterrupted, indexId, indexName, currentGen, result} = context;
  if (!isCurrent) {
    return {indexId, indexName, generation: currentGen, fenced: true};
  }
  if (isInterrupted) {
    return {
      indexId,
      indexName,
      generation: currentGen,
      state: GLOBAL_INDEX_STATE.BACKFILLING,
      interrupted: true,
      ...result,
    };
  }
  return {
    indexId,
    indexName,
    generation: currentGen,
    state: GLOBAL_INDEX_STATE.READ_WRITE,
    completed: true,
  };
}

/**
 * Find an existing catalog entry in the coordinator map by name or indexId.
 * @param {Map} catalog
 * @param {Object} update
 * @return {Object|null}
 */
export function findCatalogTarget(catalog, update) {
  let targetName = null;
  if (update.indexName !== undefined) {
    targetName = update.indexName;
  } else if (update.index_name !== undefined) {
    targetName = update.index_name;
  }
  if (targetName && catalog.has(targetName)) {
    return catalog.get(targetName);
  }
  if (!update.indexId) {
    return null;
  }
  for (const rec of catalog.values()) {
    const recId = rec.index_id !== undefined ? rec.index_id : rec.indexId;
    if (recId === update.indexId) {
      return rec;
    }
  }
  return null;
}

/**
 * Check whether an index already exists in the catalog, honoring ifNotExists.
 * @param {Map} catalog
 * @param {Object} def
 * @param {Object} options
 * @return {boolean}
 */
/**
 * Resolve primary key columns and column types for global index creation.
 * @param {Object} def
 * @param {Object} options
 * @param {Object|null} schemaInfo
 * @return {{basePrimaryKeyColumns: string[], columnTypes: Object}}
 */
export function resolveGlobalCreateSchemaContext(def, options, schemaInfo) {
  let basePrimaryKeyColumns = [];
  if (def.basePrimaryKeyColumns) {
    basePrimaryKeyColumns = def.basePrimaryKeyColumns;
  } else if (options.basePrimaryKeyColumns) {
    basePrimaryKeyColumns = options.basePrimaryKeyColumns;
  } else if (schemaInfo?.basePrimaryKeyColumns?.length > 0) {
    basePrimaryKeyColumns = schemaInfo.basePrimaryKeyColumns;
  }
  let columnTypes = {};
  if (options.columnTypes !== undefined) {
    columnTypes = options.columnTypes;
  } else if (schemaInfo?.columnTypes !== undefined) {
    columnTypes = schemaInfo.columnTypes;
  }
  return {basePrimaryKeyColumns, columnTypes};
}

function resolveDefinitionUniqueFlag(def) {
  return typeof def.isUnique === 'boolean' ? def.isUnique : Boolean(def.unique);
}

/**
 * Compare two normalized global index definitions for structural equivalence.
 * @param {Object|null} leftDef
 * @param {Object|null} rightDef
 * @return {boolean} True when both define the same table, columns, and uniqueness.
 */
export function areGlobalIndexDefinitionsEqual(leftDef, rightDef) {
  if (!leftDef || !rightDef) return false;
  const sameTable = (leftDef.tableName || '') === (rightDef.tableName || '');
  const leftCols = Array.isArray(leftDef.columnNames) ? leftDef.columnNames : [];
  const rightCols = Array.isArray(rightDef.columnNames) ? rightDef.columnNames : [];
  const sameCols = leftCols.length === rightCols.length &&
    leftCols.every((col, idx) => col === rightCols[idx]);
  return sameTable && sameCols &&
    resolveDefinitionUniqueFlag(leftDef) === resolveDefinitionUniqueFlag(rightDef);
}

export function isSameGlobalIndexDefinition(existing, def) {
  if (!existing || !def) return false;
  const norm = normalizeGlobalIndexRecord(existing);
  const sameTable = (norm.tableName || '') === (def.tableName || '');
  const defCols = Array.isArray(def.columnNames) ? def.columnNames : [];
  const sameCols = norm.columnNames.length === defCols.length &&
    norm.columnNames.every((col, idx) => col === defCols[idx]);
  return sameTable && sameCols && Boolean(norm.isUnique) === resolveDefinitionUniqueFlag(def);
}

export function isTransientGlobalIndexError(err) {
  if (!err) return false;
  const code = String(err.code || err.errorCode || '').toUpperCase();
  const failureCode = String(err.failureCode || '').toUpperCase();
  return TRANSIENT_GSI_ERROR_CODES.has(code) || TRANSIENT_GSI_ERROR_CODES.has(failureCode);
}

export function checkIndexExistence(catalog, def, options) {
  const indexName = def.indexName;
  if (catalog.has(indexName)) {
    if (def.ifNotExists) return true;
    if (options.ifNotExists) return true;
    throw new Error(`Index '${indexName}' already exists`);
  }
  return false;
}

function recordMatchesTargetTable(record, tableId, tableName) {
  if (tableId && (record.tableId === tableId || record.tableName === tableId)) {
    return true;
  }
  if (tableName && (record.tableId === tableName || record.tableName === tableName)) {
    return true;
  }
  return false;
}

function activeGlobalIndexIdForRow(row, tableId, tableName) {
  if (!row || row.isGlobal === false) {
    return null;
  }
  const record = normalizeGlobalIndexRecord(row);
  if (!record?.isGlobal || !maintainsOnWrite(record.state)) {
    return null;
  }
  if (!recordMatchesTargetTable(record, tableId, tableName)) {
    return null;
  }
  const indexId = record.indexId;
  return typeof indexId === LOCAL_STR_STRING && indexId.length > 0 ? indexId : null;
}

/**
 * Compute the deterministic canonical active global index signature for one
 * table over TABLES.INDICES rows (or normalized global index records): the
 * sorted comma-joined list of index_id values with is_global truthy and
 * maintainsOnWrite(state), or '' when none exist.
 * @param {Array<Object>} indexRows
 * @param {string|null} tableId
 * @param {string|null} [tableName=null]
 * @return {string}
 */
export function computeActiveGlobalIndexSignature(indexRows, tableId, tableName = null) {
  if (!Array.isArray(indexRows) || indexRows.length === 0) {
    return '';
  }
  const ids = new Set();
  for (const row of indexRows) {
    const indexId = activeGlobalIndexIdForRow(row, tableId, tableName);
    if (indexId !== null) {
      ids.add(indexId);
    }
  }
  return ids.size === 0 ? '' : Array.from(ids).sort().join(LOCAL_STR_COMMA);
}

function matchesMemoizedSignature(memo, cache, version, service) {
  return version !== null &&
    Boolean(memo) &&
    memo.cache === cache &&
    memo.version === version &&
    memo.tableId === service.tableId &&
    memo.tableName === service.tableName;
}

function resolveMemoizedPartitionIndexSignature(service, indicesTableName) {
  const cache = service?.systemTableCache;
  if (!cache?.getAll) {
    return {available: false, signature: null};
  }
  const version = cache.getTableMutationVersion?.(indicesTableName) ?? null;
  const memo = service._activeGlobalIndexSignatureMemo;
  if (matchesMemoizedSignature(memo, cache, version, service)) {
    return {available: true, signature: memo.signature};
  }
  const signature = computeActiveGlobalIndexSignature(
    cache.getAll(indicesTableName),
    service.tableId,
    service.tableName,
  );
  if (version !== null) {
    service._activeGlobalIndexSignatureMemo = {
      cache,
      version,
      tableId: service.tableId,
      tableName: service.tableName,
      signature,
    };
  }
  return {available: true, signature};
}

function buildStaleIndexCatalogRefusal(service, error) {
  return {
    success: false,
    error,
    errorCode: QUERY_ERROR_CODE.STALE_INDEX_CATALOG,
    partitionId: service.partitionId,
  };
}

/**
 * Validate a routed write's expectedActiveGlobalIndexSignature against the
 * partition leader's local TABLES.INDICES cache (O(1) memoized by table
 * mutation version). Fails closed when the cache is unavailable or mismatched.
 * @param {Object} service - Leader PartitionService instance.
 * @param {*} expectedSignature - Payload signature expectation.
 * @param {string} indicesTableName - TABLES.INDICES constant.
 * @return {Object|null} Typed refusal envelope or null when valid/absent.
 */
export function validateActiveGlobalIndexSignatureOnPartition(
  service,
  expectedSignature,
  indicesTableName,
) {
  if (typeof expectedSignature !== LOCAL_STR_STRING) {
    return null;
  }
  const observed = resolveMemoizedPartitionIndexSignature(service, indicesTableName);
  if (!observed.available) {
    return buildStaleIndexCatalogRefusal(service, INDEX_CATALOG_CACHE_UNAVAILABLE_MSG);
  }
  return observed.signature === expectedSignature ?
    null :
    buildStaleIndexCatalogRefusal(service, STALE_INDEX_CATALOG_ERROR_MSG);
}

export {EXPECTED_ACTIVE_GLOBAL_INDEX_SIGNATURE_FIELD};
