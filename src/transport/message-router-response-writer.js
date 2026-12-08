/**
 * Router-owned bounded per-socket writer for outbound SERVICE_RESPONSE frames.
 *
 * Control frames (ACK, PING, PONG, IDENTIFY) and CONSENSUS_ENVELOPE Raft
 * batches write immediately on the peer WebSocket, bypassing this queue.
 * Multi-kilobyte SERVICE_RESPONSE bursts are serialized once at admission,
 * measured in exact UTF-8 wire bytes (plus WebSocket frame header overhead),
 * paced one frame per event-loop turn, and held whenever ws.bufferedAmount
 * reaches SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES (1 MiB), writing the frame
 * would exceed SERVICE_RESPONSE_MAX_SOCKET_BUFFERED_BYTES (6 MiB, leaving
 * >= 2 MiB dedicated per-peer Raft headroom below
 * CONSENSUS_MAX_PEER_BUFFERED_BYTES), or cross-peer socket buffers would
 * exceed SERVICE_RESPONSE_MAX_TOTAL_SOCKET_BUFFERED_BYTES (24 MiB, leaving
 * >= 8 MiB dedicated cross-peer Raft headroom below
 * CONSENSUS_MAX_TOTAL_BUFFERED_BYTES).
 *
 * Hard bounds prevent any slow or stalled peer from accumulating unbounded
 * heap queues or starving Raft consensus:
 * - Single frames above maxFrameBytes are replaced per-frame with a small
 *   capped correlated error SERVICE_RESPONSE without disturbing the socket.
 * - Per-socket queue length/byte bounds, cross-socket total queued byte
 *   bounds (evicting the heaviest stalled peer first), post-write buffer
 *   stall monitoring, and cross-socket buffered-headroom reclamation
 *   deterministically reset only stalled/saturated peer sockets.
 * - Serialization failure stays isolated to the offending response frame
 *   (W-ENV-8): an immediate write rethrows to the caller's `.catch(...)` error
 *   responder, and a queued frame emits a capped correlated error response.
 */

import WebSocket from 'ws';
import {
  ROUTER_ERROR_MSG,
  ROUTER_MESSAGE_TYPE,
  SERVICE_RESPONSE_WRITER_RESET_REASON,
  TRANSPORT_DEFAULT,
  TRANSPORT_EVENT,
  TRANSPORT_NUM,
  TRANSPORT_TYPEOF,
} from '../constants/transport.js';
import {resolveTimeSource} from '../time/time-source.js';

const UTF8_ENCODING = 'utf8';
const STALL_UNSET = null;
const NOOP_CALLBACK = () => {};

const WRITER_PHASE = Object.freeze({
  IDLE: 'idle',
  ACTIVE: 'active',
});

const SCHEDULE_KIND = Object.freeze({
  NONE: 'none',
  IMMEDIATE: 'immediate',
  BACKPRESSURE: 'backpressure',
});

const SERIALIZE_OUTCOME = Object.freeze({
  SERIALIZED: 'serialized',
  FAILED: 'failed',
});

const FRAME_WRITE_OUTCOME = Object.freeze({
  WRITTEN: 'written',
  SOCKET_WRITE_FAILED: 'socket_write_failed',
});

function resolvePositiveInt(value, defaultValue) {
  return Number.isFinite(value) && value >= TRANSPORT_NUM.ONE ?
    Math.floor(value) :
    defaultValue;
}

function socketBufferedBytes(ws) {
  return Number.isFinite(ws?.bufferedAmount) && ws.bufferedAmount > TRANSPORT_NUM.ZERO ?
    ws.bufferedAmount :
    TRANSPORT_NUM.ZERO;
}

function wireFrameBytes(byteLength) {
  return byteLength + TRANSPORT_DEFAULT.WS_MAX_FRAME_HEADER_BYTES;
}

