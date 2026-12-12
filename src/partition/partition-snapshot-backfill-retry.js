/**
 * Single owner for split/merge snapshot backfill batch sizing, canonical
 * provenance-and-content-bound entryId construction/verification, pre-cutover
 * snapshot epoch fencing, and bounded retries on server-typed transient write
 * outcomes.
 */

import {createHash} from 'node:crypto';
import {resolveTimeSource} from '../time/time-source.js';
import {TABLES} from '../constants/tables.js';
import {QUERY_ERROR_CODE} from '../query/query-constants.js';
import {
  decodeTypedParams,
  encodeTypedParams,
} from '../query/sql-value-codec.js';
import {
  PARTITION_SPLIT_MIRROR_ORIGIN,
  PARTITION_TRANSITION_STATE,
} from './partition-constants.js';
import {
  buildPartitionDescriptorEpochSnapshot,
} from './partition-descriptor-epoch-contract.js';
import {
  PARTITION_SERVICE_ERROR_MSG,
} from './partition-service-constants.js';
import {
  extractTransientWriteRetryAfterMs,
  isTransientWriteFailure,
} from './partition-write-kernel.js';

const SNAPSHOT_BATCH_MAX_BYTES = 128 * 1024;
const SNAPSHOT_STREAM_MAX_IN_FLIGHT = 4;
const SNAPSHOT_BATCH_MAX_ATTEMPTS = 8;
const SNAPSHOT_BATCH_BASE_DELAY_MS = 250;
const SNAPSHOT_BATCH_MAX_DELAY_MS = 4000;
const SCALAR_COLUMN_ESTIMATE_BYTES = 16;
const SQL_COMMA_SPACE = ', ';
const SNAPSHOT_HASH_ALGORITHM = 'sha256';
const SNAPSHOT_HASH_ENCODING = 'hex';
const SNAPSHOT_IDENTITY_SEPARATOR = ':';
const SNAPSHOT_FAMILY = Object.freeze({
  SPLIT: 'split',
  MERGE: 'merge',
});
const VALID_SNAPSHOT_FAMILIES = Object.freeze(new Set(
  Object.values(SNAPSHOT_FAMILY),
));
const SPLIT_SNAP_PREFIX = `${SNAPSHOT_FAMILY.SPLIT}-snap:`;
const MERGE_SNAP_PREFIX = `${SNAPSHOT_FAMILY.MERGE}-snap:`;
const SNAPSHOT_BATCH_ENTRY_ID_PATTERN =
  /^(?<family>split|merge)-snap:(?<workflowId>[^:]+):(?<workflowAttempt>0|[1-9]\d*):(?<sourcePartitionId>[^:]+):(?<targetPartitionId>[^:]+):(?<batchSequence>0|[1-9]\d*):(?<offset>0|[1-9]\d*):(?<payloadDigest>[0-9a-f]{64})$/u;
const SNAPSHOT_BATCH_IDENTITY_INVALID_CODE = 'snapshot_batch_identity_invalid';
const SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE =
  'snapshot_batch_identity_mismatch';
const SNAPSHOT_BATCH_STALE_EPOCH_CODE = 'snapshot_batch_stale_epoch';
const SNAPSHOT_IDENTITY_MISMATCH_MSG =
  'Snapshot batch command identity does not match its statement payload digest';
const SNAPSHOT_STALE_EPOCH_MSG =
  'Snapshot batch rejected: target partition cutover already activated or transition failed';
const SNAPSHOT_BATCH_IDENTITY_ERROR_MSG = Object.freeze({
  SQL_REQUIRED: 'Snapshot batch payload digest requires a non-empty SQL string',
  WORKFLOW_ID_INVALID:
    'Snapshot batch workflowId must be a non-empty colon-free string',
  WORKFLOW_ATTEMPT_INVALID:
    'Snapshot batch workflowAttempt must be a non-negative safe integer',
  PARTITIONS_INVALID:
    'Snapshot batch requires valid sourcePartitionId and targetPartitionId',
  SEQUENCE_INVALID:
    'Snapshot batch batchSequence and offset must be non-negative safe integers',
  CALLER_ENTRY_ID_INVALID:
    'Snapshot batch options.entryId must be a non-empty non-reserved string',
});

function isCanonicalIdentitySegment(value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    !value.includes(SNAPSHOT_IDENTITY_SEPARATOR);
}

function isNonNegativeSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function buildSnapshotBatchIdentityError(message) {
  return Object.assign(new Error(message), {
    code: SNAPSHOT_BATCH_IDENTITY_INVALID_CODE,
  });
}

function isSnapshotBatchEntryIdPrefix(entryId) {
  return typeof entryId === 'string' && (
    entryId.startsWith(SPLIT_SNAP_PREFIX) ||
    entryId.startsWith(MERGE_SNAP_PREFIX)
  );
}

const VERIFIED_SNAPSHOT_RECEIPT = Symbol('verifiedSnapshotBatchReceipt');
const PROMISE_SETTLED_REJECTED = 'rejected';

function computeSnapshotBatchDigestFromEncoded(sql, encoded) {
  if (typeof sql !== 'string' || sql.length === 0) {
    throw buildSnapshotBatchIdentityError(
      SNAPSHOT_BATCH_IDENTITY_ERROR_MSG.SQL_REQUIRED,
    );
  }
  return createHash(SNAPSHOT_HASH_ALGORITHM)
    .update(JSON.stringify([sql, encoded.classes, encoded.cells]))
    .digest(SNAPSHOT_HASH_ENCODING);
}

function computeSnapshotBatchPayloadDigest(sql, params = []) {
  return computeSnapshotBatchDigestFromEncoded(sql, encodeTypedParams(params ?? []));
}

function assertValidSnapshotIdentityInputs({
  family,
  workflowId,
  workflowAttempt,
  sourcePartitionId,
  targetPartitionId,
  batchSequence,
  offset,
}) {
  if (!VALID_SNAPSHOT_FAMILIES.has(family)) {
    throw buildSnapshotBatchIdentityError(
      `Invalid snapshot batch family: ${String(family)}`,
    );
  }
  if (!isCanonicalIdentitySegment(workflowId)) {
    throw buildSnapshotBatchIdentityError(
      SNAPSHOT_BATCH_IDENTITY_ERROR_MSG.WORKFLOW_ID_INVALID,
    );
  }
  if (!isNonNegativeSafeInt(workflowAttempt)) {
    throw buildSnapshotBatchIdentityError(
      SNAPSHOT_BATCH_IDENTITY_ERROR_MSG.WORKFLOW_ATTEMPT_INVALID,
    );
  }
  if (!isCanonicalIdentitySegment(sourcePartitionId) ||
      !isCanonicalIdentitySegment(targetPartitionId)) {
    throw buildSnapshotBatchIdentityError(
      SNAPSHOT_BATCH_IDENTITY_ERROR_MSG.PARTITIONS_INVALID,
    );
  }
  if (!isNonNegativeSafeInt(batchSequence) || !isNonNegativeSafeInt(offset)) {
    throw buildSnapshotBatchIdentityError(
      SNAPSHOT_BATCH_IDENTITY_ERROR_MSG.SEQUENCE_INVALID,
    );
  }
}

function buildSnapshotBatchEntryId({
  family,
  metadata,
  sourcePartitionId,
  targetPartitionId,
  batchSequence,
  offset = 0,
  sql,
  params,
} = {}) {
  const rawWorkflowId = metadata?.workflowId;
  if (rawWorkflowId === undefined || rawWorkflowId === null) {
    return null;
  }
  const workflowAttempt = metadata?.workflowAttempt;
  assertValidSnapshotIdentityInputs({
    family,
    workflowId: rawWorkflowId,
    workflowAttempt,
    sourcePartitionId,
    targetPartitionId,
    batchSequence,
    offset,
  });
  const payloadDigest = computeSnapshotBatchPayloadDigest(sql, params);
  return `${family}-snap:${rawWorkflowId}:${workflowAttempt}:` +
    `${sourcePartitionId}:${targetPartitionId}:${batchSequence}:${offset}:` +
    `${payloadDigest}`;
}

function parseSnapshotBatchEntryId(entryId) {
  const match = SNAPSHOT_BATCH_ENTRY_ID_PATTERN.exec(entryId);
  if (!match?.groups) {
    return null;
  }
  const {groups} = match;
  const workflowAttempt = Number(groups.workflowAttempt);
  const batchSequence = Number(groups.batchSequence);
  const offset = Number(groups.offset);
  if (!isNonNegativeSafeInt(workflowAttempt) ||
      !isNonNegativeSafeInt(batchSequence) ||
      !isNonNegativeSafeInt(offset)) {
    return null;
  }
  return {
    family: groups.family,
    workflowId: groups.workflowId,
    workflowAttempt,
    sourcePartitionId: groups.sourcePartitionId,
    targetPartitionId: groups.targetPartitionId,
    batchSequence,
    offset,
    payloadDigest: groups.payloadDigest,
  };
}

