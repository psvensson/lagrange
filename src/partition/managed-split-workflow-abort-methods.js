import {sameSourceFailure} from './managed-split-descriptor-cleanup.js';
import {RECORD_CHANGE_REFUSAL, refuseRecordChange} from './managed-workflow-record-store.js';
import {reportGroupRetirementFailure} from './group-retirement-redrive.js';
import {
  MANAGED_SPLIT_LOG_MSG,
  PARTITION_TRANSITION_STATE,
  endsSourceExecutionAttempt,
} from './partition-constants.js';
import {
  abortChange,
  refusedStepAs,
} from './managed-workflow-record-changes.js';
import {
  PRE_CUTOVER_SPLIT_STATES,
  SPLIT_OWNER_STEP_LANE_SUFFIX,
} from './managed-split-workflow-execution-gate-methods.js';

const LOCAL_STR_SPLIT_SOURCE_EXECUTION_FAILURE =
  'split_source_execution_failure';

/**
 * Outcome variants of one lane-serialized split abort step.
 * @enum {string}
 */
const SPLIT_ABORT_OUTCOME = Object.freeze({
  ABORTED: 'aborted',
  ALREADY_ABORTED: 'already_aborted',
  ALREADY_ENDED: 'already_ended',
  REFUSED_POST_CUTOVER: 'refused_post_cutover',
});

/**
 * Fail-safe abort methods for ManagedSplitWorkflow: a pre-cutover
 * source failure acknowledgement persists a FAILED transition (whose
 * durable mutation withdraws pending_partition_version, leaving the
 * source partition authoritative) and tears down the provisioned-but-
 * never-authoritative children. Extracted verbatim from the execution
 * gate module; the owner lane, fence, and state semantics are unchanged.
 */
class ManagedSplitWorkflowAbortMethods {
  /**
   * Abort the split fail-safe on a pre-cutover source failure
   * acknowledgement: persist a FAILED transition (whose durable
   * mutation withdraws pending_partition_version, leaving the source
   * partition authoritative) and tear down the provisioned-but-never-
   * authoritative children. Post-cutover failures are recorded but
   * cannot un-promote the epoch.
   * @param {string} workflowId
   * @param {string} ackStatus - The failure SPLIT_ACK_STATUS received.
   * @return {Promise<boolean>} True when the split is (now) aborted.
   * @private
   */
  async abortSplitOnSourceFailure(workflowId, authorization) {
    const ackStatus = authorization.status;
    const workflow = this.resolveWorkflowState(workflowId);
    if (this.isSplitWorkflowStateUnavailable(workflow) ||
        !sameSourceFailure(authorization, workflow.metadata?.splitSourceFailure)) {
      return false;
    }
    if (workflow.status !== PARTITION_TRANSITION_STATE.FAILED &&
        endsSourceExecutionAttempt(workflow.status)) {
      return false;
    }
    if (workflow.status !== PARTITION_TRANSITION_STATE.FAILED &&
        !PRE_CUTOVER_SPLIT_STATES.has(workflow.status)) {
      this.logger.error(
        MANAGED_SPLIT_LOG_MSG.POST_CUTOVER_SOURCE_FAILURE_RECORDED,
        {workflowId, status: workflow.status, ackStatus},
      );
      return false;
    }

    // The FAILED persist AND the child teardown run in one FIFO owner-
    // lane slot: nothing can interleave a cutover between them, and any
    // cutover step enqueued later re-validates against the FAILED
    // status.
    const partitionId = workflow.metadata.sourcePartitionId;
    const attempt = authorization.workflowAttempt;
    try {
      const completed = await this.runSerializedOwnerStep(workflow.ownerKey, () =>
        workflow.status === PARTITION_TRANSITION_STATE.FAILED ?
          this.finishAcceptedSplitAbort(workflowId, authorization) :
          this.runSplitAbortStep(workflowId, workflow.ownerKey, authorization));
      if (completed) this.groupRetirementRedrive.settle(workflowId, partitionId, attempt);
      return completed;
    } catch (error) {
      reportGroupRetirementFailure(this.groupRetirementRedrive, {
        workflowId,
        partitionId,
        attempt,
        error,
        redrive: () => this.abortSplitOnSourceFailure(workflowId, authorization),
      });
      throw error;
    }
  }

