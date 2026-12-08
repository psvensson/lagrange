// A replica group's deliveries to its peers, and the per-sender refusals of
// what peers delivered to it: observations the runtime owner records against
// each peer. Nothing here enters the core; the runtime owner hands in the
// group's own sendToPeer and resolvePeerAddress and reads the observations
// back for its status.

import {deepFreeze} from './raft-operation-port.js';
import {
  RAFT_RS_MESSAGE_TYPE,
  RAFT_RS_TRANSPORT_PROTOCOL,
} from './raft-rs-ingress-constants.js';
import {
  buildSnapshotCatchupDecision,
  RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME,
} from './snapshot-catchup-constants.js';
import {
  notePendingSnapshotHeartbeat,
  recordPendingSnapshot,
} from './raft-rs-pending-snapshot.js';
import {
  INBOUND_STEP_REFUSAL_OBSERVATION_LIMIT,
  PEER_DELIVERY_OBSERVATION_LIMIT,
  PEER_DELIVERY_OUTCOME,
  RUNTIME_PHASE,
  RUNTIME_REASON,
} from './raft-rs-runtime-owner-constants.js';
import {deliveryTransportOf,
  TRANSPORT_DELIVERY_OUTCOME_REASON_CODE,
  isDeliveredTransportDeliveryOutcome,
} from '../transport/transport-semantic-outcome.js';
import {
  continueTurn,
  pendingTurn,
  settledTurn,
  turnFromForeignAnswer,
} from './raft-rs-turn-answer.js';
import {
  currentRetirementSignal,
} from './raft-rs-retirement-cancellation.js';

const ABORT_EVENT = 'abort';
const LIFECYCLE_RETIREMENT_ABORT_REASON = 'replica-lifecycle-retiring';

const DEFAULT_SNAPSHOT_INDEX = '0';
const DELIVERY_RECORDED = settledTurn(null);
const DELIVERED_PEER_OBSERVATION = Object.freeze({
  outcome: PEER_DELIVERY_OUTCOME.DELIVERED,
  consecutiveFailures: 0,
});

// A delivery to one peer is that peer's transport outcome. Raft re-sends
// what a peer did not receive (the next append or heartbeat), so a failed
// delivery drops the message, is recorded against the peer, and leaves the
// Ready - its persistence, its application and the group's role and runtime -
// exactly as it was. Later messages of the same batch to a peer that just
// failed are dropped with it rather than waited on again.
function recordPeerDelivery(group, raftPeerId, observation) {
  const key = String(raftPeerId);
  if (observation === DELIVERED_PEER_OBSERVATION &&
      group.peerDelivery.get(key) === DELIVERED_PEER_OBSERVATION) {
    if (group.peerDelivery.size >= PEER_DELIVERY_OBSERVATION_LIMIT) {
      group.peerDelivery.delete(key);
      group.peerDelivery.set(key, DELIVERED_PEER_OBSERVATION);
    }
    return;
  }
  group.peerDelivery.delete(key);
  group.peerDelivery.set(
    key,
    observation === DELIVERED_PEER_OBSERVATION ?
      DELIVERED_PEER_OBSERVATION :
      deepFreeze(observation),
  );
  if (group.peerDelivery.size > PEER_DELIVERY_OBSERVATION_LIMIT) {
    group.peerDelivery.delete(group.peerDelivery.keys().next().value);
  }
  group.peerDeliveryEpoch = (group.peerDeliveryEpoch ?? 0) + 1;
}

// A delivered envelope the group did not step: the core refused it (a
// response from a peer it holds no progress for, a proposal it drops, a
// local-only message type), or the runtime dropped it at a full inbound queue
// (raft-rs-inbound-queue.js). Kept per sender with how many of that sender's
// envelopes were not stepped, oldest sender evicted first past the bound. An
// observation for the group's status; it answers nothing.
function recordInboundStepRefusal(group, envelope, refused) {
  const sender = String(envelope.message?.from ?? envelope.from);
  const previous = group.inboundStepRefusals.get(sender);
  group.inboundStepRefusals.delete(sender);
  group.inboundStepRefusals.set(sender, deepFreeze({
    from: sender,
    msgType: envelope.message?.msgType ?? null,
    outcome: refused.outcome,
    reason: refused.reason,
    phase: refused.phase,
    refusalCount: (previous?.refusalCount ?? 0) + 1,
  }));
  if (group.inboundStepRefusals.size >
      INBOUND_STEP_REFUSAL_OBSERVATION_LIMIT) {
    group.inboundStepRefusals.delete(
      group.inboundStepRefusals.keys().next().value);
  }
  group.inboundRefusalEpoch = (group.inboundRefusalEpoch ?? 0) + 1;
}

