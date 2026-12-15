import {PARTICIPATION_GATE} from './raft-committed-membership-constants.js';

const RAFT_EVENT = Object.freeze({
  DATA: 'data',
  LEADER: 'leader',
  FOLLOWER: 'follower',
  CANDIDATE: 'candidate',
  LEADER_CHANGE: 'leader change',
  COMMIT: 'commit',
  TERM_CHANGE: 'term change',
  // A payload-free wake emitted after the runtime successfully publishes a
  // newly applied position. Consumers re-read their canonical owner.
  APPLIED_PROGRESS: 'applied progress',
  COMMITTED_PREFIX_DIVERGENCE: 'committed prefix divergence',
  // The group's applied ConfState differs from the one last announced, or
  // this is the first announcement since the group was (re)constructed or
  // restored. Carries {confState, commitIndex} as data: a wake-up, never an
  // authority - a listener re-reads status (quest replace-source-removal-
  // owner, design S5.2 / amendment-1 step 1).
  MEMBERSHIP_CHANGED: 'membership changed',
  // The replica's applied index crossed its participation gate
  // (max(bootstrapIndex, admissionIndex)) in this drain. Carries
  // {bootstrapIndex, admissionIndex, appliedIndex} as data; the port re-arms
  // the scheduling it was asked for while the gate was closed (committed-
  // read amendment 1, section 3.3).
  GATE_OPENED: PARTICIPATION_GATE.GATE_OPENED,
  // The settled status observation changed at an end-of-turn settle point.
  // Carries the frozen shaped status; never emitted when unchanged.
  STATUS_CHANGED: 'status changed',
  // A configuration change settled in this drain: a conf-change entry
  // applied (effective or not - a RemoveNode of a non-member and an AddNode
  // of a member apply without changing the configuration key), or the
  // core's pending configuration index (every proposed conf entry, and a new
  // leader's last index) was reached without one. Carries {appliedIndex,
  // confChangeEntries}. The admission re-drive's wake-up (verification V2);
  // MEMBERSHIP_CHANGED keeps its configuration-key meaning.
  CONF_CHANGE_APPLIED: 'conf change applied',
});

// The one typed startup refusal of a replica its consensus port refused at
// initialization - the runtime owner refused to open the group, the port
// opened it held by its host failure (its durable record could not be read),
// or a lone replica's campaign was refused - whatever service kind opened
// it. The kind is the refusal's domain, never a second code.
const RAFT_CONSENSUS_STARTUP_OUTCOME = Object.freeze({
  CONSENSUS_INIT_REFUSED: 'consensus_init_refused',
});

// The operations of the port beyond the scheduling and proposal surface,
// named once: the one read of the committed configuration, answered as frozen
// data from the runtime owner's recorded observation (committed-read
// amendment 1, section 3.1).
const RAFT_OPERATION = Object.freeze({
  READ_COMMITTED_MEMBERSHIP: 'readCommittedMembership',
  PROPOSE_MEMBERSHIP_TRANSITION: 'proposeMembershipTransition',
  // The core as it is at the call, read and never driven, for a decision
  // that must not rest on the status of the last completed core entry
  // (readStatus answers that one while a core turn is pending).
  OBSERVE_CURRENT_AUTHORITY: 'observeCurrentAuthority',
  // Quorum-backed linearizable read barrier (ReadOnlyOption::Safe).
  READ_INDEX: 'readIndex',
});

// A field of the current authority observation the core holds but a turn in
// progress may not yet have made durable: the role and leader of a leader
// that has not applied an entry of its own term, while a turn is pending or
// the core holds a Ready.
const RAFT_AUTHORITY_OBSERVATION = Object.freeze({
  NOT_SETTLED: 'not-settled',
});

