import {committedCaptureAbort, uncertifiedCaptureAbortStep} from
  './managed-workflow-source-capture.js';
import {sameMergeSiblings} from './managed-merge-target-cleanup.js';
import {workflowHasUncertifiedCatchup} from './partition-source-snapshot-checkpoint.js';
import {PRESSURE_GOVERNOR_ACTION, PRESSURE_WORK_CLASS, PressureGovernor} from
  '../control-plane/pressure-governor.js';
import {PARTICIPANT_ACK_FIELD, PARTICIPANT_ACK_RESULT} from
  '../workflow/workflow-constants.js';
import {
  phaseChange, refusedStepAs,
} from './managed-workflow-record-changes.js';
import {
  claimWorkflowOwnershipCore,
  delegateForeignWorkflowToResume,
  isForeignWorkflowOwner,
  renewWorkflowOwnershipCore,
} from './managed-workflow-ownership-core.js';
import {
  MANAGED_MERGE_ERROR_MSG,
  WORKFLOW_FAMILY,
  MANAGED_MERGE_LOG_MSG,
  MERGE_OWNER_MANAGED_PHASES,
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  PRE_CUTOVER_MERGE_STATES,
  RESUME_TRIGGER,
  endsSourceExecutionAttempt,
} from './partition-constants.js';
import {
  MERGE_ACK_CATCHUP_SATISFIED_STATUSES,
  MERGE_ACK_FAILURE_STATUSES,
  MERGE_ACK_STATUS,
  MERGE_PARTICIPANT_KEY_SEPARATOR,
  MERGE_PARTICIPANT_PREFIX,
  isMergeSourceAckTransitionAllowed,
} from './merge-ack-constants.js';
import {acknowledgeSourceStartAtRecordTurn, mergeStartAuthorization} from
  './managed-source-replication-start-authorization.js';
import {buildManagedOwnershipRefusalOutcome} from './managed-split-retry-policy.js';
import {resolveMergeAbortRedrivePartitionId} from './managed-merge-workflow-dissolution-methods.js';

const LOCAL_STR_PARTITION_MERGE_WORKFLOW = 'partition:merge:workflow';
const LOCAL_STR_CONTROL_PLANE_WRITE = 'control-plane:write';
const LOCAL_STR_CONTROL_PLANE_BACKPRESSURE = 'control_plane_backpressure';

async function reactToMergeCutoverOnAck(owner, workflowId, ack) {
  const current = owner.resolveWorkflowState(workflowId);
  const ackFence = ack?.[PARTICIPANT_ACK_FIELD.FENCE_TOKEN];
  const matchesFence = (state) =>
    !Number.isInteger(ackFence) || state?.fenceToken === ackFence;
  if (current?.status === PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE) {
    return matchesFence(current);
  }
  if (isForeignWorkflowOwner(owner, current)) {
    const applied = await delegateForeignWorkflowToResume(owner, workflowId, current);
    return applied && matchesFence(owner.resolveWorkflowState(workflowId));
  }
  return owner.applyMergeCutoverIfReady(workflowId);
}

async function resolveDuplicateMergeCutoverOutcome(owner, workflowId,
  ackResult, ackStatus, ack) {
  if (ackResult?.result !== PARTICIPANT_ACK_RESULT.DUPLICATE ||
      ackStatus !== MERGE_ACK_STATUS.CATCHUP_READY) return {handled: false};
  return {handled: true, outcome: {...ackResult,
    mergeCutoverApplied: await reactToMergeCutoverOnAck(owner, workflowId, ack)}};
}

function dispatchMergeAbort(owner, workflowId, ackStatus, work) {
  work.catch((error) => owner.logger.error(MANAGED_MERGE_LOG_MSG.ABORT_DISPATCH_FAILED, {
    workflowId, ackStatus, error: error?.message || error,
  }));
}

