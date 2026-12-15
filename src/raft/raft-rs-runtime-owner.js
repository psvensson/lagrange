import {isDeepStrictEqual} from 'node:util';
import {readRaftDurabilityClockMs, recordRaftApplySlice, recordRaftGroupClosed, recordRaftGroupOpened, recordRaftInboundDrainTurn, recordRaftInboundEnvelopeStepped, recordRaftInboundReady, recordRaftProposalBatch} from '../diagnostics/raft-durability-census.js';
import {readStateField} from '../utils/state-field-read.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE, PARTICIPATION_GATE} from './raft-committed-membership-constants.js';
import {instantiateRaftRsCore, verifyRaftRsBinding} from './raft-rs-binding-owner.js';
import {RaftRsDurableStore} from './raft-rs-durable-store.js';
import {foldDecodedCommandsMaxHlc} from './raft-rs-snapshot-witness.js';
import {armOwnedInboundDrainTimer, cancelOwnedInboundDrainTimer, cancelOwnedRecoveryTimer, cancelOwnedResumptionTimer, createGroupInboundDrainBudget, rearmRuntimeRecoveryTimerIfIdle, scheduleHeldGroupRecoveries, scheduleOwnedRecoveryTimer, scheduleOwnedResumptionTimer, yieldInboundMacrotask} from './raft-rs-inbound-timer-custody.js';
import {RAFT_RS_RECORD_COMPATIBILITY, RAFT_RS_COMMIT_DURABILITY} from './raft-rs-durable-store-constants.js';
import {admitRaftRsMessage} from './raft-rs-ingress.js';
import {RAFT_RS_OPENING_HISTORY} from './raft-rs-opening-history-constants.js';
import {RAFT_RS_INGRESS_REFUSAL, RAFT_RS_MESSAGE_TYPE} from './raft-rs-ingress-constants.js';
import {recordInboundStepRefusal, sendMessages} from './raft-rs-peer-delivery.js';
import {INBOUND_QUEUE_FULL, clearInboundQueue, createInboundQueueState, dequeueInboundEnvelope, inboundQueueLength, queueInboundEnvelope, stepBatchableInboundResponses} from './raft-rs-inbound-queue.js';
import {answerPendingSnapshotResponse, clearStalePendingSnapshots} from './raft-rs-pending-snapshot.js';
import {openedLastIndex, persistedLastIndexAfter} from './raft-rs-local-log-guard.js';
import {applicationFailureOf, durableProgressOf, durableRecordReadFailure, enterReseedHold, hostFailure, recordReseedHold, refuseInboundStep, reportCoreTrap, reportRuntimeReplaced, reportTransferAdmissionFailure, reportWaitBoundExceeded} from './raft-rs-runtime-faults.js';
import {decideLeadershipTransfer, droppedByLeadershipTransfer, leadershipTransferInProgress, transferRefusal} from './raft-rs-leadership-transfer.js';
import {RAFT_RS_CONF_CHANGE_ENTRY_TYPES} from './raft-rs-ready-loop-constants.js';
import {RAFT_RS_INITIAL_APPLIED, RAFT_RS_READY_DRAIN_MAX_CYCLES} from './raft-rs-group-constants.js';
import {RAFT_RS_PEER_IDENTITY_RESOLUTION} from './raft-rs-peer-identity-constants.js';
import {
  CONF_STATE_NOT_ANNOUNCED, CORE_CALL_WITHOUT_HANDLE, CORE_OPERATION,
  CORE_REFUSAL_KIND, DURABLE_PROGRESS_OBSERVATION, FOLLOWER_RAFT_STATE,
  HEALTHY, INBOUND_DRAIN_DELAY_MS, INBOUND_WAKE_DEBT, ENTRY_APPLY_DURABLE_OK,
  MAX_SCHEDULED_INBOUND_DRAIN_BATCH, NO_LEADER, NO_REPLACEMENT_FAILURE,
  NO_STATUS_OBSERVATION, PERSISTENCE_ADMISSION_WAIT, RECOVERY_REQUIRED,
  REPLACING, ROLE, ROLE_LEADER, RUNTIME_COMMAND, RUNTIME_FAULT_REPORT,
  RUNTIME_EVENT, RUNTIME_PHASE, RUNTIME_REASON, RUNTIME_RESUME_DELAY_MS,
  UNHEALTHY, USABLE,
} from './raft-rs-runtime-owner-constants.js';
import {groupCoreTiming, recoveryRetryWindowMsOf, tuningOf} from './raft-rs-runtime-tuning.js';
import {
  UNSHAPED_STATUS, cachedShapedGroupStatus, collectDistinctObservationPeers,
  isStorageBearingReady, lightReadyChangesStatus, messageMayChangeLeaderProgress,
  readyChangesStatus, readyOutboundMessages,
  reseedHoldStatus, shouldAnnounceOnDrain, validateDistinctPeers,
} from './raft-rs-status-observation.js';
import {countedTick, observeCurrentAuthority} from './raft-rs-current-authority.js';
import {PROPOSE_COMMAND, finishBatchedPropose, proposeUnderSubmittedTerm, stampProposalBatch, withSubmittedTerm} from './raft-rs-proposal-term.js';
import {confChangeSettlement, evaluateTenureCatchUpOnDrain} from './raft-rs-conf-change-admission.js';
import {answerConfChangeRefusal, executeTypedConfChangeOperation, refusedConfChange} from './raft-rs-conf-change-refusal-answer.js';
import {raftRsConfStateKey} from './raft-rs-conf-state-key.js';
import {admitsReplica, createdParticipationGate, recordAppliedEntry, durableRecordIncompatible, identityUnrecorded, participationGateClosed, participationGateColumns, participationObservation, openingWithoutRecordRefusal, restoreAppliedTerm, restoredParticipationGate, recordIdentity, settleParticipationGate, snapshotAdmitsReplica, withIdentityRecord} from './raft-rs-participation-gate.js';
import {answerCommittedLearnerAction, answerCommittedMembershipCommand, projectPeerRole} from './raft-rs-committed-membership-read.js';
import {committedMembershipContext} from './raft-rs-committed-membership-context.js';
import {
  APPLY_SLICE_YIELD_BUDGET_MS, MAX_NORMAL_APPLY_SLICE, MAX_NORMAL_APPLY_SLICE_BYTES,
  WAL_CHECKPOINT_THRESHOLD_BYTES, applyCommittedEntrySliceTransaction, applyCommittedEntrySlices,
  createDeferredAfterCommitEffects, createReplicaWalCheckpointController, decodeCommittedEntrySlice,
} from './raft-rs-application-transaction-owner.js';
import {persistenceAdmitted, whenPersistenceAdmitted} from './raft-rs-persistence-admission.js';
import {deepFreeze} from './raft-operation-port.js';
import {continueTurn, createLazyTurnTail, pendingTurn, readHostAdmission, settleBatchTurn, settledTurn, turnChainValue} from './raft-rs-turn-answer.js';
import {continuePolledReadyCycle, isFailedReadyCycleResult, pollReadyCycle, runFusedTick} from './raft-rs-fused-ready.js';
import {RAFT_OPERATION_OUTCOME, RAFT_READ_INDEX_REFUSAL} from './raft-operation-port-constants.js';
import {createReadIndexState, executeReadIndexCommand, failAllReadIndexWaiters, reconcileReadIndexWaiters, recordReadyReadStates, startReadIndexCommand} from './raft-rs-read-index.js';
import {proposeMembershipTransition} from './raft-rs-membership-transition-runtime.js';

const {CORE_OK, CORE_REFUSED, CORE_FATAL, HOST_FAILURE} = RAFT_OPERATION_OUTCOME;

let core = null;
let runtimeHealth = HEALTHY;
let runtimeGeneration = 0;
// One failed replacement owns one clock and retry window, regardless of the
// next caller's group, timing or lifetime. Cleared on success or final close.
let runtimeRecovery = null;
let nextGroupKey = 1;
let actualCoreEntries = 0;
let actualCoreEntryObserver = null;
// Passive test-only native drain stage witness, never a progress driver.
let nativeInboundStageObserver = null;
const NATIVE_INBOUND_STAGE = Object.freeze({
  ACCEPTED: 'accepted', COALESCED: 'coalesced',
  REQUEST: 'request', RETRY_REQUEST: 'retry-request', CALLBACK: 'callback',
  RUNTIME_HELD: 'runtime-held',
  CLOSED_OR_EMPTY: 'closed-or-empty', PERSISTENCE_WAIT: 'persistence-wait',
  TURN_REQUEST: 'turn-request', WAIT_BOUND: 'wait-bound',
});
function reportNativeInboundStage(group, stage) {
  if (nativeInboundStageObserver === null) return;
  nativeInboundStageObserver(Object.freeze({groupId: group.groupId,
    replicaIdentity: group.replicaIdentity, stage, queued: inboundQueueLength(group),
    scheduled: group.inboundDrainScheduled}));
}
// A test's fault at the core boundary: called inside the core call's
// containment with the group, the operation and its arguments, it may throw
// as the core itself would (a WebAssembly.RuntimeError is a trap). No peer
// input can trap the core once the ingress refuses every shape raft-rs
// traps on, so the trap witnesses inject theirs here. Never set in
// production.
let coreFaultInjector = null;
const groups = new Map();
function removeRegisteredGroup(group) {
  if (groups.delete(group.key)) recordRaftGroupClosed();
}

function outcome(outcomeName, fields = {}) {
  return deepFreeze({outcome: outcomeName, ...fields});
}
const EXECUTION_USABLE_TURN = settledTurn(
  outcome(CORE_OK, {reason: RUNTIME_REASON.EXECUTION_USABLE}));
const INBOUND_ENQUEUED_OUTCOME = outcome(CORE_OK, {reason: RUNTIME_REASON.INBOUND_ENQUEUED});
const TICK_PRIMITIVE = Object.freeze(['tick', Object.freeze([])]);

// The group has no role and no leader while it is unusable: announced once,
// through the role and leader events every announcement uses, so a partition's
// leadership observation follows its port. The group's next announcement
// after it is reconstructed names its real role.
function announceNoRole(group) {
  group.tenure = null;
  failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST, runtimeGeneration);
  const before = group.lastStatus;
  if (before === null) return;
  group.lastStatus = {...before, raftState: FOLLOWER_RAFT_STATE, lead: NO_LEADER};
  if (before.raftState !== FOLLOWER_RAFT_STATE) {
    group.emit(ROLE[FOLLOWER_RAFT_STATE]);
  }
  if (before.lead !== NO_LEADER) {
    group.emit(RUNTIME_EVENT.LEADER_CHANGE, null);
  }
}

// A group's recovery record: the failure that holds it (its class: phase,
// reason, detail), the last instant that failure held the group (when it was
// recorded, when a reconstruction it caused began, or when that
// reconstruction restored the group), how many reconstructions it has cost,
// when the next one is due, and the group's durable progress as last read.
//
// Whether a failure persists is decided by time, not by where it recurs: a
// failure within one retry window of the last instant the previous one held
// the group is the same failure - whether or not a reconstruction succeeded
// in between - so its attempts accumulate and the next reconstruction waits
// one window from it. A failure later than that starts a fresh record,
// attempted at once; a record no failure renewed for a whole window is
// cleared.
function failurePersists(group, now) {
  return group.recovery !== null && (group.reconstructing === true ||
    now - group.recovery.heldAt < recoveryRetryWindowMsOf(group.timing));
}

// A fresh record's first reconstruction is due at once.
function freshRecovery(group, failure, now) {
  return {failure, heldAt: now, attempts: 0, retryNotBefore: now,
    durableProgress: durableProgressOf(group)};
}

// A host failure (persistence, application, delivery bookkeeping) is the
// failing group's alone: the group becomes RECOVERY_REQUIRED and remembers the
// failure that holds it there; no other group and not the shared core is
// affected.
function groupFailed(group, failed) {
  const now = group.timers.now();
  const failure = deepFreeze({
    phase: failed.phase,
    reason: failed.reason,
    ...(failed.detail === undefined ? {} : {detail: failed.detail}),
  });
  group.recovery = failurePersists(group, now) ? {
    ...group.recovery,
    failure,
    heldAt: now,
    retryNotBefore: now + recoveryRetryWindowMsOf(group.timing),
    durableProgress: durableProgressOf(group),
  } : freshRecovery(group, failure, now);
  group.health = RECOVERY_REQUIRED;
  failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration);
  announceNoRole(group);
  if (runtimeHealth === HEALTHY) scheduleGroupRecovery(group, retryAfterMsOf(group));
  return failed;
}

function groupHostFailure(group, phase, error) {
  return groupFailed(group, hostFailure(phase, error, true));
}

// What a group's node is opened from: its durable record when the store
// holds one (restore), its bootstrap voters when it holds none (create). A
// record that cannot be read - a missing table, SQLITE_IOERR, SQLITE_CORRUPT -
// is the group's own host failure: the group is held by it (its retry window
// engages as for any persisting failure), nothing is opened from what could
// not be read, and no other group is touched.
function readOpeningRecord(group) {
  try {
    if (group.store.recordCompatibility() ===
        RAFT_RS_RECORD_COMPATIBILITY.PRE_GATE) {
      return {ok: false, result: durableRecordIncompatible()};
    }
    const restore = group.store.hasDurableRecord(group.groupId);
    return {ok: true, restore, history: group.readOpeningHistory(),
      record: restore ? group.store.readDurableRecord(group.groupId) : null};
  } catch (error) {
    return {ok: false, result: groupHostFailure(group,
      RUNTIME_PHASE.DURABLE_RECORD_READ, durableRecordReadFailure(error))};
  }
}

