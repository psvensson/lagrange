// Raft proof-gated physical log compaction for `RaftRsDurableStore` (SN1 / F5,
// spec solve/specs/raft-snapshot-transfer-install/retention-compaction-design.md,
// S5). `compactRaftRsCommittedEntries` owns the typed decision table whose only
// removal path demands a VALID local checkpoint proof at or above the requested
// index, while the proofless call returns the exact frozen
// `snapshot_protocol_unavailable` refusal.

import {bindTimeSourceScheduling} from '../time/time-source.js';
import {
  RAFT_COMPACTION_OUTCOME,
  unsupportedRaftCompactionResult,
} from './compaction-policy.js';
import {isValidRaftLogIndex} from './log-index.js';
import {
  RAFT_CHECKPOINT_VALIDATION_OUTCOME,
} from './snapshot-checkpoint-constants.js';
import {readCheckpoint, readCheckpointAsync} from './snapshot-checkpoint-store.js';
import {acquireCheckpointRead} from './snapshot-retention.js';
import {RaftRsDurableStore} from './raft-rs-durable-store.js';
import {requireCompactedEffectsPrune} from './raft-rs-snapshot-witness.js';

const OUTCOME = RAFT_COMPACTION_OUTCOME;
const COMPACTION_TYPEOF = Object.freeze({
  STRING: 'string',
  OBJECT: 'object',
});
// Index 0 is the virgin marker, never a compaction target (CL-042 zero).
const VIRGIN_LOG_INDEX = 0;

function compactionRefusal(outcome) {
  return Object.freeze({outcome, changed: false});
}

// A request participates in the S5 protocol only when it names toIndex or
// proof; everything else draws the exact frozen proofless refusal,
// byte-identical and identity-stable.
function isCompactionProtocolRequest(request) {
  return Boolean(request) && typeof request === COMPACTION_TYPEOF.OBJECT &&
    (request.toIndex !== undefined || request.proof !== undefined);
}

// Structural, identity-free proof read: the descriptor+payload chain must be
// VALID on disk (readCheckpoint re-digests the payload). Identity is not
// enforced here — the term anchor below rejects foreign checkpoints.
function readCompactionProof(proof) {
  if (!proof ||
      typeof proof.checkpointDir !== COMPACTION_TYPEOF.STRING ||
      proof.checkpointDir.length === 0) {
    return {valid: false};
  }
  const read = readCheckpoint({checkpointDir: proof.checkpointDir});
  if (read.outcome !== RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID) {
    return {valid: false};
  }
  return {valid: true, descriptor: read.descriptor};
}

function raftRsProofTermConflicts(db, groupId, descriptor) {
  if (descriptor.raftRs && descriptor.raftRs.groupId !== groupId) {
    return true;
  }
  const entryTerm = RaftRsDurableStore.readLogEntryTermIn(
    db, groupId, descriptor.lastIncludedIndex);
  if (entryTerm !== null) {
    return Number(entryTerm) !== descriptor.lastIncludedTerm;
  }
  const record = RaftRsDurableStore.readDurableMetadataIn(db, groupId);
  if (record.snapshot &&
      Number(record.snapshot.metadata.index) === descriptor.lastIncludedIndex) {
    return Number(record.snapshot.metadata.term) !==
      descriptor.lastIncludedTerm;
  }
  return false;
}

async function readCompactionProofAsync(proof) {
  if (!proof ||
      typeof proof.checkpointDir !== COMPACTION_TYPEOF.STRING ||
      proof.checkpointDir.length === 0) {
    return {valid: false};
  }
  const read = await readCheckpointAsync({checkpointDir: proof.checkpointDir});
  if (read.outcome !== RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID) {
    return {valid: false};
  }
  return {valid: true, descriptor: read.descriptor};
}

function validateProofDescriptor(db, groupId, toIndex, proofRead) {
  if (!proofRead.valid) {
    return {refusal: compactionRefusal(OUTCOME.SNAPSHOT_PROOF_MISSING)};
  }
  const {descriptor} = proofRead;
  if (descriptor.lastIncludedIndex < toIndex) {
    return {refusal: compactionRefusal(OUTCOME.SNAPSHOT_PROOF_STALE)};
  }
  if (raftRsProofTermConflicts(db, groupId, descriptor)) {
    return {refusal: compactionRefusal(OUTCOME.SNAPSHOT_PROOF_TERM_CONFLICT)};
  }
  return {descriptor};
}