function cancelWriterSchedule(state, timeSource) {
  const {kind, handle} = state.schedule;
  if (kind === SCHEDULE_KIND.IMMEDIATE) {
    clearImmediate(handle);
  } else if (kind === SCHEDULE_KIND.BACKPRESSURE) {
    timeSource.clearTimeout(handle);
  }
  state.schedule = {kind: SCHEDULE_KIND.NONE, handle: undefined};
}

function serializeFrame(message) {
  let payload = null;
  let serializeError = null;
  try {
    payload = JSON.stringify(message);
  } catch (error) {
    serializeError = error;
  }
  return serializeError === null ?
    {outcome: SERIALIZE_OUTCOME.SERIALIZED, payload} :
    {outcome: SERIALIZE_OUTCOME.FAILED, error: serializeError};
}

function capErrorText(error, maxErrorTextChars) {
  const raw = typeof error === TRANSPORT_TYPEOF.STRING ?
    error :
    (error?.message || String(error));
  return raw.length <= maxErrorTextChars ?
    raw :
    raw.slice(TRANSPORT_NUM.ZERO, maxErrorTextChars);
}

function serializeQueuedErrorResponseFrame(message, error, maxErrorTextChars) {
  return JSON.stringify({
    type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
    messageId: message?.messageId,
    sourceAddress: message?.sourceAddress,
    error: capErrorText(error, maxErrorTextChars),
  });
}

function writeSerializedFrame(ws, payload) {
  let sendError = null;
  try {
    ws.send(payload);
  } catch (error) {
    sendError = error;
  }
  return sendError === null ?
    {outcome: FRAME_WRITE_OUTCOME.WRITTEN} :
    {outcome: FRAME_WRITE_OUTCOME.SOCKET_WRITE_FAILED, error: sendError};
}

function isBetterEvictionVictim(candidate, best, currentWs) {
  if (!best) {
    return true;
  }
  const candidateStalled = candidate.state.stalledSinceMs !== STALL_UNSET;
  const bestStalled = best.state.stalledSinceMs !== STALL_UNSET;
  if (candidateStalled !== bestStalled) {
    return candidateStalled;
  }
  if (candidate.state.queuedBytes !== best.state.queuedBytes) {
    return candidate.state.queuedBytes > best.state.queuedBytes;
  }
  if (candidateStalled && candidate.state.stalledSinceMs !== best.state.stalledSinceMs) {
    return candidate.state.stalledSinceMs < best.state.stalledSinceMs;
  }
  return candidate.ws !== currentWs && best.ws === currentWs;
}

function selectEvictionVictim(socketStates, currentWs, currentWsStalled) {
  let best = null;
  for (const [candidateWs, candidateState] of socketStates) {
    if (candidateState.queuedBytes <= TRANSPORT_NUM.ZERO) {
      continue;
    }
    if (currentWsStalled && candidateWs !== currentWs &&
      candidateState.stalledSinceMs === STALL_UNSET) {
      continue;
    }
    const candidate = {ws: candidateWs, state: candidateState};
    if (isBetterEvictionVictim(candidate, best, currentWs)) {
      best = candidate;
    }
  }
  return best;
}

function isBetterBufferedVictim(candidate, best) {
  if (!best) {
    return true;
  }
  if (candidate.totalBytes !== best.totalBytes) {
    return candidate.totalBytes > best.totalBytes;
  }
  const candidateStalled = candidate.stalledSinceMs !== STALL_UNSET;
  const bestStalled = best.stalledSinceMs !== STALL_UNSET;
  if (candidateStalled !== bestStalled) {
    return candidateStalled;
  }
  return candidateStalled && candidate.stalledSinceMs < best.stalledSinceMs;
}

