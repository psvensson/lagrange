import {carriedSplitIssuedState, isPreCutoverSourceFailure, sameSourceFailure,
  sourceFailureAuthorization, splitCleanupRefusal, SPLIT_FAILURE_PENDING,
  withSplitCleanupDecision} from './managed-split-descriptor-cleanup.js';
import {carriedMergeIssuedTargets, mergeTargetCleanupRefusal,
  withMergeTargetCleanupDecision} from './managed-merge-target-cleanup.js';
import {buildMergeSourceParticipantKey, MERGE_ACK_FAILURE_STATUSES, MERGE_ACK_STATUS} from './merge-ack-constants.js';
import {SPLIT_PARTICIPANT_PREFIX, SPLIT_ACK_FAILURE_STATUSES, SPLIT_ACK_STATUS} from './split-ack-constants.js';
import {readStateField} from '../utils/state-field-read.js';
import {
  PARTICIPANT_ACK_FIELD, PARTICIPANT_ACK_RESULT, WORKFLOW_ERROR_MSG, WORKFLOW_TRANSITION_FIELD,
  hasAdvancedParticipantCheckpoint, mergeParticipantCheckpoint, readParticipantCurrentStatus,
} from '../workflow/workflow-constants.js';
import {
  PARTITION_TRANSITION_METADATA_FIELD, PARTITION_TRANSITION_STATE, workflowAttemptOf,
} from './partition-constants.js';
import {
  RECORD_CHANGE_OUTCOME, RECORD_CHANGE_REFUSAL, RECORD_CLEARED, RECORD_UNCHANGED,
  refuseRecordChange,
} from './managed-workflow-record-store.js';
import {promoteStartedExecutionDeferral} from './managed-workflow-mirror-custody-grants.js';

const LEASE_RENEW_FRACTION = 2;
const WORKFLOW_ID_KEY = 'workflowId';
const STATE = PARTITION_TRANSITION_STATE;

// The forward order of a split's or merge's phases: a change never moves the
// record backwards in it. FAILED (the owner's abort) is left only by the
// terminal clear. Pre-cutover, the unranked states (deferred, blocked,
// failed) are a retry's or an abort's own; from the cutover on, the order is
// total (round 7, D4): only a phase of the same or a later rank, or the
// clear.
const PHASE_RANK = Object.freeze(new Map([
  [STATE.ADMISSION_PENDING, 0],
  [STATE.SPLIT_PREPARING, 1], [STATE.MERGE_PREPARING, 1],
  [STATE.SPLIT_BACKFILLING, 2], [STATE.MERGE_BACKFILLING, 2],
  [STATE.SPLIT_CATCHUP, 3], [STATE.MERGE_CATCHUP, 3],
  [STATE.SPLIT_CUTOVER_ACTIVE, 4], [STATE.MERGE_CUTOVER_ACTIVE, 4],
  [STATE.SPLIT_SOURCE_DISSOLVING, 5],
]));

const CUTOVER_RANK = PHASE_RANK.get(STATE.SPLIT_CUTOVER_ACTIVE);

/**
 * Whether a record in `state` is at its cutover or later (the target epoch
 * promoted): a state no failure, deferral or retry may leave backwards.
 * @param {string|null} state
 * @return {boolean}
 */
function isCutoverOrLater(state) {
  return PHASE_RANK.has(state) && PHASE_RANK.get(state) >= CUTOVER_RANK;
}

/**
 * Whether `to` moves a record at cutover-or-later anything but forward: only
 * a phase of the same or a later rank (the clear is not a status) keeps it.
 * @param {string|null} from - The compared record's state.
 * @param {string|null} to - The change's next status.
 * @return {boolean}
 */
function isCutoverRegression(from, to) {
  return isCutoverOrLater(from) &&
    !(PHASE_RANK.has(to) && PHASE_RANK.get(to) >= PHASE_RANK.get(from));
}

/**
 * Whether `next` moves the record's phase backwards (or out of FAILED, or
 * a cutover-or-later record anywhere but forward).
 * @param {string|null} from
 * @param {string|null} to
 * @return {boolean}
 */
function isPhaseRegression(from, to) {
  if (from === STATE.FAILED) {
    return to !== STATE.FAILED;
  }
  if (isCutoverOrLater(from)) {
    return isCutoverRegression(from, to);
  }
  return PHASE_RANK.has(from) && PHASE_RANK.has(to) &&
    PHASE_RANK.get(to) < PHASE_RANK.get(from);
}

