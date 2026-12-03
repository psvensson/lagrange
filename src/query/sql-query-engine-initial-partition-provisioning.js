import {provePlacementFounders} from '../partition/partition-placement-founder-proof.js';
import {
  isBootstrapTopologyDispatchDeferred,
  readOriginalCreateBootstrapMembership,
  readOriginalCreatePlacementAdmission,
} from '../rebalancer/replica-status.js';
import {WORKFLOW_STEP} from '../constants/workflow.js';
import {isServeEligibilityAnswerEligible} from '../control-plane/serve-eligibility-owner.js';
import {SQL_QUERY_ENGINE_SHARED} from './sql-query-engine-shared.js';
import {SQLQueryEngineStatementExecution} from './sql-query-engine-statement-execution.js';
import {createSQLQueryEngineProvisioningAdmissionMethods} from
  './sql-query-engine-provisioning-admission-methods.js';
import {resolveQueryCancellationToken, throwIfCancellationRequested} from './query-cancellation.js';
import {OPERATION_OWNER_TURN_POLICY} from '../rebalancer/operation-owner-turn-policy.js';
import {genesisStamp} from '../raft/raft-committed-membership-stamp.js';
import {buildProvisioningCompletionSummary} from './provisioning-completion-summary.js';
import {shouldRetainDurableSchemaPlanningOperations} from './durable-schema-planning-retention.js';
import {buildSchemaProvisioningChildIntent} from './schema-provisioning-child-intent.js';
import {PLACEMENT_RESULT_FIELD, RETAINED_PLACEMENT_ATTEMPT} from
  '../partition/partition-placement-admission-constants.js';
import {buildFoundingAdmissionStatement} from
  '../rebalancer/replica-placement-owner-admission-statement.js';
import {PLACEMENT_OUTCOME, PLACEMENT_REFUSAL} from
  '../rebalancer/replica-placement-owner-constants.js';
import {classifyPlacementClass} from '../rebalancer/replica-placement-owner-order.js';

const PLACEMENT_FOUND_IDENTITY_REQUIRED = 'PLACEMENT_FOUND_IDENTITY_REQUIRED';
const PLACEMENT_FOUND_IDENTITY_ERROR =
  'Founding placement requires one durable workflow and its hosting node';
const FOUND_ENTRY_PREFIX = 'found';
const LOCAL_STR_STRING = 'string';
const PLACEMENT_FOUND_REFUSED_CODE = 'PLACEMENT_FOUND_REFUSED';

function requireFoundingIdentity(context, coordinator) {
  const schemaJobId = context?.schemaJobId;
  const partitionWorkflowId = context?.partitionWorkflowId;
  const workflowId = schemaJobId ?? partitionWorkflowId;
  const sourceNodeId = coordinator.nodeId;
  if ((schemaJobId != null && partitionWorkflowId != null) ||
      !isNonemptyIdentity(workflowId) || !isNonemptyIdentity(sourceNodeId)) {
    const error = new Error(PLACEMENT_FOUND_IDENTITY_ERROR);
    error.code = PLACEMENT_FOUND_IDENTITY_REQUIRED;
    throw error;
  }
  return {workflowId, sourceNodeId};
}

function isNonemptyIdentity(value) {
  return typeof value === LOCAL_STR_STRING && value.length > 0 && value.trim() === value;
}

function isFoundingPlacementAccepted(answer, result, foundingIntentId) {
  if (answer?.committed !== true || answer[RETAINED_PLACEMENT_ATTEMPT] ||
      !result || !Array.isArray(result.operationIds) ||
      result.operationIds.length === 0) {
    return false;
  }
  if (result.outcome === PLACEMENT_OUTCOME.ADMITTED) {
    return true;
  }
  return result.outcome === PLACEMENT_OUTCOME.REFUSED &&
    result.reason === PLACEMENT_REFUSAL.ALREADY_FOUNDED &&
    result.foundingIntentId === foundingIntentId;
}

