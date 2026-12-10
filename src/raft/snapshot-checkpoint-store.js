// Raft snapshot checkpoint store: durable creation (off-thread VACUUM INTO
// backup followed by off-thread scrub/VACUUM/streaming-digest), restart-read,
// and typed validation of sealed checkpoint generations (quest
// raft-snapshot-checkpoint-format, R1).
// One generation = {checkpointsRoot}/{lastIncludedIndex}/payload.db +
// checkpoint.json; the descriptor is written atomically AFTER the payload is
// durable, so it is the publication token.

import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {deepFreeze} from './raft-operation-port.js';
import {
  RAFT_CHECKPOINT_CREATION_OUTCOME,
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
} from './snapshot-io-worker.js';
import {
  gatherRetentionPins,
  isCatchupInstallActive,
  listCheckpointGenerations,
  sweepCheckpointGenerations,
} from './snapshot-retention.js';

const CREATION = RAFT_CHECKPOINT_CREATION_OUTCOME;
const STAGING_PREFIX = '.staging-';
const STAGING_RANDOM_BYTES = 8;
const MEMORY_DB_NAME = ':memory:';
const UNSUPPORTED_ADAPTER_MEMORY_REASON = 'memory_backed_db';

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

async function publishSealedCheckpoint(
  {stagingDir, stagingPayload, checkpointsRoot, sealed, inProcessPins},
  fenceContext,
) {
  const preDirFence = evaluateCheckpointPublishFence(fenceContext);
  if (preDirFence.fenced) {
    return creationResult(CREATION.PUBLISH_FENCED, [preDirFence.reason]);
  }
  const generationDir = path.join(
    checkpointsRoot, String(sealed.committedIndex));
  await ensureDirectoryAsync(generationDir);
  const preRenameFence = evaluateCheckpointPublishFence(fenceContext);
  if (preRenameFence.fenced) {
    return creationResult(CREATION.PUBLISH_FENCED, [preRenameFence.reason]);
  }
  const finalPayload = path.join(generationDir, RAFT_CHECKPOINT_PAYLOAD_FILE);
  const stagedDescriptor = path.join(
    stagingDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE);
  await fs.promises.rename(stagingPayload, finalPayload);
  await fsyncDirectoryAsync(generationDir);
  await fs.promises.rename(
    stagedDescriptor,
    path.join(generationDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE),
  );
  await fsyncDirectoryAsync(generationDir);
  await sweepCheckpointGenerations({
    checkpointsRoot,
    pinnedGenerationIndexes: gatherRetentionPins({
      checkpointsRoot,
      inProcessPins,
    }),
  });
  return creationResult(CREATION.CREATED, [], {
    checkpointDir: generationDir,
    descriptor: deepFreeze(sealed.descriptor),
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
  await ensureDirectoryAsync(checkpointsRoot);
  const stagingDir = path.join(
    checkpointsRoot,
    `${STAGING_PREFIX}${randomBytes(STAGING_RANDOM_BYTES).toString('hex')}`,
  );
  await ensureDirectoryAsync(stagingDir);
  const stagingPayload = path.join(stagingDir, RAFT_CHECKPOINT_PAYLOAD_FILE);
  try {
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
    return await publishSealedCheckpoint({
      stagingDir,
      stagingPayload,
      checkpointsRoot,
      sealed,
      inProcessPins: options.inProcessPins,
    }, fenceContext);
  } finally {
    await fs.promises.rm(stagingDir, {recursive: true, force: true});
  }
}

/**
 * Read one sealed generation's descriptor and validate its structure, without
 * reading the payload.
 * @param {string} checkpointDir one generation directory
 * @return {Object} typed validation result ({outcome, reasons, descriptor?})
 */
function readCheckpointDescriptor(checkpointDir) {
  return readCheckpointDescriptorSync(checkpointDir);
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
  return validateCheckpointSync(options);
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
  createSqliteStateMachineCheckpoint,
  listCheckpointGenerations,
  readCheckpoint,
  readCheckpointAsync,
  readCheckpointDescriptor,
};
