import {throwIfCancellationRequested} from './query-cancellation.js';
import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';
import {
  createTimeoutBudgetError, getRemainingBudgetMs, TIMEOUT_BUDGET_CLASSIFICATION,
} from '../control-plane/timeout-budget.js';
import {
  buildSchemaProvisioningChildIntent,
} from './schema-provisioning-child-intent.js';
import {provePlacementFounders} from
  '../partition/partition-placement-founder-proof.js';
import {WORKFLOW_STEP} from '../constants/workflow.js';
import {
  REPLICA_OPERATION_SUPERSEDED_STATUS,
  ReplicaStatus,
} from '../rebalancer/replica-operation-progress.js';
import {
  isBootstrapTopologyDispatchDeferred,
  readOriginalCreateBootstrapMembership,
  readOriginalCreatePlacementAdmission,
} from '../rebalancer/replica-status.js';
import {OPERATION_OWNER_TURN_POLICY} from '../rebalancer/operation-owner-turn-policy.js';
import {REBALANCER_SKIP_REASON} from '../rebalancer/rebalancer-constants.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_STRING = 'string';
const LOCAL_STR_PARTITION_PROVISIONING = 'partition_provisioning';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_STR_SEMI_SPACE = '; ';
const LOCAL_STR_WARN = 'warn';
const LOCAL_STR_ADMISSION_REENTER_CODE = 'OPERATION_CREATION_ADMISSION_REENTER';
const LOCAL_STR_PLANNING_IDENTITY_CHANGED = 'readiness_planning_identity_changed';
const PROMISE_REJECTED_STATUS = 'rejected';
const PROVEN_FOUNDING_COHORT_STATE = Object.freeze({FOUNDED: 'founded', ABSENT: 'absent'});
const ABSENT_PROVEN_FOUNDING_COHORT = Object.freeze({
  state: PROVEN_FOUNDING_COHORT_STATE.ABSENT, viableNodeIds: Object.freeze([]),
});
const DEAD_FOUNDING_OPERATION_STATUSES = Object.freeze(new Set([
  ReplicaStatus.FAILED, ReplicaStatus.REMOVING,
  ReplicaStatus.REMOVED, REPLICA_OPERATION_SUPERSEDED_STATUS,
]));
const DEAD_FOUNDING_WORKFLOW_STEPS = Object.freeze(new Set([
  WORKFLOW_STEP.FAILED, WORKFLOW_STEP.STOPPING,
  WORKFLOW_STEP.REMOVED, WORKFLOW_STEP.SUPERSEDED,
]));

function isViableFounderOperation(operation) {
  return !DEAD_FOUNDING_OPERATION_STATUSES.has(operation?.status) &&
    !DEAD_FOUNDING_WORKFLOW_STEPS.has(operation?.workflowStep);
}

function resolveFoundingWorkflowId(options = {}) {
  const schemaJobId = options?.schemaJobId;
  const partitionWorkflowId = options?.partitionWorkflowId;
  const workflowId = schemaJobId ?? partitionWorkflowId;
  if ((schemaJobId != null && partitionWorkflowId != null) ||
      typeof workflowId !== LOCAL_STR_STRING ||
      workflowId.trim().length === 0) {
    return null;
  }
  return workflowId;
}

function seedProvenFoundedProbeTargets(provenFoundedNodeIds, routableNodeIdSet) {
  const checked = [];
  const founded = [];
  for (const targetNodeId of provenFoundedNodeIds) {
    if (!routableNodeIdSet.has(targetNodeId)) {
      checked.push(targetNodeId);
      founded.push(targetNodeId);
    }
  }
  return {
    checkedTargetNodeIds: checked,
    admittedTargetNodeIds: founded,
  };
}

function collectProvenFounderCohort(operations, partitionId, foundingIntentId) {
  const matching = operations
    .map((operation) => ({
      ...operation,
      bootstrapMembership: readOriginalCreateBootstrapMembership(operation.stepsHistory),
      admission: readOriginalCreatePlacementAdmission(operation.stepsHistory),
    }))
    .filter((operation) => operation.admission?.foundingIntentId === foundingIntentId);
  if (!provePlacementFounders(matching, {partitionId, foundingIntentId})) {
    return ABSENT_PROVEN_FOUNDING_COHORT;
  }
  const viableNodeIds = [...new Set(
    matching
      .filter(isViableFounderOperation)
      .map((operation) => operation.targetNodeId)
      .filter(Boolean),
  )];
  return Object.freeze({
    state: PROVEN_FOUNDING_COHORT_STATE.FOUNDED,
    viableNodeIds: Object.freeze(viableNodeIds),
  });
}

