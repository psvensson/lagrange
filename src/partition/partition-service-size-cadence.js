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

const USER_TABLE_BTREE_BYTES_SQL =
  'SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat ' +
  'WHERE name = ? COLLATE NOCASE OR name IN (' +
  'SELECT name FROM sqlite_master WHERE type = \'index\' ' +
  'AND tbl_name = ? COLLATE NOCASE)';

/**
 * Measure persistent user-table and user-index B-tree bytes for partition
 * split/merge sizing. Excludes transient WAL files and internal partition
 * bookkeeping tables (raft_log, cdc_events, operation outcomes) so transient
 * WAL bursts never trigger spurious splits.
 * @param {Object} replica - The PartitionService.
 * @return {number} Persistent logical table B-tree size in bytes.
 */
function measurePartitionLogicalDataSizeBytes(replica) {
  if (
    !replica?.db ||
    replica.isSystemTable === true ||
    CONTROL_PLANE_PARTITION_IDS.has(replica.partitionId) ||
    typeof replica.tableName !== 'string' ||
    replica.tableName.length === 0
  ) {
    return 0;
  }
  const row = replica.db
    .prepare(USER_TABLE_BTREE_BYTES_SQL)
    .get(replica.tableName, replica.tableName);
  const bytes = Number(row?.bytes);
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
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
  clearTrailingPartitionSizeUpdate,
  measurePartitionLiveSizeBytes,
  measurePartitionLogicalDataSizeBytes,
  notifySplitEvaluationOnSizeGrowth,
  scheduleTrailingPartitionSizeUpdate,
  startPartitionSizeCadence,
  stopPartitionSizeCadence,
};
