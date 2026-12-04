import {deepFreeze} from './raft-operation-port.js';
import {RAFT_OPERATION_OUTCOME} from './raft-operation-port-constants.js';
import {RAFT_RS_INITIAL_APPLIED} from './raft-rs-group-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from './raft-rs-ingress-constants.js';
import {
  DEFAULT_MAX_INBOUND_QUEUE_BYTES,
  DEFAULT_MAX_INBOUND_QUEUE_LENGTH,
  RUNTIME_PHASE,
  RUNTIME_REASON,
} from './raft-rs-runtime-owner-constants.js';

// Only HEARTBEAT_RESPONSE may batch before drainReady: APPEND_RESPONSE can
// commit a ConfChange whose membership removal must apply before the next
// queued envelope steps (verified by CA1 / transfer-leadership-drain-oracle).
const BATCHABLE_INBOUND_RESPONSE_TYPES = Object.freeze(new Set([
  RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
]));

// A delivery the full queue dropped: answered as a drop, not as a refusal of
// its sender (as a delivery dropped before the identity is durable), and
// recorded with the group's inbound step refusals - per sender, counted, in
// its status.
const INBOUND_QUEUE_FULL = deepFreeze({
  outcome: RAFT_OPERATION_OUTCOME.CORE_OK,
  reason: RUNTIME_REASON.INBOUND_DROPPED_QUEUE_FULL,
  phase: RUNTIME_PHASE.ADMISSION,
});

// What one envelope's fixed fields (identities, positions, type) and one
// entry's fixed fields weigh, on top of the base64 strings they carry.
const ENVELOPE_FIXED_BYTES = 64;
const ENTRY_FIXED_BYTES = 32;
const NO_TERM = '0';
const MIN_COMPACT_HEAD = 64;
const COMPACT_HEAD_RATIO = 2;

function inboundQueueLength(group) {
  return group.inbound.length - group.inboundHead;
}

function clearInboundQueue(group) {
  group.inbound.length = 0;
  group.inboundHead = 0;
  group.inboundBytes = 0;
}

function hasHigherTermInboundQueued(group, term) {
  const coreTerm = BigInt(term);
  const {inbound} = group;
  for (let i = group.inboundHead; i < inbound.length; i += 1) {
    const envelope = inbound[i];
    if (BigInt(envelope?.message?.term ?? NO_TERM) > coreTerm) {
      return true;
    }
  }
  return false;
}

/**
 * The bytes a delivered envelope holds in the queue: its fixed fields and the
 * base64 strings it carries (each entry's data, the message's context), so a
 * catch-up append counts as what it is.
 * @param {Object} envelope - A raft-rs transport envelope.
 * @return {number}
 */
function inboundEnvelopeBytes(envelope) {
  const message = envelope?.message;
  let bytes = ENVELOPE_FIXED_BYTES + (message?.context?.length ?? 0);
  for (const entry of message?.entries ?? []) {
    bytes += ENTRY_FIXED_BYTES + (entry?.data?.length ?? 0);
  }
  return bytes;
}

// The envelope as delivered, frozen: a later change of the caller's object
// cannot reach the queued copy.
function snapshotEnvelope(envelope) {
  return deepFreeze({
    ...envelope,
    message: envelope.message && typeof envelope.message === 'object' ?
      {...envelope.message} : envelope.message,
  });
}

/**
 * Queue a delivered envelope unless the group's queue is full, in envelopes
 * or in bytes. One that does not fit is not queued and the caller drops it:
 * raft re-sends or re-times every message type on this path, while a held
 * group would stop for a retry window and be rebuilt from disk (load slows
 * consensus, never stops it).
 * @param {Object} group - The runtime owner's group record.
 * @param {Object} envelope - The admitted envelope.
 * @return {boolean} Whether it was queued.
 */
function queueInboundEnvelope(group, envelope) {
  const bytes = inboundEnvelopeBytes(envelope);
  if (inboundQueueLength(group) >= DEFAULT_MAX_INBOUND_QUEUE_LENGTH ||
      group.inboundBytes + bytes > DEFAULT_MAX_INBOUND_QUEUE_BYTES) {
    return false;
  }
  group.inbound.push(snapshotEnvelope(envelope));
  group.inboundBytes += bytes;
  return true;
}

function dequeueInboundEnvelope(group) {
  const {inbound, inboundHead} = group;
  if (inboundHead >= inbound.length) return undefined;
  const envelope = inbound[inboundHead];
  inbound[inboundHead] = undefined;
  const nextHead = inboundHead + 1;
  if (nextHead >= inbound.length) {
    inbound.length = 0;
    group.inboundHead = 0;
  } else if (nextHead >= MIN_COMPACT_HEAD &&
      nextHead * COMPACT_HEAD_RATIO >= inbound.length) {
    group.inbound = inbound.slice(nextHead);
    group.inboundHead = 0;
  } else {
    group.inboundHead = nextHead;
  }
  group.inboundBytes = Math.max(0, group.inboundBytes - inboundEnvelopeBytes(envelope));
  return envelope;
}

function peekInboundEnvelope(group) {
  return group.inboundHead < group.inbound.length ?
    group.inbound[group.inboundHead] :
    undefined;
}

function isBatchableInboundEnvelope(group, envelope) {
  return Boolean(
    envelope &&
    BATCHABLE_INBOUND_RESPONSE_TYPES.has(envelope.message?.msgType) &&
    group.pendingSnapshotPeers.size === 0,
  );
}

function pendingSnapshotAckMessage(group, message) {
  const from = String(message?.from);
  const pending = group.pendingSnapshotPeers.get(from);
  if (pending === undefined ||
      message?.msgType !== RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE ||
      BigInt(message.commit || RAFT_RS_INITIAL_APPLIED) < BigInt(pending)) {
    return null;
  }
  group.pendingSnapshotPeers.delete(from);
  return {
    msgType: RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE,
    from: message.from, to: group.peerId, term: message.term,
    index: message.commit, reject: false,
  };
}

function stepBatchableInboundResponses(
  group, firstEnvelope, budget, canContinueBatch, stepEnvelope, onStepped,
) {
  if (!isBatchableInboundEnvelope(group, firstEnvelope)) {
    return null;
  }
  while (budget.canContinue() && canContinueBatch() &&
      isBatchableInboundEnvelope(group, peekInboundEnvelope(group))) {
    budget.consume();
    const nextEnvelope = dequeueInboundEnvelope(group);
    const next = stepEnvelope(nextEnvelope);
    if (next.done) return next;
    if (next.stepped) onStepped(nextEnvelope);
  }
  return null;
}

export {
  INBOUND_QUEUE_FULL,
  clearInboundQueue,
  dequeueInboundEnvelope,
  hasHigherTermInboundQueued,
  inboundQueueLength,
  isBatchableInboundEnvelope,
  peekInboundEnvelope,
  pendingSnapshotAckMessage,
  queueInboundEnvelope,
  stepBatchableInboundResponses,
};