function isPlanningIdentityChangedRejection(rejection) {
  const blocking = Array.isArray(rejection?.blockingReasons) ?
    rejection.blockingReasons : [];
  const reasons = Array.isArray(rejection?.reasonCodes) ?
    rejection.reasonCodes : [];
  const combined = [...blocking, ...reasons];
  return combined.length > 0 &&
    combined.every((code) => code === LOCAL_STR_PLANNING_IDENTITY_CHANGED);
}

const {
  CONTROL_PLANE_MUTATION_WORK_CLASS,
  OperationType,
  PROVISIONING_REJECTION_DETAIL_LIMIT,
  PROVISIONING_REJECTION_REASON_UNKNOWN,
  PROVISIONING_REJECTION_SUMMARY_NONE,
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_LOG_MSG,
  SERVICE_TYPE,
} = SQL_QUERY_ENGINE_SHARED;

class SQLQueryEngineProvisioningAdmissionMethods {
  /**
   * Return true when one create-operation error was denied by admission.
   * @param {Error} error
   * @return {boolean}
   * @private
   */
  isProvisioningAdmissionDeniedError(error) {
    if (!error || typeof error !== LOCAL_STR_OBJECT) {
      return false;
    }
    const admissionResult = error.admissionResult;
    if (!admissionResult || typeof admissionResult !== LOCAL_STR_OBJECT) {
      return false;
    }
    return admissionResult.allowed === false;
  }

  /**
   * Normalize one list of admission reason entries to reason-code strings.
   * @param {Array<*>} reasonEntries
   * @return {string[]}
   * @private
   */
  normalizeProvisioningReasonCodes(reasonEntries) {
    if (!Array.isArray(reasonEntries)) {
      return [];
    }
    const reasonCodes = [];
    const seenReasonCodes = new Set();
    for (const reasonEntry of reasonEntries) {
      const normalizedReason = String(
        reasonEntry?.code || reasonEntry?.reason || reasonEntry || '',
      );
      if (!normalizedReason || seenReasonCodes.has(normalizedReason)) {
        continue;
      }
      seenReasonCodes.add(normalizedReason);
      reasonCodes.push(normalizedReason);
      if (reasonCodes.length >= PROVISIONING_REJECTION_DETAIL_LIMIT) {
        break;
      }
    }
    return reasonCodes;
  }

  /**
   * Build one structured provisioning rejection payload.
   * @param {string} targetNodeId
   * @param {Error} error
   * @return {Object}
   * @private
   */
  createProvisioningTargetRejection(targetNodeId, error) {
    const admissionResult = error?.admissionResult || null;
    const ineligibleNode = admissionResult?.ineligibleNodes?.[0] || null;
    const blockingReasons = this.normalizeProvisioningReasonCodes(
      admissionResult?.blockingReasons,
    );
    const reasonCodes = this.normalizeProvisioningReasonCodes(
      ineligibleNode?.reasonCodes,
    );
    return {
      targetNodeId,
      decisionType: admissionResult?.decisionType || null,
      blockingReasons,
      reasonCodes,
      nodeSummary: ineligibleNode?.nodeSummary || null,
      readinessSnapshot:
        admissionResult?.readinessSnapshots?.[targetNodeId] || null,
      message: error?.message || null,
    };
  }

  /**
   * Emit one structured target-rejection warning entry.
   * @param {string} partitionId
   * @param {string} targetNodeId
   * @param {Object} rejection
   * @return {void}
   * @private
   */
  logProvisioningTargetRejection(partitionId, targetNodeId, rejection) {
    this.logger.warn(QUERY_LOG_MSG.TABLE_PARTITION_TARGET_NODE_REJECTED, {
      partitionId,
      targetNodeId,
      decisionType: rejection?.decisionType || null,
      blockingReasons: Array.isArray(rejection?.blockingReasons) ?
        rejection.blockingReasons :
        [],
      reasonCodes: Array.isArray(rejection?.reasonCodes) ?
        rejection.reasonCodes :
        [],
      nodeSummary: rejection?.nodeSummary || null,
      readinessSnapshot: rejection?.readinessSnapshot || null,
      message: rejection?.message || null,
    });
  }