function selectBufferedSocketEvictionVictim(peerSockets, socketStates, currentWs, evicted) {
  let best = null;
  for (const candidateWs of peerSockets) {
    if (!candidateWs || candidateWs === currentWs || evicted.has(candidateWs)) {
      continue;
    }
    const bufferedBytes = socketBufferedBytes(candidateWs);
    if (bufferedBytes <= TRANSPORT_NUM.ZERO) {
      continue;
    }
    const candidateState = socketStates.get(candidateWs);
    const queuedBytes = candidateState ? candidateState.queuedBytes : TRANSPORT_NUM.ZERO;
    const queuedResponses = candidateState ? candidateState.queue.length : TRANSPORT_NUM.ZERO;
    const stalledSinceMs = candidateState ? candidateState.stalledSinceMs : STALL_UNSET;
    const candidate = {
      ws: candidateWs,
      bufferedBytes,
      queuedBytes,
      queuedResponses,
      totalBytes: bufferedBytes + queuedBytes,
      stalledSinceMs,
    };
    if (isBetterBufferedVictim(candidate, best)) {
      best = candidate;
    }
  }
  return best;
}

function updateStallDrainClock(state, nowMs, buffered) {
  if (state.stalledSinceMs === STALL_UNSET || buffered < state.lastObservedBufferedBytes) {
    state.stalledSinceMs = nowMs;
    state.lastObservedBufferedBytes = buffered;
  }
}

function resolveWriterConfig(options) {
  const highWaterBytes = resolvePositiveInt(
    options.highWaterBytes,
    TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES,
  );
  const maxTotalSocketBufferedBytes = resolvePositiveInt(
    options.maxTotalSocketBufferedBytes,
    TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_TOTAL_SOCKET_BUFFERED_BYTES,
  );
  const maxSocketBufferedBytes = Math.min(
    resolvePositiveInt(
      options.maxSocketBufferedBytes,
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_SOCKET_BUFFERED_BYTES,
    ),
    maxTotalSocketBufferedBytes,
  );
  const rawMaxFrameBytes = resolvePositiveInt(
    options.maxFrameBytes,
    TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_FRAME_BYTES,
  );
  const maxWritableFrameBytes = Math.max(
    TRANSPORT_NUM.ONE,
    maxSocketBufferedBytes - TRANSPORT_DEFAULT.WS_MAX_FRAME_HEADER_BYTES,
  );
  return {
    highWaterBytes,
    maxSocketBufferedBytes,
    maxTotalSocketBufferedBytes,
    maxFrameBytes: Math.min(rawMaxFrameBytes, maxWritableFrameBytes),
    pollMs: resolvePositiveInt(
      options.pollMs,
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_BACKPRESSURE_POLL_MS,
    ),
    maxQueuedResponses: resolvePositiveInt(
      options.maxQueuedResponses,
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_QUEUED_RESPONSES,
    ),
    maxQueuedBytes: resolvePositiveInt(
      options.maxQueuedBytes,
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_QUEUED_BYTES,
    ),
    maxTotalQueuedBytes: resolvePositiveInt(
      options.maxTotalQueuedBytes,
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_TOTAL_QUEUED_BYTES,
    ),
    maxStallMs: resolvePositiveInt(
      options.maxStallMs,
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_STALL_MS,
    ),
    maxErrorTextChars: resolvePositiveInt(
      options.maxErrorTextChars,
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_ERROR_TEXT_CHARS,
    ),
  };
}