// Why the observation reports a core that leads as NOT_SETTLED (its
// unsettledReason; null when the role is settled). Each is a fact the
// process holds and the core does not yet have (raft-rs-current-authority.js):
// an envelope of a higher term waiting unstepped in the group's own inbound;
// a tick waiting behind the pending turn (the core's clock, and with it
// check-quorum, stands still); an entry of its own term not yet applied
// while a turn is pending or the core holds a Ready.
const RAFT_AUTHORITY_UNSETTLED_REASON = Object.freeze({
  HIGHER_TERM_INBOUND: 'higher-term-inbound-queued',
  CLOCK_BEHIND: 'ticks-queued-behind-turn',
  OWN_TERM_UNAPPLIED: 'own-term-entry-unapplied',
});

// The port's one answer to a proposal whose submitting leadership does not
// hold at its propose step (raft-rs-proposal-term.js): it was submitted while
// this replica did not lead, or the replica no longer leads, or it leads
// another term. CORE_REFUSED, never a host failure or a deferral; nothing was
// proposed or forwarded (proposed: false - a definite outcome). The
// submission's authority is gone: the submitter decides again under the
// leadership it observes now (routes to the leader, or proposes anew while it
// leads) and never re-sends the same proposal on this answer (retryable:
// false).
const RAFT_PROPOSAL_REFUSAL = Object.freeze({
  SUBMITTING_LEADERSHIP_ENDED: 'proposal-submitting-leadership-ended',
});

// Typed refusals of a quorum-backed ReadIndex request. Every unavailability
// or authority loss is explicit; ReadIndex never falls back to local committed
// reads or observeCurrentAuthority().
const RAFT_READ_INDEX_REFUSAL = Object.freeze({
  MALFORMED_REQUEST: 'read-index-malformed-request',
  NOT_LEADER: 'read-index-not-leader',
  AUTHORITY_LOST: 'read-index-authority-lost',
  CURRENT_TERM_NOT_COMMITTED: 'read-index-current-term-not-committed',
  TRANSFER_IN_PROGRESS: 'read-index-transfer-in-progress',
  QUORUM_UNAVAILABLE: 'read-index-quorum-unavailable',
  CANCELLED: 'read-index-cancelled',
  INCARNATION_CHANGED: 'read-index-incarnation-changed',
  GATE_CLOSED: 'read-index-gate-closed',
  QUEUE_FULL: 'read-index-queue-full',
});

const RAFT_MEMBERSHIP_TRANSITION_STAGE = Object.freeze({
  ADD_LEARNER: 'add-learner',
  PROMOTE: 'promote',
  REMOVE: 'remove',
});

const RAFT_MEMBERSHIP_TRANSITION_REASON = Object.freeze({
  PROPOSED: 'membership-transition-proposed',
  ALREADY_VOTER: 'membership-transition-already-voter',
  ALREADY_LEARNER: 'membership-transition-already-learner',
  ALREADY_ABSENT: 'membership-transition-already-absent',
  NOT_LEARNER: 'membership-transition-target-not-learner',
  PROMOTION_PROOF_REQUIRED: 'membership-transition-promotion-proof-required',
  TARGET_OBSERVATION_INVALID:
    'membership-transition-target-observation-invalid',
  TARGET_OBSERVATION_STALE:
    'membership-transition-target-observation-stale',
  PROMOTION_PROGRESS_UNAVAILABLE:
    'membership-transition-promotion-progress-unavailable',
  PROMOTION_PROGRESS_BEHIND:
    'membership-transition-promotion-progress-behind',
  STALE_PERMIT: 'membership-transition-stale-permit',
  STALE_RUNTIME: 'membership-transition-stale-runtime',
  STALE_LIFECYCLE: 'membership-transition-stale-lifecycle',
  STALE_LEADERSHIP: 'membership-transition-stale-leadership',
  STALE_CONFIGURATION: 'membership-transition-stale-configuration',
  CONFIGURATION_GENERATION_UNAVAILABLE:
    'membership-transition-configuration-generation-unavailable',
  IDENTITY_MISMATCH: 'membership-transition-identity-mismatch',
  MALFORMED: 'membership-transition-malformed',
  PROPOSAL_ANCHOR_UNAVAILABLE:
    'membership-transition-proposal-anchor-unavailable',
});

