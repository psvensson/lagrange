/**
 * Snapshot-local watermark observation, real `-wal` shared-file byte
 * accounting (without double counting), pinned reader query/lifecycle helpers,
 * and acknowledged reader closure for retained shard read views.
 */

import fs from 'node:fs';
import {RAFT_OPERATION_OUTCOME} from '../raft/raft-operation-port-constants.js';
import {RaftRsDurableStore} from '../raft/raft-rs-durable-store.js';
import {
  CallCellValueError,
  toCellBatch,
} from '../runtime/call-cell-value-mapping.js';
import {
  CUSTODY_STATE,
  POLICY_DOMAIN,
  isIncarnationAdmissible,
} from '../storage/retained-read-view-custody.js';
import {sqliteConnectionState} from '../storage/sqlite-connection-state.js';
import {
  PAGED_CONSISTENCY_SCOPE,
  PAGED_EXECUTION_ERROR_CODE,
  buildKeysetPageQuery,
  compareKeyTuples,
  createPagedRoutingError,
  extractKeyTupleFromRow,
  validateKeysetPageCursor,
} from './call-shard-read-view-cursor.js';

const WAL_SUFFIX = '-wal';
const STAT_NO_THROW_OPTIONS = Object.freeze({throwIfNoEntry: false});
const MAX_RETAINED_PAGE_STATEMENTS = 64;
const BEGIN_DEFERRED_SQL = 'BEGIN DEFERRED';
const PIN_WAL_SNAPSHOT_SQL = 'SELECT count(*) AS c FROM sqlite_master';
const ROLLBACK_SQL = 'ROLLBACK';
const SELECT_TABLE_EXISTS_SQL =
  'SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = ?';
const SELECT_LOG_TERM_SQL =
  'SELECT term FROM _raft_rs_log WHERE group_id = ? AND log_index = ?';
const SELECT_SNAPSHOT_TERM_SQL =
  'SELECT snapshot_index, snapshot_term FROM _raft_rs_snapshot WHERE group_id = ?';
const SELECT_HARD_STATE_TERM_SQL =
  'SELECT term FROM _raft_rs_hard_state WHERE group_id = ?';
const TABLE_RAFT_RS_LOG = '_raft_rs_log';
const TABLE_RAFT_RS_SNAPSHOT = '_raft_rs_snapshot';
const TABLE_RAFT_RS_HARD_STATE = '_raft_rs_hard_state';
const DEFAULT_NATIVE_HANDLE_OVERHEAD_BYTES = 4096;
const NO_INVALIDATION_REASON = 'none';
const STAGE_AFTER_OPEN = 'after_open';
const STAGE_AFTER_PIN = 'after_pin';
const STAGE_AFTER_WATERMARK = 'after_watermark';
const CLOSE_ERR_HANDLE_STILL_OPEN = 'readerDb remained open after close';
const CLOSE_ERR_RETURNED_FALSE = 'closeReader returned false';
const CURSOR_MISSING_MSG =
  'Subsequent page reads (pageIndex > 0) require a valid pageCursor';
const DECIMAL_DIGITS = /^\d+$/u;
const ZERO_BIGINT = 0n;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const READ_VIEW_BARRIER_REASON = Object.freeze({
  INVALID_READ_BARRIER: 'INVALID_READ_BARRIER',
  STALE_READ_VIEW_BELOW_BARRIER: 'STALE_READ_VIEW_BELOW_BARRIER',
});
const INVALID_READ_BARRIER_MSG =
  'INVALID_READ_BARRIER: readBarrier must be a settled CORE_OK ReadIndex barrier for this partition';
const STALE_READ_VIEW_BELOW_BARRIER_MSG =
  'STALE_READ_VIEW_BELOW_BARRIER: pinned SQLite WAL snapshot is behind certified ReadIndex barrier';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function parseBarrierBigInt(value) {
  if (typeof value === 'bigint') return value >= ZERO_BIGINT ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string' && DECIMAL_DIGITS.test(value)) {
    return BigInt(value);
  }
  return null;
}

