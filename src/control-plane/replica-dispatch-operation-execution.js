import {STATE_ABSENT, readStateField} from '../utils/state-field-read.js';
import {OPERATION_RECONCILE_OUTCOME} from '../rebalancer/operation-workflow-reconcile-outcome.js';
import {
  getWorkflowSteps,
  isTerminalReplicaOperationRecord, OperationType,
} from '../rebalancer/replica-operation-progress.js';
import {invalidOperationPersistenceOutcome} from
  '../rebalancer/replica-operation-update-outcome.js';
import {
  DISPATCH_PENDING_WORKFLOW_STEPS,
} from '../rebalancer/replica-operation-step-policy.js';
import {REPLICA_DISPATCH_SERVICE_SHARED} from './replica-dispatch-service-shared.js';
import {
  buildDispatchReadinessGateError,
  buildPriorityDispatchLaneExhaustedError,
  buildReplicaOperationVisibilityLagError,
  buildRetryableSkippedDispatchError,
  hasAuthoritativeReplicaOperationRowChanged,
  shouldRetrySkippedDispatchResult,
} from './replica-dispatch-service-dispatch-error-helpers.js';
import {
  ReplicaDispatchReplayReadiness,
} from './replica-dispatch-replay-readiness.js';
import {
  REPLICA_DISPATCH_RECONCILE_CALLBACK_METHODS,
} from './replica-dispatch-reconcile-callbacks.js';
import {
  STORAGE_RESERVATION_AUTHORITY_ERROR,
} from '../rebalancer/storage-reservation-authority.js';
import {
  STALE_DISPATCH_EPOCH_PREFIX,
} from '../rebalancer/operation-workflow-dispatch-epoch-gate.js';

const {
  ControlPlaneField,
  DISPATCH_EVENT,
  DISPATCH_LOG_MSG,
  DISPATCH_READINESS_ERROR_CODE,
  DISPATCH_READINESS_ERROR_REASON,
  RECONCILE_REASON,
  REPLICA_DISPATCH_SERVICE_LITERAL,
  ReplicaOperationField,
  WORKFLOW_STEP,
  assertCritical,
  classifySystemPartition,
  getControlPlaneErrorMessage,
  isCoordinatorOwnedOperationType,
} = REPLICA_DISPATCH_SERVICE_SHARED;

const GROWTH_WAKE_KEY_MISMATCH = 'growth wake operation key differs';
const LOCAL_LEDGER_OPERATION_STEP_SQL =
  'SELECT operation_id, type, workflow_step, status, completed_at, created_at ' +
  'FROM replica_operations WHERE operation_id = ?';

function decodeOperationDomainSnapshot(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  return {
    operationId: candidate.operationId,
    createdAt: candidate.createdAt,
    workflowStep: candidate.workflowStep,
    record: candidate,
  };
}

function decodeOperationSqlRowSnapshot(sqlRow) {
  if (!sqlRow || typeof sqlRow !== 'object') return null;
  return {
    operationId: sqlRow.operation_id,
    createdAt: sqlRow.created_at,
    workflowStep: sqlRow.workflow_step,
    record: sqlRow,
  };
}

function hasSameOperationIdentityAndBirth(row, decoded) {
  if (decoded.operationId && decoded.operationId !== row.operation_id) return false;
  const rowCreatedAt = Number(row.created_at);
  const candidateCreatedAt = Number(decoded.createdAt);
  return !Number.isFinite(rowCreatedAt) || !Number.isFinite(candidateCreatedAt) ||
    rowCreatedAt === candidateCreatedAt;
}

function classifyLiveOperationAdvancement(row, decoded) {
  if (!decoded || !hasSameOperationIdentityAndBirth(row, decoded)) {
    return null;
  }
  if (isTerminalReplicaOperationRecord(decoded.record)) {
    return {advanced: true, terminal: true};
  }
  const steps = getWorkflowSteps(row.type);
  const rowRank = steps.indexOf(row.workflow_step);
  const liveStep = readStateField(decoded.workflowStep);
  if (liveStep === STATE_ABSENT) return null;
  const liveRank = steps.indexOf(liveStep);
  return rowRank >= 0 && liveRank > rowRank ?
    {advanced: true, terminal: false} : null;
}

