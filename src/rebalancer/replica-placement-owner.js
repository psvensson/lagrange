import {isDeepStrictEqual} from 'node:util';
import {promotedVoterReplicaIdsByPartition} from './replica-placement-owner-retained-repair-statement.js';
import {readOrphanedFailedCreateAttemptsByPartition as readOrphanedFailedCreates} from './replica-placement-owner-orphaned-create.js';
// Public entry: createReplicaPlacementOwner, attachReplicaPlacementOwner, REPLICA_PLACEMENT_OWNER_COLLABORATOR_INVALID.
// Required collaborators: nodeId, ledgerPartitionService (replica_operations-p1, its leadershipTenure and consensus port), nodeAuthority, systemTableCache, now, logger; optional workflowOwner, storageAccountingService, timer functions.
// Durable authority / commit point: committed replica_operations rows via requestPlacementAdmission and requestPlacementHoldRelease on ledgerPartitionService, proposed only under the ledger's live leadership tenure.
// Permitted post-commit work: local pass scheduling, seen-row signature dedupe, and lastPassSnapshot diagnostic publication.
// Recovery / wake entry: setLeader(true) and a renewed tenure (TERM_CHANGE) start a custody whose LEADERSHIP_START waits for its term start (APPLIED_PROGRESS); PLACEMENT_TRIGGER notifications rebuild pass state from readPlacementCensus and committed node/table authorities.
// Representative production tests: test/rebalancer/replica-placement-owner-core.test.js, test/rebalancer/placement-owner-authority-tenure.test.js, test/convergence/dt-placement-owner-formation-drain.test.js.
import {resolveDesiredReplicationFactor} from '../bootstrap/replication-target-authority.js';
import {COLUMN, TABLES} from '../constants/index.js';
import {UNIFIED_SERVICE_TYPE} from '../constants/unified-service-lifecycle.js';
import {SERVE_ELIGIBILITY_STATE} from '../control-plane/serve-eligibility-record-decision.js';
import {retiringWorkflowOf} from '../partition/group-retirement-evidence.js';
import {PARTITION_SERVICE_EVENT} from '../partition/partition-service-constants.js';
import {PLACEMENT_RESULT_FIELD} from '../partition/partition-placement-admission-constants.js';
import {LEDGER_PARTITION_ID, isOccupyingCopy, readPlacementCensus} from '../partition/partition-placement-admission-decision.js';
import {COPY_MOVE_TYPES, buildPassOrderedCandidates, buildTargetCapacityRanker,
  classifyNodeStorageExclusion, computeCopyWaitingDemand, createPlacementDecisionDiagnostics,
  decideCopyCapacity, readOwnerCommittedCopyOccupancy, recordAdmittedCopyOccupancy,
  reevaluateCopyCandidateTarget, resolveOwnerMoveCopyLimits, saturatedTargetsOf, sourceLimitOf,
  summarizeCopyOccupancy, targetLimitOf} from './replica-placement-owner-capacity.js';
import {createAdaptivePlacementBudgetController} from './replica-placement-adaptive-budget.js';
import {requestPlacementAdmission, requestPlacementHoldRelease} from '../partition/partition-placement-admission.js';
import {isWriteOutcomeUnknown, resolveEntryId} from '../partition/partition-write-kernel.js';
import {RAFT_EVENT} from '../raft/constants.js';
import {ReplicaOperationField} from './replica-operation-constants.js';
import {OperationType} from './replica-operation-progress.js';
import {buildPlacementAdmissionStatement} from './replica-placement-owner-admission-statement.js';
import {createBlockedPlacementAttempts, deleteUnresolvedPlacementAttempt,
  observePlacementAttemptAnswer, persistUnresolvedPlacementAttempt, reconcilePlacementAttempts,
  reconcileReleaseAttempts, redrivenReleaseAttempt} from './replica-placement-owner-attempts.js';
import {COLLABORATOR, REPLICA_PLACEMENT_OWNER_COLLABORATOR_INVALID, invalidCollaborator, isFunction,
  validateReplicaPlacementOwnerOptions} from './replica-placement-owner-collaborators.js';
import {PLACEMENT_ADMISSION_STOP_REASON as ADMISSION_STOP, PLACEMENT_CLASS, PLACEMENT_CLEARING_TRIGGER, PLACEMENT_COPY_CAPACITY,
  PLACEMENT_DEFICIT_KIND, PLACEMENT_DISPATCH_HOLD, PLACEMENT_OUTCOME, PLACEMENT_TRIGGER} from './replica-placement-owner-constants.js';
import {PLACEMENT_DEFICIT_STATE, buildDeficitContext, countHostedReplicasByNode, evaluateDeficitContext,
  readPartitionPlacementRowsFromCache, readPlacementNodeInputs, resolvePassPartitionInput} from './replica-placement-owner-deficits.js';
import {canAdmitRemoveUnderPass, resolveAdmissibleCandidateUnderPass} from './replica-placement-owner-remove.js';
import {PLACEMENT_PASS_CHECKPOINT as CHECKPOINT, beginPlacementPass, completePass,
  createPlacementObservation, directSubmissionRecord, markPassStale, markPassWaiting,
  placementPassSnapshot, recordCapacityCheck, recordFenced, recordAdmittedOperation,
  recordNodeAuthorityWait, recordPassEvaluations, recordPassFailure, recordProposal,
  recordSubmissionAnswer, resyncAdmissionsOf} from './replica-placement-owner-pass-observation.js';
import {CANDIDATE_FAILED, classifyCandidateFailure, createProposalProgress, isCommittedRefusal, recordProposalAnswer,
  recordProposalHandover} from './replica-placement-owner-proposal-knowledge.js';
import {PLACEMENT_TERM_START, createTenureCustody, isTermStartApplied, requestLeadershipStartCdcDrive,
  tenureFenceRefusal} from './replica-placement-owner-tenure.js';
import {hasStorageExclusionChanged, readLedgerOperationRowById, rowSignatureOf,
  shouldWakeOnCommittedLedgerEntry, shouldWakeOnOperationRowChange} from
  './replica-placement-owner-wake-filters.js';

