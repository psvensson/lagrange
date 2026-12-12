import {readStateField} from '../utils/state-field-read.js';
import {WORKFLOW_STEP} from '../constants/index.js';
import {SYSTEM_TABLE_NAME} from '../bootstrap/system-table-schemas-constants.js';
import {
  isRetryableControlPlaneError,
} from '../control-plane/control-plane-error-classification.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {EXECUTOR_OUTCOME_TYPE} from '../rebalancer/executor-outcome-constants.js';
import {isFailedCreateRemoveToken} from
  '../rebalancer/failed-create-cleanup-token.js';
import {ReplicaStatus} from '../rebalancer/replica-status.js';
import {LEARNER_MEMBERSHIP_CLEARED_REASON} from '../rebalancer/replica-operation-constants.js';
import {raftRsLifecycleAdministration} from
  '../raft/raft-rs-lifecycle-administration.js';
import {
  REPLICA_HANDLER_DEFAULT,
  REPLICA_HANDLER_EVENT,
  REPLICA_HANDLER_LOG_MSG,
  REPLICA_HANDLER_TYPEOF,
} from './replica-handler-constants.js';
import {
  REPLICA_CONSENSUS_EXIT_REASON,
  awaitReplicaConsensusExit, leaveConsensus,
} from './replica-removal-consensus-exit.js';
import {
  REPLICA_LEADER_CLEAR_DEFERRED,
  REPLICA_REMOVAL_COMPLETION_DEFERRED,
  buildFailedRemovalOutcome,
  removalRowDeleteDeferred,
  retryableRemovalDebtError,
} from './replica-removal-debt-errors.js';
import {
  closeRetiringGenerationCreateAdmission,
  performRowlessGroupRetirement,
} from './replica-removal-create-admission-close.js';
import {isRecordedReplicaRemovalCompletion, recordReplicaRemovalCompletion} from
  './replica-removal-completion-record.js';
import {GROUP_RETIREMENT_REASON} from
  '../partition/group-retirement-evidence.js';

const LOCAL_STR_CONSTRUCTOR = 'constructor';
const ACTIVE_REPLICA_REMOVALS = Symbol('activeReplicaRemovals');
const REPLICA_REMOVE_EXECUTION_REASON = Object.freeze({
  DURABLE_REMOVE_CLEANUP_COMPLETE: 'durable_remove_cleanup_complete',
});

function describeRemovalError(error) {
  return {
    message: error?.message ?? String(error),
    artifactOutcomes: error?.artifactOutcomes ?? null,
    stack: error?.stack ?? null,
  };
}

function activeReplicaRemovalsOf(handler) {
  let active = handler[ACTIVE_REPLICA_REMOVALS];
  if (!active) {
    active = new Map();
    handler[ACTIVE_REPLICA_REMOVALS] = active;
  }
  return active;
}

function hasActiveReplicaRemoval(handler, replicaId) {
  return activeReplicaRemovalsOf(handler).has(replicaId) ||
    handler.hasInProgressReplicaRemoval?.(replicaId) === true;
}

async function runExclusiveReplicaRemoval(handler, replicaId, work) {
  const active = activeReplicaRemovalsOf(handler);
  const execution = Promise.resolve().then(work);
  active.set(replicaId, execution);
  try {
    return await execution;
  } finally {
    if (active.get(replicaId) === execution) active.delete(replicaId);
  }
}
const REMOVAL_CONSENSUS_EXIT_WAIT = Object.freeze({
  wait: 'REPLICA_HANDLER_DEFAULT.REMOVAL_CONSENSUS_EXIT_BACKSTOP_MS',
  awaited: 'retiring replica\'s applied configuration no longer names it ' +
    '(removal committed) or its group unavailable',
});

/**
 * Log one consensus-exit outcome: the backstop elapsing is a spent wait
 * and an alarm, never a normal exit (owner decision 2026-10-04): one
 * wait_bound_spent ERROR with the wait's last witness read and what the
 * handler last observed of the retiring replica. The removal proceeds as
 * before so a missed event never wedges the node. Every other exit is the
 * ordinary info line.
 * @param {Object} handler - The ReplicaHandler.
 * @param {Object} exit - Frozen {reason} from awaitReplicaConsensusExit.
 * @param {Object} context - {operationId, replicaId, partitionId,
 *   startedAtMs}.
 * @return {void}
 */
