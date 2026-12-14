import {hasDurableCreateDispatchTuple} from './replica-operation-create-admission-fields.js';
import {readStateField} from '../utils/state-field-read.js';
import {deliveryTransportOf, deliveryAnswerOf} from '../transport/transport-semantic-outcome.js';
import {
  DISPATCH_PENDING_WORKFLOW_STEPS, REMOVE_PHASE_DISPATCH_WORKFLOW_STEPS,
} from './replica-operation-step-policy.js';
import {OPERATION_WORKFLOW_OWNER_SHARED} from './operation-workflow-owner-shared.js';
import {
  beginReplaceOwnerEvaluation, captureReplaceOwnerLevel,
  registerReplaceOwnerWaiter, resolvePostSafeReplaceOwnerLevel,
} from './operation-workflow-replace-owner-wake.js';
import {
  isPartitionReplace, isReplaceRemovalIntentDurable, recordReplaceOwnerWait,
} from './operation-workflow-replace-owner.js';
import {assertCanonicalRebalancerEntityIdentity} from './rebalancer-entity-identity.js';
import {isBoundMembershipPublicationEpoch} from './replica-operation-membership-epoch-binding.js';
import {reportWaitBoundSpent} from '../logging/wait-bound-spent.js';
import {buildReplicaCreateAdmissionToken, buildReplicaCreateAttemptToken} from './replica-create-admission-token.js';
import {
  resolveDispatchTargetBinding, placementBootstrapDeliveryExpired,
  requiresPlacementCreateBootstrapTopology,
} from './operation-workflow-replace-target-binding.js';
import {
  isRetainedCreateDeliveryResolution, resolveAmbiguousCreateDeliveryFailure,
  scheduleUnretainedCreateDelivery,
} from './operation-workflow-ambiguous-create-delivery.js';
import {didOperationReconcileAdvanceOrComplete} from './operation-workflow-reconcile-outcome.js';
import {reconcileSatisfiedCreateResponse} from './operation-workflow-create-satisfied-response.js';
import {
  captureStrandedRemovePreimage, resolveStrandedRemoveReply,
} from './operation-workflow-stranded-remove-repair.js';
import {
  applyGrowthPromoteRequestFields, isHeldGrowthPromoteOperation,
  reconcileGrowthPromoteDispatchResponse, resolveGrowthPromoteTargetNodeId,
} from './operation-workflow-growth-promote.js';
import {LEARNER_RETIREMENT_OUTCOME} from './replica-operation-constants.js';
import {buildStopResponseCompletionOptions} from './operation-workflow-runtime-drain-outcome.js';
import {
  completeOwnedLearnerRetirement, evaluatePlacementLearnerRetirement,
  reconcileUnscopedPlacementRemoval, settleSupersededRemoval,
} from './operation-workflow-placement-learner-retirement.js';
import {
  deliverAdmittedOperationEffect, holdReplaceSourceRemovalEffect, prepareReplaceRemovalEffectTurn,
} from './operation-workflow-remove-effect-admission.js';
const {
  CONTROL_PLANE_AUTHORITATIVE_READ_MODE, DISPATCH_RETRY_DELAY_MS,
  FAILURE_LOG_LEVEL, OPERATION_OWNER_ACTION, OPERATION_WORKFLOW_OWNER_LITERAL,
  OPERATION_WORKFLOW_OWNER_REASON, OperationType, REBALANCER_SKIP_REASON,
  REBALANCE_COORDINATOR_DEFER_REASON,
  REBALANCE_COORDINATOR_ERROR_MSG, REBALANCE_COORDINATOR_LOG_MSG,
  REMOVE_SAFETY_EVALUATION_CLASSIFICATION,
  REPLICA_OPERATION_DISPATCH_TIMEOUT_RETRY_AFTER_MS,
  ROUTER_MESSAGE_TIMEOUT_ERROR_CODE, ReplicaOperationField,
  ReplicaOperationMessageType, ReplicaOperationResponseStatus, ReplicaStatus,
  SYSTEM_TABLE_NAME, TRANSPORT_ERROR_MSG, WORKFLOW_STEP,
  buildHandoffDeferralTransportDiagnostics, classifySystemPartition,
  isBootstrapTopologyDispatchDeferred, isDeliveredTransportDeliveryOutcome,
  resolveOperationHandlerType,
} = OPERATION_WORKFLOW_OWNER_SHARED;
const REPLICA_OPERATION_DISPATCH_WAIT = Object.freeze({
  wait: 'REPLICA_OPERATION_DISPATCH_TIMEOUT_MS',
  awaited: 'replica operation dispatch response from the target node',
});
const DISPATCH_OBSERVED_FIELDS = Object.freeze([
  'workflowStep', 'type', 'targetNodeId', 'sourceNodeId',
]);
const DISPATCH_SCOPE_FIELDS = Object.freeze(['partitionId', 'operationId']);

// Bounded critical dispatch spent its deadline without a response: emit one wait_bound_spent ERROR.
function reportReplicaOperationDispatchSpent(owner, operation, boundMs, startedAtMs) {
  reportWaitBoundSpent(owner.logger, {
    ...REPLICA_OPERATION_DISPATCH_WAIT, boundMs, elapsedMs: Date.now() - startedAtMs,
    lastObserved: () => pickDispatchFields(operation, DISPATCH_OBSERVED_FIELDS),
    scope: () => ({
      nodeId: owner.nodeId ?? null, ...pickDispatchFields(operation, DISPATCH_SCOPE_FIELDS),
    }),
  });
}

function pickDispatchFields(operation, fieldNames) {
  const picked = {};
  for (const fieldName of fieldNames) picked[fieldName] = operation?.[fieldName] ?? null;
  return picked;
}

// Bounded diagnostic state only. Evict the oldest operation when admitting a new ID.
const SEND_OPERATION_LOG_KEY_CAP = 2048;
const CREATE_DISPATCH_IDENTITY_FIELDS = Object.freeze([
  'operationId', 'type', 'entityType', 'entityId', 'partitionId', 'replicaId', 'targetNodeId',
]);
const CREATE_DISPATCH_AUTHORITY_ACTION = Object.freeze({DISPATCH: 'DISPATCH', REFUSE: 'REFUSE'});
const REFUSED_CREATE_DISPATCH_AUTHORITY = Object.freeze({
  action: CREATE_DISPATCH_AUTHORITY_ACTION.REFUSE, operation: null,
});

const LOG_LEVEL = Object.freeze({INFO: 'info', DEBUG: 'debug'});

