/**
 * A partition replica's periodic size-accounting cadence.
 *
 * Small and self-contained on purpose: it is one timer, armed on the
 * replica's own clock and cleared on the same one, and it is the only thing
 * in the replica that schedules for size accounting. Keeping it beside the
 * CDC stream it used to live in made that file carry a concern it never
 * needed to.
 *
 * @module partition/partition-service-size-cadence
 */

import {performance} from 'node:perf_hooks';
import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';

const {
  CONTROL_PLANE_PARTITION_IDS,
  PARTITION_SERVICE_DB,
  PARTITION_SERVICE_DEFAULT,
  PARTITION_SERVICE_LITERAL,
  PARTITION_SERVICE_LOG_MSG,
  fs,
} = PARTITION_SERVICE_SHARED;

function calculateOnDiskPartitionSize(replica) {
  if (
    typeof replica.dbPath !== 'string' ||
    replica.dbPath.length === 0 ||
    replica.dbPath === PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH
  ) {
    return 0;
  }
  let totalSizeBytes = 0;
  for (const candidatePath of [replica.dbPath, `${replica.dbPath}-wal`]) {
    try {
      totalSizeBytes += fs.statSync(candidatePath).size;
    } catch (error) {
      if (error?.code !== PARTITION_SERVICE_LITERAL.ENOENT) {
        throw error;
      }
    }
  }
  return totalSizeBytes;
}

/**
 * Measure live partition storage bytes using SQLite pragmas and on-disk
 * DB + WAL footprint for file-backed user partitions.
 * @param {Object} replica - The PartitionService.
 * @return {number} Live size in bytes.
 */
function measurePartitionLiveSizeBytes(replica) {
  const pageCount = replica.db.pragma(PARTITION_SERVICE_DB.PRAGMA_PAGE_COUNT, {
    simple: true,
  });
  const pageSize = replica.db.pragma(PARTITION_SERVICE_DB.PRAGMA_PAGE_SIZE, {
    simple: true,
  });
  const pragmaSizeBytes = pageCount * pageSize;
  if (
    replica.dbPath === PARTITION_SERVICE_DEFAULT.MEMORY_DB_PATH ||
    CONTROL_PLANE_PARTITION_IDS.has(replica.partitionId)
  ) {
    return pragmaSizeBytes;
  }
  return Math.max(pragmaSizeBytes, calculateOnDiskPartitionSize(replica));
}

const PRAGMA_FREELIST_COUNT = 'freelist_count';
const USER_TABLE_OBJECTS_SQL =
  'SELECT name FROM sqlite_master WHERE ' +
  '(type = \'table\' AND name = ? COLLATE NOCASE) OR ' +
  '(type = \'index\' AND tbl_name = ? COLLATE NOCASE)';
// Exact-name equality enables SQLite's `dbstat VIRTUAL TABLE INDEX 0x2` (only
// walks the named object's B-tree) and LIMIT caps scanned pages strictly so
// large tables never incur full B-tree scans.
const BOUNDED_OBJECT_BTREE_BYTES_SQL =
  'SELECT COUNT(*) AS pages, COALESCE(SUM(pgsize), 0) AS bytes ' +
  'FROM (SELECT pgsize FROM dbstat WHERE name = ? LIMIT ?)';
const SMALL_TABLE_PROBE_MAX_PAGES = 512;
const SMALL_TABLE_PROBE_LIMIT_BYTES = 2 * 1024 * 1024;
const LOGICAL_SIZE_ADAPTIVE_THRESHOLD_MS = 20;
const LOGICAL_SIZE_DUTY_CYCLE_MULTIPLIER = 50;
const LOGICAL_SIZE_MAX_COOLDOWN_MS = 30_000;

function isLogicalDataSizeEligible(replica) {
  return Boolean(
    replica?.db &&
    replica.db.open !== false &&
    replica.isSystemTable !== true &&
    !CONTROL_PLANE_PARTITION_IDS.has(replica.partitionId) &&
    typeof replica.tableName === 'string' &&
    replica.tableName.length > 0,
  );
}

function readCommittedWriteCount(replica) {
  const raw = replica?.writeTraffic?.getSnapshot?.()?.committedWrites;
  return Number.isFinite(raw) && raw >= 0 ? raw : null;
}

function readAllocatedDatabaseBytes(db) {
  const pageCount = db.pragma(PARTITION_SERVICE_DB.PRAGMA_PAGE_COUNT, {
    simple: true,
  });
  const freelistCount = db.pragma(PRAGMA_FREELIST_COUNT, {
    simple: true,
  });
  const pageSize = db.pragma(PARTITION_SERVICE_DB.PRAGMA_PAGE_SIZE, {
    simple: true,
  });
  const allocatedPages = Math.max(0, Number(pageCount) - Number(freelistCount));
  const bytes = allocatedPages * Number(pageSize);
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
}

