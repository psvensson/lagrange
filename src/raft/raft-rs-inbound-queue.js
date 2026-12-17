import {types} from 'node:util';
import {deepFreeze} from './raft-operation-port.js';
import {RAFT_OPERATION_OUTCOME} from './raft-operation-port-constants.js';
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

// Leader and candidate request types whose higher term causes raft-rs::step()
// to advance the receiver's term and discard lower-term heartbeats. PreVote
// requests never advance term, responses do not displace queued leader/transfer
// heartbeats, and MsgTransferLeader carries no term advancement.
const TERM_ADVANCING_MESSAGE_TYPES = Object.freeze(new Set([
  RAFT_RS_MESSAGE_TYPE.APPEND,
  RAFT_RS_MESSAGE_TYPE.HEARTBEAT,
  RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE,
  RAFT_RS_MESSAGE_TYPE.SNAPSHOT,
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
const ZERO_POSITION = 0n;
const MIN_COMPACT_HEAD = 64;
const COMPACT_HEAD_RATIO = 2;
const DECIMAL_DIGITS = /^\d+$/u;
const HEARTBEAT_KEY_SEPARATOR = '\0';
const CONTEXT_FIELD = 'context';

function createInboundQueueState() {
  return {
    inbound: [],
    inboundHead: 0,
    inboundCount: 0,
    inboundBytes: 0,
    inboundHeartbeats: new Map(),
  };
}

function inboundQueueLength(group) {
  return group.inboundCount;
}

function clearInboundQueue(group) {
  group.inbound.length = 0;
  group.inboundHead = 0;
  group.inboundCount = 0;
  group.inboundBytes = 0;
  group.inboundHeartbeats.clear();
}

function hasHigherTermInboundQueued(group, term) {
  if (group.inboundCount === 0) return false;
  const coreTerm = BigInt(term);
  const {inbound} = group;
  for (let i = group.inboundHead; i < inbound.length; i += 1) {
    const envelope = inbound[i];
    if (envelope === undefined) continue;
    if (BigInt(envelope?.message?.term ?? NO_TERM) > coreTerm) {
      return true;
    }
  }
  return false;
}

function hasEmptyContext(context) {
  if (context === undefined || context === null) return true;
  if (typeof context === 'string') return context.length === 0;
  if (ArrayBuffer.isView(context)) return context.byteLength === 0;
  if (Array.isArray(context)) return context.length === 0;
  return false;
}

function contextByteLength(context) {
  if (context === undefined || context === null) return 0;
  if (ArrayBuffer.isView(context)) return context.byteLength;
  return typeof context.length === 'number' ? context.length : 0;
}

function parseNonNegativeBigInt(value, defaultValue = null) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === 'bigint') return value >= ZERO_POSITION ? value : null;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  }
  if (typeof value === 'string' && DECIMAL_DIGITS.test(value)) {
    return BigInt(value);
  }
  return null;
}

function parseSenderId(from) {
  if (typeof from === 'string' && from.length > 0) return from;
  if (typeof from === 'number' && Number.isSafeInteger(from)) return String(from);
  if (typeof from === 'bigint') return String(from);
  return null;
}

function isContextFreeHeartbeatMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.msgType !== RAFT_RS_MESSAGE_TYPE.HEARTBEAT) return false;
  if (!hasEmptyContext(message.context)) return false;
  return (message.entries?.length ?? 0) === 0 && message.snapshot == null;
}

// A context-free MsgHeartbeat carries no ReadIndex payload, entries, or
// snapshot, and names a concrete (from, term, commit). Anything opaque or
// context-bearing returns null and is never coalesced or evicted.
function parseContextFreeHeartbeat(envelope) {
  const message = envelope?.message;
  if (!isContextFreeHeartbeatMessage(message)) return null;
  const from = parseSenderId(message.from);
  const term = parseNonNegativeBigInt(message.term, null);
  const commit = parseNonNegativeBigInt(message.commit, ZERO_POSITION);
  if (from === null || term === null || term <= ZERO_POSITION || commit === null) {
    return null;
  }
  return {key: `${from}${HEARTBEAT_KEY_SEPARATOR}${term}`, term, commit};
}

function termAdvancingIncomingTerm(message) {
  if (!message || typeof message !== 'object') return null;
  if (!TERM_ADVANCING_MESSAGE_TYPES.has(message.msgType)) return null;
  const term = parseNonNegativeBigInt(message.term, null);
  return term !== null && term > ZERO_POSITION ? term : null;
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
  let bytes = ENVELOPE_FIXED_BYTES + contextByteLength(message?.context);
  for (const entry of message?.entries ?? []) {
    bytes += ENTRY_FIXED_BYTES + (entry?.data?.length ?? 0);
  }
  return bytes;
}

