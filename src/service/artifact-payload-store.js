/**
 * Cluster-owned artifact payload store (brief
 * docs/development/cluster-owned-artifacts-parallel-dispatch-brief.md §1):
 * the sole chunked write / seal / verified-read / reclaim owner for the
 * internal `artifact_payloads` + `artifact_payload_chunks` system tables.
 *
 * Every WRITE goes through the injected `executeInternal(sql, params)`
 * executor on the NORMAL replicated write path — no filesystem, no
 * system-table-cache reads, no separate blob store. Every READ is an owner
 * fact (artifact-payload-store-owner-fact-read.js) through the injected
 * `readLeaderRows` gateway port: an absence or completeness conclusion is
 * drawn only from the artifact partitions' leader at a read point that has
 * applied everything it committed, and an unavailable owner fact is the typed
 * retryable STORE_UNAVAILABLE outcome, never absence. Chunk bytes ride as
 * base64 TEXT because Raft log entries are JSON-serialized and raw binary
 * SQL parameters do not survive replication; every digest is computed
 * over the DECODED bytes.
 *
 * Write discipline: a duplicate-key INSERT on a replicated table surfaces as
 * an opaque participant failure, never a clean constraint error, so no
 * caught INSERT error is ever trusted to mean "already exists" — the owner
 * fact is read and compared instead. A write's own acknowledgement of one
 * affected row proves its conclusion (no re-read). Sealing is a guarded
 * single-row UPDATE (state UPLOADING -> SEALED), so byte-identical retries
 * converge to SEALED from any interruption point while a conflicting retry
 * fails closed with a typed error.
 */

import {ARTIFACT_PAYLOAD_STATE} from
  '../bootstrap/system-table-artifact-schema-definitions.js';
import {
  ARTIFACT_PAYLOAD_BASE64_ENCODING,
  ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  ARTIFACT_PAYLOAD_DEFAULT_MAX_BYTES,
  ARTIFACT_PAYLOAD_DEFAULT_MAX_PENDING_UPLOADS,
  ARTIFACT_PAYLOAD_DEFAULT_MAX_PENDING_UPLOAD_BYTES,
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ARTIFACT_PAYLOAD_MESSAGE,
  ArtifactPayloadStoreError,
  WRITE_UNAVAILABLE_REASON,
  buildChunkLayout,
  expectedChunkSize,
  failTyped,
  isDigestString,
  isTransientWriteResult,
  newestSealedFirst,
  oldestUploadingFirst,
  parseNonNegativeInt,
  payloadIdentityConflicts,
  projectPayloadRow,
  sha256DigestOf,
  validateBeginRequest,
  validatePutRequest,
  validateReclaimRequest,
  validateSealRequest,
  validateStagedChunkRequest,
} from './artifact-payload-store-contract.js';
import {createStoreOwnerFactReader} from
  './artifact-payload-store-owner-fact-read.js';
import {
  CHUNK_TABLE,
  DELETE_PAYLOAD_CHUNKS_SQL,
  DELETE_RECLAIMING_PAYLOAD_SQL,
  INSERT_CHUNK_SQL,
  INSERT_PAYLOAD_SQL,
  MARK_PAYLOAD_RECLAIMING_SQL,
  PAYLOAD_TABLE,
  SEAL_PAYLOAD_SQL,
  SELECT_CHUNK_SQL,
  SELECT_PAYLOAD_SQL,
  SELECT_PAYLOADS_BY_ARTIFACT_SQL,
  SELECT_PAYLOADS_BY_STATE_SQL,
  chunkRangeStatements,
  renderParamsInline,
} from './artifact-payload-store-statements.js';

const TYPE_FUNCTION = 'function';
const SINGLE_AFFECTED_ROW = 1;

function positiveIntOrDefault(value, defaultValue) {
  return Number.isInteger(value) && value > 0 ? value : defaultValue;
}

function chunkNumberSortKey(row) {
  const parsed = parseNonNegativeInt(row?.chunk_number);
  return parsed === null ? Number.MAX_SAFE_INTEGER : parsed;
}

