import {readParticipantCurrentStatus} from '../workflow/workflow-constants.js';
import {readStateField} from '../utils/state-field-read.js';
/**
 * Owner contract:
 * Owner: the in-memory registry of the split and merge workflows - a
 * PROJECTION of each workflow's last acknowledged durable record plus
 * non-durable runtime fields - and the only entry points that mutate it.
 * Every mutation is a change function applied by the record store
 * (managed-workflow-record-store.js) to the record at its turn (owner
 * decision 2026-10-05, option A); the projection advances only from a
 * record the store acknowledged.
 * Prohibited: a pre-built update object (throws), persisting the in-memory
 * state as it stands (persistWorkflowState, persistParticipantState,
 * persistParticipants, executeParticipantStage throw),
 * assigning a durable field (status, metadata, participants, claim triple)
 * from anything but a decoded record.
 */
import {DurableWorkflowCoordinator} from
  '../workflow/durable-workflow-coordinator.js';
import {
  PARTICIPANT_ACK_FIELD,
  PARTICIPANT_ACK_RESULT,
  WORKFLOW_CLAIM_RESULT,
  WORKFLOW_ERROR_MSG,
} from '../workflow/workflow-constants.js';
import {
  RECORD_CHANGE_KIND,
  RECORD_CHANGE_OUTCOME,
  RECORD_CHANGE_REFUSAL,
  applyRecordChange,
  forgetWorkflowRecord,
  recordChangeErrorCause,
  recordChangeRefusedError,
  refuseRecordChange,
} from './managed-workflow-record-store.js';
import {recordBytesOf} from './managed-workflow-record-bytes.js';
import {
  acknowledgementChange,
  clearChange,
  executionOutcomeChange,
  freshClaimChange,
  isCutoverOrLater,
  ownedChange,
  phaseMonotonicChange,
  registrationChange,
  renewalChange,
  sourceStartAuthorizationChange,
  transitionChange,
} from './managed-workflow-record-changes.js';
import {workflowAttemptOf} from './partition-constants.js';
import {SPLIT_FAILURE_PENDING} from './managed-split-descriptor-cleanup.js';
import {MERGE_TARGET_CLEANUP_PENDING} from './managed-merge-target-cleanup.js';

const FUNCTION_TYPE = 'function';
// An acknowledgement of another attempt (managed-workflow-record-changes).
const ACK_ATTEMPT_MISMATCH = RECORD_CHANGE_REFUSAL.ATTEMPT_MISMATCH;
const OBJECT_TYPE = 'object';
const SPLIT_DESCRIPTOR_CLEANUP_PENDING = 'split-descriptor-cleanup-pending';
const REGISTRATION_PRECONDITION_REFUSALS = Object.freeze(new Set([
  RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING,
  SPLIT_DESCRIPTOR_CLEANUP_PENDING,
  SPLIT_FAILURE_PENDING,
  MERGE_TARGET_CLEANUP_PENDING,
]));
// The coordinator's refused entry points (named in their errors).
const REFUSED_ENTRY = Object.freeze({
  TRANSITION_STEP: 'transitionStep',
  PERSIST_WORKFLOW_STATE: 'persistWorkflowState',
  PERSIST_PARTICIPANT_STATE: 'persistParticipantState',
  PERSIST_PARTICIPANTS: 'persistParticipants',
  EXECUTE_PARTICIPANT_STAGE: 'executeParticipantStage',
});
// The answers under which an owner-recorded outcome is on the record.
const OWNER_OUTCOME_LANDED = Object.freeze(new Set([
  PARTICIPANT_ACK_RESULT.ACCEPTED,
  PARTICIPANT_ACK_RESULT.DUPLICATE,
]));
const COORDINATOR_ERROR_MSG = Object.freeze({
  OUTCOME_REFUSED: 'Owner-recorded workflow outcome refused by the record; ' +
    'the step is not complete and stays re-drivable',
  ACK_NOT_LANDED: 'Participant acknowledgement did not land for ',
  TRANSITION_UNCONFIRMED: 'Workflow transition record write unconfirmed',
  PRE_BUILT: 'Workflow record mutation refused: pass a change function of ' +
    'the stored record, never a pre-built update (',
  PERSIST_AS_IS: 'Workflow record mutation refused: the in-memory state is ' +
    'a projection of the record and is never persisted as it stands (',
  POST_CUTOVER_INCIDENT: 'Workflow step failed after the cutover: recorded ' +
    'as a post-cutover incident; the phase never moves backwards and the ' +
    'workflow continues to its terminal',
});