  /**
   * Execute the serialized abort step: re-validate the CURRENT status
   * inside the lane, persist FAILED (withdrawing the pending epoch)
   * through the FENCED transition path, then tear down the never-
   * authoritative children and restore any promoted sibling descriptors.
   * F18 residual: the split abort was the last unfenced owner-lane
   * transition write; the step result now carries the renewed ownership
   * fenceToken/ownerId exactly like the phase-advance path, engaging
   * the storage-backed assertTransitionFence.
   * @param {string} workflowId
   * @param {string} ownerKey
   * @param {string} ackStatus - The failure SPLIT_ACK_STATUS received.
   * @return {Promise<boolean>} True when the split is (now) aborted.
   * @private
   */
  async runSplitAbortStep(workflowId, ownerKey, authorization) {
    const ackStatus = authorization.status;
    const abortOutcome = await this.workflowStepRunner.runStep({
      workflowId,
      ownerKey: ownerKey + SPLIT_OWNER_STEP_LANE_SUFFIX,
      stepName: PARTITION_TRANSITION_STATE.FAILED,
      execute: async ({workflow: currentWorkflow}) => {
        const holdsLiveLease =
          currentWorkflow?.workflowOwnerId === this.workflowOwnerId &&
          Number(currentWorkflow?.leaseExpiresAt) > this.now() &&
          currentWorkflow?.metadata?.workflowAttempt ===
            authorization.workflowAttempt &&
          Number.isSafeInteger(currentWorkflow?.fenceToken) &&
          currentWorkflow.fenceToken > 0;
        const ownership = holdsLiveLease ?
          {
            fenceToken: currentWorkflow.fenceToken,
            ownerId: currentWorkflow.workflowOwnerId,
          } :
          await this.renewSplitWorkflowOwnership(
            workflowId, authorization.workflowAttempt,
          );
        return this.buildSplitAbortStepResult(workflowId, ackStatus, currentWorkflow, {
          authorization,
          ownership,
        });
      },
    }).catch(refusedStepAs(SPLIT_ABORT_OUTCOME.REFUSED_POST_CUTOVER));

    if (abortOutcome === SPLIT_ABORT_OUTCOME.REFUSED_POST_CUTOVER ||
        abortOutcome === SPLIT_ABORT_OUTCOME.ALREADY_ENDED) {
      return false;
    }
    if (!await this.finishAcceptedSplitAbort(workflowId, authorization)) {
      const current = this.resolveWorkflowState(workflowId);
      if (current &&
          current.status !== PARTITION_TRANSITION_STATE.FAILED &&
          PRE_CUTOVER_SPLIT_STATES.has(current.status)) {
        throw Object.assign(
          new Error(
            `Managed split abort did not reach FAILED for ${workflowId} ` +
            `(observed ${current.status})`,
          ),
          {retryable: true},
        );
      }
      return false;
    }
    this.logger.error(
      MANAGED_SPLIT_LOG_MSG.SPLIT_ABORTED_ON_SOURCE_FAILURE,
      {workflowId, ackStatus},
    );
    return true;
  }

  // A lost answer to the FAILED write can leave every descriptor pending.
  // Observing the decision again re-enters the same terminal obligations.
  async finishAcceptedSplitAbort(workflowId, authorization) {
    const workflow = this.resolveWorkflowState(workflowId);
    if (workflow?.status !== PARTITION_TRANSITION_STATE.FAILED ||
        !sameSourceFailure(authorization, workflow.metadata.splitSourceFailure)) return false;
    await this.resumeAbortedSplitCleanup(workflowId, workflow);
    return true;
  }

  /**
   * Build the abort step result from the workflow's CURRENT status.
   * @param {string} workflowId
   * @param {string} ackStatus
   * @param {Object} currentWorkflow
   * @param {Object} [options]
   * @param {Object} [options.ownership] - Renewed ownership claim
   *   ({fenceToken, ownerId}) stamped on the abort transition (F18).
   * @return {Object} Step result carrying a SPLIT_ABORT_OUTCOME.
   * @private
   */
  buildSplitAbortStepResult(
    workflowId,
    ackStatus,
    currentWorkflow,
    options = {},
  ) {
    if (currentWorkflow.status === PARTITION_TRANSITION_STATE.FAILED) {
      return {result: SPLIT_ABORT_OUTCOME.ALREADY_ABORTED};
    }
    if (endsSourceExecutionAttempt(currentWorkflow.status)) {
      return {result: SPLIT_ABORT_OUTCOME.ALREADY_ENDED};
    }
    if (!PRE_CUTOVER_SPLIT_STATES.has(currentWorkflow.status)) {
      this.logger.error(
        MANAGED_SPLIT_LOG_MSG.POST_CUTOVER_SOURCE_FAILURE_RECORDED,
        {workflowId, status: currentWorkflow.status, ackStatus},
      );
      return {result: SPLIT_ABORT_OUTCOME.REFUSED_POST_CUTOVER};
    }
    const failure = {classification: LOCAL_STR_SPLIT_SOURCE_EXECUTION_FAILURE,
      message: ackStatus, failedAt: new Date(this.now()).toISOString(), retryable: true,
      sourceFailure: options.authorization};
    const abort = abortChange(PRE_CUTOVER_SPLIT_STATES, failure);
    return {
      nextStep: PARTITION_TRANSITION_STATE.FAILED,
      reason: PARTITION_TRANSITION_STATE.FAILED,
      fenceToken: options.ownership?.fenceToken,
      ownerId: options.ownership?.ownerId,
      // Re-checked on the record at the change's turn: FAILED already is
      // unchanged; a cutover that landed first refuses the abort.
      change: (record) => sameSourceFailure(record.metadata.splitSourceFailure,
        options.authorization) &&
        record.participants.get(options.authorization.participantKey)?.status === ackStatus ?
        abort(record) : refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED),
      result: SPLIT_ABORT_OUTCOME.ABORTED,
    };
  }
}

export {ManagedSplitWorkflowAbortMethods};
