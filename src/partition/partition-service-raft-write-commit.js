import {trackPendingOwnerCommand} from './partition-committed-statement-outcome.js';
import {PARTITION_SERVICE_SHARED} from './partition-service-shared.js';
import {assertRaftOperationSucceeded} from '../raft/raft-operation-port.js';
import {
  RAFT_LEADERSHIP_TRANSFER_REASON,
  RAFT_OPERATION_OUTCOME,
} from '../raft/raft-operation-port-constants.js';
import {RAFT_RS_PERSISTENCE_ADMISSION} from
  '../raft/raft-rs-durable-store-constants.js';
import {
  PROPOSAL_QUEUE_PROPOSAL_STATE,
  PROPOSAL_QUEUE_RELEASED_CODE,
} from './proposal-queue-constants.js';
import {
  PARTITION_WRITE_RELEASE_CAUSE,
  buildPartitionWriteLeadershipRefusal,
  buildPartitionWriteProposalRefusal,
  buildRejectedProposedWriteAnswer,
  buildReleasedPendingWriteAnswer,
  isWriteOutcomeUnknown,
} from './partition-write-kernel.js';
import {PARTITION_LEADERSHIP_TRANSFER_MESSAGE} from
  './partition-service-leadership-transfer.js';
import {isPartitionReserved} from './partition-participant-transaction-store.js';
import {PARTICIPANT_TRANSACTION_LOG_MSG} from
  './partition-participant-transaction-constants.js';
import {PARTITION_CDC_ADMISSION_STATE, admitCdcOwedWork, cdcDrainAdmissionClass} from
  './partition-cdc-owed-admission.js';
import {isVersionedSourceCustodyAction} from './partition-mirror-effect-retention.js';
import {SOURCE_PIN_REFUSAL} from './partition-committed-statement-outcome-constants.js';
import {PARTITION_SERVICE_OPERATION} from './partition-service-constants.js';
import {pausedWriteAnswerOf, sourceSnapshotBuildGrantIsCurrent} from './partition-participant-transaction-pause.js';
import {
  excludedMemberFenceRefusalOf,
  isLocalReplicaExcludedFenced,
} from './partition-membership-recovery-store.js';
import {turnChainValue} from '../raft/raft-rs-turn-answer.js';

const {
  PARTITION_SERVICE_DEFAULT,
  PARTITION_SERVICE_ERROR_MSG,
  PARTITION_SERVICE_LOG_MSG,
  PARTITION_WRITE_COMMIT_MODE,
  RaftRole,
  WRITE_PHASE_FIELD_APPLY_WRITE_MS,
  WRITE_PHASE_FIELD_RAFT_COMMAND_DISPATCH_MS,
  buildPartitionWriteFailureResult,
  buildPartitionWriteSideEffectPlan,
  resolvePartitionWriteCommitMode,
  runRetryableControlPlaneWrite,
} = PARTITION_SERVICE_SHARED;

// What became of a write's proposal: the port accepted it (its answer is the
// application's), the port refused it (the port's outcome as an error), or
// it was never made (the write was released before it was handed to
// consensus, and the release answered it).
const WRITE_PROPOSAL = Object.freeze({
  ACCEPTED: 'accepted',
  REFUSED: 'refused',
  NOT_MADE: 'not-made',
});
const PROPOSAL_ACCEPTED = Object.freeze({state: WRITE_PROPOSAL.ACCEPTED});
const WRITE_DEFERRAL_BUDGET_WAIT = Object.freeze({
  wait: 'PARTITION_SERVICE_DEFAULT.USER_TRANSACTION_WRITE_DEFER_BUDGET_MS',
  awaited: 'the consensus port admits the deferred proposal',
});
const PROPOSAL_NOT_MADE = Object.freeze({state: WRITE_PROPOSAL.NOT_MADE});