// Host operation authority is observed before entering the native runtime turn.
// An observation is not a committed-membership receipt or a CREATE grant.
const RAFT_MEMBERSHIP_AUTHORIZATION_OUTCOME = Object.freeze({
  OBSERVED: 'observed', REFUSED: 'refused', UNAVAILABLE: 'unavailable',
});
const RAFT_MEMBERSHIP_AUTHORIZATION_REASON = Object.freeze({
  REQUIRED: 'membership-authorization-required',
  INVALID: 'membership-authorization-invalid',
  UNAVAILABLE: 'membership-authorization-unavailable',
  MISMATCH: 'membership-authorization-mismatch',
  STALE_OWNER: 'membership-authorization-stale-owner',
  WRONG_RECIPIENT: 'membership-authorization-wrong-recipient',
  DELIVERY_REQUIRED: 'membership-delivery-required',
  STALE_DELIVERY: 'membership-delivery-stale',
});

const RAFT_OPERATION_OUTCOME = Object.freeze({
  CORE_OK: 'CORE_OK',
  CORE_REFUSED: 'CORE_REFUSED',
  CORE_FATAL: 'CORE_FATAL',
  HOST_FAILURE: 'HOST_FAILURE',
});

const RAFT_MEMBERSHIP_OPERATION = Object.freeze({
  ADD_PEER: 'add-peer',
  REMOVE_PEER: 'remove-peer',
  ADD_LEARNER: 'add-learner',
  ADMIT: 'admit',
  LEARNER_CAUGHT_UP: 'learner-caught-up',
  GROWTH_PROMOTE: 'growth-promote',
  REPLACE_PROMOTE: 'replace-promote',
  WITHDRAW_PROMOTION: 'withdraw-promotion',
  REMOVE_LEARNER: 'remove-learner',
});

const RAFT_CATCH_UP_REQUEST_KIND = Object.freeze({
  LEARNER_CAUGHT_UP: 'LEARNER_CAUGHT_UP',
  GROWTH_PROMOTE: 'GROWTH_PROMOTE',
  REPLACE_PROMOTE: 'REPLACE_PROMOTE',
});

const RAFT_FOUNDING_GROWTH_OUTCOME = Object.freeze({
  LEARNER_PROPOSED: 'LEARNER_PROPOSED',
  LEARNER_ADMITTED: 'LEARNER_ADMITTED',
  ALREADY_VOTER: 'ALREADY_VOTER',
  CAUGHT_UP: 'CAUGHT_UP',
  CATCH_UP_PENDING: 'CATCH_UP_PENDING',
  PROMOTION_PROPOSED: 'PROMOTION_PROPOSED',
  PROMOTION_IN_LOG: 'PROMOTION_IN_LOG',
  WITHDRAWN: 'WITHDRAWN',
  LEARNER_REMOVAL_PROPOSED: 'LEARNER_REMOVAL_PROPOSED',
  NOT_A_VOTER_REMOVAL: 'NOT_A_VOTER_REMOVAL',
});

const RAFT_MEMBERSHIP_RESERVATION_OUTCOME = Object.freeze({
  RESERVED: 'RESERVED',
  NOT_MANAGED: 'NOT_MANAGED',
});

const OPERATION_WITHDRAWING_REFUSAL = 'OPERATION_WITHDRAWING';