// The write's own acknowledged count: the engine's canonical affectedRows
// (an absent or non-count field is unknown, never zero).
function affectedRowsOf(result) {
  const affectedRows = result?.affectedRows;
  return Number.isSafeInteger(affectedRows) && affectedRows >= 0 ?
    affectedRows : null;
}

function uploadingPayloadRowOf(identity, createdAt) {
  return {
    artifact_digest: identity.artifactDigest,
    chunk_count: identity.chunkCount,
    created_at: createdAt,
    media_type: identity.mediaType,
    payload_digest: identity.payloadDigest,
    sealed_at: 0,
    state: ARTIFACT_PAYLOAD_STATE.UPLOADING,
    total_size: identity.totalSize,
  };
}

function assertPayloadWritableOrSealed(row, payloadDigest) {
  if (row.state === ARTIFACT_PAYLOAD_STATE.RECLAIMING) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_RECLAIMING,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_RECLAIMING,
      {payloadDigest, state: row.state},
    );
  }
  if (row.state !== ARTIFACT_PAYLOAD_STATE.UPLOADING &&
      row.state !== ARTIFACT_PAYLOAD_STATE.SEALED) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_UNSEALED,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_UNSEALED,
      {payloadDigest, state: row.state},
    );
  }
}

function isReclaimCandidateRow(row, cutoff) {
  if (!row) return false;
  if (row.state === ARTIFACT_PAYLOAD_STATE.RECLAIMING) return true;
  return row.state === ARTIFACT_PAYLOAD_STATE.UPLOADING &&
    Number(row.created_at) <= cutoff;
}

function verifyStoredChunkMatches(existing, chunk) {
  if (!existing ||
      existing.chunk_digest !== chunk.chunkDigest ||
      Number(existing.chunk_size) !== chunk.chunkSize ||
      existing.chunk_bytes_base64 !== chunk.chunkBase64) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_CONFLICT,
      {chunkNumber: chunk.chunkNumber, payloadDigest: chunk.payloadDigest},
    );
  }
}

function requireVerifiedChunkBytes(chunkRow, chunkNumber, payloadDigest) {
  if (!chunkRow || parseNonNegativeInt(chunkRow.chunk_number) !== chunkNumber) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_MISSING,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_MISSING,
      {chunkNumber, payloadDigest},
    );
  }
  const decoded = Buffer.from(
    String(chunkRow.chunk_bytes_base64),
    ARTIFACT_PAYLOAD_BASE64_ENCODING,
  );
  if (decoded.length !== Number(chunkRow.chunk_size)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_SIZE_MISMATCH,
      {chunkNumber, payloadDigest},
    );
  }
  if (sha256DigestOf(decoded) !== chunkRow.chunk_digest) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_DIGEST_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_DIGEST_MISMATCH,
      {chunkNumber, payloadDigest},
    );
  }
  return decoded;
}

function assertSealRowMatches(payloadRow, request) {
  const mismatch =
    payloadRow.artifact_digest !== request.artifactDigest ||
    (request.totalSize !== undefined &&
      Number(payloadRow.total_size) !== request.totalSize) ||
    (request.chunkCount !== undefined &&
      Number(payloadRow.chunk_count) !== request.chunkCount) ||
    (request.mediaType !== undefined &&
      payloadRow.media_type !== request.mediaType);
  if (mismatch) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
      {payloadDigest: request.payloadDigest},
    );
  }
}

function assertChunkRowFitsPayload(payloadRow, chunk, chunkSizeBytes) {
  if (payloadRow.artifact_digest !== chunk.artifactDigest) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
      {artifactDigest: chunk.artifactDigest, payloadDigest: chunk.payloadDigest},
    );
  }
  const totalSize = Number(payloadRow.total_size);
  const chunkCount = Number(payloadRow.chunk_count);
  if (chunkCount !== Math.ceil(totalSize / chunkSizeBytes)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
      {payloadDigest: chunk.payloadDigest},
    );
  }
  if (chunk.chunkNumber >= chunkCount) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_NUMBER_INVALID,
      {chunkCount, chunkNumber: chunk.chunkNumber, payloadDigest: chunk.payloadDigest},
    );
  }
  const expectedSize = expectedChunkSize(
    totalSize, chunkCount, chunkSizeBytes, chunk.chunkNumber,
  );
  if (chunk.chunkSize !== expectedSize) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_SIZE_MISMATCH,
      {
        chunkNumber: chunk.chunkNumber,
        chunkSize: chunk.chunkSize,
        expectedSize,
        payloadDigest: chunk.payloadDigest,
      },
    );
  }
}