// The port's typed deferrals of a proposal - retryable host failures that
// left the group usable, with nothing entered into consensus - and what a
// write still deferred when its budget runs out is answered with: a user
// session holding the partition's connection, or a leadership transfer the
// leader accepted (the core drops proposals until the transfer completes,
// which releases the pending write as leadership lost, or aborts within one
// election timeout).
const WRITE_DEFERRAL_MESSAGE = Object.freeze({
  [RAFT_RS_PERSISTENCE_ADMISSION.USER_TRANSACTION_OPEN]:
    PARTITION_SERVICE_ERROR_MSG.WRITE_DEFERRED_USER_TRANSACTION_OPEN,
  [RAFT_LEADERSHIP_TRANSFER_REASON.TRANSFER_IN_PROGRESS]:
    PARTITION_LEADERSHIP_TRANSFER_MESSAGE.WRITE_DEFERRED,
});

function portDeferralOf(proposed) {
  return proposed?.outcome === RAFT_OPERATION_OUTCOME.HOST_FAILURE &&
    proposed.recoveryRequired === false &&
    Object.hasOwn(WRITE_DEFERRAL_MESSAGE, proposed.reason) ?
    proposed.reason : null;
}

// Whether a hand-off still owns the pending write registered for it (its
// registration, compared by identity). The registry is keyed by entryId, so a
// write released and registered again under the same entryId (a join under a
// later tenure, a retry after a role edge) is another registration, which an
// execution of the first never marks, proposes, releases or rejects.
function ownsPendingWrite(service, handoff) {
  return handoff.registration !== null &&
    service.pendingCommittedWriteOf(handoff.entry.entryId) === handoff.registration;
}

// The tenure fence, the one release step of every hand-over of a write - its
// proposal, a readmit, and a caller's join of its answer: a write is handed to
// consensus only under the leadership tenure it was submitted under (its
// hand-off's, the replica's leadershipTenure compared by identity). One whose
// tenure ended - a role edge, or a term renewed without one, which is a
// leadership lost and regained between two announcements - is in the state a
// leadership loss releases, and is released the same way: unproposed,
// LEADERSHIP_LOST. Only the hand-off's own registration is released, and only
// while it is not yet handed to consensus: a write handed over is inherited
// work, answered by its commit. True when it was released here.
function releasedOnEndedTenure(service, handoff) {
  const {entryId} = handoff.entry;
  if (handoff.tenure === service.leadershipTenure || !ownsPendingWrite(service, handoff) ||
      service.committedWriteProposalOf(entryId) !== PROPOSAL_QUEUE_PROPOSAL_STATE.QUEUED) {
    return false;
  }
  return service.releasePendingCommittedWrite(entryId, (pending) =>
    buildReleasedPendingWriteAnswer(pending, service.partitionId,
      {cause: PARTITION_WRITE_RELEASE_CAUSE.LEADERSHIP_LOST}));
}

const MAX_WRITE_PROPOSAL_BATCH = 64;
const MALFORMED_BATCH_TURNS_ERROR = 'raft proposeBatch returned malformed turn list';

function proposalBatchStateOf(service) {
  if (!service.pendingProposalBatch) {
    service.pendingProposalBatch = {queue: [], scheduled: false};
  }
  return service.pendingProposalBatch;
}

function admitProposalForFlush(service, handoff) {
  const {entry} = handoff;
  let admitted = ownsPendingWrite(service, handoff) &&
    !releasedOnEndedTenure(service, handoff) &&
    service.markCommittedWriteProposal(entry.entryId,
      PROPOSAL_QUEUE_PROPOSAL_STATE.PROPOSED);
  if (admitted &&
      entry.type === PARTITION_SERVICE_OPERATION.MIRROR_RETENTION_CUSTODY &&
      isVersionedSourceCustodyAction(entry.action) &&
      !sourceSnapshotBuildGrantIsCurrent(service)) {
    service.resolveCommittedWrite(entry.entryId, {success: false,
      reason: SOURCE_PIN_REFUSAL.BUILD});
    admitted = false;
  }
  return admitted;
}

