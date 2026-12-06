/**
 * Partition-boundary routing-key column and primary-key check for routed writes.
 *
 * A coordinator plans writes against its local `tables` projection and attaches
 * the declared routing key columns it used (no extra metadata RPCs). At the
 * partition leader boundary, the partition verifies using SQLite's canonical
 * ASCII-only identifier equality (`sameSqliteIdentifier`) that those columns
 * still exist in the partition's physical SQLite schema (O(1) memoized by
 * `PRAGMA schema_version` via `readTableFootprintMetadata`) and match any
 * locally cached `tables` projection.
 *
 * Scope boundary: column-name and PK-list comparison detects dropped/renamed
 * routing columns and altered PK column lists, and surfaces explicit typed
 * unavailability when routing expectations or physical table metadata are
 * unavailable. It is NOT a complete schema-generation fence (type/default/
 * constraint edits or drop-and-recreate with identical column names require an
 * authoritative catalog schema-generation token).
 */
import {QUERY_ERROR_CODE} from '../query/query-constants.js';
import {sameSqliteIdentifier} from '../query/sqlite-identifier.js';
import {
  resolveDeclaredPrimaryKeyColumns,
  resolveDeclaredTableSchema,
} from './partition-boundary-representation.js';
import {readTableFootprintMetadata} from './partition-participant-transaction-store.js';

const EXPECTED_ROUTING_KEY_COLUMNS_FIELD = 'expectedRoutingKeyColumns';
const EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD = 'expectedRoutingKeyMatchesPk';
const EXPECTED_ROUTING_KEY_UNAVAILABLE_FIELD = 'expectedRoutingKeyUnavailableReason';

const ROUTING_KEY_FENCE_ERROR_MSG = Object.freeze({
  STALE:
    'Partition write rejected: stale routing key columns (routing key or PK column list changed); ' +
    'refresh table metadata and retry',
  UNAVAILABLE:
    'Partition write rejected: routing-key column validation unavailable; ' +
    'refresh table metadata and retry',
});

const ROUTING_KEY_FENCE_LOG_MSG = Object.freeze({
  STALE: 'Rejected write with stale routing key columns at partition authority',
  UNAVAILABLE: 'Rejected write because routing-key column validation metadata was unavailable',
});

const ROUTING_KEY_FENCE_REASON = Object.freeze({
  PHYSICAL_COLUMN_ABSENT: 'routing_key_column_absent_in_physical_schema',
  PHYSICAL_PK_CHANGED: 'physical_primary_key_columns_changed',
  LOCAL_CATALOG_CHANGED: 'local_catalog_routing_key_columns_changed',
  EXPECTATION_UNAVAILABLE: 'routing_key_expectation_unavailable',
  EXPECTATION_INVALID: 'routing_key_expectation_invalid',
  PHYSICAL_METADATA_UNAVAILABLE: 'physical_table_metadata_unavailable',
});

function normalizeColumnList(columns) {
  if (!Array.isArray(columns) || columns.length === 0) return null;
  const normalized = [];
  for (const col of columns) {
    if (typeof col !== 'string' || col.trim().length === 0) return null;
    normalized.push(col.trim());
  }
  return normalized;
}

function sameSqliteColumnList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (!sameSqliteIdentifier(left[i], right[i])) return false;
  }
  return true;
}

function hasSqliteColumn(columns, target) {
  return columns.some((col) => sameSqliteIdentifier(col, target));
}

function extractPrimaryKeyColumnNames(columns) {
  if (!Array.isArray(columns)) return null;
  const pkCols = columns
    .filter((col) => col && col.primaryKey && typeof col.name === 'string')
    .map((col) => col.name);
  return pkCols.length > 0 ? normalizeColumnList(pkCols) : null;
}

function parseSchemaPrimaryKeyColumns(tableInfo) {
  const schema = resolveDeclaredTableSchema(tableInfo);
  if (!schema || typeof schema !== 'object') return null;
  if (Array.isArray(schema.primaryKey) && schema.primaryKey.length > 0) {
    return normalizeColumnList(schema.primaryKey);
  }
  return extractPrimaryKeyColumnNames(schema.columns);
}

/**
 * Derive zero-extra-RPC routing-key column expectations from an already-loaded
 * `tables` row for a routed write. When a `tables` row is supplied without
 * extractable routing key columns, explicitly marks expectation unavailability
 * so the partition boundary refuses rather than silently skipping validation.
 * @param {Object|null} tableInfo
 * @return {Object}
 */