  /**
   * Summarize rejected target nodes for compact error messages.
   * @param {Object[]} rejectedTargetNodePlans
   * @return {string}
   * @private
   */
  summarizeProvisioningTargetRejections(rejectedTargetNodePlans) {
    if (
      !Array.isArray(rejectedTargetNodePlans) ||
      rejectedTargetNodePlans.length === 0
    ) {
      return PROVISIONING_REJECTION_SUMMARY_NONE;
    }

    const summaryEntries = [];
    for (const rejection of rejectedTargetNodePlans) {
      const targetNodeId = String(rejection?.targetNodeId || '');
      if (!targetNodeId) {
        continue;
      }
      const reasonCodes = [];
      for (const reasonCode of [
        ...(Array.isArray(rejection?.blockingReasons) ?
          rejection.blockingReasons :
          []),
        ...(Array.isArray(rejection?.reasonCodes) ? rejection.reasonCodes : []),
      ]) {
        const normalizedReasonCode = String(reasonCode || '');
        if (
          !normalizedReasonCode ||
          reasonCodes.includes(normalizedReasonCode)
        ) {
          continue;
        }
        reasonCodes.push(normalizedReasonCode);
        if (reasonCodes.length >= PROVISIONING_REJECTION_DETAIL_LIMIT) {
          break;
        }
      }
      const reasonSummary =
        reasonCodes.length > 0 ?
          reasonCodes.join(',') :
          PROVISIONING_REJECTION_REASON_UNKNOWN;
      summaryEntries.push(`${targetNodeId}:${reasonSummary}`);
      if (summaryEntries.length >= PROVISIONING_REJECTION_DETAIL_LIMIT) {
        break;
      }
    }

    return summaryEntries.length > 0 ?
      summaryEntries.join(LOCAL_STR_SEMI_SPACE) :
      PROVISIONING_REJECTION_SUMMARY_NONE;
  }

  /**
   * Throw one canonical insufficient-targets provisioning error.
   * @param {Object} details
   * @return {never}
   * @private
   */
  throwProvisioningInsufficientTargets(details) {
    const rejectionSummary = this.summarizeProvisioningTargetRejections(
      details?.rejectedTargetNodePlans,
    );
    this.logger.error(
      QUERY_LOG_MSG.TABLE_PARTITION_PROVISION_INSUFFICIENT_TARGETS,
      {
        partitionId: details?.partitionId || null,
        targetReplicaCount: details?.targetReplicaCount || null,
        minimumRoutableReplicaCount:
          details?.minimumRoutableReplicaCount || null,
        candidateTargetNodeIds: Array.isArray(details?.candidateTargetNodeIds) ?
          details.candidateTargetNodeIds :
          [],
        existingRoutableNodeIds: Array.isArray(details?.existingRoutableNodeIds) ?
          details.existingRoutableNodeIds :
          [],
        plannedTargetNodeIds: Array.isArray(details?.plannedTargetNodeIds) ?
          details.plannedTargetNodeIds :
          [],
        rejectedTargets: Array.isArray(details?.rejectedTargetNodePlans) ?
          details.rejectedTargetNodePlans :
          [],
        rejectionSummary,
      },
    );
    const error = new Error(
      QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_INSUFFICIENT_TARGETS_PREFIX +
        String(details?.partitionId || '') +
        `: required=${details?.minimumRoutableReplicaCount || 0}, ` +
        `provisionable=${details?.maximumProvisionableReplicaCount || 0}, ` +
        `target=${details?.targetReplicaCount || 0}, ` +
        `rejected=${rejectionSummary}`,
    );
    if (details?.retryable === true) {
      error.code =
        QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE;
    }
    throw error;
  }

  /**
   * Mark provisional planning operations as failed before dispatch.
   * @param {string} partitionId
   * @param {Object[]} operations
   * @param {string} reason
   * @return {Promise<void>}
   * @private
   */
  async abortProvisioningPlanningOperations(partitionId, operations, reason) {
    if (!Array.isArray(operations) || operations.length === 0) {
      return;
    }

    this.logger.warn(QUERY_LOG_MSG.TABLE_PARTITION_PROVISION_ABORT_PENDING, {
      partitionId,
      operationCount: operations.length,
      reason,
    });

    for (const operation of operations) {
      if (!operation || typeof operation !== LOCAL_STR_OBJECT) {
        continue;
      }
      try {
        await this.rebalanceCoordinator.failOperation(operation, reason, {
          logLevel: LOCAL_STR_WARN,
        });
      } catch (error) {
        this.logger.error(
          QUERY_LOG_MSG.TABLE_PARTITION_PROVISION_ABORT_FAILED,
          {
            partitionId,
            operationId: operation?.operationId || null,
            error: error?.message || String(error),
          },
        );
      }
    }
  }

