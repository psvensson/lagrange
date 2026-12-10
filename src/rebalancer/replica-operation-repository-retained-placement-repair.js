import {assignRetainedRepairReadRetryMethods} from './replica-operation-retained-repair-read-retry.js';
import {assignRetainedRepairIngressMethods} from './replica-operation-retained-repair-ingress.js';
import {assignRetainedRepairWakeMethods} from './replica-operation-retained-repair-wake.js';
import {RETAINED_REPAIR_DECISION as DECISION, RETAINED_REPAIR_MODE as MODE, PROPOSING_MODES,
  RETAINED_REPAIR_ORIGIN as ORIGIN, RETAINED_REPAIR_BINDING as BINDING,
  RETAINED_REPAIR_CUSTODY as CUSTODY, RETAINED_REPAIR_ENTRY as ENTRY,
  RETAINED_REPAIR_NATIVE as NATIVE, RETAINED_REPAIR_NATIVE_FENCE as FENCE,
  RETAINED_REPAIR_NATIVE_ANSWER as NATIVE_ANSWER, RETAINED_REPAIR_DECISION_RUN as RUN,
  RETAINED_REPAIR_WAITING as WAITING, SELF_CUSTODY, NATIVE_IDLE, IDLE_DECISION, pinnedEntry,
  settledEntry, RETAINED_REPAIR_CALLER as CALLER, RETAINED_REPAIR_RETIREMENT as RETIREMENT,
  CONFIRMED_VERDICT, unconfirmedVerdict,
  entryBody, retainedRepairRecord, materializeRepairContention} from './replica-operation-retained-repair-record.js';
import {RETAINED_REPAIR_DISCLAIM, matchesRetainedRepairObservation} from
  './replica-operation-retained-repair-reply.js';
import {REPAIR_AUTHORITY, REPAIR_AUTHORITY_REFUSAL, REPAIR_READ_SCOPE, REPAIR_READ_SERVICE,
  TRANSIENT_AUTHORITY_REFUSALS, readRetainedRepairAuthority} from
  './replica-operation-retained-repair-authority.js';
import {retainedPlacementContentionDecision, retainedPlacementEntityDecision} from
  '../partition/partition-placement-retained-repair.js';
import {ENTITY_ADMISSION_STATE} from '../partition/partition-placement-admission-decision.js';
import {REPAIR_OBSERVATION as OBSERVATION, observationAllowsRetry, takeRepairObservations} from
  './replica-operation-retained-repair-observation.js';
import {PARTITION_WRITE_LEADERSHIP_REFUSAL} from '../partition/partition-service-constants.js';
import {REPAIR_ANSWER_STATE, REPAIR_REFUSAL_CLEARING as CLEARING, isCommittedRepairAnswer,
  custodyMatches, readRetainedRepairRefusal} from './replica-operation-retained-repair-answer.js';
import {REPAIR_PREPARATION_STATE as PREPARATION, PLACEMENT_ADMISSION_ERROR} from
  '../partition/partition-placement-admission-constants.js';
import {v4 as uuidv4} from 'uuid';
import {isDeepStrictEqual} from 'node:util';
import {PLACEMENT_CLEARING_TRIGGER, PLACEMENT_TRIGGER, PLACEMENT_OUTCOME} from './replica-placement-owner-constants.js';
import {
  copyOperationOutcomeData,
  isValidNonTerminalMonotonicForwardOperation,
} from './replica-operation-update-outcome.js';

const REPAIR_LOG = Object.freeze({ANSWER_UNAVAILABLE: 'Retained placement repair answer unavailable',
  DEFINITELY_REFUSED: 'Retained placement repair entry definitely refused'});
// Owed revalidation waits: the send found no route (next route publication,
// no timer), or the native outcome is unknown (the continuation re-presents).
const RETAINED_REPAIR_WAIT = Object.freeze({ROUTE_UNAVAILABLE: 'route_unavailable',
  OUTCOME_UNKNOWN: PARTITION_WRITE_LEADERSHIP_REFUSAL.OUTCOME_UNKNOWN});
// Each owed reason names its owner: the bounded continuation, the next route
// publication, or (any other typed refusal) a change of the row or binding.
const CONTINUATION_REASONS = new Set([...TRANSIENT_AUTHORITY_REFUSALS, RETAINED_REPAIR_DISCLAIM,
  RETAINED_REPAIR_WAIT.OUTCOME_UNKNOWN, PLACEMENT_ADMISSION_ERROR.OWNER_UNAVAILABLE]);