function prepareLogicalSizeStatements(replica) {
  const retained = replica.logicalDataSizePreparedQuery;
  if (retained && retained.db === replica.db) {
    return retained;
  }
  const statements = {
    db: replica.db,
    listObjects: replica.db.prepare(USER_TABLE_OBJECTS_SQL),
    boundedBtreeBytes: replica.db.prepare(BOUNDED_OBJECT_BTREE_BYTES_SQL),
  };
  replica.logicalDataSizePreparedQuery = statements;
  return statements;
}

function clearLogicalDataSizeHandles(replica) {
  replica.logicalDataSizePreparedQuery = null;
  replica.logicalDataSizeMeasurement = null;
}

function canReuseLogicalDataSizeMeasurement(
  measurement,
  nowMs,
  writeCount,
  physicalSizeBytes,
) {
  if (!measurement) {
    return false;
  }
  if (
    writeCount !== null &&
    writeCount > 0 &&
    measurement.writeCount === writeCount &&
    physicalSizeBytes !== null &&
    measurement.physicalSizeBytes === physicalSizeBytes
  ) {
    return true;
  }
  if (measurement.durationMs < LOGICAL_SIZE_ADAPTIVE_THRESHOLD_MS) {
    return false;
  }
  const cooldownMs = Math.min(
    LOGICAL_SIZE_MAX_COOLDOWN_MS,
    Math.round(measurement.durationMs * LOGICAL_SIZE_DUTY_CYCLE_MULTIPLIER),
  );
  return nowMs - measurement.measuredAtMs < cooldownMs;
}

function readRetainedSplitDataSize(replica) {
  return Number.isFinite(replica.splitDataSizeBytes) ?
    replica.splitDataSizeBytes :
    0;
}

function probeSmallTableBtreeBytes(replica) {
  const {listObjects, boundedBtreeBytes} = prepareLogicalSizeStatements(replica);
  const objects = listObjects.all(replica.tableName, replica.tableName);
  let totalPages = 0;
  let totalBytes = 0;
  for (const {name} of objects) {
    const remainingBudget = SMALL_TABLE_PROBE_MAX_PAGES - totalPages;
    if (remainingBudget <= 0) {
      return {exceededSmallLimit: true, bytes: totalBytes};
    }
    const row = boundedBtreeBytes.get(name, remainingBudget);
    const pages = Number(row?.pages ?? 0);
    const bytes = Number(row?.bytes ?? 0);
    totalPages += Number.isFinite(pages) && pages > 0 ? pages : 0;
    totalBytes += Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (totalPages >= SMALL_TABLE_PROBE_MAX_PAGES) {
      return {exceededSmallLimit: true, bytes: totalBytes};
    }
  }
  return {exceededSmallLimit: false, bytes: totalBytes};
}

function queryLogicalDataSizeMeasurement(
  replica,
  nowMs,
  writeCount,
  physicalSizeBytes,
) {
  const startedMs = performance.now();
  const allocatedBytes = readAllocatedDatabaseBytes(replica.db);
  const prior = replica.logicalDataSizeMeasurement;
  let bytes;
  let useHeaderPragmas;
  if (prior?.useHeaderPragmas === true &&
      allocatedBytes >= SMALL_TABLE_PROBE_LIMIT_BYTES) {
    bytes = allocatedBytes;
    useHeaderPragmas = true;
  } else {
    const probe = probeSmallTableBtreeBytes(replica);
    if (probe.exceededSmallLimit) {
      bytes = allocatedBytes;
      useHeaderPragmas = true;
    } else {
      bytes = probe.bytes;
      useHeaderPragmas = false;
    }
  }
  const durationMs = Math.max(0, performance.now() - startedMs);
  replica.logicalDataSizeMeasurement = {
    bytes,
    measuredAtMs: nowMs,
    durationMs,
    writeCount,
    physicalSizeBytes,
    useHeaderPragmas,
  };
  return bytes;
}

/**
 * Measure persistent user-table and user-index storage bytes for partition
 * split/merge sizing in O(1) via SQLite header pragmas
 * `(page_count - freelist_count) * page_size` once a table exceeds the small
 * dimension-table ceiling (2 MiB / 512 pages). Below that ceiling, a strictly
 * page-bounded indexed lookup isolates small dimension tables from internal
 * WAL/Raft/CDC churn without ever scanning large B-trees.
 * @param {Object} replica - The PartitionService.
 * @param {Object} [options={}] - Measurement options ({force, physicalSizeBytes}).
 * @return {number} Persistent logical table storage size in bytes.
 */