class ServiceResponseWriter {
  constructor(options = {}) {
    const config = resolveWriterConfig(options);
    this.highWaterBytes = config.highWaterBytes;
    this.maxSocketBufferedBytes = config.maxSocketBufferedBytes;
    this.maxTotalSocketBufferedBytes = config.maxTotalSocketBufferedBytes;
    this.maxFrameBytes = config.maxFrameBytes;
    this.pollMs = config.pollMs;
    this.maxQueuedResponses = config.maxQueuedResponses;
    this.maxQueuedBytes = config.maxQueuedBytes;
    this.maxTotalQueuedBytes = config.maxTotalQueuedBytes;
    this.maxStallMs = config.maxStallMs;
    this.maxErrorTextChars = config.maxErrorTextChars;
    this.timeSource = resolveTimeSource(options);
    this.onSocketReset = options.onSocketReset ?? NOOP_CALLBACK;
    this.onFrameOversized = options.onFrameOversized ?? NOOP_CALLBACK;
    this.getTotalSocketBufferedBytes = options.getTotalSocketBufferedBytes ?? null;
    this.listBufferedPeerSockets = options.listBufferedPeerSockets ?? null;
    this.socketStates = new Map();
    this.totalQueuedBytes = TRANSPORT_NUM.ZERO;
    this.oversizedFrames = TRANSPORT_NUM.ZERO;
    this.socketResets = TRANSPORT_NUM.ZERO;
  }

  clear(ws) {
    const state = this.socketStates.get(ws);
    if (!state) {
      return;
    }
    cancelWriterSchedule(state, this.timeSource);
    this.totalQueuedBytes = Math.max(
      TRANSPORT_NUM.ZERO,
      this.totalQueuedBytes - state.queuedBytes,
    );
    state.queuedBytes = TRANSPORT_NUM.ZERO;
    state.stalledSinceMs = STALL_UNSET;
    state.lastObservedBufferedBytes = TRANSPORT_NUM.ZERO;
    state.queue.length = TRANSPORT_NUM.ZERO;
    state.phase = WRITER_PHASE.IDLE;
    ws?.removeListener?.(TRANSPORT_EVENT.CLOSE, state.onClose);
    this.socketStates.delete(ws);
  }

  clearAll() {
    for (const ws of [...this.socketStates.keys()]) {
      this.clear(ws);
    }
  }

  getQueueDepth(ws) {
    const state = this.socketStates.get(ws);
    return state ? state.queue.length : TRANSPORT_NUM.ZERO;
  }

  getStats() {
    let queuedResponses = TRANSPORT_NUM.ZERO;
    for (const state of this.socketStates.values()) {
      queuedResponses += state.queue.length;
    }
    return {
      activeSockets: this.socketStates.size,
      queuedResponses,
      totalQueuedBytes: this.totalQueuedBytes,
      oversizedFrames: this.oversizedFrames,
      socketResets: this.socketResets,
    };
  }

  readTotalSocketBufferedBytes() {
    if (this.getTotalSocketBufferedBytes) {
      const reported = this.getTotalSocketBufferedBytes();
      return Number.isFinite(reported) && reported > TRANSPORT_NUM.ZERO ?
        reported :
        TRANSPORT_NUM.ZERO;
    }
    let total = TRANSPORT_NUM.ZERO;
    for (const sock of this.socketStates.keys()) {
      total += socketBufferedBytes(sock);
    }
    return total;
  }

  listCandidatePeerSockets() {
    return this.listBufferedPeerSockets ?
      this.listBufferedPeerSockets() :
      [...this.socketStates.keys()];
  }

  canWriteFramePerSocket(ws, byteLength) {
    const buffered = socketBufferedBytes(ws);
    return buffered < this.highWaterBytes &&
      buffered + wireFrameBytes(byteLength) <= this.maxSocketBufferedBytes;
  }

  hasTotalSocketBufferedHeadroom(byteLength) {
    return this.readTotalSocketBufferedBytes() + wireFrameBytes(byteLength) <=
      this.maxTotalSocketBufferedBytes;
  }

  canWriteFrame(ws, byteLength) {
    return this.canWriteFramePerSocket(ws, byteLength) &&
      this.hasTotalSocketBufferedHeadroom(byteLength);
  }

  failAndResetSocket(ws, reason, details = {}) {
    this.socketResets += TRANSPORT_NUM.ONE;
    this.clear(ws);
    this.onSocketReset(ws, reason, details);
  }

