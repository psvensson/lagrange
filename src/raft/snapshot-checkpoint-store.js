// Raft snapshot checkpoint store: durable creation (off-thread VACUUM INTO
// backup followed by off-thread scrub/VACUUM/streaming-digest), restart-read,
// and typed validation of sealed checkpoint generations (quest
// raft-snapshot-checkpoint-format, R1).
// One generation = {checkpointsRoot}/{lastIncludedIndex}/payload.db +
// checkpoint.json; the descriptor is written atomically AFTER the payload is
// durable, so it is the publication token.

import {isDeepStrictEqual} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

import {deepFreeze} from './raft-operation-port.js';
import {
  RAFT_CHECKPOINTS_DIRNAME,
  RAFT_CHECKPOINT_CREATION_OUTCOME,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME as VALIDATION,
  RAFT_CHECKPOINT_DESCRIPTOR_FILE,
  RAFT_CHECKPOINT_PAYLOAD_FILE,
  RAFT_RS_CHECKPOINT_REASON,
} from './snapshot-checkpoint-constants.js';
import {
  ensureDirectoryAsync,
  fsyncDirectoryAsync,
  readCheckpointDescriptorSync,
  runSnapshotWorkerTask,
  SNAPSHOT_WORKER_TASK,
  validateCheckpointSync,
  writeAtomicDurableAsync,
} from './snapshot-io-worker.js';
import {
  acquireCheckpointRead,
  detachInvalidCheckpoint,
  reserveCheckpointPublication,
  reserveCheckpointStage,
  isCatchupInstallActive,
  listCheckpointGenerations,
  sweepCheckpointGenerations,
} from './snapshot-retention.js';

const CREATION = RAFT_CHECKPOINT_CREATION_OUTCOME;
const MEMORY_DB_NAME = ':memory:';
const UNSUPPORTED_ADAPTER_MEMORY_REASON = 'memory_backed_db';
const ACTIVE_PUBLICATION = Object.freeze({outcome: VALIDATION.PUBLICATION_ACTIVE,
  reasons: Object.freeze([RAFT_RS_CHECKPOINT_REASON.GENERATION_BUSY])});

function creationResult(outcome, reasons = [], extra = {}) {
  return Object.freeze({
    outcome,
    reasons: Object.freeze([...reasons]),
    ...extra,
  });
}

function freezeValidationResult(result) {
  return deepFreeze({
    ...result,
    reasons: [...(result.reasons || [])],
  });
}

const NOT_FENCED = Object.freeze({fenced: false});
const NEVER_PUBLISH_FENCED = () => false;

function fencedPublish(reason) {
  return Object.freeze({fenced: true, reason});
}

function evaluateCheckpointPublishFence({db, checkpointsRoot, isPublishFenced}) {
  if (isCatchupInstallActive(checkpointsRoot)) {
    return fencedPublish(RAFT_RS_CHECKPOINT_REASON.CATCHUP_INSTALL_ACTIVE);
  }
  if (isPublishFenced()) {
    return fencedPublish(RAFT_RS_CHECKPOINT_REASON.REPLICA_RETIRING);
  }
  if (!db?.open) {
    return fencedPublish(RAFT_RS_CHECKPOINT_REASON.DATABASE_CLOSED);
  }
  return NOT_FENCED;
}

function isSupportedFileBackedDb(db) {
  return Boolean(db) && !db.memory && Boolean(db.open) &&
    typeof db.name === 'string' && db.name.length > 0 &&
    db.name !== MEMORY_DB_NAME;
}

async function runFencedWorkerBackup(
  sourceDbPath, stagingPayloadPath, fenceContext, workerTaskRunner,
) {
  const beforeFence = evaluateCheckpointPublishFence(fenceContext);
  if (beforeFence.fenced) {
    return beforeFence;
  }
  try {
    await workerTaskRunner(SNAPSHOT_WORKER_TASK.BACKUP_CHECKPOINT, {
      sourceDbPath,
      stagingPayloadPath,
    });
  } catch (error) {
    const afterFence = evaluateCheckpointPublishFence(fenceContext);
    if (afterFence.fenced) {
      return afterFence;
    }
    throw error;
  }
  return evaluateCheckpointPublishFence(fenceContext);
}

