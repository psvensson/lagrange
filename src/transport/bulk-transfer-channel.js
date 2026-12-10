// Dedicated per-peer bulk transfer channel (quest raft-snapshot-bulk-transfer,
// S3): a SECOND WebSocket connection per peer under the same identity/
// admission regime (IDENTIFY with `channel: bulk`), owning byte-denominated
// controls — single in-flight chunk per peer, sender-side token-bucket
// byte-rate pacing, bounded pending sends, AbortSignal cancellation, and an
// explicit per-socket maxPayload on dial. Critical frames never share the
// bulk write buffer; the primary router's queue-class/reserve machinery is
// never touched, and bulk traffic deliberately does NOT stamp
// nodeInboundActivityAt (lane isolation, not an oversight). The registry
// feeds {pendingRequests, inFlightBytes, tokenDepth} into
// MessageRouter.getStats() as the additive `bulkChannel` section the pressure
// governor's BULK partition reads (sensor advisory; the sender bucket is the
// enforcement point).

import WebSocket from 'ws';

import {
  BULK_TRANSFER_CHANNEL_DEFAULT,
  ROUTER_IDENTIFY_CHANNEL,
  ROUTER_MESSAGE_TYPE,
  TRANSPORT_EVENT,
} from '../constants/transport.js';
import {requireIssuedBootIncarnation} from
  '../bootstrap/boot-incarnation-contract.js';

const MS_PER_SECOND = 1000;
const MIN_DRAIN_WAIT_MS = 1;
const SIGNAL_ABORT_EVENT = 'abort';
const BULK_IDENTIFY_SUBJECT = 'Bulk channel IDENTIFY';
const BULK_CHANNEL_TYPEOF = Object.freeze({
  FUNCTION: 'function',
});

// Typed outcomes of a bulk chunk-frame send.
const BULK_CHANNEL_SEND_OUTCOME = Object.freeze({
  SENT: 'sent',
  PENDING_LIMIT: 'pending_limit',
  CANCELLED: 'cancelled',
  CLOSED: 'closed',
});

const ENTRY_STATE = Object.freeze({
  QUEUED: 'queued',
  ACTIVE: 'active',
  SETTLED: 'settled',
  CANCELLED: 'cancelled',
});

const NO_OP_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
});

function frozenSendResult(outcome) {
  return Object.freeze({
    outcome,
    delivered: outcome === BULK_CHANNEL_SEND_OUTCOME.SENT,
  });
}

const SEND_RESULT = Object.freeze({
  [BULK_CHANNEL_SEND_OUTCOME.SENT]:
    frozenSendResult(BULK_CHANNEL_SEND_OUTCOME.SENT),
  [BULK_CHANNEL_SEND_OUTCOME.PENDING_LIMIT]:
    frozenSendResult(BULK_CHANNEL_SEND_OUTCOME.PENDING_LIMIT),
  [BULK_CHANNEL_SEND_OUTCOME.CANCELLED]:
    frozenSendResult(BULK_CHANNEL_SEND_OUTCOME.CANCELLED),
  [BULK_CHANNEL_SEND_OUTCOME.CLOSED]:
    frozenSendResult(BULK_CHANNEL_SEND_OUTCOME.CLOSED),
});

/**
 * Sender-side byte-rate token bucket (the enforcement point: the serving node
 * is the protected resource). The clock is injectable for deterministic
 * tests; a non-positive bytesPerSecond never drains, so waiters stay parked
 * (the saturation shape the lane-isolation guard exercises).
 * @param {Object} [options] {bytesPerSecond, capacityBytes, now}
 * @return {Object} {acquire, depthBytes, pendingCount, dispose}
 */