const PLACEMENT_RESYNC_INTERVAL_MS = 60_000;
const ENTRY_KIND_RELEASE = 'release'; const ENTRY_KIND_ADMIT = 'admit';
const CACHE_OP_DELETE = 'DELETE'; const CACHE_OP_UPDATE = 'UPDATE';
const SERVICE_SIG_SEPARATOR = '\0';
const DISPOSITION = Object.freeze({
  EXCLUDED_STATUS: 'excluded_status', EVALUATION_UNEXAMINED: 'evaluation_unexamined',
  REFUSED: 'refused', TENURE_ENDED: 'tenure_ended', UNCONFIRMED: 'unconfirmed',
  UNCERTAIN: 'uncertain', PARTITION_BUSY: 'partition_busy',
  SATURATED_TARGET_REEVALUATION: 'saturated_target_reevaluation', REMOVE_DENIED: 'remove_denied',
});
const LOG_PASS_FAILED = 'Replica placement pass failed; its triggers wait for the next wake';
const LOG_CANDIDATE_FAILED = 'Replica placement candidate failed; the pass goes on';
const CACHE_TABLE_TRIGGER = Object.freeze({
  [TABLES.PARTITIONS]: PLACEMENT_TRIGGER.PARTITIONS_CHANGED,
  [TABLES.TABLES]: PLACEMENT_TRIGGER.PARTITIONS_CHANGED,
});
const SERVICE_PLACEMENT_FIELDS = Object.freeze([
  COLUMN.SERVICE_TYPE, COLUMN.PARTITION_ID, COLUMN.REPLICA_ID, COLUMN.NODE_ID,
  COLUMN.STATUS, COLUMN.RAFT_ROLE, 'caught_up', 'caughtUp',
  'cleanup_token', 'previous_state', COLUMN.CREATED_AT,
]);
const BURSTY_COALESCE_TRIGGERS = Object.freeze(new Set([
  PLACEMENT_TRIGGER.SERVICES_CHANGED, PLACEMENT_TRIGGER.TARGET_CAPACITY_CHANGED]));

const servicePlacementSignatureOf = (row) =>
  SERVICE_PLACEMENT_FIELDS.map((f) => String(row[f] ?? '')).join(SERVICE_SIG_SEPARATOR);
function seedSeenServices(systemTableCache) {
  const seen = new Map();
  for (const row of systemTableCache?.getAll?.(TABLES.SERVICES) || []) {
    const id = row?.[COLUMN.SERVICE_ID];
    if (typeof id === 'string' && id.length > 0) {
      seen.set(id, {sig: servicePlacementSignatureOf(row),
        hasPartition: Boolean(row[COLUMN.PARTITION_ID]), row});
    }
  }
  return seen;
}
const isNoOpServiceUpdate = (prev, row, sig, op) => op === CACHE_OP_UPDATE && Boolean(prev) &&
  prev.sig === sig && !isDeepStrictEqual(prev.row, row);
function shouldWakeOnServiceChange(seenServices, row, op) {
  const id = row?.[COLUMN.SERVICE_ID];
  if (typeof id !== 'string' || id.length === 0) return true;
  const prev = seenServices.get(id);
  if (op === CACHE_OP_DELETE) {
    seenServices.delete(id);
    return Boolean(prev ? prev.hasPartition : (row[COLUMN.PARTITION_ID] ?? true));
  }
  const hasPartition = Boolean(row[COLUMN.PARTITION_ID]);
  const sig = servicePlacementSignatureOf(row);
  seenServices.set(id, {sig, hasPartition, row});
  return (hasPartition || Boolean(prev?.hasPartition)) && !isNoOpServiceUpdate(prev, row, sig, op);
}
const isBurstyCoalesceOnly = (retained, pending) => retained.size === 0 && pending.size > 0 &&
  [...pending].every((trigger) => BURSTY_COALESCE_TRIGGERS.has(trigger));

const shouldDeferLedgerCandidate = (c, s) =>
  c.placementClass === PLACEMENT_CLASS.LEDGER && s.incompleteCount > 0;
const exhaustedStop = (deferred, examined) => (deferred && !examined ?
  ADMISSION_STOP.LEDGER_EXCLUSION : ADMISSION_STOP.ORDERED_EXHAUSTED);
const isRetiringPartition = (tableRow, partitionId) => Boolean(tableRow) &&
  retiringWorkflowOf(tableRow).retiringPartitionIds?.includes(partitionId) === true;

function moveIntentKeyOf(partitionId, move) {
  const precondition = move[ReplicaOperationField.FAILED_CREATE_TARGET_LIFECYCLE_PRECONDITION];
  const suffix = precondition ? `:${precondition.cleanup_token ?? ''}:${precondition.state_entered_at ?? ''}` : '';
  return `${partitionId}:${move.type}:${move.targetNodeId}:` +
    `${move.sourceReplicaId ?? ''}:${move.replicaId ?? ''}:${move.copySourceNodeId ?? ''}${suffix}`;
}

class ReplicaPlacementOwner {
  constructor(options = {}) {
    const resyncIntervalMs = options?.resyncIntervalMs ?? PLACEMENT_RESYNC_INTERVAL_MS;
    validateReplicaPlacementOwnerOptions(options, resyncIntervalMs);
    this.nodeId = options.nodeId; this.ledgerPartitionService = options.ledgerPartitionService;
    this.nodeAuthority = options.nodeAuthority; this.systemTableCache = options.systemTableCache;
    this.workflowOwner = options.workflowOwner;
    this.storageAccountingService = options.storageAccountingService;
    this.now = options.now; this.logger = options.logger; this.resyncIntervalMs = resyncIntervalMs;
    this.setIntervalFn = options.setIntervalFn; this.clearIntervalFn = options.clearIntervalFn;
    const admit = options.admitPlacement ||
      ((payload) => requestPlacementAdmission(this.ledgerPartitionService, payload));
    const release = options.releasePlacementHold ||
      ((payload) => requestPlacementHoldRelease(this.ledgerPartitionService, payload));
    // The two submitters, fenced at the boundary: {entryId, body, pass}.
    this.admitPlacement = (request) => this.proposeWithinTenure(request, admit);
    this.releasePlacementHold = (request) => this.proposeWithinTenure(request, release);
    this.custody = null; this.activeCustodies = new Set(); this.leadershipStartDrive = null;
    this.observation = createPlacementObservation(); this.pendingTriggers = new Set();
    this.unsubscribers = []; this.resyncHandle = null; this.uncertainEntryIds = new Map();
    this.blockedAttempts = createBlockedPlacementAttempts(this.logger);
    this.ownEntryIds = new Set(); this.seenRowSignatures = new Map();
    this.placementResyncAdmissions = 0; this.lastPassSnapshot = null;
    this.lastPlacementDecision = null;
    this.adaptiveBudgetController = options.adaptiveBudgetController ||
      createAdaptivePlacementBudgetController(options.adaptiveBudgetOptions || {});
  }