  getOrCreateState(ws) {
    const existing = this.socketStates.get(ws);
    if (existing) {
      return existing;
    }
    const onClose = () => this.clear(ws);
    const created = {
      queue: [],
      queuedBytes: TRANSPORT_NUM.ZERO,
      stalledSinceMs: STALL_UNSET,
      lastObservedBufferedBytes: TRANSPORT_NUM.ZERO,
      phase: WRITER_PHASE.IDLE,
      schedule: {kind: SCHEDULE_KIND.NONE, handle: undefined},
      onClose,
    };
    this.socketStates.set(ws, created);
    ws.once?.(TRANSPORT_EVENT.CLOSE, onClose);
    return created;
  }

  scheduleDrain(ws, state, immediate) {
    cancelWriterSchedule(state, this.timeSource);
    if (immediate) {
      const handle = setImmediate(() => this.drainNext(ws, state));
      state.schedule = {kind: SCHEDULE_KIND.IMMEDIATE, handle};
      return;
    }
    const handle = this.timeSource.setTimeout(
      () => this.drainNext(ws, state),
      this.pollMs,
    );
    handle?.unref?.();
    state.schedule = {kind: SCHEDULE_KIND.BACKPRESSURE, handle};
  }

  reclaimTotalSocketBufferedHeadroom(ws, state, head) {
    const evicted = new Set();
    while (!this.hasTotalSocketBufferedHeadroom(head.byteLength)) {
      const victim = selectBufferedSocketEvictionVictim(
        this.listCandidatePeerSockets(),
        this.socketStates,
        ws,
        evicted,
      );
      if (!victim) {
        this.failAndResetSocket(
          ws,
          SERVICE_RESPONSE_WRITER_RESET_REASON.TOTAL_SOCKET_BUFFERED_BYTES_EXCEEDED,
          {
            queuedResponses: state.queue.length,
            queuedBytes: state.queuedBytes,
            bufferedBytes: socketBufferedBytes(ws),
            totalSocketBufferedBytes: this.readTotalSocketBufferedBytes(),
            maxTotalSocketBufferedBytes: this.maxTotalSocketBufferedBytes,
            nextFrameBytes: head.byteLength,
          },
        );
        return;
      }
      evicted.add(victim.ws);
      this.failAndResetSocket(
        victim.ws,
        SERVICE_RESPONSE_WRITER_RESET_REASON.TOTAL_SOCKET_BUFFERED_BYTES_EXCEEDED,
        {
          queuedResponses: victim.queuedResponses,
          queuedBytes: victim.queuedBytes,
          bufferedBytes: victim.bufferedBytes,
          totalSocketBufferedBytes: this.readTotalSocketBufferedBytes(),
          maxTotalSocketBufferedBytes: this.maxTotalSocketBufferedBytes,
          evictedForOtherSocket: true,
        },
      );
    }
    if (ws.readyState === WebSocket.OPEN && this.socketStates.get(ws) === state) {
      state.stalledSinceMs = STALL_UNSET;
      state.lastObservedBufferedBytes = TRANSPORT_NUM.ZERO;
      this.scheduleDrain(ws, state, true);
    }
  }

  handleBackpressuredDrain(ws, state, head) {
    const nowMs = this.timeSource.now();
    const buffered = socketBufferedBytes(ws);
    updateStallDrainClock(state, nowMs, buffered);
    const stalledMs = nowMs - state.stalledSinceMs;
    if (stalledMs < this.maxStallMs) {
      this.scheduleDrain(ws, state, false);
      return;
    }
    if (this.canWriteFramePerSocket(ws, head.byteLength)) {
      this.reclaimTotalSocketBufferedHeadroom(ws, state, head);
      return;
    }
    this.failAndResetSocket(ws, SERVICE_RESPONSE_WRITER_RESET_REASON.STALL_TIMEOUT, {
      stalledMs,
      maxStallMs: this.maxStallMs,
      queuedResponses: state.queue.length,
      queuedBytes: state.queuedBytes,
      bufferedBytes: buffered,
      nextFrameBytes: head.byteLength,
    });
  }