function submitCoalescedProposalSlice(service, slice) {
  try {
    const turns = slice.length === 1 ?
      [service.raft.propose(slice[0].handoff.entry)] :
      service.raft.proposeBatch(slice.map((item) => item.handoff.entry));
    if (!Array.isArray(turns) || turns.length !== slice.length) {
      throw new Error(MALFORMED_BATCH_TURNS_ERROR);
    }
    const chained = turns.map((turn) => turnChainValue(turn));
    for (let i = 0; i < slice.length; i += 1) {
      Promise.resolve(chained[i]).then(
        slice[i].deferred.resolve,
        slice[i].deferred.reject,
      );
    }
  } catch (error) {
    for (const item of slice) item.deferred.reject(error);
  }
}

function admitSingleQueuedProposal(service, item, slice) {
  try {
    if (admitProposalForFlush(service, item.handoff)) {
      slice.push(item);
    } else {
      item.deferred.resolve(PROPOSAL_NOT_MADE);
    }
  } catch (error) {
    item.deferred.reject(error);
  }
}

function flushProposalBatch(service) {
  const state = service.pendingProposalBatch;
  if (!state) return;
  state.scheduled = false;
  const queued = state.queue.splice(0, state.queue.length);
  let index = 0;
  while (index < queued.length) {
    const slice = [];
    while (index < queued.length && slice.length < MAX_WRITE_PROPOSAL_BATCH) {
      admitSingleQueuedProposal(service, queued[index], slice);
      index += 1;
    }
    if (slice.length > 0) submitCoalescedProposalSlice(service, slice);
  }
}

function enqueueCoalescedProposal(service, handoff) {
  const state = proposalBatchStateOf(service);
  const deferred = Promise.withResolvers();
  state.queue.push({handoff, deferred});
  if (!state.scheduled) {
    state.scheduled = true;
    queueMicrotask(() => flushProposalBatch(service));
  }
  return deferred.promise;
}

// One proposal of a write to consensus: the first, every one after a port
// deferral and the readmit of a parked write all come here. Concurrent writes
// arriving in the same microtask turn naturally coalesce into one proposeBatch
// call (zero millisecond timer); the tenure fence runs in the same synchronous
// flush step as the proposal, so a write whose registration this hand-off no
// longer owns (released, answered, or registered again) is never handed over.
// A typed deferral of the port leaves the write queued, as the retryable result
// the canonical retry owner re-runs.
async function proposeUnlessDeferred(service, handoff) {
  const {entry} = handoff;
  if (!ownsPendingWrite(service, handoff) || releasedOnEndedTenure(service, handoff)) {
    return PROPOSAL_NOT_MADE;
  }
  const proposed = await enqueueCoalescedProposal(service, handoff);
  const admission = proposed === PROPOSAL_NOT_MADE ? null : portDeferralOf(proposed);
  if (admission === null) {
    return proposed;
  }
  if (ownsPendingWrite(service, handoff)) {
    service.markCommittedWriteProposal(entry.entryId,
      PROPOSAL_QUEUE_PROPOSAL_STATE.QUEUED);
  }
  return {success: false, deferRetry: true, admission};
}

function deferredByPort(result) {
  return result?.deferRetry === true &&
    Object.hasOwn(WRITE_DEFERRAL_MESSAGE, result.admission);
}

// One proposal, proposed again on the replica's own clock while the port
// defers it, within the deferral budget.
function proposeWithinDeferralBudget(service, handoff) {
  return runRetryableControlPlaneWrite(
    () => proposeUnlessDeferred(service, handoff), {
      timeoutMs:
        PARTITION_SERVICE_DEFAULT.USER_TRANSACTION_WRITE_DEFER_BUDGET_MS,
      baseDelayMs:
        PARTITION_SERVICE_DEFAULT.USER_TRANSACTION_WRITE_RETRY_INTERVAL_MS,
      maxDelayMs:
        PARTITION_SERVICE_DEFAULT.USER_TRANSACTION_WRITE_RETRY_MAX_DELAY_MS,
      now: () => service.timeSource.now(),
      sleep: (delayMs) => new Promise(
        (resolve) => service.timeSource.setTimeout(resolve, delayMs)),
      logger: service.logger,
      spentWait: WRITE_DEFERRAL_BUDGET_WAIT,
      scope: {partitionId: service.partitionId, entryId: handoff.entry.entryId},
    });
}