async function handleRejectedMergeAck(owner, workflowId, ackResult, ackStatus, ack) {
  const current = owner.resolveWorkflowState(workflowId);
  const foreignDup = ackResult?.result === PARTICIPANT_ACK_RESULT.DUPLICATE &&
    isForeignWorkflowOwner(owner, current);
  if (foreignDup && MERGE_ACK_FAILURE_STATUSES.has(ackStatus)) {
    dispatchMergeAbort(owner, workflowId, ackStatus,
      delegateForeignWorkflowToResume(owner, workflowId, current));
  } else if (foreignDup && ackStatus === MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED) {
    await delegateForeignWorkflowToResume(owner, workflowId, current);
  } else {
    await owner.resumeMergeDissolutionOnRedelivery(workflowId, ackResult, ack);
  }
  return owner.buildRejectedMergeAckOutcome(workflowId, ackResult);
}

async function buildAcceptedMergeAckOutcome(owner, workflow, workflowId,
  ackResult, ackStatus, ack) {
  let mergeCutoverApplied = workflow.status === PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE;
  if (MERGE_ACK_FAILURE_STATUSES.has(ackStatus)) {
    const current = owner.resolveWorkflowState(workflowId);
    const work = isForeignWorkflowOwner(owner, current) ?
      delegateForeignWorkflowToResume(owner, workflowId, current) :
      owner.abortMergeOnSourceFailure(workflowId, ackStatus);
    dispatchMergeAbort(owner, workflowId, ackStatus, work);
    mergeCutoverApplied = false;
  }
  if (ackStatus === MERGE_ACK_STATUS.CATCHUP_READY) {
    mergeCutoverApplied = await reactToMergeCutoverOnAck(owner, workflowId, ack);
  }
  if (ackStatus === MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED) {
    const current = owner.resolveWorkflowState(workflowId);
    await (isForeignWorkflowOwner(owner, current) ?
      delegateForeignWorkflowToResume(owner, workflowId, current) :
      owner.finalizeMergeDissolutionEvidence(workflowId));
  }
  return {...ackResult, mergeCutoverApplied};
}

const DEFAULT_RETRY_BASE_DELAY_MS = 5000;
const MANAGED_MERGE_MUTATION_OPTIONS = Object.freeze({
  workClass: PRESSURE_WORK_CLASS.READINESS,
});
/**
 * Lane-key suffix for runStep calls inside a FIFO owner-lane slot (avoids
 * OperationLane.runExclusive coalescing while strictly serialized by the FIFO).
 * @type {string}
 */
const MERGE_OWNER_STEP_LANE_SUFFIX = ':owner-step';

const MERGE_EXECUTION_GATE_STATE = Object.freeze({
  SCHEDULED_RETRY: 'scheduled_retry',
  PRESSURE_DEFERRED: 'pressure_deferred',
  ADMISSION_DENIED: 'admission_denied',
  ALLOWED: 'allowed',
});

class ManagedMergeWorkflowExecutionGateMethods {
  /**
   * Run one owner-scoped step strictly AFTER every previously enqueued
   * step for the same owner key (FIFO).
   * @param {string} ownerKey - Merge owner key.
   * @param {Function} stepFactory - Async step to run.
   * @return {Promise<*>} The step's own settlement.
   */
  runSerializedOwnerStep(ownerKey, stepFactory) {
    const previousTail =
      this.mergeOwnerLaneTailByOwnerKey.get(ownerKey) || Promise.resolve();
    const execution = previousTail
      .catch(() => {})
      .then(() => stepFactory());
    const tail = execution
      .catch(() => {})
      .finally(() => {
        if (this.mergeOwnerLaneTailByOwnerKey.get(ownerKey) === tail) {
          this.mergeOwnerLaneTailByOwnerKey.delete(ownerKey);
        }
      });
    this.mergeOwnerLaneTailByOwnerKey.set(ownerKey, tail);
    return execution;
  }

  /**
   * Resolve when every currently enqueued owner-lane step for one
   * workflow has settled (fire-and-forget aborts included). Observability
   * surface for guards and diagnostics.
   * @param {string} workflowId
   * @return {Promise<void>}
   */
  async settleMergeOwnerLaneForWorkflow(workflowId) {
    const workflow = this.resolveWorkflowState(workflowId);
    const ownerKey = this.isMergeWorkflowStateUnavailable(workflow) ?
      '' : String(workflow.ownerKey || '');
    await (this.mergeOwnerLaneTailByOwnerKey.get(ownerKey) ||
      Promise.resolve());
  }

