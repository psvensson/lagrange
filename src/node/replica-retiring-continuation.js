/**
 * Durable continuation owner for replicas that committed a durable REMOVING
 * row but failed or restarted before atomic takeover to cleanup ownership.
 *
 * Reuses the exact same ReplicaStateMachine removal authority, canonical
 * leader-clear settlement, raft-rs lifecycle retirement, atomic cleanup
 * takeover, and online cleanup debt queue as primary REMOVE_REPLICA execution.
 */

import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {
  REPLICA_HANDLER_LOG_MSG,
  REPLICA_HANDLER_TYPEOF,
} from './replica-handler-constants.js';
import {leaveConsensus} from './replica-removal-consensus-exit.js';
import {
  REPLICA_LEADER_CLEAR_DEFERRED,
  removalRowDeleteDeferred,
  retryableRemovalDebtError,
} from './replica-removal-debt-errors.js';
import {recordReplicaRemovalCompletion} from
  './replica-removal-completion-record.js';
import {
  REPLICA_REMOVE_EXECUTION_REASON,
  completeCleanupTombstoneOrThrow,
  runRemovalEffectsOrThrow,
  settleCanonicalLeaderClearOrThrow,
  takeoverRemovingRowForCleanupOrThrow,
} from './replica-removal-authority-effects.js';
import {
  hasActiveReplicaRemoval,
  retireReplicaRuntimeGeneration,
  runExclusiveReplicaRemoval,
} from './replica-handler-remove-execution-methods.js';

const REMOVAL_AUTHORITY_KIND = Object.freeze({
  REMOVING: 'removing',
  UNAVAILABLE: 'unavailable',
});
const CONTINUATION_DONE = Object.freeze({done: true});
const CONTINUATION_DEFERRED = Object.freeze({done: false});
const AUTHORITY_NOT_MATCHED = Object.freeze({matched: false});

function expectedGenerationMatches(authority, expectedCreatedAt) {
  const observedCreatedAt = authority?.replicaState?.createdAt;
  if (!Number.isFinite(expectedCreatedAt) || !Number.isFinite(observedCreatedAt)) {
    return false;
  }
  return observedCreatedAt === expectedCreatedAt;
}

function resolveRetiringReason(entry) {
  if (typeof entry.reason === REPLICA_HANDLER_TYPEOF.STRING &&
      entry.reason.length > 0) {
    return entry.reason;
  }
  return REPLICA_REMOVE_EXECUTION_REASON.DURABLE_REMOVE_CLEANUP_COMPLETE;
}

async function bindMatchingRemovingAuthority(handler, entry) {
  const stateMachine = handler.replicaStateMachine;
  if (!stateMachine) {
    throw retryableRemovalDebtError(
      REPLICA_LEADER_CLEAR_DEFERRED,
      `Replica REMOVING authority unavailable for ${entry.replicaId}`,
    );
  }
  const authority = await stateMachine.bindAuthoritativeRemovalAuthority(
    entry.replicaId,
    {partitionId: entry.partitionId, nodeId: handler.nodeId},
  );
  if (authority?.kind === REMOVAL_AUTHORITY_KIND.UNAVAILABLE) {
    throw retryableRemovalDebtError(
      REPLICA_LEADER_CLEAR_DEFERRED,
      `Replica REMOVING authority temporarily unavailable for ${entry.replicaId}`,
    );
  }
  if (authority?.kind !== REMOVAL_AUTHORITY_KIND.REMOVING) {
    return AUTHORITY_NOT_MATCHED;
  }
  return expectedGenerationMatches(authority, entry.expectedCreatedAt) ?
    Object.freeze({matched: true, authority}) : AUTHORITY_NOT_MATCHED;
}

async function completeRetiringCleanupOrEnqueueDebt(
  handler,
  entry,
  service,
  cleanupAuthority,
  removingAuthority,
  guard,
) {
  const {replicaId, partitionId, operationId} = entry;
  try {
    if (entry.groupRetirement?.retire === true) {
      handler.recordGroupRetiredTombstone({
        partitionId,
        replicaId,
        evidence: entry.groupRetirementEvidence,
      });
    }
    await completeCleanupTombstoneOrThrow(
      handler,
      replicaId,
      partitionId,
      service,
      cleanupAuthority,
      guard,
    );
  } catch (error) {
    handler.logger.warn(
      REPLICA_HANDLER_LOG_MSG.LOCAL_CLEANUP_RETRY_REQUIRED,
      {
        replicaId,
        partitionId,
        nodeId: handler.nodeId,
        error: error?.message ?? String(error),
        artifactOutcomes: error?.artifactOutcomes ?? null,
      },
    );
    handler.enqueueOnlineRemovedReplicaCleanupDebt?.({
      replicaId,
      partitionId,
      service,
      operationId,
      cleanupAuthority,
      removalAuthority: removingAuthority,
    });
    throw error;
  }
}

