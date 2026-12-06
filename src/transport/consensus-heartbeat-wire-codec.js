/**
 * Canonical compact wire codec for ordinary raft-rs heartbeats inside
 * MessageRouter CONSENSUS_ENVELOPE batch frames.
 *
 * Ordinary heartbeats (msgType HEARTBEAT or HEARTBEAT_RESPONSE with empty
 * entries, no context, no snapshot, and zero position/reject fields) carry
 * fixed per-group routing metadata (targetAddress, groupId, from, to) across
 * every 60 ms tick. On each distinct outbound WebSocket incarnation (`ws`),
 * each route is assigned a bounded socket-local integer slot id under a
 * socket-unique `hbEpoch`:
 *   - First use on that socket (definition tuple, length 8):
 *       [slotId, msgType, term, commit, targetAddress, groupId, from, to]
 *   - Subsequent uses on that socket (reference tuple, length 4):
 *       [slotId, msgType, term, commit]
 *   - Overflow past MAX_HEARTBEAT_SLOTS_PER_CONNECTION (uninterned tuple):
 *       [UNINTERNED_SLOT_ID, msgType, term, commit, targetAddress, groupId, from, to]
 *
 * Outbound state is keyed by the live WebSocket object (`ws`), never by
 * `connectionInfo` or `connectionId` alone, so reconnects that reuse a
 * connection record get a brand-new `hbEpoch` and fresh slot definitions.
 * Provisional slot definitions in a pending batch are committed to the
 * socket's slot table ONLY after `ws.send` succeeds; refused or dropped
 * batches discard their provisional definitions so sender and receiver never
 * diverge.
 *
 * Inbound decode tables are bound primarily to each live authenticated
 * WebSocket (`inboundHeartbeatTablesBySocket: WeakMap<ws, ...>`) so dead
 * sockets are reclaimed immediately and live peers never evict each other even
 * in clusters larger than MAX_INBOUND_HEARTBEAT_TABLES. A bounded LRU Map
 * (`inboundHeartbeatTables`) covers socketless/direct callers. If a live
 * authenticated primary socket ever suffers a dictionary miss on a valid
 * 4-tuple reference, decode reports `dictionaryMiss: true` so the router can
 * fail closed AND autonomously reset that socket via existing connection
 * lifecycle authority, causing the peer to reconnect with a fresh `hbEpoch`
 * and re-emit 8-tuple definitions.
 */

import {
  RAFT_RS_MESSAGE_TYPE,
  RAFT_RS_TRANSPORT_PROTOCOL,
} from '../raft/raft-rs-ingress-constants.js';

const COMPACT_ZERO_POSITION = '0';
const COMPACT_REJECT_DEFAULT = false;
const COMPACT_EMPTY_ENTRIES = Object.freeze([]);
const COMPACT_DEF_TUPLE_LENGTH = 8;
const COMPACT_REF_TUPLE_LENGTH = 4;
const UNINTERNED_SLOT_ID = -1;
const MAX_HEARTBEAT_SLOTS_PER_CONNECTION = 4096;
const MAX_INBOUND_HEARTBEAT_TABLES = 512;
const EXPECTED_PAYLOAD_KEY_COUNT = 5;
const EXPECTED_MESSAGE_KEY_COUNT = 10;
const SLOT_KEY_SEPARATOR = '\u0000';
const EPOCH_SEPARATOR = ':hb:';
const DESCRIPTOR_VALUE_FIELD = 'value';
const TYPE_STRING = 'string';

const PAYLOAD_FIELD = Object.freeze({
  PROTOCOL: 'protocol',
  GROUP_ID: 'groupId',
  FROM: 'from',
  TO: 'to',
  MESSAGE: 'message',
});

const MESSAGE_FIELD = Object.freeze({
  FROM: 'from',
  TO: 'to',
  TERM: 'term',
  LOG_TERM: 'logTerm',
  INDEX: 'index',
  MSG_TYPE: 'msgType',
  ENTRIES: 'entries',
  COMMIT: 'commit',
  CONTEXT: 'context',
  REJECT: 'reject',
  REJECT_HINT: 'rejectHint',
  SNAPSHOT: 'snapshot',
});

