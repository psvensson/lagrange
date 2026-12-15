// The consensus delivery class: how raft-rs envelopes travel between the
// routers of two replicas of consensus groups (partition, message group or
// WASM service alike).
//
// The sending router declares the class on the frame (CONSENSUS_ENVELOPE) and
// batches envelopes for one directed peer pair. Plain heartbeats can share
// one check-phase flush. Other messages expedite that same FIFO batch. Raft re-sends what a peer did not receive, so
// nothing answers the frame: no ACK, no SERVICE_RESPONSE, no delivery
// lifetime, no deadline timer, no pending waiter and no queued or
// reconnecting fallback.
//
// Byte accounting per directed pair includes pending application batches for
// that peer, the socket's buffered bytes (`ws.bufferedAmount`) and the new
// encoded batch, bounded both per peer (`consensusMaxPeerBufferedBytes`) and
// across all peers on the router (`consensusMaxTotalBufferedBytes`). At either
// bound the unsent envelope or batch is refused with a named reason, counted
// in `consensusDelivery.sendRefusals`, its resources released and the failure
// reported to Raft. Pending batches are bound to the connection incarnation:
// closing or replacing a connection settles and drops the old connection's
// pending batch rather than replaying it through a successor socket. Local
// delivery outcomes settle truthfully when written to the socket (or refused).
import {
  CONSENSUS_RECEIPT_REFUSAL,
  CONSENSUS_SEND_REFUSAL,
  TRANSPORT_DEFAULT,
} from '../constants/transport.js';
import {RAFT_RS_MESSAGE_TYPE} from '../raft/raft-rs-ingress-constants.js';
import {
  clearInboundHeartbeatState,
  commitPendingHeartbeatSlots,
  decodeConsensusBatchEntry,
  encodeCompactHeartbeatEntry,
} from './consensus-heartbeat-wire-codec.js';
import {MESSAGE_ROUTER_SHARED} from './message-router-shared.js';
import {
  OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE,
  ROUTER_CONNECTION_CLOSED_ERROR_CODE,
  ROUTER_NO_CONNECTION_ERROR_CODE,
} from './transport-error-codes.js';
import {buildDeliveryEnvelope} from './transport-semantic-outcome.js';

const {
  ConnectionState,
  ROUTER_ADDRESS,
  ROUTER_ERROR_MSG,
  ROUTER_LOG_MSG,
  RouterMessageType,
  TRANSPORT_NUM,
  TRANSPORT_TYPEOF,
  WebSocket,
  isRaftTransportPayload,
  queueMicrotaskFn,
} = MESSAGE_ROUTER_SHARED;

// Every written envelope has the same outcome: the router wrote it.
const CONSENSUS_ENVELOPE_WRITTEN = buildDeliveryEnvelope({acknowledged: true});
const NO_ERROR_CODE = null;
const COMPUTED_REASON_CODE = null;
// Bound the work of constructing and dispatching any one frame.
const MAX_CONSENSUS_BATCH_ITEMS = 64;
// A refusal is counted under its reason, or under reason:code when the
// handler's throw named a code.
const REFUSAL_KEY_SEPARATOR = ':';

function notWritten(error, errorCode, reasonCode = COMPUTED_REASON_CODE) {
  return buildDeliveryEnvelope({
    acknowledged: false,
    deferRetry: false,
    error,
    errorCode,
    ...(reasonCode === COMPUTED_REASON_CODE ? {} : {reasonCode}),
  });
}

function targetNodeOf(router, targetAddress) {
  return router.parseAddress(targetAddress).nodeId ||
    router.resolveServiceNode?.(targetAddress) || null;
}

function openConnectionTo(router, targetNodeId) {
  const connection = router.nodeConnections.get(targetNodeId);
  return connection && connection.retired !== true &&
    connection.state === ConnectionState.CONNECTED &&
    connection.ws && connection.ws.readyState === WebSocket.OPEN ?
    connection : null;
}

function buildConsensusBatchFrame(sourceNodeId, envelopes) {
  return {
    type: RouterMessageType.CONSENSUS_ENVELOPE,
    sourceNodeId,
    envelopes,
  };
}