// A recorded split source failure holds the record: only the transition to
// FAILED that carries that same failure changes its status or issued children.
function isHeldBySplitSourceFailure(workflow, next) {
  const failure = workflow?.metadata?.splitSourceFailure;
  return Boolean(failure && workflow.status !== STATE.FAILED &&
    (next.status !== workflow.status ||
      next.metadata.splitIssuedChildren !== workflow.metadata.splitIssuedChildren) &&
    !(next.status === STATE.FAILED &&
      sameSourceFailure(failure, next.metadata.failure?.sourceFailure)));
}

/**
 * The one phase guard every change passes (the coordinator wraps each
 * change it hands the store with it, whichever entry it came from): a change
 * whose next status would take a cutover-or-later record anywhere but
 * forward refuses, whichever workflow the record holds.
 * @param {Function} change - (workflow, stored) => next | sentinel.
 * @return {Function}
 */
function phaseMonotonicChange(change) {
  return (workflow, stored) => {
    const next = change(workflow, stored);
    if (isSentinelAnswer(next)) return next;
    if (isHeldBySplitSourceFailure(workflow, next)) {
      return refuseRecordChange(SPLIT_FAILURE_PENDING);
    }
    if (!isCutoverRegression(stored?.state ?? null, next.status)) {
      return withMergeTargetCleanupDecision(workflow, withSplitCleanupDecision(workflow, next),
        stored?.row);
    }
    return refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED,
      {from: stored.state, to: next.status});
  };
}


// The change's answer passes through untouched when it is not a record.
function isSentinelAnswer(answer) {
  return answer === RECORD_UNCHANGED || answer === RECORD_CLEARED ||
    !answer || typeof answer !== 'object' ||
    !(WORKFLOW_ID_KEY in answer);
}

/**
 * The lease holder's renewal riding its own write: a lease past half its
 * term is extended in the same compare-and-swap.
 * @param {Object} owner - {workflowOwnerId, workflowLeaseMs, now}.
 * @param {Object} next - The change's next workflow.
 * @return {Object}
 */
function renewLeaseRidingWrite(owner, next) {
  const leaseMs = Number(owner.workflowLeaseMs);
  const now = owner.now();
  if (next.workflowOwnerId !== owner.workflowOwnerId ||
      !Number.isFinite(next.leaseExpiresAt) || !Number.isFinite(leaseMs) ||
      next.leaseExpiresAt - now > leaseMs / LEASE_RENEW_FRACTION) {
    return next;
  }
  return {...next, leaseExpiresAt: now + leaseMs};
}

/**
 * A change of the workflow's owner: the record must hold this workflow under
 * this owner at `fence` (the fence the caller holds). Another owner's record
 * refuses as superseded; this owner at another fence refuses (stale).
 * @param {Object} owner
 * @param {number|undefined} fence
 * @param {Function} change - (workflow, stored) => next | sentinel.
 * @return {Function}
 */
function ownedChange(owner, fence, change) {
  return (workflow, stored) => {
    if (!workflow) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.RECORD_GONE,
        {superseded: true});
    }
    if (workflow.workflowOwnerId !== owner.workflowOwnerId) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.ACTIVE_OWNER,
        {superseded: true});
    }
    if (workflow.fenceToken !== fence) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.STALE_FENCE);
    }
    const next = change(workflow, stored);
    if (isSentinelAnswer(next)) {
      return next;
    }
    if (isPhaseRegression(workflow.status, next.status)) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED);
    }
    return renewLeaseRidingWrite(owner, {...next,
      updatedAt: next.updatedAt !== workflow.updatedAt ?
        next.updatedAt : owner.now()});
  };
}

function liveForeignLease(owner, stored) {
  const claim = stored.claim;
  return Boolean(claim.workflowOwnerId) &&
    claim.workflowOwnerId !== owner.workflowOwnerId &&
    Number.isFinite(claim.leaseExpiresAt) &&
    claim.leaseExpiresAt > owner.now();
}

/**
 * Whether a stored record is exactly the record a caller read: the same
 * transition bytes AND the same generation (round 7: a cleared record of one
 * generation is never the cleared record of another).
 * @param {Object} stored - The decoded record.
 * @param {Object} read - recordBytesOf(the caller's read).
 * @return {boolean}
 */
function isRecordAsRead(stored, read) {
  return stored.bytes.metadata === read.metadata &&
    stored.bytes.state === read.state &&
    stored.bytes.generation === read.generation;
}

