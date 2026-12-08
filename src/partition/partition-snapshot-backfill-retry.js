/**
 * Single owner for split/merge snapshot backfill batch sizing, deterministic
 * idempotent entryId construction, and bounded retries on server-typed
 * transient write outcomes (e.g. partition_write_outcome_unknown,
 * ROUTER_MESSAGE_TIMEOUT, NOT_LEADER, backpressure).
 */

const SNAPSHOT_BATCH_MAX_BYTES = 512 * 1024;
const SNAPSHOT_BATCH_MAX_ATTEMPTS = 8;
const SNAPSHOT_BATCH_BASE_DELAY_MS = 250;
const SNAPSHOT_BATCH_MAX_DELAY_MS = 4000;
const SCALAR_COLUMN_ESTIMATE_BYTES = 16;
const SQL_COMMA_SPACE = ', ';

const TRANSIENT_FAILURE_CODE = Object.freeze({
  OUTCOME_UNKNOWN: 'partition_write_outcome_unknown',
});
const TRANSIENT_ERROR_CODES = Object.freeze(new Set([
  'ROUTER_MESSAGE_TIMEOUT',
  'NOT_LEADER',
  'PARTITION_NOT_LEADER',
]));
const SQLITE_ERROR_PREFIX = 'SQLITE_';
const SNAPSHOT_FAMILY = Object.freeze({
  SPLIT: 'split',
  MERGE: 'merge',
});

function estimateSnapshotRowBytes(row, columns) {
  let bytes = 0;
  for (let index = 0; index < columns.length; index += 1) {
    const value = row?.[columns[index]];
    if (typeof value === 'string') {
      bytes += value.length;
    } else if (ArrayBuffer.isView(value)) {
      bytes += value.byteLength;
    } else {
      bytes += SCALAR_COLUMN_ESTIMATE_BYTES;
    }
  }
  return bytes;
}

function attachMirroredWriteErrorMetadata(error, result) {
  if (!result || typeof result !== 'object') {
    return error;
  }
  error.failureCode = result.failureCode ?? null;
  error.errorCode = result.errorCode ?? result.code ?? null;
  error.deferRetry = result.deferRetry === true;
  error.backpressured = result.backpressured === true;
  error.retryAfterMs = Number.isFinite(result.retryAfterMs) ?
    result.retryAfterMs : null;
  if (Array.isArray(result.participantFailures)) {
    error.participantFailures = result.participantFailures;
  }
  return error;
}

function isSqliteErrorCode(code) {
  return typeof code === 'string' && code.startsWith(SQLITE_ERROR_PREFIX);
}

function isTransientFailureRecord(record) {
  if (!record || typeof record !== 'object') {
    return false;
  }
  if (isSqliteErrorCode(record.errorCode)) {
    return false;
  }
  return record.failureCode === TRANSIENT_FAILURE_CODE.OUTCOME_UNKNOWN ||
    TRANSIENT_ERROR_CODES.has(record.errorCode) ||
    record.backpressured === true ||
    record.deferRetry === true;
}

function isTransientSnapshotBatchError(error) {
  if (!error || typeof error !== 'object') {
    return false;
  }
  if (isSqliteErrorCode(error.errorCode)) {
    return false;
  }
  if (Array.isArray(error.participantFailures) &&
      error.participantFailures.length > 0) {
    return error.participantFailures.every(isTransientFailureRecord);
  }
  return isTransientFailureRecord(error);
}

function buildSnapshotBatchEntryId(
  family,
  metadata,
  partitionId,
  batchSequence,
  offset = 0,
) {
  const workflowId = typeof metadata?.workflowId === 'string' ?
    metadata.workflowId.trim() : '';
  if (!workflowId) {
    return null;
  }
  const attempt = Number.isSafeInteger(metadata?.workflowAttempt) ?
    metadata.workflowAttempt : 0;
  return `${family}-snap:${workflowId}:${attempt}:${partitionId}:` +
    `${batchSequence}:${offset}`;
}

function sleepDelay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer?.unref?.();
  });
}