// Preserve first-send visibility for each workflow step. Also surface the first
// actual CREATE resend, even when it happens before the durable step changes.
function logSendOperationAttempt(owner, operation, payload) {
  const records = owner.sendOperationLogById ??= new Map();
  let record = records.get(operation.operationId);
  if (!record) {
    if (records.size >= SEND_OPERATION_LOG_KEY_CAP) records.delete(records.keys().next().value);
    record = {seenSteps: new Set(), createSends: 0};
    records.set(operation.operationId, record);
  }
  const workflowStep = operation.workflowStep;
  const firstAttemptForStep = !record.seenSteps.has(workflowStep);
  record.seenSteps.add(workflowStep);
  const isCreate = payload.type === ReplicaOperationMessageType.CREATE_REPLICA;
  const firstRepeatCreate = isCreate && record.createSends === 1;
  if (isCreate && record.createSends < 2) record.createSends += 1;
  const level = firstAttemptForStep || firstRepeatCreate ? LOG_LEVEL.INFO : LOG_LEVEL.DEBUG;
  owner.logger[level](REBALANCE_COORDINATOR_LOG_MSG.SEND_OPERATION, {
    ...payload, workflowStep, firstAttemptForStep, firstRepeatCreate,
  });
  return isCreate && (firstAttemptForStep || firstRepeatCreate);
}

function resolveCreateDispatchErrorCode(error, answer) {
  if (error?.errorCode) return error.errorCode;
  return error?.code ? error.code : (answer?.errorCode ?? null);
}

function buildCreateDispatchTransportFields(transport, error, answer) {
  return {
    deliveryState: transport?.deliveryState ?? null,
    transportReason: transport?.reasonCode ?? null,
    thrown: error !== null,
    errorCode: resolveCreateDispatchErrorCode(error, answer),
  };
}

function logCreateDispatchOutcome(owner, identity, transport, answer, error) {
  if (!identity) return;
  owner.logger.info(REBALANCE_COORDINATOR_LOG_MSG.CREATE_DISPATCH_OUTCOME, {
    ...identity,
    ...buildCreateDispatchTransportFields(transport, error, answer),
    answerStatus: readStateField(answer?.status),
    answerReason: answer?.reason ?? null,
    answerSuccess: answer?.success ?? null,
  });
}

function isCreateDispatchPhase(operation, replaceRemoveDispatchPhase) {
  return replaceRemoveDispatchPhase !== true &&
    (operation?.type === OperationType.ADD || operation?.type === OperationType.REPLACE);
}

function sameCreateDispatchIdentity(left, right) {
  return CREATE_DISPATCH_IDENTITY_FIELDS.every((field) => left?.[field] === right?.[field]);
}

function buildCreateDispatchRefreshDeferred(operation, observation) {
  const error = new Error(
    `Durable CREATE admission dispatch refresh deferred for ${operation.operationId}`,
  );
  error.deferRetry = true;
  error.retryAfterMs = observation?.deferredOutcome?.retryAfterMs;
  return error;
}

function allowCreateDispatchAuthority(operation) {
  return {action: CREATE_DISPATCH_AUTHORITY_ACTION.DISPATCH, operation};
}

// Adopt the durable admission tuple so retries never rebuild its token from
// mutable workflow timestamps.
function resolveObservedCreateDispatchAuthority(owner, operation, observation) {
  const current = observation?.operation || null;
  if (!current) {
    throw buildCreateDispatchRefreshDeferred(operation, observation);
  }
  if (!sameCreateDispatchIdentity(operation, current)) {
    return REFUSED_CREATE_DISPATCH_AUTHORITY;
  }
  const hasCurrentTuple = hasDurableCreateDispatchTuple(current);
  if (owner.repository.isOperationTerminal(current) && !hasCurrentTuple) {
    return REFUSED_CREATE_DISPATCH_AUTHORITY;
  }
  if (!hasCurrentTuple && hasDurableCreateDispatchTuple(operation)) {
    // Retain the admitted attempt while its authoritative publication is
    // unavailable; a mutable caller snapshot cannot authorize delivery.
    throw buildCreateDispatchRefreshDeferred(operation, observation);
  }
  return allowCreateDispatchAuthority(current);
}

async function refreshCreateDispatchAuthority(owner, operation, replaceRemoveDispatchPhase) {
  if (requiresPlacementCreateBootstrapTopology(operation, replaceRemoveDispatchPhase)) {
    // The placement binder already validated the exact committed record.
    // The dispatch workflow owns a detached copy for subsequent projections.
    return allowCreateDispatchAuthority(structuredClone(operation));
  }
  if (!isCreateDispatchPhase(operation, replaceRemoveDispatchPhase) ||
      DISPATCH_PENDING_WORKFLOW_STEPS.has(operation.workflowStep)) {
    return allowCreateDispatchAuthority(operation);
  }
  const observation = await owner.repository.getOperationByIdVisibilityObservation(
    operation.operationId, {
      authoritativeReadMode: CONTROL_PLANE_AUTHORITATIVE_READ_MODE.OWNER_RPC_REQUIRED,
      allowOwnerPersistedTransitionDeferredVisibility: false,
    });
  return resolveObservedCreateDispatchAuthority(owner, operation, observation);
}
const CREATE_IN_PROGRESS_OBSERVED_RECONCILE_STATUSES = Object.freeze(
  new Set([ReplicaStatus.SYNCING, ReplicaStatus.ACTIVE, ReplicaStatus.FAILED]),
);
const CREATE_IN_PROGRESS_OBSERVED_RETRY_STATUSES = Object.freeze(new Set([ReplicaStatus.SYNCING]));
async function settleDispatchFailure(owner, operation, error, options) {
  const outcome = await owner.failOperation(operation, error, options);
  return owner.buildTerminalOperationDispatchResult(outcome, {
    operationId: operation.operationId, status: ReplicaOperationResponseStatus.COMPLETED,
  });
}

function resolveDispatchDeliveryErrorLike(response) {
  if (!response || typeof response !== 'object') {
    return response;
  }
  const nestedError = response.error;
  if (!nestedError || typeof nestedError !== 'object') {
    return response;
  }
  return {
    ...response, ...nestedError,
    error: typeof nestedError.message === 'string' ? nestedError.message : response.error,
    cause: nestedError,
  };
}

function buildReplicaOperationDispatchTimeoutError(operation) {
  const error = new Error(TRANSPORT_ERROR_MSG.MESSAGE_TIMEOUT);
  error.code = ROUTER_MESSAGE_TIMEOUT_ERROR_CODE;
  error.errorCode = ROUTER_MESSAGE_TIMEOUT_ERROR_CODE;
  error.deferRetry = true;
  error.retryAfterMs = REPLICA_OPERATION_DISPATCH_TIMEOUT_RETRY_AFTER_MS;
  error.operationId = operation?.operationId;
  return error;
}
// After durable removal intent, only the REPLACE owner's T5' re-send re-enters.
function isReplaceStoppingOwnerEntry(operation, options) {
  return isReplaceRemovalIntentDurable(operation) && options?.replaceStoppingEffect !== true;
}