function createByteRateTokenBucket(options = {}) {
  const bytesPerSecond = Number.isFinite(options.bytesPerSecond) ?
    options.bytesPerSecond :
    BULK_TRANSFER_CHANNEL_DEFAULT.TOKEN_BUCKET_BYTES_PER_SECOND;
  const capacityBytes = Number.isFinite(options.capacityBytes) &&
      options.capacityBytes > 0 ?
    options.capacityBytes :
    BULK_TRANSFER_CHANNEL_DEFAULT.TOKEN_BUCKET_CAPACITY_BYTES;
  const now = typeof options.now === BULK_CHANNEL_TYPEOF.FUNCTION ?
    options.now :
    () => Date.now();
  let availableBytes = capacityBytes;
  let lastRefillAtMs = now();
  let drainTimer = null;
  const waiters = [];

  const refill = () => {
    const nowMs = now();
    const elapsedMs = Math.max(0, nowMs - lastRefillAtMs);
    lastRefillAtMs = nowMs;
    if (bytesPerSecond > 0) {
      availableBytes = Math.min(
        capacityBytes,
        availableBytes + (elapsedMs * bytesPerSecond) / MS_PER_SECOND);
    }
  };

  const scheduleDrain = () => {
    if (drainTimer || waiters.length === 0 || bytesPerSecond <= 0) {
      return;
    }
    const deficitBytes = Math.max(0, waiters[0].bytes - availableBytes);
    const waitMs = Math.max(
      MIN_DRAIN_WAIT_MS,
      Math.ceil((deficitBytes * MS_PER_SECOND) / bytesPerSecond));
    drainTimer = setTimeout(() => {
      drainTimer = null;
      drainWaiters();
    }, waitMs);
    drainTimer.unref?.();
  };

  function drainWaiters() {
    refill();
    while (waiters.length > 0 && waiters[0].bytes <= availableBytes) {
      const waiter = waiters.shift();
      availableBytes -= waiter.bytes;
      waiter.settle(true);
    }
    scheduleDrain();
  }

  return Object.freeze({
    acquire(bytes, acquireOptions = {}) {
      const signal = acquireOptions.signal;
      refill();
      // A frame larger than the whole bucket would never drain; it costs the
      // full capacity instead (paced at the bucket's slowest grant).
      const want = Math.min(bytes, capacityBytes);
      if (signal?.aborted) {
        return Promise.resolve(Object.freeze({acquired: false}));
      }
      if (waiters.length === 0 && want <= availableBytes) {
        availableBytes -= want;
        return Promise.resolve(Object.freeze({acquired: true}));
      }
      return new Promise((resolve) => {
        let onAbort = null;
        const detachAbort = () => {
          if (onAbort !== null) {
            signal?.removeEventListener(SIGNAL_ABORT_EVENT, onAbort);
            onAbort = null;
          }
        };
        const waiter = {
          bytes: want,
          settle(acquired) {
            detachAbort();
            resolve(Object.freeze({acquired}));
          },
        };
        if (signal) {
          onAbort = () => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) {
              waiters.splice(index, 1);
            }
            waiter.settle(false);
          };
          signal.addEventListener(SIGNAL_ABORT_EVENT, onAbort, {once: true});
        }
        waiters.push(waiter);
        scheduleDrain();
      });
    },
    depthBytes() {
      refill();
      return Math.floor(availableBytes);
    },
    pendingCount() {
      return waiters.length;
    },
    dispose() {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      while (waiters.length > 0) {
        waiters.shift().settle(false);
      }
    },
  });
}

