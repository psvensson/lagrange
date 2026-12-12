// TABLES owns permission to supersede a failed merge. Once a merge enters
// MERGE_PREPARING (or carries an issued target across DEFERRED/BLOCKED), its
// aborted target group and partition row must be retired and deleted before
// any successor can register or clear FAILED. From MERGE_CATCHUP onward,
// each registered sibling must also be confirmed at the original epoch.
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

// Registration revalidates the complete counted set against the TABLES row.
// The plan remains authoritative even after a partial descriptor promotion.
function sameMergeSiblings(metadata, ids) {
  const planned = metadata.siblingPartitionIds;
  return distinctIds(planned) && planned.length === ids.length &&
    planned.every((id, i) => id === ids[i]);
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

function mergeSiblingPlan(workflow, activeVersion) {
  const {metadata, tableId, workflowId} = workflow;
  const {siblingPartitionIds, workflowAttempt, targetPartitionVersion: targetVersion} = metadata;
  if (!distinctIds(siblingPartitionIds) || !distinctIds(metadata.sourcePartitionIds) ||
      !distinctIds(metadata.targetPartitionIds) || !distinctIds(metadata.mergeIssuedTargets) ||
      !Number.isSafeInteger(workflowAttempt) || workflowAttempt < 1 ||
      !Number.isSafeInteger(activeVersion) || activeVersion < 1 ||
      !Number.isSafeInteger(targetVersion) || targetVersion <= activeVersion ||
      siblingPartitionIds.some((id) => metadata.sourcePartitionIds.includes(id) ||
        metadata.targetPartitionIds.includes(id) || metadata.mergeIssuedTargets.includes(id))) {
    throw invalidMergeCleanupRecord(workflowId);
  }
  return {tableId, workflowId, workflowAttempt, activeVersion, targetVersion};
}

function coversExactly(issued, pending, completed) {
  if (!distinctIds(issued) || !distinctIds(pending) || !distinctIds(completed)) return false;
  const remaining = new Set(issued);
  return pending.every((id) => remaining.delete(id)) &&
    completed.every((id) => remaining.delete(id)) && remaining.size === 0;
}

function isMalformedMergeCleanupManifest(manifest, metadata, tableId) {
  return !manifest ||
    !Number.isSafeInteger(metadata.workflowAttempt) ||
    metadata.workflowAttempt < 1 ||
    manifest.tableId !== tableId ||
    manifest.workflowAttempt !== metadata.workflowAttempt ||
    !Number.isSafeInteger(manifest.decisionFence) ||
    manifest.decisionFence < manifest.workflowAttempt ||
    !coversExactly(metadata.mergeIssuedTargets, manifest.pendingTargets, manifest.completedTargets);
}

function mergeTargetCleanupRecord(metadata, tableId) {
  const manifest = metadata?.mergeTargetCleanup;
  if (isMalformedMergeCleanupManifest(manifest, metadata, tableId)) {
    throw invalidMergeCleanupRecord(metadata?.workflowId);
  }
  if (manifest.activeVersion !== undefined || manifest.pendingSiblings !== undefined ||
      manifest.completedSiblings !== undefined) {
    mergeSiblingPlan({metadata, tableId, workflowId: metadata.workflowId}, manifest.activeVersion);
    if (!coversExactly(metadata.siblingPartitionIds,
      manifest.pendingSiblings, manifest.completedSiblings)) {
      throw invalidMergeCleanupRecord(metadata.workflowId);
    }
  }
  return manifest;
}

function mergeTargetCleanupRefusal(state, metadata, tableId) {
  if (!isMergeMetadata(metadata) || state !== STATE.FAILED) return null;
  const {pendingTargets, pendingSiblings = []} = mergeTargetCleanupRecord(metadata, tableId);
  return pendingTargets.length + pendingSiblings.length > 0 ? MERGE_TARGET_CLEANUP_PENDING : null;
}

// Applied to every merge record change entering FAILED. Every target issued
// before abort must complete retirement and row deletion before supersession.
function withMergeTargetCleanupDecision(current, next, row) {
  if (!isMergeMetadata(current?.metadata) || current.status === STATE.FAILED ||
      next.status !== STATE.FAILED) {
    return next;
  }
  const issued = Array.isArray(current.metadata.mergeIssuedTargets) ?
    [...current.metadata.mergeIssuedTargets] : [];
  if (!distinctIds(issued)) {
    throw invalidMergeCleanupRecord(current.metadata.workflowId);
  }
  // MERGE_CATCHUP is the first phase allowed to submit sibling writes. Even
  // a partial promotion leaves the original counted registration plan intact.
  let siblings = {};
  if (current.status === STATE.MERGE_CATCHUP) {
    const {activeVersion} = mergeSiblingPlan(current, row?.active_partition_version);
    siblings = {activeVersion, pendingSiblings: [...current.metadata.siblingPartitionIds],
      completedSiblings: []};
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
        ...siblings,
        pendingTargets: [...issued],
        completedTargets: [],
      },
    },
  };
}

function markMergeSiblingRestored(record, partitionId, decision) {
  const manifest = mergeTargetCleanupRecord(record.metadata, record.tableId);
  if (manifest.decisionFence !== decision.decisionFence ||
      manifest.activeVersion !== decision.activeVersion ||
      !record.metadata.siblingPartitionIds.includes(partitionId)) return null;
  if (!manifest.pendingSiblings.includes(partitionId)) return false;
  return {...record, metadata: {...record.metadata, mergeTargetCleanup: {
    ...manifest, pendingSiblings: manifest.pendingSiblings.filter((id) => id !== partitionId),
    completedSiblings: [...manifest.completedSiblings, partitionId],
  }}};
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
  markMergeSiblingRestored,
  mergeSiblingPlan,
  mergeTargetCleanupRecord,
  mergeTargetCleanupRefusal,
  sameMergeSiblings,
  withIssuedMergeTarget,
  withMergeTargetCleanupDecision,
};
