import {committedCaptureAbort, uncertifiedCaptureAbortStep} from
  './managed-workflow-source-capture.js';
import {addAbortListener} from 'node:events';
import {TABLES} from '../constants/index.js';
import {generationOf} from './managed-workflow-record-bytes.js';
import {issueSplitSiblingPlan, sameIssuedSiblingPlan} from './managed-split-sibling-plan.js';
import {PRE_CUTOVER_SPLIT_STATES} from './managed-split-descriptor-cleanup.js';
import {readStateField} from '../utils/state-field-read.js';
import {
  phaseChange,
  refusedStepAs,
} from './managed-workflow-record-changes.js';
import {QUERY_ERROR_MSG} from '../query/query-constants.js';
import {
  PRESSURE_GOVERNOR_ACTION,
  PRESSURE_WORK_CLASS,
  PressureGovernor,
} from '../control-plane/pressure-governor.js';
import {
  PARTICIPANT_ACK_FIELD,
  PARTICIPANT_ACK_RESULT,
} from '../workflow/workflow-constants.js';
import {
  WORKFLOW_FAMILY,
  MANAGED_SPLIT_LOG_MSG,
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
  SPLIT_OWNER_MANAGED_PHASES,
  endsSourceExecutionAttempt,
  workflowAttemptOf,
} from './partition-constants.js';
import {
  SPLIT_CUTOVER_READINESS_DECISION,
  SPLIT_ACK_CATCHUP_SATISFIED_STATUSES,
  SPLIT_ACK_FAILURE_STATUSES,
  SPLIT_ACK_STATUS,
} from './split-ack-constants.js';
import {
  assertSplitRegistrationOverlapGuardClear,
  assertSplitTransitionAdmissionClear,
} from './partition-transition-overlap-guard.js';
import {
  acknowledgeSourceStartAtRecordTurn,
  splitStartAuthorization,
} from
  './managed-source-replication-start-authorization.js';
import {
  delegateForeignWorkflowToResume,
  isForeignWorkflowOwner,
} from './managed-workflow-ownership-core.js';

const LOCAL_STR_PARTITION_SPLIT_WORKFLOW = 'partition:split:workflow';
const LOCAL_STR_CONTROL_PLANE_WRITE = 'control-plane:write';

const LOCAL_STR_CONTROL_PLANE_BACKPRESSURE = 'control_plane_backpressure';
const LOCAL_STR_OBJECT = 'object';
// ends-on: foreign workflow owner advances the split to SPLIT_CUTOVER_ACTIVE
const FOREIGN_OWNER_CUTOVER_WAIT_TIMEOUT_MS = 5000;
const FOREIGN_OWNER_CUTOVER_WAIT_POLL_MS = 100;
const SYSTEM_ROW_DELETE_OP = 'DELETE';
const FOREIGN_CUTOVER_DECISION = Object.freeze({
  APPLIED: 'applied',
  FAILED_CLOSED: 'failed_closed',
  LOCAL_OWNER: 'local_owner',
  PENDING: 'pending',
});

function resolveExpectedAttempt(ack, state) {
  const ackAttempt = ack?.[PARTICIPANT_ACK_FIELD.ATTEMPT];
  if (Number.isInteger(ackAttempt)) return ackAttempt;
  return state?.metadata ? workflowAttemptOf(state.metadata) : null;
}

function isCutoverActiveForAck(state, workflowId, expectedAttempt, ackFence) {
  if (state?.workflowId !== workflowId ||
      state.status !== PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) {
    return false;
  }
  if (Number.isInteger(expectedAttempt) &&
      workflowAttemptOf(state.metadata) !== expectedAttempt) {
    return false;
  }
  return !Number.isInteger(ackFence) ||
    (Number.isInteger(state.fenceToken) && state.fenceToken >= ackFence);
}

function readObservedWorkflow(owner, workflowId, context, observedRow = null) {
  const row = observedRow ??
    (context.tableId ? owner.getTableInfo?.(context.tableId) : null);
  const decoded = row && generationOf(row) >= context.initialGeneration ?
    owner.decodeWorkflowRecord?.(workflowId, row) :
    undefined;
  return decoded !== undefined ? decoded : owner.resolveWorkflowState(workflowId);
}

