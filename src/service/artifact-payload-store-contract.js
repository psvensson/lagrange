/**
 * Constants, typed errors, and pure validation/encoding helpers for the
 * cluster-owned artifact payload store (src/service/artifact-payload-store.js).
 */

import {createHash} from 'node:crypto';
import {ARTIFACT_PAYLOAD_STATE} from
  '../bootstrap/system-table-artifact-schema-definitions.js';
import {
  extractTransientWriteRetryAfterMs,
  isTransientWriteFailure,
  resolveTransientWriteReason,
} from '../partition/partition-write-kernel.js';

const ARTIFACT_PAYLOAD_KIB = 1024;
// 256 KiB raw chunks encode to ~350 KiB JSON proposals and ~467 KiB
// double-base64 Raft AppendEntries wire frames. Even a worst-case raft-rs
// multi-entry catch-up MsgAppend at DEFAULT_MAX_SIZE_PER_MSG (1 MiB raw ->
// ~1.34 MiB wire) stays strictly below SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES
// (1.75 MiB) so concurrent BACKGROUND control-plane writes (service_revisions,
// service_packages) and user SQL RPCs are never backpressured by artifact
// replication. All new writes use 256 KiB; the store's single layout validator
// also verifies earlier format-revision-1 (1 MiB) sealed records and preserves
// same-digest idempotency without mixing chunk layouts into any upload.
const ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES =
  256 * ARTIFACT_PAYLOAD_KIB;
const ARTIFACT_PAYLOAD_ONE_MIB_CHUNK_SIZE_BYTES =
  ARTIFACT_PAYLOAD_KIB * ARTIFACT_PAYLOAD_KIB;
const ARTIFACT_PAYLOAD_SUPPORTED_SEALED_CHUNK_SIZES_BYTES = Object.freeze([
  ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  ARTIFACT_PAYLOAD_ONE_MIB_CHUNK_SIZE_BYTES,
]);
const ARTIFACT_PAYLOAD_DEFAULT_MAX_BYTES =
  256 * ARTIFACT_PAYLOAD_KIB * ARTIFACT_PAYLOAD_KIB;
const ARTIFACT_PAYLOAD_DEFAULT_MAX_PENDING_UPLOADS = 32;
const ARTIFACT_PAYLOAD_DEFAULT_MAX_PENDING_UPLOAD_BYTES =
  512 * ARTIFACT_PAYLOAD_KIB * ARTIFACT_PAYLOAD_KIB;
const ARTIFACT_PAYLOAD_DEFAULT_RECLAIM_MAX_COUNT = 32;
const ARTIFACT_PAYLOAD_MAX_RECLAIM_LIMIT = 256;
const ARTIFACT_PAYLOAD_DEFAULT_RECLAIM_MIN_AGE_MS = 15 * 60 * 1000;

const ARTIFACT_PAYLOAD_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const CANONICAL_BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/u;
const ARTIFACT_PAYLOAD_HASH_ALGORITHM = 'sha256';
const ARTIFACT_PAYLOAD_DIGEST_PREFIX = 'sha256:';
const ARTIFACT_PAYLOAD_HEX_ENCODING = 'hex';
const ARTIFACT_PAYLOAD_BASE64_ENCODING = 'base64';
const ARTIFACT_PAYLOAD_SQL_QUOTE_ESCAPE = '\'\'';
const ARTIFACT_PAYLOAD_STORE_ERROR_NAME = 'ArtifactPayloadStoreError';
const TYPE_NUMBER = 'number';
const TYPE_STRING = 'string';
const WRITE_UNAVAILABLE_REASON = 'write_unavailable';

const ARTIFACT_PAYLOAD_ERROR_CODE = Object.freeze({
  CHUNK_DIGEST_MISMATCH: 'artifact_payload_chunk_digest_mismatch',
  CHUNK_MISSING: 'artifact_payload_chunk_missing',
  CHUNK_SIZE_MISMATCH: 'artifact_payload_chunk_size_mismatch',
  CONFLICTING_PAYLOAD: 'artifact_payload_conflicting_payload',
  DIGEST_FORMAT_INVALID: 'artifact_payload_digest_format_invalid',
  INVALID_ARGUMENT: 'artifact_payload_invalid_argument',
  PAYLOAD_DIGEST_MISMATCH: 'artifact_payload_digest_mismatch',
  PAYLOAD_MISSING: 'artifact_payload_missing',
  PAYLOAD_OVERSIZED: 'artifact_payload_oversized',
  PAYLOAD_RECLAIMING: 'artifact_payload_reclaiming',
  PAYLOAD_SIZE_MISMATCH: 'artifact_payload_size_mismatch',
  PAYLOAD_UNSEALED: 'artifact_payload_unsealed',
  PENDING_UPLOAD_LIMIT_EXCEEDED:
    'artifact_payload_pending_upload_limit_exceeded',
  QUERY_FAILED: 'artifact_payload_query_failed',
  SEAL_FAILED: 'artifact_payload_seal_failed',
  // The artifact partitions' owner fact is unavailable: retryable, never an
  // absence conclusion. The lifecycle classifies it as STORE_UNAVAILABLE.
  STORE_UNAVAILABLE: 'artifact_payload_store_unavailable',
});

