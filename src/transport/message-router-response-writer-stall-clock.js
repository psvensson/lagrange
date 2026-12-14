/**
 * Pure stall-drain progress clock for ServiceResponseWriter.
 *
 * On real Node WebSockets exposing `_socket._handle.bytesWritten` and
 * `_socket._handle.writeQueueSize` (or `_socket.bytesWritten` and
 * `_socket.writableLength` when `_handle` counters are absent), progress is
 * measured from kernel-accepted bytes: concurrent bypass writers (`ws.send()`)
 * that refill a live socket do not mask active TCP drain even mid-`writev`,
 * while a genuinely stalled socket (full kernel send buffer) sees zero
 * kernel-accepted byte growth even under concurrent `ws.send()` calls.
 *
 * When `_socket` kernel counters are unavailable (mock sockets in unit tests),
 * progress uses per-poll `bufferedAmount` decrease so burst-then-drain is
 * recognized while flat or monotonically climbing sockets hit `maxStallMs`.
 */

import {TRANSPORT_NUM} from '../constants/transport.js';

const {ZERO} = TRANSPORT_NUM;
const STALL_UNSET = null;

function readSocketFlushedBytes(ws) {
  const sock = ws?._socket;
  const handle = sock?._handle;
  if (Number.isFinite(handle?.bytesWritten) && Number.isFinite(handle?.writeQueueSize)) {
    return Math.max(ZERO, handle.bytesWritten - handle.writeQueueSize);
  }
  if (Number.isFinite(sock?.bytesWritten) && Number.isFinite(sock?.writableLength)) {
    return Math.max(ZERO, sock.bytesWritten - sock.writableLength);
  }
  return STALL_UNSET;
}

function resetStallDrainClock(state) {
  state.stalledSinceMs = STALL_UNSET;
  state.lastObservedBufferedBytes = ZERO;
  state.lastObservedFlushedBytes = STALL_UNSET;
}

function startStallDrainClock(state, nowMs, buffered, flushedBytes) {
  state.stalledSinceMs = nowMs;
  state.lastObservedBufferedBytes = buffered;
  state.lastObservedFlushedBytes = flushedBytes;
}

function didSocketDrainSinceLastPoll(state, buffered, flushedBytes) {
  if (flushedBytes !== STALL_UNSET && state.lastObservedFlushedBytes !== STALL_UNSET) {
    return flushedBytes > state.lastObservedFlushedBytes;
  }
  return buffered < state.lastObservedBufferedBytes;
}

function updateStallDrainClock(state, nowMs, buffered, flushedBytes) {
  if (state.stalledSinceMs === STALL_UNSET ||
      didSocketDrainSinceLastPoll(state, buffered, flushedBytes)) {
    startStallDrainClock(state, nowMs, buffered, flushedBytes);
    return;
  }
  state.lastObservedBufferedBytes = buffered;
  if (state.lastObservedFlushedBytes === STALL_UNSET && flushedBytes !== STALL_UNSET) {
    state.lastObservedFlushedBytes = flushedBytes;
  }
}

export {
  STALL_UNSET,
  readSocketFlushedBytes,
  resetStallDrainClock,
  startStallDrainClock,
  updateStallDrainClock,
};