function createStoreConfig(options) {
  const {executeInternal, nowProvider = Date.now, readLeaderRows} = options;
  if (typeof executeInternal !== TYPE_FUNCTION ||
      typeof readLeaderRows !== TYPE_FUNCTION) {
    throw new TypeError(ARTIFACT_PAYLOAD_MESSAGE.CONSTRUCTOR_REQUIRES);
  }
  return {
    chunkSizeBytes: positiveIntOrDefault(
      options.chunkSizeBytes, ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
    ),
    executeInternal,
    logger: options.logger || null,
    maxPayloadBytes: positiveIntOrDefault(
      options.maxPayloadBytes, ARTIFACT_PAYLOAD_DEFAULT_MAX_BYTES,
    ),
    maxPendingUploadBytes: positiveIntOrDefault(
      options.maxPendingUploadBytes,
      ARTIFACT_PAYLOAD_DEFAULT_MAX_PENDING_UPLOAD_BYTES,
    ),
    maxPendingUploads: positiveIntOrDefault(
      options.maxPendingUploads, ARTIFACT_PAYLOAD_DEFAULT_MAX_PENDING_UPLOADS,
    ),
    nowProvider,
    readLeaderRows,
  };
}

/**
 * Create the artifact payload store owner.
 *
 * @param {object} options {executeInternal (required, writes only),
 *   readLeaderRows (required, the owner-fact gateway reader port: (table,
 *   sql, params, readOptions) -> gateway read result), nowProvider,
 *   chunkSizeBytes, maxPayloadBytes, maxPendingUploads,
 *   maxPendingUploadBytes, logger}
 * @return {object} frozen store surface
 */
