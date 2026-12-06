/**
 * Node-local artifact payload loader: resolves component bytes exclusively
 * from the cluster-owned artifact payload store's authoritative SEALED owner
 * fact (`findSealedPayloadByArtifactDigest`).
 *
 * When the calling runtime driver already holds a live, prepared Cell
 * materialization on this node for the exact authoritative
 * `(artifactDigest, payloadDigest)` (verified against sealed `totalSize`,
 * `mediaType`, and `sha256(bytes) === payloadDigest`), those immutable bytes
 * are reused directly without re-transferring `artifact_payload_chunks`.
 * Otherwise the store fetches and verifies every chunk through single-chunk
 * owner-fact reads (`getSealedPayload`). No separate cache or weaker read
 * path is introduced; any mismatch fails closed with a typed error.
 */

import {EXTERNAL_SERVICE_MEDIA_TYPE} from './external-service-manifest.js';
import {
  ARTIFACT_PAYLOAD_ERROR_CODE,
  ARTIFACT_PAYLOAD_MESSAGE,
  ArtifactPayloadStoreError,
  sha256DigestOf,
} from './artifact-payload-store-contract.js';

const ARTIFACT_PAYLOAD_LOADER_MESSAGE = Object.freeze({
  ARTIFACT_IDENTITY_MISMATCH:
    'the sealed payload does not belong to the requested artifact digest',
  MEDIA_TYPE_NOT_WASM:
    'the sealed payload media type is not the wasm component media type',
  PAYLOAD_MISSING:
    'no sealed payload found for the requested artifact digest',
  STORE_UNAVAILABLE:
    'artifact payload store is unavailable',
});

function assertSealedIdentityAndMediaType(
  target, payloadDigest, artifactDigest, mediaType,
) {
  if (artifactDigest !== target.artifactDigest) {
    throw new ArtifactPayloadStoreError(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_LOADER_MESSAGE.ARTIFACT_IDENTITY_MISMATCH,
      {
        artifactDigest: target.artifactDigest,
        payloadDigest,
      },
    );
  }
  if (mediaType !== EXTERNAL_SERVICE_MEDIA_TYPE.WASM_COMPONENT) {
    throw new ArtifactPayloadStoreError(
      ARTIFACT_PAYLOAD_ERROR_CODE.CONFLICTING_PAYLOAD,
      ARTIFACT_PAYLOAD_LOADER_MESSAGE.MEDIA_TYPE_NOT_WASM,
      {mediaType, payloadDigest},
    );
  }
}

function verifyPreparedMaterializedBytes(target, payload, preparedBytes) {
  assertSealedIdentityAndMediaType(
    target, payload.payloadDigest, payload.artifactDigest, payload.mediaType,
  );
  if (!Buffer.isBuffer(preparedBytes) ||
      preparedBytes.length !== payload.totalSize) {
    throw new ArtifactPayloadStoreError(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_SIZE_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_SIZE_MISMATCH,
      {payloadDigest: payload.payloadDigest},
    );
  }
  if (sha256DigestOf(preparedBytes) !== payload.payloadDigest) {
    throw new ArtifactPayloadStoreError(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_DIGEST_MISMATCH,
      ARTIFACT_PAYLOAD_MESSAGE.PAYLOAD_DIGEST_MISMATCH,
      {payloadDigest: payload.payloadDigest},
    );
  }
  return {
    artifactDigest: payload.artifactDigest,
    bytes: preparedBytes,
    mediaType: payload.mediaType,
    totalSize: payload.totalSize,
  };
}

// Verified store read: discover the authoritative SEALED payload for the
// artifact via readOwnerFact, reuse a live prepared cell materialization on
// this node when exact digest/size/mediaType match, or reassemble and verify
// every chunk from the store. Returns the explicit miss variant when the
// store has no sealed payload.
async function readVerifiedSealedPayloadIfFound(store, target, findPreparedBytes) {
  const lookup = await store.findSealedPayloadByArtifactDigest(
    target.artifactDigest,
  );
  if (!lookup.found) {
    return {found: false};
  }
  const payloadDigest = lookup.payload.payloadDigest;
  const preparedBytes = findPreparedBytes ?
    findPreparedBytes(target.artifactDigest, payloadDigest) :
    null;
  if (preparedBytes !== null && preparedBytes !== undefined) {
    const sealed = verifyPreparedMaterializedBytes(
      target, lookup.payload, preparedBytes,
    );
    return {found: true, payloadDigest, sealed};
  }
  const sealed = await store.getSealedPayload(payloadDigest);
  assertSealedIdentityAndMediaType(
    target, payloadDigest, sealed.artifactDigest, sealed.mediaType,
  );
  return {found: true, payloadDigest, sealed};
}

async function loadComponentPayloadThroughStore(owner, target, options = {}) {
  const store = owner?.artifactPayloadStore;
  if (!store) {
    throw new ArtifactPayloadStoreError(
      ARTIFACT_PAYLOAD_ERROR_CODE.STORE_UNAVAILABLE,
      ARTIFACT_PAYLOAD_LOADER_MESSAGE.STORE_UNAVAILABLE,
      {artifactDigest: target?.artifactDigest},
    );
  }
  const findPreparedBytes = options?.findPreparedBytes ?? null;
  const verified = await readVerifiedSealedPayloadIfFound(
    store, target, findPreparedBytes,
  );
  if (!verified.found) {
    throw new ArtifactPayloadStoreError(
      ARTIFACT_PAYLOAD_ERROR_CODE.PAYLOAD_MISSING,
      ARTIFACT_PAYLOAD_LOADER_MESSAGE.PAYLOAD_MISSING,
      {artifactDigest: target?.artifactDigest},
    );
  }
  return {
    bytes: verified.sealed.bytes,
    payloadDigest: verified.payloadDigest,
  };
}

export {loadComponentPayloadThroughStore};