  /**
   * Resolve the shared pressure governor for this node.
   * @return {PressureGovernor}
   * @private
   */
  getPressureGovernor() {
    if (this.pressureGovernor) {
      this.pressureGovernor.configure?.({
        messageRouter: this.messageRouter,
      });
      return this.pressureGovernor;
    }
    this.pressureGovernor = PressureGovernor.getShared({
      nodeId: this.nodeId,
      messageRouter: this.messageRouter,
    });
    return this.pressureGovernor;
  }

  /**
   * Evaluate node-local pressure for merge execution.
   * @param {Object} [executionContext={}]
   * @return {Object}
   * @private
   */
  evaluatePressure(executionContext = {}) {
    return this.getPressureGovernor().evaluate({
      workClass: executionContext.workClass || PRESSURE_WORK_CLASS.BACKGROUND,
      resourceKeys: [
        LOCAL_STR_PARTITION_MERGE_WORKFLOW,
        LOCAL_STR_CONTROL_PLANE_WRITE,
      ],
    });
  }

  /**
   * Build a typed merge deferral without creating new durable control-plane
   * writes while the local node is already hot.
   * @param {Object} options
   * @return {Object}
   * @private
   */
  buildPressureDeferredResult(options = {}) {
    const pressureDecision = options.pressureDecision || {};
    const retryAfterMs = Number.isFinite(pressureDecision.retryAfterMs) ?
      pressureDecision.retryAfterMs :
      DEFAULT_RETRY_BASE_DELAY_MS;
    const nextAttemptAt = new Date(this.now() + retryAfterMs).toISOString();
    return {
      success: false,
      sourcePartitionIds: options.sourcePartitionIds || [],
      ...this.buildMergeResultIdentity(options),
      state: PARTITION_TRANSITION_STATE.DEFERRED,
      error: LOCAL_STR_CONTROL_PLANE_BACKPRESSURE,
      retryScheduled: true,
      nextAttemptAt,
      retry: this.buildPressureDeferredRetryBlock(
        options.retryMetadata,
        nextAttemptAt,
        retryAfterMs,
      ),
      pressureAction: pressureDecision.action || null,
      pressureSummary: pressureDecision.summary || null,
    };
  }

  /**
   * Build the shared identity fields carried by every gate result.
   * @param {Object} options
   * @return {Object}
   * @private
   */
  buildMergeResultIdentity(options) {
    return {
      tableId: options.tableId || null,
      tableName: options.tableName || null,
      workflowId: options.workflowId || null,
      targetVersion: options.targetVersion || null,
    };
  }

  /**
   * Build the retry block carried by a pressure-deferred merge result.
   * @param {Object|null} retryMetadata
   * @param {string} nextAttemptAt
   * @param {number} retryAfterMs
   * @return {Object}
   * @private
   */
  buildPressureDeferredRetryBlock(retryMetadata, nextAttemptAt, retryAfterMs) {
    return {
      attemptCount: retryMetadata?.attemptCount || 1,
      lastAttemptAt:
        retryMetadata?.lastAttemptAt ||
        new Date(this.now()).toISOString(),
      nextAttemptAt,
      backoffMs: retryAfterMs,
      scheduledState: PARTITION_TRANSITION_STATE.DEFERRED,
    };
  }

  /**
   * Build canonical control-plane mutation options for managed merge
   * lifecycle writes.
   * @param {Object} [options={}]
   * @return {Object}
   * @private
   */
  buildManagedMergeMutationOptions(options = {}) {
    return {
      ...MANAGED_MERGE_MUTATION_OPTIONS,
      ...(options && typeof options === 'object' ? options : {}),
    };
  }

