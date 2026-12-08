import {CONTROL_PLANE_OPERATION_HANDOFF_MODE} from './control-plane-constants.js';
import {REPLICA_DISPATCH_SERVICE_SHARED} from './replica-dispatch-service-shared.js';
import {DISPATCH_PENDING_WORKFLOW_STEPS} from '../rebalancer/replica-operation-step-policy.js';
import {
  OPERATION_OWNER_TURN_POLICY,
} from '../rebalancer/operation-owner-turn-policy.js';
import {
  getWorkflowSteps,
  isTerminalReplicaOperationRecord,
  OperationType,
} from '../rebalancer/replica-status.js';
import {PLACEMENT_DISPATCH_HOLD} from '../rebalancer/replica-placement-owner-constants.js';
import {assertOperationUpdateSubject} from '../rebalancer/replica-operation-update-outcome.js';

const {
  COLUMN,
  ControlPlaneField,
  DISPATCH_LOG_MSG,
  RECONCILE_REASON,
  REPLICA_DISPATCH_SERVICE_LITERAL,
  SERVICE_STATUS,
  SYSTEM_TABLE_NAME,
  isCoordinatorOwnedOperationType,
  wasNodeRecordReadyWhenWritten,
} = REPLICA_DISPATCH_SERVICE_SHARED;

const ROUTINE_CREATE_REARM_WAKE_REASONS = Object.freeze(new Set([
  RECONCILE_REASON.DISPATCH_VISIBILITY_RETRY,
  RECONCILE_REASON.COORDINATOR_OPERATION_CREATED,
  RECONCILE_REASON.CDC_OPERATION_PENDING,
  RECONCILE_REASON.REPLICA_OPERATIONS_CACHE_PENDING,
  RECONCILE_REASON.NODE_READY_DISPATCH_RETRY,
  RECONCILE_REASON.MESSAGE_DISPATCH_REQUEST,
]));

function isRoutineCreateRearmWake(context, reasons) {
  if (!Array.isArray(reasons) || reasons.length === 0) return false;
  const handoff = context?.[ControlPlaneField.HANDOFF_MODE];
  if ((handoff != null && handoff !== CONTROL_PLANE_OPERATION_HANDOFF_MODE.INITIAL_DISPATCH) ||
      (context?.[REPLICA_DISPATCH_SERVICE_LITERAL.DEFERRED_RETRY_PROVENANCE] === true &&
       !reasons.includes(RECONCILE_REASON.DISPATCH_VISIBILITY_RETRY))) {
    return false;
  }
  return reasons.every((reason) => ROUTINE_CREATE_REARM_WAKE_REASONS.has(reason));
}

// The wake a reconcile pass hands its dispatch: its reasons and the handoff
// mode the enqueue named (null when none).
function dispatchWakeOf(context, reasons) {
  return {reasons, handoffMode: context?.[ControlPlaneField.HANDOFF_MODE] ?? null};
}

const READY_NODE_DISPATCH_RETRY_CONTEXT_FIELD = Object.freeze({
  FORCE_READY_WATERMARK: 'forceReadyWatermark',
  READINESS_PLANNING_SNAPSHOT_TOKEN_KEY:
    'readinessPlanningSnapshotTokenKey',
});

const REPLICA_OPERATION_IDENTITY_FIELDS = Object.freeze([
  'operation_id',
  'type',
  'partition_id',
  'entity_type',
  'entity_id',
  'replica_id',
  'source_node_id',
  'target_node_id',
]);

function hasMatchingReplicaOperationIdentity(left, right) {
  if (
    !left?.operation_id ||
    !right?.operation_id ||
    left.operation_id !== right.operation_id
  ) {
    return false;
  }
  return REPLICA_OPERATION_IDENTITY_FIELDS.every((field) => {
    const leftValue = left[field];
    const rightValue = right[field];
    return (
      leftValue === undefined ||
      leftValue === null ||
      rightValue === undefined ||
      rightValue === null ||
      leftValue === rightValue
    );
  });
}

function areCompatibleReplicaOperationRows(left, right) {
  return hasMatchingReplicaOperationIdentity(left, right);
}