// The registration as the claim it is: the attempt it mints, a fence above
// every earlier fence and attempt, and this owner's lease.
function claimedRegistration(owner, registration, stored) {
  const attempt = stored.generation + 1;
  const splitFields = registration.metadata?.sourcePartitionId ? {
    ...carriedSplitIssuedState(stored),
    splitDescriptorBaseVersion: stored.row?.active_partition_version,
  } : {};
  const mergeFields = Array.isArray(registration.metadata?.sourcePartitionIds) ?
    {mergeIssuedTargets: carriedMergeIssuedTargets(stored)} : {};
  return {...registration,
    metadata: {...(registration.metadata || {}), ...splitFields, ...mergeFields,
      [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ATTEMPT]: attempt},
    fenceToken: Math.max((stored.claim.fenceToken ?? 0) + 1, attempt),
    workflowOwnerId: owner.workflowOwnerId,
    leaseExpiresAt: owner.now() + owner.workflowLeaseMs,
    attemptCount: 1};
}

function pendingCleanupRefusal(state, metadata, tableId) {
  return splitCleanupRefusal(state, metadata, tableId) ??
    mergeTargetCleanupRefusal(state, metadata, tableId);
}

/**
 * Claim before register (owner ruling 2026-10-05): the registration IS the
 * claim. Its content was derived from the record the caller read, so its
 * precondition is that the record is still exactly that read (bytes and
 * generation: every `tables`-row input is covered), that every input it took
 * from another row still holds against the compared record (`revalidate`,
 * at the change's turn), and that no other owner holds a live lease. It
 * mints the ATTEMPT (the generation it writes) and a fence above every
 * earlier fence of the record and every earlier attempt.
 * @param {Object} owner
 * @param {Object} registration - The new workflow (no claim fields).
 * @param {Object} read - The compared record of the caller's read
 *   ({metadata, state, generation}).
 * @param {Function|null} revalidate - (registration, storedRow) => null |
 *   the name of the input that moved.
 * @return {Function}
 */
function registrationChange(owner, registration, read, revalidate) {
  return (_workflow, stored) => {
    if (stored.metadata?.mirrorCustodyGrants?.length) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING);
    }
    const pendingCleanup = pendingCleanupRefusal(
      stored.state, stored.metadata, stored.row?.table_id);
    if (pendingCleanup) return refuseRecordChange(pendingCleanup);
    if (!isRecordAsRead(stored, read)) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.RECORD_MOVED_SINCE_READ,
        {superseded: stored.claim.workflowOwnerId !== owner.workflowOwnerId});
    }
    if (liveForeignLease(owner, stored)) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.ACTIVE_OWNER, {
        recordOwnerId: stored.claim.workflowOwnerId,
        recordLeaseExpiresAt: stored.claim.leaseExpiresAt});
    }
    const movedInput = typeof revalidate === 'function' ?
      revalidate(registration, stored.row) : null;
    if (movedInput) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.REGISTRATION_INPUT_MOVED,
        {input: movedInput});
    }
    return claimedRegistration(owner, registration, stored);
  };
}

/**
 * A fresh claim (a new fence over the record's own) of a workflow the record
 * holds; a live lease of another owner refuses.
 * @param {Object} owner
 * @param {Function} isTerminal
 * @return {Function}
 */
function freshClaimChange(owner, isTerminal) {
  return (workflow, stored) => {
    if (!workflow || isTerminal(workflow)) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.TERMINAL,
        {superseded: !workflow});
    }
    if (liveForeignLease(owner, stored)) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.ACTIVE_OWNER);
    }
    const now = owner.now();
    const fenceToken = (workflow.fenceToken ?? 0) + 1;
    const participants = new Map([...workflow.participants]
      .map(([key, participant]) => [key,
        {...participant, fenceToken, updatedAt: now}]));
    return {...workflow, workflowOwnerId: owner.workflowOwnerId,
      fenceToken, participants,
      leaseExpiresAt: now + owner.workflowLeaseMs,
      attemptCount: (workflow.attemptCount ?? 0) + 1, updatedAt: now};
  };
}

/**
 * The holder's renewal at the fence it holds (a state set narrows it: an
 * irreversible effect needs the record in one of them).
 * @param {Object} owner
 * @param {number|undefined} fence
 * @param {ReadonlySet<string>|null} states
 * @return {Function}
 */
