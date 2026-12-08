/**
 * Router-owned bounded per-socket writer for outbound SERVICE_RESPONSE frames.
 *
 * Control frames (ACK, PING, PONG, IDENTIFY) and CONSENSUS_ENVELOPE Raft
 * batches write immediately on the peer WebSocket, bypassing this queue.
 * Multi-kilobyte SERVICE_RESPONSE bursts are serialized lazily on dequeue,
 * paced one frame per event-loop turn, and paused whenever ws.bufferedAmount
 * reaches SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES (1 MiB, 8x below
 * CONSENSUS_MAX_PEER_BUFFERED_BYTES), preventing bulk query replies from
 * starving Raft heartbeats or ACK/PONG keepalives on the shared socket.
 *
 * Serialization failure stays isolated to the offending response frame
 * (W-ENV-8): an immediate write rethrows to the caller's `.catch(...)` error
 * responder, and a queued frame emits a correlated error SERVICE_RESPONSE
 * without clearing unrelated queued responses on a healthy socket.
 */

import WebSocket from 'ws';
import {
  ROUTER_MESSAGE_TYPE,
  TRANSPORT_DEFAULT,
  TRANSPORT_EVENT,
  TRANSPORT_NUM,
} from '../constants/transport.js';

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

function socketBufferedBytes(ws) {
  return Number.isFinite(ws?.bufferedAmount) && ws.bufferedAmount > TRANSPORT_NUM.ZERO ?
    ws.bufferedAmount :
    TRANSPORT_NUM.ZERO;
}

function cancelWriterSchedule(state) {
  const {kind, handle} = state.schedule;
  if (kind === SCHEDULE_KIND.IMMEDIATE) {
    clearImmediate(handle);
  } else if (kind === SCHEDULE_KIND.BACKPRESSURE) {
    clearTimeout(handle);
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

function serializeQueuedErrorResponseFrame(message, error) {
  const errorText = error?.message || String(error);
  return JSON.stringify({
    type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
    messageId: message?.messageId,
    sourceAddress: message?.sourceAddress,
    error: errorText,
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

class ServiceResponseWriter {
  constructor(options = {}) {
    this.highWaterBytes = Number.isFinite(options.highWaterBytes) ?
      options.highWaterBytes :
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES;
    this.pollMs = Number.isFinite(options.pollMs) ?
      options.pollMs :
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_BACKPRESSURE_POLL_MS;
    this.socketStates = new Map();
  }

  clear(ws) {
    const state = this.socketStates.get(ws);
    if (!state) {
      return;
    }
    cancelWriterSchedule(state);
    state.queue.length = TRANSPORT_NUM.ZERO;
    state.phase = WRITER_PHASE.IDLE;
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

  getOrCreateState(ws) {
    const existing = this.socketStates.get(ws);
    if (existing) {
      return existing;
    }
    const created = {
      queue: [],
      phase: WRITER_PHASE.IDLE,
      schedule: {kind: SCHEDULE_KIND.NONE, handle: undefined},
    };
    this.socketStates.set(ws, created);
    ws.once?.(TRANSPORT_EVENT.CLOSE, () => this.clear(ws));
    return created;
  }

  scheduleDrain(ws, state, immediate) {
    cancelWriterSchedule(state);
    if (immediate) {
      const handle = setImmediate(() => this.drainNext(ws, state));
      state.schedule = {kind: SCHEDULE_KIND.IMMEDIATE, handle};
      return;
    }
    const handle = setTimeout(() => this.drainNext(ws, state), this.pollMs);
    handle.unref?.();
    state.schedule = {kind: SCHEDULE_KIND.BACKPRESSURE, handle};
  }

  drainNext(ws, state) {
    state.schedule = {kind: SCHEDULE_KIND.NONE, handle: undefined};
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.clear(ws);
      return;
    }
    if (state.queue.length === TRANSPORT_NUM.ZERO) {
      state.phase = WRITER_PHASE.IDLE;
      return;
    }
    if (socketBufferedBytes(ws) >= this.highWaterBytes) {
      this.scheduleDrain(ws, state, false);
      return;
    }
    const next = state.queue.shift();
    const serialized = serializeFrame(next);
    const wirePayload = serialized.outcome === SERIALIZE_OUTCOME.SERIALIZED ?
      serialized.payload :
      serializeQueuedErrorResponseFrame(next, serialized.error);
    const writeResult = writeSerializedFrame(ws, wirePayload);
    if (writeResult.outcome !== FRAME_WRITE_OUTCOME.WRITTEN) {
      this.clear(ws);
      return;
    }
    const belowHighWater = socketBufferedBytes(ws) < this.highWaterBytes;
    this.scheduleDrain(ws, state, belowHighWater);
  }

  activateWriter(ws, state, immediate) {
    state.phase = WRITER_PHASE.ACTIVE;
    this.scheduleDrain(ws, state, immediate);
  }

  enqueue(ws, message) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }
    const state = this.getOrCreateState(ws);
    const belowHighWater = socketBufferedBytes(ws) < this.highWaterBytes;
    const canWriteNow =
      state.phase === WRITER_PHASE.IDLE &&
      state.queue.length === TRANSPORT_NUM.ZERO &&
      belowHighWater;
    if (canWriteNow) {
      // Throw serialization errors synchronously to preserve W-ENV-8 boundary
      // classification in MessageRouter.handleServiceMessage.
      const serialized = serializeFrame(message);
      if (serialized.outcome !== SERIALIZE_OUTCOME.SERIALIZED) {
        throw serialized.error;
      }
      const writeResult = writeSerializedFrame(ws, serialized.payload);
      if (writeResult.outcome !== FRAME_WRITE_OUTCOME.WRITTEN) {
        this.clear(ws);
        return;
      }
      this.activateWriter(ws, state, true);
      return;
    }
    state.queue.push(message);
    if (state.phase === WRITER_PHASE.IDLE) {
      this.activateWriter(ws, state, belowHighWater);
    }
  }
}

export {ServiceResponseWriter};