async function withCheckpointStage(checkpointsRoot, work) {
  const stage = reserveCheckpointStage(checkpointsRoot);
  const {stagingDir} = stage;
  try {
    await ensureDirectoryAsync(stagingDir);
    return await work(stagingDir, path.join(stagingDir, RAFT_CHECKPOINT_PAYLOAD_FILE));
  } finally {
    try {
      await fs.promises.rm(stagingDir, {recursive: true, force: true});
    } finally {
      stage.release();
    }
  }
}

function publicationRefusal(reason) {
  return creationResult(CREATION.PUBLISH_FENCED, [reason]);
}

function publishedImage(checkpointDir, descriptor) {
  return creationResult(CREATION.CREATED, [], {checkpointDir, descriptor: deepFreeze(descriptor)});
}

function isDiscardableCheckpoint(validation) {
  return validation.outcome === VALIDATION.PARTIAL ||
    validation.outcome === VALIDATION.CORRUPT_DESCRIPTOR ||
    validation.outcome === VALIDATION.CORRUPT_PAYLOAD;
}

function bindReadCoordinate(read, result) {
  if (result.outcome === VALIDATION.VALID && read.generationIndex !== undefined &&
      result.descriptor.lastIncludedIndex !== read.generationIndex) {
    return freezeValidationResult({outcome: VALIDATION.CORRUPT_DESCRIPTOR,
      reasons: [RAFT_RS_CHECKPOINT_REASON.BOUNDARY]});
  }
  return result;
}

async function syncPublishedDirectories(checkpointDir, checkpointsRoot) {
  const checkpointsParent = path.dirname(path.resolve(checkpointsRoot));
  await fsyncDirectoryAsync(checkpointDir);
  await fsyncDirectoryAsync(checkpointsRoot);
  await fsyncDirectoryAsync(checkpointsParent);
  // A concurrent publication or an interrupted attempt may have made this
  // entry visible before it was durable in the replica database directory.
  if (path.basename(checkpointsParent) === RAFT_CHECKPOINTS_DIRNAME) {
    await fsyncDirectoryAsync(path.dirname(checkpointsParent));
  }
}

// The directory was absent or detached under exclusive custody. Do not mix
// two seals at one index. Keep even a descriptor-visible image out of
// selection and retention accounting until the directory entry is durable.
async function installNewImage(image, checkpointDir, checkFence) {
  const {checkpointsRoot, stagingDir, stagingPayload, descriptor} = image;
  let durable = false;
  let writing = false;
  try {
    await ensureDirectoryAsync(checkpointDir);
    writing = true;
    const beforePayload = checkFence();
    if (beforePayload.fenced) return publicationRefusal(beforePayload.reason);
    const finalPayload = path.join(checkpointDir, RAFT_CHECKPOINT_PAYLOAD_FILE);
    await fs.promises.rename(stagingPayload, finalPayload);
    await fsyncDirectoryAsync(checkpointDir);
    const beforeDescriptor = checkFence();
    if (beforeDescriptor.fenced) return publicationRefusal(beforeDescriptor.reason);
    await fs.promises.rename(path.join(stagingDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE),
      path.join(checkpointDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE));
    await syncPublishedDirectories(checkpointDir, checkpointsRoot);
    const beforeReveal = checkFence();
    if (beforeReveal.fenced) return publicationRefusal(beforeReveal.reason);
    durable = true;
    return publishedImage(checkpointDir, descriptor);
  } finally {
    if (writing && !durable) {
      await detachInvalidCheckpoint(checkpointsRoot, descriptor.lastIncludedIndex);
    }
  }
}

// An exact retry is read-only. Never destroy the previous recovery source to
// make space for different bytes at the same coordinate, even on failure.
async function publishUnderReservation(image, checkFence) {
  const {checkpointsRoot, descriptor} = image;
  const index = descriptor.lastIncludedIndex;
  const checkpointDir = path.join(checkpointsRoot, String(index));
  const found = fs.lstatSync(checkpointDir, {throwIfNoEntry: false});
  if (!found) return installNewImage(image, checkpointDir, checkFence);
  const conflict = () => creationResult(CREATION.GENERATION_UNAVAILABLE,
    [RAFT_RS_CHECKPOINT_REASON.GENERATION_CONFLICT]);
  if (!found.isDirectory()) return conflict();
  const existing = bindReadCoordinate(
    {generationIndex: index}, await validateCheckpointAsync({checkpointDir}));
  if (isDiscardableCheckpoint(existing)) {
    const current = checkFence();
    if (current.fenced) return publicationRefusal(current.reason);
    await detachInvalidCheckpoint(checkpointsRoot, index);
    return installNewImage(image, checkpointDir, checkFence);
  }
  if (existing.outcome !== VALIDATION.VALID ||
      !isDeepStrictEqual(existing.descriptor, descriptor)) return conflict();
  await syncPublishedDirectories(checkpointDir, checkpointsRoot);
  const current = checkFence();
  return current.fenced ? publicationRefusal(current.reason) :
    publishedImage(checkpointDir, existing.descriptor);
}