function renewalChange(owner, fence, states) {
  return ownedChange(owner, fence, (workflow) => {
    if (states && !states.has(String(workflow.status))) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED);
    }
    const now = owner.now();
    return {...workflow, leaseExpiresAt: now + owner.workflowLeaseMs,
      updatedAt: now};
  });
}

/**
 * A fenced step transition: the record holds the step's renewed ownership
 * (owner, fence, a live lease), then the step's own change.
 * @param {Object} owner
 * @param {Object} transition - {nextStep, reason, fenceToken, ownerId,
 *   metadata}.
 * @param {Function|null} change - The step's change of the record.
 * @param {Function} isTerminal
 * @return {Function}
 */
function transitionChange(owner, transition, change, isTerminal) {
  return (workflow, stored) => {
    const refusal = transitionRefusalOf(owner, workflow, transition,
      isTerminal);
    if (refusal) {
      return refusal;
    }
    const next = change ? change(workflow, stored) : workflow;
    if (isSentinelAnswer(next)) {
      return next;
    }
    if (isPhaseRegression(workflow.status, next.status)) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED);
    }
    const now = owner.now();
    return renewLeaseRidingWrite(owner, {...next,
      step: transition.nextStep,
      fenceToken: transition.fenceToken,
      transitionHistory: [...(workflow.transitionHistory ?? []), {
        [WORKFLOW_TRANSITION_FIELD.PREVIOUS_STEP]: readStateField(workflow.step),
        [WORKFLOW_TRANSITION_FIELD.NEXT_STEP]: transition.nextStep,
        [WORKFLOW_TRANSITION_FIELD.REASON]: transition.reason,
        [WORKFLOW_TRANSITION_FIELD.TIMESTAMP]: now,
        [WORKFLOW_TRANSITION_FIELD.OWNER_KEY]: workflow.ownerKey,
        [WORKFLOW_TRANSITION_FIELD.FENCE_TOKEN]: transition.fenceToken,
        ...(transition.metadata && typeof transition.metadata === 'object' ?
          transition.metadata : {}),
      }],
      updatedAt: now,
    });
  };
}

function transitionRefusalOf(owner, workflow, transition, isTerminal) {
  if (!workflow) {
    return refuseRecordChange(RECORD_CHANGE_REFUSAL.RECORD_GONE,
      {superseded: true, message: WORKFLOW_ERROR_MSG.STALE_FENCE_TOKEN});
  }
  if (workflow.workflowOwnerId !== transition.ownerId) {
    return refuseRecordChange(RECORD_CHANGE_REFUSAL.ACTIVE_OWNER, {
      superseded: workflow.workflowOwnerId !== owner.workflowOwnerId,
      message: WORKFLOW_ERROR_MSG.WORKFLOW_OWNER_MISMATCH});
  }
  if (workflow.fenceToken !== transition.fenceToken) {
    return refuseRecordChange(RECORD_CHANGE_REFUSAL.STALE_FENCE,
      {message: WORKFLOW_ERROR_MSG.STALE_FENCE_TOKEN});
  }
  if (!(Number(workflow.leaseExpiresAt) > owner.now())) {
    return refuseRecordChange(RECORD_CHANGE_REFUSAL.STALE_FENCE,
      {message: WORKFLOW_ERROR_MSG.WORKFLOW_LEASE_EXPIRED});
  }
  if (isTerminal(workflow) && transition.nextStep !== workflow.step) {
    return refuseRecordChange(RECORD_CHANGE_REFUSAL.TERMINAL,
      {message: WORKFLOW_ERROR_MSG.TERMINAL_WORKFLOW_IMMUTABLE});
  }
  return null;
}

// The record's participant as an accepted acknowledgement leaves it.
function acknowledgedParticipant(participant, status, now, fence, checkpoint) {
  return {...participant, status, acknowledgedAt: now,
    updatedAt: now,
    ...(fence !== undefined && fence !== null ? {fenceToken: fence} : {}),
    ...(checkpoint !== undefined && checkpoint !== null ?
      {checkpoint: mergeParticipantCheckpoint(participant.checkpoint, checkpoint)} : {})};
}