  // Leading: a custody whose tenure is the ledger's live leadership tenure.
  get isLeader() {
    return this.isCustodyCurrent(this.custody);
  }
  // The current custody's drain: its running pass and those queued behind it.
  get runningPromise() {
    return this.custody?.running ?? null;
  }
  isCustodyCurrent(custody) {
    return custody !== null && custody === this.custody &&
      custody.tenure === this.ledgerPartitionService.leadershipTenure;
  }
  isPassCurrent(pass) {
    return this.isCustodyCurrent(pass.custody);
  }
  // A tenure checkpoint: whether the pass's tenure is still the live one; a
  // pass that fails one is stale from there on (counted) and stops.
  checkpoint(pass, at) {
    if (this.isPassCurrent(pass)) return true;
    markPassStale(pass, at);
    return false;
  }
  nextEntryId(kind, targetId) {
    return `placement-owner:${this.nodeId}:${kind}:${targetId}:${resolveEntryId(null)}`;
  }

  resolveAttempt(kind, targetId, intentKey, buildBody) {
    const attemptKey = `${kind}:${targetId}`;
    const retained = this.uncertainEntryIds.get(attemptKey);
    if (retained && retained.intentKey === intentKey) return retained;
    const body = buildBody();
    const attempt = Object.freeze({
      attemptKey, intentKey, entryId: this.nextEntryId(kind, targetId),
      body, bodyText: JSON.stringify(body),
    });
    this.uncertainEntryIds.set(attemptKey, attempt);
    persistUnresolvedPlacementAttempt(this.ledgerPartitionService?.db, attempt);
    return attempt;
  }

  setLeader(isLeader) {
    const retained = this.workflowOwner ? this.workflowOwner.repository : null;
    if (!isLeader && retained) retained.retireEndedRetainedTenures(this.ledgerPartitionService);
    const tenure = isLeader ? this.ledgerPartitionService.leadershipTenure : null;
    if ((this.custody?.tenure ?? null) === tenure) return;
    this.endCustody();
    if (tenure !== null) this.beginCustody(tenure);
  }
  adoptRenewedTenure() {
    const tenure = this.ledgerPartitionService.leadershipTenure;
    if (this.custody === null || tenure === null || tenure === this.custody.tenure) return;
    this.endCustody(); this.beginCustody(tenure);
  }
  beginCustody(tenure) {
    this.custody = createTenureCustody(tenure);
    this.custody.seenServices = seedSeenServices(this.systemTableCache);
    this.custody.serviceWakes = {previousUpdate: null, pendingUpdates: 0, pendingRepeats: 0,
      totals: {adjacentRepeatedUpdates: 0, serviceOnlyPasses: 0, serviceOnlyEvaluations: 0,
        repeatOnlyPasses: 0, repeatOnlyEvaluations: 0, repeatOnlyProposals: 0,
        repeatOnlyAdmissions: 0}};
    this.adaptiveBudgetController?.resetForNewLeadership?.(); this.attachListeners();
    if (this.workflowOwner) this.workflowOwner.repository.observeRetainedLedgerLeadershipStart();
    this.notify(PLACEMENT_TRIGGER.LEADERSHIP_START);
  }
  endCustody() {
    if (this.custody === null) return;
    this.custody = null; this.lastPlacementDecision = null;
    this.ownEntryIds.clear(); this.detachListeners(); this.pendingTriggers.clear();
  }
  shutdown() {
    this.setLeader(false);
  }
  blockedPlacementAttempts() {
    return this.blockedAttempts.list();
  }
  attachLedgerListeners() {
    const ledger = this.ledgerPartitionService;
    const onCommitted = (event) => {
      if (!shouldWakeOnCommittedLedgerEntry(this.seenRowSignatures, this.ownEntryIds,
        this.custody?.retainedTriggers, event)) return;
      this.notify(PLACEMENT_TRIGGER.LEDGER_COMMIT);
    };
    const onWriteReleased = () => this.notify(PLACEMENT_TRIGGER.WRITE_PATH_RELEASED);
    ledger.on(PARTITION_SERVICE_EVENT.ENTRY_COMMITTED, onCommitted);
    ledger.on(PARTITION_SERVICE_EVENT.WRITE_PATH_RELEASED, onWriteReleased);
    this.unsubscribers.push(() => {
      ledger.off(PARTITION_SERVICE_EVENT.ENTRY_COMMITTED, onCommitted);
      ledger.off(PARTITION_SERVICE_EVENT.WRITE_PATH_RELEASED, onWriteReleased);
    }, ledger.raft.subscribe(RAFT_EVENT.TERM_CHANGE, () => this.adoptRenewedTenure()),
    ledger.raft.subscribe(RAFT_EVENT.APPLIED_PROGRESS, () => {
      if (this.custody?.termStart === PLACEMENT_TERM_START.PENDING) {
        this.notify(PLACEMENT_TRIGGER.TERM_START_APPLIED);
      }
    }));
  }
  attachListeners() {
    this.detachListeners(); this.attachLedgerListeners();
    if (this.nodeAuthority) {
      this.unsubscribers.push(
        this.nodeAuthority.subscribe(() => this.notify(PLACEMENT_TRIGGER.NODES_OR_FORMATION)));
    }
    if (this.systemTableCache) {
      const onCache = (tableName, op, row) => this.handleCacheChange(tableName, row, op);
      this.systemTableCache.onCacheApplyChange(onCache);
      this.unsubscribers.push(() => this.systemTableCache.offCacheApplyChange(onCache));
    }
    if (this.storageAccountingService) {
      this.unsubscribers.push(this.storageAccountingService.subscribeCapacitySemanticChanges(
        (change) => {
          if (hasStorageExclusionChanged(change)) {
            this.notify(PLACEMENT_TRIGGER.TARGET_CAPACITY_CHANGED);
          }
        }));
    }
    if (isFunction(this.adaptiveBudgetController?.subscribe)) {
      this.unsubscribers.push(this.adaptiveBudgetController.subscribe(() =>
        this.notify(PLACEMENT_TRIGGER.TARGET_CAPACITY_CHANGED)));
    }
    if (this.setIntervalFn && this.resyncIntervalMs > 0) {
      this.resyncHandle = this.setIntervalFn(() => this.notify(PLACEMENT_TRIGGER.RESYNC),
        this.resyncIntervalMs);
    }
  }
  detachListeners() {
    while (this.unsubscribers.length > 0) this.unsubscribers.pop()();
    if (this.resyncHandle !== null && this.clearIntervalFn) this.clearIntervalFn(this.resyncHandle);
    this.resyncHandle = null;
  }
  handleNonServiceCacheChange(tableName, row, op) {
    if (tableName === TABLES.NODES && row && op !== CACHE_OP_DELETE) {
      this.adaptiveBudgetController?.observeNodeRow(row[COLUMN.NODE_ID], row, this.now());
    } else if (tableName === TABLES.REPLICA_OPERATIONS &&
        shouldWakeOnOperationRowChange(this.seenRowSignatures, this.ownEntryIds, row, op)) {
      this.notify(PLACEMENT_TRIGGER.LEDGER_COMMIT);
    }
  }
  handleCacheChange(tableName, row, op = null) {
    if (!this.isLeader) return;
    if (tableName === TABLES.SERVICES) {
      if (shouldWakeOnServiceChange(this.custody.seenServices, row, op)) {
        this.notify(PLACEMENT_TRIGGER.SERVICES_CHANGED, op === CACHE_OP_UPDATE ? row : null);
      }
      return;
    }
    const directTrigger = CACHE_TABLE_TRIGGER[tableName];
    if (directTrigger) return void this.notify(directTrigger, op === CACHE_OP_UPDATE ? row : null);
    this.handleNonServiceCacheChange(tableName, row, op);
  }
  notify(trigger, updatedRow = null) {
    if (!this.isLeader) return;
    if (Object.hasOwn(PLACEMENT_TRIGGER, trigger)) this.observation.triggerNotifications[trigger]++;
    if (trigger === PLACEMENT_TRIGGER.SERVICES_CHANGED) {
      const wakes = this.custody.serviceWakes;
      wakes.pendingUpdates++;
      // One previous apply-time image per tenure. Interleaved keys undercount repeats.
      if (updatedRow?.[COLUMN.SERVICE_ID] && wakes.previousUpdate?.[COLUMN.SERVICE_ID] ===
          updatedRow[COLUMN.SERVICE_ID] && isDeepStrictEqual(wakes.previousUpdate, updatedRow)) {
        wakes.totals.adjacentRepeatedUpdates++; wakes.pendingRepeats++;
      }
      wakes.previousUpdate = updatedRow;
    }
    this.pendingTriggers.add(trigger); this.drainQueue();
  }