function parseSafeBarrierBigInt(value) {
  const parsed = parseBarrierBigInt(value);
  return parsed !== null && parsed <= MAX_SAFE_INTEGER_BIGINT ? parsed : null;
}

function barrierMatchesIdentity(readBarrier, expectedPartitionId, expectedReplicaId) {
  if (!isNonEmptyString(expectedPartitionId) ||
      readBarrier.groupId !== expectedPartitionId ||
      !isNonEmptyString(readBarrier.replicaIdentity)) {
    return false;
  }
  return !isNonEmptyString(expectedReplicaId) ||
    readBarrier.replicaIdentity === expectedReplicaId;
}

function parseValidatedBarrierPositions(readBarrier, expectedPartitionId, expectedReplicaId) {
  if (typeof readBarrier !== 'object' ||
      readBarrier.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK ||
      !barrierMatchesIdentity(readBarrier, expectedPartitionId, expectedReplicaId)) {
    return null;
  }
  const readIndex = parseSafeBarrierBigInt(readBarrier.readIndex);
  const appliedIndex = parseSafeBarrierBigInt(readBarrier.appliedIndex);
  const term = parseSafeBarrierBigInt(readBarrier.term);
  if (readIndex === null || appliedIndex === null || term === null || appliedIndex < readIndex) {
    return null;
  }
  return {readIndex: Number(readIndex), appliedIndex: Number(appliedIndex), term: Number(term)};
}

function validateReadBarrier(readBarrier, expectedPartitionId, expectedReplicaId = null) {
  if (readBarrier === undefined || readBarrier === null) return null;
  const positions = parseValidatedBarrierPositions(
    readBarrier, expectedPartitionId, expectedReplicaId);
  if (positions === null) {
    throw createPagedRoutingError(
      PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE,
      INVALID_READ_BARRIER_MSG,
      {subReason: READ_VIEW_BARRIER_REASON.INVALID_READ_BARRIER},
    );
  }
  return Object.freeze({
    ...positions,
    replicaIdentity: readBarrier.replicaIdentity,
    groupId: readBarrier.groupId,
    lifecycleIncarnation: readBarrier.lifecycleIncarnation ?? null,
    runtimeGeneration: readBarrier.runtimeGeneration ?? null,
  });
}

function assertPinnedSnapshotMeetsBarrier(snapshotMeta, readBarrier, incarnation) {
  if (readBarrier === null || readBarrier === undefined) return;
  const snapApplied = parseBarrierBigInt(snapshotMeta?.snapshotAppliedIndex);
  const snapTerm = parseBarrierBigInt(snapshotMeta?.snapshotTerm);
  const barrierIndex = parseBarrierBigInt(readBarrier.readIndex);
  const barrierTerm = parseBarrierBigInt(readBarrier.term);
  if (!isIncarnationAdmissible(incarnation) ||
      snapApplied === null || snapTerm === null ||
      barrierIndex === null || barrierTerm === null ||
      snapApplied < barrierIndex || snapTerm < barrierTerm) {
    throw createPagedRoutingError(
      PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE,
      STALE_READ_VIEW_BELOW_BARRIER_MSG,
      {subReason: READ_VIEW_BARRIER_REASON.STALE_READ_VIEW_BELOW_BARRIER},
    );
  }
}

function readWalFileSizeBytes(dbPath) {
  if (typeof dbPath !== 'string' || dbPath.length === 0) {
    return 0;
  }
  const stat = fs.statSync(`${dbPath}${WAL_SUFFIX}`, STAT_NO_THROW_OPTIONS);
  return stat ? stat.size : 0;
}

function tableExistsInDb(connState, tableName) {
  return connState.statement(SELECT_TABLE_EXISTS_SQL).get(tableName) !== undefined;
}

function readLogTerm(connState, partitionId, snapshotAppliedIndex) {
  if (snapshotAppliedIndex === null || !tableExistsInDb(connState, TABLE_RAFT_RS_LOG)) {
    return null;
  }
  const row = connState
    .statement(SELECT_LOG_TERM_SQL)
    .get(partitionId, BigInt(snapshotAppliedIndex));
  return row && row.term !== undefined && row.term !== null ?
    String(row.term) :
    null;
}