// One adopted or dialed bulk socket toward one peer. Enforces single
// in-flight chunk (sends serialize through a chain), bounded pending sends,
// token-bucket pacing, and AbortSignal cancellation.
function createBulkTransferConnection(context) {
  const {
    nodeId, ws, tokenBucket, maxPendingSends, logger, onClosed, onPressureChange,
  } = context;
  const state = {
    open: true,
    claimed: false,
    pendingSends: 0,
    inFlightBytes: 0,
  };
  const bumpPressure = () => {
    if (onPressureChange) {
      onPressureChange();
    }
  };
  const messageListeners = [];
  // Consumer-facing close hook (S6 verifier MUST-CHANGE): transfer drivers
  // have no timeouts, so a silently-consumed ws close would hang both ends
  // forever. Listeners fire exactly once, after the registry eviction.
  const closeListeners = [];
  let closeNotified = false;
  const sendQueue = [];
  let activeSendEntry = null;
  let drainLoopPromise = null;
  // Self-reference handed to onClosed so the registry can guard against a
  // STALE socket's async close event evicting a live replacement connection
  // for the same peer (verifier MF-1).
  let connectionSelf = null;

  const cancelQueuedOnClose = () => {
    while (sendQueue.length > 0) {
      const queuedEntry = sendQueue.shift();
      queuedEntry.settle(
        ENTRY_STATE.CANCELLED,
        SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CLOSED],
      );
    }
  };

  const runDrainLoop = async () => {
    while (sendQueue.length > 0) {
      const nextEntry = sendQueue.shift();
      if (!nextEntry || nextEntry.state !== ENTRY_STATE.QUEUED) {
        continue;
      }
      activeSendEntry = nextEntry;
      try {
        await nextEntry.execute();
      } finally {
        if (activeSendEntry === nextEntry) {
          activeSendEntry = null;
        }
      }
    }
  };

  const ensureDrainLoop = () => {
    if (drainLoopPromise !== null) {
      return;
    }
    drainLoopPromise = runDrainLoop().finally(() => {
      drainLoopPromise = null;
      if (sendQueue.length > 0) {
        ensureDrainLoop();
      }
    });
  };

  const notifyClosed = () => {
    if (closeNotified) {
      return;
    }
    closeNotified = true;
    for (const listener of [...closeListeners]) {
      listener();
    }
  };

  ws.on(TRANSPORT_EVENT.MESSAGE, (data, isBinary) => {
    for (const listener of [...messageListeners]) {
      listener(data, isBinary);
    }
  });
  ws.on(TRANSPORT_EVENT.CLOSE, () => {
    state.open = false;
    cancelQueuedOnClose();
    onClosed(nodeId, connectionSelf);
    notifyClosed();
  });
  ws.on(TRANSPORT_EVENT.ERROR, (error) => {
    logger.warn(TRANSPORT_EVENT.ERROR, {
      nodeId,
      error: error?.message,
    });
  });

  const connectionApi = Object.freeze({
    nodeId,
    ws,
    isOpen: () => state.open,
    isClaimed: () => state.claimed,
    claimForTransfer() {
      if (state.claimed || !state.open) {
        return false;
      }
      state.claimed = true;
      return true;
    },
    onMessage(listener) {
      messageListeners.push(listener);
    },
    // offMessage keeps long-lived connections bounded: a completed
    // transfer's (or the offer router's handed-off) inbox listener must not
    // accumulate and buffer frames forever (S6 verifier MUST-CHANGE).
    offMessage(listener) {
      const index = messageListeners.indexOf(listener);
      if (index >= 0) {
        messageListeners.splice(index, 1);
      }
    },
    onClose(listener) {
      if (closeNotified || !state.open) {
        listener();
        return;
      }
      closeListeners.push(listener);
    },
    offClose(listener) {
      const index = closeListeners.indexOf(listener);
      if (index >= 0) {
        closeListeners.splice(index, 1);
      }
    },
    sendControl(message) {
      if (!state.open) {
        return SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CLOSED];
      }
      ws.send(JSON.stringify(message));
      return SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.SENT];
    },
    sendChunkFrame(frame, sendOptions = {}) {
      const signal = sendOptions.signal;
      if (signal?.aborted) {
        return Promise.resolve(SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CANCELLED]);
      }
      if (!state.open) {
        return Promise.resolve(SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CLOSED]);
      }
      if (state.pendingSends >= maxPendingSends) {
        return Promise.resolve(SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.PENDING_LIMIT]);
      }
      state.pendingSends += 1;
      bumpPressure();
      return new Promise((resolve, reject) => {
        let payloadFrame = frame;
        let onQueueAbort = null;
        const entry = {
          state: ENTRY_STATE.QUEUED,
          cleanup() {
            if (onQueueAbort !== null) {
              signal?.removeEventListener(SIGNAL_ABORT_EVENT, onQueueAbort);
              onQueueAbort = null;
            }
            payloadFrame = null;
          },
          settle(nextState, result) {
            if (
              entry.state === ENTRY_STATE.SETTLED ||
              entry.state === ENTRY_STATE.CANCELLED
            ) {
              return;
            }
            entry.state = nextState;
            entry.cleanup();
            state.pendingSends -= 1;
            bumpPressure();
            resolve(result);
          },
          fail(error) {
            if (
              entry.state === ENTRY_STATE.SETTLED ||
              entry.state === ENTRY_STATE.CANCELLED
            ) {
              return;
            }
            entry.state = ENTRY_STATE.SETTLED;
            entry.cleanup();
            state.pendingSends -= 1;
            bumpPressure();
            reject(error);
          },
          async execute() {
            if (entry.state !== ENTRY_STATE.QUEUED) {
              return;
            }
            if (onQueueAbort !== null) {
              signal?.removeEventListener(SIGNAL_ABORT_EVENT, onQueueAbort);
              onQueueAbort = null;
            }
            if (signal?.aborted) {
              entry.settle(
                ENTRY_STATE.CANCELLED,
                SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CANCELLED],
              );
              return;
            }
            if (!state.open) {
              entry.settle(
                ENTRY_STATE.SETTLED,
                SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CLOSED],
              );
              return;
            }
            entry.state = ENTRY_STATE.ACTIVE;
            const activeFrame = payloadFrame;
            state.inFlightBytes = activeFrame.length;
            bumpPressure();
            try {
              const grant = await tokenBucket.acquire(
                activeFrame.length,
                {signal},
              );
              if (!grant.acquired || signal?.aborted) {
                entry.settle(
                  ENTRY_STATE.CANCELLED,
                  SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CANCELLED],
                );
                return;
              }
              if (!state.open) {
                entry.settle(
                  ENTRY_STATE.SETTLED,
                  SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CLOSED],
                );
                return;
              }
              ws.send(activeFrame);
              entry.settle(
                ENTRY_STATE.SETTLED,
                SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.SENT],
              );
            } catch (error) {
              entry.fail(error);
            } finally {
              state.inFlightBytes = 0;
              bumpPressure();
            }
          },
        };
        if (signal) {
          onQueueAbort = () => {
            if (entry.state !== ENTRY_STATE.QUEUED) {
              return;
            }
            const idx = sendQueue.indexOf(entry);
            if (idx !== -1) {
              sendQueue.splice(idx, 1);
            }
            entry.settle(
              ENTRY_STATE.CANCELLED,
              SEND_RESULT[BULK_CHANNEL_SEND_OUTCOME.CANCELLED],
            );
          };
          signal.addEventListener(SIGNAL_ABORT_EVENT, onQueueAbort, {once: true});
        }
        sendQueue.push(entry);
        ensureDrainLoop();
      });
    },
    close() {
      state.open = false;
      cancelQueuedOnClose();
      onClosed(nodeId, connectionSelf);
      try {
        ws.close();
      } catch (error) {
        logger.warn(TRANSPORT_EVENT.CLOSE, {nodeId, error: error?.message});
      }
    },
    getStats() {
      return Object.freeze({
        nodeId,
        open: state.open,
        pendingSends: state.pendingSends,
        retainedQueueEntries: sendQueue.length + (activeSendEntry ? 1 : 0),
        inFlightBytes: state.inFlightBytes,
        maxPendingSends,
      });
    },
  });
  connectionSelf = connectionApi;
  return connectionApi;
}

