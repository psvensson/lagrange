import {CDC_OPERATION} from '../constants/index.js';
import {TABLES} from '../constants/tables.js';
import {
  isIncompleteOperationRowStep,
} from './replica-operation-step-policy.js';
import {REBALANCE_PLANNING_GATE} from './rebalancer-planning-gate-constants.js';
import {UNIFIED_REBALANCER_SHARED} from './unified-rebalancer-shared.js';

const {
  CRITICAL_SYSTEM_TOPOLOGY_SETTLING_BLOCKER_REASON,
  RECONCILE_REASON,
} = UNIFIED_REBALANCER_SHARED;

// The rows whose change can end a local mutation-readiness or topology-settling
// deferral: the publication row carries the durable spread summary and the ack
// state, and replica_operations carries the open-operation evidence the
// priority recovery and topology-settling gates read. Any other table cannot
// flip the published-convergence answer, so it never pays a readiness
// evaluation.
const LOCAL_MUTATION_READINESS_WAKE_TABLES = Object.freeze(new Set([
  TABLES.CONTROL_PLANE_PUBLICATIONS,
  TABLES.REPLICA_OPERATIONS,
]));

function isLocalMutationReadinessWakeArmed(rebalancer) {
  return Boolean(
    rebalancer?.localMutationReadinessWakeListener ||
      rebalancer?.localMutationReadinessPlanningUnsubscribe,
  );
}

function bumpLocalMutationReadinessWakeEpoch(rebalancer) {
  const currentEpoch = Number.isInteger(
    rebalancer.localMutationReadinessWakeEpoch,
  ) ?
    rebalancer.localMutationReadinessWakeEpoch :
    0;
  const nextEpoch = currentEpoch + 1;
  rebalancer.localMutationReadinessWakeEpoch = nextEpoch;
  return nextEpoch;
}

function invalidateClearedWakeCadenceExemption(
  rebalancer,
  {bumpEpoch = false, resetCooldown = false} = {},
) {
  if (!rebalancer || typeof rebalancer !== 'object') {
    return;
  }
  if (bumpEpoch) {
    bumpLocalMutationReadinessWakeEpoch(rebalancer);
  }
  rebalancer.pendingClearedWakeCadenceToken = null;
  if (resetCooldown) {
    rebalancer.lastClearedWakeCadenceBypassAtMs = null;
  }
}

function hasClearedWakeReconcileReason(reasons) {
  if (Array.isArray(reasons)) {
    return reasons.includes(RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE);
  }
  if (reasons instanceof Set) {
    return reasons.has(RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE);
  }
  return false;
}

function hasPendingReconcileWorkForOwner(rebalancer) {
  const queue = rebalancer?.rebalanceCheckQueue;
  if (!queue || queue.stopped === true) {
    return false;
  }
  const ownerKey = rebalancer.entityId;
  return Boolean(
    queue.pending?.has?.(ownerKey) ||
      queue.retryWorkItems?.has?.(ownerKey),
  );
}

function isPendingWakeTokenValid(rebalancer, pendingToken) {
  return (
    Number.isInteger(pendingToken) &&
    pendingToken > 0 &&
    pendingToken === rebalancer.localMutationReadinessWakeEpoch &&
    !isLocalMutationReadinessWakeArmed(rebalancer)
  );
}

function clampLastCheckOnRollback(rebalancer, nowMs) {
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(rebalancer.lastCheckAtMs) ||
    rebalancer.lastCheckAtMs === 0 ||
    nowMs >= rebalancer.lastCheckAtMs
  ) {
    return false;
  }
  // Preserve 0 strictly as the unthrottled sentinel used by
  // RuntimeServiceRebalancerOwner._wakeRebalancer.
  rebalancer.lastCheckAtMs = nowMs !== 0 ? nowMs : -1;
  return true;
}