// The one canonical membership-change request is {type, replicaIdentity}
// (a RAFT_MEMBERSHIP_OPERATION and the Lagrange replica it names; a
// peerAddress may ride along and is never the identity). Each way a request
// can miss that shape is refused by name.
const RAFT_MEMBERSHIP_CHANGE_REFUSAL = Object.freeze({
  UNKNOWN_OPERATION: 'unknown-membership-change',
  WITHOUT_REPLICA_IDENTITY: 'membership-change-without-replica-identity',
  WITHOUT_OPERATION_ID: 'WITHOUT_OPERATION_ID',
  // An ADD commits the node the peer is admitted on (the admission context):
  // an ADD that names no node is refused, never committed without one.
  WITHOUT_NODE_ID: 'membership-change-without-node-id',
  PEER_UNRESERVED: 'membership-change-peer-unreserved',
  // Conf changes are taken only at the leader's port (round 2 F-1): a
  // replica that does not lead refuses one typed and retryable, naming the
  // leader it knows, instead of letting the crate forward it.
  NOT_LEADER: 'membership-change-not-leader',
  // A change whose configuration would hold no voter (a sole voter removing
  // or demoting itself): raft-rs takes the proposal and commits it, then
  // refuses to apply it ("removed all voters"), so the leader's port refuses
  // it before the core is handed it. Terminal: no later state admits it.
  REMOVES_LAST_VOTER: 'membership-change-removes-last-voter',
  // A leader's change that removes or demotes the leader itself: raft-rs
  // would commit it and keep the removed leader leading. Refused retryable,
  // and in the same turn the leader hands leadership to its most caught-up
  // voter, whose port takes the change.
  REMOVES_LEADER: 'membership-change-removes-leader',
  // A change to a group its durable workflow record retires as a unit (a
  // dissolved split/merge source, an aborted child/target): its member set
  // is frozen, so no member is added, replaced, promoted or removed.
  // Refused before the port; terminal for that record.
  GROUP_RETIRING: 'membership-change-group-retiring',
  NOT_LEARNER: 'NOT_LEARNER',
  PROMOTION_WOULD_BE_EVEN: 'PROMOTION_WOULD_BE_EVEN',
  MULTI_CHANGE_SHAPE_REFUSED: 'MULTI_CHANGE_SHAPE_REFUSED',
  REPLACE_PROMOTE_NOT_AT_TARGET: 'REPLACE_PROMOTE_NOT_AT_TARGET',
  PROMOTION_PROGRESS_BEHIND: 'PROMOTION_PROGRESS_BEHIND',
  LEADER_TERM_UNAPPLIED: 'LEADER_TERM_UNAPPLIED',
  BASE_CONFIGURATION_CHANGED: 'BASE_CONFIGURATION_CHANGED',
  OPERATION_WITHDRAWING: OPERATION_WITHDRAWING_REFUSAL,
  PROMOTION_WITHDRAWN: OPERATION_WITHDRAWING_REFUSAL,
  TARGET_IDENTITY_REQUIRED: 'TARGET_IDENTITY_REQUIRED',
});

// What probePeerProgress(replicaIdentity) answers: the peer's matched index
// already reaches the commit index (CORE_OK); one heartbeat round was driven
// through the core because it did not (CORE_OK); the replica is no peer of
// the configuration (CORE_REFUSED); the replica is not the leader, which
// never ticks for a probe (CORE_REFUSED).
const RAFT_PEER_PROGRESS_PROBE_REASON = Object.freeze({
  PROGRESS_OBSERVED: 'progress-observed',
  PROGRESS_PROBE_SENT: 'progress-probe-sent',
  NOT_A_PEER: 'not-a-peer',
  NOT_LEADER: 'not-leader',
});

// What transferLeadership(request) is asked for: leadership moved to one
// named Lagrange replica ({successor: NAMED, replicaIdentity}), or - raft-rs
// has no "step down to nobody" - to the voter other than the leader whose log
// its leader's own progress reports most caught up ({successor:
// MOST_CAUGHT_UP}; ties go to the lowest raft id).
const RAFT_LEADERSHIP_TRANSFER_SUCCESSOR = Object.freeze({
  NAMED: 'named',
  MOST_CAUGHT_UP: 'most-caught-up',
  SOURCE_NAMED: 'source-named',
});