// A throw the runtime did not type, contained by the group's port: the
// group's own host failure (phase unexpected-throw), recorded like any other,
// so the group is held and reconstructed from its durable record at most once
// per retry window, and answered as the held group's typed status. The record
// is written before the group's lost role is announced; an announcement that
// throws in turn leaves that record as written and is the answer's reason, so
// containing a throw never throws.
function containUnexpectedThrow(group, error) {
  const failed = hostFailure(RUNTIME_PHASE.UNEXPECTED_THROW, error, true);
  try {
    groupFailed(group, failed);
  } catch (announcementError) {
    return recoveryOutcome(group,
      String(announcementError?.message || announcementError));
  }
  return recoveryOutcome(group, failed.reason);
}

function admissionWaitOutcomes(group) {
  return {
    closed: () => outcome(CORE_REFUSED, {
      reason: RUNTIME_REASON.CLOSED, phase: RUNTIME_PHASE.READY_PERSISTENCE,
      retryable: false, recoveryRequired: false,
    }),
    exceeded: () => {
      reportWaitBoundExceeded(group,
        RUNTIME_FAULT_REPORT.PERSISTENCE_ADMISSION_BOUND_EXCEEDED, {
          phase: RUNTIME_PHASE.READY_PERSISTENCE,
          reason: RUNTIME_REASON.USER_TRANSACTION_OPEN,
        });
      return groupHostFailure(group, RUNTIME_PHASE.READY_PERSISTENCE,
        RUNTIME_REASON.USER_TRANSACTION_OPEN);
    },
  };
}

function ensureCore() {
  if (core === null) {
    core = instantiateRaftRsCore();
    runtimeGeneration += 1;
  }
}

function isCoreRefusal(error) {
  return error?.kind === CORE_REFUSAL_KIND;
}

function invokeCore(group, operation, ...args) {
  // Lifecycle admission is outside this lowest common entry point. The static
  // owner audit permits only the operation-port constructor to obtain a
  // dispatcher, and that constructor invokes it inside its private lifecycle
  // owner's execute closure.
  ensureCore();
  actualCoreEntries += 1;
  actualCoreEntryObserver?.(deepFreeze({
    sequence: actualCoreEntries,
    operation,
    groupId: group.groupId,
    runtimeGeneration,
  }));
  try {
    const parameters = CORE_CALL_WITHOUT_HANDLE.has(operation) ?
      args : [group.handle, ...args];
    coreFaultInjector?.(group.groupId, operation, args);
    const run = group.runCoreOperation?.[operation];
    const value = run ? run(() => core[operation](...parameters)) : core[operation](...parameters);
    return {ok: true, value};
  } catch (error) {
    return coreCallFailure(group, operation, args, error);
  }
}

// A core refusal is the operation's typed answer; anything else is a trap
// that fails the whole core.
function coreCallFailure(group, operation, args, error) {
  if (isCoreRefusal(error)) {
    return {
      ok: false,
      result: outcome(CORE_REFUSED, {
        reason: String(error.message || RUNTIME_REASON.CORE_REFUSED),
        phase: operation,
        retryable: false,
        recoveryRequired: false,
      }),
    };
  }
  // A trap inside replacement cannot release its synchronous barrier.
  if (runtimeHealth === REPLACING) {
    runtimeRecovery.failure = {phase: operation,
      reason: String(error?.message || error)};
  } else {
    runtimeHealth = UNHEALTHY;
    scheduleGroupRecovery(group, 0);
  }
  reportCoreTrap(group, operation, args, String(error?.message || error),
    runtimeGeneration);
  return {
    ok: false,
    result: outcome(CORE_FATAL, {
      reason: String(error?.message || error),
      phase: operation,
      retryable: true,
      recoveryRequired: true,
    }),
  };
}

// A continuation from before a core replacement, or of a group that failed
// earlier in the same operation, enters no core. A replacement restored every
// group from its durable record, so a stale continuation marks nothing.
function refusedExecution(group, expectedGeneration) {
  if (expectedGeneration !== runtimeGeneration || group.closed ||
      group.handle === null || runtimeHealth !== HEALTHY ||
      group.health === RECOVERY_REQUIRED) {
    return hostFailure(
      RUNTIME_PHASE.GENERATION_CHANGED,
      new Error(RUNTIME_REASON.GENERATION_CHANGED),
      true,
    );
  }
  return null;
}

function invokeCoreAt(group, expectedGeneration, operation, ...args) {
  const refused = refusedExecution(group, expectedGeneration);
  if (refused !== null) return {ok: false, result: refused};
  return invokeCore(group, operation, ...args);
}

// The core's create_node arguments for what readOpeningRecord read.
function createNodeArguments(group, {restore, record}) {
  const base = {
    id: group.peerId,
    peers: restore ? [] : group.bootstrap.voters,
    learners: restore ? [] : group.bootstrap.learners,
    applied: restore ? record.appliedIndex : RAFT_RS_INITIAL_APPLIED,
    ...tuningOf(group.timing),
  };
  if (!restore) {
    return base;
  }
  const snapshot = record.snapshot === null ? null : {
    ...record.snapshot,
    metadata: {
      ...record.snapshot.metadata,
      confState: BigInt(record.appliedIndex) >
          BigInt(record.snapshot.metadata.index) ?
        record.confState : record.snapshot.metadata.confState,
    },
  };
  const snapshotIndex = snapshot === null ? 0n : BigInt(snapshot.metadata.index);
  const entries = snapshotIndex > 0n ?
    record.entries.filter((entry) => BigInt(entry.index) > snapshotIndex) :
    record.entries;
  return {
    ...base,
    bootstrap: {
      confState: record.confState,
      entries,
      ...(record.hardState === null ? {} : {hardState: record.hardState}),
      ...(snapshot === null ? {} : {snapshot}),
    },
  };
}

// The participation gate an opening establishes (O1 gate): restored from the
// durable record, or created from the bootstrap; a replica that must restore
// and holds no record is refused before the core is entered (O4), and one
// whose identity provably existed before is held for a reseed by its
// lifecycle owner, durably (the open-time rule): it never opens empty.
function openingParticipationRefusal(group, opening) {
  group.tenure = null;
  group.pendingSnapshotGateOpen = false;
  if (opening.restore) {
    group.gate = withIdentityRecord(
      restoredParticipationGate(opening.record), group.identityRecorded);
    group.appliedIndex = BigInt(opening.record.appliedIndex);
    group.appliedTerm = restoreAppliedTerm(opening.record);
    const snapIdx = BigInt(opening.record.snapshot?.metadata?.index || 0);
    if (snapshotAdmitsReplica(group.gate, opening.record.confState, group.peerId, snapIdx)) {
      group.gate = {...group.gate, admissionIndex: group.appliedIndex};
      group.store.putAdmissionIndex(group.groupId, String(group.appliedIndex));
      group.pendingSnapshotGateOpen = true;
    }
    const membershipGeneration = restoredMembershipGeneration(opening.record);
    group.membershipGenerationKnown = membershipGeneration.known;
    group.membershipGenerationIndex = membershipGeneration.index;
    return null;
  }
  const refused = openingWithoutRecordRefusal(group.bootstrap, opening.history);
  if (refused !== null) {
    if (refused.reason === RUNTIME_REASON.RESEED_REQUIRED) {
      group.holdForReseed();
    }
    return refused;
  }
  group.gate = withIdentityRecord(
    createdParticipationGate(group.bootstrap, group.peerId),
    group.identityRecorded);
  group.appliedIndex = BigInt(RAFT_RS_INITIAL_APPLIED);
  group.appliedTerm = BigInt(RAFT_RS_INITIAL_APPLIED);
  group.membershipGenerationIndex = BigInt(
    group.bootstrap.membershipGenerationIndex ?? RAFT_RS_INITIAL_APPLIED);
  group.membershipGenerationKnown = true;
  return null;
}

function restoredMembershipGeneration(record) {
  const applied = BigInt(record.membershipGenerationIndex);
  const snapshot = record.snapshot?.metadata;
  if (snapshot === undefined || applied > BigInt(snapshot.index)) {
    return {known: true, index: applied};
  }
  const descriptor = snapshot.membershipGenerationIndex;
  const contradictory = descriptor !== null &&
    (BigInt(descriptor) < applied ||
      (BigInt(descriptor) === applied &&
       raftRsConfStateKey(snapshot.confState) !==
         raftRsConfStateKey(record.confState)));
  return descriptor === null || contradictory ?
    {known: false, index: applied} :
    {known: true, index: BigInt(descriptor)};
}

function anchorOpenedSnapshotState(group, opening) {
  group.persistedLastIndex = openedLastIndex(opening.restore ? opening.record : null);
  const snapIdx = opening.restore && opening.record?.snapshot?.metadata?.index;
  group.compactedSnapshotIndex = BigInt(snapIdx || RAFT_RS_INITIAL_APPLIED);
  group.pendingSnapshotPeers.clear();
  if (group.compactedSnapshotIndex <= 0n) return {ok: true};
  return invokeCore(
    group, CORE_OPERATION.PERSIST_COMMIT_INDEX, String(group.compactedSnapshotIndex));
}

function persistInitialBootstrapState(group) {
  const confState = invokeCore(group, CORE_OPERATION.CONF_STATE);
  if (!confState.ok) return confState;
  try {
    group.store.transaction(() => {
      group.store.putBootstrapAppliedState(group.groupId, confState.value,
        {...participationGateColumns(group.gate),
          membershipGenerationIndex: String(group.membershipGenerationIndex)});
      group.recordOpeningHistory();
    }, RAFT_RS_COMMIT_DURABILITY.SYNCED);
    return {ok: true};
  } catch (error) {
    return {
      ok: false,
      result: groupHostFailure(group, RUNTIME_PHASE.BOOTSTRAP_PERSISTENCE, error),
    };
  }
}

function openGroupInCurrentRuntime(group, opening) {
  group.handle = null;
  group.statusObservation = NO_STATUS_OBSERVATION;
  failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration);
  const refused = openingParticipationRefusal(group, opening);
  if (refused !== null) return refused;
  if (opening.restore && opening.history !== RAFT_RS_OPENING_HISTORY.ESTABLISHED) {
    try {
      group.store.transaction(() => group.recordOpeningHistory(),
        RAFT_RS_COMMIT_DURABILITY.SYNCED);
    } catch (error) {
      return groupHostFailure(group, RUNTIME_PHASE.BOOTSTRAP_PERSISTENCE, error);
    }
  }
  const created = invokeCore(group, 'create_node', createNodeArguments(group, opening));
  if (!created.ok) return created.result;
  group.handle = created.value;
  groupCoreTiming.recordCreated(group);
  const snapAnchored = anchorOpenedSnapshotState(group, opening);
  if (!snapAnchored.ok) return snapAnchored.result;
  // Every (re)construction and restore announces its first observed
  // configuration again: a listener's baseline must be level-correct.
  group.announcedConfStateKey = CONF_STATE_NOT_ANNOUNCED;
  group.announcedAppliedRuntimeGeneration = null;
  group.announcedAppliedIndex = null;
  if (!opening.restore) {
    const bootstrapped = persistInitialBootstrapState(group);
    if (!bootstrapped.ok) return bootstrapped.result;
  }
  group.health = USABLE;
  settleParticipationGate(group);
  return outcome(CORE_OK, {
    reason: opening.restore ? RUNTIME_REASON.RESTORED : RUNTIME_REASON.CREATED,
  });
}

// Whether a configuration names this replica as its only voter: no other
// replica can lead the group, so the replica is its group's leader as soon as
// it campaigns.
function isSoleVoter(confState, peerId) {
  return confState.voters.length === 1 && confState.voters[0] === peerId &&
    (confState.votersOutgoing || []).length === 0;
}

// A restored group resumes what it was before its runtime was replaced. The
// new core starts every group as a follower: a sole voter campaigns again at
// once (nothing else would ever make it leader, and a partition whose
// election is deferred has no tick to time out on), and every other group
// announces the role it now has, so its partition's leadership observation is
// re-synced from the core rather than left at the pre-failure leader.
function resumeAfterReconstruction(group, expectedGeneration) {
  const conf = invokeCoreAt(
    group, expectedGeneration, CORE_OPERATION.CONF_STATE);
  if (!conf.ok) {
    return settledTurn(conf.result);
  }
  // The gate from the durable record decides before the configuration does:
  // a reconstruction below it never campaigns, even as a transient sole
  // voter of a replayed configuration.
  if (group.gateOpen && isSoleVoter(conf.value, group.peerId)) {
    return campaignGroup(group, expectedGeneration);
  }
  group.resumingRuntime = false;
  const announced = announce(group, expectedGeneration);
  return settledTurn(announced.ok ?
    outcome(CORE_OK, {reason: RUNTIME_REASON.RUNTIME_RECONSTRUCTED}) :
    announced.result);
}

// The shared attempt's typed answer is also the reentrant admission fence.
// It never asks a group clock to interpret another group's retry deadline.
function runtimeRecoveryOutcome(group) {
  const recovery = runtimeRecovery;
  return outcome(HOST_FAILURE, {
    reason: recovery?.failure?.reason ??
      RUNTIME_REASON.REPLACEMENT_IN_PROGRESS,
    // No recorded failure: the replacement in progress is the phase.
    phase: recovery?.failure ? recovery.failure.phase : RUNTIME_PHASE.RUNTIME_REPLACEMENT,
    failure: recovery?.failure ?? null,
    retryAfterMs: recovery === null ? 0 :
      Math.max(0, recovery.retryNotBefore - recovery.clock.now()),
    attempts: recovery?.attempts ?? 0,
    retryable: true, recoveryRequired: true, role: null,
    groupId: group.groupId, replicaIdentity: group.replicaIdentity,
    peerId: group.peerId,
    lifecycleIncarnation: group.lifecycleIncarnation ?? null,
    groupHealth: group.health ?? null,
    runtimeGeneration, runtimeHealth,
  });
}

// Discarding a core invalidates ALL its handles and cached usable answers
// before a loader, store, reporter or announcement can call back into a port.
function invalidateRuntimeGroups() {
  for (const group of groups.values()) {
    group.handle = null;
    group.statusObservation = NO_STATUS_OBSERVATION;
    group.pendingRuntimeResume = null;
    group.resumingRuntime = false;
    cancelOwnedResumptionTimer(group);
    cancelOwnedRecoveryTimer(group);
    group.health = RECOVERY_REQUIRED;
    failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration);
  }
}

