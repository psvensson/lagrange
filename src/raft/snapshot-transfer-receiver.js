// Raft snapshot bulk-transfer RECEIVER state machine (quest
// raft-snapshot-bulk-transfer, R2/S3): offer admission (version, geometry,
// descriptor, identity/epoch), async buffered transfer-staging writes with
// bounded 16 MiB durability flushes (plus finalization/cancel flush) and a
// canonical progress marker, restart resume ONLY from the re-digested verified
// boundary (mismatch restarts from zero, typed), serialized per-root lifecycle
// transitions preventing concurrent transfer/<id> ENOENT races, streamed
// whole-payload completion digest, and S1 publication-token semantics.

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  exactKeys,
  readCanonicalJson,
  sha256Digest,
} from '../runtime/oci-host-agent-durable-files.js';

import {
  RAFT_CHECKPOINT_CREATION_OUTCOME,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME,
} from './snapshot-checkpoint-constants.js';
import {
  checkpointDescriptorDigest,
  matchCheckpointIdentity,
  validateCheckpointDescriptor,
} from './snapshot-checkpoint-format.js';
import {publishReceivedCheckpoint} from './snapshot-checkpoint-store.js';
import {pinGenerationInProcess} from './snapshot-retention.js';
import {
  ensureDirectoryAsync,
  fsyncDirectoryAsync,
  streamedFileDigestAsync,
  writeAllToHandle,
  writeAtomicDurableAsync,
} from './snapshot-io-worker.js';
import {
  RAFT_SNAPSHOT_TRANSFER_ABORT_REASON,
  RAFT_SNAPSHOT_TRANSFER_ACCEPT_OUTCOME,
  RAFT_SNAPSHOT_TRANSFER_CHUNK_OUTCOME,
  RAFT_SNAPSHOT_TRANSFER_CHUNK_SIZE_BYTES,
  RAFT_SNAPSHOT_TRANSFER_DIRNAME,
  RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND,
  RAFT_SNAPSHOT_TRANSFER_OUTCOME,
  RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FIELDS,
  RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FILE,
  RAFT_SNAPSHOT_TRANSFER_PROTOCOL_NAME,
  RAFT_SNAPSHOT_TRANSFER_PROTOCOL_VERSION,
  RAFT_SNAPSHOT_TRANSFER_RESUME_MODE,
  RAFT_SNAPSHOT_TRANSFER_STAGING_FILE,
} from './snapshot-transfer-constants.js';

const KIND = RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND;
const ABORT = RAFT_SNAPSHOT_TRANSFER_ABORT_REASON;
const PUBLICATION_ALLOWED = Object.freeze({fenced: false});
const OUTCOME = RAFT_SNAPSHOT_TRANSFER_OUTCOME;
const ACCEPT_OUTCOME = RAFT_SNAPSHOT_TRANSFER_ACCEPT_OUTCOME;
const CHUNK_OUTCOME = RAFT_SNAPSHOT_TRANSFER_CHUNK_OUTCOME;
const RESUME = RAFT_SNAPSHOT_TRANSFER_RESUME_MODE;
const VALIDATION = RAFT_CHECKPOINT_VALIDATION_OUTCOME;

const HASH_ALGORITHM = 'sha256';
const DIGEST_PREFIX = 'sha256:';
const DIGEST_ENCODING = 'hex';
const READ_BLOCK_BYTES = 1024 * 1024;
const DURABILITY_FLUSH_INTERVAL_BYTES = 16 * 1024 * 1024;
const STAGING_FILE_MODE = 0o600;
const ENOENT_CODE = 'ENOENT';
const MARKER_READ_ERROR = 'transfer_marker_unreadable';
const RECEIVER_TYPEOF = Object.freeze({
  STRING: 'string',
  FUNCTION: 'function',
});

// Receiver state machine (typed, no null-state).
const RECEIVER_STATE = Object.freeze({
  RECEIVING: 'receiving',
  COMPLETED: 'completed',
  ABORTED: 'aborted',
});

