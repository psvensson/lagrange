/**
 * Shared authority-bound removal execution helpers used by both primary
 * REMOVE_REPLICA execution and durable retiring-replica continuation.
 */

import {isFailedCreateRemoveToken} from
  '../rebalancer/failed-create-cleanup-token.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  REPLICA_LEADER_CLEAR_DEFERRED,
  removalRowDeleteDeferred,
  retryableRemovalDebtError,
} from './replica-removal-debt-errors.js';

const REPLICA_REMOVE_EXECUTION_REASON = Object.freeze({
  DURABLE_REMOVE_CLEANUP_COMPLETE: 'durable_remove_cleanup_complete',
});

async function bindAuthoritativeRemovingGenerationOrThrow(
  handler, replicaId, partitionId,
) {
  const stateMachine = handler.replicaStateMachine;
  if (!stateMachine) {
    throw retryableRemovalDebtError(REPLICA_LEADER_CLEAR_DEFERRED,
      `Replica REMOVING authority unavailable for ${replicaId}`);
  }
  const authority = await stateMachine.bindAuthoritativeRemovalAuthority(
    replicaId, {partitionId, nodeId: handler.nodeId});
  if (authority?.kind !== ReplicaStatus.REMOVING) {
    throw retryableRemovalDebtError(REPLICA_LEADER_CLEAR_DEFERRED,
      `Replica REMOVING generation unavailable for ${replicaId}`);
  }
  return authority;
}

async function settleCanonicalLeaderClearOrThrow(handler, replicaId, partitionId) {
  const stateMachine = handler.replicaStateMachine;
  if (!stateMachine) {
    throw retryableRemovalDebtError(REPLICA_LEADER_CLEAR_DEFERRED,
      `Replica leader-clear owner unavailable for ${replicaId}`);
  }
  await bindAuthoritativeRemovingGenerationOrThrow(handler, replicaId, partitionId);
  const settled = await stateMachine.settleCanonicalLeaderClearDebt(replicaId);
  if (settled === false) {
    throw retryableRemovalDebtError(REPLICA_LEADER_CLEAR_DEFERRED,
      `Replica canonical leader clear deferred for ${replicaId}`);
  }
  return bindAuthoritativeRemovingGenerationOrThrow(handler, replicaId, partitionId);
}

async function takeoverRemovingRowForCleanupOrThrow(
  handler,
  replicaId,
  authority,
  guard,
  reason,
) {
  // CREATE admission closed before the REMOVING intent: no census here.
  if (!await guard.requireRemoving() || !guard.isCurrent() ||
      guard.beginExactDelete() !== true) {
    throw removalRowDeleteDeferred(replicaId);
  }
  const cleanupAuthority = await handler.getReplicaCleanupTombstoneOwner()
    .takeoverRemoving(authority, reason);
  if (!cleanupAuthority || !guard.isCurrent()) {
    throw removalRowDeleteDeferred(replicaId);
  }
  return cleanupAuthority;
}

async function completeCleanupTombstoneOrThrow(
  handler,
  replicaId,
  partitionId,
  service,
  cleanupAuthority,
  guard,
) {
  const owner = handler.getReplicaCleanupTombstoneOwner();
  if (!await owner.requireCurrent(cleanupAuthority) || !guard.isCurrent()) {
    throw removalRowDeleteDeferred(replicaId);
  }
  await handler.cleanupRemovedReplicaLocalRuntime(
    replicaId,
    partitionId,
    service,
    cleanupAuthority,
  );
  if (isFailedCreateRemoveToken(cleanupAuthority.ownerToken)) {
    const completionReceipt = await owner.markComplete(
      cleanupAuthority,
      {artifactsAbsent: true},
    );
    if (!completionReceipt ||
        !await guard.confirmCleanupComplete(completionReceipt)) {
      throw removalRowDeleteDeferred(replicaId);
    }
    return true;
  }
  if (!await owner.requireCurrent(cleanupAuthority) ||
      !await owner.release(cleanupAuthority, {artifactsAbsent: true}) ||
      !await guard.confirmDeleted()) {
    throw removalRowDeleteDeferred(replicaId);
  }
  return true;
}

async function runRemovalEffectsOrThrow(
  handler,
  replicaId,
  authority,
  action,
  onComplete,
  context,
) {
  const applied = await handler.replicaStateMachine
    .completeDurableRemovalWithAuthority(
      replicaId,
      authority,
      action,
      onComplete,
      context,
    );
  if (applied !== true) throw removalRowDeleteDeferred(replicaId);
  return true;
}

export {
  REPLICA_REMOVE_EXECUTION_REASON,
  completeCleanupTombstoneOrThrow,
  runRemovalEffectsOrThrow,
  settleCanonicalLeaderClearOrThrow,
  takeoverRemovingRowForCleanupOrThrow,
};