function rowHasLedgerCopyIdleDispatchHold(row) {
  const history = row?.steps_history;
  if (typeof history === 'string') {
    return history.includes(PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE);
  }
  if (Array.isArray(history)) {
    return history.some(
      (entry) => entry?.dispatchHold === PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE,
    );
  }
  return false;
}

function isTimestampAheadOrSameMillisecondHoldRelease(candidate, current) {
  const candidateUpdatedAt = Number(candidate?.updated_at);
  const currentUpdatedAt = Number(current?.updated_at);
  if (
    Number.isFinite(candidateUpdatedAt) &&
    (!Number.isFinite(currentUpdatedAt) || candidateUpdatedAt > currentUpdatedAt)
  ) {
    return true;
  }
  return candidateUpdatedAt === currentUpdatedAt &&
    rowHasLedgerCopyIdleDispatchHold(current) &&
    !rowHasLedgerCopyIdleDispatchHold(candidate);
}

function isReplicaOperationRowAhead(candidate, current) {
  const workflowSteps = getWorkflowSteps(candidate?.type);
  const candidateRank = workflowSteps.indexOf(candidate?.workflow_step);
  const currentRank = workflowSteps.indexOf(current?.workflow_step);
  if (candidateRank < 0 || currentRank < 0) {
    return false;
  }
  if (candidateRank !== currentRank) {
    return candidateRank > currentRank;
  }
  return isTimestampAheadOrSameMillisecondHoldRelease(candidate, current);
}

function shouldPreferRuntimeTargetProgressRow(
  service,
  refreshedRow,
  contextRow,
  context,
) {
  return Boolean(
    refreshedRow &&
    contextRow &&
    !isTerminalReplicaOperationRecord(refreshedRow) &&
    service.isRuntimeTargetProgressWakeOperation(contextRow, context) &&
    areCompatibleReplicaOperationRows(refreshedRow, contextRow) &&
    isReplicaOperationRowAhead(contextRow, refreshedRow),
  );
}

function resetDeferralBackoffIfNotDeferred(service, operationId) {
  if (!service.operationDispatchDeferredRetries.has(operationId)) {
    service.resetOperationDispatchDeferralBackoff(operationId);
  }
}

function buildReplayOperationDispatchOptions(
  service,
  row,
  context,
  reasons,
  dispatchWake,
) {
  return {
    dispatchWake,
    cause: REPLICA_DISPATCH_SERVICE_LITERAL.REPLICA_OPERATION_DISPATCH,
    ...(service.isRuntimeTargetProgressWakeOperation(row, context) ?
      {ownerTurnPolicy: OPERATION_OWNER_TURN_POLICY.RETAIN} :
      {}),
    ...(isRoutineCreateRearmWake(context, reasons) ?
      {routineCreateRearmWake: true} :
      {}),
  };
}

function buildPendingOperationDispatchOptions(context, reasons, dispatchWake) {
  return {
    dispatchWake,
    routineCreateRearmWake: isRoutineCreateRearmWake(context, reasons),
    readyNodeId:
      typeof context?.readyNodeId === 'string' &&
      context.readyNodeId.length > 0 ?
        context.readyNodeId :
        null,
    readyNodeRow:
      context?.readyNodeRow && typeof context.readyNodeRow === 'object' ?
        context.readyNodeRow :
        null,
    [REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH]:
      context?.[
        REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH
      ] === true,
  };
}

/**
 * Reconcile-queue callbacks and cache-change handlers attached to the dispatch
 * service prototype. These run with the service instance as `this`, sharing the
 * same prototype chain as the operation-execution methods.
 */