const ROUTE_REASONS = new Set([RETAINED_REPAIR_WAIT.ROUTE_UNAVAILABLE,
  REPAIR_AUTHORITY_REFUSAL.UNQUALIFIED_BINDING]);
const UNFENCED = Object.freeze({state: FENCE.UNFENCED});

// One immutable process-retained envelope per operation; no durable reconstruction
// promise. Owned commits/CDC and the record's bounded continuation trigger
// revalidation, never substitute admission authority. Every write reaches native apply.
// reportRetainedRepairVerdict: the composition's consumer of the verdict a
// record that refused a caller retires with (retireRetainedRepair).
const RETAINED_REPAIR_PORTS = Object.freeze(['repairRetainedPlacement',
  'resolveRetainedPlacementRepairRoute', 'prepareRetainedPlacementRepair',
  'reportRetainedRepairVerdict']);
const RETAINED_REPAIR_PORT_REFUSAL = 'retained_placement_repair_port_missing';

function createRetainedPlacementRepairPorts(options) {
  const ports = {};
  for (const name of RETAINED_REPAIR_PORTS) {
    if (!(options[name] instanceof Function)) {
      const error = new TypeError(`Retained placement repair owner requires port ${name}`);
      error.code = RETAINED_REPAIR_PORT_REFUSAL;
      throw error;
    }
    ports[name] = options[name];
  }
  return ports;
}