  /**
   * Advance the durable merge phase for a given workflow (FIFO-serialized;
   * predecessor status is re-validated inside the step).
   * @param {string} workflowId - Active workflow identifier.
   * @param {string} nextPhase - Target PARTITION_TRANSITION_STATE value.
   * @param {Object} [phaseMetadata] - Additional metadata fields to merge.
   * @param {ReadonlySet<string>} [expectedPredecessorStates]
   * @return {Promise<boolean>} True when the phase was advanced.
   */
  async advanceMergePhase(
    workflowId,
    nextPhase,
    phaseMetadata = {},
    expectedPredecessorStates = PRE_CUTOVER_MERGE_STATES,
  ) {
    if (!MERGE_OWNER_MANAGED_PHASES.has(nextPhase)) {
      throw new Error(MANAGED_MERGE_ERROR_MSG.INVALID_PHASE_TRANSITION);
    }

    const workflow = this.resolveWorkflowState(workflowId);
    if (this.isMergeWorkflowStateUnavailable(workflow)) {
      throw new Error(MANAGED_MERGE_ERROR_MSG.WORKFLOW_NOT_FOUND);
    }

    if (nextPhase === PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE) {
      return this.applyMergeCutoverIfReady(workflowId);
    }

    return this.runSerializedOwnerStep(workflow.ownerKey, () =>
      this.workflowStepRunner.runStep({
        workflowId,
        ownerKey: workflow.ownerKey + MERGE_OWNER_STEP_LANE_SUFFIX,
        stepName: nextPhase,
        execute: async ({workflow: currentWorkflow}) => {
          // A queued change: the projection read below is then current.
          const ownership = await this.renewMergeWorkflowOwnership(workflowId);
          return this.buildMergePhaseAdvanceStepResult({
            workflowId,
            nextPhase,
            phaseMetadata,
            expectedPredecessorStates,
            currentWorkflow,
            ownership,
          });
        },
      }).catch(refusedStepAs(false)),
    );
  }

  /**
   * Build one phase-advance step result after re-validating the
   * workflow's current status inside the serialized step.
   * @param {Object} input
   * @return {Object} Step result ({result: false} = refused, nothing
   *   persisted).
   * @private
   */
  buildMergePhaseAdvanceStepResult(input) {
    if (!input.expectedPredecessorStates.has(input.currentWorkflow.status)) {
      this.logger.warn(MANAGED_MERGE_LOG_MSG.PHASE_ADVANCE_REFUSED, {
        workflowId: input.workflowId,
        nextPhase: input.nextPhase,
        status: input.currentWorkflow.status,
      });
      return {result: false};
    }
    return {
      nextStep: input.nextPhase,
      reason: input.nextPhase,
      // The renewed ownership fence + owner identity ride the
      // transition so the storage-backed assertTransitionFence engages
      // (mirrors the split owner).
      fenceToken: input.ownership?.fenceToken,
      ownerId: input.ownership?.ownerId,
      // Re-checked on the record at the change's turn.
      change: phaseChange(input.nextPhase, input.expectedPredecessorStates,
        input.phaseMetadata),
      result: true,
    };
  }

  /**
   * Explicit participant transition graph validator (mirrors the split
   * owner): merge source participants (keyed source-partition:<id>)
   * follow the declared graph; the owner-recorded merged-target
   * provisioning outcome is admitted unconditionally.
   * @param {string} participantKey
   * @param {string|null} fromStatus
   * @param {string} toStatus
   * @return {boolean}
   * @private
   */
  isMergeParticipantTransitionAllowed(participantKey, fromStatus, toStatus) {
    if (String(participantKey || '').startsWith(
      MERGE_PARTICIPANT_PREFIX.SOURCE_PARTITION +
        MERGE_PARTICIPANT_KEY_SEPARATOR,
    )) {
      return isMergeSourceAckTransitionAllowed(fromStatus, toStatus);
    }
    return true;
  }

  /**
   * Claim durable ownership of one merge workflow for this owner (new
   * epoch), or renew an existing claim (same fence, extended lease).
   * Never throws on contention (mirrors the schema-provisioning owner).
   * @param {string} workflowId
   * @param {Object} [options]
   * @param {boolean} [options.renew] - Renew at the current fence.
   * @return {Promise<Object>} Claim result ({accepted, result, workflow}).
   * @private
   */
  async claimMergeWorkflowOwnership(workflowId, options = {}) {
    return claimWorkflowOwnershipCore(this, workflowId, options);
  }

