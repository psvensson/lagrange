/**
 * Bounded authenticated chunked artifact publish handler for
 * ServiceLifecycleCommandOwner (actions: begin, chunk, seal, check, reclaim).
 *
 * Every publish action returns the exact 13-column wire schema declared in
 * postgres-wire-description-catalog.js, and derives authoritative tenant_id,
 * package_id, and manifest_digest from the authenticated securityContext and
 * normalized external service manifest.
 */

import {ARTIFACT_PAYLOAD_STATE} from
  '../bootstrap/system-table-artifact-schema-definitions.js';
import {
  canonicalJson,
  deriveTenantPackageId,
  sha256Json,
} from '../control-plane/owners/service-install-catalog-contract.js';
import {PUBLISH_ARTIFACT_ACTION} from
  '../query/service-lifecycle-sql-contract.js';
import {deepFreeze} from '../utils/deep-freeze.js';
import {ARTIFACT_SIGNATURE_POLICY_MODE} from
  './installable-service-artifact-resolver.js';
import {OCI_IMAGE_MANIFEST_MEDIA_TYPE} from './oci-image-layout-contract.js';
import {
  SERVICE_LIFECYCLE_COMMAND_ERROR_CODE,
  SERVICE_LIFECYCLE_COMMAND_PATH,
  SERVICE_LIFECYCLE_COMMAND_STAGE,
  commandFailure,
} from './service-lifecycle-command-failure.js';

const PUBLISH_RECLAIM_STATE = 'RECLAIMED';
const TYPE_OBJECT = 'object';
const TYPE_STRING = 'string';
const DISALLOWED_PUBLISH_FIELDS = Object.freeze(['bytes', 'chunks']);

const PUBLISH_PATH = Object.freeze({
  ACTION: '/payload/action',
  ARTIFACT_DIGEST: '/payload/artifact_digest',
  DESCRIPTOR: '/payload/descriptor',
  DESCRIPTOR_DIGEST: '/payload/descriptor/digest',
  DESCRIPTOR_MEDIA_TYPE: '/payload/descriptor/mediaType',
  DESCRIPTOR_SIZE: '/payload/descriptor/size',
  MANIFEST_DIGEST: '/payload/manifest/artifact/digest',
  MANIFEST_MEDIA_TYPE: '/payload/manifest/artifact/media_type',
});

const PUBLISH_MESSAGE = Object.freeze({
  ACTION_INVALID:
    'PUBLISH SERVICE ARTIFACT requires action in begin, chunk, seal, check, or reclaim',
  ARTIFACT_STORE_REQUIRED:
    'artifact payload store is required for publishing artifacts',
  DESCRIPTOR_DIGEST_MISMATCH:
    'descriptor digest does not match artifact_digest',
  DESCRIPTOR_INVALID: 'descriptor must be a JSON object',
  DESCRIPTOR_MEDIA_TYPE_MISMATCH:
    'descriptor mediaType does not match artifact media_type',
  DESCRIPTOR_SIZE_INVALID: 'descriptor size must be a non-negative integer',
  DESCRIPTOR_SIZE_MISMATCH:
    'descriptor size does not match declared payload or manifest size',
  FIELD_UNSUPPORTED:
    'single-blob bytes and inline chunks fields are unsupported; use bounded chunked begin/chunk/seal actions',
  MANIFEST_ARTIFACT_DIGEST_MISMATCH:
    'manifest artifact.digest does not match artifact_digest',
  MANIFEST_MEDIA_TYPE_MISMATCH:
    'manifest artifact.media_type does not match media_type',
  MANIFEST_REQUIRED_BY_SIGNATURE_POLICY:
    'manifest with a verified artifact signature is required by signature policy',
});

const EMPTY_MANIFEST_IDENTITY = Object.freeze({
  manifestDigest: null,
  mediaType: undefined,
  normalizedManifest: null,
  packageId: null,
});