function readSnapshotRowTerm(connState, partitionId, snapshotAppliedIndex) {
  if (snapshotAppliedIndex === null || !tableExistsInDb(connState, TABLE_RAFT_RS_SNAPSHOT)) {
    return null;
  }
  const row = connState.statement(SELECT_SNAPSHOT_TERM_SQL).get(partitionId);
  return row && String(row.snapshot_index) === String(snapshotAppliedIndex) ?
    String(row.snapshot_term) :
    null;
}

function readHardTerm(connState, partitionId) {
  if (!tableExistsInDb(connState, TABLE_RAFT_RS_HARD_STATE)) {
    return null;
  }
  const row = connState.statement(SELECT_HARD_STATE_TERM_SQL).get(partitionId);
  return row && row.term !== undefined && row.term !== null ?
    String(row.term) :
    null;
}

function readPinnedSnapshotTerm(connState, partitionId, snapshotAppliedIndex) {
  if (typeof partitionId !== 'string' || partitionId.length === 0) {
    return null;
  }
  return readLogTerm(connState, partitionId, snapshotAppliedIndex) ??
    readSnapshotRowTerm(connState, partitionId, snapshotAppliedIndex) ??
    readHardTerm(connState, partitionId);
}

function readPinnedSnapshotMetadata(readerDb, partitionId) {
  const connState = sqliteConnectionState(readerDb);
  const schemaVersion = connState.schemaVersion();
  const snapshotAppliedIndex = typeof partitionId === 'string' && partitionId.length > 0 ?
    RaftRsDurableStore.readAppliedIndexIn(readerDb, partitionId) :
    null;
  const snapshotTerm = readPinnedSnapshotTerm(
    connState,
    partitionId,
    snapshotAppliedIndex,
  );
  return Object.freeze({
    schemaVersion: Number.isInteger(schemaVersion) ? schemaVersion : null,
    snapshotAppliedIndex,
    snapshotTerm,
  });
}

function collectViewsByDbPath(activeViews, unclosedViews) {
  const fileViewsByPath = new Map();
  let totalNativeHandleBytes = 0;
  let totalSnapshotBufferBytes = 0;

  for (const collection of [activeViews, unclosedViews]) {
    for (const view of collection.values()) {
      if (view.dbPath) {
        totalNativeHandleBytes += view.nativeHandleBytes;
        let list = fileViewsByPath.get(view.dbPath);
        if (!list) {
          list = [];
          fileViewsByPath.set(view.dbPath, list);
        }
        list.push(view);
      } else {
        totalSnapshotBufferBytes += view.snapshotBufferBytes;
      }
    }
  }
  return {fileViewsByPath, totalNativeHandleBytes, totalSnapshotBufferBytes};
}

function recomputeRetainedByteTotals(
  activeViews, unclosedViews, observedWalBytesByDbPath = null,
) {
  const {
    fileViewsByPath,
    totalNativeHandleBytes,
    totalSnapshotBufferBytes,
  } = collectViewsByDbPath(activeViews, unclosedViews);

  let totalObservedWalBytes = 0;
  const walBytesByDbPath = new Map();

  for (const [dbPath, views] of fileViewsByPath.entries()) {
    const walBytes = observedWalBytesByDbPath && observedWalBytesByDbPath.has(dbPath) ?
      observedWalBytesByDbPath.get(dbPath) :
      readWalFileSizeBytes(dbPath);
    walBytesByDbPath.set(dbPath, walBytes);
    totalObservedWalBytes += walBytes;
    const share = Math.floor(walBytes / views.length);
    const remainder = walBytes - share * views.length;
    for (let idx = 0; idx < views.length; idx += 1) {
      const attributed = share + (idx === 0 ? remainder : 0);
      views[idx].attributedWalBytes = attributed;
      views[idx].pinnedBytes = attributed + views[idx].nativeHandleBytes;
    }
  }

  return {
    totalNativeHandleBytes,
    totalObservedWalBytes,
    totalPinnedBytes:
      totalObservedWalBytes + totalNativeHandleBytes + totalSnapshotBufferBytes,
    totalSnapshotBufferBytes,
    walBytesByDbPath,
  };
}