function clampLastBypassOnRollback(rebalancer, nowMs) {
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(rebalancer.lastClearedWakeCadenceBypassAtMs) ||
    nowMs >= rebalancer.lastClearedWakeCadenceBypassAtMs
  ) {
    return false;
  }
  rebalancer.lastClearedWakeCadenceBypassAtMs = nowMs;
  return true;
}

function isClearedWakeBypassInCooldown(rebalancer, nowMs, minIntervalMs) {
  const lastBypassAtMs = rebalancer.lastClearedWakeCadenceBypassAtMs;
  if (!Number.isFinite(lastBypassAtMs)) {
    return false;
  }
  if (!Number.isFinite(nowMs) || !Number.isFinite(minIntervalMs)) {
    return false;
  }
  if (nowMs < lastBypassAtMs) {
    rebalancer.lastClearedWakeCadenceBypassAtMs = nowMs;
    return true;
  }
  return nowMs - lastBypassAtMs < minIntervalMs;
}

// One-shot cadence exemption for a single legitimately cleared deferral wake.
// Consumes the epoch-bound token only when the check carries the cleared-wake
// reason, the wake remains disarmed at the exact same epoch, and no prior
// cleared-wake bypass already ran within the active minInterval window.
// Cooldown is strictly time-bounded (reset only on forward expiry or tenure
// lifecycle reset) rather than move-result-driven, because coordinator
// createOperation reuse/replay paths return the same SCHEDULED shape.
function consumeClearedWakeCadenceExemption(
  rebalancer,
  {minIntervalMs, nowMs, reasons} = {},
) {
  if (!rebalancer || !hasClearedWakeReconcileReason(reasons)) {
    return false;
  }
  const pendingToken = rebalancer.pendingClearedWakeCadenceToken;
  rebalancer.pendingClearedWakeCadenceToken = null;
  if (!isPendingWakeTokenValid(rebalancer, pendingToken)) {
    return false;
  }
  if (isClearedWakeBypassInCooldown(rebalancer, nowMs, minIntervalMs)) {
    return false;
  }
  rebalancer.lastClearedWakeCadenceBypassAtMs = nowMs;
  return true;
}

function resolveClearedWakeAwareCadenceDelayMs(
  rebalancer,
  {minIntervalMs, nowMs, reasons} = {},
) {
  const checkRolledBack = clampLastCheckOnRollback(rebalancer, nowMs);
  const bypassRolledBack = clampLastBypassOnRollback(rebalancer, nowMs);
  if (checkRolledBack) {
    invalidateClearedWakeCadenceExemption(rebalancer);
    return minIntervalMs;
  }
  if (
    !rebalancer.lastCheckAtMs ||
    nowMs - rebalancer.lastCheckAtMs >= minIntervalMs
  ) {
    return 0;
  }
  if (bypassRolledBack) {
    invalidateClearedWakeCadenceExemption(rebalancer);
    return minIntervalMs - (nowMs - rebalancer.lastCheckAtMs);
  }
  if (
    consumeClearedWakeCadenceExemption(rebalancer, {
      minIntervalMs,
      nowMs,
      reasons,
    })
  ) {
    return 0;
  }
  return minIntervalMs - (nowMs - rebalancer.lastCheckAtMs);
}

function hasDeferredOperationId(deferredBlocker, operationId) {
  if (typeof operationId !== 'string' || operationId.length === 0) {
    return false;
  }
  const details = deferredBlocker?.inFlightReplicaOperationDetails;
  if (!Array.isArray(details)) {
    return false;
  }
  return details.some((detail) => detail?.operationId === operationId);
}

function doesReplicaOperationChangeClearEntityInFlight(
  rebalancer,
  deferredBlocker,
  operation,
  row,
) {
  if (!row || typeof row !== 'object') {
    return true;
  }
  const matchesEntity =
    row.entity_id === rebalancer.entityId ||
    row.partition_id === rebalancer.entityId ||
    hasDeferredOperationId(deferredBlocker, row.operation_id);
  if (!matchesEntity) {
    return false;
  }
  if (operation === CDC_OPERATION.DELETE) {
    return true;
  }
  return !isIncompleteOperationRowStep(row.type, row.workflow_step);
}