function isPlainObject(value) {
  if (!value || typeof value !== TYPE_OBJECT || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function buildPublishRow({
  action,
  alreadySealed = false,
  artifactDigest = null,
  chunkCount = null,
  chunkNumber = null,
  manifestDigest = null,
  mediaType = null,
  packageId = null,
  payloadDigest = null,
  sealedAt = null,
  state = null,
  tenantId,
  totalSize = null,
}) {
  return {
    action,
    already_sealed: alreadySealed,
    artifact_digest: artifactDigest,
    chunk_count: chunkCount,
    chunk_number: chunkNumber,
    manifest_digest: manifestDigest,
    media_type: mediaType,
    package_id: packageId,
    payload_digest: payloadDigest,
    sealed_at: sealedAt,
    state,
    tenant_id: tenantId,
    total_size: totalSize,
  };
}

function publishSuccessResult(command, row, changes) {
  return deepFreeze({
    changes,
    operation: command,
    rowCount: 1,
    rows: [row],
    success: true,
  });
}

function assertNoDisallowedPublishFields(payload) {
  for (const field of DISALLOWED_PUBLISH_FIELDS) {
    if (Object.hasOwn(payload, field)) {
      commandFailure(
        SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
        SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
        `/payload/${field}`,
        PUBLISH_MESSAGE.FIELD_UNSUPPORTED,
      );
    }
  }
}

async function resolvePublishManifestIdentity({
  artifactDigest,
  expectedMediaType,
  owner,
  payload,
  sealedPayloadHint,
  securityContext,
}) {
  if (payload.manifest === undefined) {
    if (owner.signaturePolicy?.mode ===
        ARTIFACT_SIGNATURE_POLICY_MODE.REQUIRED) {
      commandFailure(
        SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
        SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
        SERVICE_LIFECYCLE_COMMAND_PATH.MANIFEST,
        PUBLISH_MESSAGE.MANIFEST_REQUIRED_BY_SIGNATURE_POLICY,
      );
    }
    return EMPTY_MANIFEST_IDENTITY;
  }
  const normalizedManifest = owner.normalizeManifest(payload);
  if (normalizedManifest.artifact.digest !== artifactDigest) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.MANIFEST_DIGEST,
      PUBLISH_MESSAGE.MANIFEST_ARTIFACT_DIGEST_MISMATCH,
    );
  }
  if (expectedMediaType !== undefined &&
      normalizedManifest.artifact.media_type !== expectedMediaType) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.MANIFEST_MEDIA_TYPE,
      PUBLISH_MESSAGE.MANIFEST_MEDIA_TYPE_MISMATCH,
    );
  }
  const effectiveHint = sealedPayloadHint ?
    {
      mediaType: normalizedManifest.artifact.media_type,
      payloadDigest: sealedPayloadHint.payloadDigest,
      totalSize: sealedPayloadHint.totalSize,
    } :
    null;
  await owner.resolveArtifact(normalizedManifest, null, effectiveHint);
  return Object.freeze({
    manifestDigest: sha256Json(canonicalJson(normalizedManifest)),
    mediaType: normalizedManifest.artifact.media_type,
    normalizedManifest,
    packageId: deriveTenantPackageId(
      normalizedManifest,
      securityContext.tenantId,
    ),
  });
}

function validateDescriptorMediaAndSize(
  descriptor,
  mediaType,
  totalSize,
  normalizedManifest,
) {
  if (descriptor.mediaType === OCI_IMAGE_MANIFEST_MEDIA_TYPE) {
    if (normalizedManifest?.artifact?.size_bytes !== undefined &&
        descriptor.size !== normalizedManifest.artifact.size_bytes) {
      commandFailure(
        SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
        SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
        PUBLISH_PATH.DESCRIPTOR_SIZE,
        PUBLISH_MESSAGE.DESCRIPTOR_SIZE_MISMATCH,
      );
    }
    return;
  }
  if (typeof descriptor.mediaType !== TYPE_STRING ||
      descriptor.mediaType !== mediaType) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.DESCRIPTOR_MEDIA_TYPE,
      PUBLISH_MESSAGE.DESCRIPTOR_MEDIA_TYPE_MISMATCH,
    );
  }
  if (descriptor.size !== totalSize) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.DESCRIPTOR_SIZE,
      PUBLISH_MESSAGE.DESCRIPTOR_SIZE_MISMATCH,
    );
  }
}

function validateDescriptor(
  descriptor,
  artifactDigest,
  mediaType,
  totalSize,
  normalizedManifest,
) {
  if (descriptor === undefined) return;
  if (!isPlainObject(descriptor)) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.DESCRIPTOR,
      PUBLISH_MESSAGE.DESCRIPTOR_INVALID,
    );
  }
  if (typeof descriptor.digest !== TYPE_STRING ||
      descriptor.digest !== artifactDigest) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.DESCRIPTOR_DIGEST,
      PUBLISH_MESSAGE.DESCRIPTOR_DIGEST_MISMATCH,
    );
  }
  if (!Number.isSafeInteger(descriptor.size) || descriptor.size < 0) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.DESCRIPTOR_SIZE,
      PUBLISH_MESSAGE.DESCRIPTOR_SIZE_INVALID,
    );
  }
  validateDescriptorMediaAndSize(
    descriptor, mediaType, totalSize, normalizedManifest,
  );
}