async function executeRetiringRemovalAction(
  handler,
  entry,
  service,
  removingAuthority,
  guard,
) {
  const {replicaId, partitionId} = entry;
  const reason = resolveRetiringReason(entry);
  if (!await guard.requireRemoving() || !guard.isCurrent()) {
    throw removalRowDeleteDeferred(replicaId);
  }
  await retireReplicaRuntimeGeneration({
    replicaId,
    partitionId,
    service,
    reason,
    groupRetirement: entry.groupRetirement,
    groupRetirementEvidence: entry.groupRetirementEvidence,
  });
  const cleanupAuthority = await takeoverRemovingRowForCleanupOrThrow(
    handler,
    replicaId,
    removingAuthority,
    guard,
    reason,
  );
  await completeRetiringCleanupOrEnqueueDebt(
    handler,
    entry,
    service,
    cleanupAuthority,
    removingAuthority,
    guard,
  );
  return true;
}

function buildRetiringLeaveConsensusRequest(entry) {
  const request = {
    operationId: entry.operationId,
    partitionId: entry.partitionId,
    replicaId: entry.replicaId,
    reason: entry.reason,
    groupRetirement: entry.groupRetirement,
  };
  if (entry.learnerRetirement !== null &&
      entry.learnerRetirement !== undefined) {
    request.learnerRetirement = entry.learnerRetirement;
  }
  if (entry.voterRetirement !== null &&
      entry.voterRetirement !== undefined) {
    request.voterRetirement = entry.voterRetirement;
  }
  return request;
}

async function leaveConsensusForRetiringContinuation(handler, entry, service) {
  if (service) {
    service.fenceServingAdmissionForRemoval?.();
    await leaveConsensus(handler, buildRetiringLeaveConsensusRequest(entry), service);
    return;
  }
  if (entry.voterRetirement !== null && entry.voterRetirement !== undefined) {
    await leaveConsensus(handler, buildRetiringLeaveConsensusRequest(entry), null);
  }
}

async function completeRetiringReplicaContinuation(handler, entry) {
  const {replicaId, partitionId, operationId} = entry;
  const bound = await bindMatchingRemovingAuthority(handler, entry);
  if (!bound.matched) {
    return CONTINUATION_DONE;
  }
  const pinnedCreatedAt = bound.authority?.replicaState?.createdAt;
  if (!Number.isFinite(pinnedCreatedAt)) {
    return CONTINUATION_DONE;
  }
  entry.expectedCreatedAt = pinnedCreatedAt;
  const service = entry.service || handler.getTrackedService(replicaId);
  await leaveConsensusForRetiringContinuation(handler, entry, service);
  handler.throwIfShuttingDown();
  const removingAuthority = await settleCanonicalLeaderClearOrThrow(
    handler,
    replicaId,
    partitionId,
  );
  if (removingAuthority?.replicaState?.createdAt !== pinnedCreatedAt) {
    return CONTINUATION_DONE;
  }
  await runRemovalEffectsOrThrow(
    handler,
    replicaId,
    removingAuthority,
    (guard) => executeRetiringRemovalAction(
      handler,
      entry,
      service,
      removingAuthority,
      guard,
    ),
    () => {
      if (!service || handler.localServices?.get?.(replicaId) === service) {
        handler.localServices?.delete?.(replicaId);
      }
      recordReplicaRemovalCompletion(handler, {
        replicaId,
        partitionId,
        operationId,
        service: null,
      });
    },
    {
      partitionId,
      nodeId: handler.nodeId,
      reason: REPLICA_REMOVE_EXECUTION_REASON.DURABLE_REMOVE_CLEANUP_COMPLETE,
      serviceId: replicaId,
    },
  );
  return CONTINUATION_DONE;
}

async function resumeDurableRetiringReplicaRemoval(handler, entry) {
  if (handler.shuttingDown) {
    return CONTINUATION_DONE;
  }
  if (hasActiveReplicaRemoval(handler, entry.replicaId)) {
    return CONTINUATION_DEFERRED;
  }
  return runExclusiveReplicaRemoval(
    handler,
    entry.replicaId,
    () => completeRetiringReplicaContinuation(handler, entry),
  );
}

function isStrandedRemovingPartitionRow(row, nodeId, serviceType) {
  const replicaId = row?.replica_id || row?.service_id;
  return row?.node_id === nodeId &&
    row.service_type === serviceType &&
    row.status === ReplicaStatus.REMOVING &&
    typeof row.partition_id === REPLICA_HANDLER_TYPEOF.STRING &&
    row.partition_id.length > 0 &&
    typeof replicaId === REPLICA_HANDLER_TYPEOF.STRING &&
    replicaId.length > 0;
}

export {
  isStrandedRemovingPartitionRow,
  resumeDurableRetiringReplicaRemoval,
};
