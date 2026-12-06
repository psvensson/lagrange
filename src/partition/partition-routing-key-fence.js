/**
 * Partition-boundary routing-key generation fence for writes.
 *
 * A coordinator plans writes against its local `tables` projection and attaches
 * the normalized routing key columns it used (no extra metadata RPCs). At the
 * partition leader boundary, the partition verifies that those columns still
 * match the partition's physical SQLite schema (O(1) memoized by SQLite
 * `PRAGMA schema_version` via `readTableFootprintMetadata`) and any locally
 * cached `tables` projection. A mismatch refuses pre-execution with
 * `STALE_PARTITION_EPOCH` so the caller refreshes authoritative metadata and
 * re-routes without writing to the wrong partition.
 */
import {QUERY_ERROR_CODE} from '../query/query-constants.js';
import {
  resolveDeclaredPrimaryKeyColumns,
  resolveDeclaredTableSchema,
} from './partition-boundary-representation.js';
import {readTableFootprintMetadata} from './partition-participant-transaction-store.js';

const EXPECTED_ROUTING_KEY_COLUMNS_FIELD = 'expectedRoutingKeyColumns';
const EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD = 'expectedRoutingKeyMatchesPk';
const STALE_ROUTING_KEY_ERROR_MSG =
  'Partition write rejected: stale routing key columns (schema changed); ' +
  'refresh table metadata and retry';
const STALE_ROUTING_KEY_LOG_MSG =
  'Rejected write with stale routing key columns at partition authority';
const STALE_ROUTING_KEY_REASON = Object.freeze({
  PHYSICAL_COLUMN_ABSENT: 'routing_key_column_absent_in_physical_schema',
  PHYSICAL_PK_CHANGED: 'physical_primary_key_columns_changed',
  LOCAL_CATALOG_CHANGED: 'local_catalog_routing_key_columns_changed',
});

function normalizeColumnList(columns) {
  if (!Array.isArray(columns) || columns.length === 0) return null;
  const normalized = [];
  for (const col of columns) {
    if (typeof col !== 'string' || col.trim().length === 0) return null;
    normalized.push(col.trim().toLowerCase());
  }
  return normalized;
}

function sameColumnList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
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
 * Derive zero-extra-RPC routing-key fence fields from an already-loaded
 * `tables` row for a routed write.
 * @param {Object|null} tableInfo
 * @return {Object}
 */
function resolveRoutingKeyFenceExpectation(tableInfo) {
  if (!tableInfo || typeof tableInfo !== 'object') return {};
  const routingCols = normalizeColumnList(resolveDeclaredPrimaryKeyColumns(tableInfo));
  if (!routingCols) return {};
  const schemaPkCols = parseSchemaPrimaryKeyColumns(tableInfo);
  const matchesPk = schemaPkCols === null ? true : sameColumnList(routingCols, schemaPkCols);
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
  service?.logger?.warn?.(STALE_ROUTING_KEY_LOG_MSG, {
    partitionId: service?.partitionId ?? null,
    tableName: service?.tableName ?? null,
    expectedRoutingKeyColumns: expectedCols,
    localRoutingKeyColumns: localCols,
    reason,
  });
  return {
    success: false,
    error: STALE_ROUTING_KEY_ERROR_MSG,
    errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
    staleRoutingKeyColumns: true,
    expectedRoutingKeyColumns: expectedCols,
    localRoutingKeyColumns: localCols,
    partitionId: service?.partitionId ?? null,
  };
}

function validatePhysicalSchemaRoutingKey(service, expectedCols, matchesPk) {
  const meta = readTableFootprintMetadata(service?.db, service?.tableName);
  if (meta.allCols.length === 0) return null;
  const missingPhysicalCol = expectedCols.some((col) => !meta.allCols.includes(col));
  if (missingPhysicalCol) {
    return buildStaleRoutingKeyRefusal(
      service, expectedCols, [...meta.pkCols], STALE_ROUTING_KEY_REASON.PHYSICAL_COLUMN_ABSENT);
  }
  if (matchesPk && meta.pkCols.length > 0 && !sameColumnList(meta.pkCols, expectedCols)) {
    return buildStaleRoutingKeyRefusal(
      service, expectedCols, [...meta.pkCols], STALE_ROUTING_KEY_REASON.PHYSICAL_PK_CHANGED);
  }
  return null;
}

/**
 * Validate expected routing-key columns at the partition leader boundary.
 * Uses O(1) SQLite `schema_version`-memoized table metadata plus the local
 * `tables` cache projection when present; returns null when valid or a typed
 * pre-execution `STALE_PARTITION_EPOCH` refusal when stale.
 * @param {Object} service
 * @param {Object} payload
 * @param {string} tablesTableName
 * @return {Object|null}
 */
function validateRoutingKeyFenceOnPartition(service, payload, tablesTableName) {
  const expectedCols = normalizeColumnList(payload?.[EXPECTED_ROUTING_KEY_COLUMNS_FIELD]);
  if (!expectedCols) return null;
  const matchesPk = payload?.[EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD] === true;

  const physicalRefusal = validatePhysicalSchemaRoutingKey(service, expectedCols, matchesPk);
  if (physicalRefusal) return physicalRefusal;

  const localCatalogCols = resolveLocalCatalogRoutingColumns(service, tablesTableName);
  if (localCatalogCols && !sameColumnList(localCatalogCols, expectedCols)) {
    return buildStaleRoutingKeyRefusal(
      service, expectedCols, localCatalogCols, STALE_ROUTING_KEY_REASON.LOCAL_CATALOG_CHANGED);
  }

  return null;
}

export {
  EXPECTED_ROUTING_KEY_COLUMNS_FIELD,
  EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD,
  resolveRoutingKeyFenceExpectation,
  validateRoutingKeyFenceOnPartition,
};