function failedRuntimeReplacement(trigger, failure) {
  invalidateRuntimeGroups();
  const windowMs = recoveryRetryWindowMsOf(trigger.timing);
  runtimeRecovery.failure = {phase: failure.phase, reason: failure.reason};
  runtimeRecovery.retryNotBefore = runtimeRecovery.clock.now() + windowMs;
  scheduleGroupRecovery(trigger, windowMs);
  return runtimeRecoveryOutcome(trigger);
}

// A record proven absent or incompatible is not a fresh bootstrap. Use the
// existing durable reseed owner; unreadable/busy storage stays a group hold.
function openingForReplacement(group) {
  if (group.closed || group.reseedHold !== null) return null;
  if (!persistenceAdmitted(group)) {
    groupHostFailure(group, RUNTIME_PHASE.READY_PERSISTENCE,
      RUNTIME_REASON.USER_TRANSACTION_OPEN);
    return null;
  }
  const opening = readOpeningRecord(group);
  if (!opening.ok && opening.result.outcome === HOST_FAILURE) return null;
  if (!opening.ok || !opening.restore) {
    enterReseedHold(group, opening.ok ? outcome(CORE_REFUSED, {
      reason: RUNTIME_REASON.DURABLE_RECORD_MISSING,
      phase: RUNTIME_PHASE.DURABLE_RECORD_READ,
      retryable: false, recoveryRequired: true,
    }) : opening.result);
    failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.GATE_CLOSED, runtimeGeneration);
    announceNoRole(group);
    return null;
  }
  return opening;
}

// This is the existing group's continuation, not a second reconstruction.
// Consume it once in that group's own turn; old Ready work drains first and
// is fenced by its old runtime generation. Never wait for another group's
// queue while holding the shared replacement barrier.
function resumeRuntimeGroup(group) {
  cancelOwnedResumptionTimer(group);
  cancelOwnedRecoveryTimer(group);
  const expectedGeneration = group.pendingRuntimeResume;
  if (expectedGeneration !== runtimeGeneration || group.closed) {
    return settledTurn(hostFailure(RUNTIME_PHASE.GENERATION_CHANGED,
      RUNTIME_REASON.GENERATION_CHANGED, true));
  }
  group.pendingRuntimeResume = null;
  group.health = USABLE;
  group.resumingRuntime = true;
  const finish = (result) => {
    group.resumingRuntime = false;
    if (result.outcome !== CORE_OK && runtimeHealth === HEALTHY &&
        group.health !== RECOVERY_REQUIRED) {
      groupFailed(group, hostFailure(result.phase, result.reason, true));
    }
    // The shared runtime's successful resumption is the existing owner
    // transition that can discharge an accepted wake consumed by its barrier.
    // This re-enters the ONE inbound scheduler, never a recovery-side driver.
    if (result.outcome === CORE_OK && runtimeHealth === HEALTHY &&
        expectedGeneration === runtimeGeneration && !group.closed &&
        group.inboundWakeDebt === INBOUND_WAKE_DEBT.SHARED_RUNTIME) {
      if (inboundQueueLength(group) > 0) {
        scheduleInboundDrain(group);
      }
      group.inboundWakeDebt = INBOUND_WAKE_DEBT.NONE;
    }
    return result;
  };
  try {
    const resumed = continueTurn(drainReady(group, expectedGeneration, 0, false),
      (drained) => drained.outcome === CORE_OK ?
        resumeAfterReconstruction(group, expectedGeneration) :
        settledTurn(drained));
    return continueTurn(resumed, (result) => settledTurn(finish(result)));
  } catch (error) {
    return settledTurn(containUnexpectedThrow(group, error));
  }
}

// Closing during a replacement records an obligation without entering the
// new core from a callback. The driver frees any newly created handle before
// publishing HEALTHY and removes only that exact registered generation.
function releaseClosedReplacementGroups() {
  for (const group of groups.values()) {
    if (!group.closed) continue;
    if (group.handle !== null) {
      const freed = invokeCore(group, 'free');
      if (!freed.ok) return freed.result;
    }
    group.handle = null;
    removeRegisteredGroup(group);
  }
  return outcome(CORE_OK);
}

// An old Ready's completion must itself make no new-generation core entry.
// When its queue is occupied, schedule the owed resumption on the next owned
// clock turn after that queue settles, not inside the old completion's
// microtask chain. A genuine intervening operation can consume the same
// pending generation; close/replacement/resumption cancel the timer.
function scheduleRuntimeResumption(group, generation) {
  scheduleOwnedResumptionTimer(group, RUNTIME_RESUME_DELAY_MS,
    () => !group.closed && generation === runtimeGeneration &&
      group.pendingRuntimeResume === generation,
    runScheduledRecovery, containUnexpectedThrow);
}

// Reopen every registered group in the replacement core, collecting each
// restored group. Answers the shared attempt's failure (a trap, or a failure
// a callback recorded), or null once every group is accounted for.
function restoreGroupsIntoNewCore(trigger, restoredGroups) {
  for (const group of [...groups.values()]) {
    try {
      const opening = openingForReplacement(group);
      if (opening === null || group.closed) continue;
      const restored = openGroupInCurrentRuntime(group, opening);
      if (restored.outcome === CORE_FATAL) return failedRuntimeReplacement(trigger, restored);
      if (restored.outcome !== CORE_OK) {
        groupHostFailure(group, restored.phase, restored.reason);
        continue;
      }
      group.health = RECOVERY_REQUIRED;
      group.recovery = null;
      group.pendingRuntimeResume = runtimeGeneration;
      restoredGroups.push(group);
    } catch (error) {
      containUnexpectedThrow(group, error);
    }
    if (runtimeRecovery.failure !== NO_REPLACEMENT_FAILURE) {
      return failedRuntimeReplacement(trigger, runtimeRecovery.failure);
    }
  }
  return null;
}

// An attempt that never published HEALTHY leaves the runtime UNHEALTHY and
// drops closed groups; with no group left there is nothing to recover.
function settleAbandonedReplacement() {
  if (runtimeHealth !== REPLACING) return;
  runtimeHealth = UNHEALTHY;
  for (const group of groups.values()) {
    if (group.closed) removeRegisteredGroup(group);
  }
  if (groups.size === 0) {
    core = null; runtimeRecovery = null; runtimeHealth = HEALTHY;
  }
}

// Every restored group other than the trigger gets its resumption on its own
// clock; any live group left held during replacement gets its recovery timer.
function scheduleRestoredResumptions(trigger, restoredGroups, generation) {
  for (const group of restoredGroups) {
    if (group === trigger || group.closed ||
        group.pendingRuntimeResume !== generation) continue;
    scheduleRuntimeResumption(group, generation);
  }
  if (runtimeHealth === HEALTHY && generation === runtimeGeneration) {
    scheduleHeldGroupRecoveries(groups, RECOVERY_REQUIRED, retryAfterMsOf, scheduleGroupRecovery);
  }
}

// Account for every registered group while the barrier is closed. A host or
// native refusal holds only its group; a trap aborts the shared attempt and
// invalidates even handles already rebuilt in that attempt.
function replaceRuntime(trigger) {
  if (runtimeHealth === REPLACING) return settledTurn(runtimeRecoveryOutcome(trigger));
  if (runtimeRecovery !== null && runtimeRecovery.clock.now() < runtimeRecovery.retryNotBefore) {
    rearmRuntimeRecoveryTimerIfIdle(groups, trigger, runtimeRecovery, scheduleGroupRecovery);
    return settledTurn(runtimeRecoveryOutcome(trigger));
  }
  runtimeRecovery ??= {clock: trigger.timers,
    windowMs: recoveryRetryWindowMsOf(trigger.timing),
    retryNotBefore: 0, failure: NO_REPLACEMENT_FAILURE, attempts: 0};
  runtimeRecovery.attempts += 1;
  runtimeRecovery.failure = NO_REPLACEMENT_FAILURE;
  runtimeHealth = REPLACING;
  invalidateRuntimeGroups();
  core = null;
  const restoredGroups = [];
  try {
    ensureCore();
    const restoreFailure = restoreGroupsIntoNewCore(trigger, restoredGroups);
    if (restoreFailure !== null) return settledTurn(restoreFailure);
    const released = releaseClosedReplacementGroups();
    if (released.outcome !== CORE_OK) {
      return settledTurn(failedRuntimeReplacement(trigger, released));
    }
    reportRuntimeReplaced(trigger, {runtimeGeneration,
      groupsRestored: restoredGroups.filter((group) => !group.closed).length,
      failure: null});
    // Reporters are callbacks too: account for their closes before reopening.
    const finalRelease = releaseClosedReplacementGroups();
    if (finalRelease.outcome !== CORE_OK) {
      return settledTurn(failedRuntimeReplacement(trigger, finalRelease));
    }
    runtimeHealth = HEALTHY;
    runtimeRecovery = null;
  } catch (error) {
    return settledTurn(failedRuntimeReplacement(trigger,
      hostFailure(RUNTIME_PHASE.RUNTIME_REPLACEMENT, error, true)));
  } finally {
    settleAbandonedReplacement();
  }
  const generation = runtimeGeneration;
  scheduleRestoredResumptions(trigger, restoredGroups, generation);
  return triggerAnswerAfterReplacement(trigger, generation);
}

// The trigger's own answer once the replacement published `generation`.
// A callback may already have resumed the trigger or trapped the new core.
function triggerAnswerAfterReplacement(trigger, generation) {
  if (runtimeHealth !== HEALTHY || generation !== runtimeGeneration) {
    return settledTurn(hostFailure(RUNTIME_PHASE.GENERATION_CHANGED,
      RUNTIME_REASON.GENERATION_CHANGED, true));
  }
  if (trigger.pendingRuntimeResume !== null) return resumeRuntimeGroup(trigger);
  return settledTurn(trigger.health === RECOVERY_REQUIRED ?
    recoveryOutcome(trigger, trigger.recovery?.failure?.reason ??
      RUNTIME_REASON.RECOVERY_DEFERRED) :
    outcome(CORE_OK, {reason: RUNTIME_REASON.RUNTIME_RECONSTRUCTED}));
}

function retryAfterMsOf(group) {
  return group.recovery === null ? 0 :
    Math.max(0, group.recovery.retryNotBefore - group.timers.now());
}

// The typed answer of a group held by its host failure: the failure that
// holds it, how many reconstructions it has cost, and when the next one is
// due; and what a status has, as observations - the runtime generation and
// peer it runs under and its durable progress as last read. The group has no
// role while it is held.
function recoveryOutcome(group, reason, retryAfterMs = retryAfterMsOf(group)) {
  const recovery = group.recovery || {failure: null, attempts: 0,
    durableProgress: {state: DURABLE_PROGRESS_OBSERVATION.NOT_READ}};
  return outcome(HOST_FAILURE, {
    reason,
    phase: readStateField(recovery.failure?.phase),
    failure: recovery.failure,
    retryAfterMs,
    attempts: recovery.attempts,
    retryable: true,
    recoveryRequired: true,
    role: null,
    groupId: group.groupId,
    replicaIdentity: group.replicaIdentity,
    peerId: group.peerId,
    lifecycleIncarnation: group.lifecycleIncarnation,
    groupHealth: group.health,
    runtimeHealth,
    runtimeGeneration,
    durableProgress: recovery.durableProgress,
  });
}

function insideRetryWindow(group) {
  return group.recovery !== null &&
    group.timers.now() < group.recovery.retryNotBefore;
}

// A reconstruction's end. A group usable again keeps its record: its real
// role was announced by its resumption, and a failure within one window of
// now is the same failure. One that failed again is held one window from
// that failure: as recorded when it failed during the attempt, or from now
// for a failure the core answered.
function settleReconstruction(group, attemptedAt, result) {
  const now = group.timers.now();
  if (result.outcome === CORE_OK && group.health !== RECOVERY_REQUIRED) {
    group.recovery = {...group.recovery, heldAt: now};
    cancelOwnedRecoveryTimer(group);
    return outcome(CORE_OK, {reason: RUNTIME_REASON.GROUP_RECONSTRUCTED});
  }
  group.health = RECOVERY_REQUIRED;
  if (group.recovery.retryNotBefore <= attemptedAt) {
    group.recovery = {
      ...group.recovery,
      heldAt: now,
      retryNotBefore: now + recoveryRetryWindowMsOf(group.timing),
      durableProgress: durableProgressOf(group),
    };
  }
  if (runtimeHealth === HEALTHY) scheduleGroupRecovery(group, retryAfterMsOf(group));
  // A core outcome other than a host failure (a refusal, a trap) is answered
  // as it is; otherwise the group is held by the failure it recorded.
  return result.outcome === CORE_OK || result.outcome === HOST_FAILURE ?
    recoveryOutcome(group, group.recovery.failure?.reason ?? result.reason) :
    result;
}

function recoveryNeeded(group) {
  return !group.closed && group.reseedHold === null &&
    (runtimeHealth !== HEALTHY || group.health === RECOVERY_REQUIRED ||
      group.pendingRuntimeResume !== null);
}

function runScheduledRecovery(group) {
  const turn = group.admitScheduledEntry(() =>
    enqueue(group, () => ensureExecution(group)));
  if (!turn.settled) turn.pending.catch((error) => containUnexpectedThrow(group, error));
}

function scheduleGroupRecovery(group, delayMs) {
  scheduleOwnedRecoveryTimer(group, delayMs, recoveryNeeded,
    runScheduledRecovery, containUnexpectedThrow);
}