// A write still deferred when its budget runs out is not a failure of the
// write: the pending commit is released and the router retries it later. A
// parked write's re-admission keeps the answer on its hand-off, set before
// the release, so the waiting execution answers it.
function portWriteDeferral(service, entryId, admission, handoff) {
  const deferral = new Error(WRITE_DEFERRAL_MESSAGE[admission]);
  const answer = {
    ...buildPartitionWriteFailureResult(deferral, service.partitionId),
    deferRetry: true,
  };
  handoff.answer = answer;
  if (ownsPendingWrite(service, handoff)) {
    service.rejectCommittedWrite(entryId, deferral);
  }
  return answer;
}

// --- reserved writers (TX1 design 7, decision X) ---

// Per partition service, by entryId: every write this replica is executing
// (its hand-off: {entry, proposal, answer, tenure}), and those parked unproposed
// while a prepared participant transaction reserves the partition. A parked
// write stays pending in the proposal queue under its own commit deadline,
// so it is bounded by the queue's capacity and released like any pending
// write (its deadline, leadership loss, shutdown).
const WRITE_HANDOFFS = new WeakMap();
const PARKED_WRITES = new WeakMap();

function perService(registry, service) {
  let entries = registry.get(service);
  if (entries === undefined) {
    entries = new Map();
    registry.set(service, entries);
  }
  return entries;
}

function forgetWriteHandoff(service, entryId, handoff) {
  if (WRITE_HANDOFFS.get(service)?.get(entryId) === handoff) {
    WRITE_HANDOFFS.get(service).delete(entryId);
  }
  if (PARKED_WRITES.get(service)?.get(entryId) === handoff) {
    PARKED_WRITES.get(service).delete(entryId);
  }
}

/**
 * The join of a pending write's answer is a hand-over of that write: before
 * a caller joins the write pending under entryId, the tenure fence releases
 * it when it was registered under a tenure that has ended and is not yet
 * handed to consensus, so the caller registers its own write under the
 * current tenure and never inherits that release. A write handed to
 * consensus is inherited work, joined as before.
 * @param {Object} service - The partition.
 * @param {string} entryId - The entryId a caller would join.
 * @return {boolean} Whether the pending write was released.
 */
function releaseJoinedWriteOfEndedTenure(service, entryId) {
  const handoff = WRITE_HANDOFFS.get(service)?.get(entryId);
  return handoff !== undefined && releasedOnEndedTenure(service, handoff);
}

// The cause of an unknown outcome stays with the write kernel's answer (no
// hop carries it): the leader logs it with the entry here, where it answers,
// at warn - a failure path, emitted at the default level, so the cause (the
// environmental code and the host's SQLite text among them) is observable.
function withLoggedUnknownCause(service, answer) {
  if (isWriteOutcomeUnknown(answer)) {
    service.logger.warn(PARTITION_SERVICE_LOG_MSG.WRITE_OUTCOME_UNKNOWN_CAUSE, {
      partitionId: service.partitionId,
      entryId: answer.entryId,
      cause: answer.cause,
    });
  }
  return answer;
}

// The answer of a write whose pending answer was rejected (the only failures
// that reach it; the side effects of a committed write never do): a
// proposal the port refused is answered with the port's typed outcome; a
// write the release answered carries the release's typed answer (its
// proposal state); any other rejection - its own committed apply failed
// environmentally, or its committed command was not recognised - leaves an
// entry that may be in the log, answered by the write kernel as an unknown
// outcome.
function unansweredWriteResult(service, proposal, error, entryId) {
  if (proposal.state === WRITE_PROPOSAL.REFUSED) {
    return withLoggedUnknownCause(service, buildPartitionWriteProposalRefusal(
      proposal.error, error, {partitionId: service.partitionId, entryId}));
  }
  if (error?.code === PROPOSAL_QUEUE_RELEASED_CODE) {
    return {...error.answer, partitionId: service.partitionId};
  }
  return withLoggedUnknownCause(service, buildRejectedProposedWriteAnswer(
    error, {partitionId: service.partitionId, entryId}));
}