// What transferLeadership answers, decided from the core's own status and
// configuration in the same queued turn as the step, because the core
// answers Ok even when it ignores the request. CORE_OK: the leader stepped
// the transfer (TRANSFER_REQUESTED), a follower that knows its leader
// forwarded it (TRANSFER_FORWARDED), or the named target already leads
// (ALREADY_LEADER); none of them implies completion, which the port's role
// and leader events report. CORE_REFUSED, nothing stepped: no known leader
// (retryable), a target that is not a voter or whose identity has no
// reserved raft id, no other voter to succeed, a most-caught-up transfer
// asked of a replica that does not lead, or a request that misses the
// canonical shape. TRANSFER_IN_PROGRESS is the retryable answer of a
// proposal the leader drops while a transfer it accepted is running.
const RAFT_LEADERSHIP_TRANSFER_REASON = Object.freeze({
  TRANSFER_REQUESTED: 'transfer-requested',
  TRANSFER_FORWARDED: 'transfer-forwarded',
  ALREADY_LEADER: 'already-leader',
  NO_KNOWN_LEADER: 'no-known-leader',
  TARGET_NOT_VOTER: 'target-not-voter',
  TARGET_UNRESERVED: 'target-unreserved',
  NO_ELIGIBLE_SUCCESSOR: 'no-eligible-successor',
  NOT_LEADER: 'not-leader',
  UNKNOWN_SUCCESSOR: 'transfer-unknown-successor',
  WITHOUT_REPLICA_IDENTITY: 'transfer-without-replica-identity',
  SOURCE_CHANGED: 'transfer-source-changed',
  PLACEMENT_WITHDRAWN: 'transfer-placement-withdrawn',
  TRANSFER_IN_PROGRESS: 'leadership-transfer-in-progress',
});

// A partition's admission of one peer: only the leader proposes it; any
// other replica that observes the same peer records a typed no-op instead of
// forwarding a redundant proposal, and a peer the committed configuration
// already names is not proposed again. A proposal records what the port
// actually answered: PROPOSED (CORE_OK), REFUSED (the port refused it, with
// its reason), DEFERRED (a retryable host failure that left the group usable,
// such as an open user transaction, with its reason), or QUEUED (the port
// queued it behind the group's in-flight work; its settled outcome is
// recorded when the port answers).
const RAFT_MEMBERSHIP_ADMISSION_OUTCOME = Object.freeze({
  PROPOSED: 'PROPOSED',
  REFUSED: 'REFUSED',
  DEFERRED: 'DEFERRED',
  QUEUED: 'QUEUED',
  NOT_LEADER: 'NOT_LEADER',
  ALREADY_MEMBER: 'ALREADY_MEMBER',
  // A proposal for this peer already left this leader: it is not proposed
  // again until a configuration change settles (CONF_CHANGE_APPLIED) or this
  // replica gains leadership again, which re-drive it (committed-read
  // amendment 1, section 3.5; verification V2).
  IN_FLIGHT: 'IN_FLIGHT',
});

export {
  RAFT_AUTHORITY_OBSERVATION,
  RAFT_AUTHORITY_UNSETTLED_REASON,
  RAFT_CATCH_UP_REQUEST_KIND,
  RAFT_CONSENSUS_STARTUP_OUTCOME,
  RAFT_FOUNDING_GROWTH_OUTCOME,
  RAFT_MEMBERSHIP_AUTHORIZATION_OUTCOME,
  RAFT_MEMBERSHIP_AUTHORIZATION_REASON,
  RAFT_EVENT,
  RAFT_LEADERSHIP_TRANSFER_REASON,
  RAFT_LEADERSHIP_TRANSFER_SUCCESSOR,
  RAFT_MEMBERSHIP_ADMISSION_OUTCOME,
  RAFT_MEMBERSHIP_CHANGE_REFUSAL,
  RAFT_MEMBERSHIP_OPERATION,
  RAFT_MEMBERSHIP_TRANSITION_REASON,
  RAFT_MEMBERSHIP_TRANSITION_STAGE,
  RAFT_MEMBERSHIP_RESERVATION_OUTCOME,
  RAFT_OPERATION,
  RAFT_OPERATION_OUTCOME,
  RAFT_PEER_PROGRESS_PROBE_REASON,
  RAFT_PROPOSAL_REFUSAL,
  RAFT_READ_INDEX_REFUSAL,
};
