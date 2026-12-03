/**
 * Cluster-owned artifact payload store (brief
 * docs/development/cluster-owned-artifacts-parallel-dispatch-brief.md §1):
 * the sole chunked write / seal / verified-read / reclaim owner for the
 * internal `artifact_payloads` + `artifact_payload_chunks` system tables.
 *
 * All persistence goes through the injected `executeInternal(sql, params)`
 * executor on the NORMAL replicated write path — no filesystem, no CDC or
 * system-table-cache reads, no separate blob store. Chunk bytes ride as
 * base64 TEXT because Raft log entries are JSON-serialized and raw binary
 * SQL parameters do not survive replication; every digest is computed
 * over the DECODED bytes.
 *
 * Write discipline: a duplicate-key INSERT on a replicated table surfaces as
 * an opaque participant failure, never a clean constraint error, so no
 * caught INSERT error is ever trusted to mean "already exists" — the row
 * is re-read and compared instead. Sealing is a guarded single-row UPDATE
 * (state UPLOADING -> SEALED) verified by re-read, so byte-identical
 * retries converge to SEALED from any interruption point while a
 * conflicting retry fails closed with a typed error.
 */

import {SYSTEM_TABLE_NAME} from
  '../bootstrap/system-table-schemas-constants.js';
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
  buildChunkLayout,
  expectedChunkSize,
  failTyped,
  isDigestString,
  newestSealedFirst,
  oldestUploadingFirst,
  parseNonNegativeInt,
  payloadIdentityConflicts,
  projectPayloadRow,
  sha256DigestOf,
  sqlLiteral,
  validateBeginRequest,
  validatePutRequest,
  validateReclaimRequest,
  validateSealRequest,
  validateStagedChunkRequest,
} from './artifact-payload-store-contract.js';

const PAYLOAD_TABLE = SYSTEM_TABLE_NAME.ARTIFACT_PAYLOADS;
const CHUNK_TABLE = SYSTEM_TABLE_NAME.ARTIFACT_PAYLOAD_CHUNKS;
const PAYLOAD_COLUMN_LIST =
  'payload_digest, artifact_digest, media_type, total_size, ' +
  'chunk_count, state, created_at, sealed_at';
const CHUNK_COLUMN_LIST =
  'payload_digest, chunk_number, chunk_digest, chunk_size, ' +
  'chunk_bytes_base64';

const SELECT_PAYLOAD_SQL =
  `SELECT ${PAYLOAD_COLUMN_LIST} FROM ${PAYLOAD_TABLE} ` +
  'WHERE payload_digest = $1';
const SELECT_PAYLOADS_BY_ARTIFACT_SQL =
  `SELECT ${PAYLOAD_COLUMN_LIST} FROM ${PAYLOAD_TABLE} ` +
  'WHERE artifact_digest = $1';
const SELECT_PAYLOADS_BY_STATE_SQL =
  `SELECT ${PAYLOAD_COLUMN_LIST} FROM ${PAYLOAD_TABLE} ` +
  'WHERE state = $1';
const INSERT_PAYLOAD_SQL =
  `INSERT INTO ${PAYLOAD_TABLE} (${PAYLOAD_COLUMN_LIST}) ` +
  'VALUES ($1, $2, $3, $4, $5, $6, $7, $8)';
const SEAL_PAYLOAD_SQL =
  `UPDATE ${PAYLOAD_TABLE} SET state = $1, sealed_at = $2 ` +
  'WHERE payload_digest = $3 AND state = $4';
const MARK_PAYLOAD_RECLAIMING_SQL =
  `UPDATE ${PAYLOAD_TABLE} SET state = $1 ` +
  'WHERE payload_digest = $2 AND state = $3';
const DELETE_RECLAIMING_PAYLOAD_SQL =
  `DELETE FROM ${PAYLOAD_TABLE} WHERE payload_digest = $1 AND state = $2`;
const SELECT_CHUNK_SQL =
  `SELECT ${CHUNK_COLUMN_LIST} FROM ${CHUNK_TABLE} ` +
  'WHERE payload_digest = $1 AND chunk_number = $2';
// The multi-row chunk read DELIBERATELY does not project payload_digest:
// the engine serves single-table system-table selects whose projection
// includes the table's primary-key field from the node-local
// authoritative view, which merges rows keyed by that single field - and
// that would collapse every chunk row into one per payload. Omitting the
// key (the caller already holds it) keeps this read on the normal
// partition read path that returns every row.
const SELECT_CHUNKS_SQL =
  'SELECT chunk_number, chunk_digest, chunk_size, chunk_bytes_base64 ' +
  `FROM ${CHUNK_TABLE} ` +
  'WHERE payload_digest = $1 ORDER BY chunk_number';
const INSERT_CHUNK_SQL =
  `INSERT INTO ${CHUNK_TABLE} (${CHUNK_COLUMN_LIST}) ` +
  'VALUES ($1, $2, $3, $4, $5)';