function isTopologySettlingStillBlockedForWake(rebalancer, deferredBlocker) {
  const syncBlocker = rebalancer.getCriticalSystemTopologySettlingBlocker();
  if (syncBlocker) {
    return rebalancer
      .buildTopologySettlingPlanningGateSnapshot(syncBlocker)
      .shouldDefer === true;
  }
  if (
    deferredBlocker?.reason ===
    CRITICAL_SYSTEM_TOPOLOGY_SETTLING_BLOCKER_REASON
      .TOPOLOGY_OPERATIONS_IN_FLIGHT
  ) {
    const stillDeferredByPolicy = rebalancer
      .buildTopologySettlingPlanningGateSnapshot(deferredBlocker)
      .shouldDefer === true;
    if (!stillDeferredByPolicy) {
      return false;
    }
    return rebalancer.localMutationReadinessWakeEntityOpCompleted !== true;
  }
  return false;
}

function attachLocalMutationReadinessCacheListener(
  rebalancer,
  scheduleWakeEvaluation,
) {
  const cache = rebalancer.systemTableCache;
  if (!cache || typeof cache.onCacheChange !== 'function') {
    return false;
  }
  const listener = (tableName, operation, row) => {
    if (!LOCAL_MUTATION_READINESS_WAKE_TABLES.has(tableName)) {
      return;
    }
    if (
      tableName === TABLES.REPLICA_OPERATIONS &&
      doesReplicaOperationChangeClearEntityInFlight(
        rebalancer,
        rebalancer.localMutationReadinessWakeGates?.get(
          REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING,
        ),
        operation,
        row,
      )
    ) {
      rebalancer.localMutationReadinessWakeEntityOpCompleted = true;
    }
    scheduleWakeEvaluation();
  };
  rebalancer.localMutationReadinessWakeListener = listener;
  cache.onCacheChange(listener);
  return true;
}

function attachLocalMutationReadinessPlanningListener(
  rebalancer,
  scheduleWakeEvaluation,
) {
  const readinessService = rebalancer.controlPlaneReadinessService;
  if (
    !readinessService ||
    typeof readinessService.subscribeReadinessPlanningSnapshots !== 'function'
  ) {
    return false;
  }
  rebalancer.localMutationReadinessPlanningUnsubscribe =
    readinessService.subscribeReadinessPlanningSnapshots((snapshot) => {
      if (!snapshot?.nodeId || snapshot.nodeId === rebalancer.nodeId) {
        scheduleWakeEvaluation();
      }
    });
  return true;
}

/**
 * Event wake for a rebalancer deferred on local mutation readiness (owner
 * rule: no early unblock may be ended only by a timer). While deferred, the
 * entity listens to the system-table cache through the same seam the
 * priority-recovery visibility listener uses; the first relevant change that
 * leaves no local mutation-readiness blocker resets the backed-off interval
 * and enqueues one check through the owner reconcile queue. The scheduled
 * timer stays armed as the fallback. Evaluations coalesce to one per event
 * burst.
 */