/**
 * The coordinator's one path to the store: every change - whichever entry
 * it came from - passes the total phase guard (round 7, D4).
 * @param {Object} owner
 * @param {string} workflowId
 * @param {Function} change
 * @param {Object} options
 * @return {Promise<Object>}
 */
function applyGuardedChange(owner, workflowId, change, options) {
  return applyRecordChange(owner, workflowId, phaseMonotonicChange(change),
    options);
}

// The guarded change of one that must land: throws when it did not.
async function applyGuardedChangeOrThrow(owner, workflowId, change, options) {
  const write = await applyGuardedChange(owner, workflowId, change, options);
  if (!write.accepted) {
    throw recordChangeRefusedError(workflowId, write);
  }
  return write;
}

// What a refused registration answers its caller (typed).
function registrationRefusalOf(write) {
  const refusal = write.refusal;
  const reason = refusal?.reason ?? null;
  if (reason === WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER) {
    return {
      refusal: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
      reason: WORKFLOW_CLAIM_RESULT.ACTIVE_OWNER,
      recordOwnerId: refusal.details.recordOwnerId ?? null,
      recordLeaseExpiresAt: refusal.details.recordLeaseExpiresAt ?? null,
    };
  }
  const isPrecondition = REGISTRATION_PRECONDITION_REFUSALS.has(reason);
  return {
    refusal: isPrecondition ? reason : WORKFLOW_CLAIM_RESULT.STORAGE_REJECTED,
    recordChangeOutcome: write.outcome,
    reason,
    details: refusal?.details ?? null,
  };
}

// What a claim's refusal answers the claim machinery.
function claimResultOf(write) {
  if (write.outcome === RECORD_CHANGE_OUTCOME.UNCONFIRMED) {
    return WORKFLOW_CLAIM_RESULT.STORAGE_REJECTED;
  }
  return write.refusal?.reason ?? WORKFLOW_CLAIM_RESULT.STORAGE_REJECTED;
}

function assertChange(change, method) {
  if (typeof change === FUNCTION_TYPE || change === undefined ||
      change === null) {
    return;
  }
  if (typeof change === OBJECT_TYPE && Object.keys(change).length === 0) {
    return;
  }
  throw new TypeError(`${COORDINATOR_ERROR_MSG.PRE_BUILT}${method})`);
}

function assertTransition(transition) {
  if (!transition?.nextStep) {
    throw new Error(WORKFLOW_ERROR_MSG.NEXT_STEP_REQUIRED);
  }
  if (!transition?.reason) {
    throw new Error(WORKFLOW_ERROR_MSG.REASON_REQUIRED);
  }
}

function assertAcknowledgement(ack) {
  if (!ack?.[PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]) {
    throw new Error(WORKFLOW_ERROR_MSG.PARTICIPANT_KEY_REQUIRED);
  }
  if (!ack?.[PARTICIPANT_ACK_FIELD.STATUS]) {
    throw new Error(WORKFLOW_ERROR_MSG.ACK_STATUS_REQUIRED);
  }
}

// What a refused owner-recorded outcome's ERROR names.
function refusedOutcomeFieldsOf(workflowId, ack, result) {
  return {workflowId,
    participantKey: ack[PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY],
    status: ack[PARTICIPANT_ACK_FIELD.STATUS], result: result?.result,
    reason: result?.reason ?? null,
    receivedFenceToken: ack[PARTICIPANT_ACK_FIELD.FENCE_TOKEN] ?? null,
    currentFenceToken: result?.currentFenceToken ?? null,
    currentStatus: result?.currentStatus ?? null};
}

function transitionRefusedMessage(write) {
  if (write.refusal?.details?.message) {
    return write.refusal.details.message;
  }
  return write.outcome === RECORD_CHANGE_OUTCOME.UNCONFIRMED ?
    COORDINATOR_ERROR_MSG.TRANSITION_UNCONFIRMED :
    WORKFLOW_ERROR_MSG.STALE_FENCE_TOKEN;
}

// The typed error of a step transition the record refused.
function transitionRefusedError(write) {
  const cause = recordChangeErrorCause(write);
  return Object.assign(
    new Error(transitionRefusedMessage(write),
      cause !== undefined ? {cause} : undefined), {
      recordChangeOutcome: write.outcome,
      refusal: write.refusal ?? null,
      superseded: write.outcome === RECORD_CHANGE_OUTCOME.SUPERSEDED,
    });
}

