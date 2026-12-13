import {REPLICA_DISPATCH_SERVICE_SHARED} from './replica-dispatch-service-shared.js';
import {
  ReplicaDispatchReplayHealthReadiness,
} from './replica-dispatch-replay-health-readiness.js';
import {
  extractOperationDispatchProgressContext,
  mergeOperationDispatchReconcileContext,
  updateExistingOperationDispatchDeferredRetry,
} from './replica-dispatch-operation-queue-context.js';
import {
  scheduleRemoteDispatchWakeupVerification,
} from './replica-dispatch-retained-verification.js';
import {
  isReplaceSourceRemovalReplayPhase,
} from '../rebalancer/replica-operation-step-policy.js';
import {STATE_ABSENT, readStateField} from '../utils/state-field-read.js';

const {
  DISPATCH_DEFAULT,
  DISPATCH_LOG_MSG,
  NODE_STATE_UPDATE_RETRY_POLICY,
  RECONCILE_REASON,
  REPLICA_DISPATCH_SERVICE_LITERAL,
  REPLICA_OPERATION_DISPATCH_TIMEOUT_MS,
  getControlPlaneRetryAfterMs,
  isRetryableControlPlaneError,
} = REPLICA_DISPATCH_SERVICE_SHARED;

const OPERATION_DISPATCH_DEFERRED_BACKOFF_MULTIPLIER = 2;
const OPERATION_DISPATCH_DEFERRED_BACKOFF_MAX_MS = 5000;
const OPERATION_DISPATCH_DEFERRED_LOG_INTERVAL_MS = 10000;