  /**
   * Return true when the coordinator can probe provisioning admission
   * without creating replica-operation rows.
   * @return {boolean}
   * @private
   */
  supportsProvisioningAdmissionPrecheck() {
    return (
      !!this.rebalanceCoordinator &&
      typeof this.rebalanceCoordinator.checkProvisioningAdmission === LOCAL_STR_FUNCTION
    );
  }

  assertProvisioningAttemptBudget(timeoutBudget) {
    if (!timeoutBudget ||
        getRemainingBudgetMs(timeoutBudget, {now: this.nowFn}) !== 0) {
      return;
    }
    const error = createTimeoutBudgetError({
      message: QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_DEADLINE_EXHAUSTED,
      budget: timeoutBudget,
      classification: TIMEOUT_BUDGET_CLASSIFICATION.ABSOLUTE_DEADLINE_EXHAUSTED,
      nestedOperation: LOCAL_STR_PARTITION_PROVISIONING,
      now: this.nowFn,
    });
    error.code = error.errorCode;
    throw error;
  }

  async probeProvisioningTargetAdmissionOnce({
    partitionId, targetNodeId, childIntent, timeoutBudget, cancellationToken,
  }) {
    throwIfCancellationRequested(cancellationToken);
    this.assertProvisioningAttemptBudget(timeoutBudget);
    let decision;
    try {
      decision = await this.rebalanceCoordinator.checkProvisioningAdmission({
        type: OperationType.ADD,
        partitionId,
        entityType: SERVICE_TYPE.PARTITION,
        entityId: partitionId,
        nodeId: targetNodeId,
        controlPlaneMutationWorkClass:
          CONTROL_PLANE_MUTATION_WORK_CLASS.INTERACTIVE,
        ...childIntent,
      });
    } catch (error) {
      if (!this.isProvisioningAdmissionDeniedError(error)) {
        throw error;
      }
      decision = {allowed: false, admissionResult: error.admissionResult, error};
    }
    throwIfCancellationRequested(cancellationToken);
    this.assertProvisioningAttemptBudget(timeoutBudget);

    if (decision?.allowed === true) {
      return decision;
    }
    if (decision?.allowed === false) {
      return {
        allowed: false,
        rejection: this.createProvisioningTargetRejection(targetNodeId, {
          admissionResult: decision.admissionResult,
          message: decision.error?.message,
        }),
      };
    }
    const error = new Error(`Provisioning admission unavailable for ${targetNodeId}`);
    error.code = QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE;
    throw error;
  }

  async readProvisioningTargetAdmission(options) {
    const outcome = await this.probeProvisioningTargetAdmissionOnce(options);
    if (outcome.allowed === false &&
        isPlanningIdentityChangedRejection(outcome.rejection)) {
      return this.probeProvisioningTargetAdmissionOnce(options);
    }
    return outcome;
  }

  async resolveProvenWorkflowFoundedCohort(partitionId, options = {}) {
    const coordinator = this.rebalanceCoordinator;
    if (coordinator?.placementAdmissionEnabled !== true) {
      return ABSENT_PROVEN_FOUNDING_COHORT;
    }
    const workflowId = resolveFoundingWorkflowId(options);
    const repository = coordinator.repository;
    if (!workflowId || !repository) {
      return ABSENT_PROVEN_FOUNDING_COHORT;
    }
    const operations = await repository.getRequiredOperationsByEntity(
      SERVICE_TYPE.PARTITION,
      partitionId,
    );
    return collectProvenFounderCohort(
      operations, partitionId, `${workflowId}:${partitionId}`,
    );
  }

  async selectProvenWorkflowFoundedCohort(
    supportsAdmissionPrecheck, admissionConvergence, partitionId, context,
  ) {
    if (!supportsAdmissionPrecheck) {
      return ABSENT_PROVEN_FOUNDING_COHORT;
    }
    if (admissionConvergence?.provenFoundedCohortState ===
        PROVEN_FOUNDING_COHORT_STATE.FOUNDED) {
      return {
        state: PROVEN_FOUNDING_COHORT_STATE.FOUNDED,
        viableNodeIds: this.normalizeTargetNodeIds(
          admissionConvergence.provenFoundedNodeIds,
        ),
      };
    }
    if (admissionConvergence) {
      return ABSENT_PROVEN_FOUNDING_COHORT;
    }
    return this.resolveProvenWorkflowFoundedCohort(partitionId, context);
  }

