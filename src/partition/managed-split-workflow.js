import {createGroupRetirementRedrive} from
  './group-retirement-redrive.js';
import {
  attachGroupRetirementResume,
} from './group-retirement-resume.js';
import {
  QUERY_ERROR_MSG,
  QUERY_LOG_MSG,
} from '../query/query-constants.js';
import {TIMEOUT_BUDGET_DEFAULT} from '../control-plane/timeout-budget.js';
import {RecordProjectedWorkflowCoordinator} from
  './managed-workflow-record-coordinator.js';
import {OperationLane} from '../workflow/operation-lane.js';
import {TimeoutPolicy} from '../workflow/timeout-policy.js';
import {WorkflowStepRunner} from '../workflow/workflow-step-runner.js';
import {
  MANAGED_SPLIT_LOG_MSG,
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from './partition-constants.js';
import {withIssuedSplitChildren} from './managed-split-descriptor-cleanup.js';
import {resolvePartitionRowKeyRange} from './partition-transition-overlap-guard.js';
import {
  encodePartitionBoundaryForStorage,
  resolveDeclaredPartitionKeyType,
  resolveDeclaredPrimaryKeyColumns,
} from './partition-boundary-representation.js';
import {
  assertChildProvisioningAttempt,
  ManagedSplitWorkflowStateMethods,
} from './managed-split-workflow-state-methods.js';
import {
  ManagedSplitWorkflowProvisioningMethods,
} from './managed-split-workflow-provisioning-methods.js';
import {
  ManagedSplitWorkflowExecutionGateMethods,
} from './managed-split-workflow-execution-gate-methods.js';
import {ManagedSourceReplicationStartConfirmationMethods} from
  './managed-source-replication-start-confirmation-methods.js';
import {startSourceReplicationWithConfirmation} from
  './managed-source-replication-start-delivery.js';
import {
  ManagedSplitWorkflowDissolutionMethods,
} from './managed-split-workflow-dissolution-methods.js';
import {
  ManagedSplitWorkflowCutoverReadinessMethods,
} from './managed-split-workflow-cutover-readiness-methods.js';
import {
  ManagedSplitWorkflowAbortMethods,
} from './managed-split-workflow-abort-methods.js';
import {
  applyManagedSplitTopologyBindings,
} from './managed-split-workflow-topology-bindings.js';
import {
  REPLICATION_TARGET_SOURCE,
  resolveDesiredReplicationFactor,
} from '../bootstrap/replication-target-authority.js';
import {
  buildSplitWorkflowOwnerId,
  ManagedSplitWorkflowOwnershipMethods,
} from './managed-split-workflow-ownership-methods.js';
import {markTargetProvisioningDispatched} from './target-provisioning-mark.js';
import {refusesSplitSource} from './system-partition-split-refusal.js';
import {pickBootstrapTableMetadataFields} from '../rebalancer/replica-operation-constants.js';
import {
  registerWorkflowWithClaim,
  resolvePartitionWorkflowRoutingReadinessDimension,
  resolveRepairedSourceRoutableNodeIds,
} from './managed-workflow-ownership-core.js';

const LOCAL_STR_FUNCTION = 'function';
const LOCAL_STR_MANAGED_SPLIT = 'managed_split';
const LOCAL_STR_MANAGED_SPLIT_WORKFLOW = 'managed-split-workflow';
const LOCAL_STR_COMMA = ',';
const LOCAL_STR_CONSTRUCTOR = 'constructor';

const ACTIVE_PARTITION_STATE = 'NORMAL';

/**
 * The split owner refuses a system-table source before any read or write,
 * whoever asked (engine call, policy candidate or re-drive).
 * @param {string} partitionId - Source partition id.
 * @return {void}
 */
function assertSplitSourceAdmissible(partitionId) {
  if (refusesSplitSource(partitionId)) {
    throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_SYSTEM_PARTITION);
  }
}
const DEFAULT_RETRY_BASE_DELAY_MS = 5000;
const DEFAULT_RETRY_MAX_DELAY_MS = 60000;
// Durable ownership lease for split workflow claims: long enough to
// cover an idle ack gap during backfill, short enough that a dead owner
// is stolen promptly after lease expiry. Renewal happens on every
// owner-lane step.
const DEFAULT_WORKFLOW_LEASE_MS = 60000;
/**
 * First-class managed split workflow owner.
 */
