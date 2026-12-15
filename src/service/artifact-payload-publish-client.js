/**
 * Canonical client helper for bounded chunked artifact publication over
 * `PUBLISH SERVICE ARTIFACT $1` (begin -> chunk[0..N-1] -> seal).
 *
 * Every RPC payload stays strictly bounded beneath MAX_LIFECYCLE_PAYLOAD_BYTES
 * (2 MiB, with 256 KiB raw chunks encoding to ~350 KiB base64 JSON).
 */

import {createHash} from 'node:crypto';

import {ARTIFACT_PAYLOAD_STATE} from
  '../bootstrap/system-table-artifact-schema-definitions.js';
import {
  MAX_LIFECYCLE_PAYLOAD_BYTES,
  PUBLISH_ARTIFACT_ACTION,
} from '../query/service-lifecycle-sql-contract.js';
import {
  ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES,
  parseNonNegativeInt,
} from './artifact-payload-store-contract.js';
import {createStoreUnavailableRetry} from './artifact-payload-publish-retry.js';

const PUBLISH_ARTIFACT_SQL = 'PUBLISH SERVICE ARTIFACT $1';
const PUBLISH_RPC_LABEL = Object.freeze({
  BEGIN: 'publish-begin',
  CHUNK_PREFIX: 'publish-chunk-',
  SEAL: 'publish-seal',
});
const DEFAULT_MEDIA_TYPE = 'application/wasm';
const HASH_ALGORITHM = 'sha256';
const HEX_ENCODING = 'hex';
const BASE64_ENCODING = 'base64';
const UTF8_ENCODING = 'utf8';
const SHA256_PREFIX = 'sha256:';
const TYPE_FUNCTION = 'function';
const TYPE_OBJECT = 'object';
const TYPE_STRING = 'string';

const PUBLISH_CLIENT_MESSAGE = Object.freeze({
  ARTIFACT_DIGEST_REQUIRED:
    'publishArtifactThroughLifecycleSql requires a non-empty artifactDigest',
  BYTES_REQUIRED:
    'publishArtifactThroughLifecycleSql requires non-empty Buffer or Uint8Array bytes',
  CHUNK_NUMBER_MISMATCH:
    'PUBLISH SERVICE ARTIFACT chunk response reported mismatched chunk_number',
  CHUNK_SIZE_INVALID:
    'publishArtifactThroughLifecycleSql requires a positive integer chunkSizeBytes',
  EXECUTE_REQUIRED:
    'publishArtifactThroughLifecycleSql requires an execute function',
  FRAME_LIMIT_EXCEEDED:
    'PUBLISH SERVICE ARTIFACT payload exceeds MAX_LIFECYCLE_PAYLOAD_BYTES',
  IDENTITY_MISMATCH:
    'PUBLISH SERVICE ARTIFACT response identity does not match request',
  PAYLOAD_DIGEST_MISMATCH:
    'declared payloadDigest does not match computed SHA-256 digest of bytes',
  ROW_REQUIRED: 'PUBLISH SERVICE ARTIFACT returned no result row',
  SEAL_STATE_UNVERIFIED:
    'PUBLISH SERVICE ARTIFACT seal did not return SEALED state',
  STATE_UNEXPECTED:
    'PUBLISH SERVICE ARTIFACT begin returned an unexpected state',
});

function sha256DigestOf(buffer) {
  return SHA256_PREFIX +
    createHash(HASH_ALGORITHM).update(buffer).digest(HEX_ENCODING);
}

function toPayloadBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return null;
}

function resolveValidatedPayload(bytes, declaredDigest) {
  const buffer = toPayloadBuffer(bytes);
  if (!buffer || buffer.length === 0) {
    throw new RangeError(PUBLISH_CLIENT_MESSAGE.BYTES_REQUIRED);
  }
  const computedDigest = sha256DigestOf(buffer);
  if (declaredDigest !== undefined && declaredDigest !== computedDigest) {
    throw new Error(PUBLISH_CLIENT_MESSAGE.PAYLOAD_DIGEST_MISMATCH);
  }
  return {buffer, payloadDigest: computedDigest};
}

function validatePublishClientRequest(request) {
  const {execute} = request;
  if (typeof execute !== TYPE_FUNCTION) {
    throw new TypeError(PUBLISH_CLIENT_MESSAGE.EXECUTE_REQUIRED);
  }
  if (typeof request.artifactDigest !== TYPE_STRING ||
      request.artifactDigest.length === 0) {
    throw new TypeError(PUBLISH_CLIENT_MESSAGE.ARTIFACT_DIGEST_REQUIRED);
  }
  const {buffer, payloadDigest} = resolveValidatedPayload(
    request.bytes, request.payloadDigest,
  );
  const chunkSizeBytes = request.chunkSizeBytes ??
    ARTIFACT_PAYLOAD_CHUNK_SIZE_BYTES;
  if (!Number.isSafeInteger(chunkSizeBytes) || chunkSizeBytes < 1) {
    throw new RangeError(PUBLISH_CLIENT_MESSAGE.CHUNK_SIZE_INVALID);
  }
  return {
    artifactDigest: request.artifactDigest,
    buffer,
    chunkCount: Math.ceil(buffer.length / chunkSizeBytes),
    chunkSizeBytes,
    descriptor: request.descriptor,
    execute,
    manifest: request.manifest,
    mediaType: request.mediaType || DEFAULT_MEDIA_TYPE,
    payloadDigest,
    // An injected retryExecute replaces the default exactly; the default
    // repeats only the typed store-unavailable outcome, within a bound.
    retryExecute: request.retryExecute ??
      createStoreUnavailableRetry(request.timeSource),
    totalSize: buffer.length,
  };
}

