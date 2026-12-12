// Raft snapshot atomic install (quest raft-snapshot-atomic-install, R3).
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import Database from 'better-sqlite3';
import {ENTITY_TYPE} from '../constants/addresses.js';
import {ensureDirectory, exactKeys, fsyncDirectory, readCanonicalJson,
  writeAtomicDurable} from '../runtime/oci-host-agent-durable-files.js';
import {RAFT_CHECKPOINTS_DIRNAME, RAFT_CHECKPOINT_PAYLOAD_FILE, RAFT_CHECKPOINT_PAYLOAD_KIND,
  RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME} from './snapshot-checkpoint-constants.js';
import {RaftRsDurableStore} from './raft-rs-durable-store.js';
import {RAFT_RS_ZERO_INDEX} from './raft-rs-durable-store-constants.js';
import {raftRsConfStateKey} from './raft-rs-conf-state-key.js';
import {inspectSnapshotReceiver, snapshotReceiverStillAdmitted}
  from './snapshot-receiver-admission.js';
import {prepareReplicaLifecycleForSnapshot}
  from './raft-rs-replica-lifecycle-owner.js';
import {RAFT_OPERATION_OUTCOME} from './raft-operation-port-constants.js';
import {readRaftRsPeerIdentityReservations} from './raft-rs-peer-identity.js';
import {readCheckpoint, readCheckpointAsync} from './snapshot-checkpoint-store.js';
import {fsyncFileAsync, runSnapshotWorkerTask, SNAPSHOT_WORKER_TASK,
  streamedFileDigestSync} from './snapshot-io-worker.js';
import {isReplicaCreateInstallAuthority, replicaCreateInstallAuthoritiesEqual}
  from '../node/replica-create-admission-evidence.js';
import {RAFT_SNAPSHOT_INSTALL_DIRNAME, RAFT_SNAPSHOT_INSTALL_DETAIL,
  RAFT_SNAPSHOT_INSTALL_ARTIFACT_OUTCOME, RAFT_SNAPSHOT_INSTALL_MARKER_FIELDS,
  RAFT_SNAPSHOT_INSTALL_MARKER_FILE, RAFT_SNAPSHOT_INSTALL_MARKER_KIND,
  RAFT_SNAPSHOT_INSTALL_NO_REJECTION, RAFT_SNAPSHOT_INSTALL_OUTCOME,
  RAFT_SNAPSHOT_INSTALL_REJECTION, RAFT_SNAPSHOT_INSTALL_STAGING_FILE,
  RAFT_SNAPSHOT_INSTALL_STATE} from './snapshot-install-constants.js';
import {assertStorageArtifactsUnlinkSafe} from '../storage/retained-read-view-custody.js';
import {acquireCheckpointRead, hasInProcessCheckpointPins, isCatchupInstallActive,
  listCheckpointGenerations, recoverCheckpointStages, removeGenerationDirectory} from './snapshot-retention.js';

const OUTCOME = RAFT_SNAPSHOT_INSTALL_OUTCOME;
const STATE = RAFT_SNAPSHOT_INSTALL_STATE;
const REJECTION = RAFT_SNAPSHOT_INSTALL_REJECTION;
const INSTALL_ID_BYTES = 16;
const MARKER_ERROR_CODE = 'RAFT_SNAPSHOT_INSTALL_MARKER_CORRUPT';
const DB_EXTENSION = '.db';
const CATCHUP_INSTALL_ACTIVE_OUTCOME = 'catchup_install_active';
const CHECKPOINT_GENERATION_PINNED_OUTCOME = 'checkpoint_generation_pinned';
const CHECKPOINT_PIN_CLEAR = Object.freeze({pinned: false, entry: null});
const ERRNO_ENOENT = 'ENOENT';
const ERRNO_ENOTEMPTY = 'ENOTEMPTY';
const INSTALL_BINDING_TABLE = '_raft_snapshot_install_binding';
const NO_CREATE_AUTHORITY = Object.freeze({});
const NO_CREATE_AUTHORITY_JSON = '{}';
const ABSENT_PREINSTALL_DIGEST = 'absent';
const INSTALL_MARKER_KINDS = new Set(
  Object.values(RAFT_SNAPSHOT_INSTALL_MARKER_KIND));
const MEMORY_DB_PATH = ':memory:';
function installResult(outcome, detail = {}) {
  return Object.freeze({outcome, ...detail});
}

function resolveReplicaCheckpointsRoot(replicaDbPath) {
  return path.join(path.dirname(replicaDbPath), RAFT_CHECKPOINTS_DIRNAME,
    path.basename(replicaDbPath, DB_EXTENSION));
}

function installDir(checkpointsRoot) {
  return path.join(checkpointsRoot, RAFT_SNAPSHOT_INSTALL_DIRNAME);
}

function markerPath(checkpointsRoot) {
  return path.join(installDir(checkpointsRoot), RAFT_SNAPSHOT_INSTALL_MARKER_FILE);
}

function stagingPath(checkpointsRoot) {
  return path.join(installDir(checkpointsRoot), RAFT_SNAPSHOT_INSTALL_STAGING_FILE);
}