function peerDeliveryFailed(group, raftPeerId, phase, cause, failedPeers) {
  const previous = group.peerDelivery.get(String(raftPeerId));
  recordPeerDelivery(group, raftPeerId, {
    outcome: PEER_DELIVERY_OUTCOME.FAILED,
    phase,
    reason: String(cause?.message || cause || RUNTIME_REASON.DELIVERY_FAILED),
    consecutiveFailures: previous?.outcome === PEER_DELIVERY_OUTCOME.FAILED ?
      previous.consecutiveFailures + 1 : 1,
  });
  failedPeers.add(String(raftPeerId));
  return null;
}

// The transport owner alone decides whether the peer received the message;
// a FAILED or DEFERRED outcome, including a contradictory one, is a failed
// delivery.
function settlePeerDelivery(group, raftPeerId, delivery, failedPeers) {
  // A port that resolved without a delivery envelope has no outcome: failed.
  const outcome = deliveryTransportOf(delivery);
  if (!isDeliveredTransportDeliveryOutcome(outcome)) {
    return peerDeliveryFailed(group, raftPeerId,
      outcome?.reasonCode === TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.NO_HANDLER ?
        RUNTIME_PHASE.SEND_NO_HANDLER : RUNTIME_PHASE.SEND,
      outcome?.error || outcome?.reasonCode, failedPeers);
  }
  recordPeerDelivery(group, raftPeerId, DELIVERED_PEER_OBSERVATION);
  return null;
}

function resolveSnapshotIndex(group, message) {
  return String(
    message.snapshot?.metadata?.index ||
    group.compactedSnapshotIndex ||
    DEFAULT_SNAPSHOT_INDEX,
  );
}

function resolveSnapshotLeaderBoundary(group, snapshotIndex) {
  return Number(
    group.compactedSnapshotIndex && group.compactedSnapshotIndex > 0n ?
      group.compactedSnapshotIndex :
      snapshotIndex,
  );
}

function notifySnapshotCatchupNeeded(group, address, message) {
  const snapshotIndex = resolveSnapshotIndex(group, message);
  const leaderBoundary = resolveSnapshotLeaderBoundary(group, snapshotIndex);
  if (typeof group.snapshotCatchupNeeded !== 'function' ||
      leaderBoundary <= 0) {
    recordPendingSnapshot(group, message, snapshotIndex, null);
    return null;
  }
  // The host schedules the catch-up on its own; the dispatch's answer, when
  // it gives one, settles the pending entry (raft-rs-pending-snapshot.js).
  recordPendingSnapshot(group, message, snapshotIndex,
    buildSnapshotCatchupDecision({
      outcome: RAFT_SNAPSHOT_CATCHUP_DECISION_OUTCOME.INSTALL_SNAPSHOT,
      followerAddress: address,
      startIndex: 1,
      failedIndex: leaderBoundary,
      leaderBoundary,
    }),
  );
  return null;
}

function awaitPeerDeliveryWithRetirement(
  group,
  raftPeerId,
  pending,
  failedPeers,
  signal,
) {
  return new Promise((resolve) => {
    let settled = false;
    let onAbort = null;
    const finish = (produce) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener(ABORT_EVENT, onAbort);
      resolve(produce());
    };
    onAbort = () => finish(() => peerDeliveryFailed(
      group,
      raftPeerId,
      RUNTIME_PHASE.SEND,
      LIFECYCLE_RETIREMENT_ABORT_REASON,
      failedPeers,
    ));
    if (signal.aborted) {
      pending.then(() => undefined, () => undefined);
      onAbort();
      return;
    }
    signal.addEventListener(ABORT_EVENT, onAbort, {once: true});
    pending.then(
      (delivery) => finish(() => settlePeerDelivery(
        group, raftPeerId, delivery, failedPeers)),
      (error) => finish(() => peerDeliveryFailed(
        group, raftPeerId, RUNTIME_PHASE.SEND, error, failedPeers)),
    );
  });
}