function readLocalLedgerOperationStepRow(coordinator, operationId) {
  const ledgerService = coordinator?.resolveActiveLocalLedgerLeaderService?.();
  const db = ledgerService?.db;
  if (!db || db.open === false || !db.prepare) return null;
  return decodeOperationSqlRowSnapshot(
    db.prepare(LOCAL_LEDGER_OPERATION_STEP_SQL).get(operationId) ?? null,
  );
}

function readWorkflowOwnerLiveSnapshot(coordinator, operationId) {
  const snapshotsById =
    coordinator?.workflowOwner?.operationWorkflowOwnerAdapterOperationSnapshotByOperationId;
  return decodeOperationDomainSnapshot(snapshotsById?.get?.(operationId) ?? null);
}

function readRepositoryWitnessSnapshot(repository, operationId) {
  const witness = repository?.getOwnerPersistedTransitionVisibilityWitness?.(operationId) ??
    repository?.ownerPersistedTransitionVisibilityWitnesses?.get?.(operationId);
  return decodeOperationDomainSnapshot(witness?.operation ?? null);
}

function readRepositoryIncompleteSnapshot(repository, operationId) {
  const observed = repository?.lastIncompleteOperationObservation;
  if (!Array.isArray(observed)) return null;
  const match = observed.find((entry) => entry?.operationId === operationId) ?? null;
  return decodeOperationDomainSnapshot(match);
}

function findLiveOperationAdvancement(service, row) {
  const operationId = row.operation_id;
  const coordinator = service.rebalanceCoordinator;
  const repository = coordinator?.repository;
  const candidates = [
    readWorkflowOwnerLiveSnapshot(coordinator, operationId),
    readRepositoryWitnessSnapshot(repository, operationId),
    readRepositoryIncompleteSnapshot(repository, operationId),
  ];
  for (const candidate of candidates) {
    const verdict = classifyLiveOperationAdvancement(row, candidate);
    if (verdict) return verdict;
  }
  return classifyLiveOperationAdvancement(
    row, readLocalLedgerOperationStepRow(coordinator, operationId),
  );
}

// What a row dispatch hands the coordinator: the wake that caused it and
// whether it re-arms a routine create, then the dispatch cause.
function coordinatorDispatchOptions(options) {
  return {
    ...(options.dispatchWake ? {dispatchWake: options.dispatchWake} : {}),
    ...(options.routineCreateRearmWake === true ? {routineCreateRearmWake: true} : {}),
    cause: REPLICA_DISPATCH_SERVICE_LITERAL.REPLICA_OPERATION_DISPATCH,
  };
}

class ReplicaDispatchOperationExecution extends ReplicaDispatchReplayReadiness {
  /**
   * Resolve the canonical system-table gateway for dispatch writes.
   * @return {ControlPlaneSystemTableGateway}
   * @private
   */
  getControlPlaneSystemTableGateway() {
    assertCritical(
      this.controlPlaneSystemTableGateway,
      REPLICA_DISPATCH_SERVICE_LITERAL.REPLICADISPATCHSERVICE_REQUIRES_CONTROLPLANESYSTEMTABLEGATEWAY,
    );
    return this.controlPlaneSystemTableGateway;
  }

  /**
   * Handle dispatch requests for replica operations.
   * @param {Object} payload - Dispatch payload.
   * @private
   */
  async handleReplicaOperationDispatch(payload, delivery = null) {
    const operationRow =
      payload?.[ControlPlaneField.OPERATION_ROW] &&
      typeof payload[ControlPlaneField.OPERATION_ROW] === 'object' ?
        payload[ControlPlaneField.OPERATION_ROW] :
        null;
    const operationId =
      payload[ControlPlaneField.OPERATION_ID] ||
      operationRow?.operation_id ||
      null;
    if (!operationId) {
      return;
    }
    if (operationRow?.type === OperationType.GROWTH_PROMOTE) {
      if (operationRow.operation_id !== operationId) {
        throw invalidOperationPersistenceOutcome(GROWTH_WAKE_KEY_MISMATCH);
      }
      // Refresh is still the disposition authority. A malformed carried
      // subject cannot qualify as a complete handoff.
      this.buildOperationFromRow(operationRow);
    }
    await this.admitOperationDispatchWake(payload, operationId, operationRow, delivery);
  }