function createArtifactPayloadStore(options = {}) {
  const config = createStoreConfig(options);
  const {
    chunkSizeBytes,
    executeInternal,
    logger,
    maxPayloadBytes,
    maxPendingUploadBytes,
    maxPendingUploads,
    nowProvider,
    readLeaderRows,
  } = config;
  const ownerFacts = createStoreOwnerFactReader(readLeaderRows);

  async function runWrite(sql, params) {
    const result = await executeInternal(sql, params);
    if (result?.success === false) {
      if (isTransientWriteResult(result)) {
        failTyped(
          ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
          ARTIFACT_PAYLOAD_MESSAGE.OWNER_FACT_UNAVAILABLE,
          {reason: result.failureCode || result.code || WRITE_UNAVAILABLE_REASON},
        );
      }
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
        ARTIFACT_PAYLOAD_MESSAGE.QUERY_FAILED,
        {error: result.error},
      );
    }
    return result;
  }

  const activeReclaims = new Set();

  async function readOwnerFactRows(tableName, sql, params) {
    return ownerFacts.readRows(tableName, renderParamsInline(sql, params));
  }

  async function readPayloadRow(payloadDigest) {
    const rows = await readOwnerFactRows(
      PAYLOAD_TABLE, SELECT_PAYLOAD_SQL, [payloadDigest]);
    return rows[0] || null;
  }

  async function readPayloadsByState(state) {
    return readOwnerFactRows(
      PAYLOAD_TABLE, SELECT_PAYLOADS_BY_STATE_SQL, [state]);
  }

  async function readPendingPayloadRows() {
    const uploading = await readPayloadsByState(
      ARTIFACT_PAYLOAD_STATE.UPLOADING,
    );
    const reclaiming = await readPayloadsByState(
      ARTIFACT_PAYLOAD_STATE.RECLAIMING,
    );
    return [...uploading, ...reclaiming];
  }

  async function readChunkRow(payloadDigest, chunkNumber) {
    const rows = await readOwnerFactRows(
      CHUNK_TABLE, SELECT_CHUNK_SQL, [payloadDigest, chunkNumber]);
    return rows[0] || null;
  }

  function requireIdentityMatch(row, identity) {
    if (payloadIdentityConflicts(row, identity)) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
        {payloadDigest: identity.payloadDigest},
      );
    }
    return row;
  }

  async function enforcePendingUploadBounds(identity) {
    const pendingRows = await readPendingPayloadRows();
    const concurrent = pendingRows.find(
      (row) => row.payload_digest === identity.payloadDigest,
    );
    if (concurrent) {
      assertPayloadWritableOrSealed(concurrent, identity.payloadDigest);
      return requireIdentityMatch(concurrent, identity);
    }
    const pendingCount = pendingRows.length;
    const pendingBytes = pendingRows.reduce(
      (sum, row) => sum + Number(row.total_size), 0,
    );
    if (pendingCount + 1 > maxPendingUploads ||
        pendingBytes + identity.totalSize > maxPendingUploadBytes) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PENDING_UPLOAD_LIMIT_EXCEEDED,
        ARTIFACT_PAYLOAD_MESSAGE.PENDING_UPLOAD_LIMIT_EXCEEDED,
        {
          maxPendingUploadBytes,
          maxPendingUploads,
          pendingBytes,
          pendingCount,
          requestedBytes: identity.totalSize,
        },
      );
    }
    return null;
  }

  // The payload row another writer holds after this insert did not apply one
  // row (a duplicate key surfaces as an opaque failure, `insertError`): the
  // owner fact decides, an absent row re-raises the failure.
  async function adoptConcurrentRow(identity, insertError) {
    const concurrent = await readPayloadRow(identity.payloadDigest);
    if (!concurrent) {
      throw insertError ?? new ArtifactPayloadStoreError(
        ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
        ARTIFACT_PAYLOAD_MESSAGE.INSERT_NOT_APPLIED,
        {payloadDigest: identity.payloadDigest},
      );
    }
    assertPayloadWritableOrSealed(concurrent, identity.payloadDigest);
    return requireIdentityMatch(concurrent, identity);
  }

  async function insertOrAdoptUploadingRow(identity) {
    const createdAt = Number(nowProvider());
    let insertError = null;
    try {
      const acknowledged = await runWrite(INSERT_PAYLOAD_SQL, [
        identity.payloadDigest,
        identity.artifactDigest,
        identity.mediaType,
        identity.totalSize,
        identity.chunkCount,
        ARTIFACT_PAYLOAD_STATE.UPLOADING,
        createdAt,
        0,
      ]);
      if (affectedRowsOf(acknowledged) === SINGLE_AFFECTED_ROW) {
        return uploadingPayloadRowOf(identity, createdAt);
      }
    } catch (error) {
      insertError = error;
    }
    return adoptConcurrentRow(identity, insertError);
  }

  async function writeChunkIdempotently(chunk) {
    try {
      await runWrite(INSERT_CHUNK_SQL, [
        chunk.payloadDigest,
        chunk.chunkNumber,
        chunk.chunkDigest,
        chunk.chunkSize,
        chunk.chunkBase64,
      ]);
      return;
    } catch (insertError) {
      const existing = await readChunkRow(
        chunk.payloadDigest, chunk.chunkNumber,
      );
      if (!existing) {
        throw insertError;
      }
      verifyStoredChunkMatches(existing, chunk);
    }
  }

  async function readVerifiedPayloadBytes(payloadRow) {
    const payloadDigest = payloadRow.payload_digest;
    const expectedChunkCount = Number(payloadRow.chunk_count);
    const ownerFactChunkRows = await ownerFacts.readRowBatches(
      CHUNK_TABLE, chunkRangeStatements(payloadDigest, expectedChunkCount));
    // Re-establish numeric chunk ordering in JS because distributed ORDER BY
    // compares as strings (10 sorts before 2).
    const chunkRows = ownerFactChunkRows.sort(
      (left, right) => chunkNumberSortKey(left) - chunkNumberSortKey(right));
    if (chunkRows.length > expectedChunkCount) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_SIZE_MISMATCH,
        {
          actualChunkCount: chunkRows.length,
          expectedChunkCount,
          payloadDigest,
        },
      );
    }
    const decodedChunks = [];
    for (let index = 0; index < expectedChunkCount; index += 1) {
      decodedChunks.push(requireVerifiedChunkBytes(
        chunkRows[index], index, payloadDigest,
      ));
    }
    const assembled = Buffer.concat(decodedChunks);
    if (assembled.length !== Number(payloadRow.total_size)) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_SIZE_MISMATCH,
        {payloadDigest},
      );
    }
    if (sha256DigestOf(assembled) !== payloadDigest) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_DIGEST_MISMATCH,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_DIGEST_MISMATCH,
        {payloadDigest},
      );
    }
    return assembled;
  }

  // The guarded UPDATE's own acknowledgement of one row proves the
  // transition. Any other count means no row changed here: the owner fact
  // tells an already SEALED payload (an idempotent retry) from a reclaimed or
  // absent one.
  async function sealPayloadRow(payloadRow) {
    const payloadDigest = payloadRow.payload_digest;
    const sealedAt = Number(nowProvider());
    const acknowledged = await runWrite(SEAL_PAYLOAD_SQL, [
      ARTIFACT_PAYLOAD_STATE.SEALED,
      sealedAt,
      payloadDigest,
      ARTIFACT_PAYLOAD_STATE.UPLOADING,
    ]);
    if (affectedRowsOf(acknowledged) === SINGLE_AFFECTED_ROW) {
      return {
        ...payloadRow,
        sealed_at: sealedAt,
        state: ARTIFACT_PAYLOAD_STATE.SEALED,
      };
    }
    const current = await readPayloadRow(payloadDigest);
    if (!current || current.state !== ARTIFACT_PAYLOAD_STATE.SEALED) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.SEAL_FAILED,
        ARTIFACT_PAYLOAD_MESSAGE.SEAL_NOT_APPLIED,
        {payloadDigest},
      );
    }
    return current;
  }

  async function beginStagedPayload(request = {}) {
    const identity = validateBeginRequest(
      request, chunkSizeBytes, maxPayloadBytes,
    );
    const existing = await readPayloadRow(identity.payloadDigest);
    if (existing) {
      assertPayloadWritableOrSealed(existing, identity.payloadDigest);
      const matched = requireIdentityMatch(existing, identity);
      return Object.freeze({
        alreadySealed: matched.state === ARTIFACT_PAYLOAD_STATE.SEALED,
        payload: projectPayloadRow(matched),
      });
    }
    const concurrent = await enforcePendingUploadBounds(identity);
    const row = concurrent || await insertOrAdoptUploadingRow(identity);
    return Object.freeze({
      alreadySealed: row.state === ARTIFACT_PAYLOAD_STATE.SEALED,
      payload: projectPayloadRow(row),
    });
  }

  async function putStagedChunk(request = {}) {
    const chunk = validateStagedChunkRequest(request);
    const payloadRow = await readPayloadRow(chunk.payloadDigest);
    if (!payloadRow) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_MISSING,
        {payloadDigest: chunk.payloadDigest},
      );
    }
    assertPayloadWritableOrSealed(payloadRow, chunk.payloadDigest);
    assertChunkRowFitsPayload(payloadRow, chunk, chunkSizeBytes);
    const alreadySealed = payloadRow.state === ARTIFACT_PAYLOAD_STATE.SEALED;
    if (alreadySealed) {
      const existing = await readChunkRow(
        chunk.payloadDigest, chunk.chunkNumber,
      );
      verifyStoredChunkMatches(existing, chunk);
    } else if (payloadRow.state === ARTIFACT_PAYLOAD_STATE.UPLOADING) {
      await writeChunkIdempotently(chunk);
    } else {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_UNSEALED,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_UNSEALED,
        {payloadDigest: chunk.payloadDigest, state: payloadRow.state},
      );
    }
    const payload = projectPayloadRow(payloadRow);
    return Object.freeze({
      alreadySealed,
      chunkCount: payload.chunkCount,
      chunkDigest: chunk.chunkDigest,
      chunkNumber: chunk.chunkNumber,
      chunkSize: chunk.chunkSize,
      payload,
      payloadDigest: chunk.payloadDigest,
      state: payload.state,
      totalSize: payload.totalSize,
    });
  }

  async function sealStagedPayload(request = {}) {
    const validated = validateSealRequest(request);
    const payloadRow = await readPayloadRow(validated.payloadDigest);
    if (!payloadRow) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_MISSING,
        {payloadDigest: validated.payloadDigest},
      );
    }
    assertPayloadWritableOrSealed(payloadRow, validated.payloadDigest);
    assertSealRowMatches(payloadRow, validated);
    if (payloadRow.state === ARTIFACT_PAYLOAD_STATE.SEALED) {
      return Object.freeze({
        alreadySealed: true,
        payload: projectPayloadRow(payloadRow),
      });
    }
    await readVerifiedPayloadBytes(payloadRow);
    const sealedRow = await sealPayloadRow(payloadRow);
    const payload = projectPayloadRow(sealedRow);
    logger?.info?.(ARTIFACT_PAYLOAD_MESSAGE.SEALED_LOG, {
      chunkCount: payload.chunkCount,
      payloadDigest: payload.payloadDigest,
      totalSize: payload.totalSize,
    });
    return Object.freeze({
      alreadySealed: false,
      payload,
    });
  }

  async function selectReclaimCandidates(validated, cutoff) {
    if (validated.payloadDigest !== undefined) {
      const row = await readPayloadRow(validated.payloadDigest);
      return isReclaimCandidateRow(row, cutoff) ? [row] : [];
    }
    const pending = await readPendingPayloadRows();
    return pending
      .filter((row) => isReclaimCandidateRow(row, cutoff))
      .sort(oldestUploadingFirst)
      .slice(0, validated.maxReclaimCount);
  }

  async function reclaimOneCandidate(row) {
    const digest = row.payload_digest;
    if (activeReclaims.has(digest)) return null;
    activeReclaims.add(digest);
    try {
      if (row.state === ARTIFACT_PAYLOAD_STATE.UPLOADING) {
        await runWrite(MARK_PAYLOAD_RECLAIMING_SQL, [
          ARTIFACT_PAYLOAD_STATE.RECLAIMING,
          digest,
          ARTIFACT_PAYLOAD_STATE.UPLOADING,
        ]);
      }
      // Monotonic PK fence: chunks are deleted ONLY while the row holds
      // payload_digest in RECLAIMING, preventing any concurrent upload/seal
      // for the same digest from losing chunks.
      const fenced = await readPayloadRow(digest);
      if (!fenced || fenced.state !== ARTIFACT_PAYLOAD_STATE.RECLAIMING) {
        return null;
      }
      await runWrite(DELETE_PAYLOAD_CHUNKS_SQL, [digest]);
      await runWrite(DELETE_RECLAIMING_PAYLOAD_SQL, [
        digest,
        ARTIFACT_PAYLOAD_STATE.RECLAIMING,
      ]);
      return {bytes: Number(fenced.total_size), digest};
    } finally {
      activeReclaims.delete(digest);
    }
  }

  async function reclaimAbandonedUploads(request = {}) {
    const validated = validateReclaimRequest(request);
    const cutoff = Number(nowProvider()) - validated.minAgeMs;
    const candidates = await selectReclaimCandidates(validated, cutoff);
    const reclaimedDigests = [];
    let reclaimedBytes = 0;
    for (const row of candidates) {
      const outcome = await reclaimOneCandidate(row);
      if (!outcome) continue;
      reclaimedDigests.push(outcome.digest);
      reclaimedBytes += outcome.bytes;
    }
    return Object.freeze({
      reclaimedBytes,
      reclaimedCount: reclaimedDigests.length,
      reclaimedDigests: Object.freeze(reclaimedDigests),
    });
  }

  async function putPayload(request = {}) {
    const buffer = validatePutRequest(request, maxPayloadBytes);
    const chunks = buildChunkLayout(buffer, chunkSizeBytes);
    const begun = await beginStagedPayload({
      artifactDigest: request.artifactDigest,
      chunkCount: chunks.length,
      mediaType: request.mediaType,
      payloadDigest: request.payloadDigest,
      totalSize: buffer.length,
    });
    if (begun.alreadySealed) {
      return Object.freeze({
        alreadySealed: true,
        chunkCount: begun.payload.chunkCount,
        payloadDigest: begun.payload.payloadDigest,
        sealedAt: begun.payload.sealedAt,
        totalSize: begun.payload.totalSize,
      });
    }
    for (const chunk of chunks) {
      await putStagedChunk({
        artifactDigest: request.artifactDigest,
        chunkBytes: chunk.chunkBytes.toString(ARTIFACT_PAYLOAD_BASE64_ENCODING),
        chunkDigest: chunk.chunkDigest,
        chunkNumber: chunk.chunkNumber,
        chunkSize: chunk.chunkSize,
        payloadDigest: request.payloadDigest,
      });
    }
    const sealed = await sealStagedPayload({
      artifactDigest: request.artifactDigest,
      chunkCount: chunks.length,
      mediaType: request.mediaType,
      payloadDigest: request.payloadDigest,
      totalSize: buffer.length,
    });
    return Object.freeze({
      alreadySealed: sealed.alreadySealed,
      chunkCount: sealed.payload.chunkCount,
      payloadDigest: sealed.payload.payloadDigest,
      sealedAt: sealed.payload.sealedAt,
      totalSize: sealed.payload.totalSize,
    });
  }

  async function getSealedPayload(payloadDigest) {
    if (!isDigestString(payloadDigest)) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
        ARTIFACT_PAYLOAD_MESSAGE.DIGEST_FORMAT_INVALID,
      );
    }
    const payloadRow = await readPayloadRow(payloadDigest);
    if (!payloadRow) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_MISSING,
        {payloadDigest},
      );
    }
    if (payloadRow.state !== ARTIFACT_PAYLOAD_STATE.SEALED) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_UNSEALED,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_UNSEALED,
        {payloadDigest, state: payloadRow.state},
      );
    }
    const bytes = await readVerifiedPayloadBytes(payloadRow);
    return Object.freeze({
      artifactDigest: payloadRow.artifact_digest,
      bytes,
      mediaType: payloadRow.media_type,
      totalSize: Number(payloadRow.total_size),
    });
  }

  async function findSealedPayloadByArtifactDigest(artifactDigest) {
    if (!isDigestString(artifactDigest)) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
        ARTIFACT_PAYLOAD_MESSAGE.DIGEST_FORMAT_INVALID,
      );
    }
    const artifactRows = await readOwnerFactRows(
      PAYLOAD_TABLE, SELECT_PAYLOADS_BY_ARTIFACT_SQL, [artifactDigest]);
    const sealedRows = artifactRows
      .filter((row) => row.state === ARTIFACT_PAYLOAD_STATE.SEALED)
      .sort(newestSealedFirst);
    if (sealedRows.length === 0) {
      return Object.freeze({found: false});
    }
    const newest = sealedRows[0];
    return Object.freeze({
      found: true,
      payload: Object.freeze({
        artifactDigest: newest.artifact_digest,
        chunkCount: Number(newest.chunk_count),
        createdAt: Number(newest.created_at),
        mediaType: newest.media_type,
        payloadDigest: newest.payload_digest,
        sealedAt: Number(newest.sealed_at),
        totalSize: Number(newest.total_size),
      }),
    });
  }

  return Object.freeze({
    beginStagedPayload,
    chunkSizeBytes,
    findSealedPayloadByArtifactDigest,
    getSealedPayload,
    maxPayloadBytes,
    putPayload,
    putStagedChunk,
    reclaimAbandonedUploads,
    sealStagedPayload,
  });
}

export {
  ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ArtifactPayloadStoreError,
  createArtifactPayloadStore,
};