// The side effects of a committed write (its split or merge mirror delta,
// its size update and split evaluation) run after its commit and are not its
// answer: a failure of one is logged with the entry for its owner, and the
// write is answered as the committed write it is (a re-delivery under its
// entryId is answered from its outcome row).
async function applyCommittedWriteSideEffects(service, entry,
  acknowledgedResult) {
  const sideEffectPlan = buildPartitionWriteSideEffectPlan(
    entry,
    acknowledgedResult,
  );
  try {
    await service.applyWriteSideEffectPlan({
      entry,
      result: acknowledgedResult,
      sideEffectPlan: {
        ...sideEffectPlan,
        emitCdcEntry: null,
      },
      commitPromise: null,
    });
  } catch (sideEffectError) {
    service.logger.warn(
      PARTITION_SERVICE_LOG_MSG.COMMITTED_WRITE_SIDE_EFFECT_FAILED, {
        partitionId: service.partitionId,
        entryId: entry.entryId,
        error: sideEffectError?.message || String(sideEffectError),
      });
  }
}

/**
 * Hand a write to consensus within the port's deferral budget. Records on
 * the hand-off what became of its proposal (refused by the port, or never
 * made because the write was already released); answers the write itself
 * when the port kept deferring it.
 * @param {Object} service - The partition.
 * @param {Object} handoff - {entry, proposal, answer}.
 * @return {Promise<Object|null>} The deferral answer, or null.
 */
async function handOffToConsensus(service, handoff) {
  const {entry} = handoff;
  try {
    const proposed = await proposeWithinDeferralBudget(service, handoff);
    if (proposed === PROPOSAL_NOT_MADE) {
      handoff.proposal = PROPOSAL_NOT_MADE;
    } else if (deferredByPort(proposed)) {
      return portWriteDeferral(service, entry.entryId, proposed.admission, handoff);
    } else {
      assertRaftOperationSucceeded(proposed);
    }
  } catch (error) {
    handoff.proposal = Object.freeze({state: WRITE_PROPOSAL.REFUSED, error});
    if (ownsPendingWrite(service, handoff)) {
      service.rejectCommittedWrite(entry.entryId, error);
    }
    service.logger.debug(PARTITION_SERVICE_ERROR_MSG.RAFT_COMMAND_FAILED, {
      partitionId: service.partitionId,
      error: error.message,
    });
  }
  return null;
}

// Park a write unproposed until the reservation's decision applies.
function parkReservedWrite(service, handoff) {
  perService(PARKED_WRITES, service).set(handoff.entry.entryId, handoff);
  service.logger.debug(PARTICIPANT_TRANSACTION_LOG_MSG.WRITE_PARKED, {
    partitionId: service.partitionId, entryId: handoff.entry.entryId});
}

/**
 * Re-admit every write parked while the partition was reserved (the
 * decision's post-commit effect, design 7): each is handed to consensus
 * through the same proposal path; a write already released (its deadline,
 * leadership loss) is never proposed (the proposal queue refuses to mark
 * it), and one parked under a tenure that has ended is released there (the
 * tenure fence). Their answers stay with their waiting executions.
 * @param {Object} service - The partition.
 * @return {number} How many parked writes were re-admitted.
 */
function readmitReservedWrites(service) {
  const parked = PARKED_WRITES.get(service);
  if (parked === undefined || parked.size === 0) {
    return 0;
  }
  const handoffs = [...parked.values()];
  parked.clear();
  for (const handoff of handoffs) {
    void handOffToConsensus(service, handoff);
  }
  return handoffs.length;
}

/**
 * Park again a write this replica proposed that met a reservation when it
 * applied (consumed without effect, its entry key unsettled): it stays
 * pending under the same entryId and is re-proposed by the decision's
 * re-admission. False when this replica executes no such write (the proposer
 * is elsewhere, or its write was already answered or released).
 * @param {Object} service - The partition.
 * @param {string} entryId - The reserved write's entryId.
 * @return {boolean} Whether it was parked again.
 */