  /**
   * The typed outcome of a merge whose start-time claim was refused (claim
   * before register: nothing was written, nothing is registered): a live
   * foreign lease, or a registration compare-and-swap another owner's write
   * beat. This node must not drive the workflow; a retiring record is handed
   * to the durable resume (it waits for that lease's expiry).
   * @param {string} workflowId
   * @param {string[]} sourcePartitionIds - Log context.
   * @param {Object} registration - registerWorkflowWithClaim's refusal.
   * @param {Object|null} tableInfo - The record as read.
   * @return {Object} Refusal result.
   * @private
   */
  refuseMergeOwnershipAtStart(workflowId, sourcePartitionIds, registration,
    tableInfo) {
    const outcome = buildManagedOwnershipRefusalOutcome({
      nowMs: this.now(), registration,
    });
    this.logger.info(MANAGED_MERGE_LOG_MSG.OWNERSHIP_CLAIM_REFUSED, {
      workflowId, sourcePartitionIds, result: registration.refusal,
      reason: outcome.reason, nextAttemptAt: outcome.nextAttemptAt,
      recordOwnerId: outcome.recordOwnerId,
      recordLeaseExpiresAt: outcome.recordLeaseExpiresAt,
    });
    const tableId = String(tableInfo?.table_id ?? '');
    const current = (this.listTableInfos?.() || []).find((row) =>
      String(row?.table_id ?? '') === tableId) || tableInfo;
    if (current) {
      this.resumeGroupRetirement?.(current, RESUME_TRIGGER.START_REFUSED)
        ?.catch(() => {});
    }
    return {success: false, sourcePartitionIds, workflowId, ...outcome};
  }

  async renewMergeWorkflowOwnership(workflowId) {
    return renewWorkflowOwnershipCore(
      this, workflowId, MANAGED_MERGE_LOG_MSG.OWNERSHIP_LOST,
    );
  }

  /**
   * Accept a typed source-side participant acknowledgement, persist it
   * through the durable coordinator, and react on cutover and dissolution.
   * @param {string} workflowId - Durable workflow identity.
   * @param {Object} ack - Acknowledgement payload.
   * @param {Object|null} [startContext=null]
   * @return {Promise<Object>} Acknowledgement result with mergeCutoverApplied.
   */
  async acknowledgeMergeSourceParticipant(workflowId, ack,
    startContext = null) {
    if (!workflowId) {
      throw new Error(MANAGED_MERGE_ERROR_MSG.WORKFLOW_NOT_FOUND);
    }
    const workflow = this.resolveWorkflowState(workflowId);
    if (this.isMergeWorkflowStateUnavailable(workflow)) {
      throw new Error(MANAGED_MERGE_ERROR_MSG.WORKFLOW_NOT_FOUND);
    }
    const ackStatus = ack?.[PARTICIPANT_ACK_FIELD.STATUS]; // absent: no status branch matches
    const ackResult = await acknowledgeSourceStartAtRecordTurn(
      this.workflowCoordinator, workflowId, ack, startContext, ackStatus,
      MERGE_ACK_STATUS.SNAPSHOT_STARTED, mergeStartAuthorization);

    const duplicateOutcome = await resolveDuplicateMergeCutoverOutcome(
      this, workflowId, ackResult, ackStatus, ack);
    if (duplicateOutcome.handled) return duplicateOutcome.outcome;
    if (ackResult?.result !== PARTICIPANT_ACK_RESULT.ACCEPTED) {
      return handleRejectedMergeAck(
        this, workflowId, ackResult, ackStatus, ack);
    }

    return buildAcceptedMergeAckOutcome(
      this, workflow, workflowId, ackResult, ackStatus, ack);
  }