  /**
   * Route one admitted wake. A target's runtime CREATE failure the owner
   * admits enters its own executor-outcome lane (one classification, one
   * transition retry), never a dispatch wake that would re-send the CREATE;
   * every other wake enters the owner-key queue as it always has.
   * @param {Object} payload - Dispatch payload.
   * @param {string} operationId - Operation identifier.
   * @param {Object|null} operationRow - The carried wake row.
   * @param {Object|null} [delivery=null] - Connection-authority delivery capture.
   * @private
   */
  async admitOperationDispatchWake(payload, operationId, operationRow, delivery = null) {
    const failure = payload[ControlPlaneField.TARGET_RUNTIME_CREATE_FAILURE];
    if (failure &&
        await this.rebalanceCoordinator.admitTargetRuntimeCreateFailure(
          failure, operationId, delivery,
        )) {
      return;
    }
    const removeDrainOutcome =
      payload[ControlPlaneField.TARGET_RUNTIME_REMOVE_DRAIN_OUTCOME];
    if (removeDrainOutcome &&
        await this.rebalanceCoordinator.admitTargetRuntimeRemoveDrainOutcome?.(
          removeDrainOutcome, operationId, delivery,
        )) {
      return;
    }
    this.operationDispatchQueue.enqueue(
      operationId,
      RECONCILE_REASON.MESSAGE_DISPATCH_REQUEST,
      operationRow ?
        {
          row: operationRow,
          [REPLICA_DISPATCH_SERVICE_LITERAL.REFRESH_ROW_BEFORE_DISPATCH]: true,
          ...(payload?.[ControlPlaneField.HANDOFF_MODE] ?
            {
              [ControlPlaneField.HANDOFF_MODE]:
                payload[ControlPlaneField.HANDOFF_MODE],
            } :
            {}),
        } :
        undefined,
    );
  }

  /**
   * Compute whether a dispatch row belongs to a priority control-plane
   * partition class subject to the in-flight lane admission cap.
   * @param {Object} row - Replica operation row.
   * @param {Object} rowOperation - Operation built from the row.
   * @return {boolean} True for priority control-plane partitions.
   * @private
   */
  isPriorityControlPlaneDispatch(row, rowOperation) {
    return classifySystemPartition({
      partitionId: row.partition_id || rowOperation.partitionId || null,
    }).priorityControlPlane;
  }

  /**
   * Defer a priority dispatch when its lane has no headroom, backing it off
   * onto the owner queue with a retry hint instead of admitting it.
   * Operations already counted in the lane are never shed by their own
   * re-entry.
   * @param {Object} row - Replica operation row.
   * @param {Object} rowOperation - Operation built from the row.
   * @param {string} operationId - Operation identifier.
   * @param {string} targetNodeId - Target node identifier.
   * @param {Object} options - Dispatch evidence context.
   * @return {boolean} True when the dispatch was deferred.
   * @private
   */
  deferWhenPriorityDispatchLaneExhausted(
    row,
    rowOperation,
    operationId,
    targetNodeId,
    options,
  ) {
    const isLaneExhausted =
      this.isPriorityControlPlaneDispatch(row, rowOperation) &&
      !this.priorityDispatchInFlight.has(operationId) &&
      this.priorityDispatchInFlight.size >=
        this.priorityControlPlaneDispatchMaxInFlight;
    if (!isLaneExhausted) {
      return false;
    }
    const laneExhaustedError = buildPriorityDispatchLaneExhaustedError(
      operationId,
      targetNodeId,
      this.operationDispatchRetryAfterMs,
    );
    this.logger.info(DISPATCH_LOG_MSG.PRIORITY_DISPATCH_LANE_EXHAUSTED, {
      nodeId: this.nodeId,
      operationId,
      targetNodeId,
      partitionId: row.partition_id || rowOperation.partitionId || null,
      priorityDispatchInFlight: this.priorityDispatchInFlight.size,
      priorityControlPlaneDispatchMaxInFlight:
        this.priorityControlPlaneDispatchMaxInFlight,
    });
    this.deferOperationDispatchRetry(
      operationId,
      laneExhaustedError,
      row,
      options,
    );
    return true;
  }