// Owner-held per-checkpointsRoot lifecycle serialization and active-session
// ownership. Prevents concurrent/retried acceptOffer, receiveChunkFrame,
// complete, cancel, or abandon calls from racing on `transfer/<id>` with ENOENT.
class TransferRootCoordinator {
  #queues = new Map();
  #activeSessions = new Map();

  serialize(rootKey, work) {
    const previous = this.#queues.get(rootKey) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(rootKey, tail);
    tail.then(() => {
      if (this.#queues.get(rootKey) === tail) {
        this.#queues.delete(rootKey);
      }
    });
    return run;
  }

  activeSession(rootKey) {
    return this.#activeSessions.get(rootKey);
  }

  setActiveSession(rootKey, session) {
    this.#activeSessions.set(rootKey, session);
  }

  releaseActiveSession(rootKey, session) {
    if (this.#activeSessions.get(rootKey) === session) {
      this.#activeSessions.delete(rootKey);
    }
  }
}

const transferRootCoordinator = new TransferRootCoordinator();

function snapshotTransferResult(outcome, extra = {}) {
  return Object.freeze({outcome, ...extra});
}

function snapshotTransferAborted(reason, extra = {}) {
  return snapshotTransferResult(OUTCOME.ABORTED, {reason, ...extra});
}

function snapshotTransferChunkCount(payloadByteLength, chunkSizeBytes) {
  return Math.ceil(payloadByteLength / chunkSizeBytes);
}

function snapshotTransferChunkByteLength(
  payloadByteLength, chunkSizeBytes, chunkIndex) {
  return Math.min(
    chunkSizeBytes, payloadByteLength - chunkIndex * chunkSizeBytes);
}

function normalizeIdentitySource(expectedIdentity) {
  return typeof expectedIdentity === RECEIVER_TYPEOF.FUNCTION ?
    expectedIdentity :
    () => expectedIdentity;
}

function cleanupStaleTransferStaging(checkpointsRoot, options = {}) {
  const keepDirname = typeof options.keepDirname === RECEIVER_TYPEOF.STRING ?
    options.keepDirname :
    '';
  const transferRoot = path.join(
    checkpointsRoot, RAFT_SNAPSHOT_TRANSFER_DIRNAME);
  if (!fs.existsSync(transferRoot)) {
    return Object.freeze({removed: Object.freeze([])});
  }
  const removed = [];
  for (const entry of fs.readdirSync(transferRoot, {withFileTypes: true})) {
    if (entry.name === keepDirname) {
      continue;
    }
    fs.rmSync(path.join(transferRoot, entry.name),
      {recursive: true, force: true});
    removed.push(entry.name);
  }
  return Object.freeze({removed: Object.freeze(removed)});
}

async function cleanupStaleTransferStagingAsync(checkpointsRoot, options = {}) {
  const keepDirname = typeof options.keepDirname === RECEIVER_TYPEOF.STRING ?
    options.keepDirname :
    '';
  const transferRoot = path.join(
    checkpointsRoot, RAFT_SNAPSHOT_TRANSFER_DIRNAME);
  let entries;
  try {
    entries = await fs.promises.readdir(transferRoot, {withFileTypes: true});
  } catch (error) {
    if (error?.code === ENOENT_CODE) {
      return Object.freeze({removed: Object.freeze([])});
    }
    throw error;
  }
  const removed = [];
  for (const entry of entries) {
    if (entry.name === keepDirname) {
      continue;
    }
    await fs.promises.rm(
      path.join(transferRoot, entry.name), {recursive: true, force: true});
    removed.push(entry.name);
  }
  return Object.freeze({removed: Object.freeze(removed)});
}