  /**
   * Log and shape the typed outcome for a rejected source-side
   * acknowledgement: the rejection is surfaced to the caller with the
   * cutover explicitly not applied.
   *
   * @param {string} workflowId
   * @param {Object} ackResult - Rejected acknowledgeParticipant result.
   * @return {Object} ackResult extended with {mergeCutoverApplied: false}.
   * @private
   */
  buildRejectedMergeAckOutcome(workflowId, ackResult) {
    this.logger.warn(MANAGED_MERGE_LOG_MSG.ACK_REJECTED, {
      workflowId,
      result: ackResult?.result,
      currentFenceToken: ackResult?.currentFenceToken,
      receivedFenceToken: ackResult?.receivedFenceToken,
      currentStatus: ackResult?.currentStatus,
    });
    return {
      ...ackResult,
      mergeCutoverApplied: false,
    };
  }

  /**
   * Abort the merge fail-safe on a pre-cutover source failure
   * acknowledgement: persist a FAILED transition (whose durable mutation
   * withdraws pending_partition_version, leaving the source partitions
   * authoritative) and tear down the provisioned-but-never-authoritative
   * merged target. Post-cutover failures are recorded but cannot
   * un-promote the epoch.
   *
   * @param {string} workflowId
   * @param {string} ackStatus - The failure MERGE_ACK_STATUS received.
   * @return {Promise<boolean>} True when the merge is (now) aborted.
   * @private
   */
  async abortMergeOnSourceFailure(workflowId, ackStatus) {
    const workflow = this.resolveWorkflowState(workflowId);
    if (this.isMergeWorkflowStateUnavailable(workflow)) return false;
    const partitionId = resolveMergeAbortRedrivePartitionId(workflow);
    const attempt = workflow.metadata?.workflowAttempt;
    if (workflow.status === PARTITION_TRANSITION_STATE.FAILED) {
      this.groupRetirementRedrive?.settle?.(workflowId, partitionId, attempt);
      return true;
    }
    if (endsSourceExecutionAttempt(workflow.status)) {
      this.groupRetirementRedrive?.settle?.(workflowId, partitionId, attempt);
      return false;
    }
    if (!PRE_CUTOVER_MERGE_STATES.has(workflow.status)) {
      this.groupRetirementRedrive?.settle?.(workflowId, partitionId, attempt);
      this.logger.error(MANAGED_MERGE_LOG_MSG.POST_CUTOVER_SOURCE_FAILURE_RECORDED,
        {workflowId, status: workflow.status, ackStatus});
      return false;
    }
    return this.runMergeAbortWithRedrive(
      workflow, ackStatus, MERGE_OWNER_STEP_LANE_SUFFIX,
    );
  }

  /**
   * Apply the durable merge cutover once every source participant has
   * reported catch-up readiness. Single-path decision: evidence is the
   * persisted participant statuses; the outcome is either "applied" or
   * "awaiting sources".
   *
   * @param {string} workflowId
   * @return {Promise<boolean>} True when the durable cutover is active.
   * @private
   */
  async applyMergeCutoverIfReady(workflowId) {
    const workflow = this.resolveWorkflowState(workflowId);
    if (this.isMergeWorkflowStateUnavailable(workflow)) {
      return false;
    }
    if (workflow.status ===
        PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE) {
      return true;
    }
    if (!PRE_CUTOVER_MERGE_STATES.has(workflow.status)) {
      // Aborted (FAILED) or otherwise non-running workflows must never be
      // promoted by a late or stale CATCHUP_READY acknowledgement.
      this.logger.warn(
        MANAGED_MERGE_LOG_MSG.CUTOVER_REFUSED_NOT_PRE_CUTOVER,
        {workflowId, status: workflow.status},
      );
      return false;
    }
    if (workflowHasUncertifiedCatchup(workflow, WORKFLOW_FAMILY.MERGE)) {
      return this.applyMergeCutoverStep(workflowId, workflow.ownerKey);
    }
    if (!this.areAllMergeSourcesAtStatus(
      workflow,
      MERGE_ACK_CATCHUP_SATISFIED_STATUSES,
    )) {
      this.logger.info(MANAGED_MERGE_LOG_MSG.CUTOVER_AWAITING_SOURCES, {
        workflowId,
        status: workflow.status,
      });
      return false;
    }

    if (workflow.status !== PARTITION_TRANSITION_STATE.MERGE_CATCHUP) {
      const catchupAdvanced = await this.advanceMergePhase(
        workflowId,
        PARTITION_TRANSITION_STATE.MERGE_CATCHUP,
      );
      if (catchupAdvanced !== true) {
        return false;
      }
    }
    const cutoverApplied = await this.applyMergeCutoverStep(
      workflowId,
      workflow.ownerKey,
    );
    if (cutoverApplied !== true) {
      return false;
    }
    this.logger.info(MANAGED_MERGE_LOG_MSG.CUTOVER_APPLIED, {
      workflowId,
      tableId: workflow.tableId,
    });
    return true;
  }