function mismatchResult(error = SNAPSHOT_IDENTITY_MISMATCH_MSG) {
  return {
    valid: false,
    checked: true,
    failureCode: SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
    error,
  };
}

function hasConflictingMirrorOrigin(command) {
  const origin = command?.splitMirrorOrigin;
  return origin !== undefined && origin !== null &&
    origin !== PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT;
}

function verifyCommandPayloadDigest(command, parsed) {
  if (typeof command.sql !== 'string' || command.sql.length === 0) {
    return mismatchResult();
  }
  try {
    const hasTypedParams =
      command.typedParams !== undefined && command.typedParams !== null;
    const decodedParams = hasTypedParams ?
      decodeTypedParams(command.typedParams) :
      (command.params ?? []);
    if (!Array.isArray(decodedParams)) {
      return mismatchResult();
    }
    const actualDigest = hasTypedParams ?
      computeSnapshotBatchDigestFromEncoded(command.sql, command.typedParams) :
      computeSnapshotBatchPayloadDigest(command.sql, decodedParams);
    return actualDigest === parsed.payloadDigest ?
      {valid: true, checked: true, decodedParams, ...parsed} :
      mismatchResult();
  } catch (error) {
    return mismatchResult(error?.message || SNAPSHOT_IDENTITY_MISMATCH_MSG);
  }
}

function verifySnapshotBatchCommandIdentityInternal(
  command, {partitionId = null} = {},
) {
  const entryId = command?.entryId;
  if (!isSnapshotBatchEntryIdPrefix(entryId)) {
    return {valid: true, checked: false, decodedParams: null};
  }
  if (hasConflictingMirrorOrigin(command)) {
    return mismatchResult();
  }
  const parsed = parseSnapshotBatchEntryId(entryId);
  if (!parsed || (partitionId && parsed.targetPartitionId !== partitionId)) {
    return mismatchResult();
  }
  return verifyCommandPayloadDigest(command, parsed);
}

function verifySnapshotBatchCommandIdentity(command, options = {}) {
  const result = verifySnapshotBatchCommandIdentityInternal(command, options);
  if (!result.valid || !result.checked) {
    return result.valid ? {valid: true, checked: false} : result;
  }
  const {decodedParams: _decodedParams, ...publicResult} = result;
  return publicResult;
}

function buildVerifiedSnapshotReceipt(command, partitionId, decodedParams) {
  return Object.freeze({
    [VERIFIED_SNAPSHOT_RECEIPT]: true,
    partitionId: partitionId === null ? null : partitionId,
    entryId: command.entryId,
    sql: command.sql,
    paramsRef: decodedParams,
  });
}

function isMatchingVerifiedSnapshotReceipt(command, partitionId, receipt) {
  if (!receipt || receipt[VERIFIED_SNAPSHOT_RECEIPT] !== true) {
    return false;
  }
  if (!command || typeof command !== 'object' || hasConflictingMirrorOrigin(command)) {
    return false;
  }
  const expectedPartitionId = partitionId === null ? null : partitionId;
  return receipt.partitionId === expectedPartitionId &&
    receipt.entryId === command.entryId &&
    receipt.sql === command.sql &&
    receipt.paramsRef === command.params;
}

function snapshotBatchIdentityRefusal(partitionId, verification) {
  return {
    success: false,
    error: verification?.error || SNAPSHOT_IDENTITY_MISMATCH_MSG,
    errorCode: SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
    failureCode: SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
    retryable: false,
    deferRetry: false,
    ...(partitionId ? {partitionId} : {}),
  };
}

function verifySnapshotBatchOnIngress(payload, partitionId = null) {
  const verification = verifySnapshotBatchCommandIdentityInternal(
    payload, {partitionId},
  );
  if (!verification.valid) {
    return {
      refusal: snapshotBatchIdentityRefusal(partitionId, verification),
      decodedParams: null,
      verified: false,
      verifiedReceipt: null,
    };
  }
  if (verification.checked) {
    return {
      refusal: null,
      decodedParams: verification.decodedParams,
      verified: true,
      verifiedReceipt: buildVerifiedSnapshotReceipt(
        payload, partitionId, verification.decodedParams,
      ),
    };
  }
  return {refusal: null, decodedParams: null, verified: false, verifiedReceipt: null};
}