function throwFoundingPlacementError(partitionId, answer, result) {
  const failureCode = result?.reason || PLACEMENT_FOUND_REFUSED_CODE;
  const error = new Error(
    `Founding placement admission refused for ${partitionId}: ${failureCode}`,
  );
  error.code = failureCode;
  error.failureCode = failureCode;
  error.entryId = answer?.entryId || null;
  error.placementResult = result || null;
  error.admissionAnswer = answer || null;
  throw error;
}

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_OBJECT = 'object';
const LOCAL_NUM_ONE_THOUSAND = 1000;
const LOCAL_STR_DISPATCH_OPERATIONS = 'dispatch_operations';
const LOCAL_STR_WAIT_REPLICA_METADATA = 'wait_replica_metadata';
const LOCAL_STR_WAIT_MINIMUM_REPLICA_METADATA = 'wait_minimum_replica_metadata';

const {
  OWNER_CONTRACT_NEXT_ACTION,
  OWNER_CONTRACT_STATE,
  QUERY_ERROR_CODE,
  QUERY_ERROR_MSG,
  QUERY_LOG_MSG,
  ReplicaOperationField,
  SERVICE_TYPE,
  getRemainingBudgetMs,
} = SQL_QUERY_ENGINE_SHARED;

function isDispatchableFoundingRelease(release, foundedProvisioned) {
  if (release?.released === true) return true;
  if (!foundedProvisioned || release?.reason) return false;
  const op = release?.operation;
  return op?.workflowStep === WORKFLOW_STEP.PENDING &&
    op.completedAt === null &&
    !isBootstrapTopologyDispatchDeferred(op);
}

async function releaseAndDispatchProvisioningOperations(
  coordinator, plannedOperations, bootstrapStamp, options,
) {
  const {cancellationToken, foundedProvisioned, enforceEveryProvisioningOperation} = options;
  const holdReleases = await Promise.all(plannedOperations.map((operation) => {
    throwIfCancellationRequested(cancellationToken);
    return coordinator.releaseBootstrapTopologyDispatchHold(operation.operationId, bootstrapStamp);
  }));
  const releasedOperations = plannedOperations.map((_op, idx) =>
    (isDispatchableFoundingRelease(holdReleases[idx], foundedProvisioned) ?
      holdReleases[idx].operation : null));
  const executionResults = await Promise.all(releasedOperations.map((releasedOperation) => {
    throwIfCancellationRequested(cancellationToken);
    return releasedOperation ? coordinator.executeOperation(releasedOperation, {
      ownerTurnPolicy: OPERATION_OWNER_TURN_POLICY.RETAIN,
    }) : null;
  }));
  throwIfCancellationRequested(cancellationToken);
  const metadataWaitReplicaIds = [];
  for (let idx = 0; idx < plannedOperations.length; idx += 1) {
    const releasedOperation = releasedOperations[idx];
    const executionResult = executionResults[idx];
    if (releasedOperation && executionResult &&
        executionResult.success === false && executionResult.skipped !== true) {
      if (enforceEveryProvisioningOperation) {
        const message = typeof executionResult.error === LOCAL_STR_STRING ?
          executionResult.error :
          QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_DISPATCH_FAILED;
        throw new Error(message);
      }
      continue;
    }
    const {replicaId} = plannedOperations[idx];
    if (typeof replicaId === LOCAL_STR_STRING && replicaId.length > 0) {
      metadataWaitReplicaIds.push(replicaId);
    }
  }
  return metadataWaitReplicaIds;
}

function selectFoundingNodeCandidates(routableNodeIdSet, nodeIds, requiredNew, targetCount) {
  return routableNodeIdSet.size === 0 ?
    nodeIds.slice(0, requiredNew) :
    [...new Set([...routableNodeIdSet, ...nodeIds])].slice(0, targetCount);
}

function canAttemptFoundingPlacementAdmission(
  coordinator, routableNodeIdSet, context, admittedTargetNodeIds, requiredNewReplicaCount,
) {
  return coordinator?.placementAdmissionEnabled === true &&
    (routableNodeIdSet.size === 0 || Boolean(context?.partitionWorkflowId)) &&
    admittedTargetNodeIds.length > 0 && requiredNewReplicaCount > 0;
}

function countMaximumProvisionableReplicas(routableNodeIdSet, plannedOperations) {
  const provisionableNodeIds = new Set(routableNodeIdSet);
  let unattributedPlannedCount = 0;
  for (const op of plannedOperations) {
    const nodeId = op?.targetNodeId || op?.nodeId || null;
    if (nodeId) provisionableNodeIds.add(nodeId);
    else unattributedPlannedCount += 1;
  }
  return provisionableNodeIds.size + unattributedPlannedCount;
}