async function publishSealedCheckpoint(image, checkFence) {
  const {checkpointsRoot, descriptor, receiving} = image;
  const before = checkFence();
  if (before.fenced) return publicationRefusal(before.reason);
  const custody = reserveCheckpointPublication(
    checkpointsRoot, descriptor.lastIncludedIndex, image);
  if (!custody.acquired) {
    return creationResult(CREATION.GENERATION_UNAVAILABLE,
      [RAFT_RS_CHECKPOINT_REASON.GENERATION_BUSY]);
  }
  try {
    const result = await publishUnderReservation(image, checkFence);
    if (result.outcome !== CREATION.CREATED) return result;
    custody.reveal();
    image.onPublished?.(result.descriptor, result.checkpointDir);
    if (!receiving) {
      await sweepCheckpointGenerations({checkpointsRoot,
        pinnedGenerationIndexes: image.inProcessPins});
    }
    return result;
  } finally {
    custody.release();
  }
}

// Incoming payload bytes have already passed the transfer digest. Validate
// the sealed pair in private staging before sharing the same publication
// boundary as a locally created checkpoint.
async function publishReceivedCheckpoint(options) {
  const {checkpointsRoot, payload, descriptor, identityOf, checkFence, onPublished} = options;
  return withCheckpointStage(checkpointsRoot, async (stagingDir, stagingPayload) => {
    const before = checkFence();
    if (before.fenced) return publicationRefusal(before.reason);
    await fs.promises.rename(payload, stagingPayload);
    const stagingDescriptor = path.join(stagingDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE);
    await writeAtomicDurableAsync(stagingDescriptor, descriptor);
    const validation = await validateCheckpointAsync({
      checkpointDir: stagingDir, expectedIdentity: identityOf(), skipDigest: true,
    });
    const after = checkFence();
    if (after.fenced) return publicationRefusal(after.reason);
    if (validation.outcome !== VALIDATION.VALID) {
      return creationResult(CREATION.IMAGE_REJECTED, validation.reasons);
    }
    return publishSealedCheckpoint({checkpointsRoot, stagingDir, stagingPayload,
      descriptor: validation.descriptor, receiving: true, onPublished}, checkFence);
  });
}

function buildSealedRefusal(sealed) {
  const extra = sealed.validation ?
    {validation: freezeValidationResult(sealed.validation)} :
    {};
  return creationResult(sealed.outcome, sealed.reasons || [], extra);
}

/**
 * Create one sealed raft-rs checkpoint generation from a live file-backed
 * SQLite replica database. Both the point-in-time SQLite snapshot copy
 * (`VACUUM INTO` from a read-only worker connection) and all heavy
 * post-processing (scrub, pinned replay validation, VACUUM, fsync, streaming
 * SHA-256, descriptor sealing) run off the main thread in the snapshot I/O
 * worker.
 * @param {Object} options creation options
 * @param {Database} options.db live better-sqlite3 handle (source)
 * @param {Object} options.identity creating owner identity
 *   ({clusterId, raftGroupId, entity: {kind, id}, membershipEpoch})
 * @param {string} options.checkpointsRoot durable checkpoint root directory
 * @param {string} options.raftRsGroupId canonical raft-rs group identifier
 * @param {number[]} [options.inProcessPins] in-process retention pins
 * @param {Function} [options.runWorkerTask] worker task runner seam
 * @return {Promise<Object>} typed creation result
 */