async function digestPrefixIntoHashAsync(handle, byteLength, hash) {
  const block = Buffer.allocUnsafe(Math.min(READ_BLOCK_BYTES, Math.max(1, byteLength)));
  let offset = 0;
  while (offset < byteLength) {
    const want = Math.min(block.length, byteLength - offset);
    const {bytesRead} = await handle.read(block, 0, want, offset);
    if (bytesRead !== want) {
      return false;
    }
    hash.update(block.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return true;
}

function digestOfHash(hash) {
  return `${DIGEST_PREFIX}${hash.copy().digest(DIGEST_ENCODING)}`;
}

function readProgressMarker(markerPath) {
  try {
    return {present: true, marker: readCanonicalJson(markerPath, MARKER_READ_ERROR)};
  } catch {
    return {present: false, marker: Object.freeze({})};
  }
}

async function statSizeOrNull(filePath) {
  try {
    return (await fs.promises.stat(filePath)).size;
  } catch (error) {
    if (error?.code === ENOENT_CODE) return null;
    throw error;
  }
}

function isStructurallyResumableMarker(read, stagingSize, context) {
  const {descriptor, descriptorDigest, chunkSizeBytes} = context;
  const marker = read.marker;
  return read.present &&
    exactKeys(marker, RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FIELDS) &&
    marker.generationIndex === descriptor.lastIncludedIndex &&
    marker.descriptorDigest === descriptorDigest &&
    Number.isSafeInteger(marker.verifiedChunkCount) &&
    marker.verifiedChunkCount > 0 &&
    Number.isSafeInteger(marker.verifiedByteLength) &&
    marker.verifiedByteLength ===
      Math.min(marker.verifiedChunkCount * chunkSizeBytes,
        descriptor.payloadByteLength) &&
    stagingSize !== null &&
    stagingSize >= marker.verifiedByteLength;
}

async function resolveResumeBoundaryAsync(context) {
  const {transferDir} = context;
  const stagingPath = path.join(
    transferDir, RAFT_SNAPSHOT_TRANSFER_STAGING_FILE);
  const markerPath = path.join(
    transferDir, RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FILE);
  const [stagingSize, markerSize] = await Promise.all([
    statSizeOrNull(stagingPath),
    statSizeOrNull(markerPath),
  ]);
  if (stagingSize === null && markerSize === null) {
    return Object.freeze({mode: RESUME.FRESH});
  }
  const read = readProgressMarker(markerPath);
  const marker = read.marker;
  if (!isStructurallyResumableMarker(read, stagingSize, context)) {
    return Object.freeze({mode: RESUME.RESTARTED_FROM_ZERO});
  }
  const hash = createHash(HASH_ALGORITHM);
  const handle = await fs.promises.open(stagingPath, 'r');
  let complete;
  try {
    complete = await digestPrefixIntoHashAsync(
      handle, marker.verifiedByteLength, hash);
  } finally {
    await handle.close();
  }
  if (!complete || digestOfHash(hash) !== marker.verifiedPrefixDigest) {
    return Object.freeze({mode: RESUME.RESTARTED_FROM_ZERO});
  }
  return Object.freeze({
    mode: RESUME.RESUMED_FROM_BOUNDARY,
    verifiedChunkCount: marker.verifiedChunkCount,
    verifiedByteLength: marker.verifiedByteLength,
    prefixHash: hash,
  });
}

function rejectOfferResult(reason, reasons = []) {
  return Object.freeze({
    outcome: ACCEPT_OUTCOME.REJECTED,
    reason,
    reasons: Object.freeze([...reasons]),
  });
}

function validateOfferShape(offer, chunkSizeBytes, identityOf) {
  if (!offer || offer.kind !== KIND.OFFER ||
      offer.protocolName !== RAFT_SNAPSHOT_TRANSFER_PROTOCOL_NAME ||
      offer.protocolVersion !== RAFT_SNAPSHOT_TRANSFER_PROTOCOL_VERSION) {
    return rejectOfferResult(ABORT.VERSION_MISMATCH);
  }
  if (typeof offer.transferId !== RECEIVER_TYPEOF.STRING ||
      offer.transferId.length === 0) {
    return rejectOfferResult(ABORT.CHUNK_FRAME_INVALID, ['transferId']);
  }
  const structural = validateCheckpointDescriptor(offer.descriptor);
  if (structural.outcome !== VALIDATION.VALID) {
    return rejectOfferResult(ABORT.DESCRIPTOR_INVALID, structural.reasons);
  }
  if (offer.chunkSizeBytes !== chunkSizeBytes ||
      offer.chunkCount !== snapshotTransferChunkCount(
        offer.descriptor.payloadByteLength, chunkSizeBytes)) {
    return rejectOfferResult(ABORT.GEOMETRY_MISMATCH);
  }
  const identity = matchCheckpointIdentity(offer.descriptor, identityOf());
  if (identity.outcome === VALIDATION.STALE_EPOCH) {
    return rejectOfferResult(ABORT.STALE_EPOCH, identity.reasons);
  }
  if (identity.outcome !== VALIDATION.VALID) {
    return rejectOfferResult(ABORT.IDENTITY_MISMATCH, identity.reasons);
  }
  return Object.freeze({outcome: ACCEPT_OUTCOME.ACCEPTED});
}

function createSnapshotTransferReceiver(options) {
  const {checkpointsRoot} = options;
  const rootKey = path.resolve(checkpointsRoot);
  const identityOf = normalizeIdentitySource(options.expectedIdentity);
  const chunkSizeBytes =
    options.chunkSizeBytes || RAFT_SNAPSHOT_TRANSFER_CHUNK_SIZE_BYTES;
  const flushIntervalBytes =
    Number.isSafeInteger(options.durabilityFlushIntervalBytes) &&
    options.durabilityFlushIntervalBytes > 0 ?
      options.durabilityFlushIntervalBytes :
      DURABILITY_FLUSH_INTERVAL_BYTES;
  const session = {
    state: RECEIVER_STATE.RECEIVING,
    accepted: false,
    transferId: '',
    descriptor: Object.freeze({}),
    descriptorDigest: '',
    chunkCount: 0,
    verifiedChunkCount: 0,
    verifiedByteLength: 0,
    bytesSinceFlush: 0,
    handle: null,
    prefixHash: createHash(HASH_ALGORITHM),
    transferDir: '',
  };

  const stagingPath = () =>
    path.join(session.transferDir, RAFT_SNAPSHOT_TRANSFER_STAGING_FILE);
  const markerPath = () =>
    path.join(session.transferDir, RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FILE);
  const isActiveOwner = () =>
    transferRootCoordinator.activeSession(rootKey) === session;

  const releaseActiveOwnership = () => {
    transferRootCoordinator.releaseActiveSession(rootKey, session);
  };

  const closeStagingHandle = async () => {
    if (session.handle !== null) {
      const handle = session.handle;
      session.handle = null;
      await handle.close();
    }
  };

  const writeProgressMarkerAsync = async () => {
    await writeAtomicDurableAsync(markerPath(), {
      transferId: session.transferId,
      generationIndex: session.descriptor.lastIncludedIndex,
      descriptorDigest: session.descriptorDigest,
      verifiedChunkCount: session.verifiedChunkCount,
      verifiedByteLength: session.verifiedByteLength,
      verifiedPrefixDigest: digestOfHash(session.prefixHash),
    });
  };

  const flushDurabilityAsync = async () => {
    if (session.handle !== null) {
      await session.handle.sync();
    }
    await writeProgressMarkerAsync();
    session.bytesSinceFlush = 0;
  };

  const discardStagingAsync = async () => {
    try {
      await closeStagingHandle();
      if (session.transferDir && isActiveOwner()) {
        await fs.promises.rm(session.transferDir, {recursive: true, force: true});
      }
    } finally {
      releaseActiveOwnership();
    }
  };

  session.supersedeAsync = async () => {
    session.state = RECEIVER_STATE.ABORTED;
    try {
      await closeStagingHandle();
    } finally {
      releaseActiveOwnership();
    }
  };

  const openStagingAsync = async (boundary) => {
    await ensureDirectoryAsync(session.transferDir);
    if (boundary.mode === RESUME.RESUMED_FROM_BOUNDARY) {
      session.handle = await fs.promises.open(stagingPath(), 'r+');
      await session.handle.truncate(boundary.verifiedByteLength);
      await session.handle.sync();
      session.verifiedChunkCount = boundary.verifiedChunkCount;
      session.verifiedByteLength = boundary.verifiedByteLength;
      session.prefixHash = boundary.prefixHash;
    } else {
      session.handle = await fs.promises.open(
        stagingPath(), 'w', STAGING_FILE_MODE);
      await session.handle.sync();
      session.verifiedChunkCount = 0;
      session.verifiedByteLength = 0;
      session.prefixHash = createHash(HASH_ALGORITHM);
    }
    session.bytesSinceFlush = 0;
    await fsyncDirectoryAsync(session.transferDir);
  };

  const refuseChunkAsync = async (reason) => {
    session.state = RECEIVER_STATE.ABORTED;
    await closeStagingHandle();
    releaseActiveOwnership();
    return Object.freeze({outcome: CHUNK_OUTCOME.REFUSED, reason});
  };

  const completionAbortAsync = async (reason, reasons = []) => {
    session.state = RECEIVER_STATE.ABORTED;
    await discardStagingAsync();
    return snapshotTransferAborted(
      reason, {reasons: Object.freeze([...reasons])});
  };

  const checkPublicationFence = () => {
    if (options.signal?.aborted || !isActiveOwner()) {
      return {fenced: true, reason: ABORT.TRANSFER_CANCELLED};
    }
    const identity = matchCheckpointIdentity(session.descriptor, identityOf());
    if (identity.outcome === VALIDATION.VALID) return PUBLICATION_ALLOWED;
    const reason = identity.outcome === VALIDATION.STALE_EPOCH ?
      ABORT.STALE_EPOCH : ABORT.IDENTITY_MISMATCH;
    return {fenced: true, reason, reasons: identity.reasons};
  };

  const publishGenerationAsync = async () => {
    const payload = stagingPath();
    if (await statSizeOrNull(payload) !== session.descriptor.payloadByteLength) {
      return completionAbortAsync(ABORT.PAYLOAD_LENGTH_MISMATCH);
    }
    const {digest} = await streamedFileDigestAsync(payload);
    if (digest !== session.descriptor.payloadDigest) {
      return completionAbortAsync(ABORT.PAYLOAD_DIGEST_MISMATCH);
    }
    let fence = PUBLICATION_ALLOWED;
    let releasePin;
    try {
      const published = await publishReceivedCheckpoint({
        checkpointsRoot, payload, descriptor: session.descriptor, identityOf,
        checkFence() {
          fence = checkPublicationFence();
          return fence;
        },
        onPublished(descriptor) {
          releasePin = pinGenerationInProcess(checkpointsRoot, descriptor.lastIncludedIndex);
        },
      });
      if (fence.fenced) return await completionAbortAsync(fence.reason, fence.reasons);
      if (published.outcome !== RAFT_CHECKPOINT_CREATION_OUTCOME.CREATED) {
        return await completionAbortAsync(ABORT.PUBLICATION_INVALID, published.reasons);
      }
      session.state = RECEIVER_STATE.COMPLETED;
      await discardStagingAsync();
      return snapshotTransferResult(OUTCOME.COMPLETED, {
        checkpointDir: published.checkpointDir,
        descriptor: published.descriptor,
      });
    } finally {
      releasePin?.();
    }
  };

  return Object.freeze({
    acceptOffer(offer) {
      return transferRootCoordinator.serialize(rootKey, async () => {
        const shape = validateOfferShape(offer, chunkSizeBytes, identityOf);
        if (shape.outcome !== ACCEPT_OUTCOME.ACCEPTED) {
          session.state = RECEIVER_STATE.ABORTED;
          return shape;
        }
        const previous = transferRootCoordinator.activeSession(rootKey);
        if (previous && previous !== session) {
          await previous.supersedeAsync();
        }
        transferRootCoordinator.setActiveSession(rootKey, session);
        session.transferId = offer.transferId;
        session.descriptor = offer.descriptor;
        session.descriptorDigest = checkpointDescriptorDigest(offer.descriptor);
        session.chunkCount = offer.chunkCount;
        session.transferDir = path.join(
          checkpointsRoot,
          RAFT_SNAPSHOT_TRANSFER_DIRNAME,
          String(offer.descriptor.lastIncludedIndex));
        await cleanupStaleTransferStagingAsync(checkpointsRoot,
          {keepDirname: String(offer.descriptor.lastIncludedIndex)});
        const boundary = await resolveResumeBoundaryAsync({
          transferDir: session.transferDir,
          descriptor: session.descriptor,
          descriptorDigest: session.descriptorDigest,
          chunkSizeBytes,
        });
        await openStagingAsync(boundary);
        session.accepted = true;
        return Object.freeze({
          outcome: ACCEPT_OUTCOME.ACCEPTED,
          resumeMode: boundary.mode,
          resumeChunkCount: session.verifiedChunkCount,
          chunkCount: session.chunkCount,
          accept: Object.freeze({
            kind: KIND.ACCEPT,
            transferId: session.transferId,
            resumeChunkCount: session.verifiedChunkCount,
            resumeMode: boundary.mode,
          }),
        });
      });
    },
    receiveChunkFrame(header, bytes) {
      return transferRootCoordinator.serialize(rootKey, async () => {
        if (!isActiveOwner()) {
          return refuseChunkAsync(ABORT.TRANSFER_CANCELLED);
        }
        if (session.state !== RECEIVER_STATE.RECEIVING || !session.accepted) {
          return refuseChunkAsync(ABORT.CHUNK_FRAME_INVALID);
        }
        const expectedByteLength = snapshotTransferChunkByteLength(
          session.descriptor.payloadByteLength, chunkSizeBytes,
          session.verifiedChunkCount);
        if (header.transferId !== session.transferId ||
            header.chunkIndex !== session.verifiedChunkCount ||
            header.byteLength !== expectedByteLength ||
            bytes.length !== expectedByteLength) {
          return refuseChunkAsync(ABORT.CHUNK_FRAME_INVALID);
        }
        if (sha256Digest(bytes) !== header.chunkDigest) {
          return refuseChunkAsync(ABORT.CHUNK_DIGEST_MISMATCH);
        }
        await writeAllToHandle(session.handle, bytes, session.verifiedByteLength);
        session.prefixHash.update(bytes);
        session.verifiedChunkCount += 1;
        session.verifiedByteLength += bytes.length;
        session.bytesSinceFlush += bytes.length;
        const transferComplete = session.verifiedChunkCount === session.chunkCount;
        if (session.bytesSinceFlush >= flushIntervalBytes || transferComplete) {
          await flushDurabilityAsync();
        }
        return Object.freeze({
          outcome: CHUNK_OUTCOME.VERIFIED,
          verifiedChunkCount: session.verifiedChunkCount,
          transferComplete,
        });
      });
    },
    complete() {
      return transferRootCoordinator.serialize(rootKey, async () => {
        if (!isActiveOwner()) {
          session.state = RECEIVER_STATE.ABORTED;
          await closeStagingHandle();
          return snapshotTransferAborted(ABORT.TRANSFER_CANCELLED);
        }
        if (session.state !== RECEIVER_STATE.RECEIVING || !session.accepted ||
            session.verifiedChunkCount !== session.chunkCount) {
          return completionAbortAsync(ABORT.PAYLOAD_LENGTH_MISMATCH);
        }
        const fence = checkPublicationFence();
        if (fence.fenced) return completionAbortAsync(fence.reason, fence.reasons);
        try {
          if (session.bytesSinceFlush > 0) {
            await flushDurabilityAsync();
          }
          await closeStagingHandle();
          return await publishGenerationAsync();
        } catch (error) {
          session.state = RECEIVER_STATE.ABORTED;
          await discardStagingAsync();
          throw error;
        }
      });
    },
    cancel() {
      return transferRootCoordinator.serialize(rootKey, async () => {
        session.state = RECEIVER_STATE.ABORTED;
        try {
          if (isActiveOwner() && session.handle !== null &&
              session.bytesSinceFlush > 0) {
            await flushDurabilityAsync();
          }
        } finally {
          try {
            await closeStagingHandle();
          } finally {
            releaseActiveOwnership();
          }
        }
      });
    },
    abandon() {
      return transferRootCoordinator.serialize(rootKey, async () => {
        session.state = RECEIVER_STATE.ABORTED;
        await discardStagingAsync();
      });
    },
    verifiedChunkCount: () => session.verifiedChunkCount,
  });
}

export {
  cleanupStaleTransferStaging,
  createSnapshotTransferReceiver,
  snapshotTransferAborted,
  snapshotTransferChunkByteLength,
  snapshotTransferChunkCount,
  snapshotTransferResult,
};