// A host failure of one group reconstructs that group alone, in the current
// core: its node is freed (a freed or missing handle is no error), created
// again from its durable record, drained (the committed entries its failure
// left unapplied are applied first), and resumed - a sole voter campaigns,
// any other group announces its role. The runtime generation does not change
// and no other group is touched. Inside the retry window the answer is a
// typed deferral and nothing enters the core; while a user session holds the
// connection nothing enters the core either, and the answer names the session
// with the store's admission poll as the time to retry on.
function finishReconstructionTurn(group, turn) {
  if (turn.settled) {
    group.reconstructing = false;
    return turn;
  }
  return pendingTurn(turn.pending.catch(
    (error) => containUnexpectedThrow(group, error),
  ).finally(() => {
    group.reconstructing = false;
  }));
}

function runReconstruction(group, attemptedAt) {
  const freed = group.handle === null ? null : invokeCore(group, 'free');
  if (freed !== null && !freed.ok && freed.result.outcome === CORE_FATAL) {
    return settledTurn(freed.result);
  }
  group.handle = null;
  const opening = readOpeningRecord(group);
  const restored = opening.ok ? openGroupInCurrentRuntime(group, opening) :
    opening.result;
  const expectedGeneration = runtimeGeneration;
  const resumed = restored.outcome !== CORE_OK ? settledTurn(restored) :
    continueTurn(drainReady(group, expectedGeneration), (drained) =>
      drained.outcome === CORE_OK ?
        resumeAfterReconstruction(group, expectedGeneration) :
        settledTurn(drained));
  return continueTurn(resumed, (result) => settledTurn(
    expectedGeneration !== runtimeGeneration || group.closed ?
      hostFailure(RUNTIME_PHASE.GENERATION_CHANGED,
        RUNTIME_REASON.GENERATION_CHANGED, true) :
      settleReconstruction(group, attemptedAt, result)));
}

function reconstructGroup(group) {
  if (insideRetryWindow(group)) {
    if (runtimeHealth === HEALTHY && group.recoveryTimer === null) {
      scheduleGroupRecovery(group, Math.max(1, Math.ceil(retryAfterMsOf(group))));
    }
    return settledTurn(recoveryOutcome(group, RUNTIME_REASON.RECOVERY_DEFERRED));
  }
  if (!persistenceAdmitted(group)) {
    scheduleGroupRecovery(group, PERSISTENCE_ADMISSION_WAIT.POLL_INTERVAL_MS);
    return settledTurn(
      recoveryOutcome(group, RUNTIME_REASON.USER_TRANSACTION_OPEN,
        PERSISTENCE_ADMISSION_WAIT.POLL_INTERVAL_MS));
  }
  // The failure held the group until this attempt began.
  const attemptedAt = group.timers.now();
  group.reconstructing = true;
  group.recovery = {...group.recovery, heldAt: attemptedAt,
    retryNotBefore: attemptedAt, attempts: group.recovery.attempts + 1};
  try {
    return finishReconstructionTurn(group,
      runReconstruction(group, attemptedAt));
  } catch (error) {
    try {
      return settledTurn(containUnexpectedThrow(group, error));
    } finally {
      group.reconstructing = false;
    }
  }
}

function forgetExpiredRecovery(group) {
  if (group.recovery !== null && !failurePersists(group, group.timers.now())) {
    group.recovery = null;
  }
}

function resolveCompactedAppliedTerm(group, record, appliedIdx, snapshotIndex) {
  const term = appliedIdx > snapshotIndex ?
    RaftRsDurableStore.readLogEntryTermIn(group.store.db, group.groupId, String(appliedIdx)) : null;
  return term !== null ? BigInt(term) : restoreAppliedTerm(record);
}

function applyCompactedSyncMetadata(group, record, snapshotIndex) {
  group.compactedSnapshotIndex = snapshotIndex;
  if (snapshotIndex > group.persistedLastIndex) group.persistedLastIndex = snapshotIndex;
  const appliedIdx = BigInt(record.appliedIndex) > snapshotIndex ?
    BigInt(record.appliedIndex) : snapshotIndex;
  const admitted = snapshotAdmitsReplica(group.gate, record.confState, group.peerId, snapshotIndex);
  if (admitted) group.store.putAdmissionIndex(group.groupId, String(appliedIdx));
  const confChanged = raftRsConfStateKey(record.confState) !== group.announcedConfStateKey;
  if (appliedIdx <= group.appliedIndex && !admitted && !confChanged) return ENTRY_APPLY_DURABLE_OK;
  if (appliedIdx > group.appliedIndex) {
    group.appliedTerm = resolveCompactedAppliedTerm(group, record, appliedIdx, snapshotIndex);
  }
  recordAppliedEntry(group, appliedIdx, admitted);
  return announce(group, runtimeGeneration);
}

function syncCompactedStorage(group) {
  const snapshotIndex = group.store.readSnapshotIndex(group.groupId);
  if (snapshotIndex <= group.compactedSnapshotIndex) return null;
  let record;
  try {
    record = group.store.readDurableMetadata(group.groupId);
  } catch (error) {
    return groupHostFailure(group, RUNTIME_PHASE.DURABLE_RECORD_READ,
      durableRecordReadFailure(error));
  }
  const compacted = invokeCore(group, CORE_OPERATION.COMPACT_LOG, String(snapshotIndex));
  if (!compacted.ok) return compacted.result;
  const confUpdated = invokeCore(group, CORE_OPERATION.SET_CONF_STATE, record.confState);
  if (!confUpdated.ok) return confUpdated.result;
  const applied = applyCompactedSyncMetadata(group, record, snapshotIndex);
  return applied.ok ? null : applied.result;
}

function ensureExecution(group) {
  if (group.reseedHold !== null) return settledTurn(recordReseedHold(group));
  if (runtimeHealth !== HEALTHY) return replaceRuntime(group);
  if (group.pendingRuntimeResume !== null) return resumeRuntimeGroup(group);
  if (group.health === RECOVERY_REQUIRED) {
    if (group.recovery === null) group.recovery = freshRecovery(group, null, group.timers.now());
    return reconstructGroup(group);
  }
  forgetExpiredRecovery(group);
  const synced = syncCompactedStorage(group);
  if (synced !== null) return settledTurn(synced);
  return EXECUTION_USABLE_TURN;
}

function releaseTurn(group, turn) {
  if (group.tail === turn) group.tail = null;
}

// One turn at a time (lazy Promise allocation on synchronous uncontended turns).
function enqueue(group, work) {
  const run = () => turnChainValue(work());
  if (group.tail !== null) {
    const queued = group.tail.then(run, run);
    const token = queued.finally(() => releaseTurn(group, token));
    group.tail = token;
    return pendingTurn(token);
  }
  const syncTurn = createLazyTurnTail();
  const finishTurn = () => {
    syncTurn.finish();
    releaseTurn(group, syncTurn);
  };
  group.tail = syncTurn;
  let answered;
  try {
    answered = work();
  } catch (error) {
    finishTurn();
    throw error;
  }
  if (!answered.settled) return pendingTurn(answered.pending.finally(finishTurn));
  finishTurn();
  return answered;
}

// ConfState held after applying a committed entry. A joiner opens at bootstrap
// index j (C_j, itself a learner); entries <= j are history already in C_j, so
// replaying them onto C_j would walk invalid configurations (e.g., zero voters).
function foldedIntoBootstrap(group, entry) {
  return group.gate !== null && group.gate.bootstrapIndex > 0n &&
    BigInt(entry.index) <= group.gate.bootstrapIndex;
}

function resolveCommittedEntryConfState(group, expectedGeneration, entry) {
  if (RAFT_RS_CONF_CHANGE_ENTRY_TYPES.includes(entry.entryType)) {
    const decoded = invokeCoreAt(group, expectedGeneration,
      'decode_conf_change_entry', entry.entryType, entry.data);
    if (!decoded.ok) return decoded;
    const membershipContext = committedMembershipContext(decoded.value);
    if (foldedIntoBootstrap(group, entry)) {
      // Replay origin provenance without replaying historical ConfState over C_j.
      return {...invokeCoreAt(group, expectedGeneration, CORE_OPERATION.CONF_STATE),
        membershipContext};
    }
    const applied = invokeCoreAt(group, expectedGeneration, 'apply_conf_change', decoded.value);
    if (!applied.ok) return applied;
    const set = invokeCoreAt(group, expectedGeneration, 'set_conf_state', applied.value);
    if (!set.ok) return set;
    return {...applied, decoded: decoded.value, membershipContext};
  }
  return invokeCoreAt(group, expectedGeneration, CORE_OPERATION.CONF_STATE);
}

// Refused committed conf-change resolution becomes this group's application
// failure (held/reconstructed); core traps or stale generations stay as-is.
function unresolvedCommittedEntry(group, failed) {
  return failed.outcome === CORE_REFUSED ?
    groupHostFailure(group, RUNTIME_PHASE.APPLICATION,
      {message: failed.reason, detail: {coreOperation: failed.phase}}) :
    failed;
}

function applyEntrySliceFailure(group, error) {
  return {ok: false, result: groupHostFailure(group, RUNTIME_PHASE.APPLICATION,
    applicationFailureOf(error))};
}

function resolveEntryConfStateOrFailure(group, expectedGeneration, entry) {
  try {
    return resolveCommittedEntryConfState(group, expectedGeneration, entry);
  } catch (error) {
    return applyEntrySliceFailure(group, error);
  }
}

function applyEntrySliceDurablyOrFailure({group, entries, resolvedConfState,
  nextMembershipGeneration, admitted, runAfterCommitEffects = group.runAfterCommitEffects}) {
  const startMs = readRaftDurabilityClockMs();
  const tailIndex = BigInt(entries[entries.length - 1].index);
  const decodedEntries = decodeCommittedEntrySlice(entries);
  const sliceMaxHlc = foldDecodedCommandsMaxHlc(decodedEntries);
  try {
    group.store.withAppliedSliceMaxHlc(
      group.groupId, group.appliedIndex, tailIndex, sliceMaxHlc,
      () => applyCommittedEntrySliceTransaction({
        store: group.store, groupId: group.groupId, entries, decodedEntries,
        confState: resolvedConfState.value,
        membershipGenerationIndex: String(nextMembershipGeneration),
        applyCommittedEntry: group.applyCommittedEntry, admitted,
        committedMembershipContext: resolvedConfState.membershipContext || null,
        applyCommittedMembershipContext: group.applyCommittedMembershipContext,
        runApplySlice: group.runApplySlice, runAfterCommitEffects,
      }));
    recordRaftApplySlice(entries.length, readRaftDurabilityClockMs() - startMs);
    return ENTRY_APPLY_DURABLE_OK;
  } catch (error) {
    group.applyTransactionRolledBack?.();
    return applyEntrySliceFailure(group, error);
  }
}

function applyCommittedSlice(group, gen, slice, runAfterCommitEffects) {
  const lead = slice[0];
  const resolvedConfState = resolveEntryConfStateOrFailure(group, gen, lead);
  if (!resolvedConfState.ok) {
    return {ok: false, result: unresolvedCommittedEntry(group, resolvedConfState.result)};
  }
  const {decoded} = resolvedConfState;
  const leadIdx = BigInt(lead.index);
  const admitted = admitsReplica(group.gate, decoded, group.peerId, leadIdx);
  if (decoded !== undefined) {
    group.confChangeEntriesApplied = (group.confChangeEntriesApplied ?? 0) + 1;
  }
  const prior = group.membershipGenerationIndex;
  const nextGen = decoded !== undefined && !foldedIntoBootstrap(group, lead) && leadIdx > prior ?
    leadIdx : prior;
  const applyFailure = applyEntrySliceDurablyOrFailure({
    group, entries: slice, resolvedConfState, nextMembershipGeneration: nextGen, admitted,
    runAfterCommitEffects,
  });
  if (!applyFailure.ok) return {ok: false, result: applyFailure.result};
  group.membershipGenerationIndex = nextGen;
  if (decoded !== undefined) group.membershipGenerationKnown = true;
  const tail = slice[slice.length - 1];
  group.appliedTerm = BigInt(tail.term);
  recordAppliedEntry(group, BigInt(tail.index), admitted);
  return {ok: true};
}
const ENTRIES_APPLIED_OK = outcome(CORE_OK, {reason: RUNTIME_REASON.ENTRIES_APPLIED});
const READY_ADVANCED_OK = outcome(CORE_OK, {reason: 'ready-advanced'});
const DRAINED_OK = outcome(CORE_OK, {reason: RUNTIME_REASON.DRAINED});
function applyEntries(group, gen, entries, runAfterCommitEffects) {
  return applyCommittedEntrySlices({
    entries, maxNormalSlice: MAX_NORMAL_APPLY_SLICE, maxSliceBytes: MAX_NORMAL_APPLY_SLICE_BYTES,
    maxTurnMs: APPLY_SLICE_YIELD_BUDGET_MS, clockSource: group.providedTimeSource,
    applySlice: (slice) => applyCommittedSlice(group, gen, slice, runAfterCommitEffects),
    beforeResumedSlice: (resume) => {
      const refused = refusedExecution(group, gen);
      if (refused !== null) return settledTurn(refused);
      return whenPersistenceAdmitted(group, () => {
        const stillRefused = refusedExecution(group, gen);
        return stillRefused !== null ? settledTurn(stillRefused) : resume();
      }, admissionWaitOutcomes(group));
    },
    onComplete: () => ENTRIES_APPLIED_OK,
  });
}
function persistMemCommitIndex(group, expectedGeneration, lightValue) {
  return group.compactedSnapshotIndex > 0n || lightValue.commitIndex === undefined ?
    ENTRY_APPLY_DURABLE_OK : invokeCoreAt(group, expectedGeneration,
      CORE_OPERATION.PERSIST_COMMIT_INDEX, lightValue.commitIndex);
}
const LIGHT_READY_PERSISTENCE_PHASE = 'light-ready-persistence';
function persistLightCommitOrFail(group, pendingCommit, phase = LIGHT_READY_PERSISTENCE_PHASE) {
  try {
    const write = () => group.store.putCommitIndex(group.groupId, pendingCommit);
    if (group.runPutCommitIndex) group.runPutCommitIndex(write); else write();
    return null;
  } catch (error) {
    return groupHostFailure(group, phase, error);
  }
}
function applyLightEntries(group, gen, entries, pendingCommit, coalesce,
  phase = LIGHT_READY_PERSISTENCE_PHASE, runAfterCommitEffects = undefined) {
  const apply = () => applyEntries(group, gen, entries, runAfterCommitEffects);
  try {
    return coalesce ?
      group.store.withCoalescedCommitIndex(group.groupId, pendingCommit, apply) : apply();
  } catch (error) {
    return settledTurn(groupHostFailure(group, phase, error));
  }
}

