// Raft snapshot generation retention (quest raft-snapshot-retention-compaction,
// spec solve/specs/raft-snapshot-transfer-install/retention-compaction-design.md,
// S5/R4). Owns the bounded-count sweep over sealed checkpoint generations and
// the pin extraction from the durable install/transfer markers. Retention
// policy constants live HERE: the protocol surfaces (compaction, transfer,
// install) take only explicit indexes and durable proof — policy never leaks
// into protocol semantics (epic open question 3, resolved).
//
// Single-process ownership assumption (documented, R4): one process owns a
// checkpointsRoot at a time, so the sweep and the receiver publish path are
// same-process and the transfer-marker GC exception below is race-free. A
// cross-process sweep would be TOCTOU-unsafe and is out of contract.

import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  RAFT_CHECKPOINT_DESCRIPTOR_FILE,
  RAFT_CHECKPOINT_PAYLOAD_FILE,
} from './snapshot-checkpoint-constants.js';
import {fsyncDirectoryAsync} from './snapshot-io-worker.js';
import {
  RAFT_SNAPSHOT_INSTALL_DIRNAME,
  RAFT_SNAPSHOT_INSTALL_MARKER_FILE,
  RAFT_SNAPSHOT_INSTALL_STATE,
} from './snapshot-install-constants.js';
import {
  RAFT_SNAPSHOT_TRANSFER_DIRNAME,
  RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FILE,
} from './snapshot-transfer-constants.js';

// Bounded retention: how many newest complete generations survive an
// unpinned sweep (R4 default). The newest complete generation additionally
// NEVER goes away, even when this count is configured to zero — it is the
// sole recovery source for an admitted transfer.
const RAFT_SNAPSHOT_RETAINED_GENERATION_COUNT = 2;

// Sentinel for "no complete generation exists" in the typed report — index 0
// is never a generation name (generations are named by lastIncludedIndex > 0
// in practice, and 0 is the virgin marker everywhere else in this protocol).
const NO_GENERATION_INDEX = 0;

const DECIMAL_RADIX = 10;
const UTF8 = 'utf8';
const ERRNO_ENOENT = 'ENOENT';
const STAT_IF_PRESENT = Object.freeze({throwIfNoEntry: false});
const SWEEPING_DIR_PREFIX = '.sweeping-';
const SWEEPING_DIR_NAME = /^\.sweeping-\d+-[a-f0-9]{8}$/u;
const SWEEPING_TOKEN_BYTES = 4;
const SWEEP_TOKEN_ENCODING = 'hex';
const LOCAL_STAGING_PREFIX = '.staging-';
const LOCAL_STAGING_TOKEN_BYTES = 8;
const LOCAL_STAGING_NAME = /^\.staging-[a-f0-9]{16}$/u;
const DETACH_NOT_FOUND = Object.freeze({detached: false});
const READ_PUBLICATION_ACTIVE = Object.freeze({acquired: false});
const READ_PRIVATE_PATH = Object.freeze({acquired: true, release() {}});
const PUBLICATION_RESERVATION_UNAVAILABLE = Object.freeze({acquired: false});

// Owner-held in-process retention pins (ref-counted per resolved checkpointsRoot).
// Protects active catch-up installs and receiver publish transitions across the
// window between transfer staging deletion and install marker publication.
class InProcessRetentionPinRegistry {
  #generationPinCountsByRoot = new Map();
  #activeCatchupCountByRoot = new Map();
  #activeSweepingDirs = new Set();
  #localStages = new Set();
  #publications = new Set();