  // One drain per custody: a new tenure never queues behind an obsolete pass.
  // Invariant: no foreign call between deciding to drain and marking the
  // drain; the custody's running promise exists before the first pass reads
  // the ledger's status (a read that may run a consensus turn and notify).
  drainQueue() {
    const custody = this.custody;
    if (!this.isCustodyCurrent(custody) || this.pendingTriggers.size === 0) {
      return custody?.running ?? Promise.resolve();
    }
    if (custody.running === null) {
      const drain = Promise.withResolvers(); custody.running = drain.promise;
      this.drainCustody(custody).then(drain.resolve, drain.reject);
    }
    return custody.running;
  }

  // A pass that throws (abort outside candidate loop, or admitted/unknown candidate
  // whose step failed) keeps its triggers and ends the drain until next wake/resync;
  // a failed CANDIDATE retains nothing (re-derived from census on next wake/resync).
  takePendingPassInput(custody) {
    const triggers = new Set([...custody.retainedTriggers, ...this.pendingTriggers]);
    const wakes = custody.serviceWakes;
    const repeatOnly = custody.retainedTriggers.size === 0 && wakes.pendingUpdates > 0 &&
      wakes.pendingRepeats === wakes.pendingUpdates;
    wakes.pendingUpdates = 0; wakes.pendingRepeats = 0;
    custody.retainedTriggers.clear(); this.pendingTriggers.clear();
    return {triggers, repeatOnly};
  }
  async awaitBurstyCoalesceReady(custody) {
    await Promise.resolve();
    return this.isCustodyCurrent(custody) && (custody.retainedTriggers.size > 0 ||
      this.pendingTriggers.size > 0);
  }
  async drainCustody(custody) {
    this.activeCustodies.add(custody);
    try {
      do {
        if (isBurstyCoalesceOnly(custody.retainedTriggers, this.pendingTriggers) &&
            !await this.awaitBurstyCoalesceReady(custody)) break;
        const {triggers, repeatOnly} = this.takePendingPassInput(custody);
        try {
          await this.runPass(triggers, repeatOnly);
        } catch (error) {
          for (const trigger of triggers) custody.retainedTriggers.add(trigger);
          this.logger.warn(LOG_PASS_FAILED, {nodeId: this.nodeId,
            triggers: [...triggers], error: error?.message ?? String(error)});
          break;
        }
      } while (this.isCustodyCurrent(custody) && this.pendingTriggers.size > 0);
    } finally {
      custody.running = null; this.activeCustodies.delete(custody);
      if (this.isCustodyCurrent(custody) && this.pendingTriggers.size > 0) this.drainQueue();
    }
  }