function classifyForeignCutoverState(owner, workflow, context) {
  if (!workflow || workflow.workflowId !== context.workflowId ||
      (Number.isInteger(context.expectedAttempt) &&
        workflowAttemptOf(workflow.metadata) !== context.expectedAttempt)) {
    return FOREIGN_CUTOVER_DECISION.FAILED_CLOSED;
  }
  if (workflow.status === PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) {
    return isCutoverActiveForAck(
      workflow, context.workflowId, context.expectedAttempt, context.ackFence) ?
      FOREIGN_CUTOVER_DECISION.APPLIED :
      FOREIGN_CUTOVER_DECISION.FAILED_CLOSED;
  }
  if (!PRE_CUTOVER_SPLIT_STATES.has(workflow.status) ||
      workflow.metadata?.splitSourceFailure) {
    return FOREIGN_CUTOVER_DECISION.FAILED_CLOSED;
  }
  return isForeignWorkflowOwner(owner, workflow) ?
    FOREIGN_CUTOVER_DECISION.PENDING :
    FOREIGN_CUTOVER_DECISION.LOCAL_OWNER;
}

function resolveForeignCutoverWaitMs(owner, workflow) {
  const leaseExpiresAt = Number(workflow?.leaseExpiresAt);
  const nowMs = owner.now?.();
  const remainingLeaseMs = Number.isFinite(leaseExpiresAt) &&
      Number.isFinite(nowMs) ?
    Math.max(0, leaseExpiresAt - nowMs) :
    FOREIGN_OWNER_CUTOVER_WAIT_TIMEOUT_MS;
  return Math.min(FOREIGN_OWNER_CUTOVER_WAIT_TIMEOUT_MS, remainingLeaseMs);
}

function awaitForeignOwnerCutover(owner, context, waitMs) {
  const {cutoverWaitSignal: signal, workflowScheduler: scheduler} = owner;
  if (!(waitMs > 0) || signal.aborted) {
    return Promise.resolve(FOREIGN_CUTOVER_DECISION.FAILED_CLOSED);
  }
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe = null;
    let pollTimer = null;
    let deadlineTimer = null;
    let abortListener = null;
    const finish = (decision) => {
      if (settled) return;
      settled = true;
      abortListener?.[Symbol.dispose]();
      scheduler.clearTimeout(deadlineTimer);
      scheduler.clearTimeout(pollTimer);
      unsubscribe?.();
      resolve(decision);
    };
    const inspect = (observedRow = null) => {
      if (settled || signal.aborted) return;
      const workflow = readObservedWorkflow(
        owner, context.workflowId, context, observedRow);
      const decision = classifyForeignCutoverState(owner, workflow, context);
      if (decision !== FOREIGN_CUTOVER_DECISION.PENDING) finish(decision);
    };
    const schedulePoll = () => {
      pollTimer = scheduler.setTimeout(() => {
        if (settled) return;
        schedulePoll();
        inspect();
      }, FOREIGN_OWNER_CUTOVER_WAIT_POLL_MS);
      pollTimer?.unref?.();
    };
    unsubscribe = owner.observeSystemRows?.((tableName, op, row) => {
      if (tableName === TABLES.TABLES &&
          (!context.tableId || String(row?.table_id ?? '') === context.tableId)) {
        inspect(op === SYSTEM_ROW_DELETE_OP ? null : row);
      }
    }) || null;
    if (settled) {
      unsubscribe?.();
      return;
    }
    if (signal.aborted) return finish(FOREIGN_CUTOVER_DECISION.FAILED_CLOSED);
    abortListener = addAbortListener(signal, () => finish(FOREIGN_CUTOVER_DECISION.FAILED_CLOSED));
    deadlineTimer = scheduler.setTimeout(() => {
      inspect();
      finish(FOREIGN_CUTOVER_DECISION.FAILED_CLOSED);
    }, waitMs);
    schedulePoll();
    inspect();
  });
}