  handlePostWriteDrainMonitor(ws, state) {
    const buffered = socketBufferedBytes(ws);
    if (buffered < this.highWaterBytes) {
      state.stalledSinceMs = STALL_UNSET;
      state.lastObservedBufferedBytes = TRANSPORT_NUM.ZERO;
      state.phase = WRITER_PHASE.IDLE;
      return;
    }
    const nowMs = this.timeSource.now();
    updateStallDrainClock(state, nowMs, buffered);
    const stalledMs = nowMs - state.stalledSinceMs;
    if (stalledMs >= this.maxStallMs) {
      this.failAndResetSocket(ws, SERVICE_RESPONSE_WRITER_RESET_REASON.STALL_TIMEOUT, {
        stalledMs,
        maxStallMs: this.maxStallMs,
        queuedResponses: TRANSPORT_NUM.ZERO,
        queuedBytes: TRANSPORT_NUM.ZERO,
        bufferedBytes: buffered,
      });
      return;
    }
    this.scheduleDrain(ws, state, false);
  }

  scheduleAfterWrite(ws, state) {
    const buffered = socketBufferedBytes(ws);
    const immediate = state.queue.length === TRANSPORT_NUM.ZERO ?
      buffered < this.highWaterBytes :
      this.canWriteFrame(ws, state.queue[TRANSPORT_NUM.ZERO].byteLength);
    if (immediate) {
      state.stalledSinceMs = STALL_UNSET;
      state.lastObservedBufferedBytes = TRANSPORT_NUM.ZERO;
    } else {
      state.stalledSinceMs = this.timeSource.now();
      state.lastObservedBufferedBytes = buffered;
    }
    this.scheduleDrain(ws, state, immediate);
  }

  drainNext(ws, state) {
    state.schedule = {kind: SCHEDULE_KIND.NONE, handle: undefined};
    if (this.socketStates.get(ws) !== state) {
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.clear(ws);
      return;
    }
    if (state.queue.length === TRANSPORT_NUM.ZERO) {
      this.handlePostWriteDrainMonitor(ws, state);
      return;
    }
    const head = state.queue[TRANSPORT_NUM.ZERO];
    if (!this.canWriteFrame(ws, head.byteLength)) {
      this.handleBackpressuredDrain(ws, state, head);
      return;
    }
    state.queue.shift();
    state.queuedBytes = Math.max(TRANSPORT_NUM.ZERO, state.queuedBytes - head.byteLength);
    this.totalQueuedBytes = Math.max(
      TRANSPORT_NUM.ZERO,
      this.totalQueuedBytes - head.byteLength,
    );
    const writeResult = writeSerializedFrame(ws, head.payload);
    if (writeResult.outcome !== FRAME_WRITE_OUTCOME.WRITTEN) {
      this.failAndResetSocket(ws, SERVICE_RESPONSE_WRITER_RESET_REASON.SOCKET_WRITE_FAILED, {
        error: capErrorText(writeResult.error, this.maxErrorTextChars),
        queuedResponses: state.queue.length,
        queuedBytes: state.queuedBytes,
        bufferedBytes: socketBufferedBytes(ws),
        frameBytes: head.byteLength,
      });
      return;
    }
    this.scheduleAfterWrite(ws, state);
  }

  activateWriter(ws, state, immediate) {
    state.phase = WRITER_PHASE.ACTIVE;
    this.scheduleDrain(ws, state, immediate);
  }

  activateAfterWrite(ws, state) {
    state.phase = WRITER_PHASE.ACTIVE;
    this.scheduleAfterWrite(ws, state);
  }