const ARTIFACT_PAYLOAD_MESSAGE = Object.freeze({
  BYTES_REQUIRED:
    'putPayload requires non-empty bytes as a Buffer or Uint8Array',
  CHUNK_BASE64_INVALID:
    'chunk_bytes must be a non-empty canonical base64 string',
  CHUNK_CONFLICT:
    'an existing chunk row conflicts with the payload chunk layout',
  CHUNK_COUNT_INVALID:
    'chunk_count must match the deterministic chunk layout for total_size',
  CHUNK_DIGEST_MISMATCH:
    'a chunk fails digest verification over its decoded bytes',
  CHUNK_MISSING: 'a payload chunk row is missing',
  CHUNK_NUMBER_INVALID:
    'chunk_number must be an integer within [0, chunk_count)',
  CHUNK_SIZE_INVALID: 'chunk_size must be a positive safe integer',
  CHUNK_SIZE_MISMATCH:
    'a chunk decoded size differs from its expected chunk size',
  CONSTRUCTOR_REQUIRES:
    'createArtifactPayloadStore requires executeInternal and ' +
    'readLeaderRows functions',
  DIGEST_FORMAT_INVALID:
    'digest must use the sha256:<64 lowercase hex> format',
  INPUT_DIGEST_MISMATCH:
    'the provided bytes do not hash to the claimed payload digest',
  INSERT_NOT_APPLIED:
    'the payload row insert was acknowledged without applying one row',
  MEDIA_TYPE_REQUIRED: 'artifact payload requires a non-empty media type',
  OWNER_FACT_UNAVAILABLE:
    'the artifact payload owner fact is unavailable',
  PAYLOAD_CONFLICT:
    'an existing payload row conflicts with the requested identity',
  PAYLOAD_DIGEST_MISMATCH:
    'the reassembled payload fails digest verification',
  PAYLOAD_MISSING: 'no payload row exists for the requested digest',
  PAYLOAD_OVERSIZED: 'the payload exceeds the configured byte bound',
  PAYLOAD_RECLAIMING:
    'the payload row is actively being reclaimed and cannot accept writes',
  PAYLOAD_SIZE_MISMATCH:
    'the stored payload size differs from the sealed metadata',
  PAYLOAD_UNSEALED: 'the payload row exists but is not SEALED',
  PENDING_UPLOAD_LIMIT_EXCEEDED:
    'pending unsealed uploads exceed the configured bound',
  QUERY_FAILED: 'artifact payload store query failed',
  RECLAIM_LIMIT_INVALID:
    'maxReclaimCount must be a bounded positive safe integer',
  RECLAIM_MIN_AGE_INVALID:
    'minAgeMs must be a non-negative safe integer',
  SEALED_LOG: 'artifact payload sealed',
  SEAL_NOT_APPLIED:
    'the guarded seal applied no row and the payload is not SEALED',
  TOTAL_SIZE_INVALID: 'total_size must be a positive safe integer',
});

class ArtifactPayloadStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = ARTIFACT_PAYLOAD_STORE_ERROR_NAME;
    this.code = code;
    // `detail` is the one spelling a lifecycle failure projection reads
    // (service-lifecycle-command-failure.js describeFailure).
    this.detail = Object.freeze({...details});
  }
}

function failTyped(code, message, details) {
  throw new ArtifactPayloadStoreError(code, message, details);
}

function sqlLiteral(value) {
  return typeof value === TYPE_NUMBER && Number.isFinite(value) ?
    String(value) :
    `'${String(value).replace(/'/gu, ARTIFACT_PAYLOAD_SQL_QUOTE_ESCAPE)}'`;
}