// The last field of the canonical frame is its envelopes array. Keep the
// encoded wrapper and fill it with the same JSON fragments admitted below.
const CONSENSUS_FRAME_END = ']}';
const CONSENSUS_ENVELOPES_SUFFIX = ',"envelopes":[';
const CONSENSUS_HB_EPOCH_PREFIX = ',"hbEpoch":';
// Separates two admitted entries inside that array; every entry after the
// first adds exactly these bytes to the frame.
const CONSENSUS_FRAME_ENTRY_SEPARATOR = ',';
const CONSENSUS_FRAME_ENTRY_SEPARATOR_BYTES = Buffer.byteLength(CONSENSUS_FRAME_ENTRY_SEPARATOR);
// The raft-rs envelope's message and the JsMessageOut fields the flush
// policy reads, as own data properties of the value already serialized.
const NATIVE_MESSAGE_FIELD = Object.freeze({
  MESSAGE: 'message',
  MSG_TYPE: 'msgType',
  CONTEXT: 'context',
});

function socketBufferedBytes(connection) {
  const amount = connection?.ws?.bufferedAmount;
  return Number.isFinite(amount) && amount > TRANSPORT_NUM.ZERO ?
    amount : TRANSPORT_NUM.ZERO;
}

function totalSocketBufferedBytes(router) {
  let total = TRANSPORT_NUM.ZERO;
  for (const [nodeId] of router.nodeConnections) {
    const connection = openConnectionTo(router, nodeId);
    if (connection !== null) {
      total += socketBufferedBytes(connection);
    }
  }
  return total;
}

function doesBatchMatchConnection(batch, connection) {
  return Boolean(
    connection &&
    connection.retired !== true &&
    connection === batch.connection &&
    connection.ws === batch.ws &&
    (connection.connectionId ?? null) === batch.connectionId,
  );
}

function recordSendRefusal(router, reason, count = TRANSPORT_NUM.ONE, facts = null) {
  router.consensusDelivery.notWritten += count;
  const refusals = router.consensusDelivery.sendRefusals;
  refusals.set(reason, (refusals.get(reason) ?? TRANSPORT_NUM.ZERO) + count);
  if (facts !== null) {
    router.logger.debug(ROUTER_LOG_MSG.CONSENSUS_SEND_REFUSED, {reason, ...facts});
  }
}

function detachPendingBatch(router, batch) {
  if (batch.settled) {
    return false;
  }
  batch.settled = true;
  if (batch.checkFlush !== null) clearImmediate(batch.checkFlush);
  if (router.consensusDelivery.pendingBatches.get(batch.targetNodeId) === batch) {
    router.consensusDelivery.pendingBatches.delete(batch.targetNodeId);
  }
  router.consensusDelivery.pendingBatchBytes = Math.max(
    TRANSPORT_NUM.ZERO,
    router.consensusDelivery.pendingBatchBytes - batch.byteLength,
  );
  return true;
}

function finishPendingConsensusBatch(router, batch, {
  refusalTag,
  error,
  errorCode,
  reasonCode = COMPUTED_REASON_CODE,
}) {
  if (!detachPendingBatch(router, batch)) {
    return;
  }
  const items = batch.items.splice(TRANSPORT_NUM.ZERO);
  recordSendRefusal(router, refusalTag, items.length, {
    targetNodeId: batch.targetNodeId,
    batchEnvelopes: items.length,
    batchBytes: batch.byteLength,
    error,
  });
  const delivery = notWritten(error, errorCode, reasonCode);
  for (const item of items) {
    item.resolve(delivery);
  }
}

function resolvePositiveBound(value, defaultValue) {
  return Number.isFinite(value) && value > TRANSPORT_NUM.ZERO ? value : defaultValue;
}

function resolveLargeEnvelopeBounds(router) {
  return {
    thresholdBytes: resolvePositiveBound(router.consensusLargeEnvelopeThresholdBytes,
      TRANSPORT_DEFAULT.CONSENSUS_LARGE_ENVELOPE_THRESHOLD_BYTES),
    highWaterBytes: resolvePositiveBound(router.consensusLargeEnvelopeHighWaterBytes,
      TRANSPORT_DEFAULT.CONSENSUS_LARGE_ENVELOPE_HIGH_WATER_BYTES),
    maxPeerBufferedBytes: resolvePositiveBound(router.consensusLargeEnvelopeMaxPeerBufferedBytes,
      TRANSPORT_DEFAULT.CONSENSUS_LARGE_ENVELOPE_MAX_PEER_BUFFERED_BYTES),
    maxTotalBufferedBytes: resolvePositiveBound(router.consensusLargeEnvelopeMaxTotalBufferedBytes,
      TRANSPORT_DEFAULT.CONSENSUS_LARGE_ENVELOPE_MAX_TOTAL_BUFFERED_BYTES),
  };
}

function buildBufferRefusal(refusalTag, error) {
  return {
    refusalTag, error, errorCode: OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE, reasonCode: refusalTag,
  };
}