// The record metadata an accepted acknowledgement leaves: the source's terminal
// cleanup releases its mirror custody grants, and a source failure before
// cutover records the authorization it carries.
function acknowledgedMetadata(workflow, key, status, fence) {
  const metadata = workflow.metadata;
  const splitDone = status === SPLIT_ACK_STATUS.CLEANUP_COMPLETED &&
    workflow.status === STATE.SPLIT_CUTOVER_ACTIVE &&
    key === SPLIT_PARTICIPANT_PREFIX.SOURCE_PARTITION;
  const mergeDone = status === MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED &&
    workflow.status === STATE.MERGE_CUTOVER_ACTIVE;
  const grants = metadata.mirrorCustodyGrants;
  const nextMetadata = grants && (splitDone || mergeDone) ? {...metadata,
    mirrorCustodyGrants: grants.map((item) => (splitDone ?
      metadata.sourcePartitionId === item.partitionId :
      buildMergeSourceParticipantKey(item.partitionId) === key) ?
      {...item, release: true} : item)} : metadata;
  return isPreCutoverSourceFailure(workflow, key, status) ? {...nextMetadata,
    splitSourceFailure: metadata.splitSourceFailure ??
      sourceFailureAuthorization(workflow, key, status, fence)} : nextMetadata;
}

/**
 * A participant acknowledgement (the owner's own, or a non-owner's): the
 * participant must exist on the RECORD, and the fence, duplicate and graph
 * checks run against the record's participant. A refusal carries the typed
 * acknowledgement result.
 * @param {Object} owner - {now, workflowOwnerId, workflowLeaseMs}.
 * @param {Object} ack
 * @param {Function|null} isAllowed - (key, from, to) => boolean.
 * @return {Function}
 */
function acknowledgementChange(owner, ack, isAllowed) {
  const key = String(ack[PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]);
  const status = String(ack[PARTICIPANT_ACK_FIELD.STATUS]);
  const fence = ack[PARTICIPANT_ACK_FIELD.FENCE_TOKEN];
  const checkpoint = ack[PARTICIPANT_ACK_FIELD.CHECKPOINT];
  return (workflow) => {
    if (!workflow) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.RECORD_GONE,
        {superseded: true});
    }
    const participant = workflow.participants.get(key);
    const rejection = attemptRejectionOf(workflow, ack) ??
      acknowledgementRejectionOf(
        participant, key, status, fence, isAllowed, checkpoint, workflow.fenceToken);
    if (rejection) {
      return refuseRecordChange(rejection,
        {participant: participant ? {...participant} : null, key, status,
          fence, recordAttempt: workflowAttemptOf(workflow.metadata),
          attempt: ack[PARTICIPANT_ACK_FIELD.ATTEMPT] ?? null});
    }
    const now = owner.now();
    const acknowledged = acknowledgedParticipant(participant, status, now, fence, checkpoint);
    const participants = new Map(workflow.participants);
    participants.set(key, acknowledged);
    return renewLeaseRidingWrite(owner, {...workflow, participants,
      metadata: acknowledgedMetadata(workflow, key, status, fence), updatedAt: now});
  };
}

/**
 * The source-mirror START authorization. Unlike an ordinary participant
 * acknowledgement, START is also admission to physical work: the record at
 * this change's turn must still name the exact attempt, fence, workflow phase,
 * and immutable execution payload supplied by the source.
 *
 * A source recovering work that the record already advanced past
 * SNAPSHOT_STARTED confirms the same authorization without moving the
 * participant backwards. The confirmation still writes through the record
 * CAS (updatedAt only), so a stale projection cannot authorize a successor.
 *
 * @param {Object} owner - Workflow record owner.
 * @param {Object} ack - SNAPSHOT_STARTED acknowledgement.
 * @param {Function|null} isAllowed - Participant graph predicate.
 * @param {Object} authorization - Record-turn authorization contract.
 * @param {ReadonlySet<string>} authorization.initialStates
 * @param {ReadonlySet<string>} authorization.startedStatuses
 * @param {Function} authorization.matches - (workflow) => boolean.
 * @return {Function}
 */
function sourceStartIdentityIsExact(workflow, authorization, fence) {
  return Number.isInteger(fence) && fence === workflow.fenceToken &&
    typeof authorization?.matches === 'function' &&
    authorization.matches(workflow) === true;
}