function cloneContextValue(context) {
  if (Buffer.isBuffer(context)) return Buffer.from(context);
  if (ArrayBuffer.isView(context)) {
    return new Uint8Array(context.buffer, context.byteOffset, context.byteLength).slice();
  }
  return Array.isArray(context) ? [...context] : context;
}

const MESSAGE_FIELD = 'message';
const ENTRIES_FIELD = 'entries';
const LENGTH_FIELD = 'length';

function isPrimitiveValue(value) {
  return value === null || (typeof value !== 'object' && typeof value !== 'function');
}

function isPlainEmptyArray(value) {
  if (!Array.isArray(value) || types.isProxy(value)) return false;
  if (Object.getPrototypeOf(value) !== Array.prototype || value.length !== 0) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === 1 && keys[0] === LENGTH_FIELD;
}

function isFlatRecord(record, skipKey = null) {
  if (Object.getOwnPropertySymbols(record).length > 0) return false;
  for (const key in record) {
    if (key !== skipKey && Object.hasOwn(record, key) && !isPrimitiveValue(record[key])) {
      return false;
    }
  }
  return true;
}

function findFlatEmptyEntries(copiedMessage) {
  if (Object.getOwnPropertySymbols(copiedMessage).length > 0) return null;
  let emptyEntries;
  for (const key in copiedMessage) {
    if (Object.hasOwn(copiedMessage, key)) {
      const value = copiedMessage[key];
      if (!isPrimitiveValue(value)) {
        if (key !== ENTRIES_FIELD || !isPlainEmptyArray(value)) {
          return null;
        }
        emptyEntries = value;
      }
    }
  }
  return emptyEntries;
}

function tryFlatFreezeEnvelope(copiedEnvelope, copiedMessage, rawMessage) {
  if (Object.hasOwn(copiedMessage, CONTEXT_FIELD) || Object.hasOwn(rawMessage, CONTEXT_FIELD)) {
    return null;
  }
  const emptyEntries = findFlatEmptyEntries(copiedMessage);
  if (emptyEntries === null) return null;
  if (!isFlatRecord(copiedEnvelope, MESSAGE_FIELD)) return null;
  if (emptyEntries !== undefined) {
    Object.freeze(emptyEntries);
  }
  Object.freeze(copiedMessage);
  return Object.freeze(copiedEnvelope);
}

// The envelope as delivered, frozen: a later change of the caller's object
// cannot reach the queued copy.
function snapshotEnvelope(envelope) {
  if (envelope === null || envelope === undefined) {
    return envelope.message;
  }
  const copiedEnvelope = {...envelope};
  const rawMessage = Object.hasOwn(copiedEnvelope, MESSAGE_FIELD) ?
    copiedEnvelope.message :
    envelope.message;
  if (!rawMessage || typeof rawMessage !== 'object') {
    copiedEnvelope.message = rawMessage;
    return deepFreeze(copiedEnvelope);
  }
  const copiedMessage = {...rawMessage};
  copiedEnvelope.message = copiedMessage;
  const flat = tryFlatFreezeEnvelope(copiedEnvelope, copiedMessage, rawMessage);
  if (flat !== null) return flat;
  if (Object.hasOwn(copiedMessage, CONTEXT_FIELD)) {
    copiedMessage.context = cloneContextValue(copiedMessage.context);
  } else if (Object.hasOwn(rawMessage, CONTEXT_FIELD)) {
    copiedMessage.context = cloneContextValue(rawMessage.context);
  }
  return deepFreeze(copiedEnvelope);
}

function compactInboundArray(group) {
  const {inbound, inboundHead, inboundHeartbeats} = group;
  if (group.inboundCount === 0) {
    inbound.length = 0;
    group.inboundHead = 0;
    return;
  }
  const slotByIndex = inboundHeartbeats.size > 0 ? new Map() : null;
  if (slotByIndex !== null) {
    for (const slot of inboundHeartbeats.values()) {
      slotByIndex.set(slot.index, slot);
    }
  }
  const compacted = [];
  for (let i = inboundHead; i < inbound.length; i += 1) {
    const envelope = inbound[i];
    if (envelope === undefined) continue;
    const slot = slotByIndex?.get(i);
    if (slot !== undefined) slot.index = compacted.length;
    compacted.push(envelope);
  }
  group.inbound = compacted;
  group.inboundHead = 0;
}

function trimInboundBoundaries(group) {
  const {inbound} = group;
  if (group.inboundCount === 0) {
    inbound.length = 0;
    group.inboundHead = 0;
    return;
  }
  while (group.inboundHead < inbound.length && inbound[group.inboundHead] === undefined) {
    group.inboundHead += 1;
  }
  while (inbound.length > group.inboundHead && inbound[inbound.length - 1] === undefined) {
    inbound.pop();
  }
  if (inbound.length >= MIN_COMPACT_HEAD &&
      group.inboundCount * COMPACT_HEAD_RATIO <= inbound.length) {
    compactInboundArray(group);
  }
}