function sha256DigestOf(bytes) {
  return ARTIFACT_PAYLOAD_DIGEST_PREFIX +
    createHash(ARTIFACT_PAYLOAD_HASH_ALGORITHM)
      .update(bytes)
      .digest(ARTIFACT_PAYLOAD_HEX_ENCODING);
}

function isDigestString(value) {
  return typeof value === TYPE_STRING &&
    ARTIFACT_PAYLOAD_DIGEST_PATTERN.test(value);
}

function parseNonNegativeInt(value) {
  if (typeof value === TYPE_NUMBER) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === TYPE_STRING && NON_NEGATIVE_INT_PATTERN.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function toPayloadBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) {
    return bytes;
  }
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return null;
}

function buildChunkLayout(buffer, chunkSizeBytes) {
  const chunkCount = Math.ceil(buffer.length / chunkSizeBytes);
  const chunks = [];
  for (let index = 0; index < chunkCount; index += 1) {
    const chunkBytes = buffer.subarray(
      index * chunkSizeBytes,
      Math.min((index + 1) * chunkSizeBytes, buffer.length),
    );
    chunks.push({
      chunkBytes,
      chunkDigest: sha256DigestOf(chunkBytes),
      chunkNumber: index,
      chunkSize: chunkBytes.length,
    });
  }
  return chunks;
}

function resolveSupportedSealedChunkSizes(chunkSizeBytes) {
  return chunkSizeBytes === ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES ?
    ARTIFACT_PAYLOAD_SUPPORTED_SEALED_CHUNK_SIZES_BYTES :
    Object.freeze([chunkSizeBytes]);
}

function resolvePayloadChunkLayout(totalSize, chunkCount, allowedChunkSizesBytes) {
  const parsedTotalSize = parseNonNegativeInt(totalSize);
  const parsedChunkCount = parseNonNegativeInt(chunkCount);
  if (parsedTotalSize === null || parsedTotalSize < 1 ||
      parsedChunkCount === null || parsedChunkCount < 1) {
    return null;
  }
  for (const candidateChunkSize of allowedChunkSizesBytes) {
    if (Math.ceil(parsedTotalSize / candidateChunkSize) === parsedChunkCount) {
      return Object.freeze({
        chunkCount: parsedChunkCount,
        chunkSizeBytes: candidateChunkSize,
        totalSize: parsedTotalSize,
      });
    }
  }
  return null;
}

function expectedChunkSize(totalSize, chunkCount, chunkSizeBytes, chunkNumber) {
  return chunkNumber < chunkCount - 1 ?
    chunkSizeBytes :
    totalSize - (chunkNumber * chunkSizeBytes);
}

function decodeCanonicalBase64(chunkBytes, chunkSize, chunkNumber, payloadDigest) {
  if (typeof chunkBytes !== TYPE_STRING ||
      chunkBytes.length === 0 ||
      !CANONICAL_BASE64_PATTERN.test(chunkBytes)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_BASE64_INVALID,
      {chunkNumber, payloadDigest},
    );
  }
  const decoded = Buffer.from(chunkBytes, ARTIFACT_PAYLOAD_BASE64_ENCODING);
  if (decoded.toString(ARTIFACT_PAYLOAD_BASE64_ENCODING) !== chunkBytes) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_BASE64_INVALID,
      {chunkNumber, payloadDigest},
    );
  }
  if (decoded.length !== chunkSize) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_SIZE_MISMATCH,
      {
        actualSize: decoded.length,
        chunkNumber,
        expectedSize: chunkSize,
        payloadDigest,
      },
    );
  }
  return decoded;
}

function payloadCoreIdentityConflicts(row, identity) {
  return row.artifact_digest !== identity.artifactDigest ||
    row.media_type !== identity.mediaType ||
    Number(row.total_size) !== identity.totalSize;
}

function payloadIdentityConflicts(row, identity) {
  return payloadCoreIdentityConflicts(row, identity) ||
    Number(row.chunk_count) !== identity.chunkCount;
}

function projectPayloadRow(row) {
  return Object.freeze({
    artifactDigest: row.artifact_digest,
    chunkCount: Number(row.chunk_count),
    createdAt: Number(row.created_at),
    mediaType: row.media_type,
    payloadDigest: row.payload_digest,
    sealedAt: Number(row.sealed_at),
    state: row.state,
    totalSize: Number(row.total_size),
  });
}

function newestSealedFirst(left, right) {
  return (Number(right.sealed_at) - Number(left.sealed_at)) ||
    (Number(right.created_at) - Number(left.created_at)) ||
    (left.payload_digest < right.payload_digest ? 1 : -1);
}

