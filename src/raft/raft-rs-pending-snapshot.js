// The leader's one owner of "this follower still needs an image" (quest
// snapshot-transfer-outcome-reported-to-raft, lead decisions 1 and 2 of
// 2026-12-06). Nothing is reported to raft-rs: RawNode::step refuses local
// messages and the binding exports no report_snapshot, so raft-rs keeps the
// peer in its Snapshot progress state, deciding nothing, until the follower's
// acknowledgement. One in-memory entry per follower peer
// (group.pendingSnapshotPeers; no durable field, no timer, no clock):
//
//   recorded    raft-rs emits a snapshot for the peer; its decision is offered;
//   acknowledged the follower's heartbeat response in the entry's term reaches
//               the image's index: the entry leaves and the response steps as
//               an append response (the ONE success exit);
//   answered    a dispatch of the entry answered without that acknowledgement:
//               - typed failure (or sync throw / rejected promise): failures + 1,
//                 deferrals reset, response window resets, fault reported;
//               - already_in_flight (cross-partition single-flight on the same
//                 follower node): failures untouched and no fault reported,
//                 deferrals + 1, response window resets so a fresh entry is not
//                 stranded and an already-backed-off entry preserves its bound;
//               - not_install_decision / follower_address_invalid / untyped:
//                 response window resets without advancing failures or deferrals;
//               only a response in the entry's term to a heartbeat this leader
//               sent after the answer counts (one sent before it, e.g. by a
//               follower process that is shutting down to install the image,
//               proves nothing about the answer);
//   offered again once that count reaches 2^(step-1), capped at 1024 responses
//               (step = max(failures, deferrals)), and never while the entry's
//               dispatch is in flight;
//   retired     this node no longer leads, its term moved past the entry's (or
//               a higher-term heartbeat response arrives), or the peer left the
//               configuration (typed; a reopen clears every entry in the
//               runtime owner). Lower-term responses are ignored without
//               retiring or counting.
// A follower that does not answer heartbeats is never offered again. Each
// answered failure is reported once through the runtime fault report
// (SNAPSHOT_OFFER_UNACKNOWLEDGED, with the outcome and the failure count): at
// the answer, or for a served image at the follower's first response below
// its index (an acknowledged image is never reported).

import {deepFreeze} from './raft-operation-port.js';
import {RAFT_RS_INITIAL_APPLIED} from './raft-rs-group-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from './raft-rs-ingress-constants.js';
import {
  ROLE,
  ROLE_LEADER,
  RUNTIME_FAULT_REPORT,
} from './raft-rs-runtime-owner-constants.js';
import {RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME} from './snapshot-catchup-constants.js';

const PENDING_SNAPSHOT_OUTCOME = Object.freeze({
  OFFERED: 'offered',
  NOT_PENDING: 'not-pending',
  IN_FLIGHT: 'in-flight',
  NOT_ANSWERED_FAILED: 'not-answered-failed',
  BACKING_OFF: 'backing-off',
  BEFORE_ANSWER: 'response-before-answer',
  NOT_LEADER: 'not-leader',
  STALE_TERM: 'stale-term',
  STALE_MESSAGE_TERM: 'stale-message-term',
  PEER_NOT_IN_CONFIGURATION: 'peer-not-in-configuration',
  ANSWER_STALE: 'answer-stale',
  ANSWER_UNTYPED: 'answer-untyped',
  ANSWER_NOT_A_FAILURE: 'answer-not-a-failure',
  ANSWER_FAILED: 'answer-failed',
  DISPATCH_THREW: 'dispatch-threw',
});
const OUTCOME = PENDING_SNAPSHOT_OUTCOME;

const TERM_ORDER = Object.freeze({LOWER: -1, EQUAL: 0, HIGHER: 1});

// About 51 s of heartbeat responses at the production heartbeat of 50 ms.
const PENDING_SNAPSHOT_REOFFER_CAP_RESPONSES = 1024;

// Answers of the dispatcher that are no failure of an offer: they never
// advance failures or emit a fault report.
const SERVED = RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.SERVED;
const ALREADY_IN_FLIGHT = RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.ALREADY_IN_FLIGHT;
const NOT_A_FAILURE = Object.freeze(new Set([
  ALREADY_IN_FLIGHT,
  RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.NOT_INSTALL_DECISION,
  RAFT_SNAPSHOT_CATCHUP_DISPATCH_OUTCOME.FOLLOWER_ADDRESS_INVALID,
]));

/**
 * The follower heartbeat responses an entry waits for after its failures-th
 * answered failure (or deferral): 1, 2, 4, ... capped.
 * @param {number} failures - Answered failures (or deferrals) of the entry (at least 1).
 * @return {number}
 */
function pendingSnapshotReofferAfter(failures) {
  return Math.min(2 ** (failures - 1), PENDING_SNAPSHOT_REOFFER_CAP_RESPONSES);
}

function isCurrentEntry(group, key, entry) {
  return !group.closed && group.pendingSnapshotPeers?.get(key) === entry;
}