  /**
   * Admit a priority dispatch into the in-flight lane set so the lane cap can
   * bound concurrent priority recovery dispatches.
   * @param {Object} row - Replica operation row.
   * @param {Object} rowOperation - Operation built from the row.
   * @param {string} operationId - Operation identifier.
   * @private
   */
  markPriorityDispatchInFlightIfNeeded(row, rowOperation, operationId) {
    if (this.isPriorityControlPlaneDispatch(row, rowOperation)) {
      this.priorityDispatchInFlight.add(operationId);
    }
  }

  isPostReadinessDispatchSuperseded(operationId, row) {
    return this.dispatchInFlight.has(operationId) ||
      this.shouldSkipAdvancedPendingDispatchRow(row);
  }

  canAttemptOperationRowDispatch(row) {
    return Boolean(
      row &&
      row.operation_id &&
      isCoordinatorOwnedOperationType(row.type) &&
      !isTerminalReplicaOperationRecord(row) &&
      !this.isBootstrapTopologyDispatchDeferred(row) &&
      this.rebalanceCoordinator &&
      !this.dispatchInFlight.has(row.operation_id),
    );
  }

  shouldSkipAdvancedPendingDispatchRow(row) {
    if (!DISPATCH_PENDING_WORKFLOW_STEPS.has(row?.workflow_step)) return false;
    const operationId = row.operation_id;
    const ackedCreates = this.rebalanceCoordinator?.workflowOwner?.acknowledgedCreateByOperationId;
    if (row.workflow_step === WORKFLOW_STEP.PENDING && ackedCreates?.has?.(operationId)) {
      this.dispatchFailureSignaturesByOperationId.delete(operationId);
      return true;
    }
    const verdict = findLiveOperationAdvancement(this, row);
    if (!verdict?.advanced) return false;
    this.dispatchFailureSignaturesByOperationId.delete(operationId);
    if (verdict.terminal) this.clearDeferredOperationDispatchRetry(operationId);
    return true;
  }

