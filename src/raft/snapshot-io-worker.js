// Off-thread snapshot I/O worker and streaming file/durability primitives
// shared by snapshot checkpoint creation, verification, transfer, and install.
// Runs off-thread SQLite VACUUM INTO checkpoint backup, scrub/VACUUM/validation,
// wal_checkpoint(PASSIVE), streaming SHA-256 verification, and staged install
// copy+hash on a lazily spawned worker_threads Worker (unref'd when idle so
// process/test exit is never blocked).

import {createHash, randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {isMainThread, parentPort, workerData, Worker} from 'node:worker_threads';

import Database from 'better-sqlite3';

import {readRaftDurabilityClockMs} from '../diagnostics/raft-durability-census.js';
import {
  canonicalJsonBytes,
  readCanonicalJson,
  writeAtomicDurable,
} from '../runtime/oci-host-agent-durable-files.js';
import {
  resolveModuleDirectory,
  resolvePackagedRuntimeFile,
} from '../sea/runtime-file-resolution.js';
import {yieldTimeSourceTurn} from '../time/time-source.js';
import {RaftRsDurableStore} from './raft-rs-durable-store.js';
import {readRaftRsPeerIdentityReservations} from './raft-rs-peer-identity.js';
import {
  computeRaftRsMaxCommittedHlc,
  hasPendingPreparedParticipantTransactions,
  isPayloadCorruption,
  scrubRaftRsCheckpointPayload,
  validateRaftRsPayloadTables,
} from './snapshot-application-content.js';
import {
  RAFT_CHECKPOINT_CREATION_OUTCOME,
  RAFT_CHECKPOINT_DESCRIPTOR_FILE,
  RAFT_CHECKPOINT_PAYLOAD_FILE,
  RAFT_CHECKPOINT_PAYLOAD_KIND,
  RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES,
  RAFT_CHECKPOINT_PAYLOAD_VERSION,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME,
  RAFT_RS_CHECKPOINT_REASON,
} from './snapshot-checkpoint-constants.js';
import {
  buildCheckpointDescriptor,
  checkpointResult,
  matchCheckpointIdentity,
  validateCheckpointDescriptor,
} from './snapshot-checkpoint-format.js';

const WORKER_DATA_FLAG = '__lagrangeSnapshotIoWorker';
const SNAPSHOT_IO_WORKER_SOURCE_FILE = 'snapshot-io-worker.js';
const SNAPSHOT_IO_WORKER_BUNDLE_FILE = 'snapshot-io-worker.bundle.cjs';
const SNAPSHOT_IO_MODULE_DIR = resolveModuleDirectory(resolveModuleDirectory);
const STREAM_CHUNK_BYTES = 1024 * 1024;
const HASH_ALGORITHM = 'sha256';
const DIGEST_PREFIX = 'sha256:';
const DIGEST_ENCODING = 'hex';
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const FILE_NOT_FOUND = 'ENOENT';
const SQLITE_SCHEMA_ERROR = 'SQLITE_ERROR';
const TEMP_TOKEN_BYTES = 8;
const NO_COMMITTED_HLC = '0';
const MAX_SAFE_EXACT = BigInt(Number.MAX_SAFE_INTEGER);
// ends-on: SQLite lock contention on source replica database clears
const WORKER_SQLITE_TIMEOUT_MS = 5000;
const PRAGMA_SYNCHRONOUS_OFF = 'synchronous = OFF';
const PRAGMA_BUSY_TIMEOUT_ZERO = 'busy_timeout = 0';
const PRAGMA_AUTO_VACUUM = 'auto_vacuum';
const PRAGMA_FREELIST_COUNT = 'freelist_count';
const AUTO_VACUUM_INCREMENTAL_MODE = 2;
const SINGLE_WRITER_VACUUM_PAGE_BUDGET = 128;
const SINGLE_WRITER_VACUUM_MAX_STEPS = 64;
const VACUUM_INTO_SQL = 'VACUUM INTO ?';
const WAL_CHECKPOINT_PASSIVE_PRAGMA = 'wal_checkpoint(PASSIVE)';
const WAL_CHECKPOINT_TRUNCATE_PRAGMA = 'wal_checkpoint(TRUNCATE)';

function resolveSnapshotIoWorkerScriptPath() {
  return resolvePackagedRuntimeFile({
    moduleDir: SNAPSHOT_IO_MODULE_DIR,
    sourceFileName: SNAPSHOT_IO_WORKER_SOURCE_FILE,
    bundledFileName: SNAPSHOT_IO_WORKER_BUNDLE_FILE,
  });
}

const CREATION = RAFT_CHECKPOINT_CREATION_OUTCOME;
const VALIDATION = RAFT_CHECKPOINT_VALIDATION_OUTCOME;

const FS_OPEN_MODE = Object.freeze({
  READ: 'r',
  WRITE: 'w',
});
const STREAM_EVENT = Object.freeze({
  DATA: 'data',
  ERROR: 'error',
  END: 'end',
});
const WORKER_EVENT = Object.freeze({
  MESSAGE: 'message',
  ERROR: 'error',
  EXIT: 'exit',
});
const VALIDATION_REASON = Object.freeze({
  DESCRIPTOR_MISSING: 'descriptor_missing',
  DESCRIPTOR_BYTES: 'descriptor_bytes',
  PAYLOAD_MISSING: 'payload_missing',
  STALE_SIDECAR: 'stale_sidecar',
  BYTE_LENGTH: 'byte_length',
  DIGEST: 'digest',
});
const WORKER_ERROR_DEFAULT = Object.freeze({
  NAME: 'Error',
});

const SNAPSHOT_WORKER_TASK = Object.freeze({
  BACKUP_CHECKPOINT: 'backup-checkpoint',
  SEAL_CHECKPOINT: 'seal-checkpoint',
  READ_CHECKPOINT: 'read-checkpoint',
  STAGE_INSTALL: 'stage-install',
  FILE_DIGEST: 'file-digest',
  WAL_CHECKPOINT_PASSIVE: 'wal-checkpoint-passive',
});

function unreadableFact(error) {
  return Object.freeze({readable: false, error});
}

// ---------------------------------------------------------------------------
// Streaming digest and durable file primitives (zero whole-file readFileSync).
// ---------------------------------------------------------------------------

function streamedFileDigestSync(filePath) {
  const size = fs.statSync(filePath).size;
  const hash = createHash(HASH_ALGORITHM);
  if (size === 0) {
    return {byteLength: 0, digest: `${DIGEST_PREFIX}${hash.digest(DIGEST_ENCODING)}`};
  }
  const chunkBytes = Math.min(size, STREAM_CHUNK_BYTES);
  const buffer = Buffer.allocUnsafe(chunkBytes);
  const fd = fs.openSync(filePath, FS_OPEN_MODE.READ);
  let totalRead = 0;
  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      totalRead += bytesRead;
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    byteLength: totalRead,
    digest: `${DIGEST_PREFIX}${hash.digest(DIGEST_ENCODING)}`,
  };
}