function acknowledgementNotLandedError(workflowId, write) {
  const cause = recordChangeErrorCause(write);
  return Object.assign(
    new Error(COORDINATOR_ERROR_MSG.ACK_NOT_LANDED +
      `${workflowId} (${write.outcome})`,
    cause !== undefined ? {cause} : undefined), {
      recordChangeOutcome: write.outcome,
      superseded: write.outcome === RECORD_CHANGE_OUTCOME.SUPERSEDED,
      unacknowledged: [],
      acknowledgedReplicaIds: [],
    });
}

function unconfirmedClaimError(workflowId, write) {
  const error = recordChangeRefusedError(workflowId, write);
  const detail = typeof write.submitError?.message === 'string' ?
    write.submitError.message :
    (typeof write.submitError === 'string' ? write.submitError : '');
  if (detail.length > 0) {
    error.message = `${error.message}: ${detail}`;
  }
  return error;
}

// The ACCEPTED answer: the record's acknowledgement time, and the accepted
// source failure when this acknowledgement is the one that recorded it.
function acceptedAcknowledgementOf(coordinator, write, key, ack) {
  const failure = write.workflow?.metadata?.splitSourceFailure;
  return {result: PARTICIPANT_ACK_RESULT.ACCEPTED, participantKey: key,
    ...(failure?.participantKey === key &&
    failure.status === ack[PARTICIPANT_ACK_FIELD.STATUS] ?
      {splitSourceFailure: failure} : {}),
    acknowledgedAt: write.workflow?.participants?.get(key)
      ?.acknowledgedAt ?? coordinator.now()};
}

/**
 * The split/merge workflow registry over the record store.
 */
class RecordProjectedWorkflowCoordinator extends DurableWorkflowCoordinator {
  /**
   * @param {Object} options
   * @param {Object} options.owner - The workflow owner (the record store's
   *   decodeWorkflowRecord / encodeWorkflowRecord / encodeWorkflowRecordClear,
   *   workflowOwnerId, workflowLeaseMs, now, gateway, view).
   * @param {Function} [options.isParticipantTransitionAllowed]
   * @param {Function} [options.onAckRejection]
   * @param {Function} [options.now]
   */
  constructor(options = {}) {
    super({
      isParticipantTransitionAllowed: options.isParticipantTransitionAllowed,
      onAckRejection: options.onAckRejection,
      now: options.now,
    });
    this.recordOwner = options.owner;
  }

  /**
   * Register (or replace) the projection of one record.
   * @param {Object} workflow - The decoded record and runtime fields.
   * @return {Object} The registered projection.
   */
  adoptWorkflowProjection(workflow) {
    return this.setWorkflowState(this.createWorkflowRecord(workflow));
  }

  /**
   * Drop one projection and this owner's acknowledged record of it.
   * @param {string} workflowId
   * @return {Object|null}
   */
  removeWorkflow(workflowId) {
    forgetWorkflowRecord(this.recordOwner, workflowId);
    return super.removeWorkflow(workflowId);
  }

  // One change of a live workflow's record.
  applyLiveChange(workflowId, change, kind = RECORD_CHANGE_KIND.TRANSITION) {
    const live = this.requireWorkflow(workflowId);
    return applyGuardedChange(this.recordOwner, workflowId, change,
      {tableId: live.tableId, kind});
  }

  /**
   * Claim before register: register a workflow whose content the caller
   * derived from `tableRowAsRead`; the registration is the claim, applied
   * only while the record is still exactly that read.
   * @param {Object} record - The registration (no claim fields).
   * @param {Object|null} tableRowAsRead
   * @param {Object} [options]
   * @param {Function} [options.revalidate] - (registration, storedRow) =>
   *   null | the input that moved: re-validates, at the change's turn, every
   *   input the registration took from a row other than the compared record
   *   (production registrations always pass it).
   * @return {Promise<Object>} {workflow} or {refusal, ...}.
   */
  async registerWorkflowFromRead(record, tableRowAsRead, options = {}) {
    const registration = this.createWorkflowRecord(record);
    forgetWorkflowRecord(this.recordOwner, registration.workflowId);
    const write = await applyGuardedChange(this.recordOwner,
      registration.workflowId, registrationChange(this.recordOwner,
        registration, recordBytesOf(tableRowAsRead),
        options.revalidate ?? null),
      {tableId: registration.tableId, readBase: tableRowAsRead ?? null});
    return write.accepted ? {workflow: write.workflow} :
      registrationRefusalOf(write);
  }