function ownDataProperty(record, key) {
  if (!record || typeof record !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor && DESCRIPTOR_VALUE_FIELD in descriptor ?
    descriptor.value :
    undefined;
}

function isNonEmptyString(value) {
  return typeof value === TYPE_STRING && value.length > 0;
}

function isValidCompactMsgType(msgType) {
  return msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT ||
    msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE;
}

function hasZeroCompactHeartbeatDefaults(message) {
  return (
    ownDataProperty(message, MESSAGE_FIELD.LOG_TERM) === COMPACT_ZERO_POSITION &&
    ownDataProperty(message, MESSAGE_FIELD.INDEX) === COMPACT_ZERO_POSITION &&
    ownDataProperty(message, MESSAGE_FIELD.REJECT) === COMPACT_REJECT_DEFAULT &&
    ownDataProperty(message, MESSAGE_FIELD.REJECT_HINT) === COMPACT_ZERO_POSITION
  );
}

function hasCompactHeartbeatStrings(message) {
  return (
    isNonEmptyString(ownDataProperty(message, MESSAGE_FIELD.FROM)) &&
    isNonEmptyString(ownDataProperty(message, MESSAGE_FIELD.TO)) &&
    isNonEmptyString(ownDataProperty(message, MESSAGE_FIELD.TERM)) &&
    isNonEmptyString(ownDataProperty(message, MESSAGE_FIELD.COMMIT))
  );
}

function isCanonicalHeartbeatMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (MESSAGE_FIELD.CONTEXT in message || MESSAGE_FIELD.SNAPSHOT in message) {
    return false;
  }
  const msgType = ownDataProperty(message, MESSAGE_FIELD.MSG_TYPE);
  if (!isValidCompactMsgType(msgType)) return false;
  const entries = ownDataProperty(message, MESSAGE_FIELD.ENTRIES);
  if (!Array.isArray(entries) || entries.length !== 0) return false;
  return (
    Object.keys(message).length === EXPECTED_MESSAGE_KEY_COUNT &&
    hasCompactHeartbeatStrings(message) &&
    hasZeroCompactHeartbeatDefaults(message)
  );
}

function extractCompactableHeartbeat(entry) {
  const {targetAddress, payload} = entry;
  if (!isNonEmptyString(targetAddress) || !payload || typeof payload !== 'object') {
    return null;
  }
  if (Object.keys(payload).length !== EXPECTED_PAYLOAD_KEY_COUNT) return null;
  if (ownDataProperty(payload, PAYLOAD_FIELD.PROTOCOL) !== RAFT_RS_TRANSPORT_PROTOCOL) {
    return null;
  }
  const groupId = ownDataProperty(payload, PAYLOAD_FIELD.GROUP_ID);
  const from = ownDataProperty(payload, PAYLOAD_FIELD.FROM);
  const to = ownDataProperty(payload, PAYLOAD_FIELD.TO);
  const message = ownDataProperty(payload, PAYLOAD_FIELD.MESSAGE);
  if (!isNonEmptyString(groupId) || !isCanonicalHeartbeatMessage(message)) {
    return null;
  }
  if (from !== message.from || to !== message.to) return null;
  return {
    targetAddress,
    groupId,
    from,
    to,
    msgType: message.msgType,
    term: message.term,
    commit: message.commit,
  };
}

function getOrCreateOutboundSocketTable(deliveryState, connection) {
  const ws = connection?.ws;
  if (!ws || typeof ws !== 'object') return null;
  let table = deliveryState.outboundHeartbeatTables.get(ws);
  if (!table) {
    const connectionId = connection.connectionId;
    if (!isNonEmptyString(connectionId)) return null;
    deliveryState.nextHeartbeatEpochSeq += 1;
    table = {
      epoch: `${connectionId}${EPOCH_SEPARATOR}${deliveryState.nextHeartbeatEpochSeq}`,
      slots: new Map(),
      nextSlot: 0,
    };
    deliveryState.outboundHeartbeatTables.set(ws, table);
  }
  return table;
}

function routeSlotKey(hb) {
  return `${hb.targetAddress}${SLOT_KEY_SEPARATOR}${hb.groupId}` +
    `${SLOT_KEY_SEPARATOR}${hb.from}${SLOT_KEY_SEPARATOR}${hb.to}`;
}

function lookupExistingSlot(table, pendingSlots, key) {
  if (table.slots.has(key)) return table.slots.get(key);
  if (pendingSlots && pendingSlots.has(key)) return pendingSlots.get(key);
  return undefined;
}