function streamedFileDigestAsync(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash(HASH_ALGORITHM);
    let byteLength = 0;
    const stream = fs.createReadStream(filePath, {highWaterMark: STREAM_CHUNK_BYTES});
    stream.on(STREAM_EVENT.DATA, (chunk) => {
      byteLength += chunk.length;
      hash.update(chunk);
    });
    stream.on(STREAM_EVENT.ERROR, reject);
    stream.on(STREAM_EVENT.END, () => {
      resolve({
        byteLength,
        digest: `${DIGEST_PREFIX}${hash.digest(DIGEST_ENCODING)}`,
      });
    });
  });
}

function fsyncFileSync(filePath) {
  const fd = fs.openSync(filePath, FS_OPEN_MODE.READ);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function fsyncFileAsync(filePath) {
  const handle = await fs.promises.open(filePath, FS_OPEN_MODE.READ);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fsyncDirectoryAsync(dirPath) {
  const handle = await fs.promises.open(dirPath, fs.constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function ensureDirectoryAsync(dirPath) {
  const created = await fs.promises.mkdir(
    dirPath, {recursive: true, mode: DIRECTORY_MODE});
  if (created !== undefined) {
    await fs.promises.chmod(dirPath, DIRECTORY_MODE);
  }
}

async function writeAllToHandle(handle, bytes, position) {
  let written = 0;
  while (written < bytes.length) {
    const {bytesWritten} = await handle.write(
      bytes, written, bytes.length - written, position + written);
    written += bytesWritten;
  }
}

async function writeAtomicDurableAsync(filePath, value) {
  const directory = path.dirname(filePath);
  await ensureDirectoryAsync(directory);
  const bytes = canonicalJsonBytes(value);
  const tempPath = `${filePath}.tmp-${process.pid}-` +
    `${randomBytes(TEMP_TOKEN_BYTES).toString(DIGEST_ENCODING)}`;
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);
  const handle = await fs.promises.open(tempPath, flags, FILE_MODE);
  let committed = false;
  try {
    await writeAllToHandle(handle, bytes, 0);
    await handle.sync();
    committed = true;
  } finally {
    await handle.close();
    if (!committed) {
      await fs.promises.rm(tempPath, {force: true});
    }
  }
  await fs.promises.rename(tempPath, filePath);
  await fsyncDirectoryAsync(directory);
}

// ---------------------------------------------------------------------------
// Shared checkpoint/install worker operations (also usable synchronously).
// ---------------------------------------------------------------------------

function sidecarPaths(payloadPath) {
  return RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES.map(
    (suffix) => `${payloadPath}${suffix}`);
}

function readCheckpointDescriptorSync(checkpointDir) {
  let descriptor;
  try {
    descriptor = readCanonicalJson(path.join(checkpointDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE),
      VALIDATION.CORRUPT_DESCRIPTOR, {preserveIoErrors: true});
  } catch (error) {
    if (error?.code === FILE_NOT_FOUND) {
      return checkpointResult(VALIDATION.PARTIAL, [VALIDATION_REASON.DESCRIPTOR_MISSING]);
    }
    if (error?.code === VALIDATION.CORRUPT_DESCRIPTOR) {
      return checkpointResult(VALIDATION.CORRUPT_DESCRIPTOR, [VALIDATION_REASON.DESCRIPTOR_BYTES]);
    }
    throw error;
  }
  const structural = validateCheckpointDescriptor(descriptor);
  if (structural.outcome !== VALIDATION.VALID) {
    return structural;
  }
  return Object.freeze({
    outcome: VALIDATION.VALID,
    reasons: Object.freeze([]),
    descriptor,
  });
}

function reservationsMatchDescriptor(reservations, described) {
  if (reservations.length !== described.length) return false;
  return reservations.every((reservation, index) =>
    reservation.replicaIdentity === described[index].replicaIdentity &&
    reservation.peerId === described[index].peerId &&
    reservation.nodeId === described[index].nodeId &&
    reservation.learnerAdmission === described[index].learnerAdmission);
}

function readPayloadPeerReservations(payloadDb) {
  try {
    return Object.freeze({
      readable: true,
      value: readRaftRsPeerIdentityReservations(payloadDb),
    });
  } catch (error) {
    if (error?.code && error.code !== SQLITE_SCHEMA_ERROR && !isPayloadCorruption(error)) {
      throw error;
    }
    return unreadableFact(error);
  }
}

function validatePayloadDbAgainstDescriptor(payloadPath, descriptor) {
  if (descriptor.payloadKind !==
      RAFT_CHECKPOINT_PAYLOAD_KIND.RAFT_RS_REPLICA_IMAGE) {
    return checkpointResult(VALIDATION.VALID);
  }
  const payloadDb = new Database(payloadPath, {readonly: true});
  try {
    const reservationsRead = readPayloadPeerReservations(payloadDb);
    if (!reservationsRead.readable ||
        !reservationsMatchDescriptor(
          reservationsRead.value, descriptor.raftRs.peerReservations)) {
      return checkpointResult(VALIDATION.CORRUPT_PAYLOAD,
        [RAFT_RS_CHECKPOINT_REASON.PEER_RESERVATIONS]);
    }
    if (!validateRaftRsPayloadTables(payloadDb, descriptor)) {
      return checkpointResult(VALIDATION.CORRUPT_PAYLOAD,
        [RAFT_RS_CHECKPOINT_REASON.PAYLOAD_TABLES]);
    }
  } finally {
    payloadDb.close();
  }
  return checkpointResult(VALIDATION.VALID);
}

function validateCheckpointSync({checkpointDir, expectedIdentity, skipDigest = false}) {
  const read = readCheckpointDescriptorSync(checkpointDir);
  if (read.outcome !== VALIDATION.VALID) {
    return read;
  }
  const descriptor = read.descriptor;
  const payloadPath = path.join(checkpointDir, RAFT_CHECKPOINT_PAYLOAD_FILE);
  const payloadStat = fs.statSync(payloadPath, {throwIfNoEntry: false});
  if (!payloadStat) {
    return checkpointResult(
      VALIDATION.PARTIAL, [VALIDATION_REASON.PAYLOAD_MISSING]);
  }
  const staleSidecars = sidecarPaths(payloadPath)
    .filter((sidecar) => fs.lstatSync(sidecar, {throwIfNoEntry: false}));
  if (staleSidecars.length > 0) {
    return checkpointResult(
      VALIDATION.CORRUPT_PAYLOAD, [VALIDATION_REASON.STALE_SIDECAR]);
  }
  if (skipDigest) {
    if (payloadStat.size !== descriptor.payloadByteLength) {
      return checkpointResult(
        VALIDATION.CORRUPT_PAYLOAD, [VALIDATION_REASON.BYTE_LENGTH]);
    }
  } else {
    const {byteLength, digest} = streamedFileDigestSync(payloadPath);
    if (byteLength !== descriptor.payloadByteLength) {
      return checkpointResult(
        VALIDATION.CORRUPT_PAYLOAD, [VALIDATION_REASON.BYTE_LENGTH]);
    }
    if (digest !== descriptor.payloadDigest) {
      return checkpointResult(
        VALIDATION.CORRUPT_PAYLOAD, [VALIDATION_REASON.DIGEST]);
    }
  }
  const dbCheck = validatePayloadDbAgainstDescriptor(payloadPath, descriptor);
  if (dbCheck.outcome !== VALIDATION.VALID) {
    return dbCheck;
  }
  if (expectedIdentity) {
    const identity = matchCheckpointIdentity(descriptor, expectedIdentity);
    if (identity.outcome !== VALIDATION.VALID) {
      return identity;
    }
  }
  return read;
}

function readRaftRsRecordForCheckpoint(copyDb, groupId) {
  try {
    const record = RaftRsDurableStore.readDurableMetadataIn(copyDb, groupId);
    const appliedLogEntryTerm = record?.hardState ?
      RaftRsDurableStore.readLogEntryTermIn(copyDb, groupId, record.appliedIndex) :
      null;
    return Object.freeze({readable: true, value: {...record, appliedLogEntryTerm}});
  } catch (error) {
    return unreadableFact(error);
  }
}

function validRaftRsProgress(record) {
  if (!record?.hardState) return false;
  const applied = BigInt(record.appliedIndex);
  const committed = BigInt(record.hardState.commit);
  const generation = BigInt(record.membershipGenerationIndex);
  return committed >= applied && generation <= applied &&
    applied <= MAX_SAFE_EXACT;
}

function raftRsBoundaryTerm(record) {
  return record.appliedLogEntryTerm ??
    (record.snapshot?.metadata?.index === record.appliedIndex ?
      record.snapshot.metadata.term : null);
}

function reservationsCoverConfState(record, peerReservations) {
  const reservedPeers = new Set(peerReservations.map(({peerId}) => peerId));
  const configuredPeers = [record.confState.voters, record.confState.learners,
    record.confState.votersOutgoing, record.confState.learnersNext].flat();
  return configuredPeers.every((peerId) => reservedPeers.has(String(peerId)));
}

function readRaftRsCheckpointFacts(copyDb, groupId) {
  const recordRead = readRaftRsRecordForCheckpoint(copyDb, groupId);
  if (!recordRead.readable || !validRaftRsProgress(recordRead.value)) {
    return Object.freeze({valid: false});
  }
  const record = recordRead.value;
  const boundaryTerm = raftRsBoundaryTerm(record);
  if (boundaryTerm === null || BigInt(boundaryTerm) > MAX_SAFE_EXACT) {
    return Object.freeze({valid: false});
  }
  const reservationsRead = readPayloadPeerReservations(copyDb);
  if (!reservationsRead.readable ||
      !reservationsCoverConfState(record, reservationsRead.value)) {
    return Object.freeze({valid: false});
  }
  return Object.freeze({
    valid: true,
    raftRsDescriptor: {
      groupId,
      appliedIndex: record.appliedIndex,
      appliedTerm: String(boundaryTerm),
      membershipGenerationIndex: record.membershipGenerationIndex,
      confState: record.confState,
      peerReservations: reservationsRead.value,
    },
  });
}

function backupCheckpointInWorker({sourceDbPath, stagingPayloadPath}) {
  fs.rmSync(stagingPayloadPath, {force: true});
  const sourceConn = new Database(sourceDbPath, {
    readonly: true,
    timeout: WORKER_SQLITE_TIMEOUT_MS,
  });
  try {
    sourceConn.pragma(PRAGMA_SYNCHRONOUS_OFF);
    sourceConn.prepare(VACUUM_INTO_SQL).run(stagingPayloadPath);
    return {ok: true};
  } finally {
    sourceConn.close();
  }
}

function prepareCopyDbInWorker(stagingPayload, raftRsGroupId, entity) {
  const copyDb = new Database(stagingPayload);
  try {
    copyDb.pragma(PRAGMA_SYNCHRONOUS_OFF);
    if (hasPendingPreparedParticipantTransactions(copyDb)) {
      return {
        prepared: false,
        refusal: {
          outcome: CREATION.PREPARED_TRANSACTIONS_PENDING,
          reasons: [RAFT_RS_CHECKPOINT_REASON.PREPARED_TRANSACTIONS],
        },
      };
    }
    const facts = readRaftRsCheckpointFacts(copyDb, raftRsGroupId);
    if (!facts.valid) {
      return {
        prepared: false,
        refusal: {
          outcome: CREATION.APPLY_WATERMARK_DIVERGENCE,
          reasons: [RAFT_RS_CHECKPOINT_REASON.BOUNDARY],
        },
      };
    }
    const maxCommittedHlc = computeRaftRsMaxCommittedHlc(copyDb, raftRsGroupId);
    scrubRaftRsCheckpointPayload(copyDb, entity.kind, entity.id);
    return {
      prepared: true,
      raftRsDescriptor: facts.raftRsDescriptor,
      maxCommittedHlc,
    };
  } finally {
    copyDb.close();
  }
}

function sealCheckpointInWorker({stagingDir, stagingPayload, raftRsGroupId, identity}) {
  const prepared = prepareCopyDbInWorker(
    stagingPayload, raftRsGroupId, identity.entity);
  if (!prepared.prepared) {
    return prepared.refusal;
  }
  for (const sidecar of sidecarPaths(stagingPayload)) {
    fs.rmSync(sidecar, {force: true});
  }
  fsyncFileSync(stagingPayload);
  const {byteLength, digest} = streamedFileDigestSync(stagingPayload);
  const payloadKind = RAFT_CHECKPOINT_PAYLOAD_KIND.RAFT_RS_REPLICA_IMAGE;
  const committedIndex = Number(prepared.raftRsDescriptor.appliedIndex);
  const descriptor = buildCheckpointDescriptor({
    clusterId: identity.clusterId,
    raftGroupId: identity.raftGroupId,
    entity: identity.entity,
    membershipEpoch: identity.membershipEpoch,
    lastIncludedIndex: committedIndex,
    lastIncludedTerm: Number(prepared.raftRsDescriptor.appliedTerm),
    maxCommittedHlc: prepared.maxCommittedHlc ?? NO_COMMITTED_HLC,
    payloadKind,
    payloadVersion: RAFT_CHECKPOINT_PAYLOAD_VERSION[payloadKind],
    payloadByteLength: byteLength,
    payloadDigest: digest,
    raftRs: prepared.raftRsDescriptor,
  });
  const stagedDescriptor = path.join(stagingDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE);
  writeAtomicDurable(stagedDescriptor, descriptor);
  const validation = validateCheckpointSync({
    checkpointDir: stagingDir,
    skipDigest: true,
  });
  return validation.outcome === VALIDATION.VALID ?
    {outcome: CREATION.CREATED, committedIndex, descriptor} :
    {outcome: CREATION.IMAGE_REJECTED, reasons: [...validation.reasons], validation};
}

function copyAndHashFileSync(sourcePath, destinationPath) {
  const hash = createHash(HASH_ALGORITHM);
  const buffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const srcFd = fs.openSync(sourcePath, FS_OPEN_MODE.READ);
  let dstFd = -1;
  try {
    dstFd = fs.openSync(destinationPath, FS_OPEN_MODE.WRITE, FILE_MODE);
    for (;;) {
      const bytesRead = fs.readSync(srcFd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const slice = buffer.subarray(0, bytesRead);
      hash.update(slice);
      let written = 0;
      while (written < bytesRead) {
        written += fs.writeSync(dstFd, slice, written, bytesRead - written);
      }
    }
    fs.fsyncSync(dstFd);
  } finally {
    if (dstFd >= 0) fs.closeSync(dstFd);
    fs.closeSync(srcFd);
  }
  return `${DIGEST_PREFIX}${hash.digest(DIGEST_ENCODING)}`;
}

function stageInstallInWorker({
  sourcePayloadPath, stagingPayloadPath, expectedPayloadDigest,
}) {
  const stagedDigest = copyAndHashFileSync(sourcePayloadPath, stagingPayloadPath);
  if (stagedDigest !== expectedPayloadDigest) {
    return {ok: false, digestMismatch: true};
  }
  return {ok: true};
}

function fileDigestInWorker({filePath}) {
  if (!fs.existsSync(filePath)) {
    return {exists: false};
  }
  return {exists: true, ...streamedFileDigestSync(filePath)};
}

function normalizeWalCheckpointRow(rows) {
  const row = Array.isArray(rows) ? rows[0] : rows;
  return {
    busy: Number.isFinite(row?.busy) ? row.busy : 0,
    log: Number.isFinite(row?.log) ? row.log : 0,
    checkpointed: Number.isFinite(row?.checkpointed) ? row.checkpointed : 0,
  };
}

// Single-writer SQLite WAL invariant: worker threads NEVER commit write
// transactions (like incremental_vacuum) against a live replica DB because
// doing so advances the DB write version and triggers SQLITE_BUSY_SNAPSHOT on
// the owner connection. Off-thread worker runs strictly non-mutating WAL
// checkpoints, and bounded incremental_vacuum runs solely on the owner's
// writer connection between macrotask yields.
function walCheckpointPassiveInWorker({sourceDbPath, allowTruncate = false}) {
  const conn = new Database(sourceDbPath, {fileMustExist: true, timeout: WORKER_SQLITE_TIMEOUT_MS});
  try {
    const passiveStartMs = readRaftDurabilityClockMs();
    const passive = normalizeWalCheckpointRow(conn.pragma(WAL_CHECKPOINT_PASSIVE_PRAGMA));
    const passiveDurationMs = readRaftDurabilityClockMs() - passiveStartMs;
    if (!allowTruncate || passive.busy !== 0 || passive.log <= 0 ||
        passive.checkpointed !== passive.log) {
      return {passive, passiveDurationMs, truncate: null, truncateDurationMs: 0};
    }
    conn.pragma(PRAGMA_BUSY_TIMEOUT_ZERO);
    const truncateStartMs = readRaftDurabilityClockMs();
    const truncate = normalizeWalCheckpointRow(conn.pragma(WAL_CHECKPOINT_TRUNCATE_PRAGMA));
    const truncateDurationMs = readRaftDurabilityClockMs() - truncateStartMs;
    return {passive, passiveDurationMs, truncate, truncateDurationMs};
  } finally {
    conn.close();
  }
}

function canStepSingleWriterVacuum(db, shouldContinue) {
  return Boolean(db?.open) && !db.inTransaction && (!shouldContinue || shouldContinue());
}

function isIncrementalVacuumReady(db, pageBudget, maxSteps, shouldContinue) {
  return canStepSingleWriterVacuum(db, shouldContinue) &&
    pageBudget > 0 && maxSteps > 0 &&
    db.pragma(PRAGMA_AUTO_VACUUM, {simple: true}) === AUTO_VACUUM_INCREMENTAL_MODE;
}

async function runSingleWriterIncrementalVacuumAsync(db, {
  pageBudget = SINGLE_WRITER_VACUUM_PAGE_BUDGET,
  maxSteps = SINGLE_WRITER_VACUUM_MAX_STEPS,
  shouldContinue = null,
  timeSource,
} = {}) {
  if (!isIncrementalVacuumReady(db, pageBudget, maxSteps, shouldContinue)) {
    return null;
  }
  let remaining = db.pragma(PRAGMA_FREELIST_COUNT, {simple: true});
  let reclaimedPages = 0;
  let steps = 0;
  while (steps < maxSteps && remaining > 0 && canStepSingleWriterVacuum(db, shouldContinue)) {
    db.pragma(`incremental_vacuum(${pageBudget})`);
    steps += 1;
    const nextRemaining = db.pragma(PRAGMA_FREELIST_COUNT, {simple: true});
    if (nextRemaining >= remaining) break;
    reclaimedPages += remaining - nextRemaining;
    remaining = nextRemaining;
    if (steps < maxSteps && remaining > 0) {
      await yieldTimeSourceTurn(timeSource);
    }
  }
  return {reclaimedPages, remainingFreelistPages: remaining, steps};
}

function executeWorkerTask(task, payload) {
  switch (task) {
  case SNAPSHOT_WORKER_TASK.BACKUP_CHECKPOINT:
    return backupCheckpointInWorker(payload);
  case SNAPSHOT_WORKER_TASK.SEAL_CHECKPOINT:
    return sealCheckpointInWorker(payload);
  case SNAPSHOT_WORKER_TASK.READ_CHECKPOINT:
    return validateCheckpointSync(payload);
  case SNAPSHOT_WORKER_TASK.STAGE_INSTALL:
    return stageInstallInWorker(payload);
  case SNAPSHOT_WORKER_TASK.FILE_DIGEST:
    return fileDigestInWorker(payload);
  case SNAPSHOT_WORKER_TASK.WAL_CHECKPOINT_PASSIVE:
    return walCheckpointPassiveInWorker(payload);
  default:
    throw new Error(`Unknown snapshot worker task: ${String(task)}`);
  }
}

function serializeWorkerError(error) {
  return {
    name: typeof error?.name === 'string' ? error.name : WORKER_ERROR_DEFAULT.NAME,
    message: typeof error?.message === 'string' ? error.message : String(error),
    ...(error?.code !== undefined ? {code: error.code} : {}),
    ...(typeof error?.stack === 'string' ? {stack: error.stack} : {}),
    ...(error?.consensus !== undefined ? {consensus: error.consensus} : {}),
  };
}

function deserializeWorkerError(serialized) {
  const err = new Error(serialized.message);
  if (serialized.name) err.name = serialized.name;
  if (serialized.code !== undefined) err.code = serialized.code;
  if (serialized.stack) err.stack = serialized.stack;
  if (serialized.consensus !== undefined) err.consensus = serialized.consensus;
  return err;
}

if (!isMainThread && workerData?.[WORKER_DATA_FLAG] === true && parentPort) {
  parentPort.on(WORKER_EVENT.MESSAGE, ({id, task, payload}) => {
    try {
      const value = executeWorkerTask(task, payload);
      parentPort.postMessage({id, ok: true, value});
    } catch (error) {
      parentPort.postMessage({id, ok: false, error: serializeWorkerError(error)});
    }
  });
}

// ---------------------------------------------------------------------------
// Owner-held lazy persistent worker host (unref'd when idle).
// ---------------------------------------------------------------------------

function createDefaultSnapshotIoWorker() {
  return new Worker(resolveSnapshotIoWorkerScriptPath(), {
    workerData: {[WORKER_DATA_FLAG]: true},
  });
}

class SnapshotIoWorkerHost {
  #active = null;
  #nextRequestId = 1;
  #createWorker;

  constructor({createWorker = createDefaultSnapshotIoWorker} = {}) {
    this.#createWorker = createWorker;
  }

  #rejectWorkerPending(workerState, error) {
    const entries = [...workerState.pending.values()];
    workerState.pending.clear();
    for (const entry of entries) {
      entry.reject(error);
    }
  }

  #ensureWorkerState() {
    if (this.#active !== null) {
      return this.#active;
    }
    const worker = this.#createWorker();
    const workerState = {worker, pending: new Map()};
    worker.on(WORKER_EVENT.MESSAGE, (message) => {
      const entry = workerState.pending.get(message.id);
      if (!entry) return;
      workerState.pending.delete(message.id);
      if (workerState.pending.size === 0 && this.#active === workerState) {
        worker.unref();
      }
      if (message.ok) {
        entry.resolve(message.value);
      } else {
        entry.reject(deserializeWorkerError(message.error));
      }
    });
    worker.on(WORKER_EVENT.ERROR, (error) => {
      if (this.#active === workerState) {
        this.#active = null;
      }
      this.#rejectWorkerPending(workerState, error);
    });
    worker.on(WORKER_EVENT.EXIT, (code) => {
      if (this.#active === workerState) {
        this.#active = null;
      }
      if (workerState.pending.size > 0) {
        this.#rejectWorkerPending(
          workerState,
          new Error(`Snapshot I/O worker exited unexpectedly with code ${code}`));
      }
    });
    this.#active = workerState;
    return workerState;
  }

  run(task, payload) {
    const workerState = this.#ensureWorkerState();
    const id = this.#nextRequestId;
    this.#nextRequestId += 1;
    workerState.worker.ref();
    return new Promise((resolve, reject) => {
      workerState.pending.set(id, {resolve, reject});
      try {
        workerState.worker.postMessage({id, task, payload});
      } catch (error) {
        workerState.pending.delete(id);
        if (workerState.pending.size === 0 && this.#active === workerState) {
          workerState.worker.unref();
        }
        reject(error);
      }
    });
  }
}

const snapshotIoWorkerHost = new SnapshotIoWorkerHost();

function runSnapshotWorkerTask(task, payload) {
  return snapshotIoWorkerHost.run(task, payload);
}

export {
  ensureDirectoryAsync,
  fsyncDirectoryAsync,
  fsyncFileAsync,
  readCheckpointDescriptorSync,
  runSingleWriterIncrementalVacuumAsync,
  runSnapshotWorkerTask,
  SNAPSHOT_WORKER_TASK,
  SnapshotIoWorkerHost,
  streamedFileDigestAsync,
  streamedFileDigestSync,
  validateCheckpointSync,
  writeAllToHandle,
  writeAtomicDurableAsync,
};