function inspectStandardBufferBounds(router, targetNodeId, peerBuffered, totalBuffered) {
  let exceeded = null;
  if (peerBuffered > router.consensusMaxPeerBufferedBytes) {
    exceeded = buildBufferRefusal(CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED,
      ROUTER_ERROR_MSG.consensusPeerBufferExceeded(
        targetNodeId, peerBuffered, router.consensusMaxPeerBufferedBytes));
  } else if (totalBuffered > router.consensusMaxTotalBufferedBytes) {
    exceeded = buildBufferRefusal(CONSENSUS_SEND_REFUSAL.TOTAL_BUFFER_EXCEEDED,
      ROUTER_ERROR_MSG.consensusTotalBufferExceeded(
        targetNodeId, totalBuffered, router.consensusMaxTotalBufferedBytes));
  }
  return exceeded;
}

function inspectBatchBufferBeforeFlush(router, batch, open) {
  const peerBuffered = socketBufferedBytes(open) + batch.byteLength;
  const totalBuffered = totalSocketBufferedBytes(router) +
    router.consensusDelivery.pendingBatchBytes;
  return inspectStandardBufferBounds(router, batch.targetNodeId, peerBuffered, totalBuffered);
}

function inspectBatchBeforeFlush(router, batch) {
  const current = router.nodeConnections.get(batch.targetNodeId) ?? null;
  const open = openConnectionTo(router, batch.targetNodeId);
  let aborted = null;
  if (router.isShuttingDown) {
    aborted = {
      refusalTag: CONSENSUS_SEND_REFUSAL.SHUTDOWN,
      error: ROUTER_ERROR_MSG.SHUTDOWN,
      errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      reasonCode: COMPUTED_REASON_CODE,
    };
  } else if (current !== null && !doesBatchMatchConnection(batch, current)) {
    aborted = {
      refusalTag: CONSENSUS_SEND_REFUSAL.CONNECTION_REPLACED,
      error: ROUTER_ERROR_MSG.consensusConnectionReplaced(batch.targetNodeId),
      errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      reasonCode: CONSENSUS_SEND_REFUSAL.CONNECTION_REPLACED,
    };
  } else if (open === null || !doesBatchMatchConnection(batch, open)) {
    aborted = {
      refusalTag: CONSENSUS_SEND_REFUSAL.CONNECTION_CLOSED,
      error: ROUTER_ERROR_MSG.connectionClosed(batch.targetNodeId),
      errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      reasonCode: COMPUTED_REASON_CODE,
    };
  } else {
    aborted = inspectBatchBufferBeforeFlush(router, batch, open);
  }
  return aborted;
}

function trySendConsensusFrame(ws, frame) {
  let sendError = null;
  try {
    ws.send(frame);
  } catch (error) {
    sendError = error;
  }
  return sendError;
}

function flushPendingConsensusBatch(router, batch) {
  if (batch.settled) {
    return;
  }
  const aborted = inspectBatchBeforeFlush(router, batch);
  if (aborted !== null) {
    finishPendingConsensusBatch(router, batch, aborted);
    return;
  }
  detachPendingBatch(router, batch);
  const items = batch.items.splice(TRANSPORT_NUM.ZERO);
  const entries = items.map((item) => item.encodedEntry).join(CONSENSUS_FRAME_ENTRY_SEPARATOR);
  const frame = batch.framePrefix + entries + CONSENSUS_FRAME_END;
  const sendError = trySendConsensusFrame(batch.ws, frame);
  if (sendError !== null) {
    const message = String(sendError?.message ?? sendError);
    recordSendRefusal(router, CONSENSUS_SEND_REFUSAL.CONNECTION_CLOSED,
      items.length, {targetNodeId: batch.targetNodeId, error: message});
    const failedDelivery = notWritten(message, ROUTER_CONNECTION_CLOSED_ERROR_CODE);
    for (const item of items) {
      item.resolve(failedDelivery);
    }
    return;
  }
  commitPendingHeartbeatSlots(router.consensusDelivery, batch.ws, batch.pendingHeartbeatSlots);
  router.consensusDelivery.written += items.length;
  router.consensusDelivery.framesWritten += TRANSPORT_NUM.ONE;
  for (const item of items) {
    item.resolve(CONSENSUS_ENVELOPE_WRITTEN);
  }
}