function reparkReservedWrite(service, entryId) {
  const handoff = WRITE_HANDOFFS.get(service)?.get(entryId);
  if (handoff === undefined || !service.markCommittedWriteProposal(entryId,
    PROPOSAL_QUEUE_PROPOSAL_STATE.QUEUED)) {
    return false;
  }
  parkReservedWrite(service, handoff);
  return true;
}

async function executePartitionRaftWriteCommit(service, options) {
  // The tenure the write is submitted under, taken in the step that
  // registers it: every hand-over of it is fenced on it. Its registration
  // (the pending write it owns) is recorded once the registry took it.
  const handoff = {entry: options.entry, proposal: PROPOSAL_ACCEPTED,
    answer: null, tenure: service.leadershipTenure, registration: null};
  perService(WRITE_HANDOFFS, service).set(options.entry.entryId, handoff);
  try {
    return await executeHandedOffWriteCommit(service, options, handoff);
  } finally {
    forgetWriteHandoff(service, options.entry.entryId, handoff);
  }
}

async function executeHandedOffWriteCommit(service, options, handoff) {
  const {
    entry,
    phaseTimings,
    applyStartMs,
  } = options;
  let commitPromise;
  try {
    // Registered before the proposal: a lone leader commits and applies its
    // own proposal inside propose(), and the application resolves this
    // pending write with the committed entry's index and witness. A proposal
    // queue at capacity refuses it (backpressure) before anything is
    // proposed.
    const waitOptions = {
      admissionClass: cdcDrainAdmissionClass(service, entry),
    };
    if (Number.isFinite(options?.timeoutMs) && options.timeoutMs > 0) {
      waitOptions.timeoutMs = Math.floor(options.timeoutMs);
    }
    commitPromise = service.waitForCommittedWrite(entry.entryId, waitOptions);
    handoff.registration = service.pendingCommittedWriteOf(entry.entryId);
  } catch (error) {
    service.recordWritePhaseDuration(
      phaseTimings,
      WRITE_PHASE_FIELD_APPLY_WRITE_MS,
      applyStartMs,
    );
    return buildPartitionWriteProposalRefusal(error, null,
      {partitionId: service.partitionId, entryId: entry.entryId});
  }
  commitPromise.catch(() => {});
  const raftCommandDispatchStartMs = service.timeSource.now();
  // A proposal the port refused is answered by the port's outcome, as the
  // write kernel types it (a host failure or a core failure while proposing
  // is an unknown outcome; a core refusal was not proposed): when the
  // pending write was released without an answer (a group that failed inside
  // the proposal announces that it no longer leads, which releases it
  // first), the answer names the port's outcome; an answer the application
  // gave stands. A write parked while the partition is reserved is handed
  // over by the decision's re-admission instead, or released unproposed.
  if (options.park === true) {
    parkReservedWrite(service, handoff);
  } else {
    const deferral = await handOffToConsensus(service, handoff);
    if (deferral !== null) {
      service.recordWritePhaseDuration(
        phaseTimings,
        WRITE_PHASE_FIELD_APPLY_WRITE_MS,
        applyStartMs,
      );
      return deferral;
    }
  }
  service.recordWritePhaseDuration(
    phaseTimings,
    WRITE_PHASE_FIELD_RAFT_COMMAND_DISPATCH_MS,
    raftCommandDispatchStartMs,
  );
  let result;
  try {
    result = await commitPromise;
  } catch (error) {
    service.recordWritePhaseDuration(
      phaseTimings,
      WRITE_PHASE_FIELD_APPLY_WRITE_MS,
      applyStartMs,
    );
    return handoff.answer ??
      unansweredWriteResult(service, handoff.proposal, error, entry.entryId);
  }
  // A committed statement that failed is the write's outcome: reported as
  // the failure it is, with no replay marker and no write side effects.
  if (result?.success !== true) {
    service.recordWritePhaseDuration(
      phaseTimings,
      WRITE_PHASE_FIELD_APPLY_WRITE_MS,
      applyStartMs,
    );
    return result;
  }
  const acknowledgedResult = {
    ...result,
    acceptingNodeId: service.nodeId,
    acknowledgedAtMs: service.timeSource.now(),
  };
  await applyCommittedWriteSideEffects(service, entry, acknowledgedResult);
  service.recordWritePhaseDuration(
    phaseTimings,
    WRITE_PHASE_FIELD_APPLY_WRITE_MS,
    applyStartMs,
  );
  return acknowledgedResult;
}