class SQLQueryEngineInitialPartitionProvisioning extends SQLQueryEngineStatementExecution {
  async provisionInitialTablePartition(context) {
    const cancellationToken = resolveQueryCancellationToken(context);
    throwIfCancellationRequested(cancellationToken);
    const partitionId = context?.partitionId;
    const requestedReplicaCount =
      Number.isInteger(context?.replicaCount) && context.replicaCount > 0 ?
        context.replicaCount :
        1;
    const explicitTargetNodeIds = this.normalizeTargetNodeIds(
      context?.targetNodeIds,
    );

    if (!partitionId) {
      throw new Error(
        QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_PARTITION_ID_REQUIRED,
      );
    }

    if (
      !this.rebalanceCoordinator ||
      typeof this.rebalanceCoordinator.createOperation !== LOCAL_STR_FUNCTION ||
      typeof this.rebalanceCoordinator.executeOperation !== LOCAL_STR_FUNCTION
    ) {
      throw new Error(
        QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_COORDINATOR_REQUIRED,
      );
    }

    let targetReplicaCount =
      explicitTargetNodeIds.length > 0 ?
        Math.max(
          1,
          Math.min(requestedReplicaCount, explicitTargetNodeIds.length),
        ) :
        Math.max(1, requestedReplicaCount);
    const hasExplicitMinimumRoutableReplicaCount =
      Number.isInteger(context?.minimumRoutableReplicaCount) &&
      context.minimumRoutableReplicaCount > 0 &&
      context?.minimumRoutableReplicaCountWasDefaulted !== true;
    let minimumRoutableReplicaCount =
      this.resolveMinimumProvisioningReplicaCount(
        context?.minimumRoutableReplicaCount,
        targetReplicaCount,
      );
    let enforceEveryProvisioningOperation =
      minimumRoutableReplicaCount >= targetReplicaCount;
    const bootstrapTableMetadata =
      context?.tableMetadata && typeof context.tableMetadata === 'object' ?
        context.tableMetadata :
        null;
    const bootstrapPartitionMetadata =
      context?.partitionMetadata &&
      typeof context.partitionMetadata === 'object' ?
        context.partitionMetadata :
        null;
    const routingReadinessDimension =
      typeof context?.routingReadinessDimension === 'string' &&
      context.routingReadinessDimension.length > 0 ?
        context.routingReadinessDimension :
        this.queryExecutor?.defaultRoutingReadinessDimension;
    const timeoutBudget =
      context?.timeoutBudget ||
      this.createControlPlaneTimeoutBudget(
        this.tablePartitionProvisioningTimeoutMs,
      );
    let provisionTargetNodeIds = explicitTargetNodeIds;
    let provisioningContractState = OWNER_CONTRACT_STATE.READY;
    let provisioningNextAction = OWNER_CONTRACT_NEXT_ACTION.PROCEED;
    let provisioningReasonCodes = [];
    let provisioningRetryAfterMs = 0;
    let provisioningEpoch = null;
    let admissionConvergence =
      context?.admissionConvergence &&
      typeof context.admissionConvergence === LOCAL_STR_OBJECT ?
        context.admissionConvergence :
        null;

    const routableNodeIds = this.getRoutablePartitionServiceNodeIds(
      partitionId,
      routingReadinessDimension,
    );
    if (routableNodeIds.length >= minimumRoutableReplicaCount) {
      return buildProvisioningCompletionSummary({
        requestedReplicaCount,
        resolvedReplicaCount: targetReplicaCount,
        minimumRoutableReplicaCount,
        routableReplicaCount: routableNodeIds.length,
        committedReplicaCount: routableNodeIds.length,
      });
    }

    const discoverTargets = explicitTargetNodeIds.length === 0;
    let quorumReplicaCount = this.calculateQuorumReplicaCount(targetReplicaCount);
    if (discoverTargets) {
      const convergenceResult = await this.waitForProvisionTargetNodeIds({
        partitionId,
        schemaJobId: context?.schemaJobId,
        requiredReplicaCount: targetReplicaCount,
        minimumRoutableReplicaCount,
        hasExplicitMinimumRoutableReplicaCount,
        timeoutBudget,
        maxWaitMs: this.tablePartitionTargetNodeConvergenceTimeoutMs,
        routingReadinessDimension,
        cancellationToken,
      });
      admissionConvergence = convergenceResult.admissionProbe || null;
      provisionTargetNodeIds = convergenceResult.candidateTargetNodeIds;
      quorumReplicaCount = convergenceResult.quorumReplicaCount;
      provisioningEpoch = convergenceResult.epoch;
      if (admissionConvergence || convergenceResult.nodeIds.length < targetReplicaCount) {
        targetReplicaCount = convergenceResult.nodeIds.length;
        if (!hasExplicitMinimumRoutableReplicaCount) {
          minimumRoutableReplicaCount = Math.max(
            convergenceResult.quorumReplicaCount,
            Math.min(minimumRoutableReplicaCount, targetReplicaCount),
          );
        }
        enforceEveryProvisioningOperation = true;
      }
      provisioningContractState = convergenceResult.contractState;
      provisioningNextAction = convergenceResult.nextAction;
      provisioningReasonCodes = Array.isArray(convergenceResult.reasonCodes) ?
        [...convergenceResult.reasonCodes] :
        [];
      provisioningRetryAfterMs = convergenceResult.retryAfterMs || 0;
    }

    const routableNodeIdSet = new Set(routableNodeIds);
    const operationPlanningStartedAtMs = this.nowFn();
    const plannedOperations = [];
    const createdPlanningOperations = [];
    const rejectedTargetNodePlans = [];
    const requiredNewReplicaCount = Math.max(
      0,
      targetReplicaCount - routableNodeIdSet.size,
    );

    const candidateTargetNodeIds = [];
    const seenCandidateTargetNodeIds = new Set();
    for (const targetNodeId of provisionTargetNodeIds) {
      if (
        routableNodeIdSet.has(targetNodeId) ||
        seenCandidateTargetNodeIds.has(targetNodeId)
      ) {
        continue;
      }
      seenCandidateTargetNodeIds.add(targetNodeId);
      candidateTargetNodeIds.push(targetNodeId);
    }

    const supportsAdmissionPrecheck = this.supportsProvisioningAdmissionPrecheck();
    const admittedTargetNodeIds = [];
    const operationCreationAdmissionByTargetNodeId = new Map();
    const precheckedTargetNodeIds = new Set();
    if (
      supportsAdmissionPrecheck &&
      admissionConvergence &&
      Array.isArray(admissionConvergence.candidateTargetNodeIds) &&
      Array.isArray(admissionConvergence.admittedTargetNodeIds) &&
      Array.isArray(admissionConvergence.rejectedTargetNodePlans)
    ) {
      for (const targetNodeId of admissionConvergence.candidateTargetNodeIds) {
        precheckedTargetNodeIds.add(String(targetNodeId || ''));
      }
      admittedTargetNodeIds.push(
        ...admissionConvergence.admittedTargetNodeIds.filter(
          (targetNodeId) => seenCandidateTargetNodeIds.has(targetNodeId),
        ),
      );
      for (const plan of Array.isArray(
        admissionConvergence.admittedTargetPlans,
      ) ? admissionConvergence.admittedTargetPlans : []) {
        if (
          typeof plan?.targetNodeId === LOCAL_STR_STRING &&
          plan.targetNodeId.length > 0 &&
          plan.operationCreationAdmission
        ) {
          operationCreationAdmissionByTargetNodeId.set(
            plan.targetNodeId,
            plan.operationCreationAdmission,
          );
        }
      }
      rejectedTargetNodePlans.push(
        ...admissionConvergence.rejectedTargetNodePlans.filter(
          ({targetNodeId}) => seenCandidateTargetNodeIds.has(targetNodeId),
        ),
      );
    }
    const provenFounding = await this.admitProvenWorkflowFoundedTargets({
      supportsAdmissionPrecheck, admissionConvergence, candidateTargetNodeIds,
      partitionId, context, routableNodeIdSet, precheckedTargetNodeIds, admittedTargetNodeIds,
    });
    for (const targetNodeId of provenFounding.remainingCandidates) {
      throwIfCancellationRequested(cancellationToken);
      if (precheckedTargetNodeIds.has(targetNodeId)) {
        continue;
      }
      if (!supportsAdmissionPrecheck) {
        admittedTargetNodeIds.push(targetNodeId);
        continue;
      }

      if (admittedTargetNodeIds.length >= requiredNewReplicaCount ||
          (discoverTargets && admissionConvergence)) {
        break;
      }
      const admissionDecision = await this.readProvisioningTargetAdmission({
        partitionId,
        targetNodeId,
        childIntent: buildSchemaProvisioningChildIntent(
          context?.schemaJobId,
          targetNodeId,
        ),
        timeoutBudget,
        cancellationToken,
      });
      precheckedTargetNodeIds.add(targetNodeId);
      if (admissionDecision.allowed) {
        admittedTargetNodeIds.push(targetNodeId);
        if (admissionDecision.operationCreationAdmission) {
          operationCreationAdmissionByTargetNodeId.set(
            targetNodeId,
            admissionDecision.operationCreationAdmission,
          );
        }
        continue;
      }

      rejectedTargetNodePlans.push(admissionDecision.rejection);
      this.logProvisioningTargetRejection(
        partitionId, targetNodeId, admissionDecision.rejection,
      );
    }

    const maximumPrecheckedProvisionableReplicaCount =
      routableNodeIdSet.size + admittedTargetNodeIds.length;
    if (
      supportsAdmissionPrecheck &&
      maximumPrecheckedProvisionableReplicaCount < minimumRoutableReplicaCount
    ) {
      this.throwProvisioningInsufficientTargets({
        partitionId,
        targetReplicaCount,
        minimumRoutableReplicaCount,
        candidateTargetNodeIds: provisionTargetNodeIds,
        existingRoutableNodeIds: [...routableNodeIdSet],
        plannedTargetNodeIds: admittedTargetNodeIds,
        rejectedTargetNodePlans,
        maximumProvisionableReplicaCount:
          maximumPrecheckedProvisionableReplicaCount,
        retryable: !hasExplicitMinimumRoutableReplicaCount,
      });
    }

    let foundedProvisioned = false;
    let foundedDeferred = false;
    if (canAttemptFoundingPlacementAdmission(
      this.rebalanceCoordinator, routableNodeIdSet, context,
      admittedTargetNodeIds, requiredNewReplicaCount,
    )) {
      const foundingCandidates = selectFoundingNodeCandidates(
        routableNodeIdSet, admittedTargetNodeIds, requiredNewReplicaCount, targetReplicaCount,
      );
      const prepareFreshTargets = () => {
        throwIfCancellationRequested(cancellationToken);
        this.assertProvisioningAttemptBudget(timeoutBudget);
        if (!discoverTargets) return foundingCandidates;
        const fresh = this.requireFreshFoundingTargets({
          partitionId, jobId: context?.schemaJobId ?? null, nodeIds: admittedTargetNodeIds,
          requiredReplicaCount: requestedReplicaCount, quorumReplicaCount,
        });
        provisioningEpoch = fresh.epoch;
        return selectFoundingNodeCandidates(
          routableNodeIdSet, fresh.nodeIds, requiredNewReplicaCount, targetReplicaCount,
        );
      };
      const founded = await this.tryProvisionFoundingSetViaPlacementAdmission({
        partitionId, targetNodeIds: foundingCandidates, context, prepareFreshTargets,
      });
      foundedProvisioned = Boolean(founded.provisioned);
      foundedDeferred = founded.deferred === true;
      if (founded.provisioned && founded.operations.length < targetReplicaCount) {
        targetReplicaCount = founded.operations.length;
        minimumRoutableReplicaCount = Math.min(
          minimumRoutableReplicaCount, targetReplicaCount,
        );
        provisioningContractState = OWNER_CONTRACT_STATE.UNDER_REPLICATED;
      }
      plannedOperations.push(...founded.plannedOperations);
      createdPlanningOperations.push(...founded.createdOperations);
    } else {
      const unexaminedNodeIds = supportsAdmissionPrecheck ?
        candidateTargetNodeIds.filter((nodeId) => !precheckedTargetNodeIds.has(nodeId)) :
        [];
      const admittedNodeIdSet = new Set(admittedTargetNodeIds);
      let alternateAllowed = false;
      for (const targetNodeId of [...admittedTargetNodeIds, ...unexaminedNodeIds]) {
        throwIfCancellationRequested(cancellationToken);
        if (plannedOperations.length >= requiredNewReplicaCount) {
          break;
        }

        const childIntent = buildSchemaProvisioningChildIntent(
          context?.schemaJobId,
          targetNodeId,
        );
        const needsAdmission = !admittedNodeIdSet.has(targetNodeId);
        if (needsAdmission) {
          // Only a definite pre-write refusal leaves a slot available for an
          // unexamined alternate. A possible committed CREATE owns its slot.
          if (!alternateAllowed) {
            break;
          }
          if (discoverTargets &&
              !this.resolveProvisionTargetNodeDiagnostics(requestedReplicaCount)
                .selectedNodeIds.includes(targetNodeId)) {
            continue;
          }
          const admissionDecision = await this.readProvisioningTargetAdmission({
            partitionId, targetNodeId, childIntent, timeoutBudget, cancellationToken,
          });
          if (!admissionDecision.allowed) {
            rejectedTargetNodePlans.push(admissionDecision.rejection);
            this.logProvisioningTargetRejection(
              partitionId, targetNodeId, admissionDecision.rejection,
            );
            continue;
          }
          operationCreationAdmissionByTargetNodeId.set(
            targetNodeId, admissionDecision.operationCreationAdmission,
          );
        }

        try {
          await context?.assertProvisioningOwnership?.();
          const assertFreshCreationAllowed = () => {
            throwIfCancellationRequested(cancellationToken);
            this.assertProvisioningAttemptBudget(timeoutBudget);
            if (discoverTargets && !isServeEligibilityAnswerEligible(
              this.controlPlaneReadinessService?.answerServeEligibility(targetNodeId),
            )) {
              const error = new Error(`Provisioning target no longer serves: ${targetNodeId}`);
              error.code = QUERY_ERROR_CODE.TABLE_PARTITION_PROVISIONING_RETRYABLE;
              throw error;
            }
          };
          const operation =
            await this.createProvisioningOperationWithAdmissionReentry({
              partitionId,
              targetNodeId,
              childIntent,
              supportsAdmissionPrecheck,
              assertFreshCreationAllowed,
              timeoutBudget,
              cancellationToken,
              operationCreationAdmission:
                operationCreationAdmissionByTargetNodeId.get(targetNodeId) ||
                null,
              parentWorkflowFenceToken: context?.schemaOwnerFenceToken ?? null,
            });
          plannedOperations.push(operation);

          const operationCreatedAt = Number(operation?.createdAt);
          if (
            !Number.isFinite(operationCreatedAt) ||
            operationCreatedAt >= operationPlanningStartedAtMs - LOCAL_NUM_ONE_THOUSAND
          ) {
            createdPlanningOperations.push(operation);
          }
        } catch (error) {
          if (!this.isProvisioningAdmissionDeniedError(error)) {
            throw error;
          }
          alternateAllowed = true;
          const rejection = this.createProvisioningTargetRejection(
            targetNodeId,
            error,
          );
          rejectedTargetNodePlans.push(rejection);
          this.logProvisioningTargetRejection(
            partitionId,
            targetNodeId,
            rejection,
          );
        }
      }
    }

    const maximumProvisionableReplicaCount =
      countMaximumProvisionableReplicas(routableNodeIdSet, plannedOperations);
    if (maximumProvisionableReplicaCount < minimumRoutableReplicaCount) {
      const retryable = foundedDeferred || !hasExplicitMinimumRoutableReplicaCount;
      const retainDurableSchemaPlanningOperations =
        retryable &&
        shouldRetainDurableSchemaPlanningOperations(
          context,
          createdPlanningOperations,
        );
      if (!retainDurableSchemaPlanningOperations) {
        await this.abortProvisioningPlanningOperations(
          partitionId,
          createdPlanningOperations,
          QUERY_ERROR_MSG.TABLE_PARTITION_PROVISION_ABORTED_PRE_DISPATCH,
        );
      }
      this.throwProvisioningInsufficientTargets({
        partitionId,
        targetReplicaCount,
        minimumRoutableReplicaCount,
        candidateTargetNodeIds: provisionTargetNodeIds,
        existingRoutableNodeIds: [...routableNodeIdSet],
        plannedTargetNodeIds: plannedOperations
          .map(
            (operation) =>
              operation?.targetNodeId || operation?.nodeId || null,
          )
          .filter(
            (nodeId) => typeof nodeId === LOCAL_STR_STRING && nodeId.length > 0,
          ),
        rejectedTargetNodePlans,
        maximumProvisionableReplicaCount,
        retryable,
      });
    }

    const bootstrapTopology = this.buildInitialPartitionBootstrapTopology(
      partitionId,
      plannedOperations,
    );
    // The founding cohort's GENESIS stamp (owner decision O1): the second
    // and last stamp origin beside the creation owner's committed read.
    const bootstrapMembership = genesisStamp(bootstrapTopology.replicaIds,
      bootstrapTopology.founderNodeIds);
    const bootstrapLeaderNodeId =
      this.resolveInitialPartitionBootstrapLeaderNodeId(
        partitionId,
        plannedOperations,
      );
    this.logger.debug(QUERY_LOG_MSG.TABLE_PARTITION_PROVISION_START, {
      partitionId,
      targetReplicaCount,
      minimumRoutableReplicaCount,
      enforceEveryProvisioningOperation,
      candidateTargetNodeCount: provisionTargetNodeIds.length,
      rejectedTargetNodeCount: rejectedTargetNodePlans.length,
      plannedOperationCount: plannedOperations.length,
      phase: LOCAL_STR_DISPATCH_OPERATIONS,
      remainingBudgetMs: getRemainingBudgetMs(timeoutBudget, {
        now: this.nowFn,
      }),
    });

    // Release bootstrap dispatch holds via CAS on the durable row and execute
    // the released cohort concurrently so a 3-node Raft group can form quorum.
    const bootstrapStamp = Object.freeze({
      [ReplicaOperationField.REPLICA_IDS]: bootstrapTopology.replicaIds,
      [ReplicaOperationField.PEER_ADDRESSES]: bootstrapTopology.peerAddresses,
      [ReplicaOperationField.BOOTSTRAP_MEMBERSHIP]: bootstrapMembership,
      [ReplicaOperationField.BOOTSTRAP_TABLE_METADATA]: bootstrapTableMetadata,
      [ReplicaOperationField.BOOTSTRAP_PARTITION_METADATA]:
        bootstrapPartitionMetadata,
    });
    const metadataWaitReplicaIds = await releaseAndDispatchProvisioningOperations(
      this.rebalanceCoordinator,
      plannedOperations,
      bootstrapStamp,
      {cancellationToken, foundedProvisioned, enforceEveryProvisioningOperation},
    );

    const uniqueMetadataWaitReplicaIds = [...new Set(metadataWaitReplicaIds)];
    if (uniqueMetadataWaitReplicaIds.length > 0) {
      if (enforceEveryProvisioningOperation) {
        this.logger.debug(QUERY_LOG_MSG.TABLE_PARTITION_PROVISION_START, {
          partitionId,
          phase: LOCAL_STR_WAIT_REPLICA_METADATA,
          replicaIds: uniqueMetadataWaitReplicaIds,
          remainingBudgetMs: getRemainingBudgetMs(timeoutBudget, {
            now: this.nowFn,
          }),
        });
        await Promise.all(
          uniqueMetadataWaitReplicaIds.map((replicaId) =>
            this.waitForPartitionServiceMetadata(replicaId, timeoutBudget, {
              cancellationToken,
            }),
          ),
        );
      } else {
        this.logger.debug(QUERY_LOG_MSG.TABLE_PARTITION_PROVISION_START, {
          partitionId,
          phase: LOCAL_STR_WAIT_MINIMUM_REPLICA_METADATA,
          replicaIds: uniqueMetadataWaitReplicaIds,
          minimumRoutableReplicaCount,
          remainingBudgetMs: getRemainingBudgetMs(timeoutBudget, {
            now: this.nowFn,
          }),
        });
        await this.waitForMinimumRoutableReplicaMetadata(
          partitionId,
          uniqueMetadataWaitReplicaIds,
          minimumRoutableReplicaCount,
          timeoutBudget,
          routingReadinessDimension,
          {cancellationToken},
        );
      }
      throwIfCancellationRequested(cancellationToken);
    }

    await this.waitForRoutablePartitionServiceCount(
      partitionId,
      minimumRoutableReplicaCount,
      timeoutBudget,
      routingReadinessDimension,
      {cancellationToken},
    );
    throwIfCancellationRequested(cancellationToken);
    await this.waitForPartitionLeaderService(partitionId, timeoutBudget, {
      partitionMetadata: bootstrapPartitionMetadata,
      bootstrapLeaderNodeId,
      routingReadinessDimension,
      cancellationToken,
    });
    throwIfCancellationRequested(cancellationToken);
    const finalRoutableNodeIds = this.getRoutablePartitionServiceNodeIds(
      partitionId,
      routingReadinessDimension,
    );
    return buildProvisioningCompletionSummary({
      requestedReplicaCount,
      resolvedReplicaCount: targetReplicaCount,
      minimumRoutableReplicaCount,
      routableReplicaCount: finalRoutableNodeIds.length,
      committedReplicaCount: finalRoutableNodeIds.length,
      contractState: provisioningContractState,
      nextAction: provisioningNextAction,
      reasonCodes: provisioningReasonCodes,
      retryAfterMs: provisioningRetryAfterMs,
      epoch: provisioningEpoch,
    });
  }