function finishLightReady(group, expectedGeneration, lightValue) {
  const {pendingCommit, coalesce} = group.store.planLightCommitPersistence(
    group.groupId, lightValue, persistenceAdmitted(group));
  if (pendingCommit !== null && !coalesce) {
    const failed = persistLightCommitOrFail(group, pendingCommit);
    if (failed !== null) return settledTurn(failed);
  }
  const memCommitted = persistMemCommitIndex(group, expectedGeneration, lightValue);
  if (!memCommitted.ok) {
    if (coalesce) persistLightCommitOrFail(group, pendingCommit);
    return settledTurn(memCommitted.result);
  }
  return continueTurn(sendMessages(group, lightValue.messages), () => whenPersistenceAdmitted(
    group, () => continueTurn(applyLightEntries(group, expectedGeneration,
      lightValue.committedEntries, pendingCommit, coalesce), (lightApplied) => {
      if (lightApplied.outcome !== CORE_OK) return settledTurn(lightApplied);
      const advanced = invokeCoreAt(group, expectedGeneration, 'advance_apply');
      return settledTurn(advanced.ok ? READY_ADVANCED_OK : advanced.result);
    }), admissionWaitOutcomes(group)));
}
function advanceReadyAppend(group, expectedGeneration, drainState) {
  const light = invokeCoreAt(group, expectedGeneration, 'advance_append');
  if (!light.ok) return settledTurn(light.result);
  if (drainState && lightReadyChangesStatus(light.value)) drainState.readyChanged = true;
  return finishLightReady(group, expectedGeneration, light.value);
}
function canSendCoalescedOutbound(group, gen, commitIndex, applied) {
  return !group.closed && gen === runtimeGeneration && runtimeHealth === HEALTHY &&
    (applied.outcome === CORE_OK || applied.phase === RUNTIME_PHASE.APPLICATION) &&
    group.store.isCommitIndexPersisted(group.groupId, commitIndex);
}
function continueCoalescedApplied(group, gen, next, applied) {
  if (!canSendCoalescedOutbound(group, gen, next.commitIndex, applied)) {
    next.deferred?.flush();
    return settledTurn(applied);
  }
  return continueTurn(sendMessages(group, next.outbound), () => {
    next.deferred?.flush();
    return applied.outcome !== CORE_OK ? settledTurn(applied) : next.admit(next.advance);
  });
}
function finishReady(group, gen, ready, drainState, coalesceCommit = null) {
  const readyPhase = RUNTIME_PHASE.READY_PERSISTENCE;
  if (isStorageBearingReady(ready)) {
    const persisted = invokeCoreAt(group, gen, 'persist_ready');
    if (!persisted.ok) {
      if (coalesceCommit !== null) persistLightCommitOrFail(group, coalesceCommit, readyPhase);
      return settledTurn(persisted.result);
    }
  }
  const outbound = readyOutboundMessages(ready);
  const advance = () => advanceReadyAppend(group, gen, drainState);
  const admit = (work) => whenPersistenceAdmitted(group, work, admissionWaitOutcomes(group));
  const deferred = coalesceCommit !== null && outbound !== null ?
    createDeferredAfterCommitEffects(group.runAfterCommitEffects) : null;
  const continuation = coalesceCommit !== null ?
    continueTurn(applyLightEntries(group, gen, ready.committedEntries,
      coalesceCommit, true, readyPhase, deferred?.collect), (applied) => continueCoalescedApplied(
      group, gen, {outbound, admit, advance, commitIndex: coalesceCommit, deferred}, applied)) :
    continueTurn(sendMessages(group, outbound), () => admit(() =>
      continueTurn(applyEntries(group, gen, ready.committedEntries), (applied) =>
        (applied.outcome !== CORE_OK ? settledTurn(applied) : advance()))));
  return continuation.settled ? continuation : pendingTurn(continuation.pending.catch((error) => {
    deferred?.flush();
    return groupHostFailure(group, RUNTIME_PHASE.READY_DRAIN, error);
  }));
}

function syncTakenSnapshot(group, expectedGeneration, snapshot) {
  if (snapshot === undefined) return ENTRY_APPLY_DURABLE_OK;
  const generation = snapshot.membershipGenerationIndex;
  group.membershipGenerationKnown = generation !== undefined && generation !== null;
  if (group.membershipGenerationKnown) group.membershipGenerationIndex = BigInt(generation);
  const snapIdx = BigInt(snapshot.index || RAFT_RS_INITIAL_APPLIED);
  if (snapIdx > 0n) group.compactedSnapshotIndex = snapIdx;
  if (snapIdx <= group.appliedIndex) return ENTRY_APPLY_DURABLE_OK;
  const set = snapshot.confState ? invokeCoreAt(group, expectedGeneration,
    CORE_OPERATION.SET_CONF_STATE, snapshot.confState) : ENTRY_APPLY_DURABLE_OK;
  if (!set.ok) return set;
  const admitted = snapshotAdmitsReplica(group.gate, snapshot.confState, group.peerId, snapIdx);
  group.store.putAppliedState(group.groupId, String(snapIdx), snapshot.confState,
    undefined, group.membershipGenerationKnown ? String(group.membershipGenerationIndex) : null);
  if (admitted) group.store.putAdmissionIndex(group.groupId, String(snapIdx));
  group.appliedTerm = BigInt(snapshot.term);
  recordAppliedEntry(group, snapIdx, admitted);
  return ENTRY_APPLY_DURABLE_OK;
}

function finishDrained(group, expectedGeneration, announceOnDrain, state) {
  const refused = refusedExecution(group, expectedGeneration);
  if (refused !== null) return settledTurn(refused);
  if (!announceOnDrain) return settledTurn(DRAINED_OK);
  const failed = finishAnnounceOnDrain(group, expectedGeneration, state);
  if (failed !== null) return settledTurn(failed);
  reconcileReadIndexWaiters({
    group, expectedGeneration, runtimeHealth, runtimeGeneration, invokeCoreAt,
  });
  return settledTurn(DRAINED_OK);
}
function processReadyCycle(group, expectedGeneration, ready, drainState) {
  if (drainState?.inbound === true) recordRaftInboundReady();
  if (drainState && readyChangesStatus(ready)) drainState.readyChanged = true;
  let coalesceCommitIndex = null;
  try {
    const persisted = group.store.persistOrDeferReady(
      group.groupId, ready, persistenceAdmitted(group));
    if (persisted.coalesced) coalesceCommitIndex = persisted.commitIndex;
    group.walCheckpoint.observePersistedReady(ready);
    const snapSynced = syncTakenSnapshot(group, expectedGeneration, ready.snapshot?.metadata);
    if (!snapSynced.ok) return {done: true, result: snapSynced.result};
    group.persistedLastIndex = persistedLastIndexAfter(group.persistedLastIndex, ready);
  } catch (error) {
    return {done: true, result: groupHostFailure(group, RUNTIME_PHASE.READY_PERSISTENCE, error)};
  }
  recordReadyReadStates(group, ready, {runtimeHealth, runtimeGeneration});
  return {done: false, hasMoreReady: true, finished: finishReady(
    group, expectedGeneration, ready, drainState, coalesceCommitIndex)};
}
function finishAnnounceOnDrain(group, expectedGeneration, state) {
  const mustAnnounce = shouldAnnounceOnDrain(group, {
    expectedGeneration, runtimeHealth, runtimeGeneration,
    participation: participationObservation(group.gate, group.appliedIndex),
    readyChanged: state.readyChanged, steppedLeaderProgress: state.steppedLeaderProgress,
  });
  group.resumingRuntime = false;
  if (mustAnnounce) {
    const announced = announce(group, expectedGeneration);
    return announced.ok ? null : announced.result;
  }
  const observation = group.statusObservation;
  return validateDistinctPeers(group, observation.distinctPeers,
    (error) => groupHostFailure(group, RUNTIME_PHASE.ADDRESS_RESOLUTION, error));
}
function drainReady(group, expectedGeneration, startCycles = 0,
  announceOnDrain = true, drainState = null) {
  const state = drainState ?? {readyChanged: true, steppedLeaderProgress: false};
  const onFastReadStates = (g, p) =>
    recordReadyReadStates(g, p, {runtimeHealth, runtimeGeneration});
  for (let cycles = startCycles; cycles < RAFT_RS_READY_DRAIN_MAX_CYCLES; cycles += 1) {
    const cycle = pollReadyCycle({group, expectedGeneration, state, persistenceAdmitted,
      invokeCoreAt, processReadyCycle, onFastReadStates});
    if (cycle.drained) return finishDrained(group, expectedGeneration, announceOnDrain, state);
    if (cycle.done) return settledTurn(cycle.result);
    if (!cycle.finished.settled) {
      return continuePolledReadyCycle(cycle, {
        onContinue: () => drainReady(group, expectedGeneration, cycles + 1, announceOnDrain, state),
        onDrained: () => finishDrained(group, expectedGeneration, announceOnDrain, state),
      });
    }
    if (isFailedReadyCycleResult(cycle.finished.result)) return cycle.finished;
    if (!cycle.hasMoreReady) {
      return finishDrained(group, expectedGeneration, announceOnDrain, state);
    }
  }
  reportWaitBoundExceeded(group, RUNTIME_FAULT_REPORT.READY_DRAIN_BOUND_EXCEEDED,
    {cycles: RAFT_RS_READY_DRAIN_MAX_CYCLES, maxCycles: RAFT_RS_READY_DRAIN_MAX_CYCLES});
  return settledTurn(hostFailure(
    RUNTIME_PHASE.READY_DRAIN, new Error(RUNTIME_REASON.READY_DRAIN_BOUND_EXCEEDED),
  ));
}

// The leader a role change announces. A leader this replica's registry never
// reserved is announced without an identity (the status names it UNRESERVED);
// only a registry that cannot be read is a host failure.
function semanticLeaderIdentity(group, lead) {
  if (lead === NO_LEADER) {
    return null;
  }
  try {
    const identity = group.resolvePeerIdentity(lead);
    return identity.status === RAFT_RS_PEER_IDENTITY_RESOLUTION.RESERVED ?
      identity.replicaIdentity : null;
  } catch (error) {
    groupHostFailure(group, RUNTIME_PHASE.ADDRESS_RESOLUTION, error);
    return null;
  }
}

function announcePendingGateAndCatchUp(group, now, observed) {
  if (group.pendingSnapshotGateOpen && group.gateOpen) {
    group.pendingSnapshotGateOpen = false;
    group.emit(PARTICIPATION_GATE.GATE_OPENED,
      participationObservation(group.gate, group.appliedIndex));
  }
  evaluateTenureCatchUpOnDrain(
    group, now, observed.ok ? observed.value.confState : null);
}

function announce(group, expectedGeneration) {
  const status = invokeCoreAt(group, expectedGeneration, 'status');
  if (!status.ok) return {ok: false, result: status.result};
  const now = status.value;
  const before = group.lastStatus;
  const observed = settleStatusObservation(group, expectedGeneration, now);
  if (!observed.ok) return observed;
  group.lastStatus = now;
  reconcileReadIndexWaiters({
    group, expectedGeneration, runtimeHealth, runtimeGeneration, rawStatus: now, invokeCoreAt,
  });
  clearStalePendingSnapshots(group, now);
  announcePendingGateAndCatchUp(group, now, observed);
  announceAppliedProgress(group, expectedGeneration, observed);
  if (before && now.raftState !== before.raftState) {
    group.emit(ROLE[now.raftState] || ROLE[0]);
  }
  if (before && now.term !== before.term) {
    group.emit(RUNTIME_EVENT.TERM_CHANGE, Number(now.term));
  }
  if (before && now.lead !== before.lead) {
    group.emit(RUNTIME_EVENT.LEADER_CHANGE, semanticLeaderIdentity(group, now.lead));
  }
  announceMembership(group, observed.value, now);
  const settlement = confChangeSettlement({before, now,
    confChangeEntries: group.confChangeEntriesApplied ?? 0,
    appliedIndex: group.appliedIndex});
  group.confChangeEntriesApplied = 0;
  if (settlement !== null) group.emit(RUNTIME_EVENT.CONF_CHANGE_APPLIED, settlement);
  if (observed.changed && group.hasListeners?.(RUNTIME_EVENT.STATUS_CHANGED)) {
    const shaped = readStatusObserved(group);
    if (shaped.settled && shaped.result.outcome === CORE_OK) {
      group.emit(RUNTIME_EVENT.STATUS_CHANGED, shaped.result);
    }
  }
  return {ok: true};
}

function announceAppliedProgress(group, expectedGeneration, observed) {
  if (!observed.ok ||
      (group.announcedAppliedRuntimeGeneration === expectedGeneration &&
        observed.value.appliedIndex <= group.announcedAppliedIndex)) return;
  group.announcedAppliedRuntimeGeneration = expectedGeneration;
  group.announcedAppliedIndex = observed.value.appliedIndex;
  group.emit(RUNTIME_EVENT.APPLIED_PROGRESS);
}

// The configuration's voter-bearing and learner parts as one comparable key.
// The applied ConfState is announced when it differs from the one last
// announced, and first after every (re)construction: the transition the core
// itself applied, never a prediction or a row.
function announceMembership(group, {confState, appliedIndex}, status) {
  const key = raftRsConfStateKey(confState);
  if (key === group.announcedConfStateKey) return;
  group.announcedConfStateKey = key;
  group.emit(RUNTIME_EVENT.MEMBERSHIP_CHANGED, {
    confState,
    commitIndex: Number(status.commit),
    appliedIndex,
    role: projectPeerRole(confState, group.peerId),
  });
}