function activeBatchForConnection(router, targetNodeId, connection) {
  const existing = router.consensusDelivery.pendingBatches.get(targetNodeId) ?? null;
  if (existing === null) {
    return null;
  }
  if (doesBatchMatchConnection(existing, connection)) {
    return existing;
  }
  finishPendingConsensusBatch(router, existing, {
    refusalTag: CONSENSUS_SEND_REFUSAL.CONNECTION_REPLACED,
    error: ROUTER_ERROR_MSG.consensusConnectionReplaced(targetNodeId),
    errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
    reasonCode: CONSENSUS_SEND_REFUSAL.CONNECTION_REPLACED,
  });
  return null;
}

function inspectLargeEnvelopeBufferBounds(
  router, targetNodeId, connection, batch, frameBytes, largeBounds,
) {
  const existingBatchBytes = batch === null ? TRANSPORT_NUM.ZERO : batch.byteLength;
  const existingPeerBytes = socketBufferedBytes(connection) + existingBatchBytes;
  const peerBufferedBytes = existingPeerBytes + frameBytes;
  const existingTotalBytes = totalSocketBufferedBytes(router) +
    router.consensusDelivery.pendingBatchBytes;
  const totalBufferedBytes = existingTotalBytes + frameBytes;
  let exceeded = inspectStandardBufferBounds(
    router, targetNodeId, peerBufferedBytes, totalBufferedBytes);
  if (exceeded === null) {
    if (existingPeerBytes > TRANSPORT_NUM.ZERO &&
      (existingPeerBytes >= largeBounds.highWaterBytes ||
        peerBufferedBytes > largeBounds.maxPeerBufferedBytes)) {
      exceeded = buildBufferRefusal(CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED,
        ROUTER_ERROR_MSG.consensusPeerBufferExceeded(
          targetNodeId, peerBufferedBytes, largeBounds.maxPeerBufferedBytes));
    } else if (existingTotalBytes > TRANSPORT_NUM.ZERO &&
      totalBufferedBytes > largeBounds.maxTotalBufferedBytes) {
      exceeded = buildBufferRefusal(CONSENSUS_SEND_REFUSAL.TOTAL_BUFFER_EXCEEDED,
        ROUTER_ERROR_MSG.consensusTotalBufferExceeded(
          targetNodeId, totalBufferedBytes, largeBounds.maxTotalBufferedBytes));
    }
  }
  return exceeded;
}

function inspectBatchBufferBounds(router, targetNodeId, connection, batch, addedBytes) {
  const existingBatchBytes = batch === null ? TRANSPORT_NUM.ZERO : batch.byteLength;
  const peerBufferedBytes = socketBufferedBytes(connection) + existingBatchBytes + addedBytes;
  const totalBufferedBytes = totalSocketBufferedBytes(router) +
    router.consensusDelivery.pendingBatchBytes + addedBytes;
  return inspectStandardBufferBounds(router, targetNodeId, peerBufferedBytes, totalBufferedBytes);
}

function refuseLargeConsensusEnvelope(router, targetNodeId, frameBytes, refusal) {
  recordSendRefusal(router, refusal.refusalTag, TRANSPORT_NUM.ONE, {
    targetNodeId, addedBytes: frameBytes, error: refusal.error,
  });
  return notWritten(refusal.error, refusal.errorCode, refusal.reasonCode);
}

function writeDedicatedLargeConsensusEnvelope(
  router, targetNodeId, connection, batch, encodedEntry, frameBytes, largeBounds,
) {
  const preRefusal = inspectLargeEnvelopeBufferBounds(
    router, targetNodeId, connection, batch, frameBytes, largeBounds,
  );
  if (preRefusal !== null) {
    return refuseLargeConsensusEnvelope(router, targetNodeId, frameBytes, preRefusal);
  }
  if (batch !== null) {
    flushPendingConsensusBatch(router, batch);
  }
  const open = openConnectionTo(router, targetNodeId);
  if (open === null || open !== connection) {
    return refuseLargeConsensusEnvelope(router, targetNodeId, frameBytes, {
      refusalTag: CONSENSUS_SEND_REFUSAL.CONNECTION_CLOSED,
      error: ROUTER_ERROR_MSG.connectionClosed(targetNodeId),
      errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      reasonCode: COMPUTED_REASON_CODE,
    });
  }
  const postRefusal = inspectLargeEnvelopeBufferBounds(
    router, targetNodeId, connection, null, frameBytes, largeBounds,
  );
  if (postRefusal !== null) {
    return refuseLargeConsensusEnvelope(router, targetNodeId, frameBytes, postRefusal);
  }
  const frame = router.consensusDelivery.frameEncoding.prefix + encodedEntry + CONSENSUS_FRAME_END;
  const sendError = trySendConsensusFrame(connection.ws, frame);
  if (sendError !== null) {
    return refuseLargeConsensusEnvelope(router, targetNodeId, frameBytes, {
      refusalTag: CONSENSUS_SEND_REFUSAL.CONNECTION_CLOSED,
      error: String(sendError?.message ?? sendError),
      errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      reasonCode: COMPUTED_REASON_CODE,
    });
  }
  router.consensusDelivery.written += TRANSPORT_NUM.ONE;
  router.consensusDelivery.framesWritten += TRANSPORT_NUM.ONE;
  return CONSENSUS_ENVELOPE_WRITTEN;
}