function oldestUploadingFirst(left, right) {
  return (Number(left.created_at) - Number(right.created_at)) ||
    (left.payload_digest < right.payload_digest ? -1 : 1);
}

function requirePositiveInt(value, message) {
  if (!Number.isSafeInteger(value) || value < 1) {
    failTyped(ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT, message);
  }
  return value;
}

function requireMediaType(mediaType) {
  if (typeof mediaType !== TYPE_STRING || mediaType.length === 0) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.MEDIA_TYPE_REQUIRED,
    );
  }
  return mediaType;
}

function validateBeginRequest(
  request,
  chunkSizeBytes,
  maxPayloadBytes,
  supportedChunkSizesBytes = resolveSupportedSealedChunkSizes(chunkSizeBytes),
) {
  if (!isDigestString(request.payloadDigest) ||
      !isDigestString(request.artifactDigest)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
      ARTIFACT_PAYLOAD_MESSAGE.DIGEST_FORMAT_INVALID,
    );
  }
  const mediaType = requireMediaType(request.mediaType);
  const totalSize = requirePositiveInt(
    request.totalSize,
    ARTIFACT_PAYLOAD_MESSAGE.TOTAL_SIZE_INVALID,
  );
  if (totalSize > maxPayloadBytes) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_OVERSIZED,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_OVERSIZED,
      {maxPayloadBytes, totalSize},
    );
  }
  const expectedWriteChunkCount = Math.ceil(totalSize / chunkSizeBytes);
  const matchedLayout = Number.isSafeInteger(request.chunkCount) ?
    resolvePayloadChunkLayout(
      totalSize, request.chunkCount, supportedChunkSizesBytes,
    ) :
    null;
  if (!matchedLayout) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_COUNT_INVALID,
      {chunkCount: request.chunkCount, expectedChunkCount: expectedWriteChunkCount},
    );
  }
  return {
    artifactDigest: request.artifactDigest,
    chunkCount: request.chunkCount,
    expectedWriteChunkCount,
    mediaType,
    payloadDigest: request.payloadDigest,
    totalSize,
  };
}

function validateStagedChunkRequest(request) {
  if (!isDigestString(request.payloadDigest) ||
      !isDigestString(request.artifactDigest) ||
      !isDigestString(request.chunkDigest)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
      ARTIFACT_PAYLOAD_MESSAGE.DIGEST_FORMAT_INVALID,
    );
  }
  if (!Number.isSafeInteger(request.chunkNumber) || request.chunkNumber < 0) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_NUMBER_INVALID,
      {chunkNumber: request.chunkNumber, payloadDigest: request.payloadDigest},
    );
  }
  const chunkSize = requirePositiveInt(
    request.chunkSize,
    ARTIFACT_PAYLOAD_MESSAGE.CHUNK_SIZE_INVALID,
  );
  const decoded = decodeCanonicalBase64(
    request.chunkBytes,
    chunkSize,
    request.chunkNumber,
    request.payloadDigest,
  );
  if (sha256DigestOf(decoded) !== request.chunkDigest) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_DIGEST_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_DIGEST_MISMATCH,
      {chunkNumber: request.chunkNumber, payloadDigest: request.payloadDigest},
    );
  }
  return {
    artifactDigest: request.artifactDigest,
    chunkBase64: request.chunkBytes,
    chunkBytes: decoded,
    chunkDigest: request.chunkDigest,
    chunkNumber: request.chunkNumber,
    chunkSize,
    payloadDigest: request.payloadDigest,
  };
}

function validateSealRequest(request) {
  if (!isDigestString(request.payloadDigest) ||
      !isDigestString(request.artifactDigest)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
      ARTIFACT_PAYLOAD_MESSAGE.DIGEST_FORMAT_INVALID,
    );
  }
  const totalSize = request.totalSize === undefined ?
    undefined :
    requirePositiveInt(
      request.totalSize,
      ARTIFACT_PAYLOAD_MESSAGE.TOTAL_SIZE_INVALID,
    );
  const chunkCount = request.chunkCount === undefined ?
    undefined :
    requirePositiveInt(
      request.chunkCount,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_COUNT_INVALID,
    );
  const mediaType = request.mediaType === undefined ?
    undefined :
    requireMediaType(request.mediaType);
  return {
    artifactDigest: request.artifactDigest,
    chunkCount,
    mediaType,
    payloadDigest: request.payloadDigest,
    totalSize,
  };
}