  // The current drain and every obsolete drain still running.
  awaitCurrentWorkIdle() {
    return Promise.all([...this.activeCustodies].map((c) => c.running));
  }
  recordSeenOperationSignatures() {
    if (!this.systemTableCache) return;
    const activeIds = new Set();
    for (const row of this.systemTableCache.getAll(TABLES.REPLICA_OPERATIONS)) {
      const opId = row[COLUMN.OPERATION_ID];
      if (typeof opId === 'string') {
        activeIds.add(opId); this.seenRowSignatures.set(opId, rowSignatureOf(row));
      }
    }
    for (const opId of this.seenRowSignatures.keys()) {
      if (!activeIds.has(opId)) this.seenRowSignatures.delete(opId);
    }
  }
  recordTouchedOperationSignature(operationId) {
    if (typeof operationId !== 'string' || operationId.length === 0) return;
    const cache = this.systemTableCache;
    const row = (isFunction(cache?.getShared) ?
      cache.getShared(TABLES.REPLICA_OPERATIONS, operationId) : null) ??
      readLedgerOperationRowById(this.ledgerPartitionService, operationId);
    if (row) this.seenRowSignatures.set(operationId, rowSignatureOf(row));
  }
  // A2: the census after an engaged ledger hold's release; null at stale.
  async submitReleaseIfCopyIdle(census, pass) {
    const held = census.find((row) => row.incomplete &&
      row.entityType === UNIFIED_SERVICE_TYPE.PARTITION &&
      row.entityId === LEDGER_PARTITION_ID &&
      row.dispatchHold === PLACEMENT_DISPATCH_HOLD.LEDGER_AWAITING_COPY_IDLE);
    if (!held) return census;
    if (census.some((row) => row.operationId !== held.operationId && isOccupyingCopy(row))) {
      return census;
    }
    await this.submitHoldRelease(held.operationId, pass);
    if (!this.checkpoint(pass, CHECKPOINT.AFTER_HOLD_RELEASE)) return null;
    return readPlacementCensus(this.ledgerPartitionService.db);
  }
  // The fence at the admission boundary, in the synchronous turn that reaches
  // raft.propose; the tenure never travels into the command.
  proposeWithinTenure({entryId, body, pass}, propose) {
    if (!this.isPassCurrent(pass)) {
      recordFenced(pass);
      return tenureFenceRefusal(this.ledgerPartitionService.partitionId);
    }
    recordProposal(pass);
    const move = body.moves?.[0];
    if (pass.decisionDiagnostics && COPY_MOVE_TYPES.has(move?.type)) {
      pass.decisionDiagnostics.recordProposal(entryId, body, move);
    }
    return propose({entryId, body});
  }
  // `progress` records what is known of this proposal (handed over, answered).
  async submitPlacementAttempt(attempt, submitFn, pass, progress) {
    const {attemptKey, entryId, body} = attempt;
    this.ownEntryIds.add(entryId);
    try {
      recordProposalHandover(progress);
      const answer = await submitFn({entryId, body, pass});
      recordProposalAnswer(progress, answer);
      recordSubmissionAnswer(pass, answer);
      // An obsolete continuation leaves the retained attempt to the current
      // custody (its reconciliation and the settled outcome resolve it).
      if (!this.isPassCurrent(pass)) return answer;
      if (!isWriteOutcomeUnknown(answer) && answer?.committed === true) {
        this.uncertainEntryIds.delete(attemptKey);
        deleteUnresolvedPlacementAttempt(this.ledgerPartitionService?.db, attemptKey);
      }
      observePlacementAttemptAnswer(this.ledgerPartitionService?.db, this.blockedAttempts,
        attempt, answer);
      const result = answer?.[PLACEMENT_RESULT_FIELD];
      const touchedOperationIds = new Set(
        [body?.operationId, result?.operationId, ...(Array.isArray(result?.operationIds) ?
          result.operationIds : [])].filter((id) => typeof id === 'string' && id.length > 0),
      );
      for (const opId of touchedOperationIds) this.recordTouchedOperationSignature(opId);
      return answer;
    } finally {
      this.ownEntryIds.delete(entryId);
    }
  }
  async submitHoldRelease(operationId, pass) {
    if (!this.checkpoint(pass, CHECKPOINT.BEFORE_HOLD_RELEASE)) return null;
    const attempt = this.resolveAttempt(ENTRY_KIND_RELEASE, operationId, operationId,
      () => Object.freeze({operationId}));
    const answer = await this.submitPlacementAttempt(attempt, this.releasePlacementHold, pass,
      createProposalProgress());
    if (!this.isPassCurrent(pass)) return answer;
    const fresh = redrivenReleaseAttempt(this.ledgerPartitionService?.db, this,
      attempt, answer, () => this.nextEntryId(ENTRY_KIND_RELEASE, operationId));
    return fresh === null ? answer : this.submitPlacementAttempt(fresh,
      this.releasePlacementHold, pass, createProposalProgress());
  }
  // A4, and A4' (a retained attempt the ledger refused is admitted afresh).
  async submitCandidateAdmission(candidate, buildStatement, pass, progress) {
    const intentKey = moveIntentKeyOf(candidate.partitionId, candidate.move);
    const attemptKey = `${ENTRY_KIND_ADMIT}:${candidate.partitionId}`;
    const hadRetained = this.uncertainEntryIds.get(attemptKey)?.intentKey === intentKey;
    const attempt = this.resolveAttempt(ENTRY_KIND_ADMIT, candidate.partitionId, intentKey,
      buildStatement);
    const answer = await this.submitPlacementAttempt(attempt, this.admitPlacement, pass, progress);
    if (!this.checkpoint(pass, CHECKPOINT.AFTER_ADMISSION) || !hadRetained ||
        !isCommittedRefusal(answer)) {
      return answer;
    }
    const fresh = this.resolveAttempt(ENTRY_KIND_ADMIT, candidate.partitionId, intentKey,
      buildStatement);
    const freshAnswer = await this.submitPlacementAttempt(fresh, this.admitPlacement, pass,
      progress);
    this.checkpoint(pass, CHECKPOINT.AFTER_READMISSION);
    return freshAnswer;
  }
  submitAdmission(statement) {
    return this.submitCandidateAdmission({partitionId: statement.partitionId,
      move: statement.moves[0]}, () => statement,
    directSubmissionRecord(this.observation, this.custody), createProposalProgress());
  }
  // The custody's one leadership-start reconciliation (synchronous).
  reconcileUnresolvedAttemptsOnLeadershipStart(census, pass) {
    this.recordSeenOperationSignatures();
    requestLeadershipStartCdcDrive(this, pass);
    const refreshed = readPlacementCensus(this.ledgerPartitionService.db);
    reconcilePlacementAttempts(this.ledgerPartitionService.db, this.uncertainEntryIds,
      this.blockedAttempts);
    pass.custody.reconciled = true;
    return refreshed.length > 0 || census.length > 0 ? refreshed : census;
  }