async function createSqliteStateMachineCheckpoint(options) {
  const {
    db,
    identity,
    checkpointsRoot,
    raftRsGroupId,
    isPublishFenced = NEVER_PUBLISH_FENCED,
    runWorkerTask = runSnapshotWorkerTask,
  } = options;
  if (!isSupportedFileBackedDb(db)) {
    return creationResult(
      CREATION.UNSUPPORTED_ADAPTER, [UNSUPPORTED_ADAPTER_MEMORY_REASON]);
  }
  if (typeof raftRsGroupId !== 'string' || raftRsGroupId.trim().length === 0) {
    return creationResult(CREATION.UNSUPPORTED_ADAPTER,
      [RAFT_RS_CHECKPOINT_REASON.PAYLOAD_KIND_REQUIRED]);
  }
  if (db.inTransaction) {
    return creationResult(CREATION.PREPARED_TRANSACTIONS_PENDING,
      [RAFT_RS_CHECKPOINT_REASON.LOCAL_TRANSACTION_OPEN]);
  }
  const fenceContext = {db, checkpointsRoot, isPublishFenced};
  const preFence = evaluateCheckpointPublishFence(fenceContext);
  if (preFence.fenced) {
    return creationResult(CREATION.PUBLISH_FENCED, [preFence.reason]);
  }
  const sourceDbPath = path.resolve(db.name);
  return withCheckpointStage(checkpointsRoot, async (stagingDir, stagingPayload) => {
    const backupFence = await runFencedWorkerBackup(
      sourceDbPath, stagingPayload, fenceContext, runWorkerTask);
    if (backupFence.fenced) {
      return creationResult(CREATION.PUBLISH_FENCED, [backupFence.reason]);
    }
    const sealed = await runWorkerTask(
      SNAPSHOT_WORKER_TASK.SEAL_CHECKPOINT,
      {stagingDir, stagingPayload, raftRsGroupId, identity},
    );
    if (sealed.outcome !== CREATION.CREATED) {
      return buildSealedRefusal(sealed);
    }
    return publishSealedCheckpoint({stagingDir, stagingPayload, checkpointsRoot,
      descriptor: sealed.descriptor, receiving: false, inProcessPins: options.inProcessPins,
      onPublished: options.onPublished}, () => evaluateCheckpointPublishFence(fenceContext));
  });
}

/**
 * Read one sealed generation's descriptor and validate its structure, without
 * reading the payload.
 * @param {string} checkpointDir one generation directory
 * @return {Object} typed validation result ({outcome, reasons, descriptor?})
 */
function readCheckpointDescriptor(checkpointDir) {
  const read = acquireCheckpointRead(checkpointDir);
  if (!read.acquired) return ACTIVE_PUBLICATION;
  try {
    return bindReadCoordinate(read, readCheckpointDescriptorSync(checkpointDir));
  } finally {
    read.release();
  }
}

/**
 * Synchronously read and validate one sealed checkpoint generation from disk
 * using streaming 1 MiB SHA-256 chunks (never holds the whole payload in RAM).
 * @param {Object} options read options
 * @param {string} options.checkpointDir one generation directory
 * @param {Object} [options.expectedIdentity] receiver identity to enforce
 * @return {Object} typed validation result ({outcome, reasons, descriptor?})
 */
function readCheckpoint(options) {
  const read = acquireCheckpointRead(options.checkpointDir);
  if (!read.acquired) return ACTIVE_PUBLICATION;
  try {
    return bindReadCoordinate(read, validateCheckpointSync(options));
  } finally {
    read.release();
  }
}

/**
 * Off-thread async read and validation of one sealed checkpoint generation.
 * Runs streaming SHA-256, peer reservation verification, and payload table
 * validation on the snapshot I/O worker without blocking the event loop.
 * @param {Object} options read options
 * @param {string} options.checkpointDir one generation directory
 * @param {Object} [options.expectedIdentity] receiver identity to enforce
 * @param {boolean} [options.skipDigest] skip re-hashing when caller just hashed
 * @return {Promise<Object>} frozen typed validation result
 */
async function readCheckpointAsync(options) {
  const read = acquireCheckpointRead(options.checkpointDir);
  if (!read.acquired) return ACTIVE_PUBLICATION;
  try {
    return bindReadCoordinate(read, await validateCheckpointAsync(options));
  } finally {
    read.release();
  }
}

async function validateCheckpointAsync(options) {
  const result = await runSnapshotWorkerTask(
    SNAPSHOT_WORKER_TASK.READ_CHECKPOINT,
    {
      checkpointDir: options.checkpointDir,
      expectedIdentity: options.expectedIdentity,
      skipDigest: options.skipDigest === true,
    },
  );
  return freezeValidationResult(result);
}

export {
  isDiscardableCheckpoint,
  publishReceivedCheckpoint,
  createSqliteStateMachineCheckpoint,
  listCheckpointGenerations,
  readCheckpoint,
  readCheckpointAsync,
  readCheckpointDescriptor,
};