  checkPreSerializationQueueBounds(ws, state) {
    if (state.queue.length >= this.maxQueuedResponses) {
      this.failAndResetSocket(ws, SERVICE_RESPONSE_WRITER_RESET_REASON.QUEUE_LENGTH_EXCEEDED, {
        queuedResponses: state.queue.length,
        maxQueuedResponses: this.maxQueuedResponses,
        queuedBytes: state.queuedBytes,
        bufferedBytes: socketBufferedBytes(ws),
      });
      return false;
    }
    if (state.queuedBytes >= this.maxQueuedBytes) {
      this.failAndResetSocket(ws, SERVICE_RESPONSE_WRITER_RESET_REASON.QUEUE_BYTES_EXCEEDED, {
        queuedResponses: state.queue.length,
        queuedBytes: state.queuedBytes,
        maxQueuedBytes: this.maxQueuedBytes,
        bufferedBytes: socketBufferedBytes(ws),
      });
      return false;
    }
    return true;
  }

  prepareOutboundFrame(ws, message, canWriteNowBase, cleanupStateOnThrow) {
    const serialized = serializeFrame(message);
    let wirePayload;
    if (serialized.outcome === SERIALIZE_OUTCOME.SERIALIZED) {
      wirePayload = serialized.payload;
    } else if (canWriteNowBase) {
      if (cleanupStateOnThrow) {
        this.clear(ws);
      }
      // Throw serialization errors synchronously to preserve W-ENV-8 boundary
      // classification in MessageRouter.handleServiceMessage.
      throw serialized.error;
    } else {
      wirePayload = serializeQueuedErrorResponseFrame(
        message,
        serialized.error,
        this.maxErrorTextChars,
      );
    }
    let byteLength = Buffer.byteLength(wirePayload, UTF8_ENCODING);
    if (byteLength > this.maxFrameBytes) {
      this.oversizedFrames += TRANSPORT_NUM.ONE;
      this.onFrameOversized(ws, {
        messageId: message?.messageId ?? null,
        byteLength,
        maxFrameBytes: this.maxFrameBytes,
      });
      wirePayload = serializeQueuedErrorResponseFrame(
        message,
        ROUTER_ERROR_MSG.serviceResponseFrameOversized(byteLength, this.maxFrameBytes),
        this.maxErrorTextChars,
      );
      byteLength = Buffer.byteLength(wirePayload, UTF8_ENCODING);
    }
    return {wirePayload, byteLength};
  }

  evictToMakeRoom(ws, state, byteLength, wsStalled) {
    if (state.queuedBytes + byteLength > this.maxTotalQueuedBytes) {
      this.failAndResetSocket(
        ws,
        SERVICE_RESPONSE_WRITER_RESET_REASON.TOTAL_QUEUED_BYTES_EXCEEDED,
        {
          queuedResponses: state.queue.length,
          queuedBytes: state.queuedBytes,
          frameBytes: byteLength,
          totalQueuedBytes: this.totalQueuedBytes,
          maxTotalQueuedBytes: this.maxTotalQueuedBytes,
          bufferedBytes: socketBufferedBytes(ws),
        },
      );
      return false;
    }
    while (this.totalQueuedBytes + byteLength > this.maxTotalQueuedBytes) {
      const victim = selectEvictionVictim(this.socketStates, ws, wsStalled);
      if (!victim || victim.ws === ws) {
        this.failAndResetSocket(
          ws,
          SERVICE_RESPONSE_WRITER_RESET_REASON.TOTAL_QUEUED_BYTES_EXCEEDED,
          {
            queuedResponses: state.queue.length,
            queuedBytes: state.queuedBytes,
            frameBytes: byteLength,
            totalQueuedBytes: this.totalQueuedBytes,
            maxTotalQueuedBytes: this.maxTotalQueuedBytes,
            bufferedBytes: socketBufferedBytes(ws),
          },
        );
        return false;
      }
      this.failAndResetSocket(
        victim.ws,
        SERVICE_RESPONSE_WRITER_RESET_REASON.TOTAL_QUEUED_BYTES_EXCEEDED,
        {
          queuedResponses: victim.state.queue.length,
          queuedBytes: victim.state.queuedBytes,
          totalQueuedBytes: this.totalQueuedBytes,
          maxTotalQueuedBytes: this.maxTotalQueuedBytes,
          bufferedBytes: socketBufferedBytes(victim.ws),
          evictedForOtherSocket: true,
        },
      );
    }
    return ws.readyState === WebSocket.OPEN && this.socketStates.get(ws) === state;
  }