function validateReclaimRequest(request = {}) {
  const payloadDigest = request.payloadDigest;
  if (payloadDigest !== undefined && !isDigestString(payloadDigest)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
      ARTIFACT_PAYLOAD_MESSAGE.DIGEST_FORMAT_INVALID,
    );
  }
  const minAgeMs = request.minAgeMs === undefined ?
    ARTIFACT_PAYLOAD_DEFAULT_RECLAIM_MIN_AGE_MS :
    request.minAgeMs;
  if (!Number.isSafeInteger(minAgeMs) || minAgeMs < 0) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.RECLAIM_MIN_AGE_INVALID,
    );
  }
  const maxReclaimCount = request.maxReclaimCount === undefined ?
    ARTIFACT_PAYLOAD_DEFAULT_RECLAIM_MAX_COUNT :
    request.maxReclaimCount;
  if (!Number.isSafeInteger(maxReclaimCount) ||
      maxReclaimCount < 1 ||
      maxReclaimCount > ARTIFACT_PAYLOAD_MAX_RECLAIM_LIMIT) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.RECLAIM_LIMIT_INVALID,
    );
  }
  return {maxReclaimCount, minAgeMs, payloadDigest};
}

function validatePutRequest(request, maxPayloadBytes) {
  if (!isDigestString(request.payloadDigest) ||
      !isDigestString(request.artifactDigest)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.DIGEST_FORMAT_INVALID,
      ARTIFACT_PAYLOAD_MESSAGE.DIGEST_FORMAT_INVALID,
    );
  }
  requireMediaType(request.mediaType);
  const buffer = toPayloadBuffer(request.bytes);
  if (!buffer || buffer.length === 0) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.BYTES_REQUIRED,
    );
  }
  const computedDigest = sha256DigestOf(buffer);
  if (computedDigest !== request.payloadDigest) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_DIGEST_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.INPUT_DIGEST_MISMATCH,
      {computedDigest, payloadDigest: request.payloadDigest},
    );
  }
  if (buffer.length > maxPayloadBytes) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_OVERSIZED,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_OVERSIZED,
      {maxPayloadBytes, totalSize: buffer.length},
    );
  }
  return buffer;
}

function isTransientWriteResult(result) {
  return isTransientWriteFailure(result, {carriesEntryId: true});
}

function transientWriteReasonOf(result) {
  return resolveTransientWriteReason(result, WRITE_UNAVAILABLE_REASON);
}

function transientWriteDetailsOf(result) {
  const details = {reason: transientWriteReasonOf(result)};
  const retryAfterMs = extractTransientWriteRetryAfterMs(result);
  if (retryAfterMs !== null) {
    details.retryAfterMs = retryAfterMs;
  }
  return details;
}

function failTransientWriteIfRetryable(failure) {
  if (isTransientWriteResult(failure)) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
      ARTIFACT_PAYLOAD_MESSAGE.OWNER_FACT_UNAVAILABLE,
      transientWriteDetailsOf(failure),
    );
  }
}

function requireVerifiedChunkBytes(chunkRow, chunkNumber, payloadDigest, layout) {
  if (!chunkRow || parseNonNegativeInt(chunkRow.chunk_number) !== chunkNumber) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_MISSING,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_MISSING,
      {chunkNumber, payloadDigest},
    );
  }
  const storedSize = parseNonNegativeInt(chunkRow.chunk_size);
  if (storedSize === null || storedSize < 1) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_SIZE_MISMATCH,
      {chunkNumber, payloadDigest},
    );
  }
  const decoded = decodeCanonicalBase64(
    chunkRow.chunk_bytes_base64, storedSize, chunkNumber, payloadDigest,
  );
  if (sha256DigestOf(decoded) !== chunkRow.chunk_digest) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_DIGEST_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_DIGEST_MISMATCH,
      {chunkNumber, payloadDigest},
    );
  }
  if (storedSize !== layout.expectedSize) {
    const isPayloadTotalMismatch =
      layout.isFinalChunk && storedSize <= layout.chunkSizeBytes;
    failTyped(
      isPayloadTotalMismatch ?
        ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH :
        ARTIFACT_PAYLOAD_ERROR_CODE.CHUNK_SIZE_MISMATCH,
      isPayloadTotalMismatch ?
        ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_SIZE_MISMATCH :
        ARTIFACT_PAYLOAD_MESSAGE.CHUNK_SIZE_MISMATCH,
      {actualSize: storedSize, chunkNumber, expectedSize: layout.expectedSize, payloadDigest},
    );
  }
  return decoded;
}