  reserveStage(checkpointsRoot) {
    const token = randomBytes(LOCAL_STAGING_TOKEN_BYTES).toString(SWEEP_TOKEN_ENCODING);
    const name = `${LOCAL_STAGING_PREFIX}${token}`;
    const stagingDir = path.resolve(checkpointsRoot, name);
    this.#localStages.add(stagingDir);
    return {stagingDir, release: () => this.#localStages.delete(stagingDir)};
  }

  hasActiveStage(checkpointsRoot) {
    const root = this.#normalizeRoot(checkpointsRoot);
    for (const stage of this.#localStages) {
      if (path.dirname(stage) === root) return true;
    }
    return false;
  }

  ownsStage(stagingDir) {
    return this.#localStages.has(path.resolve(stagingDir));
  }

  publishing(checkpointsRoot, index) {
    return this.#publications.has(path.resolve(checkpointsRoot, String(index)));
  }

  // Publication is exclusive with another writer and with observations of
  // this generation. The generation stays pinned after becoming readable,
  // until the publisher's final sweep or consumer handoff is complete.
  reservePublication(checkpointsRoot, index) {
    const key = path.resolve(checkpointsRoot, String(index));
    if (this.listPinnedGenerations(checkpointsRoot).includes(index)) {
      return PUBLICATION_RESERVATION_UNAVAILABLE;
    }
    const unpin = this.pinGeneration(checkpointsRoot, index);
    this.#publications.add(key);
    const reveal = () => this.#publications.delete(key);
    return {acquired: true, reveal, release() {
      reveal();
      unpin();
    }};
  }

  #normalizeRoot(checkpointsRoot) {
    return path.resolve(checkpointsRoot);
  }