/**
 * Create the per-node bulk transfer channel registry: adopts identified
 * inbound bulk sockets (handed over by the router IDENTIFY fork), dials
 * outbound bulk sockets with an explicit per-socket maxPayload, keys at most
 * one channel per peer nodeId, and aggregates the byte-denominated stats the
 * router stats bridge exposes to the pressure governor.
 * @param {Object} [options] {nodeId, logger, tokenBucket, maxPendingSends,
 *   now, createWebSocket}
 * @return {Object} the registry
 */
function createBulkTransferChannelRegistry(options = {}) {
  const logger = options.logger || NO_OP_LOGGER;
  // The registry belongs to one node's router, so it reads that router's
  // clock. Unsupplied, it is the host clock, exactly as before.
  const now = typeof options.now === BULK_CHANNEL_TYPEOF.FUNCTION ?
    options.now :
    () => Date.now();
  const maxPendingSends = Number.isFinite(options.maxPendingSends) &&
      options.maxPendingSends > 0 ?
    Math.floor(options.maxPendingSends) :
    BULK_TRANSFER_CHANNEL_DEFAULT.MAX_PENDING_SENDS;
  const tokenBucket = options.tokenBucket ||
    createByteRateTokenBucket({now: options.now});
  // Dial construction seam (guard-only injection): production always dials
  // the real ws client; the S4 recorded-gap guard injects a capturing
  // constructor to pin the per-socket maxPayload on the dial options.
  const createWebSocket =
    typeof options.createWebSocket === BULK_CHANNEL_TYPEOF.FUNCTION ?
      options.createWebSocket :
      (address, wsOptions) => new WebSocket(address, wsOptions);
  const inboundConnections = new Map();
  const outboundConnections = new Map();
  const allConnections = () => [
    ...inboundConnections.values(),
    ...outboundConnections.values(),
  ];
  let pressureRevision = 0;
  const bumpPressureRevision = () => {
    pressureRevision += 1;
  };
  // Adoption listeners (S6): the follower-side snapshot offer router arms
  // its first-frame peek here — INBOUND adopted sockets only, never dials
  // (the dialing side is the transfer initiator, not an offer target).
  const adoptListeners = [];

  const dropConnection = (directionMap) => (nodeId, closedConnection) => {
    // A STALE socket's async close event must not evict a live replacement
    // connection adopted for the same peer (verifier MF-1): delete only when
    // the mapped connection IS the one that closed.
    if (directionMap.get(nodeId) === closedConnection) {
      directionMap.delete(nodeId);
      bumpPressureRevision();
    }
  };

  const attach = (directionMap, nodeId, ws) => {
    const existing = directionMap.get(nodeId);
    if (existing) {
      existing.close();
      directionMap.delete(nodeId);
    }
    const connection = createBulkTransferConnection({
      nodeId,
      ws,
      tokenBucket,
      maxPendingSends,
      logger,
      onClosed: dropConnection(directionMap),
      onPressureChange: bumpPressureRevision,
    });
    directionMap.set(nodeId, connection);
    bumpPressureRevision();
    return connection;
  };

  return Object.freeze({
    tokenBucket,
    getPressureRevision() {
      return pressureRevision;
    },
    adoptIncomingSocket({nodeId, ws}) {
      const connection = attach(inboundConnections, nodeId, ws);
      for (const listener of [...adoptListeners]) {
        listener(connection);
      }
      return connection;
    },
    onAdopt(listener) {
      adoptListeners.push(listener);
    },
    async dial(dialOptions) {
      const {nodeId, address, identify, signal} = dialOptions;
      // The snapshot channel identifies the exact generation that dialled it,
      // like every other IDENTIFY frame (D5): a bulk socket is never adopted
      // under an unstamped identity, and the value is the dialler's issued
      // incarnation — never defaulted, never 0.
      const bootIncarnation = requireIssuedBootIncarnation(
        identify?.bootIncarnation, BULK_IDENTIFY_SUBJECT);
      const maxPayload = Number.isFinite(dialOptions.maxPayload) &&
          dialOptions.maxPayload > 0 ?
        dialOptions.maxPayload :
        BULK_TRANSFER_CHANNEL_DEFAULT.MAX_PAYLOAD_BYTES;
      if (signal?.aborted) {
        throw new Error(BULK_CHANNEL_SEND_OUTCOME.CANCELLED);
      }
      const ws = createWebSocket(address, {maxPayload});
      const ignorePostAbortSocketError = () => {};
      await new Promise((resolve, reject) => {
        let settled = false;
        let onAbort = null;
        let onOpen = null;
        let failDial = null;
        const cleanupDial = () => {
          if (onOpen !== null) {
            ws.removeListener(TRANSPORT_EVENT.OPEN, onOpen);
            onOpen = null;
          }
          if (failDial !== null) {
            ws.removeListener(TRANSPORT_EVENT.ERROR, failDial);
            failDial = null;
          }
          if (onAbort !== null) {
            signal?.removeEventListener(SIGNAL_ABORT_EVENT, onAbort);
            onAbort = null;
          }
        };
        onOpen = () => {
          if (settled) return;
          settled = true;
          cleanupDial();
          resolve();
        };
        failDial = (error) => {
          if (settled) return;
          settled = true;
          cleanupDial();
          ws.on(TRANSPORT_EVENT.ERROR, ignorePostAbortSocketError);
          reject(error);
        };
        onAbort = () => {
          if (settled) return;
          settled = true;
          cleanupDial();
          ws.on(TRANSPORT_EVENT.ERROR, ignorePostAbortSocketError);
          ws.terminate();
          reject(new Error(BULK_CHANNEL_SEND_OUTCOME.CANCELLED));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        ws.once(TRANSPORT_EVENT.OPEN, onOpen);
        ws.once(TRANSPORT_EVENT.ERROR, failDial);
        signal?.addEventListener(SIGNAL_ABORT_EVENT, onAbort, {once: true});
      });
      if (signal?.aborted) {
        ws.on(TRANSPORT_EVENT.ERROR, ignorePostAbortSocketError);
        ws.terminate();
        throw new Error(BULK_CHANNEL_SEND_OUTCOME.CANCELLED);
      }
      // Pre-claim frame discipline (load-bearing): the IDENTIFY frame with
      // the bulk channel marker is the FIRST and ONLY frame on this socket
      // until the receiver's claim completes.
      ws.send(JSON.stringify({
        type: ROUTER_MESSAGE_TYPE.IDENTIFY,
        nodeId: identify.nodeId,
        nodeAddress: identify.nodeAddress,
        address: identify.nodeAddress,
        bootIncarnation,
        channel: ROUTER_IDENTIFY_CHANNEL.BULK,
        timestamp: now(),
      }));
      return attach(outboundConnections, nodeId, ws);
    },
    hasConnection(nodeId) {
      return outboundConnections.has(nodeId) || inboundConnections.has(nodeId);
    },
    getConnection(nodeId) {
      return outboundConnections.get(nodeId) ||
        inboundConnections.get(nodeId) ||
        null;
    },
    getStats() {
      let pendingRequests = 0;
      let inFlightBytes = 0;
      let saturatedPeerCount = 0;
      const openConnections = allConnections();
      for (const connection of openConnections) {
        const stats = connection.getStats();
        pendingRequests += stats.pendingSends;
        inFlightBytes += stats.inFlightBytes;
        if (stats.pendingSends >= stats.maxPendingSends) {
          saturatedPeerCount += 1;
        }
      }
      return Object.freeze({
        pendingRequests,
        inFlightBytes,
        tokenDepth: tokenBucket.depthBytes(),
        maxPendingRequests: maxPendingSends * Math.max(1, openConnections.length),
        saturatedPeerCount,
      });
    },
    closeAll() {
      for (const connection of allConnections()) {
        connection.close();
      }
      inboundConnections.clear();
      outboundConnections.clear();
      bumpPressureRevision();
      tokenBucket.dispose();
    },
  });
}

export {
  BULK_CHANNEL_SEND_OUTCOME,
  createBulkTransferChannelRegistry,
  createByteRateTokenBucket,
};