  /**
   * Dispatch an operation record to its target node.
   * @param {Object} row - Replica operation row.
   * @param {Object} [options={}] - Optional dispatch evidence context.
   * @private
   */
  async dispatchOperationRow(row, options = {}) {
    if (!this.canAttemptOperationRowDispatch(row)) {
      return;
    }

    const operationId = row.operation_id;
    if (!this.isReplicaOperationLocallyOwned(row)) {
      await this.sendDirectDispatchWakeupFromRow(row);
      return;
    }
    if (this.shouldSkipAdvancedPendingDispatchRow(row)) {
      return;
    }

    const targetNodeId = row.target_node_id;
    // The row's step every dispatch-failure record of this attempt names
    // (replica_operations.workflow_step NOT NULL: a replayed row states it).
    const rowWorkflowStep = row.workflow_step;
    const rowOperation = this.buildOperationFromRow(row);
    const dispatchReadiness = await this.captureDispatchReadiness(
      rowOperation,
      options,
    );
    if (dispatchReadiness.error) {
      const readinessError = this.buildDispatchReadinessRefreshFailureError(
        targetNodeId,
        dispatchReadiness,
      );
      this.recordDispatchFailure({
        operationId,
        targetNodeId,
        workflowStep: rowWorkflowStep,
        skipped: true,
        reason:
          DISPATCH_READINESS_ERROR_REASON.TARGET_NODE_READINESS_REFRESH_FAILED,
        error: readinessError.message,
        readinessSnapshot: dispatchReadiness.snapshot,
      });
      if (
        this.deferOperationDispatchRetry(
          operationId,
          readinessError,
          row,
          options,
        )
      ) {
        return;
      }
      throw readinessError;
    }
    if (!dispatchReadiness.ready) {
      const readinessError = this.buildDispatchNotReadyError(
        targetNodeId,
        dispatchReadiness,
      );
      this.recordDispatchFailure({
        operationId,
        targetNodeId,
        workflowStep: rowWorkflowStep,
        skipped: true,
        reason: REPLICA_DISPATCH_SERVICE_LITERAL.TARGET_NODE_NOT_READY,
        error: readinessError.message,
        readinessSnapshot: dispatchReadiness.snapshot,
      });
      this.deferOperationDispatchRetry(
        operationId,
        readinessError,
        row,
        options,
      );
      return;
    }

    if (this.isPostReadinessDispatchSuperseded(operationId, row)) {
      return;
    }

    if (
      this.deferWhenPriorityDispatchLaneExhausted(
        row,
        rowOperation,
        operationId,
        targetNodeId,
        options,
      )
    ) {
      return;
    }

    this.dispatchInFlight.add(operationId);
    this.markPriorityDispatchInFlightIfNeeded(row, rowOperation, operationId);
    try {
      let dispatchResult = null;
      if (
        typeof this.rebalanceCoordinator.dispatchOperation === 'function'
      ) {
        dispatchResult =
          await this.rebalanceCoordinator.dispatchOperation(rowOperation,
            coordinatorDispatchOptions(options));
      } else {
        const claimedOperation =
          await this.rebalanceCoordinator.claimDispatchTransition(operationId);
        if (!claimedOperation) {
          this.logger.debug(DISPATCH_LOG_MSG.CLAIM_SKIPPED, {
            operationId,
            nodeId: this.nodeId,
          });
          return;
        }
        const operation = {
          ...claimedOperation,
        };
        if (
          !Array.isArray(operation.stepsHistory) &&
          Array.isArray(rowOperation.stepsHistory)
        ) {
          operation.stepsHistory = rowOperation.stepsHistory;
        }
        if (
          !Array.isArray(operation[ReplicaOperationField.REPLICA_IDS]) &&
          Array.isArray(rowOperation[ReplicaOperationField.REPLICA_IDS])
        ) {
          operation[ReplicaOperationField.REPLICA_IDS] =
            rowOperation[ReplicaOperationField.REPLICA_IDS];
        }
        if (
          !Array.isArray(operation[ReplicaOperationField.PEER_ADDRESSES]) &&
          Array.isArray(rowOperation[ReplicaOperationField.PEER_ADDRESSES])
        ) {
          operation[ReplicaOperationField.PEER_ADDRESSES] =
            rowOperation[ReplicaOperationField.PEER_ADDRESSES];
        }
        dispatchResult =
          await this.rebalanceCoordinator.executeOperation(operation);
      }

      if (!dispatchResult || dispatchResult.success !== true) {
        if (this.isTerminalDispatchResult(dispatchResult)) {
          this.clearDeferredOperationDispatchRetry(operationId);
          this.dispatchFailureSignaturesByOperationId.delete(operationId);
          if (dispatchResult?.terminal === true && dispatchResult.operationId === operationId &&
              dispatchResult.reconcileOutcome === OPERATION_RECONCILE_OUTCOME.SUPERSEDED) return;
          this.recordDispatchFailure({
            operationId,
            targetNodeId,
            workflowStep: rowWorkflowStep,
            skipped: dispatchResult?.skipped === true,
            reason:
              dispatchResult?.reason ||
              REPLICA_DISPATCH_SERVICE_LITERAL.DISPATCH_UNSUCCESSFUL,
            error: dispatchResult?.error || null,
            readinessSnapshot: dispatchReadiness.snapshot,
          });
          return;
        }
        if (
          dispatchResult?.reason ===
          REPLICA_DISPATCH_SERVICE_LITERAL.DEFERRED_RETRY_PENDING
        ) {
          const retryableDispatchError =
            this.buildRetryableSkippedDispatchError(dispatchResult);
          if (
            this.deferOperationDispatchRetry(
              operationId,
              retryableDispatchError,
              row,
              options,
            )
          ) {
            return;
          }
          return;
        }
        if (this.shouldRetrySkippedDispatchResult(dispatchResult)) {
          const retryableDispatchError =
            this.buildRetryableSkippedDispatchError(dispatchResult);
          if (
            this.deferOperationDispatchRetry(
              operationId,
              retryableDispatchError,
              row,
              options,
            )
          ) {
            return;
          }
        }
        if (
          (!dispatchResult ||
            getControlPlaneErrorMessage(dispatchResult).length === 0) &&
          (await this.recoverUnsuccessfulDispatchResult(
            operationId,
            row,
            options,
          ))
        ) {
          return;
        }
        if (
          this.deferOperationDispatchRetry(
            operationId,
            dispatchResult,
            row,
            options,
          )
        ) {
          return;
        }
        this.recordDispatchFailure({
          operationId,
          targetNodeId,
          workflowStep: rowWorkflowStep,
          skipped: dispatchResult?.skipped === true,
          reason:
            dispatchResult?.reason ||
            REPLICA_DISPATCH_SERVICE_LITERAL.DISPATCH_UNSUCCESSFUL,
          error: dispatchResult?.error || null,
          readinessSnapshot: dispatchReadiness.snapshot,
        });
        return;
      }

      this.clearDeferredOperationDispatchRetry(operationId);
      this.dispatchFailureSignaturesByOperationId.delete(operationId);

      this.emit(DISPATCH_EVENT.OPERATION_DISPATCHED, {
        operationId,
        targetNodeId,
        readinessSnapshot: dispatchReadiness.snapshot,
      });
    } catch (error) {
      if (
        this.deferOperationDispatchRetry(operationId, error, row, options)
      ) {
        return;
      }
      throw error;
    } finally {
      this.dispatchInFlight.delete(operationId);
      this.priorityDispatchInFlight.delete(operationId);
    }
  }