// JsMessageOut omits context for an empty native buffer. Context-bearing
// heartbeats carry protocol work (including read-index) and stay urgent.
// The caller classifies before it touches any batch state: an envelope this
// cannot read fails its delivery as an unserializable one does.
function isOrdinaryHeartbeat(payload) {
  const message = Object.getOwnPropertyDescriptor(payload, NATIVE_MESSAGE_FIELD.MESSAGE)?.value;
  const type = message &&
    Object.getOwnPropertyDescriptor(message, NATIVE_MESSAGE_FIELD.MSG_TYPE)?.value;
  return (type === RAFT_RS_MESSAGE_TYPE.HEARTBEAT ||
      type === RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE) &&
    !(NATIVE_MESSAGE_FIELD.CONTEXT in message);
}

function scheduleBatchFlush(router, batch, ordinaryHeartbeat) {
  if (batch.items.length === MAX_CONSENSUS_BATCH_ITEMS) {
    flushPendingConsensusBatch(router, batch);
    return;
  }
  const first = batch.items.length === 1;
  if (!first && batch.checkFlush === null) return; // Urgent flush already queued.
  if (ordinaryHeartbeat) {
    if (first) batch.checkFlush = setImmediate(() => flushPendingConsensusBatch(router, batch));
    return;
  }
  if (batch.checkFlush !== null) clearImmediate(batch.checkFlush);
  batch.checkFlush = null;
  queueMicrotaskFn(() => flushPendingConsensusBatch(router, batch));
}

function encodeEntryForBatch(router, connection, batch, entry) {
  const compact = encodeCompactHeartbeatEntry(
    router.consensusDelivery,
    connection,
    batch?.pendingHeartbeatSlots ?? null,
    entry,
  );
  if (compact !== null) {
    return compact;
  }
  return {
    compact: false,
    hbEpoch: null,
    encodedEntry: JSON.stringify(entry),
    newSlotKey: null,
    newSlotId: null,
  };
}

function resolveBatchHeaderUpgrade(frameEncoding, batch, encoded) {
  if (!encoded.compact || (batch !== null && batch.hbEpoch !== null)) {
    return {
      hbEpoch: batch === null ? null : batch.hbEpoch,
      framePrefix: batch === null ? frameEncoding.prefix : batch.framePrefix,
      extraHeaderBytes: TRANSPORT_NUM.ZERO,
    };
  }
  const hbEpochField = `${CONSENSUS_HB_EPOCH_PREFIX}${JSON.stringify(encoded.hbEpoch)}`;
  return {
    hbEpoch: encoded.hbEpoch,
    framePrefix: `${frameEncoding.prefixBeforeEnvelopes}${hbEpochField}${CONSENSUS_ENVELOPES_SUFFIX}`,
    extraHeaderBytes: Buffer.byteLength(hbEpochField),
  };
}