async function handleBeginAction(owner, command, payload, securityContext) {
  const manifestIdentity = await resolvePublishManifestIdentity({
    artifactDigest: payload.artifact_digest,
    expectedMediaType: payload.media_type,
    owner,
    payload,
    sealedPayloadHint: {
      mediaType: payload.media_type,
      payloadDigest: payload.payload_digest,
      totalSize: payload.total_size,
    },
    securityContext,
  });
  validateDescriptor(
    payload.descriptor,
    payload.artifact_digest,
    payload.media_type,
    payload.total_size,
    manifestIdentity.normalizedManifest,
  );
  const begun = await owner.artifactPayloadStore.beginStagedPayload({
    artifactDigest: payload.artifact_digest,
    chunkCount: payload.chunk_count,
    mediaType: payload.media_type,
    payloadDigest: payload.payload_digest,
    totalSize: payload.total_size,
  });
  return publishSuccessResult(command, buildPublishRow({
    action: PUBLISH_ARTIFACT_ACTION.BEGIN,
    alreadySealed: begun.alreadySealed === true,
    artifactDigest: begun.payload.artifactDigest,
    chunkCount: begun.payload.chunkCount,
    manifestDigest: manifestIdentity.manifestDigest,
    mediaType: begun.payload.mediaType,
    packageId: manifestIdentity.packageId,
    payloadDigest: begun.payload.payloadDigest,
    sealedAt: begun.alreadySealed ? String(begun.payload.sealedAt) : null,
    state: begun.payload.state,
    tenantId: securityContext.tenantId,
    totalSize: begun.payload.totalSize,
  }), begun.alreadySealed ? 0 : 1);
}

async function handleChunkAction(owner, command, payload, securityContext) {
  const stored = await owner.artifactPayloadStore.putStagedChunk({
    artifactDigest: payload.artifact_digest,
    chunkBytes: payload.chunk_bytes,
    chunkDigest: payload.chunk_digest,
    chunkNumber: payload.chunk_number,
    chunkSize: payload.chunk_size,
    payloadDigest: payload.payload_digest,
  });
  return publishSuccessResult(command, buildPublishRow({
    action: PUBLISH_ARTIFACT_ACTION.CHUNK,
    alreadySealed: stored.alreadySealed === true,
    artifactDigest: stored.payload.artifactDigest,
    chunkCount: stored.chunkCount,
    chunkNumber: stored.chunkNumber,
    mediaType: stored.payload.mediaType,
    payloadDigest: stored.payloadDigest,
    sealedAt: stored.alreadySealed ? String(stored.payload.sealedAt) : null,
    state: stored.state,
    tenantId: securityContext.tenantId,
    totalSize: stored.totalSize,
  }), stored.alreadySealed ? 0 : 1);
}

async function handleSealAction(owner, command, payload, securityContext) {
  const sealedPayloadHint = payload.total_size === undefined ?
    null :
    {
      payloadDigest: payload.payload_digest,
      totalSize: payload.total_size,
    };
  const manifestIdentity = await resolvePublishManifestIdentity({
    artifactDigest: payload.artifact_digest,
    expectedMediaType: payload.media_type,
    owner,
    payload,
    sealedPayloadHint,
    securityContext,
  });
  const sealMediaType = manifestIdentity.normalizedManifest !== null ?
    manifestIdentity.mediaType :
    payload.media_type;
  const sealed = await owner.artifactPayloadStore.sealStagedPayload({
    artifactDigest: payload.artifact_digest,
    chunkCount: payload.chunk_count,
    mediaType: sealMediaType,
    payloadDigest: payload.payload_digest,
    totalSize: payload.total_size,
  });
  return publishSuccessResult(command, buildPublishRow({
    action: PUBLISH_ARTIFACT_ACTION.SEAL,
    alreadySealed: sealed.alreadySealed === true,
    artifactDigest: sealed.payload.artifactDigest,
    chunkCount: sealed.payload.chunkCount,
    manifestDigest: manifestIdentity.manifestDigest,
    mediaType: sealed.payload.mediaType,
    packageId: manifestIdentity.packageId,
    payloadDigest: sealed.payload.payloadDigest,
    sealedAt: String(sealed.payload.sealedAt),
    state: sealed.payload.state,
    tenantId: securityContext.tenantId,
    totalSize: sealed.payload.totalSize,
  }), sealed.alreadySealed ? 0 : 1);
}

