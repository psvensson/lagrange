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
    return this.enqueueRebalanceCheck(
      RECONCILE_REASON.LOCAL_MUTATION_READINESS_WAKE,
    );
  },
};

export {
  REBALANCER_LOCAL_MUTATION_READINESS_WAKE_METHODS,
  isLocalMutationReadinessWakeArmed,
};