function enqueueRemoteConsensusEnvelope(router, targetNodeId, connection, entry) {
  const ordinaryHeartbeat = isOrdinaryHeartbeat(entry.payload);
  let batch = activeBatchForConnection(router, targetNodeId, connection);
  const encoded = encodeEntryForBatch(router, connection, batch, entry);
  const entryBytes = Buffer.byteLength(encoded.encodedEntry);
  const {frameEncoding} = router.consensusDelivery;
  const largeBounds = resolveLargeEnvelopeBounds(router);
  const standaloneFrameBytes = frameEncoding.emptyBytes + entryBytes;
  if (!encoded.compact && standaloneFrameBytes >= largeBounds.thresholdBytes) {
    return writeDedicatedLargeConsensusEnvelope(
      router, targetNodeId, connection, batch, encoded.encodedEntry,
      standaloneFrameBytes, largeBounds,
    );
  }
  const headerUpgrade = resolveBatchHeaderUpgrade(frameEncoding, batch, encoded);
  const addedBytes = entryBytes + headerUpgrade.extraHeaderBytes + (batch === null ?
    frameEncoding.emptyBytes : CONSENSUS_FRAME_ENTRY_SEPARATOR_BYTES);
  const bufferRefusal = inspectBatchBufferBounds(
    router, targetNodeId, connection, batch, addedBytes);
  if (bufferRefusal !== null) {
    recordSendRefusal(router, bufferRefusal.refusalTag, TRANSPORT_NUM.ONE, {
      targetNodeId,
      addedBytes,
      error: bufferRefusal.error,
    });
    return notWritten(
      bufferRefusal.error,
      OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE,
      bufferRefusal.refusalTag,
    );
  }
  if (batch === null) {
    batch = {
      targetNodeId,
      connection,
      connectionId: connection.connectionId ?? null,
      ws: connection.ws,
      framePrefix: headerUpgrade.framePrefix,
      hbEpoch: headerUpgrade.hbEpoch,
      pendingHeartbeatSlots: new Map(),
      byteLength: TRANSPORT_NUM.ZERO,
      settled: false,
      checkFlush: null,
      items: [],
    };
    router.consensusDelivery.pendingBatches.set(targetNodeId, batch);
  } else {
    batch.framePrefix = headerUpgrade.framePrefix;
    batch.hbEpoch = headerUpgrade.hbEpoch;
  }
  if (encoded.newSlotKey !== null) {
    batch.pendingHeartbeatSlots.set(encoded.newSlotKey, encoded.newSlotId);
  }
  batch.byteLength += addedBytes;
  router.consensusDelivery.pendingBatchBytes += addedBytes;
  return new Promise((resolve) => {
    batch.items.push({encodedEntry: encoded.encodedEntry, resolve});
    scheduleBatchFlush(router, batch, ordinaryHeartbeat);
  });
}

/**
 * Send one raft-rs envelope to the replica at `targetAddress`.
 * @param {Object} router - The sending MessageRouter.
 * @param {string} targetAddress - The peer replica's router address.
 * @param {Object} envelope - The raft-rs envelope, carried unchanged.
 * @return {Object|Promise<Object>} The router's delivery envelope, DELIVERED or FAILED.
 */
function deliverConsensusEnvelope(router, targetAddress, envelope) {
  if (router.isShuttingDown) {
    recordSendRefusal(router, CONSENSUS_SEND_REFUSAL.SHUTDOWN);
    return notWritten(ROUTER_ERROR_MSG.SHUTDOWN, ROUTER_CONNECTION_CLOSED_ERROR_CODE);
  }
  const targetNodeId = targetNodeOf(router, targetAddress);
  if (!targetNodeId) {
    recordSendRefusal(router, CONSENSUS_SEND_REFUSAL.INVALID_ADDRESS);
    return notWritten(ROUTER_ERROR_MSG.invalidAddressFormat(targetAddress), NO_ERROR_CODE);
  }
  const entry = {targetAddress, payload: envelope};
  if (targetNodeId === router.nodeId) {
    router.consensusDelivery.written += TRANSPORT_NUM.ONE;
    router.receiveConsensusEnvelope(
      buildConsensusBatchFrame(router.nodeId, [entry]),
      router.connectionAuthorityOwner?.captureLocalDelivery() ?? null,
    );
    return CONSENSUS_ENVELOPE_WRITTEN;
  }
  const connection = openConnectionTo(router, targetNodeId);
  if (connection === null) {
    recordSendRefusal(router, CONSENSUS_SEND_REFUSAL.NO_CONNECTION);
    return notWritten(ROUTER_ERROR_MSG.noConnectionToNode(targetNodeId),
      ROUTER_NO_CONNECTION_ERROR_CODE);
  }
  return enqueueRemoteConsensusEnvelope(router, targetNodeId, connection, entry);
}

function dropPendingConsensusBatchForConnection(router, connection) {
  const nodeId = connection?.nodeId;
  clearInboundHeartbeatState(router.consensusDelivery, {
    ws: connection?.ws ?? null,
    sourceNodeId: nodeId && openConnectionTo(router, nodeId) === null ? nodeId : null,
  });
  if (!nodeId) {
    return;
  }
  const batch = router.consensusDelivery.pendingBatches.get(nodeId) ?? null;
  if (batch !== null && batch.connection === connection) {
    finishPendingConsensusBatch(router, batch, {
      refusalTag: CONSENSUS_SEND_REFUSAL.CONNECTION_REPLACED,
      error: ROUTER_ERROR_MSG.consensusConnectionReplaced(nodeId),
      errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      reasonCode: CONSENSUS_SEND_REFUSAL.CONNECTION_REPLACED,
    });
  }
}