  pinGeneration(checkpointsRoot, generationIndex) {
    const rootKey = this.#normalizeRoot(checkpointsRoot);
    let counts = this.#generationPinCountsByRoot.get(rootKey);
    if (!counts) {
      counts = new Map();
      this.#generationPinCountsByRoot.set(rootKey, counts);
    }
    counts.set(generationIndex, (counts.get(generationIndex) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.#generationPinCountsByRoot.get(rootKey);
      if (!current) return;
      const next = (current.get(generationIndex) ?? 0) - 1;
      if (next <= 0) {
        current.delete(generationIndex);
        if (current.size === 0) {
          this.#generationPinCountsByRoot.delete(rootKey);
        }
      } else {
        current.set(generationIndex, next);
      }
    };
  }

  pinCatchupRoot(checkpointsRoot) {
    const rootKey = this.#normalizeRoot(checkpointsRoot);
    this.#activeCatchupCountByRoot.set(
      rootKey, (this.#activeCatchupCountByRoot.get(rootKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.#activeCatchupCountByRoot.get(rootKey) ?? 0) - 1;
      if (next <= 0) {
        this.#activeCatchupCountByRoot.delete(rootKey);
      } else {
        this.#activeCatchupCountByRoot.set(rootKey, next);
      }
    };
  }

  listPinnedGenerations(checkpointsRoot) {
    const counts = this.#generationPinCountsByRoot.get(
      this.#normalizeRoot(checkpointsRoot));
    return counts ? [...counts.keys()] : [];
  }

  isCatchupActive(checkpointsRoot) {
    return (this.#activeCatchupCountByRoot.get(
      this.#normalizeRoot(checkpointsRoot)) ?? 0) > 0;
  }

  trackSweepingDir(dirPath) {
    this.#activeSweepingDirs.add(path.resolve(dirPath));
  }

  untrackSweepingDir(dirPath) {
    this.#activeSweepingDirs.delete(path.resolve(dirPath));
  }

  isSweepingDirActive(dirPath) {
    return this.#activeSweepingDirs.has(path.resolve(dirPath));
  }
}

const inProcessRetentionPins = new InProcessRetentionPinRegistry();

function pinGenerationInProcess(checkpointsRoot, generationIndex) {
  return inProcessRetentionPins.pinGeneration(checkpointsRoot, generationIndex);
}

function pinCatchupInstallRoot(checkpointsRoot) {
  return inProcessRetentionPins.pinCatchupRoot(checkpointsRoot);
}

function isCatchupInstallActive(checkpointsRoot) {
  return inProcessRetentionPins.isCatchupActive(checkpointsRoot);
}

function hasInProcessCheckpointPins(checkpointsRoot) {
  return inProcessRetentionPins.hasActiveStage(checkpointsRoot) ||
    inProcessRetentionPins.isCatchupActive(checkpointsRoot) ||
    inProcessRetentionPins.listPinnedGenerations(checkpointsRoot).length > 0;
}

// Install-marker states that pin their generation (an active install). A
// REJECTED marker is not an active install per R4 and does NOT pin — its
// generation stays protected only by the newest/bounded rules.
const PINNING_INSTALL_STATES = Object.freeze([
  RAFT_SNAPSHOT_INSTALL_STATE.STAGING,
  RAFT_SNAPSHOT_INSTALL_STATE.STAGED,
  RAFT_SNAPSHOT_INSTALL_STATE.INSTALLED,
]);

function parseGenerationDirName(name) {
  const index = Number.parseInt(name, DECIMAL_RADIX);
  return Number.isSafeInteger(index) && index >= 0 && name === String(index) ?
    index :
    null;
}

function readRootDirectoryEntries(root) {
  try {
    return fs.readdirSync(root, {withFileTypes: true});
  } catch (error) {
    if (error?.code === ERRNO_ENOENT) {
      return [];
    }
    throw error;
  }
}

function listNumericDirectories(root) {
  return readRootDirectoryEntries(root)
    .filter((entry) => entry.isDirectory())
    .map((entry) => parseGenerationDirName(entry.name))
    .filter((index) => index !== null)
    .sort((left, right) => left - right);
}

function listOrphanedSweepingDirectories(root) {
  return readRootDirectoryEntries(root)
    .filter((entry) => entry.isDirectory() &&
      SWEEPING_DIR_NAME.test(entry.name))
    .map((entry) => path.join(root, entry.name))
    .filter((dirPath) => !inProcessRetentionPins.isSweepingDirActive(dirPath));
}

/**
 * List sealed checkpoint generations (ascending lastIncludedIndex) under a
 * checkpoint root. Staging and non-generation entries are ignored. Note this
 * is a NAME listing: completeness (descriptor presence) is re-checked per
 * candidate by consumers that need it (S1 publication-token semantics).
 * @param {string} checkpointsRoot durable checkpoint root directory
 * @return {number[]} ascending generation indices
 */
function listCheckpointGenerations(checkpointsRoot) {
  return listNumericDirectories(checkpointsRoot).filter((index) =>
    !inProcessRetentionPins.publishing(checkpointsRoot, index));
}

// A stage guards root retirement even while the worker has yet to discover
// the applied index. Only this owner's exact random namespace is reclaimable.
function reserveCheckpointStage(checkpointsRoot) {
  return inProcessRetentionPins.reserveStage(checkpointsRoot);
}

function abandonedStages(checkpointsRoot) {
  return readRootDirectoryEntries(checkpointsRoot)
    .filter((entry) => entry.isDirectory() && LOCAL_STAGING_NAME.test(entry.name))
    .map((entry) => path.join(checkpointsRoot, entry.name))
    .filter((stage) => !inProcessRetentionPins.ownsStage(stage) &&
      !inProcessRetentionPins.isSweepingDirActive(stage));
}

// Closed-handle restart. Incoming resumable transfers and install markers
// have separate owners, as do unknown non-generation entries.
function recoverCheckpointStages(checkpointsRoot) {
  for (const stage of abandonedStages(checkpointsRoot)) {
    fs.rmSync(stage, {recursive: true, force: true});
  }
}

function reserveCheckpointPublication(checkpointsRoot, index, {receiving}) {
  if (readInstallMarkerPin(checkpointsRoot) === index ||
      (!receiving && readTransferMarkerPins(checkpointsRoot).includes(index))) {
    return PUBLICATION_RESERVATION_UNAVAILABLE;
  }
  return inProcessRetentionPins.reservePublication(checkpointsRoot, index);
}

// Acquisition and publication visibility are checked in the same turn.
// An invalid observation may be discarded only while its read pin still owns
// these bytes, with no yield between that pin's release and detachment.
function acquireCheckpointRead(checkpointDir) {
  const resolvedDir = path.resolve(checkpointDir);
  const root = path.dirname(resolvedDir);
  const index = parseGenerationDirName(path.basename(resolvedDir));
  if (index === null) return READ_PRIVATE_PATH;
  if (inProcessRetentionPins.publishing(root, index)) return READ_PUBLICATION_ACTIVE;
  const unpin = pinGenerationInProcess(root, index);
  let active = true;
  const release = () => {
    active = false;
    unpin();
  };
  return {acquired: true, generationIndex: index, release, discardInvalid() {
    if (!active) return;
    release();
    if (isCatchupInstallActive(root) ||
        gatherRetentionPins({checkpointsRoot: root}).includes(index)) {
      return;
    }
    return detachInvalidCheckpoint(root, index);
  }};
}

function generationDirectory(checkpointsRoot, generationIndex) {
  return path.join(checkpointsRoot, String(generationIndex));
}

function hasGenerationDescriptor(checkpointsRoot, generationIndex) {
  const generationDir = generationDirectory(checkpointsRoot, generationIndex);
  const descriptor = fs.lstatSync(
    path.join(generationDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE), STAT_IF_PRESENT);
  const payload = fs.lstatSync(
    path.join(generationDir, RAFT_CHECKPOINT_PAYLOAD_FILE), STAT_IF_PRESENT);
  return Boolean(descriptor && payload);
}

// Descriptor-first deletion: the descriptor IS the publication token, so
// removing it FIRST makes a crash-interrupted removal read as a typed
// `partial`, never as a valid generation. Then the payload, then the dir.
function removeGenerationDirectory(generationDir) {
  fs.rmSync(
    path.join(generationDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE), {force: true});
  fs.rmSync(
    path.join(generationDir, RAFT_CHECKPOINT_PAYLOAD_FILE), {force: true});
  fs.rmSync(generationDir, {recursive: true, force: true});
}

async function removeGenerationDirectoryAsync(generationDir) {
  await fs.promises.rm(
    path.join(generationDir, RAFT_CHECKPOINT_DESCRIPTOR_FILE), {force: true});
  await fs.promises.rm(
    path.join(generationDir, RAFT_CHECKPOINT_PAYLOAD_FILE), {force: true});
  await fs.promises.rm(generationDir, {recursive: true, force: true});
}

// S2 install-marker pin: the marker's generationIndex for the active-install
// states only. Unreadable/corrupt markers pin nothing — the newest/bounded
// rules still hold the recovery floor.
function readInstallMarkerPin(checkpointsRoot) {
  const markerFile = path.join(
    checkpointsRoot,
    RAFT_SNAPSHOT_INSTALL_DIRNAME,
    RAFT_SNAPSHOT_INSTALL_MARKER_FILE);
  let markerBytes;
  try {
    markerBytes = fs.readFileSync(markerFile, UTF8);
  } catch (error) {
    if (error?.code === ERRNO_ENOENT) return null;
    throw error;
  }
  try {
    const marker = JSON.parse(markerBytes);
    const pinning = PINNING_INSTALL_STATES.includes(marker?.state);
    return pinning && Number.isSafeInteger(marker.generationIndex) ?
      marker.generationIndex :
      null;
  } catch (_error) {
    return null;
  }
}

// S3 transfer pins: every numeric transfer staging directory whose progress
// marker exists. Marker existence (not staged-payload existence) is the pin
// condition, so the receiver's publish window (payload renamed into the
// generation dir, descriptor not yet written) stays covered.
function readTransferMarkerPins(checkpointsRoot) {
  const transferRoot = path.join(
    checkpointsRoot, RAFT_SNAPSHOT_TRANSFER_DIRNAME);
  return listNumericDirectories(transferRoot).filter((index) =>
    fs.lstatSync(path.join(
      transferRoot,
      String(index),
      RAFT_SNAPSHOT_TRANSFER_PROGRESS_MARKER_FILE), STAT_IF_PRESENT));
}

/**
 * Union of every retention pin for one checkpoints root: the durable install
 * marker (staging/staged/installed only), every durable transfer progress
 * marker, and the caller's in-process pins (the S4 dispatcher's in-flight
 * generation indexes). EVERY sweep invocation must receive this full set.
 * @param {Object} options pin sources
 * @param {string} options.checkpointsRoot durable checkpoint root directory
 * @param {number[]} [options.inProcessPins] in-process generation pins
 * @return {number[]} frozen ascending deduplicated pin indexes
 */
function gatherRetentionPins(options) {
  const pins = new Set();
  const installPin = readInstallMarkerPin(options.checkpointsRoot);
  if (installPin !== null) {
    pins.add(installPin);
  }
  for (const index of readTransferMarkerPins(options.checkpointsRoot)) {
    pins.add(index);
  }
  for (const index of inProcessRetentionPins.listPinnedGenerations(
    options.checkpointsRoot)) {
    pins.add(index);
  }
  for (const index of options.inProcessPins ?? []) {
    if (Number.isSafeInteger(index)) {
      pins.add(index);
    }
  }
  return Object.freeze([...pins].sort((left, right) => left - right));
}

function resolveRetainedCount(retainedGenerationCount) {
  return Number.isSafeInteger(retainedGenerationCount) &&
    retainedGenerationCount >= 0 ?
    retainedGenerationCount :
    RAFT_SNAPSHOT_RETAINED_GENERATION_COUNT;
}

function sweepReport(facts) {
  return Object.freeze({
    kept: Object.freeze(facts.kept),
    removed: Object.freeze(facts.removed),
    pinnedKept: Object.freeze(facts.pinnedKept),
    soleSourceKept: facts.soleSourceKept,
    garbageCollected: Object.freeze(facts.garbageCollected),
  });
}

// Atomically detach a generation directory from the live numeric namespace
// BEFORE yielding to async libuv deletion, so concurrent publish/selection
// cannot race with an in-flight async removal and crash-leftovers never read
// as live generations.
function detachGenerationForAsyncSweep(checkpointsRoot, index) {
  const generationDir = generationDirectory(checkpointsRoot, index);
  const token = randomBytes(SWEEPING_TOKEN_BYTES).toString(SWEEP_TOKEN_ENCODING);
  const trashDir = path.join(
    checkpointsRoot, `${SWEEPING_DIR_PREFIX}${index}-${token}`);
  try {
    fs.renameSync(generationDir, trashDir);
    return {detached: true, trashDir};
  } catch (error) {
    if (error?.code === ERRNO_ENOENT) {
      return DETACH_NOT_FOUND;
    }
    throw error;
  }
}

// Only exclusive publication or the read permit's synchronous discharge may
// detach these bytes. Recursive removal uses only the detached private name.
async function detachInvalidCheckpoint(checkpointsRoot, index) {
  const detached = detachGenerationForAsyncSweep(checkpointsRoot, index);
  if (!detached.detached) return;
  inProcessRetentionPins.trackSweepingDir(detached.trashDir);
  try {
    await fsyncDirectoryAsync(checkpointsRoot);
    await removeGenerationDirectoryAsync(detached.trashDir);
  } finally {
    inProcessRetentionPins.untrackSweepingDir(detached.trashDir);
  }
}

function classifyGenerations(checkpointsRoot) {
  const complete = [];
  const partial = [];
  for (const index of listCheckpointGenerations(checkpointsRoot)) {
    (hasGenerationDescriptor(checkpointsRoot, index) ? complete : partial)
      .push(index);
  }
  return {complete, partial};
}

// Synchronously detach half-removed (descriptor-less) numeric dirs, EXCEPT
// while a transfer marker for that index exists — the receiver's legitimate
// payload-only publish instant — or the index is explicitly pinned.
function detachGarbageGenerations(
  checkpointsRoot, partial, pinned, transferPins, trashDirsToDelete,
) {
  const garbageCollected = [];
  for (const index of partial) {
    if (transferPins.has(index) || pinned.has(index)) {
      continue;
    }
    const detached = detachGenerationForAsyncSweep(checkpointsRoot, index);
    if (detached.detached) {
      trashDirsToDelete.push(detached.trashDir);
      garbageCollected.push(index);
    }
  }
  return garbageCollected;
}

function detachCompleteGenerations(
  checkpointsRoot, complete, soleSourceKept, boundedKeep, catchupActive,
  pinned, trashDirsToDelete,
) {
  const kept = [];
  const removed = [];
  const pinnedKept = [];
  for (const index of complete) {
    if (index === soleSourceKept || boundedKeep.has(index)) {
      kept.push(index);
      continue;
    }
    if (catchupActive || pinned.has(index)) {
      kept.push(index);
      pinnedKept.push(index);
      continue;
    }
    const detached = detachGenerationForAsyncSweep(checkpointsRoot, index);
    if (detached.detached) {
      trashDirsToDelete.push(detached.trashDir);
      removed.push(index);
    }
  }
  return {kept, removed, pinnedKept};
}

/**
 * Asynchronously sweep one checkpoints root down to the bounded generation
 * count without ever removing a pinned generation or the newest complete
 * generation (the sole recovery source — R4's floor holds even when every pin
 * is forgotten). Eligible generations are synchronously detached out of the
 * live numeric namespace via O(1) `fs.renameSync` to `.sweeping-*` before
 * yielding to descriptor-first `fs.promises.rm`, eliminating TOCTOU races with
 * concurrent publishes or pins and avoiding main-thread `fs.rmSync` stalls.
 * Crash-leftover `.sweeping-*` directories are cleaned asynchronously as well.
 * @param {Object} options sweep request
 * @param {string} options.checkpointsRoot durable checkpoint root directory
 * @param {number} [options.retainedGenerationCount] newest complete
 *   generations to keep (default RAFT_SNAPSHOT_RETAINED_GENERATION_COUNT)
 * @param {number[]} [options.pinnedGenerationIndexes] full pin set (see
 *   gatherRetentionPins — every invocation must receive it)
 * @return {Promise<Object>} frozen typed report {kept, removed, pinnedKept,
 *   soleSourceKept, garbageCollected}; soleSourceKept names the newest
 *   complete generation (0 when none exists)
 */
async function sweepCheckpointGenerations(options) {
  const {checkpointsRoot} = options;
  const retainedCount = resolveRetainedCount(options.retainedGenerationCount);
  const catchupActive = inProcessRetentionPins.isCatchupActive(checkpointsRoot);
  const pinned = new Set(gatherRetentionPins({
    checkpointsRoot, inProcessPins: options.pinnedGenerationIndexes,
  }));
  const transferPins = new Set(readTransferMarkerPins(checkpointsRoot));
  const orphanedSweeping = listOrphanedSweepingDirectories(checkpointsRoot);
  const {complete, partial} = classifyGenerations(checkpointsRoot);
  const trashDirsToDelete = [...orphanedSweeping, ...abandonedStages(checkpointsRoot)];
  const garbageCollected = catchupActive ?
    [] :
    detachGarbageGenerations(
      checkpointsRoot, partial, pinned, transferPins, trashDirsToDelete);
  const soleSourceKept = complete.length > 0 ?
    complete[complete.length - 1] :
    NO_GENERATION_INDEX;
  const boundedKeep = new Set(
    complete.slice(Math.max(complete.length - retainedCount, 0)));
  const {kept, removed, pinnedKept} = detachCompleteGenerations(
    checkpointsRoot, complete, soleSourceKept, boundedKeep, catchupActive,
    pinned, trashDirsToDelete);
  for (const trashDir of trashDirsToDelete) {
    inProcessRetentionPins.trackSweepingDir(trashDir);
  }
  try {
    for (const trashDir of trashDirsToDelete) {
      await removeGenerationDirectoryAsync(trashDir);
    }
  } finally {
    for (const trashDir of trashDirsToDelete) {
      inProcessRetentionPins.untrackSweepingDir(trashDir);
    }
  }
  return sweepReport(
    {kept, removed, pinnedKept, soleSourceKept, garbageCollected});
}

export {
  acquireCheckpointRead,
  detachInvalidCheckpoint,
  reserveCheckpointPublication,
  reserveCheckpointStage,
  recoverCheckpointStages,
  gatherRetentionPins,
  hasInProcessCheckpointPins,
  isCatchupInstallActive,
  listCheckpointGenerations,
  pinCatchupInstallRoot,
  pinGenerationInProcess,
  RAFT_SNAPSHOT_RETAINED_GENERATION_COUNT,
  removeGenerationDirectory,
  sweepCheckpointGenerations,
};