  /**
   * Registration is registerWorkflowFromRead.
   * @return {Promise<never>}
   */
  async registerWorkflow() {
    throw new TypeError(`${COORDINATOR_ERROR_MSG.PRE_BUILT}registerWorkflow)`);
  }

  /**
   * A change of the workflow by its owner at the fence it holds.
   * @param {string} workflowId
   * @param {Function} change - (workflow, stored) => next | sentinel.
   * @return {Promise<Object>} The projection after the change landed.
   */
  async updateWorkflow(workflowId, change) {
    if (typeof change !== FUNCTION_TYPE) {
      throw new TypeError(`${COORDINATOR_ERROR_MSG.PRE_BUILT}updateWorkflow)`);
    }
    const live = this.requireWorkflow(workflowId);
    const write = await applyGuardedChangeOrThrow(this.recordOwner,
      workflowId, ownedChange(this.recordOwner, live.fenceToken, change),
      {tableId: live.tableId});
    return write.workflow ?? this.getWorkflowById(workflowId);
  }

  /**
   * An execution outcome (failure, deferral, admission denial) of the
   * workflow by its owner: the state change applies only to a pre-cutover
   * record; a record at cutover-or-later keeps its phase and records the
   * outcome as a typed post-cutover incident, logged as ONE ERROR naming the
   * workflow, its attempt, the phase and the reason.
   * @param {string} workflowId
   * @param {Object} outcome - {status, delta, incident: {reason, ...}}.
   * @return {Promise<Object>} {workflow, postCutoverIncident, state (what
   *   the record holds after it)}.
   */
  async recordExecutionOutcome(workflowId, {status, delta, incident}) {
    const workflow = await this.updateWorkflow(workflowId,
      executionOutcomeChange(status, delta, incident));
    const postCutoverIncident = isCutoverOrLater(readStateField(workflow?.status));
    if (postCutoverIncident) {
      this.recordOwner.logger?.error?.(COORDINATOR_ERROR_MSG.POST_CUTOVER_INCIDENT,
        {workflowId, attempt: workflowAttemptOf(workflow.metadata),
          phase: workflow.status, outcome: status,
          reason: incident?.reason ?? null});
    }
    // The record owns its phase after the outcome; a record that is gone has
    // none (STATE_ABSENT), never the outcome the caller asked to record.
    return {workflow, postCutoverIncident,
      state: readStateField(workflow?.status)};
  }

  /**
   * A fenced step transition; the step's own change rides it.
   * @param {string} workflowId
   * @param {Object} transition - {nextStep, reason, fenceToken, ownerId}.
   * @param {Function|Object} [change] - The step's change (an empty object
   *   is none).
   * @param {Object} [options] - {markCommitted}.
   * @return {Promise<Object>} The projection.
   */
  async transitionStep(workflowId, transition, change = null) {
    assertTransition(transition);
    assertChange(change, REFUSED_ENTRY.TRANSITION_STEP);
    this.requireWorkflow(workflowId);
    // Durable record CAS is the single canonical authority for step
    // idempotency on record-backed workflows (unlike unscoped in-memory
    // committedTransitions, which would poison later attempts of the same
    // workflowId after a failed attempt).
    const write = await this.applyLiveChange(workflowId,
      transitionChange(this.recordOwner, transition,
        typeof change === FUNCTION_TYPE ? change : null,
        this.isTerminalWorkflow));
    if (!write.accepted) {
      throw transitionRefusedError(write);
    }
    return write.workflow ?? this.getWorkflowById(workflowId);
  }

  /**
   * Claim (a new fence over the record's own) or renew (at the fence this
   * owner holds; `requireStates` narrows it to record states).
   * @param {string} workflowId
   * @param {Object} [claim] - {renew, requireStates}.
   * @return {Promise<Object>} {accepted, result, workflow}.
   */
  async claimWorkflow(workflowId, claim = {}) {
    const live = this.getWorkflowById(workflowId);
    if (!live) {
      return {accepted: false, result: WORKFLOW_CLAIM_RESULT.TERMINAL,
        workflow: null};
    }
    const change = claim.renew === true ?
      renewalChange(this.recordOwner, live.fenceToken,
        claim.requireStates ?? null) :
      freshClaimChange(this.recordOwner, this.isTerminalWorkflow);
    const guarded = (current, stored) => current && claim.attempt !== undefined &&
      workflowAttemptOf(current.metadata) !== claim.attempt ?
      refuseRecordChange(RECORD_CHANGE_REFUSAL.ATTEMPT_MISMATCH, {superseded: true}) :
      change(current, stored);
    const write = await this.applyLiveChange(workflowId, guarded, RECORD_CHANGE_KIND.CLAIM);
    if (write.accepted) {
      return {accepted: true, result: WORKFLOW_CLAIM_RESULT.ACCEPTED,
        workflow: write.workflow ?? this.getWorkflowById(workflowId)};
    }
    if (write.submitError &&
        write.outcome === RECORD_CHANGE_OUTCOME.UNCONFIRMED) {
      throw unconfirmedClaimError(workflowId, write);
    }
    return {accepted: false, result: claimResultOf(write),
      outcome: write.outcome, cause: recordChangeErrorCause(write) ?? null,
      workflow: this.getWorkflowById(workflowId)};
  }