  async admitProvenWorkflowFoundedTargets({
    supportsAdmissionPrecheck, admissionConvergence, candidateTargetNodeIds,
    partitionId, context, routableNodeIdSet, precheckedTargetNodeIds, admittedTargetNodeIds,
  }) {
    const provenCohort = await this.selectProvenWorkflowFoundedCohort(
      supportsAdmissionPrecheck, admissionConvergence, partitionId, context,
    );
    if (provenCohort.state !== PROVEN_FOUNDING_COHORT_STATE.FOUNDED) {
      return {
        state: PROVEN_FOUNDING_COHORT_STATE.ABSENT,
        remainingCandidates: candidateTargetNodeIds,
      };
    }
    const alreadyAdmitted = new Set(admittedTargetNodeIds);
    for (const foundedNodeId of provenCohort.viableNodeIds) {
      if (!routableNodeIdSet.has(foundedNodeId) && !alreadyAdmitted.has(foundedNodeId)) {
        alreadyAdmitted.add(foundedNodeId);
        precheckedTargetNodeIds.add(foundedNodeId);
        admittedTargetNodeIds.push(foundedNodeId);
      }
    }
    return {
      state: PROVEN_FOUNDING_COHORT_STATE.FOUNDED,
      remainingCandidates: Object.freeze([]),
    };
  }

  /**
   * Probe provisioning admission for one candidate target cohort.
   * @param {Object} options
   * @param {string} options.partitionId
   * @param {string[]} options.targetNodeIds
   * @return {Promise<Object>}
   * @private
   */
  async probeProvisioningTargetAdmission(options = {}) {
    const partitionId = String(options.partitionId || '');
    const targetNodeIds = this.normalizeTargetNodeIds(options.targetNodeIds);
    const existingRoutableNodeIds = this.getRoutablePartitionServiceNodeIds(
      partitionId, options.routingReadinessDimension,
    );
    const routableNodeIdSet = new Set(existingRoutableNodeIds);
    const candidateTargetNodeIds = targetNodeIds.filter(
      (targetNodeId) => !routableNodeIdSet.has(targetNodeId),
    );

    if (!this.supportsProvisioningAdmissionPrecheck()) {
      return {
        existingRoutableNodeIds,
        candidateTargetNodeIds,
        admittedTargetNodeIds: [...candidateTargetNodeIds],
        rejectedTargetNodePlans: [],
        maximumProvisionableReplicaCount:
          existingRoutableNodeIds.length + candidateTargetNodeIds.length,
      };
    }

    const provenCohort = await this.resolveProvenWorkflowFoundedCohort(
      partitionId, options,
    );
    const isProvenFounded =
      provenCohort.state === PROVEN_FOUNDING_COHORT_STATE.FOUNDED;
    const {
      checkedTargetNodeIds,
      admittedTargetNodeIds,
    } = seedProvenFoundedProbeTargets(provenCohort.viableNodeIds, routableNodeIdSet);
    const {requiredReplicaCount} = options;
    const acceptedTargetPlans = [];
    const rejectedTargetNodePlans = [];
    const remainingCandidates = isProvenFounded ?
      [] :
      candidateTargetNodeIds;
    for (const targetNodeId of remainingCandidates) {
      if (Number.isInteger(requiredReplicaCount) &&
          existingRoutableNodeIds.length + admittedTargetNodeIds.length >=
            requiredReplicaCount) {
        break;
      }
      const admissionDecision = await this.readProvisioningTargetAdmission({
        partitionId,
        targetNodeId,
        childIntent: buildSchemaProvisioningChildIntent(options.schemaJobId, targetNodeId),
        timeoutBudget: options.timeoutBudget,
        cancellationToken: options.cancellationToken,
      });
      checkedTargetNodeIds.push(targetNodeId);
      if (admissionDecision.allowed) {
        admittedTargetNodeIds.push(targetNodeId);
        acceptedTargetPlans.push(Object.freeze({
          targetNodeId,
          operationCreationAdmission:
            admissionDecision.operationCreationAdmission,
        }));
        continue;
      }

      rejectedTargetNodePlans.push(admissionDecision.rejection);
    }

    return {
      existingRoutableNodeIds,
      candidateTargetNodeIds: checkedTargetNodeIds,
      admittedTargetNodeIds,
      admittedTargetPlans: Object.freeze(acceptedTargetPlans),
      rejectedTargetNodePlans,
      provenFoundedCohortState: provenCohort.state,
      provenFoundedNodeIds: provenCohort.viableNodeIds,
      maximumProvisionableReplicaCount:
        existingRoutableNodeIds.length + admittedTargetNodeIds.length,
    };
  }