  /**
   * The cutover step itself, FIFO-serialized on the owner lane: after
   * re-validating the CURRENT status, carry every non-participating
   * sibling descriptor forward into the target epoch (re-validated
   * against the authoritative partitions rows, not just the plan-time
   * snapshot), then persist the MERGE_CUTOVER_ACTIVE transition whose
   * durable mutation promotes the epoch. Sibling promotion happens inside
   * the same lane slot so an abort can never land between the promotion
   * and the epoch write.
   * @param {string} workflowId
   * @param {string} ownerKey
   * @return {Promise<boolean>} True when the durable cutover applied.
   * @private
   */
  async applyMergeCutoverStep(workflowId, ownerKey) {
    const result = await this.runSerializedOwnerStep(ownerKey, () =>
      this.workflowStepRunner.runStep({
        workflowId,
        ownerKey: ownerKey + MERGE_OWNER_STEP_LANE_SUFFIX,
        stepName: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
        execute: async ({workflow: currentWorkflow}) => {
          // Renew first (a change queued behind every earlier one, a failure
          // ack among them): the projection checked below is current.
          const ownership = await this.renewMergeWorkflowOwnership(
            workflowId,
          );
          const abort = uncertifiedCaptureAbortStep(currentWorkflow, WORKFLOW_FAMILY.MERGE,
            PRE_CUTOVER_MERGE_STATES, ownership);
          if (abort) return abort;
          if (!this.isMergeCutoverAdmissible(currentWorkflow)) {
            this.logger.warn(MANAGED_MERGE_LOG_MSG.PHASE_ADVANCE_REFUSED, {
              workflowId,
              nextPhase: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
              status: currentWorkflow.status,
            });
            return {result: false};
          }
          const attempt = currentWorkflow.metadata.workflowAttempt;
          const siblingPartitionIds = await this.promoteMergeSiblings(currentWorkflow);
          return {
            nextStep: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
            reason: PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
            fenceToken: ownership.fenceToken,
            ownerId: ownership.ownerId,
            // Re-checked on the record at its turn (a failure ack refuses).
            change: phaseChange(
              PARTITION_TRANSITION_STATE.MERGE_CUTOVER_ACTIVE,
              PRE_CUTOVER_MERGE_STATES, {
                [PARTITION_TRANSITION_METADATA_FIELD.CUTOVER_APPLIED_AT]:
                  this.now(),
                [PARTITION_TRANSITION_METADATA_FIELD.SIBLING_PARTITION_IDS]:
                  siblingPartitionIds,
              }, (record) => record.metadata.workflowAttempt === attempt &&
                sameMergeSiblings(record.metadata, siblingPartitionIds) &&
                this.isMergeCutoverAdmissible(record)),
            result: true,
          };
        },
      }).catch(refusedStepAs(false)),
    );
    if (result === true || result === false) return result;
    const workflow = this.resolveWorkflowState(workflowId);
    if (committedCaptureAbort(workflow, result)) {
      await this.resumeAbortedMergeCleanup(workflowId, workflow);
    }
    return false;
  }