const DELETE_PAYLOAD_CHUNKS_SQL =
  `DELETE FROM ${CHUNK_TABLE} WHERE payload_digest = $1`;

const TYPE_FUNCTION = 'function';
const SQL_PARAM_PATTERN = /\$(\d+)/gu;

function resultRows(result) {
  return result?.results || result?.rows || [];
}

function positiveIntOrDefault(value, defaultValue) {
  return Number.isInteger(value) && value > 0 ? value : defaultValue;
}

function renderParamsInline(sql, params) {
  return sql.replace(SQL_PARAM_PATTERN, (_match, rawIndex) => {
    const paramIndex = Number(rawIndex) - 1;
    if (paramIndex < 0 || paramIndex >= params.length) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
        ARTIFACT_PAYLOAD_MESSAGE.QUERY_FAILED,
      );
    }
    return sqlLiteral(params[paramIndex]);
  });
}

function chunkNumberSortKey(row) {
  const parsed = parseNonNegativeInt(row?.chunk_number);
  return parsed === null ? Number.MAX_SAFE_INTEGER : parsed;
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
  const {executeInternal, nowProvider = Date.now} = options;
  if (typeof executeInternal !== TYPE_FUNCTION) {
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
  };
}

/**
 * Create the artifact payload store owner.
 *
 * @param {object} options {executeInternal (required), nowProvider,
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
  } = config;

  async function runQuery(sql, params) {
    const result = await executeInternal(
      renderParamsInline(sql, params), []);
    if (result?.success === false) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
        result?.error || ARTIFACT_PAYLOAD_MESSAGE.QUERY_FAILED,
      );
    }
    return result;
  }

  const activeReclaims = new Set();

  async function readPayloadRow(payloadDigest) {
    const result = await runQuery(SELECT_PAYLOAD_SQL, [payloadDigest]);
    return resultRows(result)[0] || null;
  }

  async function readPayloadsByState(state) {
    const result = await runQuery(SELECT_PAYLOADS_BY_STATE_SQL, [state]);
    return resultRows(result);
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
    const result = await runQuery(
      SELECT_CHUNK_SQL, [payloadDigest, chunkNumber],
    );
    return resultRows(result)[0] || null;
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

  async function insertOrAdoptUploadingRow(identity) {
    try {
      await runQuery(INSERT_PAYLOAD_SQL, [
        identity.payloadDigest,
        identity.artifactDigest,
        identity.mediaType,
        identity.totalSize,
        identity.chunkCount,
        ARTIFACT_PAYLOAD_STATE.UPLOADING,
        Number(nowProvider()),
        0,
      ]);
    } catch (insertError) {
      const concurrent = await readPayloadRow(identity.payloadDigest);
      if (!concurrent) {
        throw insertError;
      }
      assertPayloadWritableOrSealed(concurrent, identity.payloadDigest);
      return requireIdentityMatch(concurrent, identity);
    }
    const written = await readPayloadRow(identity.payloadDigest);
    if (!written) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.QUERY_FAILED,
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_ROW_UNREADABLE,
        {payloadDigest: identity.payloadDigest},
      );
    }
    assertPayloadWritableOrSealed(written, identity.payloadDigest);
    return requireIdentityMatch(written, identity);
  }

  async function writeChunkIdempotently(chunk) {
    try {
      await runQuery(INSERT_CHUNK_SQL, [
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
    const result = await runQuery(SELECT_CHUNKS_SQL, [payloadDigest]);
    // Re-establish numeric chunk ordering in JS because distributed ORDER BY
    // compares as strings (10 sorts before 2).
    const chunkRows = resultRows(result).slice().sort(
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

  async function sealPayloadRow(payloadDigest) {
    await runQuery(SEAL_PAYLOAD_SQL, [
      ARTIFACT_PAYLOAD_STATE.SEALED,
      Number(nowProvider()),
      payloadDigest,
      ARTIFACT_PAYLOAD_STATE.UPLOADING,
    ]);
    const sealed = await readPayloadRow(payloadDigest);
    if (!sealed || sealed.state !== ARTIFACT_PAYLOAD_STATE.SEALED) {
      failTyped(
        ARTIFACT_PAYLOAD_ERROR_CODE.SEAL_FAILED,
        ARTIFACT_PAYLOAD_MESSAGE.SEAL_UNVERIFIED,
        {payloadDigest},
      );
    }
    return sealed;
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
    const sealedRow = await sealPayloadRow(validated.payloadDigest);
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
        await runQuery(MARK_PAYLOAD_RECLAIMING_SQL, [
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
      await runQuery(DELETE_PAYLOAD_CHUNKS_SQL, [digest]);
      await runQuery(DELETE_RECLAIMING_PAYLOAD_SQL, [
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
    const result = await runQuery(
      SELECT_PAYLOADS_BY_ARTIFACT_SQL, [artifactDigest],
    );
    const sealedRows = resultRows(result)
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