class ManagedSplitWorkflow {
  /**
   * @param {Object} options - Workflow options.
   */
  constructor(options = {}) {
    this.nodeId = options.nodeId || null;
    this.topologyAdapter = options.topologyAdapter || null;
    applyManagedSplitTopologyBindings(this, options);
    this.splitCompletionListener =
      typeof options.splitCompletionListener === LOCAL_STR_FUNCTION ?
        options.splitCompletionListener :
        null;
    this.splitOwnerLaneTailByOwnerKey = new Map();
    this.logger = options.logger || this.topologyAdapter?.logger || console;
    this.now = options.now || (() => Date.now());
    this.retryBaseDelayMs =
      Number.isFinite(options.retryBaseDelayMs) &&
      options.retryBaseDelayMs > 0 ?
        Math.floor(options.retryBaseDelayMs) :
        DEFAULT_RETRY_BASE_DELAY_MS;
    this.retryMaxDelayMs =
      Number.isFinite(options.retryMaxDelayMs) &&
      options.retryMaxDelayMs > 0 ?
        Math.floor(options.retryMaxDelayMs) :
        DEFAULT_RETRY_MAX_DELAY_MS;
    this.transactionCoordinator =
      options.transactionCoordinator ||
      this.topologyAdapter?.transactionCoordinator ||
      null;
    // Durable ownership identity (nodeId + boot nonce; see
    // buildSplitWorkflowOwnerId).
    this.workflowOwnerId = buildSplitWorkflowOwnerId(options, this.nodeId);
    this.workflowLeaseMs = Number.isFinite(options.workflowLeaseMs) &&
      options.workflowLeaseMs > 0 ?
      Math.floor(options.workflowLeaseMs) :
      DEFAULT_WORKFLOW_LEASE_MS;
    this.groupRetirementRedrive =
      createGroupRetirementRedrive(this, options);
    // The in-memory workflows are projections of their durable records;
    // every mutation is a change of the record (owner decision 2026-10-05).
    this.workflowCoordinator = new RecordProjectedWorkflowCoordinator({
      owner: this,
      isParticipantTransitionAllowed: (participantKey, from, to) =>
        this.isSplitParticipantTransitionAllowed(participantKey, from, to),
      now: this.now,
    });
    this.executionTimeoutPolicy = options.executionTimeoutPolicy ||
      new TimeoutPolicy({
        operationName: LOCAL_STR_MANAGED_SPLIT,
        configuredBudgetMs: TIMEOUT_BUDGET_DEFAULT.SPLIT_OPERATION_BUDGET_MS,
        now: this.now,
      });
    this.splitOperationLane = options.splitOperationLane ||
      new OperationLane({
        name: LOCAL_STR_MANAGED_SPLIT_WORKFLOW,
        workflowCoordinator: this.workflowCoordinator,
        ownerKeyFactory: ({partitionId, ownerKey}) =>
          String(ownerKey || partitionId || ''),
      });
    this.workflowStepRunner = options.workflowStepRunner ||
      new WorkflowStepRunner({
        workflowCoordinator: this.workflowCoordinator,
        operationLane: this.splitOperationLane,
        timeoutPolicy: this.executionTimeoutPolicy,
        now: this.now,
      });
    // The owner resumes, from the durable record, any whole-group
    // retirement step nobody drives (owner start, record changes).
    this.resumeGroupRetirement = attachGroupRetirementResume(this, {
      family: WORKFLOW_FAMILY.SPLIT,
      claim: (workflowId, attempt) => this.claimSplitWorkflowOwnership(workflowId, {attempt}),
      renew: (workflowId, attempt) =>
        this.claimSplitWorkflowOwnership(workflowId, {renew: true, attempt}),
      cutover: async (workflowId) =>
        (await this.resolveSplitCutoverOutcome(workflowId))?.applied === true,
      finalize: (workflowId) =>
        this.finalizeSplitDissolutionIfReady(workflowId),
      teardown: (workflowId, workflow) => this.resumeAbortedSplitCleanup(workflowId, workflow),
      scheduler: options.groupRetirementScheduler,
    });
  }