  /**
   * Build one canonical scheduled-retry gate result.
   * @param {Object} input
   * @return {Object}
   * @private
   */
  buildScheduledRetryExecutionResult(input) {
    return {
      success: false,
      sourcePartitionIds: input.sourcePartitionIds,
      tableId: input.tableId,
      tableName: input.tableName,
      workflowId: input.workflowId,
      targetVersion: input.targetVersion,
      state: input.existingTransition.state,
      retryScheduled: true,
      nextAttemptAt: input.scheduledRetry.nextAttemptAt,
      retry: input.scheduledRetry,
    };
  }

  /**
   * Build one canonical admission-denied execution result.
   * @param {Object} input
   * @return {Object}
   * @private
   */
  buildAdmissionDeniedExecutionResult(input) {
    return {
      success: false,
      sourcePartitionIds: input.sourcePartitionIds,
      tableId: input.tableId,
      tableName: input.tableName,
      workflowId: input.workflowId,
      targetVersion: input.targetVersion,
      state: input.deniedState,
      admission: input.compactAdmission,
      retry: input.deniedRetryMetadata,
    };
  }

  /**
   * Select the single execution-gate state from normalized evidence.
   * @param {Object} input
   * @return {string}
   * @private
   */
  resolveMergeExecutionGateState(input) {
    return input.scheduledRetry?.retryDue === false ?
      MERGE_EXECUTION_GATE_STATE.SCHEDULED_RETRY :
      input.pressureDecision?.action === PRESSURE_GOVERNOR_ACTION.DEFER ?
        MERGE_EXECUTION_GATE_STATE.PRESSURE_DEFERRED :
        input.admissionResult?.allowed === false ?
          MERGE_EXECUTION_GATE_STATE.ADMISSION_DENIED :
          MERGE_EXECUTION_GATE_STATE.ALLOWED;
  }

  /**
   * Resolve one canonical execution-gate outcome for merge admission.
   * @param {Object} input - Execution-gate evidence.
   * @return {Promise<{blocked: boolean, result?: Object}>} Gate outcome.
   * @private
   */
  async resolveMergeExecutionGateOutcome(input) {
    const gateState = this.resolveMergeExecutionGateState(input);
    switch (gateState) {
    case MERGE_EXECUTION_GATE_STATE.SCHEDULED_RETRY:
      return {
        blocked: true,
        result: this.buildScheduledRetryExecutionResult(input),
      };
    case MERGE_EXECUTION_GATE_STATE.PRESSURE_DEFERRED:
      return {
        blocked: true,
        result: this.buildPressureDeferredResult({
          sourcePartitionIds: input.sourcePartitionIds,
          tableId: input.tableId,
          tableName: input.tableName,
          workflowId: input.workflowId,
          targetVersion: input.targetVersion,
          retryMetadata: input.retryMetadata,
          pressureDecision: input.pressureDecision,
        }),
      };
    case MERGE_EXECUTION_GATE_STATE.ADMISSION_DENIED: {
      const deniedState = this.resolveAdmissionDeniedState(
        input.admissionResult.decisionType,
      );
      const deniedRetryMetadata = this.buildScheduledRetryMetadata(
        input.retryMetadata,
        deniedState,
      );
      const deniedDelta = {
        [PARTITION_TRANSITION_METADATA_FIELD.ADMISSION]:
          input.compactAdmission,
        [PARTITION_TRANSITION_METADATA_FIELD.RETRY]:
          deniedRetryMetadata,
      };
      await this.workflowCoordinator.recordExecutionOutcome(input.workflowId,
        {status: deniedState, delta: deniedDelta,
          incident: {reason: input.admissionResult.decisionType}});
      return {
        blocked: true,
        result: this.buildAdmissionDeniedExecutionResult({
          sourcePartitionIds: input.sourcePartitionIds,
          tableId: input.tableId,
          tableName: input.tableName,
          workflowId: input.workflowId,
          targetVersion: input.targetVersion,
          deniedState,
          compactAdmission: input.compactAdmission,
          deniedRetryMetadata,
        }),
      };
    }
    default:
      return {blocked: false};
    }
  }
}

export {
  ManagedMergeWorkflowExecutionGateMethods,
};