async function observeForeignCutover(owner, current, workflowId, expectedAttempt, ackFence) {
  await delegateForeignWorkflowToResume(owner, workflowId, current);
  if (owner.cutoverWaitSignal.aborted) return FOREIGN_CUTOVER_DECISION.FAILED_CLOSED;
  const context = {
    workflowId, tableId: String(current?.tableId || ''),
    expectedAttempt, ackFence,
    initialGeneration: generationOf(owner.workflowRecordLineages?.get?.(workflowId)),
  };
  const after = readObservedWorkflow(owner, workflowId, context);
  const decision = classifyForeignCutoverState(owner, after, context);
  return decision === FOREIGN_CUTOVER_DECISION.PENDING ?
    awaitForeignOwnerCutover(owner, context, resolveForeignCutoverWaitMs(owner, after)) : decision;
}

async function reactToSplitCutoverOnAck(owner, workflowId, ack) {
  const signal = owner.cutoverWaitSignal;
  const stopped = {applied: false, readiness: null};
  if (signal.aborted) return stopped;
  const current = owner.resolveWorkflowState(workflowId);
  const ackFence = ack?.[PARTICIPANT_ACK_FIELD.FENCE_TOKEN];
  const expectedAttempt = resolveExpectedAttempt(ack, current);
  if (current?.status === PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) {
    return {
      applied: isCutoverActiveForAck(current, workflowId, expectedAttempt, ackFence),
      readiness: null,
    };
  }
  if (!isForeignWorkflowOwner(owner, current)) return owner.resolveSplitCutoverOutcome(workflowId);
  const decision = await observeForeignCutover(owner, current, workflowId, expectedAttempt,
    ackFence);
  if (signal.aborted) return stopped;
  return decision === FOREIGN_CUTOVER_DECISION.LOCAL_OWNER ?
    owner.resolveSplitCutoverOutcome(workflowId) :
    {applied: decision === FOREIGN_CUTOVER_DECISION.APPLIED, readiness: null};
}

async function resolveDuplicateSplitCutoverOutcome(owner, workflowId,
  ackResult, ackStatus, ack) {
  if (ackResult?.result !== PARTICIPANT_ACK_RESULT.DUPLICATE ||
      ackStatus !== SPLIT_ACK_STATUS.CATCHUP_READY) return {handled: false};
  const cutoverOutcome = await reactToSplitCutoverOnAck(owner, workflowId, ack);
  return {handled: true, outcome: {...ackResult,
    splitCutoverApplied: cutoverOutcome.applied,
    splitSourceRetired: false,
    ...(cutoverOutcome.readiness ?
      {cutoverReadiness: cutoverOutcome.readiness} : {})}};
}

function dispatchAcceptedSplitFailure(owner, workflowId, failure) {
  const current = owner.resolveWorkflowState(workflowId);
  const work = isForeignWorkflowOwner(owner, current) ?
    delegateForeignWorkflowToResume(owner, workflowId, current) :
    owner.abortSplitOnSourceFailure(workflowId, failure);
  work.catch((error) => {
    owner.logger.error(MANAGED_SPLIT_LOG_MSG.ABORT_DISPATCH_FAILED, {
      workflowId, ackStatus: failure.status, error: error?.message || error,
    });
  });
}

// A duplicate of the source failure the record already accepted: its abort is
// dispatched again (the first reply may have been lost).
function isRedeliveredAcceptedFailure(ackResult, failure, ackStatus, ack) {
  return ackResult.result === PARTICIPANT_ACK_RESULT.DUPLICATE &&
    failure?.status === ackStatus &&
    failure.participantKey === ack[PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY];
}

async function handleRejectedSplitAck(owner, workflowId, ackResult, ackStatus,
  ack) {
  const current = owner.resolveWorkflowState(workflowId);
  const failure = current?.metadata?.splitSourceFailure;
  if (isRedeliveredAcceptedFailure(ackResult, failure, ackStatus, ack)) {
    dispatchAcceptedSplitFailure(owner, workflowId, failure);
  } else if (ackResult?.result === PARTICIPANT_ACK_RESULT.DUPLICATE &&
      ackStatus === SPLIT_ACK_STATUS.CLEANUP_COMPLETED &&
      isForeignWorkflowOwner(owner, current)) {
    await delegateForeignWorkflowToResume(owner, workflowId, current);
  } else {
    await owner.resumeSplitDissolutionOnRedelivery(workflowId, ackResult, ack);
  }
  return owner.buildRejectedSplitAckOutcome(workflowId, ackResult);
}