function encodeCompactHeartbeatEntry(deliveryState, connection, pendingSlots, entry) {
  const table = getOrCreateOutboundSocketTable(deliveryState, connection);
  if (table === null) {
    return null;
  }
  const hb = extractCompactableHeartbeat(entry);
  if (hb === null) {
    return null;
  }
  const key = routeSlotKey(hb);
  const existingSlot = lookupExistingSlot(table, pendingSlots, key);
  if (existingSlot !== undefined) {
    return {
      compact: true,
      hbEpoch: table.epoch,
      encodedEntry: JSON.stringify([existingSlot, hb.msgType, hb.term, hb.commit]),
      newSlotKey: null,
      newSlotId: null,
    };
  }
  const pendingCount = pendingSlots ? pendingSlots.size : 0;
  const candidateSlot = table.nextSlot + pendingCount;
  const canIntern = candidateSlot < MAX_HEARTBEAT_SLOTS_PER_CONNECTION;
  const slotId = canIntern ? candidateSlot : UNINTERNED_SLOT_ID;
  const encodedEntry = JSON.stringify([
    slotId,
    hb.msgType,
    hb.term,
    hb.commit,
    hb.targetAddress,
    hb.groupId,
    hb.from,
    hb.to,
  ]);
  return {
    compact: true,
    hbEpoch: table.epoch,
    encodedEntry,
    newSlotKey: canIntern ? key : null,
    newSlotId: canIntern ? slotId : null,
  };
}

function commitPendingHeartbeatSlots(deliveryState, ws, pendingSlots) {
  if (!ws || !pendingSlots || pendingSlots.size === 0) return;
  const table = deliveryState.outboundHeartbeatTables.get(ws);
  if (!table) return;
  for (const [key, slotId] of pendingSlots.entries()) {
    table.slots.set(key, slotId);
    if (slotId >= table.nextSlot) {
      table.nextSlot = slotId + 1;
    }
  }
  pendingSlots.clear();
}

function inboundTableKey(sourceNodeId, hbEpoch) {
  return `${sourceNodeId}${SLOT_KEY_SEPARATOR}${hbEpoch}`;
}

function getOrCreateInboundSlotTable(inboundTables, sourceNodeId, hbEpoch) {
  const key = inboundTableKey(sourceNodeId, hbEpoch);
  const existing = inboundTables.get(key);
  if (existing) {
    inboundTables.delete(key);
    inboundTables.set(key, existing);
    return existing;
  }
  const fresh = new Map();
  inboundTables.set(key, fresh);
  if (inboundTables.size > MAX_INBOUND_HEARTBEAT_TABLES) {
    inboundTables.delete(inboundTables.keys().next().value);
  }
  return fresh;
}

function lookupInboundSlot(inboundTables, sourceNodeId, hbEpoch, slotId) {
  const key = inboundTableKey(sourceNodeId, hbEpoch);
  const slots = inboundTables.get(key);
  if (!slots) return null;
  const route = slots.get(slotId) ?? null;
  if (route !== null) {
    inboundTables.delete(key);
    inboundTables.set(key, slots);
  }
  return route;
}

function buildDecodedHeartbeatEntry(route, msgType, term, commit) {
  return {
    targetAddress: route.targetAddress,
    payload: {
      protocol: RAFT_RS_TRANSPORT_PROTOCOL,
      groupId: route.groupId,
      from: route.from,
      to: route.to,
      message: {
        from: route.from,
        to: route.to,
        term,
        logTerm: COMPACT_ZERO_POSITION,
        index: COMPACT_ZERO_POSITION,
        msgType,
        entries: [...COMPACT_EMPTY_ENTRIES],
        commit,
        reject: COMPACT_REJECT_DEFAULT,
        rejectHint: COMPACT_ZERO_POSITION,
      },
    },
  };
}

function isValidCompactHeader(slotId, msgType, term, commit) {
  return Number.isSafeInteger(slotId) &&
    isValidCompactMsgType(msgType) &&
    isNonEmptyString(term) &&
    isNonEmptyString(commit);
}

function getOrCreateSocketInboundSlots(socketTables, ws, sourceNodeId, hbEpoch) {
  let state = socketTables.get(ws);
  if (!state || state.sourceNodeId !== sourceNodeId || state.hbEpoch !== hbEpoch) {
    state = {sourceNodeId, hbEpoch, slots: new Map()};
    socketTables.set(ws, state);
  }
  return state.slots;
}

function lookupSocketInboundSlot(socketTables, ws, sourceNodeId, hbEpoch, slotId) {
  const state = socketTables.get(ws);
  if (!state || state.sourceNodeId !== sourceNodeId || state.hbEpoch !== hbEpoch) {
    return null;
  }
  return state.slots.get(slotId) ?? null;
}