  canAdmitRemove(candidate, pass) {
    return canAdmitRemoveUnderPass(this, candidate, pass);
  }
  readStorageExcludedTargets(nodeInput, nowMs) {
    const excluded = new Map();
    if (!this.storageAccountingService) return excluded;
    for (const nodeId of nodeInput.eligibility.eligibleNodeIds) {
      const reason = classifyNodeStorageExclusion(
        this.storageAccountingService.getCapacitySemanticIdentity(nodeId, nowMs));
      if (reason !== null) excluded.set(nodeId, reason);
    }
    return excluded;
  }
  readPartitionPlacementRows() {
    return readPartitionPlacementRowsFromCache(this.systemTableCache);
  }
  readPassPartitionInputs(busyPartitions, promotedByPartition, diagnostics) {
    const {partitionRows, servicesByPartition, tablesById} = this.readPartitionPlacementRows();
    const orphanedByPartition = readOrphanedFailedCreates(this.ledgerPartitionService?.db);
    const inputsByPartition = new Map();
    for (const partitionRow of partitionRows) {
      const partitionId = partitionRow[COLUMN.PARTITION_ID];
      if (!partitionId) continue;
      const tableRow = tablesById.get(partitionRow[COLUMN.TABLE_ID]) || null;
      const isBusy = busyPartitions.has(partitionId);
      const serviceRows = servicesByPartition.get(partitionId) || [];
      const resolved = resolvePassPartitionInput({partitionRow, tableRow, isBusy,
        isRetiring: isRetiringPartition(tableRow, partitionId), serviceRows,
        promotedVoterReplicaIds: promotedByPartition.get(partitionId),
        orphanedFailedCreateAttempts: isBusy ? null : orphanedByPartition.get(partitionId)});
      if (resolved.excluded) {
        diagnostics?.observePartition(partitionId, DISPOSITION.EXCLUDED_STATUS, null);
        diagnostics?.disposition(partitionId, DISPOSITION.EXCLUDED_STATUS, resolved.reason);
        continue;
      }
      diagnostics?.observePartition(partitionId, DISPOSITION.EVALUATION_UNEXAMINED, isBusy);
      const {replicationFactor} = resolveDesiredReplicationFactor(partitionRow);
      inputsByPartition.set(partitionId, {replicationFactor, replicaRows: resolved.replicaRows,
        serviceRows, isBusy, cleanupOnly: resolved.cleanupOnly === true});
    }
    return inputsByPartition;
  }
  evaluatePassPartition(partitionId, input, targetInputs, previousContext, retainContext) {
    const {isBusy, ...deficitInput} = input;
    const context = previousContext ? {...previousContext, ...targetInputs} :
      buildDeficitContext({partitionId, ...deficitInput, ...targetInputs});
    const evaluation = evaluateDeficitContext(context);
    return retainContext && evaluation.state !== PLACEMENT_DEFICIT_STATE.NONE ?
      {partitionId, isBusy, evaluation, deficitContext: context} :
      {partitionId, isBusy, evaluation};
  }
  evaluatePassPartitions(inputsByPartition, nodeInput, saturatedTargetNodeIds,
    storageExcludedTargets, targetCapacityRanker = null, preliminary = null,
    retainContext = false, hostedReplicaCountsByNode = null) {
    const counts = hostedReplicaCountsByNode ?? (preliminary ? null : countHostedReplicasByNode(
      inputsByPartition, nodeInput.eligibility, readOwnerCommittedCopyOccupancy(this)?.copies));
    const targetInputs = {eligibility: nodeInput.eligibility, saturatedTargetNodeIds,
      storageExcludedTargets, targetCapacityRanker,
      ...(counts ? {hostedReplicaCountsByNode: counts} : {})};
    if (preliminary) {
      // Only this synchronous budget turn shares replica and membership inputs.
      return preliminary.map((entry) => entry.evaluation.state === PLACEMENT_DEFICIT_STATE.NONE ?
        entry : this.evaluatePassPartition(entry.partitionId,
          inputsByPartition.get(entry.partitionId), targetInputs, entry.deficitContext));
    }
    return Array.from(inputsByPartition, ([partitionId, input]) =>
      this.evaluatePassPartition(partitionId, input, targetInputs, null, retainContext));
  }
  resolveStatementSourceNodeId(candidate, inputsByPartition) {
    if (candidate.move.type === OperationType.REMOVE) return this.nodeId;
    if (candidate.move.type === OperationType.REPLACE) {
      const {replicaRows} = inputsByPartition.get(candidate.partitionId);
      return replicaRows.find((r) => r.replicaId === candidate.move.sourceReplicaId).nodeId;
    }
    if (!COPY_MOVE_TYPES.has(candidate.move.type)) return candidate.move.targetNodeId;
    return candidate.move.copySourceNodeId;
  }
  reevaluateSaturatedTarget(candidate, context) {
    return reevaluateCopyCandidateTarget(candidate, context);
  }
  async isCandidateAdmissibleNow(candidate, repairWaitingSourceNodeIds, occupancy, pass,
    budgetSnapshot = null) {
    if (candidate.move.type === OperationType.REMOVE) {
      if (candidate.deficitKind === PLACEMENT_DEFICIT_KIND.DEAD_LEARNER ||
          candidate.deficitKind === PLACEMENT_DEFICIT_KIND.FAILED_CREATE_CLEANUP) return true;
      return this.canAdmitRemove(candidate, pass);
    }
    if (!COPY_MOVE_TYPES.has(candidate.move.type)) return true;
    const check = decideCopyCapacity(
      candidate, repairWaitingSourceNodeIds, occupancy, budgetSnapshot);
    pass.decisionDiagnostics?.recordCopyCheck(check);
    return check.allowed;
  }
  preparePassOrderedCandidates(nodeInput, inputsByPartition, saturatedTargets,
    storageExcludedTargets, targetCapacityRanker = null, diagnostics, preliminary = null) {
    const evaluations = this.evaluatePassPartitions(inputsByPartition, nodeInput,
      saturatedTargets, storageExcludedTargets, targetCapacityRanker, preliminary);
    return buildPassOrderedCandidates(
      evaluations, inputsByPartition, nodeInput.formation, diagnostics);
  }
  resolveAdaptiveCopyLimitsForMove(move, nowMs = this.now()) {
    return resolveOwnerMoveCopyLimits(this, move, nowMs);
  }
  unsettledCandidateDispositionOf(answer) {
    return answer?.failureCode ? DISPOSITION.REFUSED :
      (answer?.tenureFence ? DISPOSITION.TENURE_ENDED : DISPOSITION.UNCONFIRMED);
  }
  recordCandidateAnswerDisposition(pass, partitionId, answer, result) {
    const disposition = isWriteOutcomeUnknown(answer) ? DISPOSITION.UNCERTAIN :
      result?.outcome ?? this.unsettledCandidateDispositionOf(answer);
    const reason = result ? (result.reason ?? null) : (answer?.failureCode ?? null);
    pass.decisionDiagnostics?.disposition(partitionId, disposition, reason);
  }
  isAdmittedCandidateAnswer(pass, result) {
    return this.isPassCurrent(pass) && result?.outcome === PLACEMENT_OUTCOME.ADMITTED;
  }
  copyAdmissionLimitsOf(candidate, budgetSnapshot) {
    if (!COPY_MOVE_TYPES.has(candidate.move.type)) {
      return {kSrc: PLACEMENT_COPY_CAPACITY.K_SRC, kTgt: PLACEMENT_COPY_CAPACITY.K_TGT};
    }
    return {kSrc: sourceLimitOf(candidate.move.copySourceNodeId, budgetSnapshot),
      kTgt: targetLimitOf(candidate.move.targetNodeId, budgetSnapshot)};
  }
  async proposeOrderedCandidate(rawCandidate, context, progress) {
    const {inputsByPartition, repairWaitingSourceNodeIds, nodeInput,
      busyPartitions, budgetSnapshot, pass} = context;
    if (busyPartitions.has(rawCandidate.partitionId)) {
      pass.decisionDiagnostics?.disposition(rawCandidate.partitionId, DISPOSITION.PARTITION_BUSY);
      return null;
    }
    const candidate = this.reevaluateSaturatedTarget(rawCandidate, context);
    if (candidate === null) {
      pass.decisionDiagnostics?.disposition(rawCandidate.partitionId,
        DISPOSITION.SATURATED_TARGET_REEVALUATION);
      return null;
    }
    recordCapacityCheck(pass);
    const resolved = await resolveAdmissibleCandidateUnderPass(
      this, candidate, context, DISPOSITION);
    if (resolved === null) return null;
    const {kSrc, kTgt} = this.copyAdmissionLimitsOf(resolved, budgetSnapshot);
    const answer = await this.submitCandidateAdmission(resolved, () =>
      buildPlacementAdmissionStatement(resolved, {
        sourceNodeId: this.resolveStatementSourceNodeId(resolved, inputsByPartition),
        repairWaitingSourceNodeIds, formationLatchEpoch: nodeInput.formation.latchEpoch,
        membershipPublicationEpoch: null,
        positions: {nodesEpoch: nodeInput.epoch?.publicationEpoch ?? null}, kSrc, kTgt,
      }), pass, progress);
    const result = answer?.[PLACEMENT_RESULT_FIELD];
    this.recordCandidateAnswerDisposition(pass, resolved.partitionId, answer, result);
    if (!this.isAdmittedCandidateAnswer(pass, result)) return null;
    const [operationId] = result.operationIds;
    return {candidate: resolved, operationId};
  }
  // A candidate's failure is classified by what is known of its proposal: not
  // proposed or refused is recorded once per pass and the pass goes on;
  // admitted or of unknown answer aborts the pass.
  async proposeCandidateIsolated(rawCandidate, context) {
    const progress = createProposalProgress();
    try {
      return await this.proposeOrderedCandidate(rawCandidate, context, progress);
    } catch (error) {
      const failed = classifyCandidateFailure(
        context.pass, rawCandidate.partitionId, progress, error);
      this.logger.warn(LOG_CANDIDATE_FAILED, {nodeId: this.nodeId,
        partitionId: rawCandidate.partitionId, error: error?.message ?? String(error)});
      return failed;
    }
  }
  // A5: an admitted ledger move's hold is released while no other copy runs.
  async releaseAdmittedLedgerHold(operationId, state, pass) {
    state.ledgerIncomplete = true;
    if (state.copyCount > 1) return true;
    await this.submitHoldRelease(operationId, pass);
    return this.checkpoint(pass, CHECKPOINT.AFTER_LEDGER_HOLD_RELEASE);
  }
  async admitUntilStopped(context, diagnostics) {
    const {ordered, busyPartitions, occupancy, saturatedTargets, pass} = context;
    const state = {incompleteCount: context.incompleteCount, copyCount: context.copyCount,
      ledgerIncomplete: context.ledgerIncomplete};
    let deferredLedger = false; let examinedNonLedger = false;
    for (const rawCandidate of ordered) {
      if (!this.checkpoint(pass, CHECKPOINT.CANDIDATE)) return ADMISSION_STOP.TENURE_ENDED;
      if (state.ledgerIncomplete) return ADMISSION_STOP.LEDGER_EXCLUSION;
      if (shouldDeferLedgerCandidate(rawCandidate, state)) {
        deferredLedger = true;
        continue;
      }
      examinedNonLedger = true;
      if (diagnostics) diagnostics.admissionExamined++;
      const proposal = await this.proposeCandidateIsolated(rawCandidate, context);
      if (proposal === null || proposal === CANDIDATE_FAILED) continue;
      const {candidate, operationId} = proposal;
      recordAdmittedOperation(pass, operationId); busyPartitions.add(candidate.partitionId);
      state.incompleteCount += 1;
      state.copyCount += recordAdmittedCopyOccupancy(candidate, occupancy, saturatedTargets,
        context.budgetSnapshot, context.hostedReplicaCountsByNode);
      if (candidate.placementClass === PLACEMENT_CLASS.LEDGER &&
          !(await this.releaseAdmittedLedgerHold(operationId, state, pass))) {
        return ADMISSION_STOP.LEDGER_HOLD_CHECKPOINT;
      }
      if (this.pendingTriggers.size > 0) return ADMISSION_STOP.PENDING_TRIGGER;
    }
    return exhaustedStop(deferredLedger, examinedNonLedger);
  }
  async admitOrderedCandidates(context) {
    const diagnostics = context.pass.decisionDiagnostics?.snapshot;
    if (diagnostics) diagnostics.orderedCount = context.ordered.length;
    const reason = await this.admitUntilStopped(context, diagnostics);
    if (diagnostics && reason !== ADMISSION_STOP.ORDERED_EXHAUSTED) diagnostics.stopReason = reason;
  }
  async readPassCensus(pass) {
    let census = readPlacementCensus(this.ledgerPartitionService.db);
    if (!pass.custody.reconciled) {
      census = this.reconcileUnresolvedAttemptsOnLeadershipStart(census, pass);
    }
    reconcileReleaseAttempts(this.ledgerPartitionService.db, this.uncertainEntryIds,
      this.blockedAttempts);
    return this.submitReleaseIfCopyIdle(census, pass);
  }
  passTermStartBarrier(pass) {
    const custody = pass.custody;
    if (custody.termStart === PLACEMENT_TERM_START.APPLIED) return true;
    if (!isTermStartApplied(this.ledgerPartitionService, custody.tenure)) {
      markPassWaiting(pass, CHECKPOINT.TERM_START_BARRIER); return false;
    }
    custody.termStart = PLACEMENT_TERM_START.APPLIED;
    return this.checkpoint(pass, CHECKPOINT.TERM_START_BARRIER);
  }
  async planAndAdmit(pass, census, nodeInput, nowMs) {
    const busyPartitions = new Set(census.filter((r) =>
      r.incomplete && r.entityType === UNIFIED_SERVICE_TYPE.PARTITION).map((r) => r.entityId));
    pass.decisionDiagnostics = createPlacementDecisionDiagnostics(pass, nowMs);
    const occupancy = summarizeCopyOccupancy(census, pass.decisionDiagnostics);
    recordCapacityCheck(pass);
    const storageExcludedTargets = this.readStorageExcludedTargets(nodeInput, nowMs);
    const inputsByPartition = this.readPassPartitionInputs(busyPartitions,
      promotedVoterReplicaIdsByPartition(census), pass.decisionDiagnostics);
    const hostedReplicaCountsByNode = countHostedReplicasByNode(
      inputsByPartition, nodeInput.eligibility, occupancy.copies);
    const preliminary = this.evaluatePassPartitions(inputsByPartition, nodeInput, new Set(),
      storageExcludedTargets, null, null, true, hostedReplicaCountsByNode);
    const {waitingBySource, waitingByTarget} = computeCopyWaitingDemand(preliminary,
      nodeInput.formation, nodeInput.eligibility.eligibleNodeIds, storageExcludedTargets);
    const budgetSnapshot = this.adaptiveBudgetController ?
      this.adaptiveBudgetController.evaluatePassBudgets({
        nodeInput, occupancy, waitingBySource, waitingByTarget, storageExcludedTargets, nowMs,
        recordWindow: pass.decisionDiagnostics.recordWindow,
      }) : null;
    pass.decisionDiagnostics.recordAdmissionLimits(budgetSnapshot);
    const effectiveExcludedTargets = budgetSnapshot?.hardExcludedTargets || storageExcludedTargets;
    const saturatedTargets = saturatedTargetsOf(occupancy.byTarget, budgetSnapshot,
      nodeInput.eligibility.eligibleNodeIds);
    const targetCapacityRanker = buildTargetCapacityRanker(budgetSnapshot,
      nodeInput.eligibility.eligibleNodeIds);
    const prepared = this.preparePassOrderedCandidates(nodeInput, inputsByPartition,
      saturatedTargets, effectiveExcludedTargets, targetCapacityRanker, pass.decisionDiagnostics,
      preliminary);
    recordPassEvaluations(pass, prepared);
    return this.admitOrderedCandidates({
      ordered: prepared.ordered, inputsByPartition: prepared.inputsByPartition,
      repairWaitingSourceNodeIds: prepared.repairWaitingSourceNodeIds, nodeInput,
      busyPartitions, occupancy, saturatedTargets,
      storageExcludedTargets: effectiveExcludedTargets,
      budgetSnapshot, targetCapacityRanker, hostedReplicaCountsByNode, pass,
      incompleteCount: census.filter((r) => r.incomplete).length,
      copyCount: occupancy.copies.length,
      ledgerIncomplete: census.some((r) => r.incomplete &&
        r.entityType === UNIFIED_SERVICE_TYPE.PARTITION && r.entityId === LEDGER_PARTITION_ID),
    });
  }
  async runPassSteps(pass) {
    if (!this.checkpoint(pass, CHECKPOINT.PASS_START) || !this.passTermStartBarrier(pass)) return;
    const census = await this.readPassCensus(pass);
    if (census === null || !this.checkpoint(pass, CHECKPOINT.AFTER_CENSUS)) return;
    const nowMs = this.now();
    const nodeInput = readPlacementNodeInputs(this.nodeAuthority, nowMs);
    if (nodeInput.state !== SERVE_ELIGIBILITY_STATE.READY) {
      this.nodeAuthority.scheduleRefresh(); recordNodeAuthorityWait(pass, nodeInput); return;
    }
    await this.planAndAdmit(pass, census, nodeInput, nowMs);
    completePass(pass, SERVE_ELIGIBILITY_STATE.READY);
  }
  async runPass(triggers, repeatOnly = false) {
    const pass = beginPlacementPass(this.observation, this.custody, triggers);
    try {
      await this.runPassSteps(pass);
    } catch (error) {
      recordPassFailure(pass, error); throw error;
    } finally {
      if (pass.stoppedAt === CHECKPOINT.RUNNING) pass.stoppedAt = CHECKPOINT.ABORTED;
      this.placementResyncAdmissions += resyncAdmissionsOf(pass, triggers);
      if (pass.custody && triggers.size === 1 && triggers.has(PLACEMENT_TRIGGER.SERVICES_CHANGED)) {
        const totals = pass.custody.serviceWakes.totals;
        totals.serviceOnlyPasses++; totals.serviceOnlyEvaluations += pass.evaluated;
        if (repeatOnly) {
          totals.repeatOnlyPasses++; totals.repeatOnlyEvaluations += pass.evaluated;
          totals.repeatOnlyProposals += pass.proposals;
          totals.repeatOnlyAdmissions += pass.operationIds.length;
        }
      }
      if (pass.custody === this.custody || this.custody === null) {
        if (pass.decisionDiagnostics && pass.custody === this.custody) {
          this.lastPlacementDecision = {...pass.decisionDiagnostics.snapshot,
            triggerNotifications: {...this.observation.triggerNotifications},
            passesByTrigger: {...this.observation.passesByTrigger},
            serviceWakes: {...pass.custody.serviceWakes.totals}};
        }
        this.lastPassSnapshot = Object.freeze({...placementPassSnapshot(pass,
          PLACEMENT_CLEARING_TRIGGER), ...this.blockedAttempts.snapshot()});
      }
    }
    return pass;
  }
}
const createReplicaPlacementOwner = (options) => new ReplicaPlacementOwner(options);
// The ledger's leadership sink is the owner's slot (no other owner binds
// replica_operations-p1): an occupied slot is a second scheduler, refused.
function attachReplicaPlacementOwner(options = {}) {
  const owner = createReplicaPlacementOwner(options);
  const {ledgerPartitionService} = options;
  if (!isFunction(ledgerPartitionService?.setRebalancerLeadershipSink) ||
      ledgerPartitionService.rebalancerLeadershipSink) invalidCollaborator(COLLABORATOR.LEDGER);
  ledgerPartitionService.setRebalancerLeadershipSink(owner);
  return Object.freeze({owner, ledgerPartitionService, detach() {
    if (ledgerPartitionService.rebalancerLeadershipSink === owner) {
      ledgerPartitionService.setRebalancerLeadershipSink(null);
    }
    owner.setLeader(false);
    return owner.awaitCurrentWorkIdle();
  }});
}

export {REPLICA_PLACEMENT_OWNER_COLLABORATOR_INVALID, attachReplicaPlacementOwner,
  createReplicaPlacementOwner};