async function buildAcceptedSplitAckOutcome(owner, workflow, workflowId,
  ackResult, ackStatus, ack) {
  let splitCutoverApplied =
    workflow.status === PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE;
  let terminalCustody = null;
  let cutoverReadiness = null;
  if (ackResult.splitSourceFailure) {
    dispatchAcceptedSplitFailure(owner, workflowId, ackResult.splitSourceFailure);
    splitCutoverApplied = false;
  } else if (SPLIT_ACK_FAILURE_STATUSES.has(ackStatus) &&
      !endsSourceExecutionAttempt(workflow.status)) {
    owner.logger.error(MANAGED_SPLIT_LOG_MSG.POST_CUTOVER_SOURCE_FAILURE_RECORDED,
      {workflowId, status: workflow.status, ackStatus});
  }
  if (ackStatus === SPLIT_ACK_STATUS.CATCHUP_READY) {
    const outcome = await reactToSplitCutoverOnAck(owner, workflowId, ack);
    splitCutoverApplied = outcome.applied;
    cutoverReadiness = outcome.readiness;
  }
  if (ackStatus === SPLIT_ACK_STATUS.CLEANUP_COMPLETED) {
    const current = owner.resolveWorkflowState(workflowId);
    terminalCustody = isForeignWorkflowOwner(owner, current) ?
      await delegateForeignWorkflowToResume(owner, workflowId, current) :
      await owner.finalizeSplitDissolutionEvidence(workflowId);
  }
  return {...ackResult, splitCutoverApplied, splitSourceRetired: Boolean(terminalCustody),
    ...(terminalCustody && typeof terminalCustody === LOCAL_STR_OBJECT ?
      {terminalCustody} : {}),
    ...(cutoverReadiness ? {cutoverReadiness} : {})};
}

const DEFAULT_RETRY_BASE_DELAY_MS = 5000;
const MANAGED_SPLIT_MUTATION_OPTIONS = Object.freeze({
  workClass: PRESSURE_WORK_CLASS.READINESS,
});

/**
 * Lane-key suffix for runStep calls made INSIDE a FIFO owner-lane slot
 * (mirrors MERGE_OWNER_STEP_LANE_SUFFIX: the canonical lane coalesces
 * concurrent callers on one key, so owner steps use a suffixed key that
 * by construction has at most one user at a time).
 * @type {string}
 */
const SPLIT_OWNER_STEP_LANE_SUFFIX = ':owner-step';

class ManagedSplitWorkflowExecutionGateMethods {
  /** @private */
  resolveSplitAdmissionTableContext(partitionInfo) {
    const tableName = partitionInfo.table_name || partitionInfo.tableName;
    const tableId = partitionInfo.table_id || partitionInfo.tableId;
    const tableInfo = this.getTableInfo(tableName || tableId);
    if (!tableInfo) {
      throw new Error(QUERY_ERROR_MSG.TABLE_SPLIT_TABLE_NOT_FOUND);
    }
    return {
      tableName, tableId, tableInfo,
      existingTransition: this.parsePartitionTransition(tableInfo),
    };
  }

  /** @private */
  assertSplitTransitionAdmission(partitionInfo, tableId, existingTransition) {
    assertSplitTransitionAdmissionClear(this, {
      partitionInfo, tableId, existingTransition,
    });
  }

  /** @private */
  assertSplitRegistrationOverlapClear(options) {
    assertSplitRegistrationOverlapGuardClear(this, options);
  }

  /** @private */
  getPressureGovernor() {
    if (this.pressureGovernor) {
      this.pressureGovernor.configure?.({messageRouter: this.messageRouter});
      return this.pressureGovernor;
    }
    this.pressureGovernor = PressureGovernor.getShared({
      nodeId: this.nodeId, messageRouter: this.messageRouter,
    });
    return this.pressureGovernor;
  }

  /** @private */
  evaluatePressure(executionContext = {}) {
    const requestedWorkClass = executionContext.workClass || null;
    const workClass = executionContext.isContinuation === true &&
      (!requestedWorkClass || requestedWorkClass === PRESSURE_WORK_CLASS.BACKGROUND) ?
      PRESSURE_WORK_CLASS.READINESS :
      (requestedWorkClass || PRESSURE_WORK_CLASS.BACKGROUND);
    return this.getPressureGovernor().evaluate({
      workClass,
      resourceKeys: [LOCAL_STR_PARTITION_SPLIT_WORKFLOW, LOCAL_STR_CONTROL_PLANE_WRITE],
    });
  }