function assignRetainedPlacementRepairMethods(Repository) {
  Object.assign(Repository.prototype, {
    async ensureRetainedOperationRow(operation) {
      return this.repairRetainedOperation(operation, {
        allowMonotonicForwardProgress: true,
      });
    },

    resolveOrCreateRetainedRepairAttempt(operation) {
      let attempt = this.retainedPlacementRepairs.get(operation.operationId);
      const canResetUnpinnedIdleAttempt = attempt &&
        !isDeepStrictEqual(attempt.operation, operation) &&
        attempt.decision.state === RUN.IDLE &&
        attempt.awaitingCallers === 0 &&
        attempt.entry.state !== ENTRY.PINNED &&
        attempt.custody.state !== CUSTODY.DELEGATED &&
        attempt.operation?.createdAt === operation?.createdAt;
      if (canResetUnpinnedIdleAttempt) {
        this.cancelRetainedRepairContinuation(attempt);
        attempt = null;
        this.retainedPlacementRepairs.delete(operation.operationId);
      }
      if (!attempt) {
        attempt = retainedRepairRecord(operation, ORIGIN.CALLER);
        this.retainedPlacementRepairs.set(operation.operationId, attempt);
      }
      return attempt;
    },

    // A caller arrival. It inherits a decision in flight only when that
    // decision may propose (an overlapping turn); otherwise one fresh decision.
    async repairRetainedOperation(operation, options = {}) {
      if (this.isShuttingDownRequested()) return false;
      const allowMonotonicForwardProgress =
        options.allowMonotonicForwardProgress === true;
      const attempt = this.resolveOrCreateRetainedRepairAttempt(operation);
      if (!isDeepStrictEqual(attempt.operation, operation)) return false;
      attempt.origin = ORIGIN.CALLER;
      attempt.awaitingCallers += 1;
      let answer;
      try {
        answer = await this.answerRetainedRepairCaller(attempt, operation, options);
      } finally {
        attempt.awaitingCallers -= 1;
      }
      const callerAcceptedForward = !answer &&
        allowMonotonicForwardProgress &&
        Boolean(attempt.confirmedForwardOperation);
      const callerAnswer = answer || callerAcceptedForward;
      if (callerAcceptedForward) {
        Object.assign(
          operation,
          copyOperationOutcomeData(attempt.confirmedForwardOperation),
        );
      }
      this.settleRetainedRepairCallerAnswer(
        attempt,
        callerAnswer,
        allowMonotonicForwardProgress,
      );
      return callerAnswer;
    },

    shouldEmitSettledCallerVerdict(attempt, answer) {
      if (attempt.awaitingCallers !== 0) {
        return false;
      }
      if (!answer) {
        return true;
      }
      return Boolean(attempt.confirmedForwardOperation) &&
        attempt.callerAnswer === CALLER.WITHHELD &&
        attempt.withheldAllowsMonotonicForward === false;
    },

    settleRetainedRepairCallerAnswer(
      attempt,
      answer,
      allowMonotonicForwardProgress = false,
    ) {
      if (this.retainedRepairAttemptIsCurrent(attempt)) {
        attempt.callerAnswer = answer ? CALLER.NONE : CALLER.WITHHELD;
        if (!answer) {
          attempt.withheldAllowsMonotonicForward =
            attempt.withheldAllowsMonotonicForward !== false &&
            allowMonotonicForwardProgress;
        }
        return;
      }
      if (this.isShuttingDownRequested() || !attempt.verdict) {
        return;
      }
      if (!answer) {
        attempt.callerAnswer = CALLER.WITHHELD;
      }
      if (this.shouldEmitSettledCallerVerdict(attempt, answer)) {
        const {operationId, createdAt} = attempt.operation;
        this.reportRetainedRepairVerdict({operationId, createdAt, verdict: attempt.verdict});
      }
    },

    async answerRetainedRepairCaller(attempt, operation, options = {}) {
      if (attempt.decision.state === RUN.RUNNING) {
        const running = attempt.decision;
        const joined = await running.promise;
        if (PROPOSING_MODES.has(running.mode) || !this.retainedRepairAttemptIsCurrent(attempt)) {
          return joined;
        }
        return this.repairRetainedOperation(operation, options);
      }
      return this.runRetainedRepairDecision(attempt,
        OBSERVATION.CLEARING | takeRepairObservations(attempt));
    },

    runRetainedRepairDecision(attempt, kinds) {
      const mode = this.retainedRepairObservationMode(attempt, kinds);
      const waiting = this.beginRetainedRepairDecision(attempt);
      const promise = Promise.resolve().then(() => this.decideRetainedRepair(attempt, kinds, mode))
        .finally(() => {
          if (attempt.decision.promise !== promise) return;
          attempt.decision = IDLE_DECISION;
          this.endRetainedRepairDecision(attempt, waiting);
          this.releaseEndedRetainedTenure(attempt);
        });
      attempt.decision = {state: RUN.RUNNING, mode, promise};
      return promise;
    },

    retainedRepairObservationMode(attempt, kinds) {
      if ((kinds & OBSERVATION.ROUTE) !== 0) return MODE.HANDOFF;
      if ((kinds & OBSERVATION.CONTENTION) !== 0) return MODE.REFRESH;
      if (observationAllowsRetry(kinds)) {
        return attempt.custody.state === CUSTODY.DELEGATED ? MODE.JOIN : MODE.RETRY;
      }
      return (kinds & OBSERVATION.ENTRY) !== 0 ? MODE.RESOLVE : MODE.CONFIRM;
    },

    decideRetainedRepair(attempt, kinds, mode) {
      if (!this.retainedRepairAttemptIsCurrent(attempt)) return false;
      switch (mode) {
      case MODE.CONFIRM:
        return this.confirmRetainedRepair(attempt, kinds, REPAIR_READ_SCOPE.SUBJECT);
      case MODE.REFRESH:
        return this.confirmRetainedRepair(attempt, kinds, REPAIR_READ_SCOPE.CENSUS);
      case MODE.RESOLVE:
        return this.resolveCommittedPinnedEntry(attempt);
      case MODE.JOIN:
        return this.joinRetainedRepairDecision(attempt, kinds);
      default:
        return this.retryRetainedRepairDecision(attempt, kinds, mode);
      }
    },

    // The binding changes only here, inside the serialized decision, from the
    // current canonical route. Custody holds while the binding it was attested
    // under is current: a route change or a published incarnation change of
    // the bound endpoint (both part of the binding) ends it, as a disclaim
    // does; a publication that leaves the binding as it was does not.
    bindRetainedRepairDecision(attempt) {
      const binding = this.resolveRetainedPlacementRepairRoute();
      if (attempt.custody.state === CUSTODY.DELEGATED &&
          !isDeepStrictEqual(attempt.custody.binding, binding)) {
        attempt.custody = SELF_CUSTODY;
      }
      const changed = !isDeepStrictEqual(attempt.binding, binding);
      attempt.binding = binding;
      return {binding, changed};
    },

    // A pure publication hint that leaves the binding as it was decides
    // nothing; an owed revalidation always reaches a read.
    async retryRetainedRepairDecision(attempt, kinds, mode) {
      const {binding, changed} = this.bindRetainedRepairDecision(attempt);
      if (mode === MODE.HANDOFF && !changed && kinds === OBSERVATION.ROUTE &&
          attempt.owed === OBSERVATION.NONE) return false;
      if (binding.state === BINDING.UNAVAILABLE) {
        return this.confirmUnboundRetainedRepair(attempt, kinds, binding);
      }
      // The node that would propose evaluates contention first; a remote
      // sender presents the exact entry and its receiver evaluates it.
      const scope = mode === MODE.HANDOFF && binding.state === BINDING.REMOTE ?
        REPAIR_READ_SCOPE.SUBJECT : REPAIR_READ_SCOPE.CURRENT;
      const decision = await this.readRetainedRepairDecision(attempt, scope, binding);
      if (decision.state === DECISION.UNAVAILABLE) {
        return this.oweRetainedRepair(attempt, kinds, decision.reason);
      }
      this.satisfyRetainedRepairRevalidation(attempt);
      if (decision.state !== DECISION.ABSENT) {
        return this.settleRetainedRepairDecision(attempt, decision);
      }
      return this.resolveObservedRetainedRepair(attempt, decision.term, binding);
    },

    // A delegated sender re-presents its exact entry to the current binding.
    // After a committed refusal of that entry it reads the census once: ABSENT
    // proposes a successor, so a join never ends on ABSENT with nothing owed.
    // The node that would propose evaluates contention first: a join whose
    // binding is now the local ledger leader decides as a retry.
    async joinRetainedRepairDecision(attempt, kinds) {
      const {binding} = this.bindRetainedRepairDecision(attempt);
      if (binding.state === BINDING.UNAVAILABLE) {
        return this.confirmUnboundRetainedRepair(attempt, kinds, binding);
      }
      if (binding.state === BINDING.LOCAL) {
        return this.retryRetainedRepairDecision(attempt, kinds, MODE.RETRY);
      }
      const satisfied = await this.submitRetainedPlacementRepairAttempt(attempt, UNFENCED, binding);
      if (satisfied || !this.retainedRepairAttemptIsCurrent(attempt)) return satisfied;
      if (attempt.lastAnswer?.committed !== true || attempt.entry.state === ENTRY.PINNED) {
        return false;
      }
      const current = await this.readRetainedRepairDecision(attempt, REPAIR_READ_SCOPE.CENSUS,
        binding);
      if (current.state === DECISION.UNAVAILABLE) {
        return this.oweRetainedRepair(attempt, kinds | OBSERVATION.CONTENTION, current.reason);
      }
      if (current.state !== DECISION.ABSENT) {
        return this.settleRetainedRepairDecision(attempt, current);
      }
      return this.submitRetainedRepairAtTerm(attempt, current.term, binding);
    },

    // Without a binding nothing can be presented, but a qualified read still
    // settles a present row (EXACT or CHANGED). Every other read outcome keeps
    // its own name and owner (an absence is UNQUALIFIED_BINDING, owed to the
    // route; a failed read, to the continuation; an invalid row, to a row
    // change); the route is owed in every case.
    async confirmUnboundRetainedRepair(attempt, kinds, binding) {
      const decision = await this.readRetainedRepairDecision(attempt, REPAIR_READ_SCOPE.SUBJECT,
        binding);
      if (decision.state === DECISION.UNAVAILABLE) {
        return this.oweRetainedRepair(attempt, kinds | OBSERVATION.ROUTE, decision.reason);
      }
      this.satisfyRetainedRepairRevalidation(attempt);
      return this.settleRetainedRepairDecision(attempt, decision);
    },

    async confirmRetainedRepair(attempt, kinds, scope) {
      const {binding} = this.bindRetainedRepairDecision(attempt);
      const decision = await this.readRetainedRepairDecision(attempt, scope, binding);
      if (decision.state === DECISION.UNAVAILABLE) {
        return this.oweRetainedRepair(attempt, kinds, decision.reason);
      }
      this.satisfyRetainedRepairRevalidation(attempt);
      if (decision.state === DECISION.ABSENT && scope === REPAIR_READ_SCOPE.CENSUS) {
        return this.resolveObservedRetainedRepair(attempt, decision.term, binding);
      }
      return this.settleRetainedRepairDecision(attempt, decision);
    },

    // The ledger committed the pinned entry: present that exact entry
    // again, and native replay answers its committed result with no proposal.
    async resolveCommittedPinnedEntry(attempt) {
      if (attempt.entry.state !== ENTRY.PINNED) return false;
      const {binding} = this.bindRetainedRepairDecision(attempt);
      if (binding.state === BINDING.UNAVAILABLE) {
        return this.confirmUnboundRetainedRepair(attempt, OBSERVATION.OWN_ROW, binding);
      }
      return this.submitRetainedPlacementRepairAttempt(attempt, UNFENCED, binding);
    },

    async resolveObservedRetainedRepair(attempt, term, binding) {
      const resolvingPinned = attempt.entry.state === ENTRY.PINNED;
      const satisfied = await this.submitRetainedRepairAtTerm(attempt, term, binding);
      if (satisfied || !this.retainedRepairAttemptIsCurrent(attempt)) return satisfied;
      if (!resolvingPinned || attempt.entry.state === ENTRY.PINNED) return false;
      // The owned observation survives resolution of the original unknown turn.
      // Its old refusal never authorizes a successor: read current contention once.
      const current = await this.readRetainedRepairDecision(attempt, REPAIR_READ_SCOPE.CENSUS,
        binding);
      if (current.state === DECISION.UNAVAILABLE) {
        return this.oweRetainedRepair(attempt, OBSERVATION.CLEARING, current.reason);
      }
      if (current.state !== DECISION.ABSENT) {
        return this.settleRetainedRepairDecision(attempt, current);
      }
      return this.submitRetainedRepairAtTerm(attempt, current.term, binding);
    },

    submitRetainedRepairAtTerm(attempt, term, binding) {
      return this.submitRetainedPlacementRepairAttempt(attempt,
        {state: FENCE.TERM, term}, binding);
    },

    retainedRepairAttemptIsCurrent(attempt) {
      return !this.isShuttingDownRequested() &&
        this.retainedPlacementRepairs.get(attempt.operation.operationId) === attempt;
    },

    // Retirement cancels the record's continuation and drops its backoff. A
    // record whose last caller it refused, with no caller awaiting it now,
    // reports the verdict it retires with, once (the only emission point).
    retireRetainedRepair(attempt, verdict) {
      this.cancelRetainedRepairContinuation(attempt);
      const {operationId, createdAt} = attempt.operation;
      if (this.retainedPlacementRepairs.get(operationId) !== attempt) return;
      this.retainedPlacementRepairs.delete(operationId);
      attempt.verdict = verdict;
      if (attempt.callerAnswer === CALLER.WITHHELD && attempt.awaitingCallers === 0) {
        this.reportRetainedRepairVerdict({operationId, createdAt, verdict});
      }
    },

    // A failed read or an unavailable dependency: the kinds this decision was
    // asked to revalidate stay owed, and the record names what it now waits
    // for (the decision's end arms or closes the continuation accordingly).
    // The blocker and its clearing trigger stay what the committed refusal
    // said; a failed read never rewrites them.
    oweRetainedRepair(attempt, kinds, reason) {
      if (!this.retainedRepairAttemptIsCurrent(attempt)) return false;
      attempt.owed |= kinds;
      attempt.lastDecision = {state: DECISION.UNAVAILABLE, reason};
      if (CONTINUATION_REASONS.has(reason)) {
        attempt.waiting = {state: WAITING.CONTINUATION, reason};
      } else if (ROUTE_REASONS.has(reason)) {
        attempt.owed |= OBSERVATION.ROUTE;
        attempt.waiting = {state: WAITING.ROUTE_PUBLICATION, reason};
      } else {
        attempt.waiting = {state: WAITING.ROW_CHANGE, reason};
      }
      return false;
    },

    async prepareRetainedRepairAttempt(attempt, binding) {
      if (attempt.entry.state === ENTRY.PINNED) return true;
      const preparation = await this.prepareRetainedPlacementRepair(attempt.operation);
      if (!this.retainedRepairAttemptIsCurrent(attempt)) return false;
      if (preparation?.state !== PREPARATION.PREPARED) {
        return this.retainRetainedRepairPreparationRefusal(attempt, preparation);
      }
      return this.pinPreparedRetainedRepair(attempt, preparation, binding);
    },

    // A preparation refusal: an unavailable owner owes revalidation; a named
    // refusal waits for its clearing trigger.
    retainRetainedRepairPreparationRefusal(attempt, preparation) {
      const reason = preparation?.reason || preparation?.failureCode;
      if (reason === PLACEMENT_ADMISSION_ERROR.OWNER_UNAVAILABLE) {
        this.oweRetainedRepair(attempt, OBSERVATION.CLEARING, reason);
      } else if (PLACEMENT_CLEARING_TRIGGER[reason]) {
        attempt.clearingTrigger = PLACEMENT_CLEARING_TRIGGER[reason];
      }
      return false;
    },

    pinPreparedRetainedRepair(attempt, preparation, binding) {
      if (preparation.owner?.nodeId !== binding.nodeId ||
          preparation.owner?.replicaId !== binding.replicaId) {
        this.oweRetainedRepair(attempt, OBSERVATION.ROUTE,
          REPAIR_AUTHORITY_REFUSAL.UNQUALIFIED_BINDING);
        return false;
      }
      attempt.entry = pinnedEntry(`retained-repair:${attempt.operation.operationId}:${uuidv4()}`,
        preparation.body);
      return true;
    },

    async submitRetainedPlacementRepairAttempt(attempt, fence, binding) {
      if (!await this.prepareRetainedRepairAttempt(attempt, binding)) return false;
      if (!this.retainedRepairAttemptIsCurrent(attempt)) return false;
      const releaseSequence = this.retainedPlacementRepairReleaseSequence;
      attempt.lastDecision = {state: DECISION.PENDING};
      const answer = await this.sendRetainedRepairAttempt(attempt, fence);
      if (!this.retainedRepairAttemptIsCurrent(attempt)) return false;
      attempt.lastAnswer = answer;
      if (matchesRetainedRepairObservation(answer, attempt, binding)) {
        this.recordRetainedRepairCustody(attempt, answer, binding);
        return this.consumeRetainedRepairObservation(attempt, answer.retainedRepairObservation);
      }
      if (answer === null) {
        return this.oweRetainedRepair(attempt, OBSERVATION.ROUTE,
          RETAINED_REPAIR_WAIT.ROUTE_UNAVAILABLE);
      }
      // A bound receiver attests custody on any answer while it holds the
      // exact entry; it then owns the entry, its trigger and its continuation.
      if (binding.state === BINDING.REMOTE) {
        this.recordRetainedRepairCustody(attempt, answer, binding);
      }
      if (!isCommittedRepairAnswer(answer, attempt)) {
        if (attempt.custody.state === CUSTODY.DELEGATED) return false;
        return answer.committed === true ?
          this.retainUnknownRepairOutcome(attempt) :
          this.retainUncommittedRepairAnswer(attempt, answer, releaseSequence, binding);
      }
      attempt.minimumLedgerIndex = Math.max(attempt.minimumLedgerIndex, answer.logIndex);
      attempt.minimumLedgerTerm = Math.max(attempt.minimumLedgerTerm, answer.term);
      const result = answer.placementResult;
      return result.outcome === PLACEMENT_OUTCOME.ADMITTED ?
        this.confirmAdmittedRetainedRepair(attempt, binding) :
        this.retainCommittedRepairRefusal(attempt, result);
    },

    async sendRetainedRepairAttempt(attempt, fence) {
      let answer;
      try {
        attempt.nativeIngress = {state: NATIVE.EXPECTED, fence,
          answer: {state: NATIVE_ANSWER.NOT_REQUESTED}};
        answer = await this.repairRetainedPlacement({entryId: attempt.entry.entryId,
          body: attempt.entry.body});
      } catch (error) {
        this.logger.warn(REPAIR_LOG.ANSWER_UNAVAILABLE,
          {operationId: attempt.operation.operationId, error: error?.message || String(error)});
        answer = {success: false, failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.OUTCOME_UNKNOWN};
      } finally {
        attempt.nativeIngress = NATIVE_IDLE;
      }
      return answer;
    },

    // A reply of the bound replica either attests custody of the exact entry
    // under its tenure (ledger term, process incarnation), or disclaims it.
    recordRetainedRepairCustody(attempt, answer, binding) {
      const custody = answer.repairCustody;
      attempt.custody = custodyMatches(custody, attempt, binding) ?
        {state: CUSTODY.DELEGATED, binding, ledgerTerm: custody.ledgerTerm,
          entryId: custody.entryId} : SELF_CUSTODY;
    },

    // Unknown, foreign or malformed native outcome: the exact entry stays
    // pinned; the continuation re-presents it so native replay settles it.
    retainUnknownRepairOutcome(attempt) {
      return this.oweRetainedRepair(attempt, OBSERVATION.CLEARING,
        RETAINED_REPAIR_WAIT.OUTCOME_UNKNOWN);
    },

    retainUncommittedRepairAnswer(attempt, answer, releaseSequence, binding) {
      const failureCode = answer.failureCode;
      if (failureCode === PLACEMENT_ADMISSION_ERROR.OWNER_UNAVAILABLE) {
        return this.oweRetainedRepair(attempt, OBSERVATION.CLEARING, failureCode);
      }
      if (!Object.hasOwn(PLACEMENT_CLEARING_TRIGGER, failureCode)) {
        return this.retainUnknownRepairOutcome(attempt);
      }
      const trigger = PLACEMENT_CLEARING_TRIGGER[failureCode];
      if (!trigger) {
        // A definite refusal (the table's null row: nothing to wait for): the
        // pinned entry can never be admitted as presented. The record retires,
        // visibly; the origin's workflow owner keeps the operation obligation
        // and its next arrival starts a fresh record with a fresh entry.
        this.logger.error(REPAIR_LOG.DEFINITELY_REFUSED, {reason: failureCode,
          operationId: attempt.operation.operationId, entryId: attempt.entry.entryId});
        this.retireRetainedRepair(attempt, unconfirmedVerdict(failureCode));
        return false;
      }
      // A bound remote receiver refusing for want of ledger leadership holds no
      // tenure: that refusal is its disclaim (it answers before its repository).
      // The sender owns the reconsideration; the recorded trigger stays.
      if (binding.state === BINDING.REMOTE && trigger === PLACEMENT_TRIGGER.LEADERSHIP_START) {
        return this.oweRetainedRepair(attempt, OBSERVATION.CLEARING | OBSERVATION.ROUTE,
          RETAINED_REPAIR_DISCLAIM);
      }
      attempt.clearingTrigger = trigger;
      const released = this.retainedPlacementRepairReleaseSequence > releaseSequence;
      if (released && trigger === PLACEMENT_TRIGGER.WRITE_PATH_RELEASED) {
        this.wakeRetainedPlacementRepairs((candidate) => candidate === attempt,
          OBSERVATION.CLEARING);
      } else if (trigger === PLACEMENT_TRIGGER.LEDGER_COMMIT) {
        // Nothing durable was written, so an idle ledger never commit-wakes
        // it: the continuation re-presents the exact pinned entry (Q8).
        this.oweRetainedRepair(attempt, OBSERVATION.CLEARING, RETAINED_REPAIR_WAIT.OUTCOME_UNKNOWN);
      }
      return false;
    },

    async confirmAdmittedRetainedRepair(attempt, binding) {
      attempt.entry = settledEntry(attempt.entry);
      attempt.custody = SELF_CUSTODY;
      const decision = await this.readRetainedRepairDecision(attempt, REPAIR_READ_SCOPE.SUBJECT,
        binding);
      if (decision.state === DECISION.UNAVAILABLE) {
        return this.oweRetainedRepair(attempt, OBSERVATION.OWN_ROW, decision.reason);
      }
      this.satisfyRetainedRepairRevalidation(attempt);
      return this.settleRetainedRepairDecision(attempt, decision);
    },

    // A committed refusal settles exactly the entry it names: that entry is
    // settled and unpinned; a permanent refusal retires the record.
    retainCommittedRepairRefusal(attempt, result) {
      const refusal = readRetainedRepairRefusal(result, attempt);
      if (refusal.state === REPAIR_ANSWER_STATE.UNKNOWN) {
        return this.retainUnknownRepairOutcome(attempt);
      }
      attempt.lastDecision = {state: DECISION.CONTENDED, result};
      attempt.blocker = refusal.blocker;
      if (refusal.clearing.state === CLEARING.PERMANENT) {
        this.retireRetainedRepair(attempt, unconfirmedVerdict(result.reason));
        return false;
      }
      attempt.clearingTrigger = refusal.clearing.trigger;
      attempt.entry = settledEntry(attempt.entry);
      attempt.custody = SELF_CUSTODY;
      return false;
    },

    classifyPresentRetainedRowDecision(attempt, row, observedTerm) {
      const operation = this.rowToOperation(row);
      const exact = operation.createdAt === attempt.operation.createdAt &&
        this.isReplicaOperationUpdateSatisfied(attempt.operation, operation);
      const monotonicForward = !exact &&
        isValidNonTerminalMonotonicForwardOperation(attempt.operation, operation) &&
        this.isAppliedReplicaOperationWriteVisible(attempt.operation, operation);
      return {
        state: exact ? DECISION.EXACT : DECISION.CHANGED,
        operation,
        monotonicForward,
        observedTerm,
      };
    },

    // The bound replica's read decides. With no binding at all, a qualified
    // read still settles a present row (EXACT or CHANGED), never an absence:
    // absence and contention may lead to a proposal or a blocker. A replica
    // other than a resolvable binding settles nothing (it or the cache is stale).
    async readRetainedRepairDecision(attempt, scope, binding) {
      const authority = await readRetainedRepairAuthority(this, attempt, scope, binding);
      if (authority.state !== REPAIR_AUTHORITY.READY) {
        return {state: DECISION.UNAVAILABLE, reason: authority.reason};
      }
      const row = authority.rows.find((candidate) =>
        candidate.operation_id === attempt.operation.operationId);
      const unboundPresence = row !== undefined &&
        authority.service === REPAIR_READ_SERVICE.NO_BINDING;
      if (authority.service !== REPAIR_READ_SERVICE.BOUND && !unboundPresence) {
        return {state: DECISION.UNAVAILABLE, reason: REPAIR_AUTHORITY_REFUSAL.UNQUALIFIED_BINDING};
      }
      attempt.minimumLedgerIndex =
        Math.max(attempt.minimumLedgerIndex, authority.witness.appliedIndex);
      attempt.minimumLedgerTerm = Math.max(attempt.minimumLedgerTerm, authority.witness.term);
      if (row) {
        return this.classifyPresentRetainedRowDecision(
          attempt, row, authority.witness.term,
        );
      }
      const decision = authority.completeCensus ?
        retainedPlacementContentionDecision(
          attempt.operation, entryBody(attempt.entry).copyPolicy, authority.census) :
        retainedPlacementEntityDecision(attempt.operation, authority.census);
      if (decision.state === ENTITY_ADMISSION_STATE.REFUSED) {
        return {state: DECISION.CONTENDED, observedTerm: authority.witness.term,
          result: materializeRepairContention(decision.result, authority.rows)};
      }
      return {state: DECISION.ABSENT, term: authority.witness.term,
        observedTerm: authority.witness.term};
    },

    settleRetainedRepairDecision(attempt, decision) {
      if (!this.retainedRepairAttemptIsCurrent(attempt)) return false;
      attempt.lastDecision = decision;
      switch (decision.state) {
      case DECISION.EXACT:
        this.syncIncompleteOperationObservation(decision.operation);
        this.retireRetainedRepair(attempt, CONFIRMED_VERDICT);
        return true;
      case DECISION.CHANGED: {
        if (decision.monotonicForward === true) {
          attempt.confirmedForwardOperation = decision.operation;
          this.syncIncompleteOperationObservation(decision.operation);
        }
        const verdict = decision.monotonicForward === true &&
          attempt.callerAnswer === CALLER.WITHHELD &&
          attempt.withheldAllowsMonotonicForward === true ?
          CONFIRMED_VERDICT :
          unconfirmedVerdict(RETIREMENT.CHANGED);
        this.retireRetainedRepair(attempt, verdict);
        return false;
      }
      case DECISION.CONTENDED:
        this.retainObservedRepairContention(attempt, decision.result);
        return false;
      default:
        return false;
      }
    },

    retainObservedRepairContention(attempt, result) {
      const refusal = readRetainedRepairRefusal(result, attempt);
      if (refusal.state !== REPAIR_ANSWER_STATE.KNOWN) return;
      attempt.blocker = refusal.blocker;
      if (refusal.clearing.state === CLEARING.CLEARABLE) {
        attempt.clearingTrigger = refusal.clearing.trigger;
      }
    },

    // The receiver's typed observation of the presented entry. UNAVAILABLE is
    // a failed receiver read or a disclaim: revalidation is owed by the
    // receiver while it holds custody, otherwise by this record's continuation.
    async consumeRetainedRepairObservation(attempt, observation) {
      attempt.lastDecision = observation;
      switch (observation.state) {
      case DECISION.EXACT:
      case DECISION.CHANGED:
        return this.confirmRetainedRepair(attempt, OBSERVATION.OWN_ROW, REPAIR_READ_SCOPE.SUBJECT);
      case DECISION.CONTENDED:
        this.retainObservedRepairContention(attempt, observation.result);
        return false;
      case DECISION.UNAVAILABLE:
        if (attempt.custody.state === CUSTODY.DELEGATED) return false;
        return this.oweRetainedRepair(attempt, OBSERVATION.CLEARING, observation.reason);
      default:
        return false;
      }
    },

    clearRetainedPlacementRepairCustody() {
      for (const attempt of this.retainedPlacementRepairs.values()) {
        this.cancelRetainedRepairContinuation(attempt);
      }
      for (const service of this.retainedPlacementRepairWakes.keys()) {
        this.unbindRetainedPlacementRepairWake(service);
      }
      this.retainedPlacementRepairs.clear();
    },
  });
  assignRetainedRepairWakeMethods(Repository);
  assignRetainedRepairIngressMethods(Repository);
  assignRetainedRepairReadRetryMethods(Repository);
}

export {RETAINED_REPAIR_PORT_REFUSAL, assignRetainedPlacementRepairMethods,
  createRetainedPlacementRepairPorts};