function readMarker(checkpointsRoot) {
  const file = markerPath(checkpointsRoot);
  if (!fs.existsSync(file)) return null;
  const marker = readCanonicalJson(file, MARKER_ERROR_CODE);
  if (!exactKeys(marker, RAFT_SNAPSHOT_INSTALL_MARKER_FIELDS) ||
      !INSTALL_MARKER_KINDS.has(marker.kind)) {
    throw Object.assign(new Error(MARKER_ERROR_CODE), {code: MARKER_ERROR_CODE});
  }
  return marker;
}

function writeMarker(checkpointsRoot, marker) {
  ensureDirectory(installDir(checkpointsRoot));
  writeAtomicDurable(markerPath(checkpointsRoot), marker);
}

function markerValue(state, installId, generationIndex, rejectionReason,
  detail = {}) {
  if (!INSTALL_MARKER_KINDS.has(detail.kind)) {
    throw Object.assign(new Error(MARKER_ERROR_CODE), {code: MARKER_ERROR_CODE});
  }
  return Object.freeze({
    state, installId, generationIndex,
    rejectionReason: rejectionReason || RAFT_SNAPSHOT_INSTALL_NO_REJECTION,
    kind: detail.kind,
    createAuthority: detail.createAuthority || NO_CREATE_AUTHORITY,
    preInstallDigest: detail.preInstallDigest ?? ABSENT_PREINSTALL_DIGEST,
  });
}

function markerDetail(marker) {
  return {kind: marker.kind,
    createAuthority: marker.createAuthority || NO_CREATE_AUTHORITY,
    preInstallDigest: marker.preInstallDigest ?? ABSENT_PREINSTALL_DIGEST};
}

function createAuthorityValid(authority) {
  return isReplicaCreateInstallAuthority(authority);
}

function fileDigestSync(file) {
  return fs.existsSync(file) ? streamedFileDigestSync(file).digest :
    ABSENT_PREINSTALL_DIGEST;
}

async function fileDigestAsync(file) {
  const result = await runSnapshotWorkerTask(
    SNAPSHOT_WORKER_TASK.FILE_DIGEST, {filePath: file});
  return result.exists ? result.digest : ABSENT_PREINSTALL_DIGEST;
}