  /**
   * Build a typed split deferral without creating new durable control-plane
   * writes while the local node is already hot.
   * @param {Object} options
   * @return {Object}
   * @private
   */
  buildPressureDeferredResult(options = {}) {
    const retryAfterMs = Number.isFinite(options?.pressureDecision?.retryAfterMs) ?
      options.pressureDecision.retryAfterMs :
      DEFAULT_RETRY_BASE_DELAY_MS;
    const nextAttemptAt = new Date(this.now() + retryAfterMs).toISOString();
    return {
      success: false,
      partitionId: options.partitionId,
      tableId: options.tableId || null,
      tableName: options.tableName || null,
      workflowId: options.workflowId || null,
      targetVersion: options.targetVersion || null,
      state: PARTITION_TRANSITION_STATE.DEFERRED,
      error: LOCAL_STR_CONTROL_PLANE_BACKPRESSURE,
      retryScheduled: true,
      nextAttemptAt,
      retry: {
        attemptCount:
          options.retryMetadata?.attemptCount || 1,
        lastAttemptAt:
          options.retryMetadata?.lastAttemptAt ||
          new Date(this.now()).toISOString(),
        nextAttemptAt,
        backoffMs: retryAfterMs,
        scheduledState: PARTITION_TRANSITION_STATE.DEFERRED,
      },
      pressureAction: options?.pressureDecision?.action || null,
      pressureSummary: options?.pressureDecision?.summary || null,
    };
  }

  /**
   * Build canonical control-plane mutation options for managed split
   * lifecycle writes.
   * @param {Object} [options={}]
   * @return {Object}
   * @private
   */
  buildManagedSplitMutationOptions(options = {}) {
    return {
      ...MANAGED_SPLIT_MUTATION_OPTIONS,
      ...(options && typeof options === LOCAL_STR_OBJECT ? options : {}),
    };
  }