// The core's facts about a group (raw status and configuration); shaping them
// is separate, so recording them resolves no address.
function readGroupObservation(group, expectedGeneration, rawStatus = null) {
  const status = rawStatus === null ?
    invokeCoreAt(group, expectedGeneration, 'status') :
    {ok: true, value: rawStatus};
  if (!status.ok) return status;
  const conf = invokeCoreAt(
    group, expectedGeneration, CORE_OPERATION.CONF_STATE);
  if (!conf.ok) return conf;
  const distinctPeers = collectDistinctObservationPeers(group, status.value, conf.value);
  const failed = validateDistinctPeers(group, distinctPeers,
    (error) => groupHostFailure(group, RUNTIME_PHASE.ADDRESS_RESOLUTION, error));
  if (failed !== null) return {ok: false, result: failed};
  // The applied index is the runtime's own, read in the same turn as the
  // configuration: the index whose apply left the core holding it (commit
  // may run ahead of it), never the core's status.applied.
  return {ok: true, value: {status: status.value, confState: conf.value, distinctPeers,
    ...observedParticipation(group),
    // The persisted last index of this same observation (the last entry or
    // snapshot the store wrote), so a reader can tell an applied log from
    // one with entries still to apply.
    lastIndex: group.persistedLastIndex,
    // The term of the last entry this replica applied (or of the snapshot it
    // installed), read in the same turn as its applied index.
    appliedTerm: group.appliedTerm,
    configurationKey: raftRsConfStateKey(conf.value),
    membershipGenerationIndex: group.membershipGenerationKnown ?
      Number(group.membershipGenerationIndex) : null,
    lifecycleIncarnation: group.lifecycleIncarnation,
    runtimeHealth, runtimeGeneration,
    peerDeliveryEpoch: group.peerDeliveryEpoch,
    inboundRefusalEpoch: group.inboundRefusalEpoch}};
}

// One applied index per observation: the participation gate's, recorded with
// the configuration it was applied at (the REPLACE witness and the
// MEMBERSHIP_CHANGED announcement read the same value).
function observedParticipation(group) {
  const participation = participationObservation(group.gate,
    group.appliedIndex);
  return {participation, appliedIndex: participation.appliedIndex};
}

function readGroupStatus(group, expectedGeneration) {
  const observed = settleStatusObservation(group, expectedGeneration);
  return observed.ok ? readStatusObserved(group).result : observed.result;
}

// Every turn settle point (announce) records the core's raw facts once
// without resolving peer addresses, reusing the cached shaped status object.
function settleStatusObservation(group, expectedGeneration, rawStatus = null) {
  const observed = readGroupObservation(group, expectedGeneration, rawStatus);
  if (!observed.ok) return observed;
  const nextObservation = (group.leaderTicksSinceStatusRead = 0, observed.value);
  if (group.statusObservation !== NO_STATUS_OBSERVATION &&
      isDeepStrictEqual(group.statusObservation, nextObservation)) {
    return {ok: true, value: group.statusObservation, changed: false};
  }
  return {ok: true, value: (group.statusObservation = nextObservation), changed: true};
}

// readStatus answers from the owner's last settled immutable observation with
// live health and lifecycle state: never enters the core, never queues work,
// and never initiates recovery or runtime replacement.
function readStatusNow(group) {
  if (runtimeHealth !== HEALTHY) {
    return settledTurn(runtimeRecoveryOutcome(group));
  }
  if (group.reseedHold !== null) {
    return settledTurn(reseedHoldStatus(group, runtimeHealth, runtimeGeneration));
  }
  if (group.health === RECOVERY_REQUIRED || group.resumingRuntime ||
      group.pendingRuntimeResume !== null) {
    return settledTurn(recoveryOutcome(group, RUNTIME_REASON.RECOVERY_DEFERRED));
  }
  return readStatusObserved(group);
}

function readStatusObserved(group) {
  const observation = group.statusObservation;
  if (observation === NO_STATUS_OBSERVATION) {
    return settledTurn(recoveryOutcome(group, RUNTIME_REASON.RECOVERY_DEFERRED));
  }
  return settledTurn(cachedShapedGroupStatus(group, observation,
    (error) => hostFailure(RUNTIME_PHASE.ADDRESS_RESOLUTION, error, true)));
}

function campaignGroup(group, expectedGeneration) {
  if (!group.gateOpen) return settledTurn(participationGateClosed());
  const status = invokeCoreAt(group, expectedGeneration, 'status');
  if (!status.ok) return settledTurn(status.result);
  const conf = invokeCoreAt(group, expectedGeneration, CORE_OPERATION.CONF_STATE);
  if (!conf.ok) return settledTurn(conf.result);
  if (!conf.value.voters.includes(group.peerId) ||
      conf.value.learners.includes(group.peerId) || status.value.promotable !== true) {
    return settledTurn(outcome(CORE_REFUSED, {reason: RUNTIME_REASON.NOT_ACTIVE_VOTER,
      phase: RUNTIME_PHASE.CAMPAIGN_ELIGIBILITY, retryable: false, recoveryRequired: false}));
  }
  const campaigned = invokeCoreAt(group, expectedGeneration, 'campaign');
  return campaigned.ok ? drainReady(group, expectedGeneration) : settledTurn(campaigned.result);
}
function probeRefusal(reason) {
  return outcome(CORE_REFUSED, {reason, phase: RUNTIME_PHASE.PROGRESS_PROBE,
    retryable: false, recoveryRequired: false});
}
function configuredPeerOf(group, confState, replicaIdentity) {
  return [...confState.voters, ...confState.learners].find((id) =>
    id !== group.peerId && group.resolvePeerIdentity(id).replicaIdentity === replicaIdentity);
}
function driveOneHeartbeat(group, expectedGeneration) {
  const heartbeatTicks = (group.createdCoreTuning || tuningOf(group.timing)).heartbeatTick;
  for (let tick = 0; tick < heartbeatTicks; tick += 1) {
    const ticked = invokeCoreAt(group, expectedGeneration, 'tick');
    if (!ticked.ok) return settledTurn(ticked.result);
    const hasReady = invokeCoreAt(group, expectedGeneration, 'has_ready');
    if (!hasReady.ok) return settledTurn(hasReady.result);
    if (hasReady.value) break;
  }
  return drainReady(group, expectedGeneration);
}
function probePeerProgress(group, expectedGeneration, replicaIdentity) {
  const observed = readGroupObservation(group, expectedGeneration);
  if (!observed.ok) return settledTurn(observed.result);
  const {status, confState} = observed.value;
  const peerId = configuredPeerOf(group, confState, replicaIdentity);
  if (peerId === undefined) return settledTurn(probeRefusal(RUNTIME_REASON.NOT_A_PEER));
  if (ROLE[status.raftState] !== ROLE_LEADER) {
    return settledTurn(probeRefusal(RUNTIME_REASON.NOT_LEADER));
  }
  const progress = (status.progress || []).find((item) => String(item?.id) === String(peerId));
  const matched = BigInt(progress?.matched ?? RAFT_RS_INITIAL_APPLIED);
  const matchIndex = Number(matched);
  if (matched >= BigInt(status.commit)) {
    return settledTurn(outcome(CORE_OK, {reason: RUNTIME_REASON.PROGRESS_OBSERVED, matchIndex}));
  }
  return continueTurn(driveOneHeartbeat(group, expectedGeneration), (result) =>
    settledTurn(result.outcome === CORE_OK ?
      outcome(CORE_OK, {reason: RUNTIME_REASON.PROGRESS_PROBE_SENT, matchIndex}) : result));
}

// The leadership transfer: the core's status and configuration are read,
// the request is decided against them (a request the core would ignore is a
// typed refusal and nothing is stepped), and the accepted one is stepped as
// the MsgTransferLeader raft-rs's own transfer_leader steps - a local message
// whose sender is the transferee - and its Ready drained, all in this one
// queued turn. The answer is acceptance; completion is the role and leader
// events the drains announce.
function transferLeadership(group, expectedGeneration, command) {
  if (command.admitExecution) {
    // The host predicate receives neither the command nor the native group.
    // Observe native authority after it returns, after the inbound drain.
    const admission = readHostAdmission(command.admitExecution);
    if (!admission.admitted) {
      // A failed placement read cannot authorize a transfer; its error is reported.
      if (admission.threw) reportTransferAdmissionFailure(group, admission.error);
      return settledTurn(transferRefusal(RUNTIME_REASON.PLACEMENT_WITHDRAWN, true));
    }
  }
  const observed = readGroupObservation(group, expectedGeneration);
  if (!observed.ok) {
    return settledTurn(observed.result);
  }
  const decision = decideLeadershipTransfer(
    group.peerId, observed.value, command);
  if (decision.answer !== undefined) {
    return settledTurn(decision.answer);
  }
  const stepped = invokeCoreAt(group, expectedGeneration, 'step', {
    msgType: RAFT_RS_MESSAGE_TYPE.TRANSFER_LEADER,
    from: decision.transferee,
    to: group.peerId,
  });
  if (!stepped.ok) {
    return settledTurn(stepped.result);
  }
  return continueTurn(drainReady(group, expectedGeneration), (drained) =>
    settledTurn(drained.outcome === CORE_OK ? decision.accepted : drained));
}

// A proposal the core refused: dropped by a running leadership transfer (read
// from the core in the same turn) it is the retryable transfer-in-progress
// answer; any other refusal - the port's named submitting-leadership refusal
// is none of the core's - is answered as given.
function answerRefusedProposal(group, expectedGeneration, refused) {
  if (refused.outcome !== CORE_REFUSED) {
    return refused;
  }
  const observed = readGroupObservation(group, expectedGeneration);
  return observed.ok &&
    droppedByLeadershipTransfer(refused, observed.value) ?
    leadershipTransferInProgress(refused.phase) : refused;
}

// A refused conf change, answered after the hand-off REMOVES_LEADER needs.
function answerGroupConfChangeRefusal(group, expectedGeneration, refused) {
  return answerConfChangeRefusal(refused, (transfer) =>
    transferLeadership(group, expectedGeneration, transfer));
}

const COMMAND_OPERATION = Object.freeze({
  [RUNTIME_COMMAND.READ_COMMITTED_MEMBERSHIP]: (group, command, generation) =>
    settledTurn(answerCommittedLearnerAction(group,
      readGroupStatus(group, generation), command.query)),
  [RUNTIME_COMMAND.CAMPAIGN]: (group, command, generation) =>
    campaignGroup(group, generation),
  [RUNTIME_COMMAND.DRAIN_INBOUND]: () =>
    settledTurn(outcome(CORE_OK, {reason: RUNTIME_REASON.INBOUND_DRAINED})),
  [RUNTIME_COMMAND.PROBE_PEER_PROGRESS]: (group, command, generation) =>
    probePeerProgress(group, generation, command.replicaIdentity),
  [RUNTIME_COMMAND.TRANSFER_LEADERSHIP]: (group, command, generation) =>
    transferLeadership(group, generation, command.transfer),
  [RUNTIME_COMMAND.PROPOSE_MEMBERSHIP_TRANSITION]:
    (group, command, generation) =>
      proposeMembershipTransition({
        group, expectedGeneration: generation, command: command.transition,
        runtimeGeneration, invokeCoreAt,
        leaderReplicaIdOf: semanticLeaderIdentity, answerRefusedProposal,
        answerConfChangeRefusal: answerGroupConfChangeRefusal, drainReady,
      }),
  [RUNTIME_COMMAND.READ_INDEX]: (group, command, generation) =>
    startReadIndexCommand({
      group, waiter: command.waiter, expectedGeneration: generation,
      runtimeHealth, runtimeGeneration, invokeCoreAt, drainReady,
    }),
});
const PROPOSE_CONF_CHANGE = 'propose-conf-change';
const TICK_COMMAND = 'tick';
const PROPOSAL_COMMANDS = new Set([PROPOSE_COMMAND, PROPOSE_CONF_CHANGE]);

// What the closed participation gate refuses (O1: a replica not yet
// admitted may not campaign or serve): every proposal, and a tick that could
// campaign. A tick of a core that is not promotable - a gated joiner is a
// learner of its own configuration until the AddNode that opens its gate is
// applied - enters the core: raft-rs advances its election timer and never
// campaigns it (tick_election returns before MsgHup), so its view of time,
// and the check-quorum lease built on it, never freezes. A gated core that
// is promotable (a record written before joiners opened as learners) keeps
// the refusal: ticked, it would campaign.
function gatedCommandRefusal(group, command, expectedGeneration) {
  if (command.type !== TICK_COMMAND) {
    return participationGateClosed();
  }
  const status = invokeCoreAt(group, expectedGeneration, 'status');
  if (!status.ok) {
    return status.result;
  }
  return status.value.promotable === false ? null : participationGateClosed();
}

// While the opening's prior-existence fact is not durable (verifier N3) no
// tick, proposal, campaign, transfer or probe enters the core.
const COMMANDS_BEFORE_IDENTITY_RECORD = new Set([RUNTIME_COMMAND.DRAIN_INBOUND]);