function validateRaftRsCompactionProof(db, groupId, toIndex, proof) {
  return validateProofDescriptor(
    db, groupId, toIndex, readCompactionProof(proof));
}

async function validateRaftRsCompactionProofAsync(db, groupId, toIndex, proof) {
  const proofRead = await readCompactionProofAsync(proof);
  return validateProofDescriptor(db, groupId, toIndex, proofRead);
}

function buildRaftRsCompactionSpec(descriptor, toIndex, retentionFloorIndex, deleteChunkSize) {
  const exactBoundaryMatch = descriptor.lastIncludedIndex === toIndex;
  return {
    toIndex,
    boundaryTerm: exactBoundaryMatch ?
      descriptor.lastIncludedTerm :
      undefined,
    confState: exactBoundaryMatch ?
      descriptor.raftRs?.confState :
      undefined,
    membershipGenerationIndex: exactBoundaryMatch ?
      descriptor.raftRs?.membershipGenerationIndex :
      undefined,
    maxCommittedHlc: descriptor.maxCommittedHlc,
    retentionFloorIndex,
    ...(deleteChunkSize !== undefined ? {deleteChunkSize} : {}),
  };
}

/**
 * Proof-gated committed-prefix compaction for `RaftRsDurableStore` (SN1 / F5).
 * Mirrors the S5 decision table (`SNAPSHOT_PROTOCOL_UNAVAILABLE`,
 * `INVALID_COMPACTION_INDEX`, `ALREADY_COMPACTED`, `SNAPSHOT_PROOF_MISSING`,
 * `SNAPSHOT_PROOF_STALE`, `SNAPSHOT_PROOF_TERM_CONFLICT`,
 * `BEYOND_COMMITTED_REFUSAL`, `BOUNDARY_TERM_UNRESOLVABLE`, `COMPACTED`).
 * @param {Object} db - Open better-sqlite3 database.
 * @param {string} groupId - Raft group identifier.
 * @param {Object} [request] - `{toIndex, proof: {checkpointDir}, retentionFloorIndex?}`.
 * @param {Function} pruneCompactedEffectsIn - The caller's prune of its
 *   retained effects through the compacted index, run inside the compaction
 *   transaction (required).
 * @return {Object} Frozen typed compaction outcome.
 */
function precheckCompactionRequest(db, groupId, request, pruneCompactedEffectsIn) {
  requireCompactedEffectsPrune(pruneCompactedEffectsIn);
  if (!isCompactionProtocolRequest(request) ||
      !db?.open || db.memory ||
      !RaftRsDurableStore.hasDurableRecordIn(db, groupId)) {
    return {refusal: unsupportedRaftCompactionResult()};
  }
  const {toIndex, proof} = request;
  if (!isValidRaftLogIndex(toIndex) || toIndex === VIRGIN_LOG_INDEX) {
    return {refusal: compactionRefusal(OUTCOME.INVALID_COMPACTION_INDEX)};
  }
  const currentBoundary = Number(
    RaftRsDurableStore.readSnapshotIndexIn(db, groupId));
  if (toIndex < currentBoundary) {
    return {refusal: compactionRefusal(OUTCOME.ALREADY_COMPACTED)};
  }
  if (toIndex === currentBoundary) {
    if (!RaftRsDurableStore.hasCompactedLogRowsIn(db, groupId, currentBoundary)) {
      return {refusal: compactionRefusal(OUTCOME.ALREADY_COMPACTED)};
    }
    return {refusal: null, toIndex, proof, resumeDrainOnly: true};
  }
  return {refusal: null, toIndex, proof, resumeDrainOnly: false};
}