  /**
   * Advance the durable split phase for a given workflow.
   *
   * This is the ONLY entry point for persisting split lifecycle phase
   * transitions. Execution participants (PartitionService, child
   * partitions) MUST NOT write partition_transition_state directly.
   * They call this method through the workflow owner callback.
   *
   * @param {string} workflowId - Active workflow identifier.
   * @param {string} nextPhase - Target PARTITION_TRANSITION_STATE value.
   * @param {Object} [phaseMetadata] - Additional fields to merge into
   *   the persisted transition metadata (e.g. active_partition_version,
   *   partition_count for cutover).
   * @return {Promise<void>}
   */
  async advanceSplitPhase(
    workflowId,
    nextPhase,
    phaseMetadata = {},
    expectedPredecessorStates = PRE_CUTOVER_SPLIT_STATES,
  ) {
    if (!SPLIT_OWNER_MANAGED_PHASES.has(nextPhase)) {
      throw new Error(
        QUERY_ERROR_MSG.TABLE_SPLIT_INVALID_PHASE_TRANSITION,
      );
    }

    const workflow =
      this.resolveWorkflowState(workflowId);
    if (this.isSplitWorkflowStateUnavailable(workflow)) {
      throw new Error(
        QUERY_ERROR_MSG.TABLE_SPLIT_WORKFLOW_NOT_FOUND,
      );
    }

    if (nextPhase === PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) {
      return this.applySplitCutoverIfReady(workflowId);
    }

    return this.runSerializedOwnerStep(workflow.ownerKey, () =>
      this.workflowStepRunner.runStep({
        workflowId,
        ownerKey: workflow.ownerKey + SPLIT_OWNER_STEP_LANE_SUFFIX,
        stepName: nextPhase,
        execute: async ({workflow: currentWorkflow}) => {
          // The renewal is a change queued behind every earlier change of
          // the record: the projection read below is then current.
          const ownership = await this.renewSplitWorkflowOwnership(workflowId);
          return this.buildSplitPhaseAdvanceStepResult({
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
  buildSplitPhaseAdvanceStepResult(input) {
    if (!input.expectedPredecessorStates.has(input.currentWorkflow.status)) {
      this.logger.warn(MANAGED_SPLIT_LOG_MSG.PHASE_ADVANCE_REFUSED, {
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
      // transition so the storage-backed assertTransitionFence engages:
      // a stale owner's phase advance fails the exact-fence / owner
      // check instead of landing.
      fenceToken: input.ownership?.fenceToken,
      ownerId: input.ownership?.ownerId,
      // Re-checked on the record at the change's turn.
      change: phaseChange(input.nextPhase, input.expectedPredecessorStates,
        input.phaseMetadata),
      result: true,
    };
  }

  /**
   * Accept a typed source-side participant acknowledgement, persist it
   * through the canonical DurableWorkflowCoordinator path, and react on
   * the two owner-decided boundaries: cutover (source caught up) and
   * dissolution (source mirror removed).
   *
   * PartitionService calls this at each execution boundary instead of
   * owning split phase transitions directly.
   *
   * @param {string} workflowId - Durable workflow identity.
   * @param {Object} ack - Acknowledgement payload using
   *   PARTICIPANT_ACK_FIELD keys (participantKey, status, fenceToken,
   *   checkpoint, acknowledgedAt).
   * @return {Promise<Object>} acknowledgeParticipant result extended
   *   with {splitCutoverApplied: boolean}.
   */
  async acknowledgeSourceParticipant(workflowId, ack, startContext = null) {
    if (!workflowId) {
      throw new Error(
        QUERY_ERROR_MSG.TABLE_SPLIT_WORKFLOW_NOT_FOUND,
      );
    }
    const workflow = this.resolveWorkflowState(workflowId);
    if (this.isSplitWorkflowStateUnavailable(workflow)) {
      throw new Error(
        QUERY_ERROR_MSG.TABLE_SPLIT_WORKFLOW_NOT_FOUND,
      );
    }
    const ackStatus = readStateField(ack?.[PARTICIPANT_ACK_FIELD.STATUS]);
    const ackResult = await acknowledgeSourceStartAtRecordTurn(
      this.workflowCoordinator, workflowId, ack, startContext, ackStatus,
      SPLIT_ACK_STATUS.SNAPSHOT_STARTED, splitStartAuthorization);

    // A rejected acknowledgement (stale fence, out-of-graph transition,
    // duplicate, unknown participant) is a typed outcome, never silently
    // applied: short-circuit every owner reaction so a stale or
    // malformed ack can never drive a cutover, abort, or dissolution.
    const duplicateOutcome = await resolveDuplicateSplitCutoverOutcome(
      this, workflowId, ackResult, ackStatus, ack);
    if (duplicateOutcome.handled) return duplicateOutcome.outcome;
    if (ackResult?.result !== PARTICIPANT_ACK_RESULT.ACCEPTED) {
      return handleRejectedSplitAck(
        this, workflowId, ackResult, ackStatus, ack);
    }

    // Failure dispatch is deliberately unawaited inside the reaction owner:
    // its FIFO lane orders it before any later cutover step.
    return buildAcceptedSplitAckOutcome(
      this, workflow, workflowId, ackResult, ackStatus, ack);
  }

  /**
   * Log and shape the typed outcome for a rejected source-side
   * acknowledgement: the rejection is surfaced to the caller with the
   * cutover explicitly not applied.
   *
   * @param {string} workflowId
   * @param {Object} ackResult - Rejected acknowledgeParticipant result.
   * @return {Object} ackResult extended with {splitCutoverApplied: false}.
   * @private
   */
  buildRejectedSplitAckOutcome(workflowId, ackResult) {
    this.logger.warn(MANAGED_SPLIT_LOG_MSG.ACK_REJECTED, {
      workflowId,
      result: ackResult?.result,
      currentFenceToken: ackResult?.currentFenceToken,
      receivedFenceToken: ackResult?.receivedFenceToken,
      currentStatus: ackResult?.currentStatus,
    });
    return {
      ...ackResult,
      splitCutoverApplied: false,
    };
  }

  /**
   * Apply the durable split cutover once the source participant has
   * reported catch-up readiness. Single-path decision: evidence is the
   * persisted participant status; the outcome is either "applied" or
   * "awaiting source".
   * @param {string} workflowId
   * @return {Promise<boolean>} True when the durable cutover is active.
   * @private
   */
  async applySplitCutoverIfReady(workflowId) {
    const workflow = this.resolveWorkflowState(workflowId);
    if (this.isSplitWorkflowStateUnavailable(workflow)) {
      return false;
    }
    if (workflow.status ===
        PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE) {
      return true;
    }
    if (!PRE_CUTOVER_SPLIT_STATES.has(workflow.status)) {
      // Aborted (FAILED) or otherwise non-running workflows must never
      // be promoted by a late or stale CATCHUP_READY acknowledgement.
      this.logger.warn(MANAGED_SPLIT_LOG_MSG.PHASE_ADVANCE_REFUSED, {
        workflowId,
        nextPhase: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
        status: workflow.status,
      });
      return false;
    }
    if (!SPLIT_ACK_CATCHUP_SATISFIED_STATUSES.has(
      this.resolveSplitSourceParticipantStatus(workflow),
    )) {
      return false;
    }

    if (workflow.status !== PARTITION_TRANSITION_STATE.SPLIT_CATCHUP) {
      const catchupAdvanced = await this.advanceSplitPhase(
        workflowId,
        PARTITION_TRANSITION_STATE.SPLIT_CATCHUP,
      );
      if (catchupAdvanced !== true) {
        return false;
      }
    }
    const cutoverApplied = await this.applySplitCutoverStep(
      workflowId,
      workflow.ownerKey,
    );
    if (cutoverApplied !== true) {
      return false;
    }
    this.logger.info(MANAGED_SPLIT_LOG_MSG.CUTOVER_APPLIED, {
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
   * snapshot), then persist the SPLIT_CUTOVER_ACTIVE transition whose
   * durable mutation promotes the epoch. Sibling promotion happens
   * inside the same lane slot so an abort can never land between the
   * promotion and the epoch write.
   * @param {string} workflowId
   * @param {string} ownerKey
   * @return {Promise<boolean>} True when the durable cutover applied.
   * @private
   */
  async applySplitCutoverStep(workflowId, ownerKey) {
    const result = await this.runSerializedOwnerStep(ownerKey, () =>
      this.workflowStepRunner.runStep({
        workflowId,
        ownerKey: ownerKey + SPLIT_OWNER_STEP_LANE_SUFFIX,
        stepName: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
        execute: async ({workflow: currentWorkflow}) => {
          // Renew first: the renewal is a change queued behind every earlier
          // change of the record (a source failure acknowledgement among
          // them), so the projection checked below is current; claim loss
          // throws before anything is promoted.
          const ownership = await this.renewSplitWorkflowOwnership(
            workflowId,
          );
          const abort = uncertifiedCaptureAbortStep(currentWorkflow, WORKFLOW_FAMILY.SPLIT,
            PRE_CUTOVER_SPLIT_STATES, ownership);
          if (abort) return abort;
          if (!this.isSplitCutoverAdmissible(currentWorkflow)) {
            this.logger.warn(MANAGED_SPLIT_LOG_MSG.PHASE_ADVANCE_REFUSED, {
              workflowId,
              nextPhase: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
              status: currentWorkflow.status,
            });
            return {result: false};
          }
          // Re-decide readiness INSIDE the lane: the epoch write must
          // never land on evidence that went stale while queued.
          const readiness =
            this.evaluateSplitChildLeaderRoutability(currentWorkflow);
          if (readiness.decision !==
              SPLIT_CUTOVER_READINESS_DECISION.ROUTABLE) {
            this.logSplitCutoverRefused(workflowId, readiness);
            return {result: false};
          }
          // The coordinator updates its live projection in place. All sends
          // and the epoch CAS must keep this exact issued attempt and plan.
          const issuedWorkflow = {...await issueSplitSiblingPlan(this, currentWorkflow)};
          const subjects = issuedWorkflow.metadata.splitIssuedSiblings;
          for (const subject of subjects) {
            await this.promoteSiblingPartitionVersion(issuedWorkflow, subject);
          }
          const siblingPartitionIds = subjects.map((subject) => subject.partitionId);
          return {
            nextStep: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
            reason: PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
            fenceToken: ownership.fenceToken,
            ownerId: ownership.ownerId,
            // The cutover's own precondition, on the record at its turn.
            change: phaseChange(
              PARTITION_TRANSITION_STATE.SPLIT_CUTOVER_ACTIVE,
              PRE_CUTOVER_SPLIT_STATES, {
                [PARTITION_TRANSITION_METADATA_FIELD.CUTOVER_APPLIED_AT]:
                  this.now(),
                [PARTITION_TRANSITION_METADATA_FIELD.SIBLING_PARTITION_IDS]:
                  siblingPartitionIds,
              }, (record) => this.isSplitCutoverAdmissible(record) &&
                record.metadata.workflowAttempt === issuedWorkflow.metadata.workflowAttempt &&
                sameIssuedSiblingPlan(record, subjects)),
            result: true,
          };
        },
      }).catch(refusedStepAs(false)),
    );
    if (result === true || result === false) return result;
    const workflow = this.resolveWorkflowState(workflowId);
    if (committedCaptureAbort(workflow, result)) {
      await this.resumeAbortedSplitCleanup(workflowId, workflow);
    }
    return false;
  }

  /** @private */
  buildScheduledRetryExecutionResult(input) {
    return {
      success: false, partitionId: input.partitionId,
      tableId: input.tableId, tableName: input.tableName,
      workflowId: input.workflowId, targetVersion: input.targetVersion,
      state: input.existingTransition.state, retryScheduled: true,
      nextAttemptAt: input.scheduledRetry.nextAttemptAt, retry: input.scheduledRetry,
    };
  }

  /** @private */
  buildAdmissionDeniedExecutionResult(input) {
    return {
      success: false, partitionId: input.partitionId,
      tableId: input.tableId, tableName: input.tableName,
      workflowId: input.workflowId, targetVersion: input.targetVersion,
      state: input.deniedState, admission: input.compactAdmission,
      retry: input.deniedRetryMetadata,
    };
  }

  /** @private */
  buildOpenExecutionGateOutcome() {
    return {blocked: false};
  }

  /** @private */
  buildBlockedExecutionGateOutcome(result) {
    return {blocked: true, result};
  }

  /** @private */
  async resolveExecutionGateOutcome(input) {
    if (input.scheduledRetry && input.scheduledRetry.retryDue === false) {
      return this.buildBlockedExecutionGateOutcome(
        this.buildScheduledRetryExecutionResult(input));
    }
    if (input.pressureDecision &&
        input.pressureDecision.action === PRESSURE_GOVERNOR_ACTION.DEFER) {
      return this.buildBlockedExecutionGateOutcome(this.buildPressureDeferredResult({
        partitionId: input.partitionId, tableId: input.tableId, tableName: input.tableName,
        retryMetadata: input.retryMetadata, pressureDecision: input.pressureDecision,
      }));
    }
    if (input.admissionResult && input.admissionResult.allowed === false) {
      const deniedState = this.resolveAdmissionDeniedState(input.admissionResult.decisionType);
      const deniedRetryMetadata = this.buildScheduledRetryMetadata(
        input.retryMetadata, deniedState);
      const deniedDelta = {
        [PARTITION_TRANSITION_METADATA_FIELD.ADMISSION]: input.compactAdmission,
        [PARTITION_TRANSITION_METADATA_FIELD.RETRY]: deniedRetryMetadata,
      };
      await this.workflowCoordinator.recordExecutionOutcome(input.workflowId, {
        status: deniedState, delta: deniedDelta,
        incident: {reason: input.admissionResult.decisionType},
      });
      return this.buildBlockedExecutionGateOutcome(this.buildAdmissionDeniedExecutionResult({
        partitionId: input.partitionId, tableId: input.tableId, tableName: input.tableName,
        workflowId: input.workflowId, targetVersion: input.targetVersion,
        deniedState, compactAdmission: input.compactAdmission, deniedRetryMetadata,
      }));
    }
    return this.buildOpenExecutionGateOutcome();
  }
}

export {
  ManagedSplitWorkflowExecutionGateMethods,
  PRE_CUTOVER_SPLIT_STATES,
  SPLIT_OWNER_STEP_LANE_SUFFIX,
};