function dropPendingConsensusBatchForClosedNode(router, nodeId, connection = null) {
  clearInboundHeartbeatState(router.consensusDelivery, {
    ws: connection?.ws ?? null,
    sourceNodeId: openConnectionTo(router, nodeId) === null ? nodeId : null,
  });
  const batch = router.consensusDelivery.pendingBatches.get(nodeId) ?? null;
  if (batch !== null && (connection === null || batch.connection === connection)) {
    finishPendingConsensusBatch(router, batch, {
      refusalTag: CONSENSUS_SEND_REFUSAL.CONNECTION_CLOSED,
      error: ROUTER_ERROR_MSG.connectionClosed(nodeId),
      errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      reasonCode: COMPUTED_REASON_CODE,
    });
  }
}

function dropAllPendingConsensusBatches(router) {
  for (const batch of [...router.consensusDelivery.pendingBatches.values()]) {
    finishPendingConsensusBatch(router, batch, {
      refusalTag: CONSENSUS_SEND_REFUSAL.SHUTDOWN,
      error: ROUTER_ERROR_MSG.SHUTDOWN,
      errorCode: ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      reasonCode: COMPUTED_REASON_CODE,
    });
  }
  router.consensusDelivery.inboundHeartbeatTables.clear();
  router.consensusDelivery.inboundHeartbeatTablesBySocket = new WeakMap();
}

// A refusal's error code, when the handler's throw named one.
function refusalCodeOf(error) {
  return typeof error?.code === TRANSPORT_TYPEOF.STRING && error.code.length > 0 ?
    error.code : null;
}

function refusalLogFacts(reason, code, frame, error) {
  return {
    reason,
    code,
    targetAddress: frame?.targetAddress ?? null,
    sourceNodeId: frame?.sourceNodeId ?? null,
    error: error === null ? null : String(error?.message ?? error),
  };
}

function recordReceiptRefusal(router, reason, frame, error = null) {
  const code = refusalCodeOf(error);
  const key = code === null ? reason : `${reason}${REFUSAL_KEY_SEPARATOR}${code}`;
  const refusals = router.consensusDelivery.receiptRefusals;
  refusals.set(key, (refusals.get(key) ?? TRANSPORT_NUM.ZERO) + TRANSPORT_NUM.ONE);
  router.logger.debug(ROUTER_LOG_MSG.CONSENSUS_ENVELOPE_REFUSED,
    refusalLogFacts(reason, code, frame, error));
}

function dispatchSingleConsensusEnvelope(router, sourceNodeId, entry, delivery) {
  const {targetAddress, payload} = entry ?? {};
  const frameFacts = {sourceNodeId, targetAddress};
  if (!isRaftTransportPayload(payload)) {
    recordReceiptRefusal(
      router, CONSENSUS_RECEIPT_REFUSAL.MALFORMED_ENVELOPE, frameFacts);
    return;
  }
  const handler = router.handlers.get(targetAddress);
  if (!handler) {
    recordReceiptRefusal(router, CONSENSUS_RECEIPT_REFUSAL.NO_HANDLER, frameFacts);
    return;
  }
  const envelope = {
    sourceAddress: ROUTER_ADDRESS.buildSourceAddress(sourceNodeId),
    sourceNodeId,
    targetAddress,
    payload,
  };
  Promise.resolve()
    .then(() => handler(envelope, delivery))
    .then(undefined, (error) => recordReceiptRefusal(
      router, CONSENSUS_RECEIPT_REFUSAL.HANDLER_FAILED, frameFacts, error));
}

const HEARTBEAT_DICTIONARY_DESYNC_REASON = 'heartbeat_dictionary_desync_reset';

function findActiveDesyncedConnection(router, delivery, ws) {
  if (!delivery || !delivery.isCurrent()) {
    return null;
  }
  const active = router.nodeConnections.get(delivery.senderNodeId) ?? null;
  if (!active || active.retired === true ||
      active.connectionId !== delivery.connectionId ||
      !active.ws || (ws !== null && active.ws !== ws)) {
    return null;
  }
  return active;
}