function resetResponseWindow(entry) {
  entry.responses = 0;
  entry.heartbeats = 0;
}

function responseTermOrder(message, entry) {
  if (message?.term === undefined || message?.term === null) {
    return TERM_ORDER.LOWER;
  }
  const messageTerm = BigInt(message.term);
  const entryTerm = BigInt(entry.term);
  if (messageTerm < entryTerm) return TERM_ORDER.LOWER;
  return messageTerm > entryTerm ? TERM_ORDER.HIGHER : TERM_ORDER.EQUAL;
}

/**
 * Why an entry no longer describes this leader's follower, or null.
 * @param {Object} status - The core's status (raftState, term, progress).
 * @param {string} key - The follower's raft peer id.
 * @param {Object} entry - The pending entry.
 * @return {string|null} A PENDING_SNAPSHOT_OUTCOME retirement, or null.
 */
function stalePendingSnapshotReason(status, key, entry) {
  if (ROLE[status?.raftState] !== ROLE_LEADER) return OUTCOME.NOT_LEADER;
  if (String(status.term) !== entry.term) return OUTCOME.STALE_TERM;
  const progress = Array.isArray(status.progress) ? status.progress : [];
  return progress.some((item) => String(item?.id) === key) ?
    null : OUTCOME.PEER_NOT_IN_CONFIGURATION;
}

function reportUnacknowledged(group, key, entry) {
  group.reportFault?.(RUNTIME_FAULT_REPORT.SNAPSHOT_OFFER_UNACKNOWLEDGED, deepFreeze({
    groupId: group.groupId,
    replicaIdentity: group.replicaIdentity,
    peerId: group.peerId,
    followerPeerId: key,
    pendingIndex: entry.index,
    outcome: entry.outcome,
    failures: entry.failures,
    reofferAfterResponses: pendingSnapshotReofferAfter(entry.failures),
  }));
}