const REPLICA_DISPATCH_RECONCILE_CALLBACK_METHODS = {
  /**
   * Retry pending dispatches for a ready node while deduping duplicate
   * triggers for the same heartbeat row.
   * @param {Object} options - Retry trigger details.
   * @param {string} options.nodeId - Target node ID.
   * @param {Object} [options.nodeRow] - Candidate nodes row.
   * @param {string} [options.source] - Trigger source for diagnostics.
   * @return {Promise<boolean>} True when retry path was executed.
   * @private
   */
  async retryPendingDispatchesForReadyNode(options = {}) {
    const nodeId = options.nodeId;
    const readyForDispatchRetry =
      typeof this.isNodeReadyForDispatchRetry === 'function' ?
        this.isNodeReadyForDispatchRetry(nodeId) :
        this.isNodeReady(nodeId);
    if (!nodeId || !readyForDispatchRetry) {
      this.clearNodeReadyRetryWatermark(nodeId);
      return false;
    }

    const nodeRow =
      options.nodeRow && typeof options.nodeRow === 'object' ?
        options.nodeRow :
        await this.getNodeRow(nodeId);
    if (
      nodeRow &&
      !wasNodeRecordReadyWhenWritten(nodeRow, {
        requireActiveStatus: true,
      })
    ) {
      return false;
    }

    if (
      options?.[
        READY_NODE_DISPATCH_RETRY_CONTEXT_FIELD.FORCE_READY_WATERMARK
      ] !== true &&
      !this.shouldRetryNodeReadyWatermark(nodeId, nodeRow)
    ) {
      this.logger.debug(DISPATCH_LOG_MSG.RETRY_READY_TRIGGER_SKIPPED, {
        nodeId,
        source: options.source || null,
        reason: REPLICA_DISPATCH_SERVICE_LITERAL.DUPLICATE_READY_TRIGGER,
      });
      return false;
    }

    await this.retryPendingDispatchesForNode(nodeId, {
      readyNodeRow: nodeRow,
    });
    return true;
  },

  /**
   * Resolve the row for one operation-dispatch reconcile. Verification retries
   * prefer a fresh owner-path row so acknowledged remote wake-ups stop once
   * durable progress is visible, while still retaining the original wake-up
   * row if control-plane visibility is temporarily unavailable.
   *
   * @param {string} operationId
   * @param {Object} [context]
   * @return {Promise<Object|null>}
   * @private
   */
  async resolveNonRefreshReconcileRow(operationId, contextRow) {
    if (
      contextRow &&
      !isTerminalReplicaOperationRecord(contextRow) &&
      typeof this.getReplicaOperationRow === 'function'
    ) {
      const refreshedRow = await this.getReplicaOperationRow(operationId);
      if (
        isTerminalReplicaOperationRecord(refreshedRow) ||
        (hasMatchingReplicaOperationIdentity(refreshedRow, contextRow) &&
          isReplicaOperationRowAhead(refreshedRow, contextRow))
      ) {
        return refreshedRow;
      }
    }
    return contextRow || await this.getReplicaOperationRow(operationId);
  },

  /**
   * Resolve the operation row for a dispatch attempt.
   * Prefer refreshed authoritative rows when available, so that newly visible
   * durable progress is visible, while still retaining the original wake-up
   * row if control-plane visibility is temporarily unavailable.
   *
   * @param {string} operationId
   * @param {Object} [context]
   * @return {Promise<Object|null>}
   * @private
   */
  async resolveOperationDispatchReconcileRow(operationId, context = {}) {
    const contextRow = context?.row || null;
    if (
      context?.[
        REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH
      ] !== true
    ) {
      return this.resolveNonRefreshReconcileRow(operationId, contextRow);
    }
    const refreshedRow = await this.getReplicaOperationRow(operationId);
    if (contextRow && refreshedRow &&
        (contextRow.type === OperationType.GROWTH_PROMOTE ||
          refreshedRow.type === OperationType.GROWTH_PROMOTE)) {
      assertOperationUpdateSubject(this.buildOperationFromRow(contextRow),
        this.buildOperationFromRow(refreshedRow));
    }
    if (shouldPreferRuntimeTargetProgressRow(
      this,
      refreshedRow,
      contextRow,
      context,
    )) {
      return contextRow;
    }
    return refreshedRow || contextRow;
  },

  /**
   * Reconcile callback for the operation dispatch queue.
   * Resolves the operation row and dispatches or executes it.
   * @param {string} operationId - The operation to reconcile.
   * @param {Object} [context] - Context from the enqueue call.
   * @private
   */
  async reconcileOperationDispatch(operationId, context, reasons = []) {
    if (!this.rebalanceCoordinator) {
      return;
    }

    const row = await this.resolveOperationDispatchReconcileRow(
      operationId,
      context,
    );

    if (!row || !row.operation_id) {
      this.clearDeferredOperationDispatchRetry(operationId);
      return;
    }
    if (!isCoordinatorOwnedOperationType(row.type)) {
      this.clearDeferredOperationDispatchRetry(operationId);
      return;
    }
    if (this.isBootstrapTopologyDispatchDeferred(row)) {
      this.clearDeferredOperationDispatchRetry(operationId);
      return;
    }

    const dispatchWake = dispatchWakeOf(context, reasons);
    try {
      if (this.shouldExecuteOperationFromDispatchReplay(row, context)) {
        this.clearDeferredOperationDispatchRetry(operationId, {
          preserveBackoffStreak: true,
        });
        const operation = this.buildOperationFromRow(row);
        if (
          typeof this.rebalanceCoordinator.dispatchOperation === 'function'
        ) {
          await this.rebalanceCoordinator.dispatchOperation(
            operation,
            buildReplayOperationDispatchOptions(
              this,
              row,
              context,
              reasons,
              dispatchWake,
            ),
          );
        } else {
          await this.rebalanceCoordinator.executeOperation(operation);
        }
        resetDeferralBackoffIfNotDeferred(this, operationId);
        return;
      }

      if (!DISPATCH_PENDING_WORKFLOW_STEPS.has(row.workflow_step)) {
        // Lost-wake admission: a non-pending runtime create-side row reaching
        // this branch means the target-executor-outcome handoff never arrived
        // (its retry budget can stop without reaching the source, and the
        // ready-node replay only fires on readiness transitions). Clearing the
        // last armed retry here would strand the row CREATING forever, so
        // route it through the SAME canonical target-progress owner lane the
        // delivered wake uses — it terminates only from exact-target ACTIVE
        // services proof, so a target that is not durably ACTIVE yet is
        // refused there, not here.
        const shouldRouteLostWake =
          context?.[
            REPLICA_DISPATCH_SERVICE_LITERAL.DEFERRED_RETRY_PROVENANCE
          ] === true &&
          this.isRuntimeTargetProgressWakeRow(row) &&
          typeof this.rebalanceCoordinator.dispatchOperation === 'function';
        this.clearDeferredOperationDispatchRetry(operationId, {
          preserveBackoffStreak: shouldRouteLostWake,
        });
        if (shouldRouteLostWake) {
          await this.rebalanceCoordinator.dispatchOperation(
            this.buildOperationFromRow(row),
            {
              dispatchWake,
              cause:
                REPLICA_DISPATCH_SERVICE_LITERAL.REPLICA_OPERATION_DISPATCH,
              ownerTurnPolicy: OPERATION_OWNER_TURN_POLICY.RETAIN,
            },
          );
          resetDeferralBackoffIfNotDeferred(this, operationId);
        }
        return;
      }

      await this.dispatchOperationRow(
        row,
        buildPendingOperationDispatchOptions(context, reasons, dispatchWake),
      );
    } catch (error) {
      if (
        this.deferOperationDispatchRetry(
          operationId,
          error,
          row,
          context,
        )
      ) {
        return;
      }
      throw error;
    }
  },

  /**
   * Reconcile callback for the node-ready retry queue.
   * Checks readiness and retries pending dispatches for the node.
   * @param {string} nodeId - The node to reconcile.
   * @param {Object} [context] - Context from the enqueue call.
   * @private
   */
  async reconcileNodeReadyRetry(nodeId, context) {
    const nodeRow = context?.nodeRow || null;
    await this.retryPendingDispatchesForReadyNode({
      nodeId,
      nodeRow,
      source: context?.source || null,
      [READY_NODE_DISPATCH_RETRY_CONTEXT_FIELD.FORCE_READY_WATERMARK]:
        context?.[
          READY_NODE_DISPATCH_RETRY_CONTEXT_FIELD.FORCE_READY_WATERMARK
        ] === true,
    });
    const readinessPlanningSnapshotTokenKey = context?.[
      READY_NODE_DISPATCH_RETRY_CONTEXT_FIELD
        .READINESS_PLANNING_SNAPSHOT_TOKEN_KEY
    ];
    if (typeof readinessPlanningSnapshotTokenKey === 'string') {
      this.readinessPlanningSnapshotTokenByOwnerKey.set(
        nodeId,
        readinessPlanningSnapshotTokenKey,
      );
      if (
        this.readinessPlanningSnapshotPendingTokenByOwnerKey.get(nodeId) ===
        readinessPlanningSnapshotTokenKey
      ) {
        this.readinessPlanningSnapshotPendingTokenByOwnerKey.delete(nodeId);
      }
    }
  },

  /**
   * Enqueue a local READY-node dispatch rediscovery trigger that bypasses the
   * heartbeat watermark. Publication updates can reveal or advance recovery
   * work without changing the node row itself.
   * @param {string} reason - Reconcile reason for the trigger.
   * @param {Object} [context] - Additional retry context.
   * @return {boolean} True when a retry was enqueued.
   * @private
   */
  enqueueLocalReadyNodeDispatchRetry(reason, context = {}) {
    const nodeId = this.nodeId;
    const readyForDispatchRetry =
      typeof this.isNodeReadyForDispatchRetry === 'function' ?
        this.isNodeReadyForDispatchRetry(nodeId) :
        this.isNodeReady(nodeId);
    if (!nodeId || !readyForDispatchRetry) {
      return false;
    }
    const retryContext =
      context && typeof context === 'object' ? context : {};
    this.nodeReadyRetryQueue.enqueue(
      nodeId,
      reason,
      {
        ...retryContext,
        source: reason,
        [READY_NODE_DISPATCH_RETRY_CONTEXT_FIELD.FORCE_READY_WATERMARK]: true,
      },
    );
    return true;
  },

  /**
   * Handle cache updates and retry dispatch when key rows become available.
   * @param {string} tableName - Updated table name.
   * @param {string|Object} operationOrRecord - Operation or updated row.
   * @param {Object} [recordInput] - Updated row.
   * @private
   */
  handleCacheNodeChange(tableName, operationOrRecord, recordInput) {
    const operation =
      typeof operationOrRecord === 'string' ? operationOrRecord : null;
    const record = recordInput || operationOrRecord;
    if (!record) {
      return;
    }

    if (tableName === SYSTEM_TABLE_NAME.CONTROL_PLANE_PUBLICATIONS) {
      this.scheduleLocalReadyNodeMembershipPublicationAdvance(
        RECONCILE_REASON.CONTROL_PLANE_PUBLICATION_CACHE_UPDATE,
        record,
      );
      return;
    }

    if (tableName === SYSTEM_TABLE_NAME.NODES) {
      const nodeId = this.getNodeIdFromRecord(record);
      if (!nodeId) {
        return;
      }
      if (
        wasNodeRecordReadyWhenWritten(record, {
          requireActiveStatus: true,
        })
      ) {
        this.scheduleReadyNodeMembershipPublicationAdvance(
          nodeId,
          record,
          RECONCILE_REASON.NODES_CACHE_READY,
        );
      }
      this.nodeReadyRetryQueue.enqueue(
        nodeId,
        RECONCILE_REASON.NODES_CACHE_READY,
        {nodeRow: record},
      );
      return;
    }

    if (tableName === SYSTEM_TABLE_NAME.REPLICA_OPERATIONS) {
      if (operation === REPLICA_DISPATCH_SERVICE_LITERAL.DELETE) {
        return;
      }
      this.replayReplicaOperationRow(record, {
        pendingReason: RECONCILE_REASON.REPLICA_OPERATIONS_CACHE_PENDING,
        replaceActiveReason:
          RECONCILE_REASON.REPLICA_OPERATIONS_CACHE_REPLACE_ACTIVE,
      });
      return;
    }

    if (tableName !== SYSTEM_TABLE_NAME.SERVICES) {
      return;
    }

    const nodeId = this.getNodeIdFromRecord(record);
    const status = record?.[COLUMN.STATUS];
    if (
      !nodeId ||
      status !== SERVICE_STATUS.ACTIVE
    ) {
      return;
    }

    this.nodeReadyRetryQueue.enqueue(
      nodeId,
      RECONCILE_REASON.SERVICES_CACHE_ACTIVE,
    );
  },
};

export {REPLICA_DISPATCH_RECONCILE_CALLBACK_METHODS};