  enqueuePreparedFrame(ws, state, wirePayload, byteLength) {
    if (state.queue.length + TRANSPORT_NUM.ONE > this.maxQueuedResponses) {
      this.failAndResetSocket(ws, SERVICE_RESPONSE_WRITER_RESET_REASON.QUEUE_LENGTH_EXCEEDED, {
        queuedResponses: state.queue.length,
        maxQueuedResponses: this.maxQueuedResponses,
        queuedBytes: state.queuedBytes,
        frameBytes: byteLength,
        bufferedBytes: socketBufferedBytes(ws),
      });
      return;
    }
    if (state.queuedBytes + byteLength > this.maxQueuedBytes) {
      this.failAndResetSocket(ws, SERVICE_RESPONSE_WRITER_RESET_REASON.QUEUE_BYTES_EXCEEDED, {
        queuedResponses: state.queue.length,
        queuedBytes: state.queuedBytes,
        frameBytes: byteLength,
        maxQueuedBytes: this.maxQueuedBytes,
        bufferedBytes: socketBufferedBytes(ws),
      });
      return;
    }
    const wsPerSocketStalled = !this.canWriteFramePerSocket(ws, byteLength);
    if (this.totalQueuedBytes + byteLength > this.maxTotalQueuedBytes &&
      !this.evictToMakeRoom(ws, state, byteLength, wsPerSocketStalled)) {
      return;
    }
    state.queue.push({payload: wirePayload, byteLength});
    state.queuedBytes += byteLength;
    this.totalQueuedBytes += byteLength;
    const headWritable = this.canWriteFrame(
      ws,
      state.queue[TRANSPORT_NUM.ZERO].byteLength,
    );
    if (!headWritable && state.stalledSinceMs === STALL_UNSET) {
      state.stalledSinceMs = this.timeSource.now();
      state.lastObservedBufferedBytes = socketBufferedBytes(ws);
    }
    if (state.phase === WRITER_PHASE.IDLE) {
      this.activateWriter(ws, state, headWritable);
    }
  }

  enqueue(ws, message) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const existed = this.socketStates.has(ws);
    const state = this.getOrCreateState(ws);
    const canWriteNowBase =
      state.phase === WRITER_PHASE.IDLE &&
      state.queue.length === TRANSPORT_NUM.ZERO &&
      socketBufferedBytes(ws) < this.highWaterBytes;
    if (!canWriteNowBase && !this.checkPreSerializationQueueBounds(ws, state)) {
      return;
    }
    const {wirePayload, byteLength} = this.prepareOutboundFrame(
      ws,
      message,
      canWriteNowBase,
      !existed,
    );
    if (canWriteNowBase && this.canWriteFrame(ws, byteLength)) {
      const writeResult = writeSerializedFrame(ws, wirePayload);
      if (writeResult.outcome !== FRAME_WRITE_OUTCOME.WRITTEN) {
        this.failAndResetSocket(ws, SERVICE_RESPONSE_WRITER_RESET_REASON.SOCKET_WRITE_FAILED, {
          error: capErrorText(writeResult.error, this.maxErrorTextChars),
          queuedResponses: state.queue.length,
          queuedBytes: state.queuedBytes,
          bufferedBytes: socketBufferedBytes(ws),
          frameBytes: byteLength,
        });
        return;
      }
      this.activateAfterWrite(ws, state);
      return;
    }
    this.enqueuePreparedFrame(ws, state, wirePayload, byteLength);
  }
}

export {ServiceResponseWriter};