function resolveDelayMs(attempt, error, baseDelayMs, maxDelayMs) {
  const exponential = baseDelayMs * (2 ** Math.max(0, attempt - 1));
  const hint = Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0 ?
    error.retryAfterMs : 0;
  return Math.min(maxDelayMs, Math.max(exponential, hint));
}

function positiveIntOr(value, defaultValue) {
  return Number.isInteger(value) && value > 0 ? value : defaultValue;
}

function nonNegativeNumOr(value, defaultValue) {
  return Number.isFinite(value) && value >= 0 ? value : defaultValue;
}

function resolveBatchDeliveryConfig(options = {}) {
  const {sleep = sleepDelay} = options;
  return {
    maxAttempts: positiveIntOr(options.maxAttempts, SNAPSHOT_BATCH_MAX_ATTEMPTS),
    baseDelayMs: nonNegativeNumOr(options.baseDelayMs, SNAPSHOT_BATCH_BASE_DELAY_MS),
    maxDelayMs: nonNegativeNumOr(options.maxDelayMs, SNAPSHOT_BATCH_MAX_DELAY_MS),
    sleep,
    assertStillActive: options.assertStillActive,
    assertDescriptorEpoch: options.assertDescriptorEpoch,
  };
}

async function executeSnapshotBatchAttempt(sendFn, config, attempt) {
  config.assertStillActive?.();
  config.assertDescriptorEpoch?.();
  try {
    return await sendFn();
  } catch (error) {
    if (attempt >= config.maxAttempts || !isTransientSnapshotBatchError(error)) {
      throw error;
    }
    const delayMs = resolveDelayMs(
      attempt, error, config.baseDelayMs, config.maxDelayMs,
    );
    if (delayMs > 0) {
      await config.sleep(delayMs);
    }
    return executeSnapshotBatchAttempt(sendFn, config, attempt + 1);
  }
}

function routeSnapshotBatchWithRetry(sendFn, options = {}) {
  return executeSnapshotBatchAttempt(sendFn, resolveBatchDeliveryConfig(options), 1);
}

function buildSplitSnapshotSliceChunks(
  partitionId,
  partitionRows,
  {columns, placeholders, columnList, rowLimit, metadata, options},
) {
  const batchSequence = Number.isSafeInteger(options.batchSequence) ?
    options.batchSequence : 0;
  const chunks = [];
  for (let offset = 0; offset < partitionRows.length; offset += rowLimit) {
    const proposalRows = partitionRows.slice(offset, offset + rowLimit);
    const values = proposalRows.map(() => `(${placeholders})`).join(SQL_COMMA_SPACE);
    chunks.push({
      sql:
        `INSERT OR REPLACE INTO ${options.tableName} (${columnList}) ` +
        `VALUES ${values}`,
      params: proposalRows.flatMap(
        (row) => columns.map((column) => row[column]),
      ),
      entryId: options.entryId || buildSnapshotBatchEntryId(
        SNAPSHOT_FAMILY.SPLIT, metadata, partitionId, batchSequence, offset,
      ),
    });
  }
  return chunks;
}

async function dispatchSplitPartitionSnapshotRows(
  partitionId,
  partitionRows,
  descriptor,
  sendMirroredWrite,
) {
  const chunks = buildSplitSnapshotSliceChunks(
    partitionId, partitionRows, descriptor,
  );
  const deliveryOptions = {
    assertStillActive: descriptor.options.assertStillActive,
    assertDescriptorEpoch: descriptor.assertEpoch,
    sleep: descriptor.options.retrySleep,
  };
  await chunks.reduce(
    (chain, chunk) => chain.then(() => routeSnapshotBatchWithRetry(
      () => sendMirroredWrite(partitionId, chunk.sql, chunk.params, {
        ...descriptor.options,
        entryId: chunk.entryId,
      }),
      deliveryOptions,
    )),
    Promise.resolve(),
  );
}

export {
  SNAPSHOT_BATCH_MAX_BYTES,
  SNAPSHOT_FAMILY,
  attachMirroredWriteErrorMetadata,
  buildSnapshotBatchEntryId,
  dispatchSplitPartitionSnapshotRows,
  estimateSnapshotRowBytes,
  routeSnapshotBatchWithRetry,
};