function rollbackReaderTransaction(readerDb) {
  sqliteConnectionState(readerDb).statement(ROLLBACK_SQL).run();
}

function runCloseSteps(readerDb, view, customCloseReader) {
  if (typeof customCloseReader === 'function') {
    const outcome = customCloseReader(readerDb, view);
    const ok = typeof outcome === 'object' && outcome !== null ?
      Boolean(outcome.closed) :
      Boolean(outcome);
    if (!ok) {
      return new Error(CLOSE_ERR_RETURNED_FALSE);
    }
    return readerDb.open === true ? new Error(CLOSE_ERR_HANDLE_STILL_OPEN) : null;
  }
  if (readerDb.open) {
    if (readerDb.inTransaction) {
      rollbackReaderTransaction(readerDb);
    }
    readerDb.close();
  }
  return readerDb.open === true ? new Error(CLOSE_ERR_HANDLE_STILL_OPEN) : null;
}

function closeReaderHandle(readerDb, view, customCloseReader) {
  if (!readerDb) {
    return {closed: true, error: null};
  }
  let closeError = null;
  try {
    closeError = runCloseSteps(readerDb, view, customCloseReader);
  } catch (error) {
    closeError = error;
  }
  return closeError ?
    {closed: false, error: closeError} :
    {closed: true, error: null};
}

function openPinnedWalReader({
  acquireReader, incarnation, onOpenedReader, options, partitionId,
  readBarrier = null,
}) {
  const dbPath = incarnation.dbPath;
  const readerDb = acquireReader(incarnation);
  onOpenedReader(readerDb);
  options.onSnapshotStage?.(STAGE_AFTER_OPEN, {dbPath, partitionId, readerDb});
  const connState = sqliteConnectionState(readerDb);
  connState.statement(BEGIN_DEFERRED_SQL).run();
  connState.statement(PIN_WAL_SNAPSHOT_SQL).get();
  options.onSnapshotStage?.(STAGE_AFTER_PIN, {dbPath, partitionId, readerDb});
  const snapshotMeta = readPinnedSnapshotMetadata(readerDb, partitionId);
  options.onSnapshotStage?.(STAGE_AFTER_WATERMARK, {
    dbPath,
    partitionId,
    readerDb,
    snapshotMeta,
  });
  assertPinnedSnapshotMeetsBarrier(snapshotMeta, readBarrier, incarnation);
  return {readerDb, snapshotMeta};
}

function queryRowsFromRetainedView(
  view, statement, keyColumns, boundParameters, lastKeyTuple, pageRowBound,
) {
  const query = buildKeysetPageQuery({
    boundParameters, keyColumns, lastKeyTuple, pageRowBound, statement,
  });
  if (view.readerDb) {
    const connState = sqliteConnectionState(view.readerDb);
    const rows = connState
      .boundedStatement(query.sql, MAX_RETAINED_PAGE_STATEMENTS)
      .all(...query.parameters);
    let hasMore = false;
    if (rows.length === pageRowBound) {
      const lastRowTuple = extractKeyTupleFromRow(
        rows[rows.length - 1], query.keyColumns);
      const peekQuery = buildKeysetPageQuery({
        boundParameters,
        keyColumns: query.keyColumns,
        lastKeyTuple: lastRowTuple,
        pageRowBound: 1,
        statement,
      });
      const peekRows = connState
        .boundedStatement(peekQuery.sql, MAX_RETAINED_PAGE_STATEMENTS)
        .all(...peekQuery.parameters);
      hasMore = peekRows.length > 0;
    }
    return {hasMore, keyColumns: query.keyColumns, rows};
  }
  const filtered = lastKeyTuple === null ?
    view.snapshotRows :
    view.snapshotRows.filter((row) =>
      compareKeyTuples(
        extractKeyTupleFromRow(row, query.keyColumns), lastKeyTuple) > 0);
  const rows = filtered.slice(0, pageRowBound);
  return {hasMore: filtered.length > pageRowBound, keyColumns: query.keyColumns, rows};
}