function validateSourceStartAuthorization(workflow, ack, authorization,
  key, status, fence) {
  if (!workflow) {
    return {refusal: refuseRecordChange(RECORD_CHANGE_REFUSAL.RECORD_GONE,
      {superseded: true, key, status, fence})};
  }
  const participant = workflow.participants.get(key);
  const attemptRejection = attemptRejectionOf(workflow, ack);
  if (attemptRejection) {
    return {refusal: refuseRecordChange(attemptRejection,
      {participant: participant ? {...participant} : null, key, status,
        fence, recordAttempt: workflowAttemptOf(workflow.metadata),
        attempt: ack[PARTICIPANT_ACK_FIELD.ATTEMPT] ?? null})};
  }
  if (!participant ||
      !sourceStartIdentityIsExact(workflow, authorization, fence)) {
    return {refusal: refuseRecordChange(
      PARTICIPANT_ACK_RESULT.INVALID_TRANSITION,
      {participant: participant ? {...participant} : null, key, status,
        fence, currentStatus: readParticipantCurrentStatus(participant),
        authorizationRefused: true})};
  }
  return {participant};
}

function refuseSourceStart(participant, key, status, fence) {
  return refuseRecordChange(PARTICIPANT_ACK_RESULT.INVALID_TRANSITION,
    {participant: {...participant}, key, status, fence,
      currentStatus: participant.status,
      authorizationRefused: true});
}

function confirmSourceStart(owner, workflow, participant, key) {
  const now = owner.now();
  const participants = new Map(workflow.participants);
  participants.set(key, {...participant, updatedAt: now});
  return {...workflow, participants, updatedAt: now};
}

function applySourceStartAuthorization(owner, ack, authorization, ordinary,
  key, status, fence, workflow) {
  const validation = validateSourceStartAuthorization(
    workflow, ack, authorization, key, status, fence);
  if (validation.refusal) return validation.refusal;
  const {participant} = validation;
  // An absent participant status is NOT_YET_ACKNOWLEDGED, never started.
  const alreadyStarted = authorization.startedStatuses.has(participant.status);
  const executableState = authorization.executableStates?.has(
    String(workflow.status)) === true;
  if (alreadyStarted &&
      (authorization.confirmationOnly === true || executableState)) {
    return confirmSourceStart(owner, workflow, participant, key);
  }
  if (authorization.confirmationOnly === true ||
      !authorization.initialStates.has(String(workflow.status))) {
    return refuseSourceStart(participant, key, status, fence);
  }
  return ordinary(workflow);
}

// The source's execution on this record is over: an accepted source failure is
// pending, or the attempt's mirror execution ended.
function sourceExecutionEnded(metadata) {
  return metadata.splitSourceFailure || metadata.mirrorExecutionEnded;
}

// Whether a reservation-only START may not reserve the source's custody grant.
function reservationRefused(workflow, authorization, participant, partitionId, grant) {
  return !partitionId || sourceExecutionEnded(workflow.metadata) ||
      [SPLIT_ACK_STATUS.CLEANUP_COMPLETED, MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED,
        SPLIT_ACK_STATUS.SOURCE_DISSOLVED].includes(participant.status) ||
      !authorization.executableStates.has(workflow.status) ||
      !(authorization.initialStates.has(workflow.status) ||
        authorization.startedStatuses.has(participant.status)) || grant?.release;
}

// Whether START (or its confirmation) may not run on the source's reserved grant.
function startGrantRefused(workflow, authorization, grant) {
  const historicalConfirmation = authorization.confirmationOnly &&
      !authorization.requireExecutable;
  return !grant || (authorization.confirmationOnly && !grant.acquired) ||
      (!historicalConfirmation &&
        (sourceExecutionEnded(workflow.metadata) || grant.release ||
          (authorization.requireExecutable &&
            !authorization.executableStates.has(workflow.status))));
}

function sourceStartAuthorizationChange(owner, ack, isAllowed, authorization) {
  const ordinary = acknowledgementChange(owner, ack, isAllowed);
  const key = String(ack[PARTICIPANT_ACK_FIELD.PARTICIPANT_KEY]);
  const status = String(ack[PARTICIPANT_ACK_FIELD.STATUS]);
  const fence = ack[PARTICIPANT_ACK_FIELD.FENCE_TOKEN];
  return (workflow) => {
    const grants = workflow?.metadata?.mirrorCustodyGrants ?? [];
    const partitionId = authorization.sourcePartitionId;
    const grant = grants.find((item) => item.partitionId === partitionId && item.fence === fence);
    if (authorization.reservationOnly) {
      const validation = validateSourceStartAuthorization(workflow, ack, authorization, key, status,
        fence);
      if (validation.refusal) return validation.refusal;
      if (reservationRefused(workflow, authorization, validation.participant, partitionId, grant)) {
        return refuseSourceStart(validation.participant, key, status, fence);
      }
      return {...workflow, metadata: {...workflow.metadata, mirrorCustodyGrants: grant ? grants :
        [...grants, {partitionId, fence, acquired: false}]}};
    }
    if (startGrantRefused(workflow, authorization, grant)) {
      return refuseRecordChange(PARTICIPANT_ACK_RESULT.INVALID_TRANSITION, {key, status, fence});
    }
    const next = applySourceStartAuthorization(
      owner, ack, authorization, ordinary, key, status, fence, workflow);
    if (!next.metadata || authorization.confirmationOnly) return next;
    return {...next, metadata: {...next.metadata, mirrorCustodyGrants: grants.map(
      (item) => item === grant ? {...item, acquired: true} : item)}};
  };
}