function writeStagedInstallBinding(db, marker) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${INSTALL_BINDING_TABLE} (
    install_id TEXT PRIMARY KEY, create_authority TEXT NOT NULL)`);
  db.prepare(`INSERT INTO ${INSTALL_BINDING_TABLE}
    (install_id, create_authority) VALUES (?, ?)`)
    .run(marker.installId, JSON.stringify(marker.createAuthority));
}

function resolveCatchupHardState(raftRs, localHardState) {
  const localTerm = BigInt(localHardState?.term ?? RAFT_RS_ZERO_INDEX);
  const snapTerm = BigInt(raftRs.appliedTerm);
  if (localTerm > snapTerm) {
    return {
      term: String(localTerm),
      vote: String(localHardState?.vote ?? RAFT_RS_ZERO_INDEX),
      commit: raftRs.appliedIndex,
    };
  }
  return {
    term: raftRs.appliedTerm,
    vote: localTerm === snapTerm ?
      String(localHardState?.vote ?? RAFT_RS_ZERO_INDEX) : RAFT_RS_ZERO_INDEX,
    commit: raftRs.appliedIndex,
  };
}

function reconstructStagedRaftRsState(stagingDb, descriptor, receiver) {
  const {raftRs} = descriptor;
  const lifecycle = prepareReplicaLifecycleForSnapshot({
    db: stagingDb,
    groupId: raftRs.groupId,
    peerId: String(receiver.peerId),
    replicaIdentity: receiver.replicaIdentity,
    receiverIncarnation: receiver.incarnation,
  });
  if (lifecycle.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) {
    throw Object.assign(new Error(lifecycle.reason), {consensus: lifecycle});
  }
  const store = new RaftRsDurableStore(stagingDb);
  const hardState = receiver.followerCatchup ?
    resolveCatchupHardState(raftRs, receiver.hardState) :
    {term: raftRs.appliedTerm, vote: RAFT_RS_ZERO_INDEX, commit: raftRs.appliedIndex};
  const snapshotData = receiver.followerCatchup ?
    RaftRsDurableStore.encodeSnapshotWitnessData(descriptor.maxCommittedHlc) :
    undefined;
  store.transaction(() => {
    const bootstrapIndex = receiver.followerCatchup &&
      receiver.bootstrapIndex !== null ?
      receiver.bootstrapIndex : raftRs.appliedIndex;
    const admissionIndex = receiver.followerCatchup &&
      receiver.bootstrapIndex !== null ?
      (receiver.admissionIndex ??
        (raftRs.confState.voters.includes(String(receiver.peerId)) ?
          raftRs.appliedIndex : null)) : null;
    store.putBootstrapAppliedState(raftRs.groupId, raftRs.confState, {
      bootstrapIndex, admissionIndex,
      membershipGenerationIndex: raftRs.membershipGenerationIndex,
    });
    store.putAppliedState(raftRs.groupId, raftRs.appliedIndex,
      raftRs.confState, undefined, raftRs.membershipGenerationIndex);
    store.putHardState(raftRs.groupId, hardState);
    store.putSnapshot(raftRs.groupId, {
      ...(snapshotData === undefined ? {} : {data: snapshotData}),
      metadata: {
        index: raftRs.appliedIndex,
        term: raftRs.appliedTerm,
        confState: raftRs.confState,
      },
    }, raftRs.membershipGenerationIndex);
  });
}

function populateStagedInstallDb({
  stagingDb, descriptor, options, marker, followerCatchup, receiverDetail,
}) {
  reconstructStagedRaftRsState(stagingDb, descriptor, {
    peerId: resolveInstallPeerId(options, descriptor),
    incarnation: receiverDetail.incarnation,
    replicaIdentity: options.expectedReplicaIdentity,
    followerCatchup,
    bootstrapIndex: receiverDetail.bootstrapIndex ?? null,
    admissionIndex: receiverDetail.admissionIndex ?? null,
    hardState: receiverDetail.hardState ?? null,
  });
  writeStagedInstallBinding(stagingDb, marker);
}

function stagedInstallBindingMatches(file, marker) {
  if (!fs.existsSync(file)) return false;
  const db = new Database(file, {readonly: true});
  try {
    const row = db.prepare(`SELECT create_authority FROM
      ${INSTALL_BINDING_TABLE} WHERE install_id = ?`).get(marker.installId);
    if (marker.kind ===
        RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP) {
      return Boolean(row) &&
        row.create_authority === JSON.stringify(marker.createAuthority);
    }
    return replicaCreateInstallAuthoritiesEqual(
      JSON.parse(row?.create_authority || NO_CREATE_AUTHORITY_JSON),
      marker.createAuthority);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

function stagingBelongsToMarker(checkpointsRoot, marker) {
  const staged = stagingPath(checkpointsRoot);
  if (!fs.existsSync(staged)) return true;
  return stagedInstallBindingMatches(staged, marker);
}

function followerCatchupMarkerMatchesCleanup(authority, generation) {
  return typeof authority?.replicaId === 'string' && authority.replicaId.length > 0 &&
    typeof authority?.partitionId === 'string' && authority.partitionId.length > 0 &&
    authority.replicaId === generation?.replicaId &&
    authority.partitionId === generation?.partitionId;
}

function markerMatchesCleanupGeneration(marker, generation) {
  const authority = marker.createAuthority;
  if (marker.kind ===
      RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP) {
    return followerCatchupMarkerMatchesCleanup(authority, generation);
  }
  return marker.kind ===
      RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FRESH_CREATE &&
    authority?.replicaId === generation.replicaId &&
    authority?.replicaCreatedAt === generation.replicaCreatedAt &&
    authority?.attemptToken === generation.attemptToken;
}

function clearMarker(checkpointsRoot) {
  fs.rmSync(markerPath(checkpointsRoot), {force: true});
}

function removeStaging(checkpointsRoot) {
  const staged = stagingPath(checkpointsRoot);
  fs.rmSync(staged, {force: true});
  for (const suffix of RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES) {
    fs.rmSync(`${staged}${suffix}`, {force: true});
  }
}

function inspectActiveCheckpointPin(checkpointsRoot) {
  if (!hasInProcessCheckpointPins(checkpointsRoot)) return CHECKPOINT_PIN_CLEAR;
  return Object.freeze({
    pinned: true,
    entry: {
      artifactPath: checkpointsRoot,
      outcome: isCatchupInstallActive(checkpointsRoot) ?
        CATCHUP_INSTALL_ACTIVE_OUTCOME : CHECKPOINT_GENERATION_PINNED_OUTCOME,
    },
  });
}

function readDirNamesIfPresent(dirPath) {
  try {
    return fs.readdirSync(dirPath);
  } catch (error) {
    if (error?.code === ERRNO_ENOENT) return null;
    throw error;
  }
}

function inspectSnapshotInstallArtifactsForGeneration(options) {
  const {checkpointsRoot, partitionId, replicaId, replicaCreatedAt, attemptToken} = options;
  const pin = inspectActiveCheckpointPin(checkpointsRoot);
  if (pin.pinned) return Object.freeze({allAbsent: false, outcomes: Object.freeze([pin.entry])});
  if (!fs.existsSync(markerPath(checkpointsRoot))) {
    return Object.freeze({allAbsent: !fs.existsSync(stagingPath(checkpointsRoot)),
      outcomes: Object.freeze([])});
  }
  const marker = readMarker(checkpointsRoot);
  const owned = markerMatchesCleanupGeneration(marker,
    {partitionId, replicaId, replicaCreatedAt, attemptToken});
  if (!owned || !stagingBelongsToMarker(checkpointsRoot, marker)) {
    return Object.freeze({allAbsent: false,
      outcomes: Object.freeze([{artifactPath: markerPath(checkpointsRoot),
        outcome: RAFT_SNAPSHOT_INSTALL_DETAIL.GENERATION_MISMATCH}])});
  }
  return Object.freeze({allAbsent: false, owned: true, outcomes: Object.freeze([])});
}

async function removeSnapshotInstallArtifactsForGeneration(options) {
  const {checkpointsRoot, beforeRemove} = options;
  const inspection = inspectSnapshotInstallArtifactsForGeneration(options);
  if (inspection.allAbsent || inspection.owned !== true) return inspection;
  const artifacts = [stagingPath(checkpointsRoot),
    ...RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES.map((suffix) =>
      `${stagingPath(checkpointsRoot)}${suffix}`), markerPath(checkpointsRoot)];
  const removedArtifacts = [];
  for (const artifactPath of artifacts) {
    if (!fs.existsSync(artifactPath)) continue;
    await beforeRemove?.(artifactPath);
    const pin = inspectActiveCheckpointPin(checkpointsRoot);
    if (pin.pinned) return incompleteCheckpointCleanup(removedArtifacts, pin.entry);
    fs.rmSync(artifactPath, {force: true});
    removedArtifacts.push({artifactPath,
      outcome: RAFT_SNAPSHOT_INSTALL_ARTIFACT_OUTCOME.DELETED});
  }
  return Object.freeze({
    allAbsent: artifacts.every((artifactPath) => !fs.existsSync(artifactPath)),
    outcomes: Object.freeze(removedArtifacts),
  });
}

async function removeEmptyCheckpointsParentDir(checkpointsRoot, beforeRemove) {
  const checkpointsParent = path.dirname(checkpointsRoot);
  if (path.basename(checkpointsParent) !== RAFT_CHECKPOINTS_DIRNAME) return;
  const entries = readDirNamesIfPresent(checkpointsParent);
  if (!entries || entries.length !== 0) return;
  await beforeRemove?.(checkpointsParent);
  if (hasInProcessCheckpointPins(checkpointsRoot)) return;
  try {
    fs.rmdirSync(checkpointsParent);
  } catch (error) {
    if (error?.code !== ERRNO_ENOENT && error?.code !== ERRNO_ENOTEMPTY) throw error;
  }
}

async function deleteCheckpointsPath(checkpointsRoot, targetPath, beforeRemove,
  removedArtifacts, deleteFn) {
  await beforeRemove?.(targetPath);
  const pin = inspectActiveCheckpointPin(checkpointsRoot);
  if (pin.pinned) return pin;
  deleteFn(targetPath);
  removedArtifacts.push({artifactPath: targetPath,
    outcome: RAFT_SNAPSHOT_INSTALL_ARTIFACT_OUTCOME.DELETED});
  return CHECKPOINT_PIN_CLEAR;
}

async function removeCheckpointsRootContents(checkpointsRoot, beforeRemove, removedArtifacts) {
  const rmRecursive = (target) => fs.rmSync(target, {recursive: true, force: true});
  for (const generationIndex of listCheckpointGenerations(checkpointsRoot)) {
    const pin = await deleteCheckpointsPath(checkpointsRoot,
      path.join(checkpointsRoot, String(generationIndex)), beforeRemove,
      removedArtifacts, removeGenerationDirectory);
    if (pin.pinned) return pin;
  }
  for (const entryName of readDirNamesIfPresent(checkpointsRoot) ?? []) {
    const pin = await deleteCheckpointsPath(checkpointsRoot,
      path.join(checkpointsRoot, entryName), beforeRemove, removedArtifacts, rmRecursive);
    if (pin.pinned) return pin;
  }
  if (fs.existsSync(checkpointsRoot)) {
    return deleteCheckpointsPath(checkpointsRoot, checkpointsRoot,
      beforeRemove, removedArtifacts, rmRecursive);
  }
  return CHECKPOINT_PIN_CLEAR;
}

function incompleteCheckpointCleanup(removedArtifacts, extraOutcome = null) {
  if (extraOutcome) removedArtifacts.push(extraOutcome);
  return Object.freeze({allAbsent: false, outcomes: Object.freeze(removedArtifacts)});
}

async function removeReplicaCheckpointArtifactsForGeneration(options) {
  const {checkpointsRoot, beforeRemove} = options;
  const inspection = inspectSnapshotInstallArtifactsForGeneration(options);
  if (!inspection.allAbsent && inspection.owned !== true) return inspection;
  if (!fs.existsSync(checkpointsRoot)) {
    await removeEmptyCheckpointsParentDir(checkpointsRoot, beforeRemove);
    return Object.freeze({allAbsent: true, outcomes: Object.freeze([])});
  }
  const removedArtifacts = [];
  if (inspection.owned === true) {
    const installRemoval = await removeSnapshotInstallArtifactsForGeneration(options);
    removedArtifacts.push(...installRemoval.outcomes);
    if (!installRemoval.allAbsent) return incompleteCheckpointCleanup(removedArtifacts);
  }
  const postInstallPin = inspectActiveCheckpointPin(checkpointsRoot);
  if (postInstallPin.pinned) {
    return incompleteCheckpointCleanup(removedArtifacts, postInstallPin.entry);
  }
  const contentPin = await removeCheckpointsRootContents(
    checkpointsRoot, beforeRemove, removedArtifacts);
  if (contentPin.pinned) return incompleteCheckpointCleanup(removedArtifacts, contentPin.entry);
  await removeEmptyCheckpointsParentDir(checkpointsRoot, beforeRemove);
  return Object.freeze({
    allAbsent: !fs.existsSync(checkpointsRoot),
    outcomes: Object.freeze(removedArtifacts),
  });
}

async function admitsRaftRsInstall(options, descriptor) {
  const owner = options.createAdmissionOwner;
  const evidence = options.createAdmissionEvidence;
  const claim = options.createPhysicalWorkerClaim;
  if (!owner || typeof owner.revalidatePhysicalWorker !== 'function' ||
      !evidence || evidence.replicaId !== options.expectedReplicaIdentity ||
      evidence.entityType !== descriptor.entity.kind ||
      evidence.entityId !== descriptor.raftGroupId ||
      evidence.partitionId !== descriptor.raftGroupId) return false;
  if (await owner.revalidatePhysicalWorker(claim, evidence) !== true) return false;
  const reservation = descriptor.raftRs.peerReservations.find(
    ({replicaIdentity}) => replicaIdentity === options.expectedReplicaIdentity);
  return reservation?.peerId === String(options.expectedPeerId) &&
    descriptor.raftRs.confState.learners.includes(reservation.peerId);
}

function swapStagingIntoReplica(checkpointsRoot, replicaDbPath) {
  assertStorageArtifactsUnlinkSafe(replicaDbPath);
  for (const suffix of RAFT_CHECKPOINT_PAYLOAD_SIDECAR_SUFFIXES) {
    fs.rmSync(`${replicaDbPath}${suffix}`, {force: true});
  }
  ensureDirectory(path.dirname(replicaDbPath));
  fs.renameSync(stagingPath(checkpointsRoot), replicaDbPath);
  fsyncDirectory(path.dirname(replicaDbPath));
}

function raftRsInstalledImageMatches(
  checkpointsRoot, replicaDbPath, marker, verifiedCheckpoint = null) {
  if (!fs.existsSync(replicaDbPath)) return false;
  const checkpointDir = path.join(checkpointsRoot, String(marker.generationIndex));
  const checkpoint = verifiedCheckpoint || readCheckpoint({checkpointDir});
  if (checkpoint.outcome !== RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID ||
      checkpoint.descriptor.payloadKind !==
        RAFT_CHECKPOINT_PAYLOAD_KIND.RAFT_RS_REPLICA_IMAGE) return false;
  const db = new Database(replicaDbPath, {readonly: true});
  try {
    const record = RaftRsDurableStore.readDurableMetadataIn(
      db, checkpoint.descriptor.raftRs.groupId);
    const reservations = readRaftRsPeerIdentityReservations(db);
    const expected = checkpoint.descriptor.raftRs;
    return record.appliedIndex === expected.appliedIndex &&
      record.membershipGenerationIndex === expected.membershipGenerationIndex &&
      raftRsConfStateKey(record.confState) ===
        raftRsConfStateKey(expected.confState) &&
      reservations.length === expected.peerReservations.length &&
      reservations.every((reservation, index) =>
        reservation.replicaIdentity ===
          expected.peerReservations[index].replicaIdentity &&
        reservation.peerId === expected.peerReservations[index].peerId &&
        reservation.nodeId === expected.peerReservations[index].nodeId &&
        reservation.learnerAdmission === expected.peerReservations[index].learnerAdmission);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

function rejectInstall(checkpointsRoot, marker, reason) {
  if (!stagingBelongsToMarker(checkpointsRoot, marker)) {
    return installResult(OUTCOME.INSTALL_STATE_CONFLICT, {
      detail: RAFT_SNAPSHOT_INSTALL_DETAIL.STAGED_CREATE_GENERATION_MISMATCH});
  }
  writeMarker(checkpointsRoot, markerValue(STATE.REJECTED, marker.installId,
    marker.generationIndex, reason, markerDetail(marker)));
  removeStaging(checkpointsRoot);
  return installResult(OUTCOME.REJECTED, {reason});
}

function buildFreshCreateMarker(options, installId, generationIndex,
  preInstallDigest) {
  const createAuthority = options.createAdmissionOwner
    ?.snapshotInstallAuthority?.(options.createPhysicalWorkerClaim,
      options.createAdmissionEvidence);
  if (!createAuthorityValid(createAuthority)) return null;
  return markerValue(STATE.STAGING, installId, generationIndex, null, {
    kind: RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FRESH_CREATE,
    createAuthority, preInstallDigest});
}

function buildFollowerCatchupMarker(options, descriptor, installId,
  generationIndex, preInstallDigest) {
  return markerValue(STATE.STAGING, installId, generationIndex, null, {
    kind: RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP,
    createAuthority: Object.freeze({entityId: descriptor.entity.id,
      entityType: descriptor.entity.kind, partitionId: descriptor.raftGroupId,
      replicaId: options.expectedReplicaIdentity}),
    preInstallDigest});
}

function isFollowerCatchupInstall(options, descriptor) {
  return !options.createAdmissionOwner &&
    descriptor.entity?.kind === ENTITY_TYPE.PARTITION &&
    typeof options.expectedReplicaIdentity === 'string' &&
    options.expectedReplicaIdentity.length > 0 &&
    fs.existsSync(options.replicaDbPath);
}

function resolveInstallPeerId(options, descriptor) {
  if (options.expectedPeerId !== undefined && options.expectedPeerId !== null) {
    return options.expectedPeerId;
  }
  return descriptor.raftRs?.peerReservations.find(
    ({replicaIdentity}) => replicaIdentity === options.expectedReplicaIdentity,
  )?.peerId ?? null;
}

function followerCatchupStagedInstallMatches(checkpointsRoot, replicaDbPath,
  marker, verifiedContext = null) {
  const currentDigest = verifiedContext?.currentReplicaDigest ?? fileDigestSync(replicaDbPath);
  const checkpoint = verifiedContext?.verifiedCheckpoint ?? null;
  const stagedPath = stagingPath(checkpointsRoot);
  return currentDigest === marker.preInstallDigest &&
    snapshotReceiverStillAdmitted(checkpointsRoot, replicaDbPath, marker, checkpoint) &&
    raftRsInstalledImageMatches(checkpointsRoot, stagedPath, marker, checkpoint) &&
    stagedInstallBindingMatches(stagedPath, marker);
}

function swapPreparedInstall(checkpointsRoot, replicaDbPath, marker,
  authority = null, verifiedContext = null) {
  const valid = marker.kind === RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP ?
    followerCatchupStagedInstallMatches(checkpointsRoot, replicaDbPath, marker, verifiedContext) :
    freshStagedInstallMatches(checkpointsRoot, replicaDbPath, marker, authority, verifiedContext);
  if (!valid) return false;
  writeMarker(checkpointsRoot, markerValue(STATE.STAGED, marker.installId,
    marker.generationIndex, null, markerDetail(marker)));
  swapStagingIntoReplica(checkpointsRoot, replicaDbPath);
  writeMarker(checkpointsRoot, markerValue(STATE.INSTALLED, marker.installId,
    marker.generationIndex, null, markerDetail(marker)));
  return true;
}

// Fresh CREATE swaps through the admission owner's authoritative read and rechecks its basis.
async function commitPreparedInstall(options, marker, verifiedCheckpoint) {
  const freshCreate =
    marker.kind === RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FRESH_CREATE;
  if (freshCreate) {
    const swap = (authority = null) => swapPreparedInstall(
      options.checkpointsRoot, options.replicaDbPath, marker, authority,
      {verifiedCheckpoint});
    return options.createAdmissionOwner.commitSnapshotInstall(
      options.createPhysicalWorkerClaim, swap, options.createAdmissionBasis);
  }
  const currentReplicaDigest = await fileDigestAsync(options.replicaDbPath);
  return swapPreparedInstall(
    options.checkpointsRoot, options.replicaDbPath, marker, null,
    {verifiedCheckpoint, currentReplicaDigest});
}

function resolveRejectedFollowerCatchupAuthority(options, markerKind) {
  if (markerKind !== RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP) {
    return NO_CREATE_AUTHORITY;
  }
  const {expectedReplicaIdentity: replicaId, expectedIdentity} = options;
  const partitionId = expectedIdentity?.raftGroupId;
  return typeof replicaId === 'string' && replicaId.length > 0 &&
      typeof partitionId === 'string' && partitionId.length > 0 ?
    Object.freeze({replicaId, partitionId}) : NO_CREATE_AUTHORITY;
}

function rejectInvalidCheckpoint(options, installId, generationIndex, outcome, markerKind) {
  const identityOutcomes = [RAFT_CHECKPOINT_VALIDATION_OUTCOME.FOREIGN_CLUSTER,
    RAFT_CHECKPOINT_VALIDATION_OUTCOME.FOREIGN_GROUP,
    RAFT_CHECKPOINT_VALIDATION_OUTCOME.FOREIGN_ENTITY,
    RAFT_CHECKPOINT_VALIDATION_OUTCOME.STALE_EPOCH];
  const reason = identityOutcomes.includes(outcome) ?
    REJECTION.IDENTITY_MISMATCH : REJECTION.CHECKPOINT_INVALID;
  const createAuthority = resolveRejectedFollowerCatchupAuthority(options, markerKind);
  writeMarker(options.checkpointsRoot, markerValue(STATE.REJECTED, installId,
    generationIndex, reason, {kind: markerKind, createAuthority}));
  return installResult(OUTCOME.REJECTED, {reason, validationOutcome: outcome});
}

async function prepareInstallAdmissionAndMarker(
  options, descriptor, installId, generationIndex, followerCatchup) {
  if (!followerCatchup && !await admitsRaftRsInstall(options, descriptor)) {
    return {ok: false, rejection: installResult(OUTCOME.REJECTED,
      {reason: REJECTION.CREATE_ADMISSION_REQUIRED})};
  }
  const receiver = inspectSnapshotReceiver({replicaDbPath: options.replicaDbPath, descriptor,
    replicaIdentity: options.expectedReplicaIdentity, allowEstablishedReceiver: followerCatchup});
  if (receiver.outcome !== RAFT_OPERATION_OUTCOME.CORE_OK) {
    return {ok: false, rejection: installResult(OUTCOME.REJECTED,
      {reason: REJECTION.RECEIVER_STATE_REFUSED, consensus: receiver})};
  }
  const preInstallDigest = await fileDigestAsync(options.replicaDbPath);
  const marker = followerCatchup ?
    buildFollowerCatchupMarker(options, descriptor, installId, generationIndex,
      preInstallDigest) :
    buildFreshCreateMarker(options, installId, generationIndex,
      preInstallDigest);
  if (!marker) {
    return {ok: false, rejection: installResult(OUTCOME.REJECTED, {
      reason: REJECTION.CREATE_ADMISSION_REQUIRED})};
  }
  return {ok: true, marker, receiverDetail: receiver.detail};
}

async function requestSnapshotInstall(options) {
  const {checkpointsRoot, generationIndex, replicaDbPath} = options;
  if (replicaDbPath === MEMORY_DB_PATH) {
    return installResult(OUTCOME.REJECTED, {reason: REJECTION.WORKER_PATH_UNSUPPORTED});
  }
  const checkpointDir = path.join(checkpointsRoot, String(generationIndex));
  const pin = acquireCheckpointRead(checkpointDir);
  if (!pin.acquired) {
    return installResult(OUTCOME.REJECTED, {reason: REJECTION.CHECKPOINT_UNAVAILABLE});
  }
  try {
    return await installPinnedSnapshot(options, checkpointDir);
  } finally {
    pin.release();
  }
}

async function installPinnedSnapshot(options, checkpointDir) {
  const {checkpointsRoot, generationIndex, expectedIdentity} = options;
  const validation = await readCheckpointAsync({checkpointDir, expectedIdentity});
  const installId = randomBytes(INSTALL_ID_BYTES).toString('hex');
  const rejectionMarkerKind = options.createAdmissionOwner ?
    RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FRESH_CREATE :
    RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP;
  const {descriptor} = validation;
  const valid = validation.outcome === RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID;
  if (!valid || descriptor.payloadKind !== RAFT_CHECKPOINT_PAYLOAD_KIND.RAFT_RS_REPLICA_IMAGE) {
    return rejectInvalidCheckpoint(options, installId, generationIndex,
      valid ? RAFT_CHECKPOINT_VALIDATION_OUTCOME.UNSUPPORTED_PAYLOAD_KIND : validation.outcome,
      rejectionMarkerKind);
  }
  const followerCatchup = isFollowerCatchupInstall(options, descriptor);
  const admission = await prepareInstallAdmissionAndMarker(
    options, descriptor, installId, generationIndex, followerCatchup);
  if (!admission.ok) return admission.rejection;
  const {marker, receiverDetail} = admission;
  writeMarker(checkpointsRoot, marker);
  removeStaging(checkpointsRoot);
  const stagedFile = stagingPath(checkpointsRoot);
  const staged = await runSnapshotWorkerTask(SNAPSHOT_WORKER_TASK.STAGE_INSTALL, {
    sourcePayloadPath: path.join(checkpointDir, RAFT_CHECKPOINT_PAYLOAD_FILE),
    stagingPayloadPath: stagedFile,
    expectedPayloadDigest: descriptor.payloadDigest,
  });
  if (!staged.ok) return rejectInstall(checkpointsRoot, marker, REJECTION.STAGING_DIGEST_MISMATCH);
  const stagingDb = new Database(stagedFile);
  try {
    populateStagedInstallDb({stagingDb, descriptor,
      options, marker, followerCatchup, receiverDetail});
  } finally {
    stagingDb.close();
  }
  await fsyncFileAsync(stagedFile);
  const swapped = await commitPreparedInstall(options, marker, validation);
  if (!swapped) {
    return rejectInstall(checkpointsRoot, marker,
      REJECTION.CREATE_GENERATION_MISMATCH);
  }
  clearMarker(checkpointsRoot);
  return installResult(OUTCOME.INSTALLED, {installId, generationIndex});
}

function freshStagedInstallMatches(checkpointsRoot, replicaDbPath, marker,
  currentCreateAuthority, verifiedContext = null) {
  const checkpoint = verifiedContext?.verifiedCheckpoint ?? null;
  return createAuthorityValid(marker.createAuthority) &&
    replicaCreateInstallAuthoritiesEqual(
      currentCreateAuthority, marker.createAuthority) &&
    fileDigestSync(replicaDbPath) === marker.preInstallDigest &&
    snapshotReceiverStillAdmitted(
      checkpointsRoot, replicaDbPath, marker, checkpoint) &&
    raftRsInstalledImageMatches(
      checkpointsRoot, stagingPath(checkpointsRoot), marker, checkpoint) &&
    stagedInstallBindingMatches(stagingPath(checkpointsRoot), marker);
}

function validateStagedMarkerTarget(
  checkpointsRoot, replicaDbPath, marker, currentCreateAuthority) {
  if (marker.kind ===
      RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FRESH_CREATE) {
    return freshStagedInstallMatches(
      checkpointsRoot, replicaDbPath, marker, currentCreateAuthority) ? null :
      RAFT_SNAPSHOT_INSTALL_DETAIL.STAGED_CREATE_GENERATION_MISMATCH;
  }
  if (marker.kind ===
      RAFT_SNAPSHOT_INSTALL_MARKER_KIND.RAFT_RS_FOLLOWER_CATCHUP) {
    return followerCatchupStagedInstallMatches(
      checkpointsRoot, replicaDbPath, marker) ? null :
      RAFT_SNAPSHOT_INSTALL_DETAIL.STAGED_CREATE_GENERATION_MISMATCH;
  }
  return RAFT_SNAPSHOT_INSTALL_DETAIL.STAGED_CREATE_GENERATION_MISMATCH;
}

function resolveStagedMarker(checkpointsRoot, replicaDbPath, marker,
  currentCreateAuthority = null) {
  const stagingPresent = fs.existsSync(stagingPath(checkpointsRoot));
  const targetMatches =
    raftRsInstalledImageMatches(checkpointsRoot, replicaDbPath, marker) &&
    stagedInstallBindingMatches(replicaDbPath, marker);
  if (targetMatches) {
    if (stagingPresent) {
      return installResult(OUTCOME.INSTALL_STATE_CONFLICT, {
        detail: 'nonce_matches_with_staging_present'});
    }
    clearMarker(checkpointsRoot);
    return installResult(OUTCOME.INSTALLED, {
      installId: marker.installId, generationIndex: marker.generationIndex});
  }
  if (!stagingPresent) {
    return rejectInstall(checkpointsRoot, marker, REJECTION.STAGING_LOST);
  }
  const conflictDetail = validateStagedMarkerTarget(
    checkpointsRoot, replicaDbPath, marker, currentCreateAuthority);
  if (conflictDetail !== null) {
    return installResult(OUTCOME.INSTALL_STATE_CONFLICT, {detail: conflictDetail});
  }
  swapStagingIntoReplica(checkpointsRoot, replicaDbPath);
  writeMarker(checkpointsRoot, markerValue(STATE.INSTALLED, marker.installId,
    marker.generationIndex, null, markerDetail(marker)));
  clearMarker(checkpointsRoot);
  return installResult(OUTCOME.INSTALLED, {
    installId: marker.installId, generationIndex: marker.generationIndex});
}

function resolvePendingSnapshotInstall(options) {
  const {replicaDbPath} = options;
  const checkpointsRoot = options.checkpointsRoot || resolveReplicaCheckpointsRoot(replicaDbPath);
  recoverCheckpointStages(checkpointsRoot);
  if (!fs.existsSync(markerPath(checkpointsRoot))) return installResult(OUTCOME.NO_INSTALL);
  const marker = readMarker(checkpointsRoot);
  if (marker.state === STATE.STAGING) {
    if (!stagingBelongsToMarker(checkpointsRoot, marker)) {
      return installResult(OUTCOME.INSTALL_STATE_CONFLICT, {
        detail: RAFT_SNAPSHOT_INSTALL_DETAIL.STAGED_CREATE_GENERATION_MISMATCH});
    }
    removeStaging(checkpointsRoot);
    clearMarker(checkpointsRoot);
    return installResult(OUTCOME.NO_INSTALL, {detail: 'staging_discarded'});
  }
  if (marker.state === STATE.STAGED) {
    return resolveStagedMarker(checkpointsRoot, replicaDbPath, marker,
      options.currentCreateAuthority || null);
  }
  if (marker.state === STATE.INSTALLED) {
    if (raftRsInstalledImageMatches(checkpointsRoot, replicaDbPath, marker) &&
        stagedInstallBindingMatches(replicaDbPath, marker)) {
      clearMarker(checkpointsRoot);
      return installResult(OUTCOME.INSTALLED, {
        installId: marker.installId, generationIndex: marker.generationIndex});
    }
    return installResult(OUTCOME.INSTALL_STATE_CONFLICT, {
      detail: 'installed_marker_nonce_mismatch'});
  }
  return installResult(OUTCOME.REJECTED, {
    reason: marker.rejectionReason, detail: 'prior_rejection_retained'});
}

async function recoverPendingSnapshotInstall(options) {
  const owner = options.createAdmissionOwner;
  const claim = options.createPhysicalWorkerClaim;
  if (!owner || typeof owner.commitSnapshotInstall !== 'function' || !claim) {
    return installResult(OUTCOME.INSTALL_STATE_CONFLICT, {
      detail: RAFT_SNAPSHOT_INSTALL_DETAIL.STAGED_CREATE_GENERATION_MISMATCH});
  }
  let resolution = null;
  let invoked = false;
  const authorized = await owner.commitSnapshotInstall(claim, (authority) => {
    invoked = true;
    resolution = resolvePendingSnapshotInstall({...options,
      currentCreateAuthority: authority});
    return true;
  });
  return authorized && invoked ? resolution :
    installResult(OUTCOME.INSTALL_STATE_CONFLICT, {
      detail: RAFT_SNAPSHOT_INSTALL_DETAIL.STAGED_CREATE_GENERATION_MISMATCH});
}

export {
  RAFT_CHECKPOINTS_DIRNAME,
  inspectSnapshotInstallArtifactsForGeneration,
  removeReplicaCheckpointArtifactsForGeneration,
  removeSnapshotInstallArtifactsForGeneration,
  recoverPendingSnapshotInstall,
  requestSnapshotInstall,
  resolvePendingSnapshotInstall,
  resolveReplicaCheckpointsRoot,
};