const REBALANCER_LOCAL_MUTATION_READINESS_WAKE_METHODS = {
  // Arms the wake while the named gate defers and disarms it only once every
  // tracked deferring gate has cleared; returns whether this gate defers.
  syncLocalMutationReadinessWake(
    shouldDefer,
    {
      blocker = null,
      gate = REBALANCE_PLANNING_GATE.LOCAL_MUTATION_READINESS,
    } = {},
  ) {
    if (shouldDefer === true) {
      invalidateClearedWakeCadenceExemption(this, {bumpEpoch: true});
      if (!(this.localMutationReadinessWakeGates instanceof Map)) {
        this.localMutationReadinessWakeGates = new Map();
      }
      this.localMutationReadinessWakeGates.set(gate, blocker);
      if (gate === REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING) {
        this.localMutationReadinessWakeEntityOpCompleted = false;
      }
      this.armLocalMutationReadinessWake();
      return true;
    }
    if (this.localMutationReadinessWakeGates instanceof Map) {
      this.localMutationReadinessWakeGates.delete(gate);
      if (this.localMutationReadinessWakeGates.size > 0) {
        return false;
      }
    }
    this.disarmLocalMutationReadinessWake();
    return false;
  },

  armLocalMutationReadinessWake() {
    invalidateClearedWakeCadenceExemption(this, {bumpEpoch: true});
    if (isLocalMutationReadinessWakeArmed(this)) {
      return true;
    }
    const scheduleWakeEvaluation = () => {
      if (this.localMutationReadinessWakeCheckPending === true) {
        return;
      }
      this.localMutationReadinessWakeCheckPending = true;
      queueMicrotask(() => {
        this.localMutationReadinessWakeCheckPending = false;
        this.resolveLocalMutationReadinessWake();
      });
    };
    const armedCache = attachLocalMutationReadinessCacheListener(
      this,
      scheduleWakeEvaluation,
    );
    const armedPlanning = attachLocalMutationReadinessPlanningListener(
      this,
      scheduleWakeEvaluation,
    );
    return armedCache || armedPlanning;
  },

  disarmLocalMutationReadinessWake() {
    const listener = this.localMutationReadinessWakeListener;
    this.localMutationReadinessWakeListener = null;
    const cache = this.systemTableCache;
    if (listener && cache && typeof cache.offCacheChange === 'function') {
      cache.offCacheChange(listener);
    }
    const unsubscribe = this.localMutationReadinessPlanningUnsubscribe;
    this.localMutationReadinessPlanningUnsubscribe = null;
    if (typeof unsubscribe === 'function') {
      unsubscribe();
    }
    this.localMutationReadinessWakeGates = null;
    this.localMutationReadinessWakeEntityOpCompleted = false;
    invalidateClearedWakeCadenceExemption(this, {bumpEpoch: true});
  },

  resetLocalMutationReadinessWakeCadenceState() {
    invalidateClearedWakeCadenceExemption(this, {
      bumpEpoch: true,
      resetCooldown: true,
    });
  },

  resolveLocalMutationReadinessWake() {
    if (!isLocalMutationReadinessWakeArmed(this)) {
      return false;
    }
    if (!this.isLeader || this.isShuttingDown) {
      this.disarmLocalMutationReadinessWake();
      return false;
    }
    if (this.getLocalControlPlaneMutationReadinessBlocker()) {
      return false;
    }
    if (
      this.localMutationReadinessWakeGates instanceof Map &&
      this.localMutationReadinessWakeGates.has(
        REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING,
      ) &&
      isTopologySettlingStillBlockedForWake(
        this,
        this.localMutationReadinessWakeGates.get(
          REBALANCE_PLANNING_GATE.TOPOLOGY_SETTLING,
        ),
      )
    ) {
      return false;
    }
    this.disarmLocalMutationReadinessWake();
    this.currentInterval = this.periodicCheckIntervalMs;
    this.pendingClearedWakeCadenceToken = this.localMutationReadinessWakeEpoch;
    const enqueued = this.enqueueRebalanceCheck(
      RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE,
    );
    if (!enqueued && !hasPendingReconcileWorkForOwner(this)) {
      this.pendingClearedWakeCadenceToken = null;
    }
    return enqueued;
  },
};

export {
  REBALANCER_LOCAL_MUTATION_READINESS_WAKE_METHODS,
  invalidateClearedWakeCadenceExemption,
  isLocalMutationReadinessWakeArmed,
  resolveClearedWakeAwareCadenceDelayMs,
};