  /**
   * A participant acknowledgement, checked against the RECORD's participant.
   * @param {string} workflowId
   * @param {Object} ack
   * @param {Object} [options] - {owned}: an owner-recorded outcome.
   * @return {Promise<Object>} Typed acknowledgement result.
   */
  async acknowledgeParticipant(workflowId, ack, options = {}) {
    assertAcknowledgement(ack);
    const change = acknowledgementChange(this.recordOwner, ack,
      this.isParticipantTransitionAllowed);
    // An owner-recorded outcome (dissolved, dissolution failed, target
    // provisioned) is the owner's fact: only the owner at the fence it holds
    // records it. A participant's own acknowledgement needs no ownership.
    const write = await this.applyLiveChange(workflowId,
      options.owned === true ? ownedChange(this.recordOwner,
        this.requireWorkflow(workflowId).fenceToken, change) : change);
    const key = String(ack[PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]);
    if (write.outcome === RECORD_CHANGE_OUTCOME.ACCEPTED) {
      return acceptedAcknowledgementOf(this, write, key, ack);
    }
    if (write.outcome === RECORD_CHANGE_OUTCOME.REFUSED) {
      return this.respondToAckRejection(workflowId, write.refusal);
    }
    throw acknowledgementNotLandedError(workflowId, write);
  }

  /**
   * Authorize source-mirror START against the durable record at its mutation
   * turn. Accepted and already-started confirmations are the only outcomes
   * that permit a physical worker to run.
   * @param {string} workflowId
   * @param {Object} ack - SNAPSHOT_STARTED participant acknowledgement.
   * @param {Object} authorization - Exact record/payload contract.
   * @return {Promise<Object>} Typed participant acknowledgement result.
   */
  async authorizeParticipantStart(workflowId, ack, authorization) {
    assertAcknowledgement(ack);
    const live = this.requireWorkflow(workflowId);
    const change = sourceStartAuthorizationChange(this.recordOwner, ack,
      this.isParticipantTransitionAllowed, authorization);
    const write = await applyGuardedChange(this.recordOwner, workflowId,
      change, {tableId: live.tableId});
    const key = String(ack[PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]);
    if (write.outcome === RECORD_CHANGE_OUTCOME.ACCEPTED) {
      const participant = write.workflow?.participants?.get(key);
      return {result: participant?.status ===
        ack[PARTICIPANT_ACK_FIELD.STATUS] ?
        PARTICIPANT_ACK_RESULT.ACCEPTED : PARTICIPANT_ACK_RESULT.DUPLICATE,
      participantKey: key,
      acknowledgedAt: participant?.acknowledgedAt ?? this.now()};
    }
    if (write.outcome === RECORD_CHANGE_OUTCOME.REFUSED) {
      return this.respondToAckRejection(workflowId, write.refusal);
    }
    throw acknowledgementNotLandedError(workflowId, write);
  }

  /**
   * An owner-recorded outcome (dissolved, dissolution failed, target
   * provisioned): an owned acknowledgement whose answer is CHECKED. Accepted,
   * or a duplicate of the recorded status, lands; any other answer is typed
   * and loud - one ERROR naming the workflow, the fences and the reason, and
   * a thrown error the step treats as incomplete (never dispatched-and-done).
   * @param {string} workflowId
   * @param {Object} ack
   * @return {Promise<Object>} The accepted acknowledgement result.
   */
  async acknowledgeOwnerOutcome(workflowId, ack) {
    // The owner's outcome is of the attempt its projection holds.
    const attempt = workflowAttemptOf(
      this.requireWorkflow(workflowId).metadata);
    const result = await this.acknowledgeParticipant(workflowId,
      {[PARTICIPANT_ACK_FIELD.ATTEMPT]: attempt, ...ack}, {owned: true});
    if (OWNER_OUTCOME_LANDED.has(result?.result)) {
      return result;
    }
    const fields = refusedOutcomeFieldsOf(workflowId, ack, result);
    this.recordOwner.logger?.error?.(COORDINATOR_ERROR_MSG.OUTCOME_REFUSED,
      fields);
    throw Object.assign(new Error(COORDINATOR_ERROR_MSG.OUTCOME_REFUSED +
      ` (${workflowId}: ${fields.status} ${fields.result})`), {
      acknowledgementRefused: fields, superseded: false, unacknowledged: [],
      acknowledgedReplicaIds: []});
  }