function refuseInvalidSnapshotBatchIdentity(
  command, partitionId = null, verifiedReceipt = null,
) {
  if (isMatchingVerifiedSnapshotReceipt(command, partitionId, verifiedReceipt)) {
    return null;
  }
  const verification = verifySnapshotBatchCommandIdentityInternal(
    command, {partitionId},
  );
  return verification.valid ?
    null :
    snapshotBatchIdentityRefusal(partitionId, verification);
}

function staleSnapshotBatchEpochRefusal(partitionId) {
  return {
    success: false,
    error: SNAPSHOT_STALE_EPOCH_MSG,
    errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
    failureCode: SNAPSHOT_BATCH_STALE_EPOCH_CODE,
    retryable: false,
    deferRetry: false,
    partitionId,
  };
}

function snapshotEpochEvidenceDeferredRefusal(partitionId) {
  return {
    success: false,
    error: PARTITION_SERVICE_ERROR_MSG.PARTITION_EPOCH_EVIDENCE_MISSING,
    errorCode: QUERY_ERROR_CODE.PARTITION_EPOCH_EVIDENCE_DEFERRED,
    deferRetry: true,
    partitionId,
  };
}

function resolveCachedTableRowForSnapshot(service) {
  return service.systemTableCache?.get?.(TABLES.TABLES, service.tableId) ||
    service.systemTableCache?.get?.(TABLES.TABLES, service.tableName) ||
    null;
}

function rejectStaleSnapshotBatchEpochWrite(service, payload) {
  if (payload?.splitMirrorOrigin !== PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT) {
    return null;
  }
  const targetVersion = payload?.snapshotTargetPartitionVersion;
  if (targetVersion === undefined || targetVersion === null) {
    return null;
  }
  if (!Number.isSafeInteger(targetVersion) || targetVersion <= 0) {
    return staleSnapshotBatchEpochRefusal(service.partitionId);
  }
  const row = resolveCachedTableRowForSnapshot(service);
  if (!row) {
    return snapshotEpochEvidenceDeferredRefusal(service.partitionId);
  }
  const snapshot = buildPartitionDescriptorEpochSnapshot({tableDescriptor: row});
  if (snapshot.activePartitionVersion === null) {
    return snapshotEpochEvidenceDeferredRefusal(service.partitionId);
  }
  if (snapshot.activePartitionVersion >= targetVersion ||
      snapshot.transitionState === PARTITION_TRANSITION_STATE.FAILED) {
    return staleSnapshotBatchEpochRefusal(service.partitionId);
  }
  return null;
}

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
  error.committed = result.committed === true;
  error.outcome = result.outcome ?? null;
  error.deferRetry = result.deferRetry === true;
  error.backpressured = result.backpressured === true;
  error.retryAfterMs = extractTransientWriteRetryAfterMs(result);
  if (result.consensus && typeof result.consensus === 'object') {
    error.consensus = result.consensus;
  }
  if (result.firstFailedParticipant &&
      typeof result.firstFailedParticipant === 'object') {
    error.firstFailedParticipant = result.firstFailedParticipant;
  }
  if (Array.isArray(result.participantFailures)) {
    error.participantFailures = result.participantFailures;
  }
  return error;
}

function isTransientSnapshotBatchError(error, {carriesEntryId = false} = {}) {
  return isTransientWriteFailure(error, {carriesEntryId});
}

function sleepDelay(ms, scheduler) {
  return new Promise((resolve) => {
    const timer = scheduler.setTimeout(resolve, ms);
    timer?.unref?.();
  });
}

function resolveDelayMs(attempt, error, baseDelayMs, maxDelayMs) {
  const exponential = baseDelayMs * (2 ** Math.max(0, attempt - 1));
  const hint = extractTransientWriteRetryAfterMs(error) ?? 0;
  return Math.min(maxDelayMs, Math.max(exponential, hint));
}

function positiveIntOr(value, defaultValue) {
  return Number.isInteger(value) && value > 0 ? value : defaultValue;
}