  /**
   * Whether one unsuccessful dispatch outcome is an authoritative terminal state
   * that must not be retried.
   *
   * @param {Object|null} dispatchResult
   * @return {boolean}
   * @private
   */
  isTerminalDispatchResult(dispatchResult) {
    if (dispatchResult?.terminal === true) {
      return true;
    }
    const error = typeof dispatchResult?.error === 'string' ?
      dispatchResult.error :
      null;
    if (!error) {
      return false;
    }
    return (
      error.includes(
        STORAGE_RESERVATION_AUTHORITY_ERROR.OPERATION_TERMINAL,
      ) || error.startsWith(STALE_DISPATCH_EPOCH_PREFIX)
    );
  }

  /**
   * Startup can replay ready-node dispatch before the workflow owner has
   * finished initialization. Treat that owner-boundary skip as retryable so
   * the durable PENDING row remains on the canonical dispatch queue.
   *
   * @param {Object|null} dispatchResult
   * @return {boolean}
   * @private
   */
  shouldRetrySkippedDispatchResult(dispatchResult) {
    return shouldRetrySkippedDispatchResult(dispatchResult);
  }

  /**
   * @param {Object|null} dispatchResult
   * @return {Error}
   * @private
   */
  buildRetryableSkippedDispatchError(dispatchResult) {
    return buildRetryableSkippedDispatchError(
      dispatchResult,
      this.operationDispatchRetryAfterMs,
    );
  }

  /**
   * Recover one unsuccessful dispatch attempt that raced authoritative
   * replica_operations visibility.
   *
   * @param {string} operationId
   * @param {Object} row
   * @param {Object} [options={}]
   * @return {Promise<boolean>}
   * @private
   */
  async recoverUnsuccessfulDispatchResult(operationId, row, options = {}) {
    const visibilityObservation =
      await this.getDispatchRetryOperationVisibilityObservation(operationId);
    const authoritativeRow = visibilityObservation?.row || null;
    if (
      this.shouldSuppressDispatchFailureFromAuthoritativeRow(
        row,
        authoritativeRow,
      )
    ) {
      this.clearDeferredOperationDispatchRetry(operationId);
      this.dispatchFailureSignaturesByOperationId.delete(operationId);
      return true;
    }

    const visibilityLagError = this.buildReplicaOperationVisibilityLagError(
      operationId,
      visibilityObservation?.deferredOutcome || null,
    );
    if (
      this.deferOperationDispatchRetry(
        operationId,
        visibilityLagError,
        authoritativeRow || row,
        options,
      )
    ) {
      this.dispatchFailureSignaturesByOperationId.delete(operationId);
      return true;
    }
    return false;
  }

