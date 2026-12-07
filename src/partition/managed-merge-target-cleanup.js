// TABLES owns permission to supersede a failed merge. Once a merge enters
// MERGE_PREPARING (or carries an issued target across DEFERRED/BLOCKED), its
// aborted target group and partition row must be retired and deleted before
// any successor merge attempt can register or clear the FAILED record.
import {
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE as STATE,
} from './partition-constants.js';

const MERGE_TARGET_CLEANUP_PENDING = 'merge-target-cleanup-pending';
const MERGE_TARGET_CLEANUP_DECISION_MOVED = 'merge-target-cleanup-decision-moved';
const INVALID_MERGE_CLEANUP_RECORD = 'merge-target-cleanup-record-invalid';

function invalidMergeCleanupRecord(workflowId) {
  return Object.assign(
    new Error(`Invalid merge target cleanup record for ${workflowId}`),
    {code: INVALID_MERGE_CLEANUP_RECORD},
  );
}

function distinctIds(ids) {
  return Array.isArray(ids) &&
    ids.every((id) => typeof id === 'string' && id.length > 0) &&
    new Set(ids).size === ids.length;
}

function isMergeMetadata(metadata) {
  const sources = metadata?.[PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_IDS];
  return Array.isArray(sources) && sources.length > 0;
}

function carriedMergeIssuedTargets(stored) {
  if (stored?.state === STATE.FAILED || !isMergeMetadata(stored?.metadata)) {
    return [];
  }
  const prior = stored.metadata.mergeIssuedTargets;
  return Array.isArray(prior) ? [...prior] : [];
}

function withIssuedMergeTarget(metadata, targetPartitionId) {
  const prior = Array.isArray(metadata?.mergeIssuedTargets) ?
    metadata.mergeIssuedTargets : [];
  const mergeIssuedTargets = prior.includes(targetPartitionId) ?
    [...prior] : [...prior, targetPartitionId];
  return {mergeIssuedTargets};
}

function isMalformedMergeCleanupManifest(manifest, metadata, tableId) {
  return !manifest ||
    !Number.isSafeInteger(metadata.workflowAttempt) ||
    metadata.workflowAttempt < 1 ||
    manifest.tableId !== tableId ||
    manifest.workflowAttempt !== metadata.workflowAttempt ||
    !Number.isSafeInteger(manifest.decisionFence) ||
    manifest.decisionFence < manifest.workflowAttempt ||
    !distinctIds(metadata.mergeIssuedTargets) ||
    !distinctIds(manifest.pendingTargets) ||
    !distinctIds(manifest.completedTargets);
}

function mergeTargetCleanupRecord(metadata, tableId) {
  const manifest = metadata?.mergeTargetCleanup;
  if (isMalformedMergeCleanupManifest(manifest, metadata, tableId)) {
    throw invalidMergeCleanupRecord(metadata?.workflowId);
  }
  const remaining = new Set(metadata.mergeIssuedTargets);
  for (const id of manifest.pendingTargets) {
    if (!remaining.delete(id)) {
      throw invalidMergeCleanupRecord(metadata.workflowId);
    }
  }
  for (const id of manifest.completedTargets) {
    if (!remaining.delete(id)) {
      throw invalidMergeCleanupRecord(metadata.workflowId);
    }
  }
  if (remaining.size > 0) {
    throw invalidMergeCleanupRecord(metadata.workflowId);
  }
  return manifest;
}

function mergeTargetCleanupRefusal(state, metadata, tableId) {
  if (!isMergeMetadata(metadata) || state !== STATE.FAILED) return null;
  const {pendingTargets} = mergeTargetCleanupRecord(metadata, tableId);
  return pendingTargets.length > 0 ? MERGE_TARGET_CLEANUP_PENDING : null;
}

// Applied to every merge record change entering FAILED. Every target issued
// before abort must complete retirement and row deletion before supersession.
function withMergeTargetCleanupDecision(current, next) {
  if (!isMergeMetadata(current?.metadata) || current.status === STATE.FAILED ||
      next.status !== STATE.FAILED) {
    return next;
  }
  const issued = Array.isArray(current.metadata.mergeIssuedTargets) ?
    [...current.metadata.mergeIssuedTargets] : [];
  if (!distinctIds(issued)) {
    throw invalidMergeCleanupRecord(current.metadata.workflowId);
  }
  return {
    ...next,
    metadata: {
      ...next.metadata,
      mergeIssuedTargets: issued,
      mergeTargetCleanup: {
        tableId: current.tableId,
        workflowAttempt: current.metadata.workflowAttempt,
        decisionFence: current.fenceToken,
        pendingTargets: [...issued],
        completedTargets: [],
      },
    },
  };
}

function markMergeTargetCleaned(record, targetPartitionId, decision) {
  const manifest = mergeTargetCleanupRecord(record.metadata, record.tableId);
  if (manifest.decisionFence !== decision.decisionFence) {
    return null;
  }
  if (!manifest.pendingTargets.includes(targetPartitionId)) {
    return manifest.completedTargets.includes(targetPartitionId) ? false : null;
  }
  const remaining = manifest.pendingTargets.filter((id) => id !== targetPartitionId);
  return {
    ...record,
    metadata: {
      ...record.metadata,
      mergeTargetCleanup: {
        ...manifest,
        pendingTargets: remaining,
        completedTargets: [...manifest.completedTargets, targetPartitionId],
      },
    },
  };
}

export {
  MERGE_TARGET_CLEANUP_DECISION_MOVED,
  MERGE_TARGET_CLEANUP_PENDING,
  carriedMergeIssuedTargets,
  markMergeTargetCleaned,
  mergeTargetCleanupRecord,
  mergeTargetCleanupRefusal,
  withIssuedMergeTarget,
  withMergeTargetCleanupDecision,
};