/**
 * An acknowledgement of another attempt of the workflow than the record's
 * (round 7, D3): its explicit attempt differs, or its fence is below the
 * record's attempt (every fence of an attempt is at least its attempt;
 * every fence of an earlier attempt is below it). Checked against the
 * record the change is applied to.
 * @param {Object} workflow - The decoded record.
 * @param {Object} ack
 * @return {string|null}
 */
function attemptRejectionOf(workflow, ack) {
  const recordAttempt = workflowAttemptOf(workflow.metadata);
  const attempt = ack[PARTICIPANT_ACK_FIELD.ATTEMPT];
  const fence = ack[PARTICIPANT_ACK_FIELD.FENCE_TOKEN];
  const otherAttempt = Number.isSafeInteger(attempt) &&
    attempt !== recordAttempt;
  const earlierFence = Number.isInteger(fence) && fence < recordAttempt;
  return otherAttempt || earlierFence ?
    RECORD_CHANGE_REFUSAL.ATTEMPT_MISMATCH : null;
}

function isStaleParticipantFence(participant, fence) {
  return fence !== undefined && fence !== null &&
    participant.fenceToken !== undefined && participant.fenceToken !== null &&
    fence < participant.fenceToken;
}

// An acknowledgement that may end the source is stale unless it carries the
// record's and the participant's current fence.
function endsSourceAtStaleFence(participant, status, fence, workflowFence) {
  const mayEndSource = status === SPLIT_ACK_STATUS.CLEANUP_COMPLETED ||
    status === MERGE_ACK_STATUS.SOURCE_MIRROR_REMOVED ||
    SPLIT_ACK_FAILURE_STATUSES.has(status) || MERGE_ACK_FAILURE_STATUSES.has(status);
  return mayEndSource && (!Number.isSafeInteger(fence) || fence <= 0 ||
    fence !== workflowFence || fence !== participant.fenceToken);
}

function acknowledgementRejectionOf(participant, key, status, fence,
  isAllowed, checkpoint, workflowFence) {
  if (!participant) {
    return PARTICIPANT_ACK_RESULT.PARTICIPANT_NOT_FOUND;
  }
  if (endsSourceAtStaleFence(participant, status, fence, workflowFence)) {
    return PARTICIPANT_ACK_RESULT.STALE_FENCE;
  }
  if (isStaleParticipantFence(participant, fence)) {
    return PARTICIPANT_ACK_RESULT.STALE_FENCE;
  }
  if (participant.status === status && participant.acknowledgedAt !== undefined) {
    return hasAdvancedParticipantCheckpoint(participant.checkpoint, checkpoint) ?
      null :
      PARTICIPANT_ACK_RESULT.DUPLICATE;
  }
  if (typeof isAllowed === 'function' &&
      !isAllowed(key, participant.status, status)) {
    return PARTICIPANT_ACK_RESULT.INVALID_TRANSITION;
  }
  return null;
}

/**
 * The terminal clear: the record holds this workflow under this owner at
 * `fence`, in one of `states`.
 * @param {Object} owner
 * @param {number|undefined} fence
 * @param {ReadonlySet<string>} states
 * @return {Function}
 */
function clearChange(owner, fence, attempt, states) {
  return ownedChange(owner, fence, (workflow) => {
    const grants = workflow.metadata.mirrorCustodyGrants ?? [];
    if (grants.length) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.SOURCE_MIRROR_RELEASE_PENDING);
    }
    const pendingCleanup = pendingCleanupRefusal(
      workflow.status, workflow.metadata, workflow.tableId);
    if (pendingCleanup) return refuseRecordChange(pendingCleanup);
    if (workflowAttemptOf(workflow.metadata) !== attempt) {
      return refuseRecordChange(RECORD_CHANGE_REFUSAL.ATTEMPT_MISMATCH);
    }
    return states.has(String(workflow.status)) ? RECORD_CLEARED :
      refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED);
  });
}