function resolveRoutingKeyFenceExpectation(tableInfo) {
  if (!tableInfo || typeof tableInfo !== 'object') return {};
  const routingCols = normalizeColumnList(resolveDeclaredPrimaryKeyColumns(tableInfo));
  if (!routingCols) {
    return {
      [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: null,
      [EXPECTED_ROUTING_KEY_UNAVAILABLE_FIELD]: ROUTING_KEY_FENCE_REASON.EXPECTATION_UNAVAILABLE,
    };
  }
  const schemaPkCols = parseSchemaPrimaryKeyColumns(tableInfo);
  const matchesPk = schemaPkCols === null ?
    true :
    sameSqliteColumnList(routingCols, schemaPkCols);
  return {
    [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: routingCols,
    [EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD]: matchesPk,
  };
}

function resolveLocalCatalogRoutingColumns(service, tablesTableName) {
  const row =
    service?.systemTableCache?.get?.(tablesTableName, service?.tableId) ||
    service?.systemTableCache?.get?.(tablesTableName, service?.tableName) ||
    null;
  if (!row) return null;
  return normalizeColumnList(resolveDeclaredPrimaryKeyColumns(row));
}

function buildStaleRoutingKeyRefusal(service, expectedCols, localCols, reason) {
  service?.logger?.warn?.(ROUTING_KEY_FENCE_LOG_MSG.STALE, {
    partitionId: service?.partitionId ?? null,
    tableName: service?.tableName ?? null,
    expectedRoutingKeyColumns: expectedCols,
    localRoutingKeyColumns: localCols,
    reason,
  });
  return {
    success: false,
    error: ROUTING_KEY_FENCE_ERROR_MSG.STALE,
    errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
    staleRoutingKeyColumns: true,
    reason,
    expectedRoutingKeyColumns: expectedCols,
    localRoutingKeyColumns: localCols,
    partitionId: service?.partitionId ?? null,
  };
}

function buildUnavailableRoutingKeyRefusal(service, expectedCols, reason) {
  service?.logger?.warn?.(ROUTING_KEY_FENCE_LOG_MSG.UNAVAILABLE, {
    partitionId: service?.partitionId ?? null,
    tableName: service?.tableName ?? null,
    expectedRoutingKeyColumns: expectedCols,
    reason,
  });
  return {
    success: false,
    error: ROUTING_KEY_FENCE_ERROR_MSG.UNAVAILABLE,
    errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
    routingKeyFenceUnavailable: true,
    retryable: true,
    reason,
    expectedRoutingKeyColumns: expectedCols,
    partitionId: service?.partitionId ?? null,
  };
}

function validatePhysicalSchemaRoutingKey(service, expectedCols, matchesPk) {
  const meta = readTableFootprintMetadata(service?.db, service?.tableName);
  const physicalAllCols = meta.declaredAllCols ?? meta.allCols;
  const physicalPkCols = meta.declaredPkCols ?? meta.pkCols;
  if (!Array.isArray(physicalAllCols) || physicalAllCols.length === 0) {
    return buildUnavailableRoutingKeyRefusal(
      service, expectedCols, ROUTING_KEY_FENCE_REASON.PHYSICAL_METADATA_UNAVAILABLE);
  }
  const missingPhysicalCol = expectedCols.some((col) => !hasSqliteColumn(physicalAllCols, col));
  if (missingPhysicalCol) {
    return buildStaleRoutingKeyRefusal(
      service, expectedCols, [...physicalPkCols], ROUTING_KEY_FENCE_REASON.PHYSICAL_COLUMN_ABSENT);
  }
  if (matchesPk && physicalPkCols.length > 0 &&
      !sameSqliteColumnList(physicalPkCols, expectedCols)) {
    return buildStaleRoutingKeyRefusal(
      service, expectedCols, [...physicalPkCols], ROUTING_KEY_FENCE_REASON.PHYSICAL_PK_CHANGED);
  }
  return null;
}

function hasExplicitRoutingKeyField(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return (Object.hasOwn(payload, EXPECTED_ROUTING_KEY_COLUMNS_FIELD) &&
      payload[EXPECTED_ROUTING_KEY_COLUMNS_FIELD] !== undefined) ||
    (Object.hasOwn(payload, EXPECTED_ROUTING_KEY_UNAVAILABLE_FIELD) &&
      payload[EXPECTED_ROUTING_KEY_UNAVAILABLE_FIELD] !== undefined);
}

/**
 * Validate expected routing-key columns at the partition leader boundary using
 * SQLite's canonical ASCII-only identifier equality. Refuses explicitly when
 * supplied expectations are malformed/unavailable, when physical SQLite table
 * metadata cannot be read, or when the routing-key/PK column list disagrees
 * with the partition's physical schema or local `tables` projection.
 * @param {Object} service
 * @param {Object} payload
 * @param {string} tablesTableName
 * @return {Object|null}
 */
function validateRoutingKeyFenceOnPartition(service, payload, tablesTableName) {
  if (!hasExplicitRoutingKeyField(payload)) return null;
  const unavailableReason = payload[EXPECTED_ROUTING_KEY_UNAVAILABLE_FIELD];
  if (typeof unavailableReason === 'string' && unavailableReason.length > 0) {
    return buildUnavailableRoutingKeyRefusal(service, null, unavailableReason);
  }
  const expectedCols = normalizeColumnList(payload[EXPECTED_ROUTING_KEY_COLUMNS_FIELD]);
  if (!expectedCols) {
    return buildUnavailableRoutingKeyRefusal(
      service, null, ROUTING_KEY_FENCE_REASON.EXPECTATION_INVALID);
  }
  const matchesPk = payload[EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD] === true;

  const physicalRefusal = validatePhysicalSchemaRoutingKey(service, expectedCols, matchesPk);
  if (physicalRefusal) return physicalRefusal;

  const localCatalogCols = resolveLocalCatalogRoutingColumns(service, tablesTableName);
  if (localCatalogCols && !sameSqliteColumnList(localCatalogCols, expectedCols)) {
    return buildStaleRoutingKeyRefusal(
      service, expectedCols, localCatalogCols, ROUTING_KEY_FENCE_REASON.LOCAL_CATALOG_CHANGED);
  }

  return null;
}

export {
  EXPECTED_ROUTING_KEY_COLUMNS_FIELD,
  EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD,
  EXPECTED_ROUTING_KEY_UNAVAILABLE_FIELD,
  ROUTING_KEY_FENCE_REASON,
  resolveRoutingKeyFenceExpectation,
  validateRoutingKeyFenceOnPartition,
};