/**
 * The write kernel's leadership refusal of a proposal on this replica, or
 * null when it may propose: only the consensus leader proposes, and a group
 * held by its host failure proposes nothing. The status read may run a
 * consensus turn (drain inbound, apply, announce): a leadership tenure that
 * ended inside it ended under the caller, who decided under the tenure before
 * it, so the caller is refused as not leading (the tenure fence, for the read
 * that precedes a write's registration).
 * @param {Object} service - The partition.
 * @return {Object|null} The typed refusal (nothing proposed), or null.
 */
function partitionWriteLeadershipRefusalOf(service) {
  if (isLocalReplicaExcludedFenced(service)) {
    return excludedMemberFenceRefusalOf(service);
  }
  const tenure = service.leadershipTenure;
  const consensusStatus = service.raft.readStatus();
  const commitMode = resolvePartitionWriteCommitMode({
    replicaIds: service.replicaIds,
    raftState: consensusStatus.role,
    raftLeaderState: RaftRole.LEADER,
    hasKnownRemoteLeader: service.hasKnownRemoteLeaderWitness(),
  });
  return commitMode === PARTITION_WRITE_COMMIT_MODE.REJECTED ||
    service.leadershipTenure !== tenure ?
    buildPartitionWriteLeadershipRefusal(consensusStatus, service.partitionId) :
    null;
}

/**
 * Commit an admitted write on the leader's request path (applyWrite, after
 * its settled-answer check): while the participant transaction cutover pauses
 * new mutation admission on this partition the write is refused, typed and
 * retryable, nothing proposed (TX1 design 0.0.15); while a prepared
 * participant transaction reserves the partition the write is parked
 * unproposed under its own commit deadline and re-admitted by the decision's
 * apply (design 7, decision X); otherwise a write this replica may not
 * propose is refused, typed, and any other is proposed once through the port.
 * @param {Object} service - The partition.
 * @param {Object} options - {entry, phaseTimings, applyStartMs}.
 * @return {Promise<Object>} The write's answer.
 */
function startAdmittedPartitionWrite(service, options) {
  const paused = pausedWriteAnswerOf(service);
  if (paused !== null) {
    service.recordWritePhaseDuration(options.phaseTimings,
      WRITE_PHASE_FIELD_APPLY_WRITE_MS, options.applyStartMs);
    return paused;
  }
  if (isPartitionReserved(service.db)) {
    return startPartitionRaftWriteCommit(service, {...options, park: true});
  }
  const refusal = partitionWriteLeadershipRefusalOf(service);
  if (refusal === null) {
    return startPartitionRaftWriteCommit(service, options);
  }
  service.recordWritePhaseDuration(options.phaseTimings,
    WRITE_PHASE_FIELD_APPLY_WRITE_MS, options.applyStartMs);
  return refusal;
}

function startPartitionRaftWriteCommit(service, options) {
  const cdcAdmission = admitCdcOwedWork(service, options.entry);
  if (cdcAdmission.state === PARTITION_CDC_ADMISSION_STATE.REFUSED) {
    return Promise.resolve(cdcAdmission.answer);
  }
  const {
    promise: outcomePromise,
    resolve: resolveOutcome,
    reject: rejectOutcome,
  } = Promise.withResolvers();
  if (options.commandDigest !== undefined) {
    trackPendingOwnerCommand(service, options, outcomePromise);
  }
  service.setPendingCommittedWriteOutcome(
    options.entry.entryId,
    outcomePromise,
  );
  executePartitionRaftWriteCommit(service, options).then(
    resolveOutcome,
    rejectOutcome,
  );
  return outcomePromise;
}

export {
  partitionWriteLeadershipRefusalOf,
  readmitReservedWrites,
  releaseJoinedWriteOfEndedTenure,
  reparkReservedWrite,
  startAdmittedPartitionWrite,
  startPartitionRaftWriteCommit,
};