function deliverToPeer(group, message, failedPeers) {
  const retirementSignal = currentRetirementSignal();
  if (retirementSignal?.aborted === true) {
    return DELIVERY_RECORDED;
  }
  notePendingSnapshotHeartbeat(group, message);
  let address;
  try {
    address = group.resolvePeerAddress(message.to);
  } catch (error) {
    peerDeliveryFailed(group, message.to,
      RUNTIME_PHASE.ADDRESS_RESOLUTION, error, failedPeers);
    return DELIVERY_RECORDED;
  }
  if (message.msgType === RAFT_RS_MESSAGE_TYPE.SNAPSHOT) {
    notifySnapshotCatchupNeeded(group, address, message);
    return DELIVERY_RECORDED;
  }
  let delivered;
  try {
    delivered = group.sendToPeer(address, {
      protocol: RAFT_RS_TRANSPORT_PROTOCOL,
      groupId: group.groupId,
      from: message.from,
      to: message.to,
      message,
    });
  } catch (error) {
    peerDeliveryFailed(group, message.to, RUNTIME_PHASE.SEND, error,
      failedPeers);
    return DELIVERY_RECORDED;
  }
  // The transport is foreign I/O whose answer may be immediate or awaited:
  // the foreign-answer adapter names it, once, as a settled or pending turn.
  const answered = turnFromForeignAnswer(delivered);
  if (!answered.settled) {
    if (retirementSignal === null) {
      return pendingTurn(answered.pending.then(
        (delivery) => settlePeerDelivery(group, message.to, delivery,
          failedPeers),
        (error) => peerDeliveryFailed(group, message.to, RUNTIME_PHASE.SEND,
          error, failedPeers)));
    }
    return pendingTurn(awaitPeerDeliveryWithRetirement(
      group, message.to, answered.pending, failedPeers, retirementSignal,
    ));
  }
  settlePeerDelivery(group, message.to, answered.result, failedPeers);
  return DELIVERY_RECORDED;
}

function deliverPeerQueue(group, peerKey, queue, failedPeers, queueIndex = 0) {
  let idx = queueIndex;
  while (idx < queue.length) {
    if (failedPeers.has(peerKey) ||
        currentRetirementSignal()?.aborted === true) {
      return DELIVERY_RECORDED;
    }
    const delivered = deliverToPeer(group, queue[idx], failedPeers);
    if (delivered.settled) {
      idx += 1;
      continue;
    }
    return continueTurn(delivered, () =>
      deliverPeerQueue(group, peerKey, queue, failedPeers, idx + 1));
  }
  return DELIVERY_RECORDED;
}

function groupMessagesByPeer(messages, index, failedPeers) {
  const queuesByPeer = new Map();
  for (let i = index; i < messages.length; i += 1) {
    const message = messages[i];
    const peerKey = String(message.to);
    if (failedPeers.has(peerKey)) {
      continue;
    }
    let queue = queuesByPeer.get(peerKey);
    if (queue === undefined) {
      queue = [];
      queuesByPeer.set(peerKey, queue);
    }
    queue.push(message);
  }
  return queuesByPeer;
}

/**
 * Deliver a Ready's messages concurrently across distinct peers while
 * preserving strict FIFO order within each peer queue, with each peer's
 * outcome recorded against it.
 * @param {Object} group - The runtime group.
 * @param {Array<Object>} messages - The messages to deliver.
 * @param {number} [index] - The first message to deliver.
 * @param {Set<string>} [failedPeers] - Peers whose delivery failed in this
 *   batch; their later messages are dropped.
 * @return {Object} A settled turn when every delivery answered at once, a
 *   pending turn while one is awaited.
 */
function isBatchDeliverySkipped(messages, index) {
  return !Array.isArray(messages) || index >= messages.length ||
    currentRetirementSignal()?.aborted === true;
}

function sendMessages(group, messages, index = 0, failedPeers = null) {
  if (isBatchDeliverySkipped(messages, index)) {
    return DELIVERY_RECORDED;
  }
  const failed = failedPeers ?? new Set();
  if (messages.length - index === 1) {
    const message = messages[index];
    return failed.has(String(message.to)) ?
      DELIVERY_RECORDED :
      deliverToPeer(group, message, failed);
  }
  const queuesByPeer = groupMessagesByPeer(messages, index, failed);
  const pending = [];
  for (const [peerKey, queue] of queuesByPeer.entries()) {
    const turn = deliverPeerQueue(group, peerKey, queue, failed);
    if (!turn.settled) {
      pending.push(turn.pending);
    }
  }
  if (pending.length === 0) {
    return DELIVERY_RECORDED;
  }
  return pendingTurn(pending.length === 1 ?
    pending[0] :
    Promise.all(pending).then(() => null));
}

export {recordInboundStepRefusal, sendMessages};