  shutdown() {
    this.resumeGroupRetirement?.stop?.();
    this.groupRetirementRedrive?.shutdown?.();
  }

  /**
   * Execute one managed partition split.
   * @param {string} partitionId - Source partition ID.
   * @param {Object} [executionOptions={}] - Optional admission metadata.
   * @return {Promise<Object>} Split orchestration result.
   */
  execute(partitionId, executionOptions = {}) {
    if (!partitionId) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_PARTITION_NOT_FOUND);
    }

    return this.splitOperationLane.run(
      {partitionId, ...executionOptions},
      async (laneExecution) => this.executeInternal(partitionId, {
        ...executionOptions,
        timeoutBudget:
          laneExecution?.timeoutBudget ||
          executionOptions.timeoutBudget ||
          null,
      }),
    );
  }

  /**
   * Execute one managed split after single-flight admission.
   * @param {string} partitionId - Source partition ID.
   * @return {Promise<Object>} Split orchestration result.
   * @private
   */
  async executeInternal(partitionId, executionContext = {}) {
    assertSplitSourceAdmissible(partitionId);
    const partitionInfo = this.getPartitionInfo(partitionId);
    if (!partitionInfo) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_PARTITION_NOT_FOUND);
    }
    if (!this.isLocalManagedSplitLeader(partitionInfo)) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_LEADER_REQUIRED);
    }

    const {tableName, tableId, tableInfo, existingTransition} =
      this.resolveSplitAdmissionTableContext(partitionInfo);
    this.assertSplitTransitionAdmission(
      partitionInfo, tableId, existingTransition,
    );

    const pkColumns = resolveDeclaredPrimaryKeyColumns(tableInfo);
    if (pkColumns.length === 0) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_PRIMARY_KEY_REQUIRED);
    }
    const primaryKeyColumn = pkColumns.join(LOCAL_STR_COMMA);

    // Desired RF comes from the single policy authority over the persisted
    // source-partition row. A split of a partition with no declared policy is
    // refused: substituting a quorum default here silently restated policy.
    const desiredTarget = resolveDesiredReplicationFactor(partitionInfo);
    if (desiredTarget.source === REPLICATION_TARGET_SOURCE.UNDECLARED) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_REPLICATION_POLICY_UNDECLARED);
    }
    const replicaCount = desiredTarget.replicationFactor;
    const splitBootstrapReplicaCount =
      this.calculateQuorumReplicaCount(replicaCount);
    const sourceRoutableNodeIds = this.getRoutablePartitionServiceNodeIds(
      partitionId,
    );
    const targetVersion = this.resolveTargetPartitionVersion(
      tableInfo,
      existingTransition,
    );
    const workflowId = this.resolveWorkflowId(
      tableId,
      partitionId,
      targetVersion,
      existingTransition,
    );
    this.assertSplitRegistrationOverlapClear(
      {partitionInfo, partitionId, tableId, workflowId});
    const retryMetadata = this.resolvePendingRetryMetadata(
      existingTransition,
    );
    // A retry of a deferred/blocked split resumes the persisted plan
    // (split key + child ids) and carries it on every transition row it
    // writes, so no intermediate admission block can drop the plan and
    // let a later retry mint a second pair of v(N+1) children over the
    // same key range (run 2026-08-30T12:04:46Z re-planned median 9001
    // beside the persisted median 2501).
    const persistedSplitPlan = this.resolvePersistedSplitPlan(
      existingTransition,
      partitionInfo,
    );
    const scheduledRetry = this.resolveScheduledRetry(existingTransition);
    const scheduledRetryOutcome = await this.resolveExecutionGateOutcome({
      partitionId,
      tableId,
      tableName,
      workflowId,
      targetVersion,
      existingTransition,
      scheduledRetry,
    });
    if (scheduledRetryOutcome.blocked === true) {
      return scheduledRetryOutcome.result;
    }
    const pressureDecision = this.evaluatePressure({
      ...executionContext,
      isContinuation: persistedSplitPlan !== null,
    });
    const pressureGateOutcome = await this.resolveExecutionGateOutcome({
      partitionId,
      tableId,
      tableName,
      retryMetadata,
      pressureDecision,
    });
    if (pressureGateOutcome.blocked === true) {
      return pressureGateOutcome.result;
    }
    this.logger.info(QUERY_LOG_MSG.TABLE_SPLIT_START, {
      partitionId,
      tableId,
      tableName,
      primaryKeyColumn,
    });
    const now = this.now();
    const hasCallerTimeoutBudget = Boolean(executionContext.timeoutBudget);
    const createDefaultExecutionTimeoutBudget = () => (
      this.createExecutionTimeoutBudget ?
        this.createExecutionTimeoutBudget() :
        this.executionTimeoutPolicy.createTopLevelBudget({
          configuredBudgetMs:
            TIMEOUT_BUDGET_DEFAULT.SPLIT_OPERATION_BUDGET_MS,
        })
    );
    const executionTimeoutBudget = executionContext.timeoutBudget ||
      createDefaultExecutionTimeoutBudget();
    const minimumRoutableSourceCount = splitBootstrapReplicaCount;
    const repairedSourceRoutableNodeIds =
      await resolveRepairedSourceRoutableNodeIds(
        this,
        [partitionId],
        minimumRoutableSourceCount,
        sourceRoutableNodeIds,
        {
          timeoutBudget: executionTimeoutBudget,
          cancellationToken: executionContext.cancellationToken,
        },
      );
    const discoveredTargetNodeIds = this.resolveProvisionTargetNodeIds(
      Number.MAX_SAFE_INTEGER,
      partitionId,
    );
    const resolvedCandidateTargetNodeIds = this.resolveAdmissionCandidateTargetNodeIds(
      discoveredTargetNodeIds,
      repairedSourceRoutableNodeIds,
      splitBootstrapReplicaCount,
    );
    const estimatedBytes = this.estimateSplitAdmissionBytes(
      partitionInfo,
      tableInfo,
    );
    const topologySnapshot = await this.resolveTopologySnapshot({
      tableId,
      tableName,
      tableInfo,
      partitionId,
      partitionInfo,
      targetVersion,
      requiredReplicaCount: splitBootstrapReplicaCount,
      sourceRoutableNodeIds: repairedSourceRoutableNodeIds,
      discoveredTargetNodeIds,
      candidateTargetNodeIds: resolvedCandidateTargetNodeIds,
      retryMetadata,
    });
    const snapshotSourceRoutableNodeIds = this.normalizeNodeIdList(
      topologySnapshot?.sourceRoutableNodeIds,
      repairedSourceRoutableNodeIds,
    );
    const snapshotCandidateTargetNodeIds = this.normalizeNodeIdList(
      topologySnapshot?.candidateTargetNodeIds,
      resolvedCandidateTargetNodeIds,
    );
    const snapshotDiscoveredTargetNodeIds = this.normalizeNodeIdList(
      topologySnapshot?.discoveredTargetNodeIds,
      discoveredTargetNodeIds,
    );
    const persistedTopologySnapshot = {
      ...topologySnapshot,
      discoveredTargetNodeIds: snapshotDiscoveredTargetNodeIds,
      candidateTargetNodeIds: snapshotCandidateTargetNodeIds,
      sourceRoutableNodeIds: snapshotSourceRoutableNodeIds,
      // The source partition's key range at registration, persisted so
      // the durable transition row alone proves which key range this
      // in-flight split covers (F23 overlap guard).
      sourcePartitionKeyRanges: {
        [partitionId]: resolvePartitionRowKeyRange(partitionInfo),
      },
    };
    // The plan-time sibling set: every same-table partition at the
    // active epoch outside this split. Carried forward into the target
    // epoch at cutover so their key ranges never blackhole (F1).
    const siblingPartitionIds = this.resolveSplitSiblingPartitionIds({
      tableId,
      tableInfo,
      sourcePartitionId: partitionId,
      targetPartitionIds: this.resolveSplitPlanTargetPartitionIds(
        persistedSplitPlan,
      ),
    });
    // Claim before register: the registration IS the ownership claim, one
    // compare-and-swap on the record as read (a live foreign lease writes
    // nothing; a refused swap registers nothing).
    const registration = await registerWorkflowWithClaim(this, {
      workflowId,
      ownerKey: partitionId,
      tableId,
      tableName,
      partitionId,
      status: PARTITION_TRANSITION_STATE.ADMISSION_PENDING,
      metadata: this.buildPendingTransitionMetadata({
        workflowId,
        partitionId,
        primaryKeyColumn,
        targetVersion,
        requiredReplicaCount: splitBootstrapReplicaCount,
        minimumRoutableSourceCount,
        isCriticalSystemPartition: false,
        candidateTargetNodeIds: snapshotCandidateTargetNodeIds,
        sourceRoutableNodeIds: snapshotSourceRoutableNodeIds,
        topologySnapshot: persistedTopologySnapshot,
        retryMetadata,
        estimatedBytes,
        siblingPartitionIds,
        persistedSplitPlan,
      }),
      createdAt: now,
      updatedAt: now,
    }, tableInfo);
    if (!registration.workflow) {
      return this.refuseSplitOwnershipAtStart(workflowId, partitionId,
        registration, tableInfo);
    }
    const workflow = registration.workflow;
    this.logger.info(MANAGED_SPLIT_LOG_MSG.OWNERSHIP_CLAIMED, {workflowId,
      partitionId, fenceToken: workflow.fenceToken,
      ownerId: this.workflowOwnerId});

    try {
      const admissionResult = await this.evaluateSplitAdmission({
        candidateTargetNodeIds: snapshotCandidateTargetNodeIds,
        estimatedBytes,
        requiredReplicaCount: splitBootstrapReplicaCount,
        minimumRoutableSourceCount,
        sourceRoutableNodeIds: snapshotSourceRoutableNodeIds,
      });
      const compactAdmission = this.compactAdmissionResult(
        admissionResult,
        {
          discoveredTargetNodeIds: snapshotDiscoveredTargetNodeIds,
          candidateTargetNodeIds: snapshotCandidateTargetNodeIds,
          minimumRoutableSourceCount,
          estimatedBytes,
          sourceRoutableNodeIds: snapshotSourceRoutableNodeIds,
          isCriticalSystemPartition: false,
        },
      );
      const admissionGateOutcome = await this.resolveExecutionGateOutcome({
        partitionId,
        tableId,
        tableName,
        workflowId,
        targetVersion,
        retryMetadata,
        admissionResult,
        compactAdmission,
        workflowMetadata: workflow.metadata,
      });
      if (admissionGateOutcome.blocked === true) {
        return admissionGateOutcome.result;
      }

      const planOutcome = await this.resolveExecutionSplitPlan({
        persistedSplitPlan,
        partitionInfo,
        tableName,
        tableId,
        primaryKeyColumn,
        deferralContext: {
          workflowId,
          partitionId,
          tableId,
          tableName,
          targetVersion,
          admission: compactAdmission,
          retryMetadata,
        },
      });
      if (planOutcome.deferredExecution) {
        return planOutcome.deferredExecution;
      }
      const splitPlan = planOutcome.splitPlan;
      const childProvisioningTargetNodeIdsByPartitionId =
        this.planChildProvisioningTargetNodeIds({
          childPartitionIds: [
            splitPlan.leftPartition.partitionId,
            splitPlan.rightPartition.partitionId,
          ],
          eligibleNodeIds: compactAdmission.eligibleNodeIds,
          candidateTargetNodeIds: snapshotCandidateTargetNodeIds,
          sourceRoutableNodeIds: snapshotSourceRoutableNodeIds,
          replicaCount,
          preferredAnchorNodeId:
            partitionInfo.leader_node_id ||
            partitionInfo.leaderNodeId ||
            this.nodeId,
        });
      const bootstrapRoutingReadinessDimension =
        resolvePartitionWorkflowRoutingReadinessDimension(partitionId);
      const childProvisioningAttempt = {
        timeoutBudget: executionTimeoutBudget,
        cancellationToken: executionContext.cancellationToken,
      };
      const resolveChildProvisioningAttempt = () => (
        hasCallerTimeoutBudget ?
          childProvisioningAttempt :
          {
            timeoutBudget: createDefaultExecutionTimeoutBudget(),
            cancellationToken: executionContext.cancellationToken,
          }
      );
      const assertCurrentAttempt = () =>
        assertChildProvisioningAttempt(childProvisioningAttempt, this.now);
      const childProvisioningAdmissionByPartitionId =
        await this.probeChildProvisioningAdmissions({
          ...childProvisioningAttempt,
          partitionWorkflowId: workflowId,
          routingReadinessDimension: bootstrapRoutingReadinessDimension,
          childProvisioningTargetNodeIdsByPartitionId,
          minimumRoutableReplicaCount: splitBootstrapReplicaCount,
          requiredReplicaCount: splitBootstrapReplicaCount,
        });
      const transitionTopologySnapshot = {
        ...persistedTopologySnapshot,
        childProvisioningTargetNodeIdsByPartitionId: JSON.parse(
          JSON.stringify(childProvisioningTargetNodeIdsByPartitionId),
        ),
        childProvisioningAdmissionByPartitionId: JSON.parse(
          JSON.stringify(childProvisioningAdmissionByPartitionId),
        ),
      };
      const childProvisioningDeferral =
        await this.handleChildProvisioningPrecheckFailure({
          workflowId,
          partitionId,
          tableId,
          tableName,
          targetVersion,
          admission: compactAdmission,
          topologySnapshot: transitionTopologySnapshot,
          retryMetadata,
          minimumRoutableReplicaCount: splitBootstrapReplicaCount,
          childProvisioningAdmissionByPartitionId,
        });
      if (childProvisioningDeferral) {
        return childProvisioningDeferral;
      }
      // A change of the record (its plan delta merged onto the record's own
      // metadata at the change's turn); the canonical child participants
      // ride the same write (the encoder materializes them).
      const planDelta = {
        [PARTITION_TRANSITION_METADATA_FIELD.ADMISSION]:
          compactAdmission,
        [PARTITION_TRANSITION_METADATA_FIELD.TOPOLOGY_SNAPSHOT]:
          transitionTopologySnapshot,
        ...this.buildSplitPlanTransitionMetadata(splitPlan),
      };
      const prepared = await this.workflowCoordinator.updateWorkflow(
        workflowId, (current) => {
          assertCurrentAttempt();
          const issued = withIssuedSplitChildren(
            current.metadata,
            [splitPlan.leftPartition.partitionId,
              splitPlan.rightPartition.partitionId],
            current.metadata.workflowAttempt,
          );
          return {...current,
            status: PARTITION_TRANSITION_STATE.SPLIT_PREPARING,
            metadata: {...current.metadata, ...planDelta, ...issued}};
        });
      const transitionMetadata = prepared.metadata;

      const sourcePartitionKeyType =
        partitionInfo?.partition_key_type ??
        partitionInfo?.partitionKeyType ??
        resolveDeclaredPartitionKeyType(tableInfo, pkColumns);
      if (!sourcePartitionKeyType) {
        throw new Error(
          `Source partition key type authority is missing for partition ${partitionId}; split cannot proceed`,
        );
      }

      const leftPartitionMetadata = {
        partition_id: splitPlan.leftPartition.partitionId,
        table_id: tableId,
        table_name: tableName,
        partition_key_start: encodePartitionBoundaryForStorage(
          splitPlan.leftPartition.keyRange.start,
        ),
        partition_key_end: encodePartitionBoundaryForStorage(
          splitPlan.leftPartition.keyRange.end,
        ),
        partition_key_type: sourcePartitionKeyType,
        partition_version: targetVersion,
        split_descriptor_attempt: transitionMetadata.workflowAttempt,
        replica_count: replicaCount,
        size_bytes: 0,
        leader_node_id: null,
        state: ACTIVE_PARTITION_STATE,
        created_at: now,
        updated_at: now,
      };
      const rightPartitionMetadata = {
        partition_id: splitPlan.rightPartition.partitionId,
        table_id: tableId,
        table_name: tableName,
        partition_key_start: encodePartitionBoundaryForStorage(
          splitPlan.rightPartition.keyRange.start,
        ),
        partition_key_end: encodePartitionBoundaryForStorage(
          splitPlan.rightPartition.keyRange.end,
        ),
        partition_key_type: sourcePartitionKeyType,
        partition_version: targetVersion,
        split_descriptor_attempt: transitionMetadata.workflowAttempt,
        replica_count: replicaCount,
        size_bytes: 0,
        leader_node_id: null,
        state: ACTIVE_PARTITION_STATE,
        created_at: now,
        updated_at: now,
      };

      await this.ensureChildPartitionMetadata({
        leftPartitionMetadata,
        rightPartitionMetadata,
        assertEffectAllowed: assertCurrentAttempt,
      });
      await Promise.all([
        this.waitForTablePartitionMetadata(
          tableId,
          splitPlan.leftPartition.partitionId,
          executionTimeoutBudget,
        ),
        this.waitForTablePartitionMetadata(
          tableId,
          splitPlan.rightPartition.partitionId,
          executionTimeoutBudget,
        ),
      ]);

      const leftChildAttempt = resolveChildProvisioningAttempt();
      assertChildProvisioningAttempt(leftChildAttempt, this.now);
      await markTargetProvisioningDispatched(this, workflowId,
        splitPlan.leftPartition.partitionId);
      await this.provisionInitialTablePartition({
        partitionWorkflowId: workflowId,
        tableId,
        tableName,
        tableMetadata: pickBootstrapTableMetadataFields(tableInfo),
        partitionId: splitPlan.leftPartition.partitionId,
        partitionMetadata: leftPartitionMetadata,
        replicaCount,
        minimumRoutableReplicaCount: splitBootstrapReplicaCount,
        targetNodeIds:
          childProvisioningTargetNodeIdsByPartitionId[
            splitPlan.leftPartition.partitionId
          ] || snapshotCandidateTargetNodeIds,
        admissionConvergence:
          childProvisioningAdmissionByPartitionId[
            splitPlan.leftPartition.partitionId
          ] || null,
        ...leftChildAttempt,
        topologySnapshot: transitionTopologySnapshot,
        routingReadinessDimension: bootstrapRoutingReadinessDimension,
      });
      const rightChildAttempt = resolveChildProvisioningAttempt();
      assertChildProvisioningAttempt(rightChildAttempt, this.now);
      await markTargetProvisioningDispatched(this, workflowId,
        splitPlan.rightPartition.partitionId);
      await this.provisionInitialTablePartition({
        partitionWorkflowId: workflowId,
        tableId,
        tableName,
        tableMetadata: pickBootstrapTableMetadataFields(tableInfo),
        partitionId: splitPlan.rightPartition.partitionId,
        partitionMetadata: rightPartitionMetadata,
        replicaCount,
        minimumRoutableReplicaCount: splitBootstrapReplicaCount,
        targetNodeIds:
          childProvisioningTargetNodeIdsByPartitionId[
            splitPlan.rightPartition.partitionId
          ] || snapshotCandidateTargetNodeIds,
        admissionConvergence:
          childProvisioningAdmissionByPartitionId[
            splitPlan.rightPartition.partitionId
          ] || null,
        ...rightChildAttempt,
        topologySnapshot: transitionTopologySnapshot,
        routingReadinessDimension: bootstrapRoutingReadinessDimension,
      });

      const backfilling = await this.workflowCoordinator.updateWorkflow(
        workflowId, (current) => ({...current,
          status: PARTITION_TRANSITION_STATE.SPLIT_BACKFILLING}));

      await startSourceReplicationWithConfirmation({
        start: () => this.startSplitReplicationOnSourcePartition(
          partitionId, tableId, tableName, backfilling.metadata),
        isRetryable: (error) => this.isRetryablePostAdmissionExecutionError(error),
        confirm: () => this.confirmSplitReplicationStart(
          backfilling.metadata, tableId, tableName),
      });

      this.logger.info(QUERY_LOG_MSG.TABLE_SPLIT_PREPARED, {
        partitionId,
        tableId,
        tableName,
        targetVersion,
        targetPartitionIds:
          transitionMetadata[
            PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS
          ],
        workflowId,
      });

      return {
        success: true,
        partitionId,
        tableId,
        tableName,
        workflowId,
        targetVersion,
        admission: compactAdmission,
        splitKey:
          transitionMetadata[PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY],
        targetPartitionIds:
          transitionMetadata[
            PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS
          ],
      };
    } catch (error) {
      const activeWorkflow = this.workflowCoordinator.getWorkflowById(
        workflowId,
      );
      const deferredExecution =
        await this.handleRetryablePostAdmissionExecutionFailure({
          workflowId,
          partitionId,
          tableId,
          tableName,
          targetVersion,
          retryMetadata,
          hasCallerTimeoutBudget,
          admission:
            activeWorkflow?.metadata?.[
              PARTITION_TRANSITION_METADATA_FIELD.ADMISSION
            ] || null,
          error,
        });
      if (deferredExecution) {
        return deferredExecution;
      }
      await this.persistExecutionFailure(workflowId, error);
      throw error;
    } finally {
      this.workflowCoordinator.removeWorkflow(workflow.workflowId);
    }
  }
}

function assignManagedSplitWorkflowMethods(targetPrototype, sourcePrototype) {
  for (const methodName of Object.getOwnPropertyNames(sourcePrototype)) {
    if (methodName === LOCAL_STR_CONSTRUCTOR) {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(
      sourcePrototype,
      methodName,
    );
    Object.defineProperty(targetPrototype, methodName, descriptor);
  }
}

for (const mixin of [
  ManagedSplitWorkflowStateMethods,
  ManagedSplitWorkflowExecutionGateMethods,
  ManagedSourceReplicationStartConfirmationMethods,
  ManagedSplitWorkflowProvisioningMethods,
  ManagedSplitWorkflowDissolutionMethods,
  ManagedSplitWorkflowOwnershipMethods,
  ManagedSplitWorkflowCutoverReadinessMethods,
  ManagedSplitWorkflowAbortMethods,
]) {
  assignManagedSplitWorkflowMethods(
    ManagedSplitWorkflow.prototype,
    mixin.prototype,
  );
}

export {
  ManagedSplitWorkflow,
};