function resolvePrevTuple(pageCursor, pageIndex, resolvedKeys, readViewId) {
  if (pageCursor !== null && pageCursor !== undefined) {
    validateKeysetPageCursor(pageCursor, {
      keyColumns: resolvedKeys, readViewId,
    });
    return pageCursor.lastKeyTuple;
  }
  if (pageIndex > 0) {
    throw createPagedRoutingError(
      PAGED_EXECUTION_ERROR_CODE.CURSOR_INVALID,
      CURSOR_MISSING_MSG,
    );
  }
  return null;
}

function toPagedCellBatch(rows, pageRowBound) {
  try {
    return toCellBatch(rows, pageRowBound);
  } catch (err) {
    if (err instanceof CallCellValueError) {
      throw createPagedRoutingError(
        PAGED_EXECUTION_ERROR_CODE.PAGE_BUDGET_EXCEEDED,
        err.message,
        {cause: err},
      );
    }
    throw err;
  }
}

function buildViewRecord({
  attemptId, bindingVersionId, certifiedReadBarrier = null, createdAtMs,
  deadlineMs, hostNodeId, incarnation, invocationId, keyColumns,
  nativeHandleBytes, partitionId, partitionService, partitionVersion,
  readViewId, readerDb, snapshotBufferBytes, snapshotMeta, snapshotRows,
}) {
  return {
    attemptId,
    attributedWalBytes: 0,
    bindingVersionId,
    certifiedReadBarrier,
    checkpointGeneration: incarnation.checkpointGeneration,
    closeAttempts: 0,
    consistencyScope: PAGED_CONSISTENCY_SCOPE,
    createdAtMs,
    custodyState: CUSTODY_STATE.ACTIVE,
    dbPath: incarnation.dbPath,
    deadlineMs,
    fenced: false,
    hostNodeId,
    incarnation,
    invalidated: false,
    invalidationReason: NO_INVALIDATION_REASON,
    invocationId,
    keyColumns,
    lastCloseError: NO_INVALIDATION_REASON,
    lastReadAtMs: createdAtMs,
    nativeHandleBytes,
    partitionId,
    partitionServiceRef: partitionService,
    partitionVersion,
    pinnedBytes: nativeHandleBytes + snapshotBufferBytes,
    policyDomain: POLICY_DOMAIN.QUERY_READ_VIEW,
    readViewId,
    readerDb,
    released: false,
    schemaVersion: snapshotMeta?.schemaVersion ?? null,
    snapshotAppliedIndex: snapshotMeta?.snapshotAppliedIndex ?? null,
    snapshotBufferBytes,
    snapshotRows,
    snapshotTerm: snapshotMeta?.snapshotTerm ?? null,
    storageIncarnationId: incarnation.storageIncarnationId,
  };
}

function applyOpenedSnapshotToView(viewRecord, opened) {
  viewRecord.nativeHandleBytes = opened.nativeHandleBytes;
  viewRecord.readerDb = opened.readerDb;
  viewRecord.snapshotBufferBytes = opened.snapshotBufferBytes;
  viewRecord.snapshotRows = opened.snapshotRows;
  viewRecord.schemaVersion = opened.snapshotMeta?.schemaVersion ?? null;
  viewRecord.snapshotAppliedIndex =
    opened.snapshotMeta?.snapshotAppliedIndex ?? null;
  viewRecord.snapshotTerm = opened.snapshotMeta?.snapshotTerm ?? null;
  viewRecord.pinnedBytes =
    opened.nativeHandleBytes + opened.snapshotBufferBytes;
}

export {
  DEFAULT_NATIVE_HANDLE_OVERHEAD_BYTES,
  NO_INVALIDATION_REASON,
  READ_VIEW_BARRIER_REASON,
  applyOpenedSnapshotToView,
  buildViewRecord,
  closeReaderHandle,
  openPinnedWalReader,
  queryRowsFromRetainedView,
  readPinnedSnapshotMetadata,
  readWalFileSizeBytes,
  recomputeRetainedByteTotals,
  resolvePrevTuple,
  rollbackReaderTransaction,
  toPagedCellBatch,
  validateReadBarrier,
};