function assertWriteLayoutChunkCount(identity) {
  if (identity.chunkCount !== identity.expectedWriteChunkCount) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_COUNT_INVALID,
      {
        chunkCount: identity.chunkCount,
        expectedChunkCount: identity.expectedWriteChunkCount,
      },
    );
  }
}

function assertSealedRowSealMatches(payloadRow, request, supportedChunkSizesBytes) {
  if (!resolvePayloadChunkLayout(
    payloadRow.total_size, payloadRow.chunk_count, supportedChunkSizesBytes,
  )) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_SIZE_MISMATCH,
      {
        expectedChunkCount: Number(payloadRow.chunk_count),
        payloadDigest: request.payloadDigest,
        totalSize: Number(payloadRow.total_size),
      },
    );
  }
  if (request.chunkCount !== undefined && !resolvePayloadChunkLayout(
    payloadRow.total_size, request.chunkCount, supportedChunkSizesBytes,
  )) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
      {payloadDigest: request.payloadDigest},
    );
  }
}

function assertSealRowMatches(payloadRow, request, supportedChunkSizesBytes) {
  const coreMismatch =
    payloadRow.artifact_digest !== request.artifactDigest ||
    (request.totalSize !== undefined &&
      Number(payloadRow.total_size) !== request.totalSize) ||
    (request.mediaType !== undefined &&
      payloadRow.media_type !== request.mediaType);
  if (coreMismatch) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
      {payloadDigest: request.payloadDigest},
    );
  }
  if (payloadRow.state === ARTIFACT_PAYLOAD_STATE.SEALED) {
    assertSealedRowSealMatches(payloadRow, request, supportedChunkSizesBytes);
    return;
  }
  if (request.chunkCount !== undefined &&
      Number(payloadRow.chunk_count) !== request.chunkCount) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
      {payloadDigest: request.payloadDigest},
    );
  }
}

function assertChunkRowFitsPayload(
  payloadRow,
  chunk,
  writeChunkSizeBytes,
  supportedChunkSizesBytes,
) {
  if (payloadRow.artifact_digest !== chunk.artifactDigest) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
      {artifactDigest: chunk.artifactDigest, payloadDigest: chunk.payloadDigest},
    );
  }
  const allowedChunkSizes = payloadRow.state === ARTIFACT_PAYLOAD_STATE.SEALED ?
    supportedChunkSizesBytes :
    [writeChunkSizeBytes];
  const layout = resolvePayloadChunkLayout(
    payloadRow.total_size, payloadRow.chunk_count, allowedChunkSizes,
  );
  if (!layout) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_CONFLICT,
      {payloadDigest: chunk.payloadDigest},
    );
  }
  if (chunk.chunkNumber >= layout.chunkCount) {
    failTyped(
      ARTIFACT_PAYLOAD_ERROR_CODE.INVALID_ARGUMENT,
      ARTIFACT_PAYLOAD_MESSAGE.CHUNK_NUMBER_INVALID,
      {
        chunkCount: layout.chunkCount,
        chunkNumber: chunk.chunkNumber,
        payloadDigest: chunk.payloadDigest,
      },
    );
  }
  const expectedSize = expectedChunkSize(
    layout.totalSize, layout.chunkCount, layout.chunkSizeBytes, chunk.chunkNumber,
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

export {
  ARTIFACT_PAYLOAD_BASE64_ENCODING,
  ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  ARTIFACT_PAYLOAD_DEFAULT_MAX_BYTES,
  ARTIFACT_PAYLOAD_DEFAULT_MAX_PENDING_UPLOADS,
  ARTIFACT_PAYLOAD_DEFAULT_MAX_PENDING_UPLOAD_BYTES,
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ARTIFACT_PAYLOAD_MESSAGE,
  ArtifactPayloadStoreError,
  assertChunkRowFitsPayload,
  assertSealRowMatches,
  assertWriteLayoutChunkCount,
  buildChunkLayout,
  expectedChunkSize,
  failTransientWriteIfRetryable,
  failTyped,
  isDigestString,
  newestSealedFirst,
  oldestUploadingFirst,
  parseNonNegativeInt,
  payloadCoreIdentityConflicts,
  payloadIdentityConflicts,
  projectPayloadRow,
  requireVerifiedChunkBytes,
  resolvePayloadChunkLayout,
  resolveSupportedSealedChunkSizes,
  sha256DigestOf,
  sqlLiteral,
  validateBeginRequest,
  validatePutRequest,
  validateReclaimRequest,
  validateSealRequest,
  validateStagedChunkRequest,
};