  // The typed rejection (and its diagnostic) of a refused acknowledgement.
  respondToAckRejection(workflowId, refusal) {
    const {participant, key, status, fence} = refusal.details;
    switch (refusal.reason) {
    case ACK_ATTEMPT_MISMATCH:
      return this.rejectAckOfAnotherAttempt(workflowId, refusal.details);
    case PARTICIPANT_ACK_RESULT.PARTICIPANT_NOT_FOUND:
      return this.rejectAckParticipantNotFound(workflowId, key, status);
    case PARTICIPANT_ACK_RESULT.STALE_FENCE:
      return this.rejectAckStaleFence(workflowId, participant, key, status,
        fence);
    case PARTICIPANT_ACK_RESULT.DUPLICATE:
      return this.rejectAckDuplicate(workflowId, participant, key, status);
    case PARTICIPANT_ACK_RESULT.INVALID_TRANSITION:
      return {result: PARTICIPANT_ACK_RESULT.INVALID_TRANSITION,
        participantKey: key,
        reason: WORKFLOW_ERROR_MSG.PARTICIPANT_INVALID_TRANSITION,
        currentStatus: readParticipantCurrentStatus(participant),
        receivedStatus: status};
    default:
      return this.validateParticipantTransitionGraph(workflowId,
        participant, key, status);
    }
  }

  /**
   * The typed STALE_FENCE of an acknowledgement of another attempt of the
   * workflow (round 7, D3), with its diagnostic.
   * @param {string} workflowId
   * @param {Object} details - The refusal's details.
   * @return {Object}
   */
  rejectAckOfAnotherAttempt(workflowId, details) {
    const fields = {currentAttempt: details.recordAttempt,
      receivedAttempt: details.attempt, receivedFenceToken: details.fence};
    this.emitAckRejectionDiagnostic(workflowId, details.key, {
      rejectionResult: PARTICIPANT_ACK_RESULT.STALE_FENCE,
      reason: ACK_ATTEMPT_MISMATCH, receivedStatus: details.status,
      ...fields});
    return {result: PARTICIPANT_ACK_RESULT.STALE_FENCE,
      participantKey: details.key, reason: ACK_ATTEMPT_MISMATCH, ...fields};
  }

  /**
   * The terminal clear: the record of this owner at the fence it holds, in
   * one of `states`, is cleared.
   * @param {string} workflowId
   * @param {ReadonlySet<string>} states
   * @return {Promise<void>}
   */
  async clearWorkflowRecord(workflowId, states) {
    const live = this.requireWorkflow(workflowId);
    await applyGuardedChangeOrThrow(this.recordOwner, workflowId,
      clearChange(this.recordOwner, live.fenceToken, workflowAttemptOf(live.metadata), states),
      {tableId: live.tableId});
  }

  /** @return {Promise<never>} */
  async persistWorkflowState() {
    throw new TypeError(`${COORDINATOR_ERROR_MSG.PERSIST_AS_IS}` +
      `${REFUSED_ENTRY.PERSIST_WORKFLOW_STATE})`);
  }

  /** @return {Promise<never>} */
  async persistParticipantState() {
    throw new TypeError(`${COORDINATOR_ERROR_MSG.PERSIST_AS_IS}` +
      `${REFUSED_ENTRY.PERSIST_PARTICIPANT_STATE})`);
  }

  /** @return {Promise<never>} */
  async persistParticipants() {
    throw new TypeError(`${COORDINATOR_ERROR_MSG.PERSIST_AS_IS}` +
      `${REFUSED_ENTRY.PERSIST_PARTICIPANTS})`);
  }

  /** @return {Promise<never>} */
  async executeParticipantStage() {
    throw new TypeError(`${COORDINATOR_ERROR_MSG.PERSIST_AS_IS}` +
      `${REFUSED_ENTRY.EXECUTE_PARTICIPANT_STAGE})`);
  }
}

export {RecordProjectedWorkflowCoordinator};