function nonNegativeNumOr(value, defaultValue) {
  return Number.isFinite(value) && value >= 0 ? value : defaultValue;
}

function resolveBatchDeliveryConfig(options = {}) {
  const timeSource = resolveTimeSource(options);
  const sleep = options.sleep ?? ((ms) => sleepDelay(ms, timeSource));
  return {
    maxAttempts: positiveIntOr(options.maxAttempts, SNAPSHOT_BATCH_MAX_ATTEMPTS),
    baseDelayMs: nonNegativeNumOr(options.baseDelayMs, SNAPSHOT_BATCH_BASE_DELAY_MS),
    maxDelayMs: nonNegativeNumOr(options.maxDelayMs, SNAPSHOT_BATCH_MAX_DELAY_MS),
    carriesEntryId: options.carriesEntryId === true,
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
    const canRetry = attempt < config.maxAttempts &&
      isTransientSnapshotBatchError(error, {carriesEntryId: config.carriesEntryId});
    if (!canRetry) {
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

function resolveSplitChunkEntryId(
  partitionId, offset, sql, params, {metadata, options, batchSequence},
) {
  if (options.entryId !== undefined && options.entryId !== null) {
    if (typeof options.entryId !== 'string' ||
        options.entryId.trim().length === 0 ||
        isSnapshotBatchEntryIdPrefix(options.entryId)) {
      throw buildSnapshotBatchIdentityError(
        SNAPSHOT_BATCH_IDENTITY_ERROR_MSG.CALLER_ENTRY_ID_INVALID,
      );
    }
    const payloadDigest = computeSnapshotBatchPayloadDigest(sql, params);
    return `${options.entryId}:${partitionId}:${offset}:${payloadDigest}`;
  }
  return buildSnapshotBatchEntryId({
    family: SNAPSHOT_FAMILY.SPLIT,
    metadata,
    sourcePartitionId: metadata?.sourcePartitionId,
    targetPartitionId: partitionId,
    batchSequence,
    offset,
    sql,
    params,
  });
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
    const sql =
      `INSERT OR REPLACE INTO ${options.tableName} (${columnList}) ` +
      `VALUES ${values}`;
    const params = proposalRows.flatMap(
      (row) => columns.map((column) => row[column]),
    );
    chunks.push({
      sql,
      params,
      entryId: resolveSplitChunkEntryId(
        partitionId, offset, sql, params, {metadata, options, batchSequence},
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
  const snapshotTargetPartitionVersion = descriptor.metadata?.targetPartitionVersion;
  const deliveryOptions = {
    assertStillActive: descriptor.options.assertStillActive,
    assertDescriptorEpoch: descriptor.assertEpoch,
    sleep: descriptor.options.retrySleep,
    timeSource: descriptor.options.timeSource,
  };
  await chunks.reduce(
    (chain, chunk) => chain.then(() => routeSnapshotBatchWithRetry(
      () => sendMirroredWrite(partitionId, chunk.sql, chunk.params, {
        ...descriptor.options,
        entryId: chunk.entryId,
        snapshotTargetPartitionVersion,
      }),
      {...deliveryOptions, carriesEntryId: Boolean(chunk.entryId)},
    )),
    Promise.resolve(),
  );
}

function resolveStreamConcurrency(maxInFlight) {
  return Number.isInteger(maxInFlight) && maxInFlight > 0 ?
    maxInFlight :
    SNAPSHOT_STREAM_MAX_IN_FLIGHT;
}

function recordStreamAbort(abortState, error) {
  if (!abortState.aborted) {
    abortState.aborted = true;
    abortState.error = error;
  }
}

async function launchPipelinedSnapshotBatch(ctx, batch, batchSequence) {
  if (ctx.abortState.aborted) {
    return;
  }
  ctx.assertStillActive?.();
  if (ctx.maxInFlight <= 1) {
    try {
      await ctx.dispatchBatch(batch, batchSequence);
    } catch (error) {
      recordStreamAbort(ctx.abortState, error);
      throw error;
    }
    return;
  }
  const pending = Promise.resolve()
    .then(() => ctx.dispatchBatch(batch, batchSequence))
    .catch((error) => {
      recordStreamAbort(ctx.abortState, error);
    })
    .finally(() => {
      ctx.inFlight.delete(pending);
    });
  ctx.inFlight.add(pending);
  if (ctx.inFlight.size >= ctx.maxInFlight) {
    await Promise.race(ctx.inFlight);
    if (ctx.abortState.aborted) {
      throw ctx.abortState.error;
    }
  }
}

function isSnapshotBatchFull(batch, batchBytes, ctx) {
  return batch.length === ctx.batchRowLimit || batchBytes >= ctx.maxBatchBytes;
}

async function dispatchAndYieldSnapshotBatch(ctx, dispatchRows, seq) {
  await launchPipelinedSnapshotBatch(ctx, dispatchRows, seq);
  if (!ctx.abortState.aborted && ctx.yieldEveryRows > 0) {
    await ctx.yieldTurn?.();
  }
}

async function drainSingleSnapshotRangeStream(rows, ctx) {
  let batch = [];
  let batchBytes = 0;
  let batchSequence = ctx.startSequence;
  const iterator = rows[Symbol.iterator]();
  try {
    while (!ctx.abortState.aborted) {
      const next = iterator.next();
      if (next.done) break;
      batch.push(next.value);
      batchBytes += estimateSnapshotRowBytes(next.value, ctx.columns);
      if (isSnapshotBatchFull(batch, batchBytes, ctx)) {
        const dispatchRows = batch;
        const seq = batchSequence;
        batch = [];
        batchBytes = 0;
        batchSequence += ctx.sequenceStep;
        await dispatchAndYieldSnapshotBatch(ctx, dispatchRows, seq);
      }
    }
    if (!ctx.abortState.aborted && batch.length > 0) {
      await launchPipelinedSnapshotBatch(ctx, batch, batchSequence);
    }
  } catch (error) {
    recordStreamAbort(ctx.abortState, error);
  } finally {
    iterator.return?.();
    if (ctx.inFlight.size > 0) {
      await Promise.allSettled(ctx.inFlight);
    }
  }
  if (ctx.abortState.aborted) throw ctx.abortState.error;
}

/**
 * Stream one or more disjoint snapshot row iterators concurrently, with a
 * bounded in-flight batch window per stream, cooperative event-loop yields,
 * and fail-fast cross-stream abort on failure or leadership loss.
 * @param {Object} params
 * @return {Promise<void>}
 */
async function backfillSplitSnapshotStreams({
  ranges,
  columns,
  batchRowLimit,
  maxBatchBytes = SNAPSHOT_BATCH_MAX_BYTES,
  maxInFlight = SNAPSHOT_STREAM_MAX_IN_FLIGHT,
  yieldEveryRows = 0,
  assertStillActive = null,
  yieldTurn = null,
  dispatchBatch,
}) {
  const abortState = {aborted: false, error: null};
  const sequenceStep = Math.max(1, ranges.length);
  const resolvedConcurrency = resolveStreamConcurrency(maxInFlight);
  const results = await Promise.allSettled(
    ranges.map((rows, index) => drainSingleSnapshotRangeStream(rows, {
      abortState,
      assertStillActive,
      batchRowLimit,
      columns,
      dispatchBatch,
      inFlight: new Set(),
      maxBatchBytes,
      maxInFlight: resolvedConcurrency,
      sequenceStep,
      startSequence: index,
      yieldEveryRows,
      yieldTurn,
    })),
  );
  if (abortState.aborted) {
    throw abortState.error;
  }
  const rejected = results.find((res) => res.status === PROMISE_SETTLED_REJECTED);
  if (rejected) {
    throw rejected.reason;
  }
}

export {
  SNAPSHOT_BATCH_IDENTITY_INVALID_CODE,
  SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
  SNAPSHOT_BATCH_MAX_BYTES,
  SNAPSHOT_BATCH_STALE_EPOCH_CODE,
  SNAPSHOT_FAMILY,
  SNAPSHOT_STREAM_MAX_IN_FLIGHT,
  attachMirroredWriteErrorMetadata,
  backfillSplitSnapshotStreams,
  buildSnapshotBatchEntryId,
  computeSnapshotBatchPayloadDigest,
  dispatchSplitPartitionSnapshotRows,
  estimateSnapshotRowBytes,
  refuseInvalidSnapshotBatchIdentity,
  rejectStaleSnapshotBatchEpochWrite,
  routeSnapshotBatchWithRetry,
  verifySnapshotBatchCommandIdentity,
  verifySnapshotBatchOnIngress,
};