function dispatchThrowAnswer(error) {
  return {
    outcome: OUTCOME.DISPATCH_THREW,
    detail: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Settle one dispatch's answer on the entry it was offered for. An answer for
 * an entry that left (acknowledged, retired, replaced, reopened) is a typed
 * no-op.
 * @param {Object} group - The runtime group.
 * @param {string} key - The follower's raft peer id.
 * @param {Object} entry - The entry the dispatch was offered for.
 * @param {*} answer - The host's answer (a typed dispatch result, or none).
 * @return {string} A PENDING_SNAPSHOT_OUTCOME answer outcome.
 */
function settlePendingSnapshotAnswer(group, key, entry, answer) {
  if (!isCurrentEntry(group, key, entry)) return OUTCOME.ANSWER_STALE;
  entry.inFlight = false;
  resetResponseWindow(entry);
  const outcome = answer?.outcome;
  if (typeof outcome !== 'string') return OUTCOME.ANSWER_UNTYPED;
  if (NOT_A_FAILURE.has(outcome)) {
    if (outcome === ALREADY_IN_FLIGHT) entry.deferrals += 1;
    return OUTCOME.ANSWER_NOT_A_FAILURE;
  }
  entry.failures += 1;
  entry.deferrals = 0;
  entry.outcome = outcome;
  entry.servedReportPending = outcome === SERVED;
  // A served image is unacknowledged only once the follower answers below
  // its index (countPendingSnapshotResponse); any other outcome is now.
  if (outcome !== SERVED) reportUnacknowledged(group, key, entry);
  return OUTCOME.ANSWER_FAILED;
}

function offerPendingSnapshot(group, key, entry) {
  entry.inFlight = true;
  let answer;
  try {
    answer = group.snapshotCatchupNeeded(entry.decision);
  } catch (error) {
    settlePendingSnapshotAnswer(group, key, entry, dispatchThrowAnswer(error));
    return OUTCOME.OFFERED;
  }
  Promise.resolve(answer).then(
    (settled) => settlePendingSnapshotAnswer(group, key, entry, settled),
    (error) => settlePendingSnapshotAnswer(group, key, entry, dispatchThrowAnswer(error)));
  return OUTCOME.OFFERED;
}

/**
 * Record that raft-rs emitted a snapshot for a follower, and offer its
 * decision (none when the host takes no snapshot decisions).
 * @param {Object} group - The runtime group.
 * @param {Object} message - raft-rs's MsgSnapshot to the follower.
 * @param {string} index - The image's index.
 * @param {Object|null} decision - The decision to offer, or null.
 * @return {string} OFFERED, or NOT_PENDING when nothing was offered.
 */
function recordPendingSnapshot(group, message, index, decision) {
  const key = String(message.to);
  const entry = {index, term: String(message.term), decision,
    failures: 0, deferrals: 0, responses: 0, heartbeats: 0,
    inFlight: false, servedReportPending: false, outcome: null};
  group.pendingSnapshotPeers?.set(key, entry);
  return decision === null ? OUTCOME.NOT_PENDING :
    offerPendingSnapshot(group, key, entry);
}

/**
 * The success exit: a heartbeat response from a pending follower in the
 * entry's term whose commit reaches the image's index removes the entry and
 * is answered as the append response raft-rs leaves Snapshot state on.
 * @param {Object} group - The runtime group.
 * @param {Object} message - A delivered message.
 * @return {Object|null} The append response to step, or null.
 */
function pendingSnapshotAckMessage(group, message) {
  const from = String(message?.from);
  const pending = group.pendingSnapshotPeers.get(from);
  if (pending === undefined ||
      message?.msgType !== RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE ||
      responseTermOrder(message, pending) !== TERM_ORDER.EQUAL ||
      BigInt(message.commit || RAFT_RS_INITIAL_APPLIED) < BigInt(pending.index)) {
    return null;
  }
  group.pendingSnapshotPeers.delete(from);
  return {
    msgType: RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE,
    from: message.from, to: group.peerId, term: message.term,
    index: message.commit, reject: false,
  };
}

function staleResponseOutcome(group, key, entry, message) {
  const stale = stalePendingSnapshotReason(group.lastStatus, key, entry);
  if (stale !== null) {
    group.pendingSnapshotPeers.delete(key);
    return stale;
  }
  const termOrder = responseTermOrder(message, entry);
  if (termOrder === TERM_ORDER.HIGHER) {
    group.pendingSnapshotPeers.delete(key);
    return OUTCOME.STALE_TERM;
  }
  return termOrder === TERM_ORDER.LOWER ? OUTCOME.STALE_MESSAGE_TERM : null;
}

/**
 * Count a pending follower's own heartbeat response in the entry's term that
 * did not acknowledge its image, and offer the entry again when its backoff
 * is spent.
 * @param {Object} group - The runtime group.
 * @param {Object} message - A delivered message that did not acknowledge.
 * @return {string} A PENDING_SNAPSHOT_OUTCOME.
 */
function countPendingSnapshotResponse(group, message) {
  if (message?.msgType !== RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE) {
    return OUTCOME.NOT_PENDING;
  }
  const key = String(message.from);
  const entry = group.pendingSnapshotPeers.get(key);
  if (entry === undefined) return OUTCOME.NOT_PENDING;
  const stale = staleResponseOutcome(group, key, entry, message);
  if (stale !== null) return stale;
  if (entry.inFlight) return OUTCOME.IN_FLIGHT;
  const backoffStep = Math.max(entry.failures, entry.deferrals);
  if (backoffStep === 0) return OUTCOME.NOT_ANSWERED_FAILED;
  if (entry.responses >= entry.heartbeats) return OUTCOME.BEFORE_ANSWER;
  entry.responses += 1;
  if (entry.servedReportPending) {
    reportUnacknowledged(group, key, entry);
    entry.servedReportPending = false;
  }
  return entry.responses < pendingSnapshotReofferAfter(backoffStep) ?
    OUTCOME.BACKING_OFF : offerPendingSnapshot(group, key, entry);
}

/**
 * Count a heartbeat this leader sends to a pending follower in the entry's
 * term: a response is counted only against a heartbeat sent after the entry's
 * last answer.
 * @param {Object} group - The runtime group.
 * @param {Object} message - An outbound message.
 * @return {boolean} Whether it was a pending follower's heartbeat.
 */
function notePendingSnapshotHeartbeat(group, message) {
  if (message?.msgType !== RAFT_RS_MESSAGE_TYPE.HEARTBEAT) return false;
  const entry = group.pendingSnapshotPeers?.get(String(message.to));
  if (entry === undefined || responseTermOrder(message, entry) !== TERM_ORDER.EQUAL) {
    return false;
  }
  entry.heartbeats += 1;
  return true;
}

/**
 * A delivered message, as the pending entries see it: the acknowledgement of
 * a pending follower's image (the append response to step), or a response
 * that paces that follower's next offer (null).
 * @param {Object} group - The runtime group.
 * @param {Object} message - A delivered message.
 * @return {Object|null} The append response to step, or null.
 */
function answerPendingSnapshotResponse(group, message) {
  const ack = pendingSnapshotAckMessage(group, message);
  if (ack === null) countPendingSnapshotResponse(group, message);
  return ack;
}

/**
 * Clear every entry the leader's new status no longer describes: on
 * step-down, a term change, or the peer leaving the configuration.
 * @param {Object} group - The runtime group.
 * @param {Object} status - The core's status just observed.
 * @return {number} Entries cleared.
 */
function clearStalePendingSnapshots(group, status) {
  let cleared = 0;
  for (const [key, entry] of group.pendingSnapshotPeers) {
    if (stalePendingSnapshotReason(status, key, entry) !== null) {
      group.pendingSnapshotPeers.delete(key);
      cleared += 1;
    }
  }
  return cleared;
}

export {
  PENDING_SNAPSHOT_OUTCOME,
  answerPendingSnapshotResponse,
  clearStalePendingSnapshots,
  countPendingSnapshotResponse,
  notePendingSnapshotHeartbeat,
  pendingSnapshotAckMessage,
  pendingSnapshotReofferAfter,
  recordPendingSnapshot,
  settlePendingSnapshotAnswer,
};