function collectEvictableHeartbeats(group, message, incomingHeartbeat) {
  if (group.inboundHeartbeats.size === 0) {
    return {superseded: false, evictions: [], evictBytes: 0};
  }
  if (incomingHeartbeat !== null) {
    const existing = group.inboundHeartbeats.get(incomingHeartbeat.key);
    if (existing !== undefined && existing.commit > incomingHeartbeat.commit) {
      return {superseded: true, evictions: [], evictBytes: 0};
    }
  }
  const incomingTerm = termAdvancingIncomingTerm(message);
  const evictions = [];
  let evictBytes = 0;
  for (const [key, slot] of group.inboundHeartbeats) {
    const sameSenderTerm = incomingHeartbeat !== null && key === incomingHeartbeat.key;
    const staleLowerTerm = incomingTerm !== null && slot.term < incomingTerm;
    if (sameSenderTerm || staleLowerTerm) {
      evictions.push({key, slot});
      evictBytes += slot.bytes;
    }
  }
  return {superseded: false, evictions, evictBytes};
}

function evictHeartbeatSlots(group, evictions) {
  if (evictions.length === 0) return;
  for (const {key, slot} of evictions) {
    group.inbound[slot.index] = undefined;
    group.inboundCount -= 1;
    group.inboundBytes = Math.max(0, group.inboundBytes - slot.bytes);
    group.inboundHeartbeats.delete(key);
  }
  trimInboundBoundaries(group);
}

/**
 * Queue a delivered envelope unless the group's queue is full, in envelopes
 * or in bytes. One that does not fit is not queued and the caller drops it:
 * raft re-sends or re-times every message type on this path, while a held
 * group would stop for a retry window and be rebuilt from disk (load slows
 * consensus, never stops it).
 *
 * Context-free MsgHeartbeat envelopes coalesce per (from, term): a lower-commit
 * arrival is dropped in favor of the queued higher-commit heartbeat, while a
 * commit >= queued arrival removes the older slot and appends at the tail so
 * intervening MsgAppend envelopes still step before the newer commit heartbeat.
 * Higher-term term-advancing messages evict stale lower-term context-free
 * heartbeats; PreVote and ReadIndex context-bearing heartbeats never evict or
 * coalesce.
 * @param {Object} group - The runtime owner's group record.
 * @param {Object} envelope - The admitted envelope.
 * @return {boolean} Whether it was queued (or coalesced).
 */
function queueInboundEnvelope(group, envelope) {
  const incomingHeartbeat = parseContextFreeHeartbeat(envelope);
  const {superseded, evictions, evictBytes} = collectEvictableHeartbeats(
    group, envelope?.message, incomingHeartbeat,
  );
  if (superseded) {
    return true;
  }
  const bytes = inboundEnvelopeBytes(envelope);
  const nextCount = group.inboundCount - evictions.length;
  const nextBytes = Math.max(0, group.inboundBytes - evictBytes) + bytes;
  if (nextCount >= DEFAULT_MAX_INBOUND_QUEUE_LENGTH ||
      nextBytes > DEFAULT_MAX_INBOUND_QUEUE_BYTES) {
    return false;
  }
  evictHeartbeatSlots(group, evictions);
  const index = group.inbound.length;
  group.inbound.push(snapshotEnvelope(envelope));
  group.inboundCount += 1;
  group.inboundBytes += bytes;
  if (incomingHeartbeat !== null) {
    group.inboundHeartbeats.set(incomingHeartbeat.key, {
      index,
      term: incomingHeartbeat.term,
      commit: incomingHeartbeat.commit,
      bytes,
    });
  }
  return true;
}

function dequeueInboundEnvelope(group) {
  if (group.inboundCount === 0) return undefined;
  const index = group.inboundHead;
  const envelope = group.inbound[index];
  group.inbound[index] = undefined;
  group.inboundCount -= 1;
  group.inboundBytes = Math.max(0, group.inboundBytes - inboundEnvelopeBytes(envelope));
  const heartbeat = parseContextFreeHeartbeat(envelope);
  if (heartbeat !== null) {
    const slot = group.inboundHeartbeats.get(heartbeat.key);
    if (slot !== undefined && slot.index === index) {
      group.inboundHeartbeats.delete(heartbeat.key);
    }
  }
  trimInboundBoundaries(group);
  return envelope;
}

function peekInboundEnvelope(group) {
  return group.inboundCount > 0 ?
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

function stepBatchableInboundResponses(
  group, firstEnvelope, budget, canContinueBatch, stepEnvelope, onStepped,
) {
  if (!isBatchableInboundEnvelope(group, firstEnvelope)) {
    return null;
  }
  while (budget.canContinue() && !budget.shouldYieldMacrotask?.() && canContinueBatch() &&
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
  createInboundQueueState,
  dequeueInboundEnvelope,
  hasHigherTermInboundQueued,
  inboundQueueLength,
  queueInboundEnvelope,
  stepBatchableInboundResponses,
};