function formatPublishClientResult(row) {
  return Object.freeze({
    alreadySealed: row.already_sealed === true,
    artifactDigest: row.artifact_digest,
    chunkCount: Number(row.chunk_count),
    manifestDigest: row.manifest_digest ?? null,
    mediaType: row.media_type,
    packageId: row.package_id ?? null,
    payloadDigest: row.payload_digest,
    sealedAt: row.sealed_at ?? null,
    state: row.state,
    tenantId: row.tenant_id ?? null,
    totalSize: Number(row.total_size),
  });
}

function assertRowIdentityMatches(row, artifactDigest, payloadDigest) {
  if (row.artifact_digest !== artifactDigest ||
      row.payload_digest !== payloadDigest) {
    throw new Error(PUBLISH_CLIENT_MESSAGE.IDENTITY_MISMATCH);
  }
}

async function sendBoundedPublishRpc(params, payload, label) {
  const serialized = JSON.stringify(payload);
  if (Buffer.byteLength(serialized, UTF8_ENCODING) >
      MAX_LIFECYCLE_PAYLOAD_BYTES) {
    throw new RangeError(PUBLISH_CLIENT_MESSAGE.FRAME_LIMIT_EXCEEDED);
  }
  const result = await params.retryExecute(
    () => params.execute(PUBLISH_ARTIFACT_SQL, [serialized]),
    label,
  );
  const row = result?.rows?.[0];
  if (!row || typeof row !== TYPE_OBJECT) {
    throw new Error(PUBLISH_CLIENT_MESSAGE.ROW_REQUIRED);
  }
  return row;
}

async function uploadBoundedChunks(params) {
  for (let chunkNumber = 0; chunkNumber < params.chunkCount; chunkNumber += 1) {
    const start = chunkNumber * params.chunkSizeBytes;
    const end = Math.min(start + params.chunkSizeBytes, params.totalSize);
    const slice = params.buffer.subarray(start, end);
    const chunkRow = await sendBoundedPublishRpc(params, {
      action: PUBLISH_ARTIFACT_ACTION.CHUNK,
      artifact_digest: params.artifactDigest,
      chunk_bytes: slice.toString(BASE64_ENCODING),
      chunk_digest: sha256DigestOf(slice),
      chunk_number: chunkNumber,
      chunk_size: slice.length,
      payload_digest: params.payloadDigest,
    }, `${PUBLISH_RPC_LABEL.CHUNK_PREFIX}${chunkNumber}`);
    assertRowIdentityMatches(
      chunkRow, params.artifactDigest, params.payloadDigest,
    );
    if (parseNonNegativeInt(chunkRow.chunk_number) !== chunkNumber) {
      throw new Error(PUBLISH_CLIENT_MESSAGE.CHUNK_NUMBER_MISMATCH);
    }
  }
}

/**
 * Publish one artifact through bounded chunked `PUBLISH SERVICE ARTIFACT $1`
 * RPCs (`begin` -> `chunk` 0..N-1 -> `seal`).
 *
 * @param {object} request `{execute, artifactDigest, bytes, ...}`;
 *   `retryExecute(fn, label)` replaces the default retry (the typed
 *   store-unavailable outcome, a fixed number of attempts), whose waits run
 *   on `timeSource` ({now, setTimeout}; unsupplied, the host clock).
 * @return {Promise<object>} frozen verified server publish metadata
 */
async function publishArtifactThroughLifecycleSql(request = {}) {
  const params = validatePublishClientRequest(request);
  const beginPayload = {
    action: PUBLISH_ARTIFACT_ACTION.BEGIN,
    artifact_digest: params.artifactDigest,
    chunk_count: params.chunkCount,
    media_type: params.mediaType,
    payload_digest: params.payloadDigest,
    total_size: params.totalSize,
  };
  if (params.manifest !== undefined) beginPayload.manifest = params.manifest;
  if (params.descriptor !== undefined) {
    beginPayload.descriptor = params.descriptor;
  }
  const beginRow = await sendBoundedPublishRpc(
    params, beginPayload, PUBLISH_RPC_LABEL.BEGIN,
  );
  assertRowIdentityMatches(
    beginRow, params.artifactDigest, params.payloadDigest,
  );
  if (beginRow.already_sealed === true &&
      beginRow.state === ARTIFACT_PAYLOAD_STATE.SEALED) {
    return formatPublishClientResult(beginRow);
  }
  if (beginRow.state !== ARTIFACT_PAYLOAD_STATE.UPLOADING) {
    throw new Error(PUBLISH_CLIENT_MESSAGE.STATE_UNEXPECTED);
  }
  await uploadBoundedChunks(params);
  const sealPayload = {
    action: PUBLISH_ARTIFACT_ACTION.SEAL,
    artifact_digest: params.artifactDigest,
    chunk_count: params.chunkCount,
    media_type: params.mediaType,
    payload_digest: params.payloadDigest,
    total_size: params.totalSize,
  };
  if (params.manifest !== undefined) sealPayload.manifest = params.manifest;
  const sealRow = await sendBoundedPublishRpc(
    params, sealPayload, PUBLISH_RPC_LABEL.SEAL,
  );
  assertRowIdentityMatches(
    sealRow, params.artifactDigest, params.payloadDigest,
  );
  if (sealRow.state !== ARTIFACT_PAYLOAD_STATE.SEALED) {
    throw new Error(PUBLISH_CLIENT_MESSAGE.SEAL_STATE_UNVERIFIED);
  }
  return formatPublishClientResult(sealRow);
}

export {
  publishArtifactThroughLifecycleSql,
};