/**
 * A step's change of the record whose own precondition (the step's expected
 * states) was false on the record: a refusal of the step, never a failure.
 * @param {*} error - What the step's transition threw.
 * @return {boolean}
 */
function isStepRefusedByRecord(error) {
  return error?.recordChangeOutcome === RECORD_CHANGE_OUTCOME.REFUSED &&
    error?.refusal?.reason === RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED;
}

/**
 * A step's catch handler: a refusal by the record answers `value`; anything
 * else is rethrown.
 * @param {*} value
 * @return {Function}
 */
function refusedStepAs(value) {
  return (error) => {
    if (isStepRefusedByRecord(error)) {
      return value;
    }
    throw error;
  };
}

/**
 * A step's phase change: from one of `expectedStates` on the record to
 * `nextPhase`, `delta` merged onto the record's metadata.
 * @param {string} nextPhase
 * @param {ReadonlySet<string>} expectedStates
 * @param {Object} delta
 * @param {Function} [guard] - (workflow) => boolean, a further precondition
 *   on the record.
 * @return {Function}
 */
function phaseChange(nextPhase, expectedStates, delta, guard = () => true) {
  return (workflow) => (expectedStates.has(String(workflow.status)) &&
    guard(workflow) ? {...workflow, status: nextPhase,
      metadata: {...(workflow.metadata || {}), ...delta}} :
    refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED));
}

/**
 * The fail-safe abort's change: from a pre-cutover state on the record to
 * FAILED with `failure`; a record already FAILED is unchanged; any other
 * state refuses (the cutover landed first).
 * @param {ReadonlySet<string>} preCutoverStates
 * @param {Object} failure - The FAILURE metadata entry.
 * @return {Function}
 */
function abortChange(preCutoverStates, failure) {
  return (workflow) => {
    if (workflow.status === PARTITION_TRANSITION_STATE.FAILED) {
      return RECORD_UNCHANGED;
    }
    return preCutoverStates.has(String(workflow.status)) ? {...workflow,
      status: PARTITION_TRANSITION_STATE.FAILED,
      metadata: {...(workflow.metadata || {}),
        [PARTITION_TRANSITION_METADATA_FIELD.FAILURE]: failure}} :
      refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED);
  };
}

/**
 * The change of an execution outcome (a failure, a deferral, an admission
 * denial, a planning deferral) round 7, D4: from a pre-cutover record to
 * `status` with `delta` merged onto its metadata; an aborted (FAILED)
 * record is unchanged by a failure and refuses a deferral; a record at
 * cutover-or-later keeps its phase and records the outcome as a typed
 * post-cutover INCIDENT (the workflow continues forward to its terminal).
 * @param {string} status - The outcome's state.
 * @param {Object} delta - Metadata merged onto the record's.
 * @param {Object} incident - {reason, ...} recorded after the cutover.
 * @return {Function}
 */
function executionOutcomeChange(status, delta, incident) {
  return (workflow) => {
    if (workflow.status === STATE.FAILED) {
      return status === STATE.FAILED ? RECORD_UNCHANGED :
        refuseRecordChange(RECORD_CHANGE_REFUSAL.STATE_NOT_EXPECTED);
    }
    const metadata = workflow.metadata || {};
    if (isCutoverOrLater(workflow.status)) {
      const field = PARTITION_TRANSITION_METADATA_FIELD.POST_CUTOVER_INCIDENTS;
      return {...workflow, metadata: {...metadata, [field]: [
        ...(Array.isArray(metadata[field]) ? metadata[field] : []),
        {...incident, phase: workflow.status, outcome: status}]}};
    }
    const resolved = promoteStartedExecutionDeferral(workflow, status, delta, incident);
    return {...workflow, status: resolved.status, metadata: {...metadata, ...resolved.delta}};
  };
}

export {
  abortChange,
  executionOutcomeChange,
  isCutoverOrLater,
  phaseMonotonicChange,
  phaseChange,
  refusedStepAs,
  acknowledgementChange,
  sourceStartAuthorizationChange,
  clearChange,
  freshClaimChange,
  ownedChange,
  registrationChange,
  renewalChange,
  transitionChange,
};