function settlePrimitiveInvocation(group, command, expectedGeneration, invoked) {
  if (command.type === PROPOSE_COMMAND) recordRaftProposalBatch(1);
  if (invoked.ok) return drainReady(group, expectedGeneration);
  return settledTurn(PROPOSAL_COMMANDS.has(command.type) ?
    answerRefusedProposal(group, expectedGeneration, invoked.result) : invoked.result);
}
function executePrimitiveCommand(group, command, expectedGeneration, primitive) {
  if (command.type === TICK_COMMAND) {
    return runFusedTick({
      group, expectedGeneration, persistenceAdmitted, invokeCoreAt,
      processReadyCycle, finishDrained, drainReady,
      onFastReadStates: (target, polled) =>
        recordReadyReadStates(target, polled, {runtimeHealth, runtimeGeneration}),
    });
  }
  if (command.type === PROPOSE_COMMAND && command.extraBatch?.length > 0) {
    return finishBatchedPropose({
      first: command, extraBatch: command.extraBatch,
      core: (name, ...values) => invokeCoreAt(group, expectedGeneration, name, ...values),
      answerRefused: (refused) => answerRefusedProposal(group, expectedGeneration, refused),
      drainReady: () => drainReady(group, expectedGeneration),
      recordBatch: recordRaftProposalBatch,
    });
  }
  return settlePrimitiveInvocation(group, command, expectedGeneration,
    invokePrimitive(group, expectedGeneration, command, primitive));
}
// A proposal enters the core only under its submitted term (raft-rs-proposal-term.js).
function invokePrimitive(group, expectedGeneration, command, [operation, args]) {
  const core = (name, ...values) => invokeCoreAt(group, expectedGeneration, name, ...values);
  if (command.type !== PROPOSE_COMMAND) return core(operation, ...args);
  return proposeUnderSubmittedTerm(core, command);
}
function resolvePrimitiveCommand(command) {
  if (command.type === 'tick') return TICK_PRIMITIVE;
  if (command.type === 'propose') return ['propose', [command.bytes]];
  return command.type === PROPOSE_CONF_CHANGE ? ['propose_conf_change_v2', [command.change]] : null;
}
function performCommand(group, command, expectedGeneration) {
  if (!group.identityRecorded && !COMMANDS_BEFORE_IDENTITY_RECORD.has(command.type)) {
    return settledTurn(identityUnrecorded());
  }
  if (Object.hasOwn(COMMAND_OPERATION, command.type)) {
    return COMMAND_OPERATION[command.type](group, command, expectedGeneration);
  }
  const primitive = resolvePrimitiveCommand(command);
  if (primitive && !group.gateOpen) {
    const refused = gatedCommandRefusal(group, command, expectedGeneration);
    if (refused !== null) return settledTurn(refused);
  }
  if (!primitive) {
    return settledTurn(outcome(CORE_REFUSED, {
      reason: RUNTIME_REASON.UNKNOWN_OPERATION,
      phase: RUNTIME_PHASE.DISPATCH, retryable: false, recoveryRequired: false,
    }));
  }
  if (command.type === PROPOSE_CONF_CHANGE && command.typedOperation !== undefined) {
    return executeTypedConfChangeOperation({
      group, expectedGeneration, operation: command.typedOperation,
      submittedTerm: command.submittedTerm, invokeCoreAt,
      leaderReplicaIdOf: semanticLeaderIdentity,
      answerGroupConfChangeRefusal, answerRefusedProposal, drainReady,
    });
  }
  const refused = command.type === PROPOSE_CONF_CHANGE ?
    refusedConfChange({group, expectedGeneration, change: command.change,
      submittedTerm: command.submittedTerm, invokeCoreAt,
      leaderReplicaIdOf: semanticLeaderIdentity}) : null;
  if (refused !== null) return answerGroupConfChangeRefusal(group, expectedGeneration, refused);
  return executePrimitiveCommand(group, command, expectedGeneration, primitive);
}

function acknowledgePendingSnapshot(group, expectedGeneration, message) {
  const ackMessage = answerPendingSnapshotResponse(group, message);
  if (ackMessage === null) return null;
  const ack = invokeCoreAt(group, expectedGeneration, 'step', ackMessage);
  return !ack.ok && ack.result.outcome !== CORE_REFUSED ? ack.result : null;
}

const INBOUND_SKIPPED = Object.freeze({done: false, stepped: false});
const INBOUND_STEPPED = Object.freeze({done: false, stepped: true});
function stepSingleInboundEnvelope(group, expectedGeneration, envelope) {
  if (refuseInboundStep(group, envelope, expectedGeneration) !== null) {
    if (group.reseedHold !== null) {
      failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.GATE_CLOSED, runtimeGeneration);
      return {done: true, stepped: false, result: group.reseedHold};
    }
    return (group.shapedStatus = UNSHAPED_STATUS), INBOUND_SKIPPED;
  }
  const snapFailure = acknowledgePendingSnapshot(group, expectedGeneration, envelope.message);
  if (snapFailure !== null) return {done: true, stepped: false, result: snapFailure};
  recordRaftInboundEnvelopeStepped();
  const {ok, result} = invokeCoreAt(group, expectedGeneration, 'step', envelope.message);
  if (!ok) {
    if (result.outcome !== CORE_REFUSED) return {done: true, stepped: false, result};
    recordInboundStepRefusal(group, envelope, result);
  }
  return INBOUND_STEPPED;
}

function stepInboundBatch(group, expectedGeneration, firstEnvelope, budget) {
  let steppedLeaderProgress = messageMayChangeLeaderProgress(firstEnvelope.message, group);
  const first = stepSingleInboundEnvelope(group, expectedGeneration, firstEnvelope);
  if (first.done || !first.stepped) return first;
  const batchFailure = stepBatchableInboundResponses(
    group, firstEnvelope, budget,
    () => group.identityRecorded && refusedExecution(group, expectedGeneration) === null,
    (env) => stepSingleInboundEnvelope(group, expectedGeneration, env),
    (env) => {
      if (messageMayChangeLeaderProgress(env.message, group)) steppedLeaderProgress = true;
    },
  );
  return batchFailure ?? {done: false, ready: drainReady(group, expectedGeneration, 0, true, {
    readyChanged: false, steppedLeaderProgress, inbound: true,
  })};
}

function stopDrain(group, value) {
  group.draining = false;
  return value;
}

function finishDrain(group, expectedGeneration, continuation) {
  const refused = refusedExecution(group, expectedGeneration);
  return stopDrain(group, refused !== null ? settledTurn(refused) : continuation());
}

function continueInboundAfterAsync(group, expectedGeneration, budget, continuation,
  pending, onResume) {
  return pendingTurn(pending.then((result) => {
    if (result !== undefined && result.outcome !== CORE_OK) return stopDrain(group, result);
    onResume();
    return turnChainValue(drainInbound(group, expectedGeneration, budget, continuation));
  }, (error) => {
    group.draining = false;
    throw error;
  }));
}

function drainInbound(group, expectedGeneration, budget, continuation) {
  group.draining = true;
  try {
    while (budget.canContinue()) {
      const refused = refusedExecution(group, expectedGeneration);
      if (refused !== null) return stopDrain(group, settledTurn(refused));
      if (!group.identityRecorded) {
        clearInboundQueue(group);
        break;
      }
      if (budget.shouldYieldMacrotask()) {
        return continueInboundAfterAsync(group, expectedGeneration, budget, continuation,
          yieldInboundMacrotask(), () => budget.onMacrotaskYield());
      }
      budget.consume();
      const envelope = dequeueInboundEnvelope(group);
      const stepResult = stepInboundBatch(group, expectedGeneration, envelope, budget);
      if (stepResult.done) return stopDrain(group, settledTurn(stepResult.result));
      const {ready} = stepResult;
      if (ready !== undefined && !ready.settled) {
        const waitEpoch = budget.beforeAsyncWait();
        return continueInboundAfterAsync(group, expectedGeneration, budget, continuation,
          ready.pending, () => budget.onAsyncResume(waitEpoch));
      }
      if (ready !== undefined && ready.result.outcome !== CORE_OK) return stopDrain(group, ready);
    }
    return finishDrain(group, expectedGeneration, continuation);
  } catch (error) {
    group.draining = false;
    throw error;
  }
}

function perform(group, command) {
  // While a user transaction holds the connection nothing enters the core:
  // every command is a typed, retryable deferral that leaves the group usable.
  if (!persistenceAdmitted(group)) {
    return settledTurn(hostFailure(
      RUNTIME_PHASE.READY_PERSISTENCE, RUNTIME_REASON.USER_TRANSACTION_OPEN));
  }
  return continueTurn(ensureExecution(group), (ready) => {
    if (ready.outcome !== CORE_OK) return settledTurn(ready);
    const expectedGeneration = runtimeGeneration;
    const initialQueueLength = inboundQueueLength(group);
    if (initialQueueLength === 0) {
      const refused = refusedExecution(group, expectedGeneration);
      return refused !== null ? settledTurn(refused) :
        performCommand(group, command, expectedGeneration);
    }
    recordRaftInboundDrainTurn(initialQueueLength);
    return drainInbound(group, expectedGeneration, createGroupInboundDrainBudget({
      clockSource: group.timers, queueLength: initialQueueLength,
      isScheduledDrain: command.type === RUNTIME_COMMAND.DRAIN_INBOUND,
      maxBatchSteps: MAX_SCHEDULED_INBOUND_DRAIN_BATCH, passBudget: command.passBudget ?? null,
      hasQueuedInbound: () => inboundQueueLength(group) > 0,
    }), () => performCommand(group, command, expectedGeneration));
  });
}

// Scheduled drain enters the group's queue on its own clock (never inside a
// sender's Ready and never acting as a tick). While a user transaction holds
// the connection, envelopes stay queued and retry on the bounded poll timer.
function armInboundWake(group, delayMs) {
  group.inboundDrainScheduled = true;
  try {
    armOwnedInboundDrainTimer(group, delayMs, (b) => runScheduledInboundDrain(group, b));
  } catch (error) {
    group.inboundDrainScheduled = false;
    throw error;
  }
}

function scheduleInboundDrain(group) {
  if (group.inboundDrainScheduled) {
    reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.COALESCED);
    return;
  }
  reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.REQUEST);
  armInboundWake(group, INBOUND_DRAIN_DELAY_MS);
}

function retryInboundDrainWhenAdmitted(group) {
  if (group.inboundDrainDeadline === null) {
    group.inboundDrainDeadline =
      group.timers.now() + PERSISTENCE_ADMISSION_WAIT.BOUND_MS;
  }
  if (group.timers.now() >= group.inboundDrainDeadline) {
    reportWaitBoundExceeded(group,
      RUNTIME_FAULT_REPORT.INBOUND_DRAIN_ADMISSION_BOUND_EXCEEDED, {
        elapsedMs: group.timers.now() -
          (group.inboundDrainDeadline - PERSISTENCE_ADMISSION_WAIT.BOUND_MS),
        queuedInbound: inboundQueueLength(group),
      });
    group.inboundDrainDeadline = null;
    reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.WAIT_BOUND);
    return;
  }
  reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.RETRY_REQUEST);
  armInboundWake(group, PERSISTENCE_ADMISSION_WAIT.POLL_INTERVAL_MS);
}

function rescheduleRemainingInboundDrain(group, result) {
  if (!group.closed && inboundQueueLength(group) > 0 && !group.inboundDrainScheduled) {
    if (runtimeHealth !== HEALTHY) {
      group.inboundWakeDebt = INBOUND_WAKE_DEBT.SHARED_RUNTIME;
    } else if (result.outcome === CORE_OK) {
      scheduleInboundDrain(group);
    } else if (result.reason === RUNTIME_REASON.USER_TRANSACTION_OPEN &&
        group.health === USABLE) {
      if (persistenceAdmitted(group)) {
        scheduleInboundDrain(group);
      } else {
        retryInboundDrainWhenAdmitted(group);
      }
    }
  }
  return settledTurn(result);
}

function runScheduledInboundDrain(group, passBudget = null) {
  group.inboundDrainScheduled = false;
  reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.CALLBACK);
  if (group.closed || inboundQueueLength(group) === 0) {
    group.inboundWakeDebt = INBOUND_WAKE_DEBT.NONE;
    group.inboundDrainDeadline = null;
    reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.CLOSED_OR_EMPTY);
    return;
  }
  if (runtimeHealth !== HEALTHY) {
    // A shared core rebuild temporarily excludes this exact accepted group.
    // The resumption owner reoffers its wake after publishing healthy.
    group.inboundWakeDebt = INBOUND_WAKE_DEBT.SHARED_RUNTIME;
    group.inboundDrainDeadline = null;
    reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.RUNTIME_HELD);
    return;
  }
  if (!persistenceAdmitted(group)) {
    reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.PERSISTENCE_WAIT);
    retryInboundDrainWhenAdmitted(group);
    return;
  }
  group.inboundDrainDeadline = null;
  reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.TURN_REQUEST);
  const finished = group.admitScheduledEntry(() =>
    continueTurn(
      enqueue(group, () => perform(group, {type: RUNTIME_COMMAND.DRAIN_INBOUND, passBudget})),
      (result) => rescheduleRemainingInboundDrain(group, result),
    ));
  if (!finished.settled) {
    finished.pending.catch(() => undefined);
  }
}

function runProposalBatchTurn(group, first, rest, firstDeferred) {
  const turn = !persistenceAdmitted(group) || group.closed ?
    perform(group, first) : perform(group, {...first, extraBatch: rest});
  return settleBatchTurn(rest, firstDeferred, turn);
}

function drainQueuedProposalBatch(group) {
  const batch = group.queuedProposals.splice(0, group.queuedProposals.length);
  if (batch.length === 0) return settledTurn(null);
  const [first, ...rest] = batch;
  return runProposalBatchTurn(group, first, rest, first.deferred);
}

function executeProposeBatch(group, command) {
  const {first, rest} = stampProposalBatch(group, command);
  if (group.tail !== null) {
    const firstDeferred = Promise.withResolvers();
    const wasEmpty = group.queuedProposals.length === 0;
    group.queuedProposals.push({...first, deferred: firstDeferred}, ...rest);
    if (wasEmpty) enqueue(group, () => drainQueuedProposalBatch(group));
    return pendingTurn(firstDeferred.promise);
  }
  return enqueue(group, () => runProposalBatchTurn(group, first, rest, null));
}