function compactRaftRsCommittedEntries(db, groupId, request,
  pruneCompactedEffectsIn) {
  const checked = precheckCompactionRequest(
    db, groupId, request, pruneCompactedEffectsIn);
  if (checked.refusal !== null) {
    return checked.refusal;
  }
  const validated = validateRaftRsCompactionProof(
    db, groupId, checked.toIndex, checked.proof);
  if (validated.refusal) {
    return validated.refusal;
  }
  const store = new RaftRsDurableStore(db);
  if (checked.resumeDrainOnly) {
    return store.drainCompactedLogPrefix(groupId, {
      deleteChunkSize: request.deleteChunkSize,
    });
  }
  return store.compactCommittedPrefix(
    groupId,
    buildRaftRsCompactionSpec(
      validated.descriptor,
      checked.toIndex,
      request.retentionFloorIndex,
      request.deleteChunkSize,
    ),
    pruneCompactedEffectsIn,
  );
}

/**
 * Async proof-gated committed-prefix compaction: validates the checkpoint
 * proof off-thread and deletes compacted log rows in bounded chunks with
 * event-loop yields after durably advancing `_raft_rs_snapshot`.
 * @param {Object} db - Open better-sqlite3 database.
 * @param {string} groupId - Raft group identifier.
 * @param {Object} [request] - `{toIndex, proof: {checkpointDir}, retentionFloorIndex?}`.
 * @param {Function} pruneCompactedEffectsIn - Required retained-effects prune.
 * @return {Promise<Object>} Frozen typed compaction outcome.
 */
async function compactRaftRsCommittedEntriesAsync(db, groupId, request,
  pruneCompactedEffectsIn) {
  const checked = precheckCompactionRequest(
    db, groupId, request, pruneCompactedEffectsIn);
  if (checked.refusal !== null) {
    return checked.refusal;
  }
  const checkpointDir = checked.proof?.checkpointDir;
  if (typeof checkpointDir !== COMPACTION_TYPEOF.STRING || !checkpointDir.length) {
    return compactionRefusal(OUTCOME.SNAPSHOT_PROOF_MISSING);
  }
  const pin = acquireCheckpointRead(checkpointDir);
  if (!pin.acquired) return compactionRefusal(OUTCOME.SNAPSHOT_PROOF_MISSING);
  try {
    return await compactWithPinnedProof(db, groupId, request, checked, pruneCompactedEffectsIn);
  } finally {
    pin.release();
  }
}

async function compactWithPinnedProof(db, groupId, request, checked, pruneCompactedEffectsIn) {
  const validated = await validateRaftRsCompactionProofAsync(
    db, groupId, checked.toIndex, checked.proof);
  if (validated.refusal) {
    return validated.refusal;
  }
  if (!db.open) {
    return unsupportedRaftCompactionResult();
  }
  const store = new RaftRsDurableStore(db);
  const scheduling = bindTimeSourceScheduling(request.timeSource);
  if (checked.resumeDrainOnly) {
    return store.drainCompactedLogPrefixAsync(groupId, {
      deleteChunkSize: request.deleteChunkSize,
      scheduling,
    });
  }
  const spec = buildRaftRsCompactionSpec(
    validated.descriptor,
    checked.toIndex,
    request.retentionFloorIndex,
    request.deleteChunkSize,
  );
  return store.compactCommittedPrefixAsync(
    groupId,
    {...spec, scheduling},
    pruneCompactedEffectsIn,
  );
}

/**
 * Resume physical deletion of `_raft_rs_log` rows at or below the already
 * durably recorded `_raft_rs_snapshot.snapshot_index` boundary.
 * @param {Object} db - Open better-sqlite3 database.
 * @param {string} groupId - Raft group identifier.
 * @param {Object} [options] - `{deleteChunkSize?}`.
 * @return {Promise<Object>} Frozen typed compaction outcome.
 */
async function drainCompactedRaftRsLogPrefixAsync(db, groupId, options = {}) {
  if (!db?.open || db.memory ||
      !RaftRsDurableStore.hasDurableRecordIn(db, groupId)) {
    return unsupportedRaftCompactionResult();
  }
  const store = new RaftRsDurableStore(db);
  return store.drainCompactedLogPrefixAsync(groupId, {
    deleteChunkSize: options?.deleteChunkSize,
    scheduling: bindTimeSourceScheduling(options?.timeSource),
  });
}

export {
  compactRaftRsCommittedEntries,
  compactRaftRsCommittedEntriesAsync,
  drainCompactedRaftRsLogPrefixAsync,
};