async function handleCheckAction(owner, command, payload, securityContext) {
  const artifactDigest = payload.artifact_digest;
  const existing = await owner.artifactPayloadStore
    .findSealedPayloadByArtifactDigest(artifactDigest);
  if (!existing?.found) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_NOT_SEALED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.ARTIFACT_DIGEST,
      `artifact '${artifactDigest}' is not sealed in artifact payload store`,
    );
  }
  const manifestIdentity = await resolvePublishManifestIdentity({
    artifactDigest,
    expectedMediaType: existing.payload.mediaType,
    owner,
    payload,
    sealedPayloadHint: existing.payload,
    securityContext,
  });
  return publishSuccessResult(command, buildPublishRow({
    action: PUBLISH_ARTIFACT_ACTION.CHECK,
    alreadySealed: true,
    artifactDigest: existing.payload.artifactDigest,
    chunkCount: existing.payload.chunkCount,
    manifestDigest: manifestIdentity.manifestDigest,
    mediaType: existing.payload.mediaType,
    packageId: manifestIdentity.packageId,
    payloadDigest: existing.payload.payloadDigest,
    sealedAt: String(existing.payload.sealedAt),
    state: ARTIFACT_PAYLOAD_STATE.SEALED,
    tenantId: securityContext.tenantId,
    totalSize: existing.payload.totalSize,
  }), 0);
}

async function handleReclaimAction(owner, command, payload, securityContext) {
  const reclaimed = await owner.artifactPayloadStore.reclaimAbandonedUploads({
    maxReclaimCount: payload.max_reclaim_count,
    minAgeMs: payload.min_age_ms,
    payloadDigest: payload.payload_digest,
  });
  const firstReclaimedDigest = reclaimed.reclaimedDigests.length > 0 ?
    reclaimed.reclaimedDigests[0] :
    null;
  return publishSuccessResult(command, buildPublishRow({
    action: PUBLISH_ARTIFACT_ACTION.RECLAIM,
    alreadySealed: false,
    chunkCount: reclaimed.reclaimedCount,
    payloadDigest: firstReclaimedDigest,
    state: PUBLISH_RECLAIM_STATE,
    tenantId: securityContext.tenantId,
    totalSize: reclaimed.reclaimedBytes,
  }), reclaimed.reclaimedCount);
}

const ACTION_HANDLERS = Object.freeze({
  [PUBLISH_ARTIFACT_ACTION.BEGIN]: handleBeginAction,
  [PUBLISH_ARTIFACT_ACTION.CHECK]: handleCheckAction,
  [PUBLISH_ARTIFACT_ACTION.CHUNK]: handleChunkAction,
  [PUBLISH_ARTIFACT_ACTION.RECLAIM]: handleReclaimAction,
  [PUBLISH_ARTIFACT_ACTION.SEAL]: handleSealAction,
});

async function executePublishArtifactCommand(
  owner,
  command,
  payload,
  securityContext,
) {
  if (!owner.artifactPayloadStore) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.STORE_UNAVAILABLE,
      SERVICE_LIFECYCLE_COMMAND_STAGE.COMMAND,
      SERVICE_LIFECYCLE_COMMAND_PATH.DEPENDENCIES,
      PUBLISH_MESSAGE.ARTIFACT_STORE_REQUIRED,
    );
  }
  const safePayload = isPlainObject(payload) ? payload : {};
  assertNoDisallowedPublishFields(safePayload);
  const action = safePayload.action;
  if (typeof action !== TYPE_STRING || !Object.hasOwn(ACTION_HANDLERS, action)) {
    commandFailure(
      SERVICE_LIFECYCLE_COMMAND_ERROR_CODE.ARTIFACT_REJECTED,
      SERVICE_LIFECYCLE_COMMAND_STAGE.ARTIFACT,
      PUBLISH_PATH.ACTION,
      PUBLISH_MESSAGE.ACTION_INVALID,
    );
  }
  return ACTION_HANDLERS[action](owner, command, safePayload, securityContext);
}

export {
  executePublishArtifactCommand,
};