  async tryProvisionFoundingSetViaPlacementAdmission({
    partitionId,
    targetNodeIds,
    context,
    prepareFreshTargets,
  }) {
    const coordinator = this.rebalanceCoordinator;
    const {workflowId, sourceNodeId} = requireFoundingIdentity(context, coordinator);
    const foundingIntentId = `${workflowId}:${partitionId}`;
    const placementClass = classifyPlacementClass(partitionId);
    const buildStatement = (targets) => buildFoundingAdmissionStatement({
      partitionId,
      placementClass,
      foundingIntentId,
      targetNodeIds: targets,
      sourceNodeId,
      formationLatchEpoch:
        coordinator.resolveFormationLatchEpochForPlacement(placementClass, partitionId),
      positions: {},
    });
    const statementInput = prepareFreshTargets ? {
      prepareFreshPlacement: () => context?.assertProvisioningOwnership?.(),
      buildFreshStatement: () => buildStatement(prepareFreshTargets()),
    } : {statement: buildStatement(targetNodeIds)};
    const answer = await coordinator.admitPlacementStatement({
      intentKey: `${FOUND_ENTRY_PREFIX}:${foundingIntentId}`,
      ...statementInput,
    });
    const result = answer?.[PLACEMENT_RESULT_FIELD];
    if (!isFoundingPlacementAccepted(answer, result, foundingIntentId)) {
      throwFoundingPlacementError(partitionId, answer, result);
    }
    const operations = await coordinator.materializePlacementAdmittedOperations({
      operationIds: result.operationIds,
      partitionId,
      entityType: SERVICE_TYPE.PARTITION,
      entityId: partitionId,
      targetNodeIds,
      sourceNodeId,
      deferredBootstrap: true,
    });
    if (!Array.isArray(operations) ||
        operations.length !== result.operationIds.length) {
      return {
        provisioned: false,
        deferred: true,
        operations: null,
        plannedOperations: [],
        createdOperations: [],
        result,
        answer,
      };
    }
    const admitted = result.outcome === PLACEMENT_OUTCOME.ADMITTED;
    const originEntryId = admitted ? answer.entryId : result.foundingEntryId;
    const cohort = provePlacementFounders(operations.map((operation) => ({
      ...operation,
      bootstrapMembership: readOriginalCreateBootstrapMembership(operation.stepsHistory),
      admission: readOriginalCreatePlacementAdmission(operation.stepsHistory),
    })), {partitionId, foundingIntentId});
    if (!cohort || cohort.entryId !== originEntryId ||
        operations.some(({operationId}, ordinal) => operationId !== result.operationIds[ordinal])) {
      throwFoundingPlacementError(partitionId, answer, result);
    }
    return {
      provisioned: true,
      deferred: false,
      operations,
      plannedOperations: operations,
      createdOperations: admitted ? operations : [],
      result,
      answer,
    };
  }
}

Object.defineProperties(
  SQLQueryEngineInitialPartitionProvisioning.prototype,
  createSQLQueryEngineProvisioningAdmissionMethods(),
);

export {SQLQueryEngineInitialPartitionProvisioning};