function logReplicaRemovalConsensusExit(handler, exit, context) {
  const {operationId, replicaId, partitionId, startedAtMs} = context;
  if (exit.reason !== REPLICA_CONSENSUS_EXIT_REASON.BACKSTOP) {
    handler.logger.info(REPLICA_HANDLER_LOG_MSG.REMOVE_CONSENSUS_EXIT, {
      operationId,
      replicaId,
      partitionId,
      nodeId: handler.nodeId,
      reason: exit.reason,
    });
    return;
  }
  reportWaitBoundSpent(handler.logger, {
    ...REMOVAL_CONSENSUS_EXIT_WAIT,
    boundMs: REPLICA_HANDLER_DEFAULT.REMOVAL_CONSENSUS_EXIT_BACKSTOP_MS,
    elapsedMs: Date.now() - startedAtMs,
    lastObserved: () => ({
      exitReason: exit.reason,
      // The wait's last witness read: why no exit event came.
      lastObservation: exit.lastObservation ?? null,
      trackedRaftRole: handler.getTrackedReplicaRole?.(replicaId) ?? null,
      lifecycleState: handler.getTrackedReplicaLifecycleState(replicaId),
    }),
    scope: {nodeId: handler.nodeId, operationId, partitionId, replicaId},
  });
}

async function bindAuthoritativeRemovingGenerationOrThrow(
  handler, replicaId, partitionId,
) {
  const stateMachine = handler.replicaStateMachine;
  if (typeof stateMachine?.bindAuthoritativeRemovalAuthority !==
      REPLICA_HANDLER_TYPEOF.FUNCTION) {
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
  if (typeof handler.replicaStateMachine?.settleCanonicalLeaderClearDebt !==
      REPLICA_HANDLER_TYPEOF.FUNCTION) {
    throw retryableRemovalDebtError(REPLICA_LEADER_CLEAR_DEFERRED,
      `Replica leader-clear owner unavailable for ${replicaId}`);
  }
  await bindAuthoritativeRemovingGenerationOrThrow(handler, replicaId, partitionId);
  const settled = await handler.replicaStateMachine
    .settleCanonicalLeaderClearDebt(replicaId);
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

function resolveRemovalTriggerReason(request) {
  if (request.groupRetirement?.retire === true) return GROUP_RETIREMENT_REASON;
  return request.learnerRetirement === undefined ?
    null : LEARNER_MEMBERSHIP_CLEARED_REASON;
}

function isRowlessGroupRetirementReady(retiringRow, request) {
  return retiringRow.rowlessGroupRetirement === true &&
    request.groupRetirement?.retire === true;
}

async function performReplicaRemoval(handler, request, service, lifecycle,
  execution) {
  const {operationId, partitionId, replicaId} = request;
  // A group retired as a unit records its retirement as such - on the
  // REMOVING row (the row-driven reconcile proposes no conf change for it)
  // and on the durable lifecycle row.
  const triggerReason = resolveRemovalTriggerReason(request);
  const reason = triggerReason ?? request.reason;
  handler.throwIfShuttingDown();
  if (request.learnerRetirement !== undefined &&
      request.learnerRetirement.replicaCreatedAt !== lifecycle.trackedState?.createdAt) {
    throw removalRowDeleteDeferred(replicaId);
  }
  await handler.waitForReplicaServingDrain(service);
  const retiringRow = await handler.publishReplicaRetiringRow({
    operationId,
    replicaId,
    partitionId,
    service,
    removalLifecycleSnapshot: lifecycle,
    triggerReason,
    groupRetirement: request.groupRetirement ?? null,
  });
  if (retiringRow.deferred) {
    handler.deferReplicaRemovalWithoutDurableRow({operationId, replicaId,
      partitionId, service, removalLifecycleSnapshot: lifecycle});
    return false;
  }
  if (isRowlessGroupRetirementReady(retiringRow, request)) {
    return performRowlessGroupRetirement(
      handler, request, service, lifecycle, execution,
      ({replicaId: id, partitionId: groupId, service: svc, evidence}) =>
        raftRsLifecycleAdministration.retireReplica(
          id,
          GROUP_RETIREMENT_REASON,
          {groupId, runtime: svc?.raft ?? null, evidence},
        ),
    );
  }
  execution.retiringRowDurable = true;
  await leaveConsensus(handler, request, service);
  handler.throwIfShuttingDown();
  const authority = await settleCanonicalLeaderClearOrThrow(
    handler,
    replicaId,
    partitionId,
  );
  await runRemovalEffectsOrThrow(
    handler,
    replicaId,
    authority,
    async (guard) => {
      if (!await guard.requireRemoving() || !guard.isCurrent()) {
        throw removalRowDeleteDeferred(replicaId);
      }
      // Retire exactly the runtime this removal owns (the captured service's
      // port), never whatever runtime now serves the reused logical name;
      // a group retirement records its verified evidence with the row.
      await raftRsLifecycleAdministration.retireReplica(
        replicaId,
        reason || REPLICA_REMOVE_EXECUTION_REASON.DURABLE_REMOVE_CLEANUP_COMPLETE,
        {groupId: partitionId, runtime: service?.raft ?? null,
          evidence: request.groupRetirement?.retire === true ?
            request.groupRetirementEvidence : null},
      );
      const cleanupAuthority = await takeoverRemovingRowForCleanupOrThrow(
        handler,
        replicaId,
        authority,
        guard,
        reason,
      );
      try {
        // A group retired as a unit: its member-owned tombstone is durable
        // after cleanup ownership commits and before the replica database is
        // deleted; a failed write keeps the database under cleanup debt.
        if (request.groupRetirement?.retire === true) {
          handler.recordGroupRetiredTombstone({partitionId, replicaId,
            evidence: request.groupRetirementEvidence});
        }
        await completeCleanupTombstoneOrThrow(
          handler,
          replicaId,
          partitionId,
          service,
          cleanupAuthority,
          guard,
        );
        execution.serviceRowRemoved = true;
      } catch (error) {
        const described = describeRemovalError(error);
        execution.cleanupError = error;
        handler.logger.warn(
          REPLICA_HANDLER_LOG_MSG.LOCAL_CLEANUP_RETRY_REQUIRED,
          {replicaId, partitionId, nodeId: handler.nodeId,
            error: described.message,
            artifactOutcomes: described.artifactOutcomes},
        );
        handler.enqueueOnlineRemovedReplicaCleanupDebt?.({
          replicaId, partitionId, service, operationId,
          cleanupAuthority, removalAuthority: authority,
        });
        throw error;
      }
      // One completion predicate, the guard's requireComplete: the row is
      // absent, or a failed-create cleanup's operation-bound receipt current.
      return true;
    },
    () => {
      if (!execution.cleanupError) handler.localServices.delete(replicaId);
      recordReplicaRemovalCompletion(handler, {replicaId, partitionId,
        operationId, service: execution.cleanupError ? service : null});
    },
    {
      partitionId,
      nodeId: handler.nodeId,
      reason: REPLICA_REMOVE_EXECUTION_REASON.DURABLE_REMOVE_CLEANUP_COMPLETE,
      serviceId: replicaId,
    },
  );
  return true;
}

function reportReplicaRemovalSuccess(handler, request, cleanupError) {
  const {operationId, partitionId, replicaId, reason} = request;
  if (operationId) handler.inProgressOperations.delete(operationId);
  handler.emitExecutorOutcome(
    EXECUTOR_OUTCOME_TYPE.REPLICA_REMOVE_COMPLETED,
    operationId,
    WORKFLOW_STEP.REMOVED,
    {replicaId},
  );
  handler.logger.info(REPLICA_HANDLER_LOG_MSG.REMOVE_COMPLETED, {
    operationId,
    replicaId,
    partitionId,
    reason,
    nodeId: handler.nodeId,
    cleanupDeferred: cleanupError !== null,
  });
  handler.emit(REPLICA_HANDLER_EVENT.REMOVED, {
    operationId,
    replicaId,
    partitionId,
    reason,
    nodeId: handler.nodeId,
  });
}

async function handleReplicaRemovalFailure(handler, request, service,
  execution, error) {
  const {operationId, partitionId, replicaId} = request;
  const described = describeRemovalError(error);
  handler.logger.error(REPLICA_HANDLER_LOG_MSG.REMOVE_FAILED, {
    operationId, replicaId, partitionId, error: described.message,
    artifactOutcomes: described.artifactOutcomes,
    stack: described.stack,
  });
  handler.emitExecutorOutcome(
    EXECUTOR_OUTCOME_TYPE.REPLICA_REMOVE_FAILED,
    operationId,
    WORKFLOW_STEP.FAILED,
    buildFailedRemovalOutcome(replicaId, error),
  );
  if (!execution.serviceRowRemoved) {
    if (!execution.retiringRowDurable) {
      try {
        await handler.persistReplicaStatusWithRetry(
          replicaId,
          ReplicaStatus.FAILED,
          {partitionId, errorMessage: described.message},
        );
      } catch (statusError) {
        if (!isRetryableControlPlaneError(statusError)) throw statusError;
        handler.logger.warn(
          REPLICA_HANDLER_LOG_MSG.REMOVE_FAILED_STATUS_WRITE_DEFERRED,
          {operationId, replicaId, partitionId, nodeId: handler.nodeId,
            error: describeRemovalError(statusError).message},
        );
      }
    }
    handler.setLocalReplica(replicaId, {
      replicaId,
      partitionId,
      status: execution.retiringRowDurable ?
        ReplicaStatus.REMOVING : ReplicaStatus.FAILED,
      service,
    });
  }
  if (operationId) handler.inProgressOperations.delete(operationId);
  handler.emit(REPLICA_HANDLER_EVENT.REMOVAL_FAILED, {
    operationId, replicaId, partitionId, error: described.message,
    nodeId: handler.nodeId,
  });
}

// The replica's durable lifecycle row, from the partition database file its
// port opened.
function readReplicaLifecycleFile(handler, partitionId, replicaId) {
  return raftRsLifecycleAdministration.readReplicaLifecycle(
    handler.getPartitionDbPath(partitionId, replicaId), partitionId,
    replicaId);
}

function assignReplicaHandlerRemoveExecutionMethods(ReplicaHandler) {
  class ReplicaHandlerRemoveExecutionMethods {
    /**
     * One replica's durable raft-rs lifecycle row, read from the partition
     * database its port opened (it survives a restart that dropped the
     * replica from this node's tracking).
     * @param {string} partitionId - The group.
     * @param {string} replicaId - The replica identity.
     * @return {Object} Frozen {state, reason}.
     * @private
     */
    readReplicaDurableLifecycle(partitionId, replicaId) {
      return readReplicaLifecycleFile(this, partitionId, replicaId);
    }

    /**
     * The lifecycle administration's verdicts on one durable lifecycle read:
     * the read itself plus retired, groupRetired (retired with its whole
     * group), absent (no row) and holdsRow. Never a verdict from absence.
     * @param {Object} lifecycle - readReplicaDurableLifecycle's answer.
     * @return {Object} Frozen read with its verdicts.
     * @private
     */
    lifecycleVerdictsOf(lifecycle) {
      const admin = raftRsLifecycleAdministration;
      return Object.freeze({...lifecycle, retired: admin.isRetired(lifecycle),
        groupRetired: admin.isRetiredFor(lifecycle, GROUP_RETIREMENT_REASON),
        absent: admin.isAbsent(lifecycle), holdsRow: admin.holdsRow(lifecycle)});
    }

    /**
     * Raise the partition-owned transaction admission fence synchronously,
     * before REMOVE_REPLICA returns an accepted status. This gives acceptance
     * one meaning: no new transaction can enter the retiring runtime.
     * @param {string} replicaId
     * @param {Object|null} [replica]
     * @return {Object|null}
     * @private
     */
    fenceReplicaServingAdmissionForRemoval(replicaId, replica = null) {
      const service = replica?.service || this.getTrackedService(replicaId);
      service?.fenceServingAdmissionForRemoval?.();
      return service || null;
    }

    /**
     * Let transactions admitted before the removal fence finish under their
     * existing owner before deleting the routable service row or runtime.
     * @param {Object|null} service
     * @return {Promise<void>}
     * @private
     */
    async waitForReplicaServingDrain(service) {
      await service?.waitForRemovalServingDrain?.();
    }

    /**
     * Build one canonical snapshot for REMOVE execution.
     * FAILED is a prior observation, never deletion authority: it enters the
     * same durable REMOVING protocol as every other lifecycle state.
     * @param {string} replicaId
     * @return {Object}
     * @private
     */
    buildReplicaRemovalLifecycleSnapshot(replicaId) {
      const trackedState =
        typeof this.replicaStateMachine?.getState ===
          REPLICA_HANDLER_TYPEOF.FUNCTION ?
          this.replicaStateMachine.getState(replicaId) :
          null;
      const trackedStatus =
        typeof trackedState === REPLICA_HANDLER_TYPEOF.STRING ?
          trackedState :
          typeof trackedState?.state === REPLICA_HANDLER_TYPEOF.STRING ?
            trackedState.state :
            null;
      const localReplica = this.getLocalReplica(replicaId);
      const cachedServiceRow =
        this.systemTableCache?.get?.(SYSTEM_TABLE_NAME.SERVICES, replicaId) ||
        null;
      const cachedStatus = readStateField(cachedServiceRow?.status);
      const localStatus = readStateField(localReplica?.status);
      const currentStatus =
        trackedStatus ||
        localStatus ||
        cachedStatus ||
        null;
      const durableStatus = trackedStatus || cachedStatus;
      return Object.freeze({
        trackedState,
        trackedStatus,
        localStatus,
        cachedStatus,
        cachedServiceRow,
        currentStatus,
        skipRemovingStatusWrite:
          durableStatus === ReplicaStatus.REMOVING,
        retiringRowDurable: durableStatus === ReplicaStatus.REMOVING,
      });
    }
    /**
     * Publish the replica's retiring row (REMOVING): the signal on which the
     * group's leader proposes its RemoveNode. A replica whose row already
     * reads REMOVING has already published it. Only on the generation
     * whose CREATE admission was closed first.
     * @param {Object} context - {operationId, replicaId, partitionId,
     *   service, removalLifecycleSnapshot}.
     * @return {Promise<Object>} {skipRemovingStatusWrite, deferred}; deferred
     *   when the REMOVING row could not be made durable.
     * @private
     */
    async publishReplicaRetiringRow({operationId, replicaId, partitionId,
      service: _service, removalLifecycleSnapshot, triggerReason = null,
      groupRetirement = null}) {
      if (removalLifecycleSnapshot.skipRemovingStatusWrite === true) {
        return {
          skipRemovingStatusWrite: true,
          deferred: false,
          rowlessGroupRetirement: false,
        };
      }
      const admissionClosure =
        await closeRetiringGenerationCreateAdmission(this,
          {operationId, replicaId, partitionId, groupRetirement});
      if (!admissionClosure.closed) {
        return {skipRemovingStatusWrite: false, deferred: true, rowlessGroupRetirement: false};
      }
      if (admissionClosure.rowlessGroupRetirement === true) {
        return {skipRemovingStatusWrite: true, deferred: false, rowlessGroupRetirement: true};
      }
      const {generation: closedCreateGeneration} = admissionClosure;
      try {
        await this.persistReplicaStatusWithRetry(
          replicaId,
          ReplicaStatus.REMOVING,
          triggerReason === null ? {partitionId, closedCreateGeneration} :
            {partitionId, closedCreateGeneration, triggerReason},
        );
        return {skipRemovingStatusWrite: false,
          deferred: false, rowlessGroupRetirement: false};
      } catch (error) {
        if (!isRetryableControlPlaneError(error)) {
          throw error;
        }
        this.logger.warn(REPLICA_HANDLER_LOG_MSG.REMOVE_STATUS_WRITE_DEFERRED, {
          operationId,
          replicaId,
          partitionId,
          nodeId: this.nodeId,
          error: error.message,
        });
        return {skipRemovingStatusWrite: false,
          deferred: true, rowlessGroupRetirement: false};
      }
    }
    /**
     * A removal effect never proceeds without a durable REMOVING row (lead
     * ruling, as the REPLACE's durable intent): a REMOVING write that
     * exhausted its retry on a retryable control-plane failure defers the
     * REMOVE typed - the status-write deferral family (CREATE's too): no
     * executor outcome, so the operation stays non-terminal and its durable
     * owner re-dispatches it; the in-progress record is cleared and the
     * local status is the durable one again. Nothing waits and nothing
     * retires: the port stays live and the replica a full participant (the
     * serving fence raised at acceptance stays, being irreversible).
     * @param {Object} context - {operationId, replicaId, partitionId,
     *   service, removalLifecycleSnapshot}.
     * @private
     */
    deferReplicaRemovalWithoutDurableRow({operationId, replicaId,
      partitionId, service, removalLifecycleSnapshot}) {
      if (operationId) {
        this.inProgressOperations.delete(operationId);
      }
      this.setLocalReplica(replicaId, {
        replicaId,
        partitionId,
        status: removalLifecycleSnapshot.trackedStatus ||
          removalLifecycleSnapshot.cachedStatus || ReplicaStatus.ACTIVE,
        service,
      });
      this.logger.warn(REPLICA_HANDLER_LOG_MSG.REMOVE_DEFERRED_WITHOUT_ROW, {
        operationId,
        replicaId,
        partitionId,
        nodeId: this.nodeId,
      });
    }
    /**
     * Keep the retiring replica participating until its own applied
     * configuration no longer names it, the group is unavailable to it, the
     * bounded backstop elapses, or the node shuts down
     * (replica-removal-consensus-exit.js).
     * @param {Object|null} service - The tracked partition service.
     * @param {Object} context - {operationId, replicaId, partitionId}.
     * @return {Promise<Object>} Frozen {reason}.
     * @private
     */
    async awaitReplicaRemovalConsensusExit(service, {operationId, replicaId,
      partitionId}) {
      this.removalConsensusExitRelease ??= new AbortController();
      const startedAtMs = Date.now();
      const exit = await awaitReplicaConsensusExit(service, {
        replicaId,
        backstopMs: REPLICA_HANDLER_DEFAULT.REMOVAL_CONSENSUS_EXIT_BACKSTOP_MS,
        signal: this.removalConsensusExitRelease.signal,
      });
      logReplicaRemovalConsensusExit(this, exit, {
        operationId,
        replicaId,
        partitionId,
        startedAtMs,
      });
      return exit;
    }
    /**
     * Read one tracked replica lifecycle state from the shared state machine.
     * @param {string} replicaId
     * @return {string|null}
     * @private
     */
    getTrackedReplicaLifecycleState(replicaId) {
      const trackedState =
        typeof this.replicaStateMachine?.getState ===
          REPLICA_HANDLER_TYPEOF.FUNCTION ?
          this.replicaStateMachine.getState(replicaId) :
          null;
      if (typeof trackedState === REPLICA_HANDLER_TYPEOF.STRING) {
        return trackedState;
      }
      return typeof trackedState?.state === REPLICA_HANDLER_TYPEOF.STRING ?
        trackedState.state :
        null;
    }
    /**
     * Reconcile an idempotent REMOVE retry through the same durable protocol
     * as the first attempt. The exact REMOVING generation is bound and its
     * leader-clear debt settled before an atomic handoff to cleanup ownership;
     * only that exact cleanup token may remove artifacts and release the row.
     * Genuinely rowless startup candidates are owned separately by the
     * cleanup-tombstone sweep and never enter through a synthetic generation.
     * A redelivery of the removal this node completed (same operation, row
     * absent, nothing tracked) is that completion: no cleanup work runs.
     * @param {string} replicaId
     * @param {string} partitionId
     * @param {string} operationId - The delivering REMOVE operation.
     * @return {Promise<boolean>} True when stale cleanup work ran.
     * @private
     */
    async reconcileRemovedReplicaCleanup(replicaId, partitionId, operationId) {
      if (hasActiveReplicaRemoval(this, replicaId)) {
        throw removalRowDeleteDeferred(replicaId);
      }
      return runExclusiveReplicaRemoval(this, replicaId, async () => {
        const trackedService = this.getTrackedService(replicaId);
        const lifecycleSnapshot = this.buildReplicaRemovalLifecycleSnapshot(replicaId);
        const trackedStatus = lifecycleSnapshot.trackedStatus;
        const authority = await this.replicaStateMachine
          .bindAuthoritativeRemovalAuthority(replicaId, {partitionId, nodeId: this.nodeId});
        if (isRecordedReplicaRemovalCompletion(this,
          {replicaId, operationId, authority})) return false;
        if (authority?.kind !== ReplicaStatus.REMOVING ||
            trackedStatus && ![ReplicaStatus.REMOVING, ReplicaStatus.REMOVED].includes(
              trackedStatus)) {
          throw retryableRemovalDebtError(REPLICA_REMOVAL_COMPLETION_DEFERRED,
            `Replica removal lacks exact durable authority for ${replicaId}`);
        }
        const removingAuthority = await settleCanonicalLeaderClearOrThrow(
          this, replicaId, partitionId);
        await runRemovalEffectsOrThrow(this, replicaId, removingAuthority, async (guard) => {
          const cleanupAuthority = await takeoverRemovingRowForCleanupOrThrow(
            this, replicaId, removingAuthority, guard,
            REPLICA_REMOVE_EXECUTION_REASON.DURABLE_REMOVE_CLEANUP_COMPLETE);
          try {
            await completeCleanupTombstoneOrThrow(
              this, replicaId, partitionId, trackedService, cleanupAuthority, guard);
          } catch (error) {
            this.enqueueOnlineRemovedReplicaCleanupDebt?.({
              replicaId, partitionId, service: trackedService, operationId,
              cleanupAuthority, removalAuthority: removingAuthority,
            });
            throw error;
          }
          return true;
        }, () => {
          this.localServices.delete(replicaId);
          recordReplicaRemovalCompletion(this,
            {replicaId, partitionId, operationId, service: null});
        }, {
          partitionId, nodeId: this.nodeId, serviceId: replicaId,
          reason: REPLICA_REMOVE_EXECUTION_REASON.DURABLE_REMOVE_CLEANUP_COMPLETE,
        });
        return true;
      });
    }
    /**
     * Async replica removal - reports progress via CDC.
     * @param {Object} request - Removal request.
     * @return {Promise<void>}
     * @private
     */
    async removeReplicaAsync(request) {
      const {operationId, replicaId} = request;
      const active = activeReplicaRemovalsOf(this);
      while (active.has(replicaId)) {
        await Promise.allSettled([active.get(replicaId)]);
      }
      return runExclusiveReplicaRemoval(this, replicaId, async () => {
        // request.groupRetirement: the verified group-retirement decision
        // (verifyRemoveGroupRetirement), or absent for an ordinary REMOVE.
        const service = this.getTrackedService(replicaId);
        const removalLifecycleSnapshot =
          this.buildReplicaRemovalLifecycleSnapshot(replicaId);
        const execution = {
          cleanupError: null,
          retiringRowDurable: removalLifecycleSnapshot.retiringRowDurable === true,
          serviceRowRemoved: false,
        };
        try {
          const completed = await performReplicaRemoval(
            this, request, service, removalLifecycleSnapshot, execution);
          if (!completed) return;
          reportReplicaRemovalSuccess(this, request, execution.cleanupError);
        } catch (error) {
          if (this.shuttingDown) {
            if (operationId) this.inProgressOperations.delete(operationId);
            return;
          }
          await handleReplicaRemovalFailure(this, request, service, execution, error);
          throw error;
        }
      });
    }
  }
  for (const methodName of Object.getOwnPropertyNames(
    ReplicaHandlerRemoveExecutionMethods.prototype)) {
    if (methodName === LOCAL_STR_CONSTRUCTOR) {
      continue;
    }
    Object.defineProperty(ReplicaHandler.prototype, methodName,
      Object.getOwnPropertyDescriptor(
        ReplicaHandlerRemoveExecutionMethods.prototype, methodName));
  }
}

export {assignReplicaHandlerRemoveExecutionMethods};