function settleReplacingCommand(group, command, type) {
  const refused = runtimeRecoveryOutcome(group);
  if (type === RUNTIME_COMMAND.PROPOSE_BATCH) {
    for (const item of command.extraBatch) item.deferred.resolve(refused);
  }
  return settledTurn(refused);
}

// A status read and non-LEARNER_ACTION committed-membership reads answer from
// the settled observation without queueing; every other command takes the turn.
function executeCommand(group, command) {
  const type = command?.type;
  if (type === RUNTIME_COMMAND.READ_STATUS) return readStatusNow(group);
  if (type === RUNTIME_COMMAND.READ_COMMITTED_MEMBERSHIP &&
      command.purpose !== COMMITTED_MEMBERSHIP_READ_PURPOSE.LEARNER_ACTION) {
    return continueTurn(readStatusNow(group), (status) =>
      settledTurn(answerCommittedMembershipCommand(group, status, command)));
  }
  if (type === RUNTIME_COMMAND.READ_INDEX) {
    return executeReadIndexCommand({
      group, request: command.request, runtimeHealth,
      getRuntimeGeneration: () => runtimeGeneration, enqueue, perform,
    });
  }
  if (runtimeHealth === REPLACING) return settleReplacingCommand(group, command, type);
  if (type === RUNTIME_COMMAND.PROPOSE_BATCH) return executeProposeBatch(group, command);
  if (type === PROPOSE_COMMAND && group.tail !== null) {
    const deferred = Promise.withResolvers();
    group.queuedProposals.push({...withSubmittedTerm(group, command), deferred});
    if (group.queuedProposals.length === 1) enqueue(group, () => drainQueuedProposalBatch(group));
    return pendingTurn(deferred.promise);
  }
  return enqueue(group, countedTick(group, type === TICK_COMMAND, () =>
    perform(group, withSubmittedTerm(group, command))));
}

function releaseGroupDispatcher(group, enterCore) {
  group.closed = true;
  failAllReadIndexWaiters(group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration);
  group.walCheckpoint?.close();
  clearInboundQueue(group);
  group.draining = false;
  group.inboundWakeDebt = INBOUND_WAKE_DEBT.NONE;
  const timerCleanupError = cancelOwnedInboundDrainTimer(group);
  // Even a timer-clear failure must not skip release of the native group.
  const complete = (result) => {
    if (timerCleanupError === null) return result;
    return result.outcome === CORE_OK ?
      outcome(HOST_FAILURE, {phase: RUNTIME_PHASE.INBOUND_TIMER_CLEANUP,
        reason: String(timerCleanupError?.message ?? timerCleanupError), timerCleanupError}) :
      outcome(result.outcome, {...result, timerCleanupError});
  };
  cancelOwnedResumptionTimer(group);
  cancelOwnedRecoveryTimer(group);
  if (runtimeHealth === REPLACING) {
    return complete(outcome(CORE_OK, {reason: RUNTIME_REASON.CLOSED_WITHOUT_CORE_ENTRY}));
  }
  removeRegisteredGroup(group);
  if (groups.size === 0 && runtimeHealth !== HEALTHY) {
    core = null; runtimeRecovery = null; runtimeHealth = HEALTHY; group.handle = null;
  } else if (runtimeHealth === UNHEALTHY && groups.size > 0) {
    const remaining = groups.values().next().value;
    const delayMs = runtimeRecovery === null ? 0 :
      Math.max(0, runtimeRecovery.retryNotBefore - runtimeRecovery.clock.now());
    scheduleGroupRecovery(remaining, delayMs);
  }
  // A failed group's node lives in the current core until it is freed.
  if (!enterCore || group.handle === null || runtimeHealth !== HEALTHY) {
    group.handle = null;
    return complete(outcome(CORE_OK, {reason: RUNTIME_REASON.CLOSED_WITHOUT_CORE_ENTRY}));
  }
  const freed = invokeCore(group, 'free');
  group.handle = null;
  return complete(freed.ok ? outcome(CORE_OK, {reason: RUNTIME_REASON.CLOSED}) : freed.result);
}

function openRegisteredGroupOrThrow(group) {
  // A record that cannot be read leaves the group held by that failure: its
  // port exists and answers typed, and the group's next operation after its
  // retry window reconstructs it. Any other failure to open refuses the port.
  let opening; let opened;
  try {
    opening = readOpeningRecord(group);
    opened = opening.ok ? openGroupInCurrentRuntime(group, opening) : opening.result;
  } catch (error) {
    releaseGroupDispatcher(group, true); throw error;
  }
  if (opened.outcome === CORE_REFUSED || (opening.ok && opened.outcome !== CORE_OK)) {
    const released = releaseGroupDispatcher(group, true);
    throw Object.assign(new Error(opened.reason), {consensus: opened,
      ...(released.outcome === CORE_OK ? {} : {cleanupFailure: released})});
  }
  const first = opening.ok ? invokeCore(group, 'status') : {ok: false};
  if (first.ok) {
    group.lastStatus = first.value;
    settleStatusObservation(group, runtimeGeneration, first.value);
  }
}

function createRuntimeDispatcher(request) {
  // This is a refused opening, not admitted work or a second recovery driver.
  // Existing groups retain the continuation; a final close clears a failed
  // attempt so a later legitimate fresh opening is not permanently stranded.
  if (runtimeHealth !== HEALTHY) {
    const refused = runtimeRecoveryOutcome(request);
    throw Object.assign(new Error(refused.reason), {consensus: refused});
  }
  const group = {
    key: nextGroupKey++,
    groupId: request.groupId,
    replicaIdentity: request.replicaIdentity,
    peerId: request.peerId,
    lifecycleIncarnation: request.lifecycleIncarnation,
    readOpeningHistory: request.readOpeningHistory,
    recordOpeningHistory: request.recordOpeningHistory,
    bootstrap: request.bootstrap,
    // Whether the opening's prior-existence fact is durable: false only for
    // an opening whose host writes that fact after the port opened (a
    // CREATE_REPLICA target), until recordIdentity is asked.
    identityRecorded: request.identityRecordPending !== true,
    gate: null, appliedIndex: null, appliedTerm: 0n, tenure: null,
    pendingSnapshotGateOpen: false, membershipGenerationIndex: 0n,
    membershipGenerationKnown: true, gateOpen: false,
    timing: request.timing, timers: request.timers, store: null,
    providedTimeSource: request.providedTimeSource, sendToPeer: request.sendToPeer,
    resolvePeerAddress: request.resolvePeerAddress,
    resolvePeerIdentity: request.resolvePeerIdentity,
    resolvePeerNodeId: request.resolvePeerNodeId,
    applyCommittedEntry: request.applyCommittedEntry,
    applyCommittedMembershipContext: request.applyCommittedMembershipContext,
    readLearnerOriginEvidence: request.readLearnerOriginEvidence,
    applyTransactionRolledBack: request.applyTransactionRolledBack,
    snapshotCatchupNeeded: request.snapshotCatchupNeeded,
    runApplySlice: request.runApplySlice, runAfterCommitEffects: request.runAfterCommitEffects,
    runPutCommitIndex: request.runPutCommitIndex, runCoreOperation: request.runCoreOperation,
    walCheckpoint: createReplicaWalCheckpointController({
      db: request.database, runWalCheckpoint: request.runWalCheckpointPassive,
      thresholdBytes: WAL_CHECKPOINT_THRESHOLD_BYTES,
    }),
    admitScheduledEntry: request.admitScheduledEntry,
    holdForReseed: request.holdForReseed, reportFault: request.reportFault,
    emit: request.emit, hasListeners: request.hasListeners,
    handle: null, persistedLastIndex: 0n, compactedSnapshotIndex: 0n,
    pendingSnapshotPeers: new Map(),
    reseedHold: null, reseedHoldRecorded: false, reseedHoldWriteFailures: 0,
    lastStatus: null, statusObservation: NO_STATUS_OBSERVATION, shapedStatus: UNSHAPED_STATUS,
    announcedConfStateKey: CONF_STATE_NOT_ANNOUNCED,
    announcedAppliedRuntimeGeneration: null, announcedAppliedIndex: null,
    health: USABLE, pendingRuntimeResume: null, resumingRuntime: false, runtimeResumeTimer: null,
    recovery: null, recoveryTimer: null, reconstructing: false, tail: null,
    queuedProposals: [], queuedTicks: 0, ...createInboundQueueState(), ...createReadIndexState(),
    draining: false, inboundDrainScheduled: false, inboundDrainTimer: null,
    inboundWakeDebt: INBOUND_WAKE_DEBT.NONE, inboundDrainDeadline: null,
    peerDelivery: new Map(), peerDeliveryEpoch: 0,
    // One group-wide membership lane means one transient stage fence is
    // sufficient. A committed ConfChange advances membershipGenerationIndex,
    // making the retained fence stale without accumulating terminal keys.
    membershipTransitionFence: null,
    inboundStepRefusals: new Map(), inboundRefusalEpoch: 0, inboundRefusalReports: new Map(),
    closed: false,
  };
  group.store = new RaftRsDurableStore(request.database, {
    clock: request.timers, runPersistReady: request.runPersistReady,
    readRaftState: () => group.lastStatus?.raftState,
  });
  groups.set(group.key, group);
  recordRaftGroupOpened();
  openRegisteredGroupOrThrow(group);
  return Object.freeze({
    enqueueStep: Object.freeze((envelope) => {
      if (runtimeHealth === REPLACING || (runtimeRecovery !== null &&
          runtimeRecovery.clock.now() < runtimeRecovery.retryNotBefore)) {
        return runtimeRecoveryOutcome(group);
      }
      const admission = admitRaftRsMessage({
        envelope, localGroupId: group.groupId, localPeerId: group.peerId});
      if (!admission.admitted) {
        const refused = outcome(CORE_REFUSED, {reason: admission.outcome,
          phase: RUNTIME_PHASE.ADMISSION, retryable: false, recoveryRequired: false});
        if (admission.outcome === RAFT_RS_INGRESS_REFUSAL.FORWARDED_PROPOSAL) {
          recordInboundStepRefusal(group, envelope, refused);
          group.shapedStatus = UNSHAPED_STATUS;
        }
        return refused;
      }
      // Inside a failed group's retry window a delivery is dropped (raft
      // re-sends what a peer did not receive), so nothing accumulates while
      // the failure persists.
      if (group.health === RECOVERY_REQUIRED && insideRetryWindow(group)) {
        return recoveryOutcome(group, RUNTIME_REASON.RECOVERY_DEFERRED);
      }
      if (group.reseedHold !== null) {
        return recordReseedHold(group);
      }
      // Before the prior-existence fact is durable a delivery is a lost
      // message: dropped unstepped, answered as no refusal (its sender sees
      // an unreachable peer, never a hostile or held one).
      if (!group.identityRecorded) {
        return outcome(CORE_OK, {
          reason: PARTICIPATION_GATE.INBOUND_DROPPED_IDENTITY_UNRECORDED});
      }
      if (!queueInboundEnvelope(group, envelope)) {
        recordInboundStepRefusal(group, envelope, INBOUND_QUEUE_FULL);
        return INBOUND_QUEUE_FULL;
      }
      reportNativeInboundStage(group, NATIVE_INBOUND_STAGE.ACCEPTED);
      scheduleInboundDrain(group);
      return INBOUND_ENQUEUED_OUTCOME;
    }),
    stop: Object.freeze(() => {
      group.closed = true;
      failAllReadIndexWaiters(
        group, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED, runtimeGeneration);
      group.walCheckpoint?.close();
      clearInboundQueue(group);
      group.draining = false;
    }),
    // Answers the command's turn (raft-rs-turn-answer.js).
    execute: Object.freeze((command) => executeCommand(group, command)),
    // The core as it is, read in the call and never a turn (raft-rs-current-authority.js).
    observeCurrentAuthority: Object.freeze(() => settledTurn(observeCurrentAuthority(group,
      {runtimeHealth, runtimeGeneration, invokeCoreAt, runtimeRecoveryOutcome, recoveryOutcome}))),
    // The acknowledgement that the opening's prior-existence fact is
    // durable: taken in the group's turn, so no turn sees it change.
    recordIdentity: Object.freeze(() =>
      enqueue(group, () => {
        const result = recordIdentity(group);
        const announced = runtimeHealth === HEALTHY && group.health === USABLE &&
            group.handle !== null && !group.closed ?
          announce(group, runtimeGeneration) : {ok: true};
        return settledTurn(announced.ok ? result : announced.result);
      })),
    participationGateOpen: Object.freeze(() => runtimeHealth === HEALTHY &&
      group.health === USABLE && group.gateOpen === true),
    configureTiming: Object.freeze((timing) => groupCoreTiming.apply(group, timing, deepFreeze)),
    effectiveRaftTiming: Object.freeze(() => groupCoreTiming.snapshot(group)),
    containUnexpectedThrow: Object.freeze((error) =>
      containUnexpectedThrow(group, error)),
    whenWalCheckpointIdle: Object.freeze(() =>
      group.walCheckpoint?.whenIdle?.() ?? Promise.resolve()),
    close: Object.freeze(({enterCore}) =>
      releaseGroupDispatcher(group, enterCore)),
  });
}

function setActualCoreEntryObserver(observer) {
  actualCoreEntryObserver = typeof observer === 'function' ? observer : null;
}

function setNativeInboundStageObserver(observer) {
  nativeInboundStageObserver = typeof observer === 'function' ? observer : null;
}

/**
 * Test seam: a fault injected at the core boundary (see coreFaultInjector).
 * @param {Function|null} injector - (groupId, operation, args) => void, or
 *   null to remove it.
 */
function setCoreFaultInjector(injector) {
  coreFaultInjector = typeof injector === 'function' ? injector : null;
}

export {
  CORE_OK,
  CORE_REFUSED,
  NATIVE_INBOUND_STAGE,
  createRuntimeDispatcher,
  setActualCoreEntryObserver,
  setNativeInboundStageObserver,
  setCoreFaultInjector,
  verifyRaftRsBinding,
};
