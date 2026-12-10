/**
 * Authoritative absent-row eviction helpers for SQLQueryEngine metadata refresh.
 *
 * Keeps SystemTableCache aligned with authoritative catalog snapshots across
 * partition splits and source dissolution (both incomplete and complete) while
 * preserving Raft-index absence fencing via the read authority witness.
 */
import {SERVICE_TYPE, TABLES} from '../constants/index.js';
import {
  isSystemTablePartition,
} from '../bootstrap/system-partition-classification.js';
import {resolveSystemCacheRowKey} from '../cache/system-cache-key-descriptor.js';
import {
  evictAuthoritativeAbsentSystemTableRowsFromCache,
} from '../control-plane/control-plane-system-table-gateway.js';

const LOCAL_STR_OBJECT = 'object';

function readCachedRows(store, systemTable) {
  return store?.getAll?.(systemTable) || [];
}

function evictStoreRow(store, gateway, systemTable, row, options = {}) {
  if (!store || !row || typeof row !== LOCAL_STR_OBJECT) return false;
  return Boolean(
    evictAuthoritativeAbsentSystemTableRowsFromCache(
      gateway,
      store,
      systemTable,
      [row],
      options,
    ),
  );
}

function evictMatchingStoreRows(store, gateway, systemTable, predicate, options = {}) {
  let evicted = false;
  for (const row of readCachedRows(store, systemTable)) {
    if (predicate(row) && evictStoreRow(store, gateway, systemTable, row, options)) {
      evicted = true;
    }
  }
  return evicted;
}

function collectAuthoritativeKeys(systemTable, result) {
  const keys = new Set();
  if (!Array.isArray(result?.rows)) return keys;
  for (const row of result.rows) {
    const key = resolveSystemCacheRowKey(systemTable, row);
    if (key !== null && key !== undefined && key !== '') keys.add(key);
  }
  return keys;
}

function partitionRowBelongsToTable(row, tableName) {
  return row?.table_name === tableName || row?.table_id === tableName;
}

function collectAuthoritativePartitionIds(partitionResult, partitionResultValid, targetSet) {
  if (!partitionResultValid || !Array.isArray(partitionResult?.rows)) return;
  for (const row of partitionResult.rows) {
    if (row?.partition_id) targetSet.add(row.partition_id);
  }
}

function classifyCachedPartitionIds(store, tableName, partitionResult, partitionResultValid) {
  const tablePartitionIds = new Set();
  const otherTablePartitionIds = new Set();
  for (const row of readCachedRows(store, TABLES.PARTITIONS)) {
    const pid = row?.partition_id;
    if (!pid) continue;
    if (partitionRowBelongsToTable(row, tableName)) {
      tablePartitionIds.add(pid);
    } else if (row.table_name || row.table_id) {
      otherTablePartitionIds.add(pid);
    }
  }
  collectAuthoritativePartitionIds(partitionResult, partitionResultValid, tablePartitionIds);
  return {tablePartitionIds, otherTablePartitionIds};
}

function evictAbsentPartitionRows({
  store, gateway, tableName, hasTableRow, tableResult, partitionResult,
  partitionResultValid, authorityOptionsFor, observedAtMs,
}) {
  if (!hasTableRow) {
    const tableEvicted = evictMatchingStoreRows(
      store, gateway, TABLES.TABLES,
      (r) => partitionRowBelongsToTable(r, tableName),
      authorityOptionsFor(observedAtMs, tableResult),
    );
    const partsEvicted = partitionResultValid ?
      evictMatchingStoreRows(
        store, gateway, TABLES.PARTITIONS,
        (r) => partitionRowBelongsToTable(r, tableName),
        authorityOptionsFor(observedAtMs, partitionResult),
      ) :
      false;
    return tableEvicted || partsEvicted;
  }
  if (!partitionResultValid) return false;
  const authoritativePartitionKeys = collectAuthoritativeKeys(
    TABLES.PARTITIONS, partitionResult,
  );
  return evictMatchingStoreRows(
    store, gateway, TABLES.PARTITIONS,
    (r) => partitionRowBelongsToTable(r, tableName) &&
      !authoritativePartitionKeys.has(resolveSystemCacheRowKey(TABLES.PARTITIONS, r)),
    authorityOptionsFor(observedAtMs, partitionResult),
  );
}

function evictAbsentServiceRows({
  store, gateway, serviceResult, serviceResultValid,
  tablePartitionIds, otherTablePartitionIds, authorityOptionsFor, observedAtMs,
}) {
  if (!serviceResultValid) return false;
  const authoritativeServiceKeys = collectAuthoritativeKeys(
    TABLES.SERVICES, serviceResult,
  );
  const serviceOptions = authorityOptionsFor(observedAtMs, serviceResult);
  return evictMatchingStoreRows(
    store, gateway, TABLES.SERVICES,
    (row) => {
      if (row?.service_type !== SERVICE_TYPE.PARTITION) return false;
      const pid = row?.partition_id;
      if (!pid || isSystemTablePartition({partitionId: pid})) return false;
      const key = resolveSystemCacheRowKey(TABLES.SERVICES, row);
      if (authoritativeServiceKeys.has(key)) return false;
      return tablePartitionIds.has(pid) || !otherTablePartitionIds.has(pid);
    },
    serviceOptions,
  );
}

/**
 * Evict absent table, partition, and partition-service rows from cache based
 * on a valid authoritative catalog read batch.
 * @param {Object} params
 * @return {boolean} True when at least one stale row was evicted.
 */
function evictAbsentCatalogRowsFromBatch({
  store, gateway, tableName, results, observedAtMs,
  isInvalidCatalogReadResult, authorityOptionsFor,
}) {
  if (!Array.isArray(results) || !store) return false;
  const [tableResult, partitionResult, serviceResult] = results;
  if (isInvalidCatalogReadResult(tableResult, TABLES.TABLES, tableName)) return false;
  const partitionResultValid =
    !isInvalidCatalogReadResult(partitionResult, TABLES.PARTITIONS, tableName);
  const serviceResultValid =
    !isInvalidCatalogReadResult(serviceResult, TABLES.SERVICES, null);
  const {tablePartitionIds, otherTablePartitionIds} = classifyCachedPartitionIds(
    store, tableName, partitionResult, partitionResultValid,
  );
  const hasTableRow = Array.isArray(tableResult?.rows) && tableResult.rows.length > 0;
  const partitionEvicted = evictAbsentPartitionRows({
    store, gateway, tableName, hasTableRow, tableResult, partitionResult,
    partitionResultValid, authorityOptionsFor, observedAtMs,
  });
  const serviceEvicted = evictAbsentServiceRows({
    store, gateway, serviceResult, serviceResultValid,
    tablePartitionIds, otherTablePartitionIds, authorityOptionsFor, observedAtMs,
  });
  return partitionEvicted || serviceEvicted;
}

export {evictAbsentCatalogRowsFromBatch};
