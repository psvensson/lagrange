import {inspectDbPathCustody} from '../storage/retained-read-view-custody.js';
import {
  listSplitSnapshotArtifactPaths,
} from '../partition/partition-split-snapshot-reader.js';
import {resolveReplicaCheckpointsRoot} from '../raft/snapshot-install.js';

const REPLICA_STORAGE_ARTIFACT_SUFFIXES = Object.freeze([
  '',
  '-wal',
  '-shm',
  '-journal',
]);

const REPLICA_STORAGE_ARTIFACT_OUTCOME = Object.freeze({
  ALREADY_ABSENT: 'already_absent',
  BLOCKED_BY_RETAINED_READER: 'blocked_by_retained_reader',
  DELETED: 'deleted',
  FAILED: 'failed',
  RETRY_DEFERRED: 'retry_deferred',
});

const RETRYABLE_UNLINK_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EPERM',
]);

function replicaStorageArtifactPaths(fs, dbPath) {
  const basePaths = REPLICA_STORAGE_ARTIFACT_SUFFIXES.map((suffix) =>
    `${dbPath}${suffix}`);
  const snapshotPaths = listSplitSnapshotArtifactPaths(fs, dbPath);
  return [...basePaths, ...snapshotPaths];
}

function replicaStorageArtifactsAbsent(fs, dbPath) {
  return replicaStorageArtifactPaths(fs, dbPath).every((artifactPath) =>
    !fs.existsSync(artifactPath));
}

function checkpointArtifactsAbsent(fs, replicaPath) {
  return !fs.existsSync(resolveReplicaCheckpointsRoot(replicaPath));
}

async function removeReplicaStorageArtifacts(fs, dbPath, beforeRemove) {
  const custody = inspectDbPathCustody(dbPath);
  if (custody.hasLiveOrUnclosedReaders) {
    const blockedOutcomes = replicaStorageArtifactPaths(fs, dbPath).map(
      (artifactPath) => ({
        artifactPath,
        outcome: fs.existsSync(artifactPath) ?
          REPLICA_STORAGE_ARTIFACT_OUTCOME.BLOCKED_BY_RETAINED_READER :
          REPLICA_STORAGE_ARTIFACT_OUTCOME.ALREADY_ABSENT,
      }),
    );
    return Object.freeze({
      activeViewIds: custody.activeViewIds,
      allAbsent: replicaStorageArtifactsAbsent(fs, dbPath),
      blockedByRetainedReader: true,
      outcomes: Object.freeze(blockedOutcomes),
      unclosedViewIds: custody.unclosedViewIds,
    });
  }
  const outcomes = Array.from({length: 0});
  for (const artifactPath of replicaStorageArtifactPaths(fs, dbPath)) {
    if (!fs.existsSync(artifactPath)) {
      outcomes.push({artifactPath,
        outcome: REPLICA_STORAGE_ARTIFACT_OUTCOME.ALREADY_ABSENT});
      continue;
    }
    await beforeRemove?.(artifactPath);
    try {
      fs.unlinkSync(artifactPath);
      outcomes.push({artifactPath,
        outcome: REPLICA_STORAGE_ARTIFACT_OUTCOME.DELETED});
    } catch (error) {
      const outcome = !fs.existsSync(artifactPath) ?
        REPLICA_STORAGE_ARTIFACT_OUTCOME.ALREADY_ABSENT :
        RETRYABLE_UNLINK_CODES.has(error?.code) ?
          REPLICA_STORAGE_ARTIFACT_OUTCOME.RETRY_DEFERRED :
          REPLICA_STORAGE_ARTIFACT_OUTCOME.FAILED;
      outcomes.push({artifactPath, outcome, error});
    }
  }
  return Object.freeze({
    allAbsent: replicaStorageArtifactsAbsent(fs, dbPath),
    outcomes: Object.freeze(outcomes),
  });
}

export {
  REPLICA_STORAGE_ARTIFACT_OUTCOME,
  checkpointArtifactsAbsent,
  removeReplicaStorageArtifacts,
  replicaStorageArtifactsAbsent,
};