function normalizeNonEmptyNodeId(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readOperationWorkflowStep(row) {
  const workflowStep = readStateField(row.workflow_step);
  return workflowStep === STATE_ABSENT ? null : workflowStep;
}

function extractOperationDispatchPeerNodeIds(row = null) {
  if (!row || typeof row !== 'object') {
    return [];
  }
  const targetNodeId = normalizeNonEmptyNodeId(row.target_node_id);
  const sourceNodeId = normalizeNonEmptyNodeId(row.source_node_id);
  const workflowStep = readOperationWorkflowStep(row);
  if (isReplaceSourceRemovalReplayPhase(row.type, workflowStep, row.entity_type)) {
    const peers = [];
    if (sourceNodeId) {
      peers.push(sourceNodeId);
    }
    if (targetNodeId && targetNodeId !== sourceNodeId) {
      peers.push(targetNodeId);
    }
    return peers;
  }
  return targetNodeId ? [targetNodeId] : [];
}

function isWakeableDeferredRetryForPeer(deferredRetry, targetNodeId) {
  if (deferredRetry?.errorMessage ===
      REPLICA_DISPATCH_SERVICE_LITERAL.DIRECT_WAKEUP_VERIFICATION) {
    return false;
  }
  return extractOperationDispatchPeerNodeIds(deferredRetry?.row)
    .includes(targetNodeId);
}

function isBackoffStateForPeer(state, targetNodeId) {
  const peers = Array.isArray(state?.peerNodeIds) ? state.peerNodeIds : [];
  return state?.targetNodeId === targetNodeId || peers.includes(targetNodeId);
}

function readPreviousDeferralStreak(previous) {
  if (!previous) {
    return {
      consecutiveDeferrals: 0,
      targetNodeId: null,
      peerNodeIds: [],
      lastErrorMessage: null,
      lastInfoLogAtMs: -Infinity,
      suppressedLogCount: 0,
    };
  }
  const targetNodeId = previous.targetNodeId || null;
  const peerNodeIds = Array.isArray(previous.peerNodeIds) ?
    previous.peerNodeIds :
    (targetNodeId ? [targetNodeId] : []);
  return {
    consecutiveDeferrals: previous.consecutiveDeferrals || 0,
    targetNodeId,
    peerNodeIds,
    lastErrorMessage: previous.lastErrorMessage ?? null,
    lastInfoLogAtMs: previous.lastInfoLogAtMs ?? -Infinity,
    suppressedLogCount: previous.suppressedLogCount || 0,
  };
}

function buildNextDeferralStreakState(
  prior,
  peerNodeIds,
  errorMessage,
  nowMs,
) {
  const consecutiveDeferrals = prior.consecutiveDeferrals + 1;
  const shouldLogInfo =
    consecutiveDeferrals === 1 ||
    errorMessage !== prior.lastErrorMessage ||
    nowMs - prior.lastInfoLogAtMs >= OPERATION_DISPATCH_DEFERRED_LOG_INTERVAL_MS;
  const resolvedPeerNodeIds =
    Array.isArray(peerNodeIds) && peerNodeIds.length > 0 ?
      peerNodeIds :
      prior.peerNodeIds;
  const resolvedTargetNodeId = resolvedPeerNodeIds[0] ?? null;
  const state = shouldLogInfo ?
    {
      consecutiveDeferrals,
      targetNodeId: resolvedTargetNodeId,
      peerNodeIds: resolvedPeerNodeIds,
      lastErrorMessage: errorMessage,
      lastInfoLogAtMs: nowMs,
      suppressedLogCount: 0,
    } :
    {
      consecutiveDeferrals,
      targetNodeId: resolvedTargetNodeId,
      peerNodeIds: resolvedPeerNodeIds,
      lastErrorMessage: prior.lastErrorMessage,
      lastInfoLogAtMs: prior.lastInfoLogAtMs,
      suppressedLogCount: prior.suppressedLogCount + 1,
    };
  return {
    state,
    streak: {
      consecutiveDeferrals,
      targetNodeId: resolvedTargetNodeId,
      shouldLogInfo,
      suppressedCount: prior.suppressedLogCount,
    },
  };
}

function readCurrentDeferralStreakCount(service, operationId) {
  return service.operationDispatchDeferralBackoffByOperationId?.get(operationId)
    ?.consecutiveDeferrals || 1;
}

function deferExistingOperationDispatchRetry({
  service,
  operationId,
  errorLike,
  errorMessage,
  row,
  existing,
  deferredContext,
  refreshRowBeforeDispatch,
  visibilityOnly,
}) {
  const currentStreak = readCurrentDeferralStreakCount(service, operationId);
  const retryAfterMs = service.resolveOperationDispatchRetryAfterMs(
    errorLike,
    currentStreak,
  );
  const desiredAttemptAt = Date.now() + retryAfterMs;
  existing.visibilityOnly &&= visibilityOnly;
  return updateExistingOperationDispatchDeferredRetry({
    deferredContext,
    desiredAttemptAt,
    errorMessage,
    existing,
    operationId,
    refreshRowBeforeDispatch,
    retryAfterMs,
    row,
    service,
  });
}

function logOperationDispatchDeferred(
  service,
  operationId,
  streak,
  retryAfterMs,
  errorMessage,
) {
  const logPayload = {
    nodeId: service.nodeId,
    operationId,
    ...(streak.targetNodeId ? {targetNodeId: streak.targetNodeId} : {}),
    retryAfterMs,
    consecutiveDeferrals: streak.consecutiveDeferrals,
    ...(streak.suppressedCount > 0 ?
      {suppressedCount: streak.suppressedCount} :
      {}),
    error: errorMessage,
  };
  if (streak.shouldLogInfo) {
    service.logger.info(DISPATCH_LOG_MSG.OPERATION_DISPATCH_DEFERRED, logPayload);
  } else {
    service.logger.debug(DISPATCH_LOG_MSG.OPERATION_DISPATCH_DEFERRED, logPayload);
  }
}

function canDeferOperationDispatchRetry(operationId, errorLike) {
  return Boolean(operationId) && isRetryableControlPlaneError(errorLike);
}

// Whether a dispatch failure is only the replica operation's visibility lag.
function isVisibilityLagDispatchFailure(errorLike) {
  return errorLike?.code ===
    REPLICA_DISPATCH_SERVICE_LITERAL.REPLICA_OPERATION_VISIBILITY_LAG;
}

// Whether dispatch options or a deferred retry ask the next dispatch to read
// its row again first.
function requestsRowRefreshBeforeDispatch(source) {
  return source?.[
    REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH
  ] === true;
}

// The reconcile reason a deferred retry re-enters the dispatch queue with.
function deferredRetryReconcileReason(deferredRetry) {
  return deferredRetry.visibilityOnly ? RECONCILE_REASON.DISPATCH_VISIBILITY_RETRY :
    RECONCILE_REASON.RETRYABLE_OPERATION_DISPATCH;
}

class ReplicaDispatchRetryScheduling extends ReplicaDispatchReplayHealthReadiness {
  /**
   * Normalize operation-dispatch queue shard count to a safe positive integer.
   * One blocked operation reconcile must not head-of-line block unrelated
   * operation ids on the same node.
   *
   * @param {*} value - Candidate shard count.
   * @return {number}
   * @private
   */
  normalizeOperationDispatchQueueShardCount(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return DISPATCH_DEFAULT.OPERATION_DISPATCH_QUEUE_SHARD_COUNT;
    }
    return Math.max(1, Math.floor(numeric));
  }

  /**
   * Normalize one retry-after default for deferred node-state retries.
   * @param {*} value
   * @return {number}
   * @private
   */
  normalizeNodeStateUpdateRetryAfterMs(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return DISPATCH_DEFAULT.NODE_STATE_UPDATE_RETRY_AFTER_MS;
    }
    return Math.max(1, Math.floor(numeric));
  }

  /**
   * Normalize one retry-after default for deferred replica dispatch retries.
   * @param {*} value
   * @return {number}
   * @private
   */
  normalizeOperationDispatchRetryAfterMs(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return DISPATCH_DEFAULT.OPERATION_DISPATCH_RETRY_AFTER_MS;
    }
    return Math.max(1, Math.floor(numeric));
  }

  /**
   * Normalize the maximum number of concurrently in-flight priority
   * control-plane dispatches this node will admit before shedding/deferring
   * further priority dispatches to bound the recovery retry fan-out.
   * @param {*} value
   * @return {number}
   * @private
   */
  normalizePriorityControlPlaneDispatchMaxInFlight(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return DISPATCH_DEFAULT.PRIORITY_CONTROL_PLANE_DISPATCH_MAX_IN_FLIGHT;
    }
    return Math.max(1, Math.floor(numeric));
  }

  /**
   * Normalize the bounded transport deadline for remote dispatch wake-ups.
   * @param {*} value
   * @return {number}
   * @private
   */
  normalizeReplicaOperationDispatchTimeoutMs(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return REPLICA_OPERATION_DISPATCH_TIMEOUT_MS;
    }
    return Math.max(1, Math.floor(numeric));
  }

  /**
   * Publish dispatch-service retry slots to the workflow owner so priority
   * recovery can report them as bounded rebalancer handoff progress.
   * @param {string} operationId
   * @param {Object|null} deferredRetry
   * @param {number|null} [retryAfterMs=null]
   * @return {boolean}
   * @private
   */
  recordWorkflowOwnerOperationDispatchDeferredRetry(
    operationId,
    deferredRetry,
    retryAfterMs = null,
  ) {
    const workflowOwner = this.rebalanceCoordinator?.workflowOwner;
    if (
      !workflowOwner ||
      typeof workflowOwner.recordOperationDispatchDeferredRetry !==
        'function'
    ) {
      return false;
    }
    const now = Date.now();
    const nextAttemptAt = Number(deferredRetry?.nextAttemptAt);
    const resolvedRetryAfterMs =
      Number.isFinite(retryAfterMs) && retryAfterMs > 0 ?
        Math.floor(retryAfterMs) :
        (Number.isFinite(nextAttemptAt) && nextAttemptAt > now ?
          Math.max(1, Math.floor(nextAttemptAt - now)) :
          0);
    return workflowOwner.recordOperationDispatchDeferredRetry(
      operationId,
      Object.freeze({
        nextAttemptAt,
        retryAfterMs: resolvedRetryAfterMs,
        errorMessage: deferredRetry?.errorMessage || null,
      }),
      now,
    );
  }

  /**
   * @param {string} operationId
   * @private
   */
  clearWorkflowOwnerOperationDispatchDeferredRetry(operationId) {
    const workflowOwner = this.rebalanceCoordinator?.workflowOwner;
    if (
      workflowOwner &&
      typeof workflowOwner.clearOperationDispatchDeferredRetry ===
        'function'
    ) {
      workflowOwner.clearOperationDispatchDeferredRetry(operationId);
    }
  }

  /**
   * @param {*} errorLike
   * @param {number} [consecutiveDeferrals=1]
   * @return {number}
   * @private
   */
  resolveOperationDispatchRetryAfterMs(errorLike, consecutiveDeferrals = 1) {
    const explicitRetryAfterMs = getControlPlaneRetryAfterMs(errorLike);
    const baseDelayMs =
      Number.isFinite(explicitRetryAfterMs) && explicitRetryAfterMs > 0 ?
        Math.max(1, Math.floor(explicitRetryAfterMs)) :
        this.operationDispatchRetryAfterMs;
    const step = Math.max(0, Math.floor(consecutiveDeferrals) - 1);
    if (step === 0) {
      return baseDelayMs;
    }
    const maxDelayMs = Math.max(
      baseDelayMs,
      OPERATION_DISPATCH_DEFERRED_BACKOFF_MAX_MS,
    );
    return Math.min(
      maxDelayMs,
      baseDelayMs * Math.pow(
        OPERATION_DISPATCH_DEFERRED_BACKOFF_MULTIPLIER,
        step,
      ),
    );
  }

  recordOperationDispatchDeferralStreak(operationId, row, errorMessage) {
    if (!this.operationDispatchDeferralBackoffByOperationId) {
      this.operationDispatchDeferralBackoffByOperationId = new Map();
    }
    const prior = readPreviousDeferralStreak(
      this.operationDispatchDeferralBackoffByOperationId.get(operationId),
    );
    const {state, streak} = buildNextDeferralStreakState(
      prior,
      extractOperationDispatchPeerNodeIds(row),
      errorMessage,
      Date.now(),
    );
    this.operationDispatchDeferralBackoffByOperationId.set(operationId, state);
    return streak;
  }

  resetOperationDispatchDeferralBackoff(operationId) {
    if (!operationId || !this.operationDispatchDeferralBackoffByOperationId) {
      return;
    }
    this.operationDispatchDeferralBackoffByOperationId.delete(operationId);
  }

  collectMatchingDeferredOperationsForPeer(targetNodeId) {
    const matchingOperationIds = new Set();
    if (this.operationDispatchDeferralBackoffByOperationId) {
      for (const [operationId, state] of
        this.operationDispatchDeferralBackoffByOperationId.entries()) {
        if (isBackoffStateForPeer(state, targetNodeId)) {
          matchingOperationIds.add(operationId);
        }
      }
    }
    if (this.operationDispatchDeferredRetries) {
      for (const [operationId, deferredRetry] of
        this.operationDispatchDeferredRetries.entries()) {
        if (isWakeableDeferredRetryForPeer(deferredRetry, targetNodeId)) {
          matchingOperationIds.add(operationId);
        }
      }
    }
    return matchingOperationIds;
  }

  resetOperationDispatchDeferralBackoffForTargetNode(targetNodeId) {
    if (!targetNodeId) {
      return;
    }
    const matchingOperationIds =
      this.collectMatchingDeferredOperationsForPeer(targetNodeId);
    for (const operationId of matchingOperationIds) {
      this.operationDispatchDeferralBackoffByOperationId?.delete(operationId);
      this.fireDeferredOperationDispatchRetry(operationId, 0, {
        cancelTimer: true,
      });
    }
  }

  /**
   * Defer one retryable operation-dispatch failure onto the existing owner queue.
   * @param {string} operationId
   * @param {*} errorLike
   * @param {Object|null} [row=null]
   * @param {Object} [options={}]
   * @return {boolean}
   * @private
   */
  deferOperationDispatchRetry(operationId, errorLike, row = null, options = {}) {
    if (!canDeferOperationDispatchRetry(operationId, errorLike)) {
      return false;
    }
    const errorMessage = errorLike?.message || errorLike?.error || null;
    const refreshRowBeforeDispatch = requestsRowRefreshBeforeDispatch(options);
    const existing = this.operationDispatchDeferredRetries.get(operationId);
    const deferredContext = mergeOperationDispatchReconcileContext(
      existing?.context,
      extractOperationDispatchProgressContext(options),
    );
    const visibilityOnly = isVisibilityLagDispatchFailure(errorLike);
    if (existing) {
      return deferExistingOperationDispatchRetry({
        service: this,
        operationId,
        errorLike,
        errorMessage,
        row,
        existing,
        deferredContext,
        refreshRowBeforeDispatch,
        visibilityOnly,
      });
    }

    const streak = this.recordOperationDispatchDeferralStreak(
      operationId,
      row,
      errorMessage,
    );
    const retryAfterMs = this.resolveOperationDispatchRetryAfterMs(
      errorLike,
      streak.consecutiveDeferrals,
    );
    const desiredAttemptAt = Date.now() + retryAfterMs;
    const deferredRetry = {
      visibilityOnly,
      context: deferredContext,
      errorMessage,
      nextAttemptAt: desiredAttemptAt,
      row: row ? this.cloneDeferredOperationDispatchRow(row) : null,
      [REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH]:
        refreshRowBeforeDispatch,
      timeoutHandle: this.armDeferredOperationDispatchRetry(
        operationId,
        retryAfterMs,
      ),
    };
    this.operationDispatchDeferredRetries.set(operationId, deferredRetry);
    logOperationDispatchDeferred(
      this,
      operationId,
      streak,
      retryAfterMs,
      errorMessage,
    );
    this.recordWorkflowOwnerOperationDispatchDeferredRetry(
      operationId,
      deferredRetry,
      retryAfterMs,
    );
    return true;
  }

  /**
   * @param {string} operationId
   * @param {number} delayMs
   * @return {*}
   * @private
   */
  armDeferredOperationDispatchRetry(operationId, delayMs) {
    return this.armDeferredOperationDispatchRetryWithOptions(
      operationId,
      delayMs,
    );
  }

  buildDeferredRetryReconcileContext(deferredRetry, options) {
    const row = deferredRetry.row ?
      this.cloneDeferredOperationDispatchRow(deferredRetry.row) :
      null;
    const context = mergeOperationDispatchReconcileContext(
      deferredRetry.context,
      row ? {row} : null,
    ) || {};
    // Provenance marker: this reconcile pass consumed a retained deferred
    // slot. The lost-wake admission in reconcileOperationDispatch is gated
    // on it so unmarked enqueues never gain replay semantics (sealed by the
    // ordinary-CREATING-rows-stay-outside-replay contract).
    context[
      REPLICA_DISPATCH_SERVICE_LITERAL.DEFERRED_RETRY_PROVENANCE
    ] = true;
    if (
      requestsRowRefreshBeforeDispatch(options) ||
      requestsRowRefreshBeforeDispatch(deferredRetry)
    ) {
      context[
        REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH
      ] = true;
    }
    return context;
  }

  fireDeferredOperationDispatchRetry(operationId, delayMs = 0, options = {}) {
    const deferredRetry =
      this.operationDispatchDeferredRetries.get(operationId);
    if (!deferredRetry) {
      return false;
    }
    if (options?.cancelTimer === true && deferredRetry.timeoutHandle) {
      this.clearTimeoutFn(deferredRetry.timeoutHandle);
    }
    this.operationDispatchDeferredRetries.delete(operationId);
    this.clearWorkflowOwnerOperationDispatchDeferredRetry(operationId);
    const context = this.buildDeferredRetryReconcileContext(
      deferredRetry,
      options,
    );
    this.operationDispatchQueue.enqueue(
      operationId,
      deferredRetryReconcileReason(deferredRetry),
      context,
    );
    this.logger.debug(DISPATCH_LOG_MSG.OPERATION_DISPATCH_DEFERRED_RETRY, {
      nodeId: this.nodeId,
      operationId,
      retryAfterMs: delayMs,
    });
    return true;
  }

  /**
   * @param {string} operationId
   * @param {number} delayMs
   * @param {Object} [options={}]
   * @return {*}
   * @private
   */
  armDeferredOperationDispatchRetryWithOptions(
    operationId,
    delayMs,
    options = {},
  ) {
    return this.setTimeoutFn(() => {
      this.fireDeferredOperationDispatchRetry(operationId, delayMs, options);
    }, delayMs);
  }

  /**
   * ACK on the remote direct-dispatch ingress means the target accepted a
   * queue item, not that the durable operation left PENDING. Keep a short
   * source-side verification wake active until a later row read proves the
   * operation is no longer dispatch-replayable.
   *
   * @param {string} operationId
   * @param {Object|null} row
   * @return {boolean}
   * @private
   */
  scheduleRemoteDispatchWakeupVerification(operationId, row = null) {
    return scheduleRemoteDispatchWakeupVerification(this, operationId, row);
  }

  /**
   * Preserve one dispatchable replica_operations row across deferred retries so
   * direct wake-up payloads can survive until cache visibility converges.
   * @param {Object|null} row
   * @return {Object|null}
   * @private
   */
  cloneDeferredOperationDispatchRow(row) {
    if (!row || typeof row !== 'object') {
      return null;
    }
    return {
      ...row,
    };
  }

  /**
   * Refresh the retained row for an already-armed dispatch retry.
   * @param {string} operationId
   * @param {Object|null} row
   * @param {Object} [options={}]
   * @return {boolean}
   * @private
   */
  refreshDeferredOperationDispatchRetryRow(
    operationId,
    row = null,
    options = {},
  ) {
    const deferredRetry =
      this.operationDispatchDeferredRetries.get(operationId);
    if (!deferredRetry) {
      return false;
    }
    if (row) {
      deferredRetry.row = this.cloneDeferredOperationDispatchRow(row);
    }
    deferredRetry.context = mergeOperationDispatchReconcileContext(
      deferredRetry.context,
      extractOperationDispatchProgressContext(options),
    );
    if (
      options?.[
        REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH
      ] === true
    ) {
      deferredRetry[
        REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH
      ] = true;
    }
    this.recordWorkflowOwnerOperationDispatchDeferredRetry(
      operationId,
      deferredRetry,
    );
    return true;
  }

  /**
   * Coalesce duplicate remote wake-ups while the same operation is already
   * either in transport or waiting on its deferred retry/verification timer.
   * @param {string} operationId
   * @param {Object|null} row
   * @return {boolean}
   * @private
   */
  coalesceActiveDirectDispatchWakeup(operationId, row = null, validatedReplay = false) {
    if (!operationId) {
      return false;
    }
    if (
      this.refreshDeferredOperationDispatchRetryRow(
        operationId,
        row,
        {
          [REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH]:
            true,
        },
      )
    ) {
      return true;
    }
    const current = this.directDispatchWakeupsInFlight.get(operationId);
    if (!current) {
      return false;
    }
    if (row && row !== current.row) {
      this.directDispatchWakeupsInFlight.set(operationId, {
        row: this.cloneDeferredOperationDispatchRow(row), validatedReplay,
      });
    }
    return true;
  }

  /**
   * Mark one direct wake-up as occupying the operation's remote handoff lane.
   * @param {string} operationId
   * @param {Object|null} row
   * @return {void}
   * @private
   */
  markDirectDispatchWakeupInFlight(operationId, row = null, validatedReplay = false) {
    if (!operationId) {
      return;
    }
    this.directDispatchWakeupsInFlight.set(operationId,
      {row: this.cloneDeferredOperationDispatchRow(row), validatedReplay});
  }

  /**
   * Clear one in-flight direct wake-up and return the freshest retained row.
   * @param {string} operationId
   * @param {Object|null} fallbackRow
   * @return {Object|null}
   * @private
   */
  clearDirectDispatchWakeupInFlight(operationId, fallbackRow = null) {
    const retainedRow = this.directDispatchWakeupsInFlight.get(operationId)?.row;
    this.directDispatchWakeupsInFlight.delete(operationId);
    return retainedRow || this.cloneDeferredOperationDispatchRow(fallbackRow);
  }

  /**
   * @param {string} operationId
   * @param {Object} [options={}]
   * @return {void}
   * @private
   */
  clearDeferredOperationDispatchRetry(operationId, options = {}) {
    if (options?.preserveBackoffStreak !== true) {
      this.resetOperationDispatchDeferralBackoff(operationId);
    }
    const deferredRetry =
      this.operationDispatchDeferredRetries.get(operationId);
    if (!deferredRetry) {
      return;
    }
    if (deferredRetry.timeoutHandle) {
      this.clearTimeoutFn(deferredRetry.timeoutHandle);
    }
    this.operationDispatchDeferredRetries.delete(operationId);
    this.clearWorkflowOwnerOperationDispatchDeferredRetry(operationId);
  }

  computeNodeStateUpdateRetryDelayMs(
    baseRetryAfterMs,
    failureCount,
    maxRetryAfterMs,
  ) {
    let retryAfterMs = baseRetryAfterMs;
    let remainingBackoffSteps = Math.max(0, failureCount - 1);
    while (remainingBackoffSteps > 0 && retryAfterMs < maxRetryAfterMs) {
      retryAfterMs = Math.min(
        maxRetryAfterMs,
        retryAfterMs * NODE_STATE_UPDATE_RETRY_POLICY.BACKOFF_MULTIPLIER,
      );
      remainingBackoffSteps -= 1;
    }
    return retryAfterMs;
  }

  /**
   * Replace the deferred retry payload for one node without scheduling another
   * immediate write attempt.
   * @param {string} nodeId
   * @param {Object} payload
   * @return {boolean}
   * @private
   */
}

export {ReplicaDispatchRetryScheduling};