  /**
   * Probe one child partition bootstrap cohort before split metadata is
   * inserted so managed split can defer instead of creating metadata-only
   * child partitions.
   * @param {Object} options
   * @return {Promise<Object>}
   */
  async probeInitialTablePartitionProvisioning(options = {}) {
    return this.probeProvisioningTargetAdmission(options);
  }

  /**
   * Return true when createOperation failed only because the control-plane
   * planning generation advanced after admission precheck.
   * @param {Error} error
   * @return {boolean}
   * @private
   */
  isPlanningIdentityChangedReentryError(error) {
    if (error?.code !== LOCAL_STR_ADMISSION_REENTER_CODE) {
      return false;
    }
    const reasons = this.normalizeProvisioningReasonCodes(
      error?.reasonCodes || error?.admissionResult?.blockingReasons,
    );
    return reasons.includes(LOCAL_STR_PLANNING_IDENTITY_CHANGED);
  }

  /**
   * Build the createOperation move descriptor for one initial partition target.
   * @param {Object} options
   * @param {Object|null} operationCreationAdmission
   * @return {Object}
   * @private
   */
  buildProvisioningCreateOperationMove(options, operationCreationAdmission) {
    return {
      type: OperationType.ADD,
      partitionId: options.partitionId,
      entityType: SERVICE_TYPE.PARTITION,
      entityId: options.partitionId,
      nodeId: options.targetNodeId,
      operationCreationAdmission: operationCreationAdmission || null,
      controlPlaneMutationWorkClass:
        CONTROL_PLANE_MUTATION_WORK_CLASS.INTERACTIVE,
      // Initial partition provisioning executes these operations inline
      // once the complete bootstrap cohort is stamped. The durable hold is
      // the one dispatch authority until then: the owner's claim refuses a
      // held row on every lane, and the provisioner's hold release is a
      // compare-and-set on the durable held row.
      deferDispatchUntilBootstrapTopology: true,
      operationIntentId: options.childIntent.operationIntentId,
      replicaIntentId: options.childIntent.replicaIntentId,
      parentWorkflowFenceToken: options.parentWorkflowFenceToken,
    };
  }

  /**
   * Refresh provisioning admission for one target after a planning-generation
   * advance while preserving the deterministic child intent identity.
   * @param {Object} options
   * @return {Promise<Object|null>}
   * @private
   */
  async refreshProvisioningOperationAdmission(options) {
    const decision = await this.readProvisioningTargetAdmission(options);
    return decision.allowed ? decision.operationCreationAdmission : null;
  }

  /**
   * Create one initial-provisioning ADD operation, re-entering admission once
   * if a concurrent control-plane CDC event advanced the planning generation.
   * @param {Object} options
   * @return {Promise<Object>}
   * @private
   */
  async createProvisioningOperationWithAdmissionReentry(options) {
    const createWithAdmission = (admission) =>
      this.rebalanceCoordinator.createOperation(
        this.buildProvisioningCreateOperationMove(options, admission),
        {assertFreshCreationAllowed: options.assertFreshCreationAllowed},
      );
    let admission = options.operationCreationAdmission || null;
    try {
      return await createWithAdmission(admission);
    } catch (error) {
      if (
        !options.supportsAdmissionPrecheck ||
        !this.isPlanningIdentityChangedReentryError(error)
      ) {
        throw error;
      }
      admission = await this.refreshProvisioningOperationAdmission(options);
      if (!admission) {
        throw error;
      }
      return createWithAdmission(admission);
    }
  }
}

function isDispatchableFoundingRelease(release, foundedProvisioned) {
  if (release?.released === true) return true;
  if (!foundedProvisioned || release?.reason) return false;
  const op = release?.operation;
  return op?.workflowStep === WORKFLOW_STEP.PENDING &&
    op.completedAt === null && !isBootstrapTopologyDispatchDeferred(op);
}