function clearInboundHeartbeatState(deliveryState, {ws = null, sourceNodeId = null} = {}) {
  if (ws && typeof ws === 'object') {
    deliveryState.inboundHeartbeatTablesBySocket?.delete(ws);
  }
  if (isNonEmptyString(sourceNodeId) && deliveryState.inboundHeartbeatTables) {
    const prefix = `${sourceNodeId}${SLOT_KEY_SEPARATOR}`;
    for (const key of deliveryState.inboundHeartbeatTables.keys()) {
      if (key.startsWith(prefix)) {
        deliveryState.inboundHeartbeatTables.delete(key);
      }
    }
  }
}

function decodeDefinitionTuple(deliveryState, sourceNodeId, hbEpoch, rawEntry, ws) {
  const [slotId, msgType, term, commit, targetAddress, groupId, from, to] = rawEntry;
  if (!isNonEmptyString(targetAddress) ||
      !isNonEmptyString(groupId) ||
      !isNonEmptyString(from) ||
      !isNonEmptyString(to)) {
    return {entry: null, dictionaryMiss: false};
  }
  const route = Object.freeze({targetAddress, groupId, from, to});
  if (slotId >= 0 && slotId < MAX_HEARTBEAT_SLOTS_PER_CONNECTION) {
    const slots = ws && typeof ws === 'object' && deliveryState.inboundHeartbeatTablesBySocket ?
      getOrCreateSocketInboundSlots(
        deliveryState.inboundHeartbeatTablesBySocket, ws, sourceNodeId, hbEpoch,
      ) :
      getOrCreateInboundSlotTable(
        deliveryState.inboundHeartbeatTables, sourceNodeId, hbEpoch,
      );
    slots.set(slotId, route);
  } else if (slotId !== UNINTERNED_SLOT_ID) {
    return {entry: null, dictionaryMiss: false};
  }
  return {
    entry: buildDecodedHeartbeatEntry(route, msgType, term, commit),
    dictionaryMiss: false,
  };
}

function decodeReferenceTuple(deliveryState, sourceNodeId, hbEpoch, rawEntry, ws) {
  const [slotId, msgType, term, commit] = rawEntry;
  if (slotId < 0 || slotId >= MAX_HEARTBEAT_SLOTS_PER_CONNECTION) {
    return {entry: null, dictionaryMiss: false};
  }
  const route = ws && typeof ws === 'object' && deliveryState.inboundHeartbeatTablesBySocket ?
    lookupSocketInboundSlot(
      deliveryState.inboundHeartbeatTablesBySocket, ws, sourceNodeId, hbEpoch, slotId,
    ) :
    lookupInboundSlot(
      deliveryState.inboundHeartbeatTables, sourceNodeId, hbEpoch, slotId,
    );
  return route ?
    {entry: buildDecodedHeartbeatEntry(route, msgType, term, commit), dictionaryMiss: false} :
    {entry: null, dictionaryMiss: true};
}

function decodeCompactHeartbeatTuple(deliveryState, sourceNodeId, hbEpoch, rawEntry, ws) {
  if (!isNonEmptyString(sourceNodeId) || !isNonEmptyString(hbEpoch)) {
    return {entry: null, dictionaryMiss: false};
  }
  const len = rawEntry.length;
  if (len !== COMPACT_REF_TUPLE_LENGTH && len !== COMPACT_DEF_TUPLE_LENGTH) {
    return {entry: null, dictionaryMiss: false};
  }
  const [slotId, msgType, term, commit] = rawEntry;
  if (!isValidCompactHeader(slotId, msgType, term, commit)) {
    return {entry: null, dictionaryMiss: false};
  }
  if (len === COMPACT_REF_TUPLE_LENGTH) {
    return decodeReferenceTuple(deliveryState, sourceNodeId, hbEpoch, rawEntry, ws);
  }
  return decodeDefinitionTuple(deliveryState, sourceNodeId, hbEpoch, rawEntry, ws);
}

function decodeConsensusBatchEntry(deliveryState, sourceNodeId, hbEpoch, rawEntry, ws = null) {
  if (!Array.isArray(rawEntry)) {
    return {entry: rawEntry, dictionaryMiss: false};
  }
  return decodeCompactHeartbeatTuple(deliveryState, sourceNodeId, hbEpoch, rawEntry, ws);
}

export {
  clearInboundHeartbeatState,
  commitPendingHeartbeatSlots,
  decodeConsensusBatchEntry,
  encodeCompactHeartbeatEntry,
};