function resetDesyncedHeartbeatConnection(router, delivery, ws, hbEpoch) {
  const active = findActiveDesyncedConnection(router, delivery, ws);
  if (!active) {
    return;
  }
  const senderNodeId = delivery.senderNodeId;
  const activeWs = active.ws;
  clearInboundHeartbeatState(router.consensusDelivery, {
    ws: activeWs,
    sourceNodeId: senderNodeId,
  });
  router.logger.warn(ROUTER_LOG_MSG.CONSENSUS_ENVELOPE_REFUSED, {
    reason: HEARTBEAT_DICTIONARY_DESYNC_REASON,
    sourceNodeId: senderNodeId,
    connectionId: delivery.connectionId,
    hbEpoch,
  });
  router.handleConnectionClose(senderNodeId, delivery.connectionId, activeWs);
  try {
    activeWs.terminate();
  } catch (_err) {
    void _err;
  }
}

/**
 * Hand a consensus envelope batch frame to the handlers registered at each
 * item's target address in FIFO order, answering nothing; record what could
 * not be handed over. When a live authenticated primary socket delivers a
 * compact heartbeat reference whose dictionary entry is missing, fail closed
 * AND autonomously reset that socket through existing connection lifecycle
 * authority so the peer reconnects under a fresh `hbEpoch`.
 * @param {Object} router - The receiving MessageRouter.
 * @param {Object} frame - The CONSENSUS_ENVELOPE frame.
 * @param {Object|null} delivery - The connection authority's delivery capture.
 * @param {Object|null} ws - Live inbound WebSocket (when delivered over transport).
 * @return {void}
 */
function receiveConsensusEnvelope(router, frame, delivery = null, ws = null) {
  const {sourceNodeId, envelopes, hbEpoch = null} = frame ?? {};
  if (!Array.isArray(envelopes) || envelopes.length === TRANSPORT_NUM.ZERO) {
    recordReceiptRefusal(
      router, CONSENSUS_RECEIPT_REFUSAL.MALFORMED_ENVELOPE, frame);
    return;
  }
  let hadDictionaryMiss = false;
  for (const rawEntry of envelopes) {
    const decoded = decodeConsensusBatchEntry(
      router.consensusDelivery, sourceNodeId, hbEpoch, rawEntry, ws,
    );
    if (decoded.dictionaryMiss) {
      hadDictionaryMiss = true;
    }
    dispatchSingleConsensusEnvelope(router, sourceNodeId, decoded.entry, delivery);
  }
  if (hadDictionaryMiss) {
    resetDesyncedHeartbeatConnection(router, delivery, ws, hbEpoch);
  }
}

function freezeSortedCountMap(map) {
  return Object.freeze(Object.fromEntries(
    [...map.entries()].sort(([left], [right]) => left.localeCompare(right)),
  ));
}

/**
 * The consensus class's own counts: envelopes written and not written by
 * this router as a sender, wire batch frames written, current pending batch
 * occupancy in bytes, sender refusals by reason, and receiver refusals.
 * @param {Object} router - The MessageRouter.
 * @return {Object} Frozen counts.
 */
function consensusDeliveryStats(router) {
  const {
    written, notWritten: failed, framesWritten, pendingBatchBytes, sendRefusals, receiptRefusals,
  } = router.consensusDelivery;
  return Object.freeze({
    written, notWritten: failed, framesWritten, pendingBatchBytes,
    sendRefusals: freezeSortedCountMap(sendRefusals),
    receiptRefusals: freezeSortedCountMap(receiptRefusals),
  });
}

function createConsensusDeliveryRecord(sourceNodeId) {
  const emptyFrame = JSON.stringify(buildConsensusBatchFrame(sourceNodeId, []));
  const prefix = emptyFrame.slice(0, -CONSENSUS_FRAME_END.length);
  return {
    frameEncoding: Object.freeze({
      prefix, prefixBeforeEnvelopes: prefix.slice(0, -CONSENSUS_ENVELOPES_SUFFIX.length),
      emptyBytes: Buffer.byteLength(emptyFrame),
    }),
    written: TRANSPORT_NUM.ZERO, notWritten: TRANSPORT_NUM.ZERO, framesWritten: TRANSPORT_NUM.ZERO,
    pendingBatchBytes: TRANSPORT_NUM.ZERO, pendingBatches: new Map(),
    outboundHeartbeatTables: new WeakMap(), nextHeartbeatEpochSeq: TRANSPORT_NUM.ZERO,
    inboundHeartbeatTables: new Map(), inboundHeartbeatTablesBySocket: new WeakMap(),
    sendRefusals: new Map(), receiptRefusals: new Map(),
  };
}

export {
  consensusDeliveryStats, createConsensusDeliveryRecord, deliverConsensusEnvelope,
  dropAllPendingConsensusBatches, dropPendingConsensusBatchForClosedNode,
  dropPendingConsensusBatchForConnection, receiveConsensusEnvelope,
};