function createRetryableProvisioningError(message, cause = null) {
  const error = cause ? new Error(message, {cause}) : new Error(message);
  error.code = QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE;
  error.retryable = true;
  error.deferRetry = true;
  return error;
}

function isRemoteOwnedSkippedDispatch(releasedOperation, executionResult) {
  return Boolean(releasedOperation) && executionResult?.skipped === true &&
    executionResult.reason === REBALANCER_SKIP_REASON.OPERATION_OWNED_BY_ANOTHER_NODE;
}

function wakeRemoteFoundingOperationOwner(coordinator, releasedOperation) {
  const wake = coordinator.workflowOwner?.wakeCoordinatorCreatedRemoteOwner;
  return wake ? wake.call(coordinator.workflowOwner, releasedOperation) : Promise.resolve(false);
}

async function settleRemoteOwnerWakes(remoteOwnerWakes, enforceEveryProvisioningOperation) {
  if (remoteOwnerWakes.length === 0) return;
  const outcomes = await Promise.allSettled(remoteOwnerWakes);
  if (!enforceEveryProvisioningOperation) return;
  const rejected = outcomes.find((outcome) => outcome.status === PROMISE_REJECTED_STATUS);
  if (rejected) {
    const msg = typeof rejected.reason?.message === LOCAL_STR_STRING &&
      rejected.reason.message.length > 0 ?
      rejected.reason.message : QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_DISPATCH_FAILED;
    throw createRetryableProvisioningError(msg, rejected.reason);
  }
}

async function releaseAndDispatchProvisioningOperations(
  coordinator, plannedOperations, bootstrapStamp, options,
) {
  const {cancellationToken, foundedProvisioned, enforceEveryProvisioningOperation} = options;
  const holdReleases = await Promise.all(plannedOperations.map((operation) => {
    throwIfCancellationRequested(cancellationToken);
    return coordinator.releaseBootstrapTopologyDispatchHold(operation.operationId, bootstrapStamp);
  }));
  const releasedOperations = plannedOperations.map((operation, idx) => {
    const release = holdReleases[idx];
    if (release?.reason && (enforceEveryProvisioningOperation || foundedProvisioned)) {
      throw createRetryableProvisioningError(
        `Bootstrap dispatch hold release refused for ${operation.operationId}: ${release.reason}`,
      );
    }
    return isDispatchableFoundingRelease(release, foundedProvisioned) ? release.operation : null;
  });
  const executionResults = await Promise.all(releasedOperations.map((releasedOperation) => {
    throwIfCancellationRequested(cancellationToken);
    return releasedOperation ? coordinator.executeOperation(releasedOperation, {
      ownerTurnPolicy: OPERATION_OWNER_TURN_POLICY.RETAIN,
    }) : null;
  }));
  throwIfCancellationRequested(cancellationToken);
  const remoteOwnerWakes = [];
  const metadataWaitReplicaIds = [];
  for (let idx = 0; idx < plannedOperations.length; idx += 1) {
    const releasedOperation = releasedOperations[idx];
    const executionResult = executionResults[idx];
    if (isRemoteOwnedSkippedDispatch(releasedOperation, executionResult)) {
      remoteOwnerWakes.push(wakeRemoteFoundingOperationOwner(coordinator, releasedOperation));
    }
    if (releasedOperation && executionResult &&
        executionResult.success === false && executionResult.skipped !== true) {
      if (enforceEveryProvisioningOperation) {
        throw new Error(typeof executionResult.error === LOCAL_STR_STRING ?
          executionResult.error : QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_DISPATCH_FAILED);
      }
      continue;
    }
    const {replicaId} = plannedOperations[idx];
    if (typeof replicaId === LOCAL_STR_STRING && replicaId.length > 0) {
      metadataWaitReplicaIds.push(replicaId);
    }
  }
  await settleRemoteOwnerWakes(remoteOwnerWakes, enforceEveryProvisioningOperation);
  return metadataWaitReplicaIds;
}

function createSQLQueryEngineProvisioningAdmissionMethods() {
  return Object.fromEntries(Object.entries(
    Object.getOwnPropertyDescriptors(SQLQueryEngineProvisioningAdmissionMethods.prototype),
  ).filter(([name]) => name !== 'constructor'));
}

export {createSQLQueryEngineProvisioningAdmissionMethods, releaseAndDispatchProvisioningOperations};