async function reconcileRetainedCreateDeliveryStep(
  owner, operation, response, replaceRemoveDispatchPhase,
) {
  if (replaceRemoveDispatchPhase === true || operation?.workflowStep !== WORKFLOW_STEP.SENDING) {
    return;
  }
  if (await owner.reconcileCreateInProgressDispatchResponse(
    operation, response, replaceRemoveDispatchPhase,
  )) {
    return;
  }
  await owner.updateStep(operation, WORKFLOW_STEP.CREATING).catch((stepError) => {
    owner.deferTransitionRetry(operation.operationId, stepError, {
      boundary: OPERATION_WORKFLOW_OWNER_LITERAL.DISPATCH, workflowStep: WORKFLOW_STEP.CREATING,
      partitionId: operation.partitionId, updatedAt: operation.updatedAt,
      createdAt: operation.createdAt, operationSnapshot: operation,
    });
  });
}

function isNonPendingDispatchPhase(
  operation, replaceRemoveDispatchPhase, removeRedriveDispatchPhase, createRearmDispatchPhase,
) {
  return replaceRemoveDispatchPhase || removeRedriveDispatchPhase || createRearmDispatchPhase ||
    (isCreateDispatchPhase(operation, replaceRemoveDispatchPhase) &&
      hasDurableCreateDispatchTuple(operation));
}