function measurePartitionLogicalDataSizeBytes(replica, options = {}) {
  if (!isLogicalDataSizeEligible(replica)) {
    return 0;
  }
  const forced = options.force === true;
  if (!forced && replica.raft && replica.isLeader !== true) {
    replica.logicalDataSizeMeasurement = null;
    return readRetainedSplitDataSize(replica);
  }
  const nowMs = replica.timeSource?.now?.() ?? Date.now();
  const writeCount = readCommittedWriteCount(replica);
  const physicalSizeBytes = Number.isFinite(options.physicalSizeBytes) ?
    options.physicalSizeBytes :
    null;
  if (
    !forced &&
    canReuseLogicalDataSizeMeasurement(
      replica.logicalDataSizeMeasurement,
      nowMs,
      writeCount,
      physicalSizeBytes,
    )
  ) {
    return replica.logicalDataSizeMeasurement.bytes;
  }
  return queryLogicalDataSizeMeasurement(
    replica,
    nowMs,
    writeCount,
    physicalSizeBytes,
  );
}

/**
 * Notify the split/merge manager when a leader persists increased user-table
 * size_bytes so post-load and post-split child growth evaluates promptly.
 * @param {Object} replica - The PartitionService.
 * @return {void}
 */
function notifySplitEvaluationOnSizeGrowth(replica) {
  const splitManager =
    replica.sqlQueryEngine?.partitionSplitMergeManager || null;
  if (
    !replica.isLeader ||
    replica.isSystemTable === true ||
    CONTROL_PLANE_PARTITION_IDS.has(replica.partitionId) ||
    !splitManager?.requestEvaluation
  ) {
    return;
  }
  splitManager.requestEvaluation({
    reasonCode: PARTITION_SERVICE_LITERAL.SIZE_GROWTH,
    tableName: replica.tableName,
    partitionId: replica.partitionId,
    partitionIds: [replica.partitionId],
  });
}

/**
 * Arm the replica's size-update cadence, unless one is armed or the replica
 * is already shut down.
 * @param {Object} replica - The PartitionService.
 * @return {void}
 */
function startPartitionSizeCadence(replica) {
  if (replica.sizeUpdateTimer) {
    return;
  }
  if (replica.isShutdown) {
    replica.logger.debug(
      PARTITION_SERVICE_LOG_MSG.TIMER_SKIPPED_AFTER_SHUTDOWN,
      {
        partitionId: replica.partitionId,
        timer: PARTITION_SERVICE_LITERAL.SIZEUPDATETIMER,
      },
    );
    return;
  }
  // This replica's own cadence, on this replica's clock.
  replica.sizeUpdateTimer = replica.timeSource.setInterval(async () => {
    const sinceLastUpdateMs =
      replica.timeSource.now() - replica.lastSizeUpdate;
    if (sinceLastUpdateMs >= replica.sizeUpdateIntervalMs) {
      await replica.updatePartitionSize();
    }
  }, replica.sizeUpdateIntervalMs);
  // unref keeps a HOST timer from holding the event loop open; a handle from
  // a non-host time source has no event loop to release.
  replica.sizeUpdateTimer.unref?.();
}

/**
 * Arm one trailing size-update timer when a write burst finishes inside the
 * debounce window, ensuring post-burst size_bytes persists promptly without
 * waiting for the periodic cadence.
 * @param {Object} replica - The PartitionService.
 * @param {number} delayMs - Remaining debounce delay in ms.
 * @return {void}
 */
function scheduleTrailingPartitionSizeUpdate(replica, delayMs) {
  if (replica.isShutdown || replica.trailingSizeUpdateTimer) {
    return;
  }
  const boundedDelayMs = Math.max(1, Math.ceil(delayMs));
  replica.trailingSizeUpdateTimer = replica.timeSource.setTimeout(async () => {
    replica.trailingSizeUpdateTimer = null;
    if (replica.isShutdown || replica.sizeUpdatePending) {
      return;
    }
    replica.sizeUpdatePending = true;
    try {
      await replica.updatePartitionSize();
    } finally {
      replica.sizeUpdatePending = false;
    }
  }, boundedDelayMs);
  replica.trailingSizeUpdateTimer.unref?.();
}

/**
 * Clear any pending trailing size-update timer.
 * @param {Object} replica - The PartitionService.
 * @return {void}
 */
function clearTrailingPartitionSizeUpdate(replica) {
  if (!replica.trailingSizeUpdateTimer) {
    return;
  }
  replica.timeSource.clearTimeout(replica.trailingSizeUpdateTimer);
  replica.trailingSizeUpdateTimer = null;
}

/**
 * Disarm it.
 * @param {Object} replica - The PartitionService.
 * @return {void}
 */
function stopPartitionSizeCadence(replica) {
  clearTrailingPartitionSizeUpdate(replica);
  if (!replica.sizeUpdateTimer) {
    return;
  }
  replica.timeSource.clearInterval(replica.sizeUpdateTimer);
  replica.sizeUpdateTimer = null;
}

export {
  clearLogicalDataSizeHandles,
  clearTrailingPartitionSizeUpdate,
  measurePartitionLiveSizeBytes,
  measurePartitionLogicalDataSizeBytes,
  notifySplitEvaluationOnSizeGrowth,
  scheduleTrailingPartitionSizeUpdate,
  startPartitionSizeCadence,
  stopPartitionSizeCadence,
};