  /**
   * Suppress one generic dispatch failure when authoritative state already
   * proves that the queued row is stale or ownership moved away.
   *
   * @param {Object|null} row
   * @param {Object|null} authoritativeRow
   * @return {boolean}
   * @private
   */
  shouldSuppressDispatchFailureFromAuthoritativeRow(row, authoritativeRow) {
    if (!authoritativeRow?.operation_id) {
      return false;
    }
    if (!this.isReplicaOperationLocallyOwned(authoritativeRow)) {
      return true;
    }
    if (
      DISPATCH_PENDING_WORKFLOW_STEPS.has(row?.workflow_step) &&
      authoritativeRow.workflow_step === WORKFLOW_STEP.CREATING &&
      authoritativeRow.target_node_id === row?.target_node_id &&
      this.hasAuthoritativeReplicaOperationRowChanged(row, authoritativeRow)
    ) {
      return true;
    }
    if (this.isDispatchReplayableOperationRow(authoritativeRow)) {
      return false;
    }
    return this.hasAuthoritativeReplicaOperationRowChanged(
      row,
      authoritativeRow,
    );
  }

  /**
   * Compare one queued row against the authoritative row shape.
   * @param {Object|null} row
   * @param {Object|null} authoritativeRow
   * @return {boolean}
   * @private
   */
  hasAuthoritativeReplicaOperationRowChanged(row, authoritativeRow) {
    return hasAuthoritativeReplicaOperationRowChanged(
      row,
      authoritativeRow,
    );
  }

  buildReplicaOperationVisibilityLagError(operationId, deferredOutcome = null) {
    return buildReplicaOperationVisibilityLagError(
      operationId, deferredOutcome, this.operationDispatchRetryAfterMs);
  }
  buildDispatchReadinessGateError(targetNodeId, message, code, retryAfterMs, cause = null) {
    return buildDispatchReadinessGateError(
      targetNodeId, message, code, retryAfterMs, this.operationDispatchRetryAfterMs, cause);
  }
  buildDispatchReadinessRefreshFailureError(targetNodeId, dispatchReadiness) {
    const originalError = dispatchReadiness?.error;
    const originalMessage =
      typeof originalError?.message === 'string' && originalError.message.length > 0 ?
        originalError.message :
        String(originalError || DISPATCH_READINESS_ERROR_REASON.UNKNOWN);
    const code =
      typeof originalError?.code === 'string' && originalError.code.length > 0 ?
        originalError.code :
        DISPATCH_READINESS_ERROR_CODE.TARGET_NODE_READINESS_REFRESH_FAILED;
    const nodeLabel = targetNodeId || REPLICA_DISPATCH_SERVICE_LITERAL.UNKNOWN;
    return this.buildDispatchReadinessGateError(
      targetNodeId, `Target node ${nodeLabel} readiness refresh failed: ${originalMessage}`,
      code, dispatchReadiness?.retryAfterMs, originalError);
  }
  buildDispatchNotReadyError(targetNodeId, dispatchReadiness) {
    const nodeLabel = targetNodeId || REPLICA_DISPATCH_SERVICE_LITERAL.UNKNOWN;
    return this.buildDispatchReadinessGateError(
      targetNodeId, `Target node ${nodeLabel} is not ready for dispatch`,
      DISPATCH_READINESS_ERROR_CODE.TARGET_NODE_NOT_READY, dispatchReadiness?.retryAfterMs);
  }
}

Object.defineProperties(
  ReplicaDispatchOperationExecution.prototype,
  Object.fromEntries(
    Object.entries(REPLICA_DISPATCH_RECONCILE_CALLBACK_METHODS).map(
      ([name, value]) => [name, {value, configurable: true, writable: true}],
    ),
  ),
);

export {ReplicaDispatchOperationExecution};