const DISPATCH_RESPONSE_RECONCILE_METHODS = {
  async executeOperation(operation) {
    if (this.isShuttingDown || !this.isInitialized) {
      return {
        success: false,
        skipped: true,
        reason: OPERATION_WORKFLOW_OWNER_REASON.SHUTDOWN_IN_PROGRESS,
        operationId: operation?.operationId,
      };
    }
    return this.runOperationOwnerAction(
      OPERATION_OWNER_ACTION.EXECUTE,
      operation,
      {
        boundary: OPERATION_WORKFLOW_OWNER_LITERAL.EXECUTE,
        workflowStep: readStateField(operation?.workflowStep),
        partitionId: operation?.partitionId || null,
        skipWhenOwnerLaneHeld: true,
      },
    );
  },
  async executeOperationFromReconcilePath(operation) {
    const workflowStep = readStateField(operation?.workflowStep);
    const action = workflowStep === WORKFLOW_STEP.PENDING ?
      OPERATION_OWNER_ACTION.DISPATCH : OPERATION_OWNER_ACTION.EXECUTE;
    return this.runOperationOwnerAction(action, operation, {
      boundary: OPERATION_WORKFLOW_OWNER_LITERAL.EXECUTE_RECONCILE,
      workflowStep,
      partitionId: operation?.partitionId || null,
      runInlineWhenOwnerLaneHeld: true,
    });
  },
  shouldBoundReplicaOperationDispatch(operation) {
    const partitionId = operation?.partitionId || null;
    const partitionClassification = classifySystemPartition({partitionId});
    return (
      partitionClassification.systemTable ||
      partitionClassification.priorityControlPlane
    );
  },
  buildReplicaOperationDispatchOptions(operation, dispatchNodeId) {
    const options = {
      targetNodeId: dispatchNodeId,
      // Replica operation dispatch is the control-plane progress signal that
      // advances split/rebalance workflows. It must preempt bulk metadata
      // replication from transaction bookkeeping.
      deliveryPriority: OPERATION_WORKFLOW_OWNER_LITERAL.CRITICAL,
    };
    if (this.shouldBoundReplicaOperationDispatch(operation)) {
      options.timeoutMs = this.replicaOperationDispatchTimeoutMs;
      options.deliverySource =
        OPERATION_WORKFLOW_OWNER_LITERAL.REPLICA_OPERATION_DISPATCH;
    }
    return options;
  },
  async awaitReplicaOperationDispatchDeadline(
    operation,
    deliveryPromise,
  ) {
    let timeoutHandle;
    const startedAtMs = Date.now();
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reportReplicaOperationDispatchSpent(
          this,
          operation,
          this.replicaOperationDispatchTimeoutMs,
          startedAtMs,
        );
        reject(this.buildReplicaOperationDispatchTimeoutError(operation));
      }, this.replicaOperationDispatchTimeoutMs);
    });
    try {
      return await Promise.race([deliveryPromise, timeoutPromise]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  },
  async deliverReplicaOperationRequest(operation, target, request, dispatchNodeId) {
    const deliveryOptions = this.buildReplicaOperationDispatchOptions(operation, dispatchNodeId);
    const deliveryPromise = this.messageRouter.deliver(target, request, deliveryOptions);
    if (!this.shouldBoundReplicaOperationDispatch(operation)) return deliveryPromise;
    return this.awaitReplicaOperationDispatchDeadline(operation, deliveryPromise);
  },
  async executeOperationInternal(operation, options) {
    if (!this.messageRouter) throw new Error(REBALANCE_COORDINATOR_ERROR_MSG.ROUTER_MISSING);
    if (!this.repository.isOperationLocallyOwned(operation)) {
      return this.buildSkippedOperationResult(
        REBALANCER_SKIP_REASON.OPERATION_OWNED_BY_ANOTHER_NODE, operation?.operationId);
    }
    if (isBootstrapTopologyDispatchDeferred(operation) || isHeldGrowthPromoteOperation(operation)) {
      return this.buildSkippedOperationResult(
        OPERATION_WORKFLOW_OWNER_REASON.OPERATION_NOT_DISPATCHABLE, operation?.operationId);
    }
    if (isReplaceStoppingOwnerEntry(operation, options)) {
      return this.runReplaceStoppingOwner(operation);
    }
    const replaceRemoveDispatchPhase = this.repository.isReplaceRemoveDispatchPhase(operation);
    const removalEffectTurn = prepareReplaceRemovalEffectTurn(
      this, operation, replaceRemoveDispatchPhase, options);
    const removeRedriveDispatchPhase = operation.type === OperationType.REMOVE &&
      REMOVE_PHASE_DISPATCH_WORKFLOW_STEPS.has(operation.workflowStep);
    const createRearmDispatchPhase = this.isCreateRearmDispatchPhase(operation) ||
      (operation.type === OperationType.GROWTH_PROMOTE &&
        !DISPATCH_PENDING_WORKFLOW_STEPS.has(operation.workflowStep));
    const replaceSourceReplicaId = this.repository.getReplaceSourceReplicaId(operation);
    const dispatchOperationId = operation.operationId;
    operation = await resolveDispatchTargetBinding(
      this, operation, replaceRemoveDispatchPhase, replaceSourceReplicaId);
    if (operation?.skipped === true) return operation;
    if (!operation) {
      return this.buildSkippedOperationResult(
        OPERATION_WORKFLOW_OWNER_REASON.OPERATION_NOT_DISPATCHABLE, dispatchOperationId);
    }
    const createDispatchAuthority = await refreshCreateDispatchAuthority(
      this, operation, replaceRemoveDispatchPhase);
    if (createDispatchAuthority.action === CREATE_DISPATCH_AUTHORITY_ACTION.REFUSE) {
      return this.buildSkippedOperationResult(
        OPERATION_WORKFLOW_OWNER_REASON.OPERATION_NOT_DISPATCHABLE, dispatchOperationId);
    }
    operation = createDispatchAuthority.operation;
    const supersededPriorityRecoveryFailure =
      this.isPriorityRecoverySupersededTargetFailureApplicable(
        operation, replaceRemoveDispatchPhase,
      ) ? await this.getPriorityRecoverySupersededTargetFailure(operation) : null;
    if (supersededPriorityRecoveryFailure) {
      return settleDispatchFailure(this, operation, supersededPriorityRecoveryFailure.error, {
        logLevel: FAILURE_LOG_LEVEL.WARN,
        priorityRecoverySupersession: supersededPriorityRecoveryFailure,
      });
    }
    const unscopedRemoval = await reconcileUnscopedPlacementRemoval(this, operation);
    if (unscopedRemoval !== null) return unscopedRemoval;
    if (!isNonPendingDispatchPhase(
      operation, replaceRemoveDispatchPhase, removeRedriveDispatchPhase, createRearmDispatchPhase,
    )) {
      if (operation.workflowStep === WORKFLOW_STEP.PENDING) {
        const claimedOperation = await this.claimPendingDispatchOperation(operation);
        if (!claimedOperation) {
          return this.buildSkippedOperationResult(
            this.isOperationDeferredRetryActive(operation.operationId) ?
              REBALANCER_SKIP_REASON.DEFERRED_RETRY_PENDING :
              OPERATION_WORKFLOW_OWNER_REASON.OPERATION_NOT_DISPATCHABLE,
            operation.operationId,
          );
        }
        operation = claimedOperation;
      } else if (operation.workflowStep !== WORKFLOW_STEP.SENDING) {
        const progress = await this.updateStep(operation, WORKFLOW_STEP.SENDING);
        if (!didOperationReconcileAdvanceOrComplete(progress)) {
          return this.buildSkippedOperationResult(progress, operation.operationId);
        }
      }
    }
    // Captured before the evaluation reads readiness (R-2 lost-wakeup rule).
    let readinessEntryLevel = beginReplaceOwnerEvaluation(this, operation);
    let removeSafetyEvaluation = await this.evaluateRemoveSafety(operation);
    if (removeSafetyEvaluation?.error) {
      if (
        removeSafetyEvaluation.classification ===
        REMOVE_SAFETY_EVALUATION_CLASSIFICATION.DEFER
      ) {
        let handoffResponse = null;
        if (removeSafetyEvaluation.handoffRequest) {
          handoffResponse = await this.dispatchRemoveSafetyHandoffRequest(
            operation,
            removeSafetyEvaluation.handoffRequest,
          );
        }
        if (
          typeof this.shouldContinueAfterRemoveSafetyHandoffResponse ===
            OPERATION_WORKFLOW_OWNER_LITERAL.FUNCTION &&
          await this.shouldContinueAfterRemoveSafetyHandoffResponse(
            operation,
            removeSafetyEvaluation,
            handoffResponse,
          )
        ) {
          const refreshedEntryLevel = captureReplaceOwnerLevel(this, operation);
          const refreshedRemoveSafetyEvaluation =
            await this.evaluateRemoveSafety(operation);
          if (!refreshedRemoveSafetyEvaluation?.error) {
            removeSafetyEvaluation = refreshedRemoveSafetyEvaluation;
            readinessEntryLevel = refreshedEntryLevel;
          }
        }
        if (
          this.shouldFailRemoveSafetyHandoffResponse(
            removeSafetyEvaluation,
            handoffResponse,
          )
        ) {
          const handoffFailureError =
            this.resolveRemoveSafetyHandoffFailureError(
              removeSafetyEvaluation,
            );
          return settleDispatchFailure(this, operation, handoffFailureError, {
            logLevel: FAILURE_LOG_LEVEL.WARN,
            logMessage:
              REBALANCE_COORDINATOR_LOG_MSG.OPERATION_BLOCKED_BY_SAFETY_POLICY,
          });
        }
        if (!removeSafetyEvaluation?.error) {
          this.clearDeferredSafetyBlockState(operation.operationId);
        } else {
          this.logDeferredSafetyBlockedRemove(
            operation,
            removeSafetyEvaluation.error,
            removeSafetyEvaluation.deferReason,
          );
          if (isPartitionReplace(operation)) {
            // S9: the REPLACE owner's ACTIVE wait is observable too.
            recordReplaceOwnerWait(this, operation,
              removeSafetyEvaluation.deferReason);
          }
          this.scheduleDeferredSafetyRetry(
            operation,
            removeSafetyEvaluation.deferReason,
            removeSafetyEvaluation.error,
          );
          registerReplaceOwnerWaiter(this, operation, readinessEntryLevel);
          return this.buildSkippedOperationResult(
            REBALANCER_SKIP_REASON.SAFETY_BLOCKED,
            operation.operationId,
            {
              deferReason: removeSafetyEvaluation.deferReason,
              error: removeSafetyEvaluation.error,
            },
          );
        }
      }
      if (removeSafetyEvaluation?.error) {
        return settleDispatchFailure(this, operation, removeSafetyEvaluation.error, {
          priorityRecoverySupersession: removeSafetyEvaluation.priorityRecoverySupersession,
          logLevel: FAILURE_LOG_LEVEL.WARN,
          logMessage:
            REBALANCE_COORDINATOR_LOG_MSG.OPERATION_BLOCKED_BY_SAFETY_POLICY,
        });
      }
    }
    this.clearDeferredSafetyBlockState(operation.operationId);
    readinessEntryLevel = resolvePostSafeReplaceOwnerLevel(this, operation, readinessEntryLevel);
    const heldEffect = await holdReplaceSourceRemovalEffect(
      this, operation, replaceRemoveDispatchPhase, readinessEntryLevel);
    if (heldEffect) {
      return heldEffect;
    }
    const {entityType, entityId} =
      assertCanonicalRebalancerEntityIdentity(operation);
    const handlerType = resolveOperationHandlerType(entityType);
    const learnerRetirement = await evaluatePlacementLearnerRetirement(
      this, operation, handlerType);
    if (learnerRetirement.state === LEARNER_RETIREMENT_OUTCOME.CLEANUP_OWNED) {
      // The committed peer is absent and physical cleanup belongs to the
      // exact-generation tombstone. An offline target need not answer.
      return completeOwnedLearnerRetirement(this, operation, learnerRetirement);
    }
    if (learnerRetirement.state === LEARNER_RETIREMENT_OUTCOME.SUPERSEDED) {
      return settleSupersededRemoval(this, operation, learnerRetirement.state);
    }
    if (learnerRetirement.state === LEARNER_RETIREMENT_OUTCOME.INTENT_UNSCOPED) {
      return this.buildSkippedOperationResult(REBALANCER_SKIP_REASON.SAFETY_BLOCKED,
        operation.operationId, {error: learnerRetirement.state});
    }
    if (learnerRetirement.state === LEARNER_RETIREMENT_OUTCOME.DEFERRED) {
      const reason = REBALANCE_COORDINATOR_DEFER_REASON.REMOVE_SAFETY_BLOCKED;
      this.scheduleDeferredSafetyRetry(operation, reason, learnerRetirement.state);
      registerReplaceOwnerWaiter(this, operation, readinessEntryLevel);
      return this.buildSkippedOperationResult(REBALANCER_SKIP_REASON.SAFETY_BLOCKED,
        operation.operationId, {deferReason: reason, error: learnerRetirement.state});
    }
    let dispatchNodeId = operation.targetNodeId;
    let messageType = ReplicaOperationMessageType.CREATE_REPLICA;
    let requestReplicaId = operation.replicaId;
    let requestReason = null;
    if (operation.type === OperationType.REMOVE) {
      messageType = ReplicaOperationMessageType.REMOVE_REPLICA;
    } else if (operation.type === OperationType.GROWTH_PROMOTE) {
      messageType = ReplicaOperationMessageType.PROPOSE_GROWTH_PROMOTE;
      dispatchNodeId = resolveGrowthPromoteTargetNodeId(this, operation);
    } else if (operation.type === OperationType.REPLACE) {
      if (replaceRemoveDispatchPhase) {
        dispatchNodeId = operation.sourceNodeId;
        messageType = ReplicaOperationMessageType.REMOVE_REPLICA;
        requestReplicaId = replaceSourceReplicaId;
        requestReason =
          OPERATION_WORKFLOW_OWNER_LITERAL.REPLACE_SOURCE_REMOVAL;
      } else {
        messageType = ReplicaOperationMessageType.CREATE_REPLICA;
        requestReplicaId = operation.replicaId;
      }
    }
    if (
      operation.type === OperationType.REPLACE &&
      replaceRemoveDispatchPhase &&
      !requestReplicaId
    ) {
      const replaceSourceMissing =
        'Missing source replica for REPLACE operation ' +
        operation.operationId;
      return settleDispatchFailure(this, operation, replaceSourceMissing);
    }
    const target = `${dispatchNodeId}/service/${handlerType}`;
    const request = {
      [ReplicaOperationField.TYPE]: messageType,
      [ReplicaOperationField.OPERATION_ID]: operation.operationId,
      [ReplicaOperationField.OPERATION_TYPE]: operation.type,
      [ReplicaOperationField.PARTITION_ID]: operation.partitionId,
      [ReplicaOperationField.REPLICA_ID]: requestReplicaId,
      [ReplicaOperationField.SOURCE_NODE_ID]: operation.sourceNodeId,
      [ReplicaOperationField.ENTITY_TYPE]: entityType,
      [ReplicaOperationField.ENTITY_ID]: entityId,
    };
    if (learnerRetirement.state === LEARNER_RETIREMENT_OUTCOME.CLEARED) {
      request[ReplicaOperationField.LEARNER_RETIREMENT] = learnerRetirement.scope;
      registerReplaceOwnerWaiter(this, operation, readinessEntryLevel);
    }
    if (learnerRetirement.voterScope !== undefined) {
      request[ReplicaOperationField.VOTER_RETIREMENT] = learnerRetirement.voterScope;
    }
    if (operation.type === OperationType.GROWTH_PROMOTE) {
      applyGrowthPromoteRequestFields(request, operation);
    }
    if (messageType === ReplicaOperationMessageType.CREATE_REPLICA &&
        (operation.type === OperationType.ADD ||
          operation.type === OperationType.REPLACE)) {
      const workflowUpdatedAt =
        operation.createAdmissionWorkflowUpdatedAt ?? operation.updatedAt;
      const admissionToken = operation.createAdmissionToken ||
        buildReplicaCreateAdmissionToken({
          operationId: operation.operationId,
          replicaId: requestReplicaId,
          targetNodeId: dispatchNodeId,
          workflowUpdatedAt,
        });
      const attemptSeq = operation.createAdmissionAttemptSeq || 1;
      const attemptToken = operation.createAdmissionAttemptToken ||
        buildReplicaCreateAttemptToken(admissionToken, attemptSeq);
      request[ReplicaOperationField.CREATE_ADMISSION_TOKEN] = admissionToken;
      request[
        ReplicaOperationField.CREATE_ADMISSION_WORKFLOW_UPDATED_AT
      ] = workflowUpdatedAt;
      request[ReplicaOperationField.CREATE_ADMISSION_ATTEMPT_TOKEN] =
        attemptToken;
      request[ReplicaOperationField.CREATE_ADMISSION_ATTEMPT_SEQ] =
        attemptSeq;
    }
    // ADD/REPLACE execution rejects a stale planning epoch (audit finding 7).
    if (
      isBoundMembershipPublicationEpoch(
        operation[ReplicaOperationField.MEMBERSHIP_PUBLICATION_EPOCH],
      )
    ) {
      request[ReplicaOperationField.MEMBERSHIP_PUBLICATION_EPOCH] =
        operation[ReplicaOperationField.MEMBERSHIP_PUBLICATION_EPOCH];
    }
    if (requestReason) {
      request[ReplicaOperationField.REASON] = requestReason;
    }
    if (
      messageType === ReplicaOperationMessageType.REMOVE_REPLICA &&
      operation[
        ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
      ]
    ) {
      request[
        ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
      ] = operation[
        ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION
      ];
    }
    if (
      Array.isArray(operation[ReplicaOperationField.REPLICA_IDS]) &&
      operation[ReplicaOperationField.REPLICA_IDS].length > 0
    ) {
      request[ReplicaOperationField.REPLICA_IDS] =
        operation[ReplicaOperationField.REPLICA_IDS];
    }
    if (
      operation[ReplicaOperationField.BOOTSTRAP_TABLE_METADATA] &&
      typeof operation[ReplicaOperationField.BOOTSTRAP_TABLE_METADATA] ===
        OPERATION_WORKFLOW_OWNER_LITERAL.OBJECT
    ) {
      request[ReplicaOperationField.BOOTSTRAP_TABLE_METADATA] =
        operation[ReplicaOperationField.BOOTSTRAP_TABLE_METADATA];
    }
    if (
      operation[ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA] &&
      typeof operation[ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA] ===
        OPERATION_WORKFLOW_OWNER_LITERAL.OBJECT
    ) {
      request[ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA] =
        operation[ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA];
    }
    if (operation[ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]) {
      request[ReplicaOperationField.BOOTSTRAP_MEMBERSHIP] =
        operation[ReplicaOperationField.BOOTSTRAP_MEMBERSHIP];
    }
    if (placementBootstrapDeliveryExpired(
      this, operation, replaceRemoveDispatchPhase, hasDurableCreateDispatchTuple(operation))) {
      return this.buildSkippedOperationResult(
        OPERATION_WORKFLOW_OWNER_REASON.OPERATION_NOT_DISPATCHABLE, operation.operationId,
      );
    }
    let response;
    let transport = null;
    let retainedCreateDeliveryResolution = null;
    let createSendIdentity = null;
    const strandedRemovePreimage = captureStrandedRemovePreimage(operation);
    try {
      const {delivery, wait} = await deliverAdmittedOperationEffect(
        this, operation, target, request, dispatchNodeId, removalEffectTurn,
        readinessEntryLevel, options?.routineCreateRearmWake === true,
        (createReceipt) => {
          const observe = logSendOperationAttempt(this, operation, {
            operationId: operation.operationId, target, type: messageType, entityType,
            entityId, replaceRemovePhase: replaceRemoveDispatchPhase,
            ...(createReceipt ? {
              createReceipt,
              boundary: options?.boundary ?? null,
              cause: options?.cause ?? null,
              dispatchWake: options?.dispatchWake ?? null,
            } : {}),
          });
          if (observe) {
            createSendIdentity = {
              operationId: operation.operationId, workflowStep: operation.workflowStep,
              targetNodeId: dispatchNodeId, attemptToken: createReceipt.attemptToken,
            };
          }
          return this.deliverReplicaOperationRequest(operation, target, request, dispatchNodeId);
        });
      if (wait) return wait;
      transport = deliveryTransportOf(delivery);
      response = deliveryAnswerOf(delivery) ?? {};
    } catch (error) {
      logCreateDispatchOutcome(this, createSendIdentity, null, null, error);
      if (strandedRemovePreimage) {
        return resolveStrandedRemoveReply(this, operation, null, strandedRemovePreimage);
      }
      const errorMsg = this.normalizeErrorMessage(
        error,
        REBALANCE_COORDINATOR_ERROR_MSG.MESSAGE_NOT_ACKED,
      );
      const ambiguousCreateResult =
        await resolveAmbiguousCreateDeliveryFailure(
          this,
          operation,
          error,
          replaceRemoveDispatchPhase,
        );
      if (ambiguousCreateResult) {
        if (!isRetainedCreateDeliveryResolution(ambiguousCreateResult)) {
          return ambiguousCreateResult;
        }
        retainedCreateDeliveryResolution = ambiguousCreateResult;
        operation = ambiguousCreateResult.operation;
        response = ambiguousCreateResult.response;
      }
      if (!retainedCreateDeliveryResolution &&
          this.deferDispatchRetry(operation, error)) {
        return this.buildSkippedOperationResult(
          REBALANCER_SKIP_REASON.DEFERRED_RETRY_PENDING,
          operation.operationId,
          {
            error: errorMsg,
          },
        );
      }
      if (!retainedCreateDeliveryResolution) {
        return settleDispatchFailure(this, operation, errorMsg);
      }
    }
    if (transport) logCreateDispatchOutcome(this, createSendIdentity, transport, response, null);
    if (
      !retainedCreateDeliveryResolution &&
      response?.success === false &&
      response?.reason === REBALANCER_SKIP_REASON.DEFERRED_RETRY_PENDING
    ) {
      return response;
    }
    if (!retainedCreateDeliveryResolution &&
        !isDeliveredTransportDeliveryOutcome(transport)) {
      if (strandedRemovePreimage) {
        return resolveStrandedRemoveReply(this, operation, null, strandedRemovePreimage);
      }
      const errorLike = transport;
      const errorMsg = this.normalizeErrorMessage(
        errorLike,
        REBALANCE_COORDINATOR_ERROR_MSG.MESSAGE_NOT_ACKED,
      );
      const ambiguousCreateResult =
        await resolveAmbiguousCreateDeliveryFailure(
          this,
          operation,
          errorLike,
          replaceRemoveDispatchPhase,
        );
      if (ambiguousCreateResult) {
        if (!isRetainedCreateDeliveryResolution(ambiguousCreateResult)) {
          return ambiguousCreateResult;
        }
        retainedCreateDeliveryResolution = ambiguousCreateResult;
        operation = ambiguousCreateResult.operation;
        response = ambiguousCreateResult.response;
      }
      if (!retainedCreateDeliveryResolution &&
          this.deferDispatchRetry(operation, errorLike)) {
        return this.buildSkippedOperationResult(
          REBALANCER_SKIP_REASON.DEFERRED_RETRY_PENDING,
          operation.operationId,
          {
            error: errorMsg,
          },
        );
      }
      if (!retainedCreateDeliveryResolution) {
        return settleDispatchFailure(this, operation, errorMsg);
      }
    }
    while (true) {
      const retainedCreateDelivery = this.retainDeliveredCreateProgress(
        operation,
        response,
        replaceRemoveDispatchPhase,
      );
      if (retainedCreateDeliveryResolution) {
        if (!retainedCreateDelivery) {
          scheduleUnretainedCreateDelivery(this, operation);
        }
        await reconcileRetainedCreateDeliveryStep(
          this,
          operation,
          response,
          replaceRemoveDispatchPhase,
        );
        return retainedCreateDeliveryResolution.result;
      }
      const stranded = await resolveStrandedRemoveReply(
        this, operation, response, strandedRemovePreimage);
      if (stranded) return stranded;
      const reconciled = await this._handleDispatchResponse(
        operation,
        response,
        replaceRemoveDispatchPhase,
      );
      if (!isRetainedCreateDeliveryResolution(reconciled)) {
        return reconciled;
      }
      retainedCreateDeliveryResolution = reconciled;
      operation = reconciled.operation;
      response = reconciled.response;
    }
  },
  async _handleDispatchResponse(operation, response, replaceRemovePhase) {
    this.clearDispatchRetry(operation?.operationId);
    if (operation?.type === OperationType.GROWTH_PROMOTE) {
      const growthReconciled = await reconcileGrowthPromoteDispatchResponse(
        this,
        operation,
        response,
      );
      if (growthReconciled) {
        return growthReconciled;
      }
    }
    if (response.status === ReplicaOperationResponseStatus.INITIATED ||
        response.status === ReplicaOperationResponseStatus.IN_PROGRESS) {
      if (response.status === ReplicaOperationResponseStatus.IN_PROGRESS &&
          await this.reconcileCreateInProgressDispatchResponse(
            operation, response, replaceRemovePhase)) {
        return this.buildSuccessfulOperationResult(operation.operationId, {
          status: OPERATION_WORKFLOW_OWNER_LITERAL.IN_PROGRESS,
        });
      }
      if (isReplaceRemovalIntentDurable(operation)) {
        return this.runReplaceStoppingOwner(operation);
      }
      const nextStep = (operation.type === OperationType.REMOVE ||
        (operation.type === OperationType.REPLACE && replaceRemovePhase)) ?
        WORKFLOW_STEP.STOPPING : WORKFLOW_STEP.CREATING;
      if (operation.workflowStep !== nextStep) {
        const progress = await this.updateStep(operation, nextStep);
        if (!didOperationReconcileAdvanceOrComplete(progress)) {
          return this.buildSkippedOperationResult(progress, operation.operationId);
        }
      }
      return this.buildSuccessfulOperationResult(operation.operationId, {
        status: OPERATION_WORKFLOW_OWNER_LITERAL.IN_PROGRESS,
      });
    }
    if (response.status === ReplicaOperationResponseStatus.ALREADY_EXISTS) {
      if (
        operation.type === OperationType.ADD ||
        (operation.type === OperationType.REPLACE && !replaceRemovePhase)
      ) {
        return this.handleCreatePhaseSatisfiedResponse(
          operation,
          ReplicaOperationResponseStatus.ALREADY_EXISTS,
        );
      }
      if (
        operation.type === OperationType.REMOVE ||
        (operation.type === OperationType.REPLACE && replaceRemovePhase)
      ) {
        return this.handleStopPhaseSatisfiedResponse(
          operation, ReplicaOperationResponseStatus.ALREADY_EXISTS,
          buildStopResponseCompletionOptions(response));
      }
      return this.buildTerminalOperationDispatchResult(await this.completeOperation(operation), {
        operationId: operation.operationId, status: ReplicaOperationResponseStatus.ALREADY_EXISTS,
      });
    }
    if (response.status === ReplicaOperationResponseStatus.COMPLETED) {
      if (
        operation.type === OperationType.ADD ||
        (operation.type === OperationType.REPLACE && !replaceRemovePhase)
      ) {
        return this.handleCreatePhaseSatisfiedResponse(
          operation,
          ReplicaOperationResponseStatus.COMPLETED,
        );
      }
      if (
        operation.type === OperationType.REMOVE ||
        (operation.type === OperationType.REPLACE && replaceRemovePhase)
      ) {
        return this.handleStopPhaseSatisfiedResponse(
          operation, ReplicaOperationResponseStatus.COMPLETED,
          buildStopResponseCompletionOptions(response));
      }
      return this.buildTerminalOperationDispatchResult(await this.completeOperation(operation), {
        operationId: operation.operationId, status: ReplicaOperationResponseStatus.COMPLETED,
      });
    }
    if (
      response.status === ReplicaOperationResponseStatus.NOT_FOUND &&
      (operation.type === OperationType.REMOVE ||
        (operation.type === OperationType.REPLACE && replaceRemovePhase))
    ) {
      return this.handleStopPhaseSatisfiedResponse(
        operation, ReplicaOperationResponseStatus.NOT_FOUND,
        buildStopResponseCompletionOptions(response));
    }
    const errorLike = resolveDispatchDeliveryErrorLike(response);
    const errorMsg = this.normalizeErrorMessage(errorLike, 'Unknown error');
    const ambiguousCreateResult =
      await resolveAmbiguousCreateDeliveryFailure(
        this,
        operation,
        errorLike,
        replaceRemovePhase,
      );
    if (ambiguousCreateResult) {
      return ambiguousCreateResult;
    }
    if (this.deferDispatchRetry(operation, errorLike)) {
      return this.buildSkippedOperationResult(
        REBALANCER_SKIP_REASON.DEFERRED_RETRY_PENDING,
        operation.operationId,
        {
          error: errorMsg,
        },
      );
    }
    return settleDispatchFailure(this, operation, errorMsg);
  },
  buildCreateSatisfiedReplaceResumeDecision(operation) {
    const operationId = operation?.operationId || null;
    const replaceRemovePhase =
      this.repository.isReplaceRemovePhase(operation);
    const locallyOwned =
      Boolean(operation) && this.repository.isOperationLocallyOwned(operation);
    const stoppingCommitted = operationId ?
      this.operationWorkflowCoordinator.isTransitionIdempotent(
        operationId,
        WORKFLOW_STEP.STOPPING,
      ) :
      false;
    const safetyRetryArmed = operationId ?
      this.safetyDeferredRetryTimerByOperationId.has(operationId) :
      false;
    const dispatchRetryArmed = operationId ?
      this.dispatchRetryTimerByOperationId.has(operationId) :
      false;
    const activeReplaceRetryArmed = operationId ?
      this.priorityActiveReplaceRetryTimerByOperationId.has(operationId) :
      false;
    const transitionRetryArmed =
      Boolean(operationId) &&
      (this.transitionRetryTimerByOperationId.has(operationId) ||
        this.hasActiveTransitionRetryGrace(operationId));
    const shouldResume =
      replaceRemovePhase &&
      locallyOwned &&
      !stoppingCommitted &&
      !safetyRetryArmed &&
      !dispatchRetryArmed &&
      !activeReplaceRetryArmed &&
      !transitionRetryArmed;
    return Object.freeze({
      shouldResume,
      replaceRemovePhase,
      locallyOwned,
      stoppingCommitted,
      safetyRetryArmed,
      dispatchRetryArmed,
      activeReplaceRetryArmed,
      transitionRetryArmed,
    });
  },
  ensurePriorityActiveReplaceRetryArmed(operation) {
    const operationId = operation?.operationId || null;
    if (
      operation?.workflowStep !== WORKFLOW_STEP.ACTIVE ||
      operation?.type !== OperationType.REPLACE ||
      !classifySystemPartition({partitionId: operation?.partitionId})
        .priorityControlPlane ||
      !this.repository.isOperationLocallyOwned(operation) ||
      this.safetyDeferredRetryTimerByOperationId.has(operationId) ||
      this.dispatchRetryTimerByOperationId.has(operationId) ||
      this.transitionRetryTimerByOperationId.has(operationId) ||
      this.hasActiveTransitionRetryGrace(operationId) ||
      this.priorityActiveReplaceRetryTimerByOperationId.has(operationId)
    ) {
      return;
    }
    this.logger.warn(
      REBALANCE_COORDINATOR_LOG_MSG.OPERATION_DISPATCH_RETRY_DEFERRED,
      {
        operationId,
        partitionId: operation.partitionId,
        targetNodeId: operation.targetNodeId,
        workflowStep: operation.workflowStep,
        delayMs: DISPATCH_RETRY_DELAY_MS,
        boundary:
          OPERATION_WORKFLOW_OWNER_LITERAL.PRIORITY_ACTIVE_REPLACE_RESUME,
        ...buildHandoffDeferralTransportDiagnostics(this, operation, null),
      },
    );
    const timerHandle = this.setTimeoutFn(() => {
      this.priorityActiveReplaceRetryTimerByOperationId.delete(operationId);
      if (this.isShuttingDown || !this.isInitialized) {
        return;
      }
      return this.operationWorkflowRunExclusive(
        this.getOperationOwnerSingleFlightKey(operationId),
        async () => {
          const visibilityObservation =
            await this.repository.getOperationByIdVisibilityObservation(
              operationId,
              {
                allowPriorityRecoveryDeferredVisibility: true,
              },
            );
          const currentOperation = this.resolveDeferredRetryVisibleOperation(
            visibilityObservation,
            operation,
          );
          if (
            !currentOperation ||
            this.repository.isOperationTerminal(currentOperation) ||
            !this.repository.isOperationLocallyOwned(currentOperation) ||
            currentOperation.type !== OperationType.REPLACE ||
            currentOperation.workflowStep !== WORKFLOW_STEP.ACTIVE ||
            !classifySystemPartition({
              partitionId: currentOperation.partitionId,
            }).priorityControlPlane
          ) {
            return;
          }
          await this.runOperationOwnerAction(
            OPERATION_OWNER_ACTION.EXECUTE,
            currentOperation,
            {
              boundary:
                OPERATION_WORKFLOW_OWNER_LITERAL
                  .PRIORITY_ACTIVE_REPLACE_RESUME,
              workflowStep: currentOperation.workflowStep,
              partitionId: currentOperation.partitionId || null,
              runInlineWhenOwnerLaneHeld: true,
            },
          );
        },
      ).catch((retryError) => {
        if (
          this.deferTransitionRetry(operationId, retryError, {
            boundary:
              OPERATION_WORKFLOW_OWNER_LITERAL.PRIORITY_ACTIVE_REPLACE_RESUME,
            partitionId: operation?.partitionId || null,
            workflowStep: readStateField(operation?.workflowStep),
            updatedAt: operation?.updatedAt,
            createdAt: operation?.createdAt,
            operationSnapshot: operation,
          })
        ) {
          return;
        }
        this.logger.error(
          REBALANCE_COORDINATOR_LOG_MSG.OPERATION_DISPATCH_RETRY_FAILED,
          {
            operationId,
            partitionId: operation?.partitionId || null,
            workflowStep: readStateField(operation?.workflowStep),
            boundary:
              OPERATION_WORKFLOW_OWNER_LITERAL.PRIORITY_ACTIVE_REPLACE_RESUME,
            error:
              retryError?.message || retryError?.error || String(retryError),
          },
        );
      });
    }, DISPATCH_RETRY_DELAY_MS);
    this.priorityActiveReplaceRetryTimerByOperationId.set(
      operationId,
      timerHandle,
    );
  },
  async reconcileCreateInProgressDispatchResponse(
    operation,
    response,
    replaceRemovePhase = false,
  ) {
    if (
      operation?.type !== OperationType.ADD &&
      (
        operation?.type !== OperationType.REPLACE ||
        replaceRemovePhase === true
      )
    ) {
      return false;
    }
    if (
      typeof this.getObservedOperationRowTargetProgressStatus !==
        'function' ||
      typeof this.applyReconciledReplicaStatus !== 'function'
    ) {
      return false;
    }
    const observedTargetStatus =
      this.resolveCreateInProgressDispatchResponseStatus(
        operation,
        response,
      );
    if (
      !CREATE_IN_PROGRESS_OBSERVED_RECONCILE_STATUSES.has(
        observedTargetStatus,
      )
    ) {
      return false;
    }
    const reconciled = await this.applyReconciledReplicaStatus(
      operation,
      observedTargetStatus,
      {
        cause: OPERATION_WORKFLOW_OWNER_LITERAL.OBSERVED_PROGRESS,
      },
    );
    const didAdvanceOrComplete =
      didOperationReconcileAdvanceOrComplete(reconciled);
    if (
      didAdvanceOrComplete &&
      CREATE_IN_PROGRESS_OBSERVED_RETRY_STATUSES.has(observedTargetStatus)
    ) {
      this.scheduleObservedProgressRetry(
        operation.operationId,
        SYSTEM_TABLE_NAME.SERVICES,
        OPERATION_WORKFLOW_OWNER_LITERAL.SYNTHETIC_UPSERT,
      );
    }
    return didAdvanceOrComplete;
  },
  resolveCreateInProgressDispatchResponseStatus(operation, response) {
    const responseReplicaStatus =
      response?.[ReplicaOperationField.REPLICA_STATUS];
    if (
      CREATE_IN_PROGRESS_OBSERVED_RECONCILE_STATUSES.has(
        responseReplicaStatus,
      )
    ) {
      return responseReplicaStatus;
    }
    return this.getObservedOperationRowTargetProgressStatus(operation);
  },
  async handleCreatePhaseSatisfiedResponse(operation, responseStatus) {
    return reconcileSatisfiedCreateResponse(this, operation, responseStatus);
  },
};
const {
  _handleDispatchResponse, awaitReplicaOperationDispatchDeadline,
  buildCreateSatisfiedReplaceResumeDecision, buildReplicaOperationDispatchOptions,
  deliverReplicaOperationRequest, ensurePriorityActiveReplaceRetryArmed,
  executeOperation, executeOperationFromReconcilePath, executeOperationInternal,
  handleCreatePhaseSatisfiedResponse, reconcileCreateInProgressDispatchResponse,
  resolveCreateInProgressDispatchResponseStatus, shouldBoundReplicaOperationDispatch,
} = DISPATCH_RESPONSE_RECONCILE_METHODS;
export {
  _handleDispatchResponse, awaitReplicaOperationDispatchDeadline,
  buildCreateSatisfiedReplaceResumeDecision, buildReplicaOperationDispatchOptions,
  buildReplicaOperationDispatchTimeoutError, deliverReplicaOperationRequest,
  ensurePriorityActiveReplaceRetryArmed, executeOperation,
  executeOperationFromReconcilePath, executeOperationInternal,
  handleCreatePhaseSatisfiedResponse, reconcileCreateInProgressDispatchResponse,
  resolveCreateInProgressDispatchResponseStatus, shouldBoundReplicaOperationDispatch,
};
