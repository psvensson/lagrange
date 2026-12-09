/**
 * Router-owned bounded per-socket writer for outbound SERVICE_RESPONSE frames.
 * Control frames and CONSENSUS_ENVELOPE Raft batches bypass this queue.
 * SERVICE_RESPONSE frames serialize once, order by internal priority
 * (CRITICAL > READINESS > BACKGROUND with bounded starvation-freedom), drain in
 * byte/frame-bounded batches, and respect per-peer (2 MiB) and cross-peer
 * (8 MiB) Raft headroom without falsely resetting healthy bufferedBytes===0 peers.
 */

import WebSocket from 'ws';
import {
  OUTBOUND_DELIVERY_PRIORITY as PRIO,
  ROUTER_ERROR_MSG,
  ROUTER_MESSAGE_TYPE,
  SERVICE_RESPONSE_WRITER_RESET_REASON as RESET,
  TRANSPORT_DEFAULT as DEF,
  TRANSPORT_EVENT,
  TRANSPORT_NUM,
  TRANSPORT_TYPEOF,
} from '../constants/transport.js';
import {resolveTimeSource} from '../time/time-source.js';
import {ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE} from './transport-error-codes.js';

const {ZERO, ONE} = TRANSPORT_NUM;
const UTF8_ENCODING = 'utf8';
const STALL_UNSET = null;
const NOOP_CALLBACK = () => {};
const PRIORITY_TIER_ORDER = Object.freeze([PRIO.CRITICAL, PRIO.READINESS, PRIO.BACKGROUND]);
const WRITER_PHASE = Object.freeze({IDLE: 'idle', ACTIVE: 'active'});
const SCHEDULE_KIND = Object.freeze({NONE: 'none', IMMEDIATE: 'immediate', BACKPRESSURE: 'backpressure'});
const SERIALIZE_OUTCOME = Object.freeze({SERIALIZED: 'serialized', FAILED: 'failed'});
const FRAME_WRITE_OUTCOME = Object.freeze({WRITTEN: 'written', SOCKET_WRITE_FAILED: 'socket_write_failed'});
const DRAIN_STEP = Object.freeze({EMPTY: 'empty', WRITTEN: 'written', CLOSED: 'closed'});

function resolvePositiveInt(value, defaultValue) {
  return Number.isFinite(value) && value >= ONE ? Math.floor(value) : defaultValue;
}

function socketBufferedBytes(ws) {
  return Number.isFinite(ws?.bufferedAmount) && ws.bufferedAmount > ZERO ? ws.bufferedAmount : ZERO;
}

function wireFrameBytes(byteLength) {
  return byteLength + DEF.WS_MAX_FRAME_HEADER_BYTES;
}

function createPriorityQueues() {
  return {[PRIO.CRITICAL]: [], [PRIO.READINESS]: [], [PRIO.BACKGROUND]: []};
}

function clearPriorityQueues(state) {
  for (const tier of PRIORITY_TIER_ORDER) state.queues[tier].length = ZERO;
  state.queuedCount = ZERO;
  state.consecutiveCriticalWrites = ZERO;
  state.consecutiveElevatedWrites = ZERO;
}

function normalizeResponsePriority(options) {
  const priority = options?.deliveryPriority;
  if (priority === PRIO.CRITICAL) return PRIO.CRITICAL;
  if (priority === PRIO.READINESS) return PRIO.READINESS;
  return PRIO.BACKGROUND;
}

function selectFairnessOverrideTier(state, burst) {
  const {queues, consecutiveCriticalWrites, consecutiveElevatedWrites} = state;
  const hasCritical = queues[PRIO.CRITICAL].length > ZERO;
  const hasReadiness = queues[PRIO.READINESS].length > ZERO;
  const hasBackground = queues[PRIO.BACKGROUND].length > ZERO;
  if (hasReadiness && hasCritical && consecutiveCriticalWrites >= burst) return PRIO.READINESS;
  if (hasBackground && (hasCritical || hasReadiness) && consecutiveElevatedWrites >= burst) {
    return PRIO.BACKGROUND;
  }
  return null;
}

function selectNextPriorityTier(state, priorityFairnessBurst) {
  const override = selectFairnessOverrideTier(state, priorityFairnessBurst);
  if (override !== null) return override;
  for (const tier of PRIORITY_TIER_ORDER) {
    if (state.queues[tier].length > ZERO) return tier;
  }
  return null;
}

function peekNextQueuedFrame(state, priorityFairnessBurst) {
  const tier = selectNextPriorityTier(state, priorityFairnessBurst);
  return tier === null ? null : state.queues[tier][ZERO];
}

function updatePriorityFairnessCounter(state, tier) {
  const hasReadiness = state.queues[PRIO.READINESS].length > ZERO;
  const hasBackground = state.queues[PRIO.BACKGROUND].length > ZERO;
  state.consecutiveCriticalWrites = tier === PRIO.CRITICAL ?
    (hasReadiness || hasBackground ? state.consecutiveCriticalWrites + ONE :
      state.consecutiveCriticalWrites) : ZERO;
  state.consecutiveElevatedWrites = tier === PRIO.BACKGROUND ? ZERO :
    (hasBackground ? state.consecutiveElevatedWrites + ONE : state.consecutiveElevatedWrites);
}

function cancelWriterSchedule(state, timeSource) {
  const {kind, handle} = state.schedule;
  if (kind === SCHEDULE_KIND.IMMEDIATE) clearImmediate(handle);
  else if (kind === SCHEDULE_KIND.BACKPRESSURE) timeSource.clearTimeout(handle);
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
    error : (error?.message || String(error));
  return raw.length <= maxErrorTextChars ? raw : raw.slice(ZERO, maxErrorTextChars);
}

function serializeQueuedErrorResponseFrame(
  message, error, maxErrorTextChars, errorCode = null,
) {
  return JSON.stringify({
    type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
    messageId: message?.messageId,
    sourceAddress: message?.sourceAddress,
    error: capErrorText(error, maxErrorTextChars),
    ...(typeof errorCode === TRANSPORT_TYPEOF.STRING && errorCode.length > ZERO ?
      {errorCode} : {}),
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
  if (!best) return true;
  const candidateStalled = candidate.state.stalledSinceMs !== STALL_UNSET;
  const bestStalled = best.state.stalledSinceMs !== STALL_UNSET;
  if (candidateStalled !== bestStalled) return candidateStalled;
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
    if (candidateState.queuedBytes <= ZERO) continue;
    if (currentWsStalled && candidateWs !== currentWs &&
      candidateState.stalledSinceMs === STALL_UNSET) continue;
    const candidate = {ws: candidateWs, state: candidateState};
    if (isBetterEvictionVictim(candidate, best, currentWs)) best = candidate;
  }
  return best;
}

function isBetterBufferedVictim(candidate, best) {
  if (!best) return true;
  if (candidate.totalBytes !== best.totalBytes) return candidate.totalBytes > best.totalBytes;
  const candidateStalled = candidate.stalledSinceMs !== STALL_UNSET;
  const bestStalled = best.stalledSinceMs !== STALL_UNSET;
  if (candidateStalled !== bestStalled) return candidateStalled;
  return candidateStalled && candidate.stalledSinceMs < best.stalledSinceMs;
}

function buildBufferedEvictionCandidate(candidateWs, socketStates, maxStalledSinceMs) {
  const bufferedBytes = socketBufferedBytes(candidateWs);
  if (bufferedBytes <= ZERO) return null;
  const st = socketStates.get(candidateWs);
  const stalledSinceMs = st ? st.stalledSinceMs : STALL_UNSET;
  if (maxStalledSinceMs !== null &&
      (stalledSinceMs === STALL_UNSET || stalledSinceMs > maxStalledSinceMs)) return null;
  const queuedBytes = st ? st.queuedBytes : ZERO;
  return {
    ws: candidateWs, bufferedBytes, queuedBytes,
    queuedResponses: st ? st.queuedCount : ZERO,
    totalBytes: bufferedBytes + queuedBytes, stalledSinceMs,
  };
}

function selectBufferedSocketEvictionVictim(
  peerSockets, socketStates, currentWs, evicted, maxStalledSinceMs = null,
) {
  let best = null;
  for (const candidateWs of peerSockets) {
    if (!candidateWs || candidateWs === currentWs || evicted.has(candidateWs)) continue;
    const candidate = buildBufferedEvictionCandidate(candidateWs, socketStates, maxStalledSinceMs);
    if (candidate && isBetterBufferedVictim(candidate, best)) best = candidate;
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
  const pos = resolvePositiveInt;
  const highWaterBytes = pos(options.highWaterBytes, DEF.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES);
  const maxTotalSocketBufferedBytes = pos(
    options.maxTotalSocketBufferedBytes, DEF.SERVICE_RESPONSE_MAX_TOTAL_SOCKET_BUFFERED_BYTES,
  );
  const maxSocketBufferedBytes = Math.min(
    pos(options.maxSocketBufferedBytes, DEF.SERVICE_RESPONSE_MAX_SOCKET_BUFFERED_BYTES),
    maxTotalSocketBufferedBytes,
  );
  const rawMaxFrameBytes = pos(options.maxFrameBytes, DEF.SERVICE_RESPONSE_MAX_FRAME_BYTES);
  const maxWritableFrame = Math.max(ONE, maxSocketBufferedBytes - DEF.WS_MAX_FRAME_HEADER_BYTES);
  return {
    highWaterBytes,
    maxSocketBufferedBytes,
    maxTotalSocketBufferedBytes,
    maxFrameBytes: Math.min(rawMaxFrameBytes, maxWritableFrame),
    maxDrainBatchBytes: Math.min(
      pos(options.maxDrainBatchBytes, highWaterBytes), maxSocketBufferedBytes,
    ),
    maxDrainBatchFrames: pos(
      options.maxDrainBatchFrames, DEF.SERVICE_RESPONSE_MAX_DRAIN_BATCH_FRAMES,
    ),
    priorityFairnessBurst: pos(
      options.priorityFairnessBurst, DEF.SERVICE_RESPONSE_PRIORITY_FAIRNESS_BURST,
    ),
    pollMs: pos(options.pollMs, DEF.SERVICE_RESPONSE_BACKPRESSURE_POLL_MS),
    maxQueuedResponses: pos(options.maxQueuedResponses, DEF.SERVICE_RESPONSE_MAX_QUEUED_RESPONSES),
    maxQueuedBytes: pos(options.maxQueuedBytes, DEF.SERVICE_RESPONSE_MAX_QUEUED_BYTES),
    maxTotalQueuedBytes: pos(
      options.maxTotalQueuedBytes, DEF.SERVICE_RESPONSE_MAX_TOTAL_QUEUED_BYTES,
    ),
    maxStallMs: pos(options.maxStallMs, DEF.SERVICE_RESPONSE_MAX_STALL_MS),
    maxErrorTextChars: pos(options.maxErrorTextChars, DEF.SERVICE_RESPONSE_MAX_ERROR_TEXT_CHARS),
  };
}

class ServiceResponseWriter {
  constructor(options = {}) {
    Object.assign(this, resolveWriterConfig(options));
    this.timeSource = resolveTimeSource(options);
    this.onSocketReset = options.onSocketReset ?? NOOP_CALLBACK;
    this.onFrameOversized = options.onFrameOversized ?? NOOP_CALLBACK;
    this.getTotalSocketBufferedBytes = options.getTotalSocketBufferedBytes ?? null;
    this.listBufferedPeerSockets = options.listBufferedPeerSockets ?? null;
    this.socketStates = new Map();
    this.totalQueuedBytes = ZERO;
    this.oversizedFrames = ZERO;
    this.socketResets = ZERO;
  }

  clear(ws) {
    const state = this.socketStates.get(ws);
    if (!state) return;
    cancelWriterSchedule(state, this.timeSource);
    this.totalQueuedBytes = Math.max(ZERO, this.totalQueuedBytes - state.queuedBytes);
    state.queuedBytes = ZERO;
    state.stalledSinceMs = STALL_UNSET;
    state.lastObservedBufferedBytes = ZERO;
    clearPriorityQueues(state);
    state.phase = WRITER_PHASE.IDLE;
    ws?.removeListener?.(TRANSPORT_EVENT.CLOSE, state.onClose);
    this.socketStates.delete(ws);
  }

  clearAll() {
    for (const ws of [...this.socketStates.keys()]) this.clear(ws);
  }

  getQueueDepth(ws) {
    const state = this.socketStates.get(ws);
    return state ? state.queuedCount : ZERO;
  }

  getStats() {
    let queuedResponses = ZERO;
    for (const state of this.socketStates.values()) queuedResponses += state.queuedCount;
    return {
      activeSockets: this.socketStates.size,
      queuedResponses,
      totalQueuedBytes: this.totalQueuedBytes,
      oversizedFrames: this.oversizedFrames,
      socketResets: this.socketResets,
    };
  }

  isSocketStateActive(ws, state) {
    return Boolean(ws) && ws.readyState === WebSocket.OPEN && this.socketStates.get(ws) === state;
  }

  readTotalSocketBufferedBytes() {
    if (this.getTotalSocketBufferedBytes) {
      const reported = this.getTotalSocketBufferedBytes();
      return Number.isFinite(reported) && reported > ZERO ? reported : ZERO;
    }
    let total = ZERO;
    for (const sock of this.socketStates.keys()) total += socketBufferedBytes(sock);
    return total;
  }

  listCandidatePeerSockets() {
    return this.listBufferedPeerSockets ?
      this.listBufferedPeerSockets() : [...this.socketStates.keys()];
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

  isDrainBatchBudgetReached(framesWritten, bytesWritten, nextByteLength) {
    return framesWritten > ZERO && (
      framesWritten >= this.maxDrainBatchFrames ||
      bytesWritten + wireFrameBytes(nextByteLength) > this.maxDrainBatchBytes
    );
  }

  failAndResetSocket(ws, reason, details = {}) {
    this.socketResets += ONE;
    this.clear(ws);
    this.onSocketReset(ws, reason, details);
  }

  resetSocketWithQueueMetrics(ws, state, reason, extra = {}) {
    this.failAndResetSocket(ws, reason, {
      queuedResponses: state.queuedCount,
      queuedBytes: state.queuedBytes,
      bufferedBytes: socketBufferedBytes(ws),
      ...extra,
    });
  }

  getOrCreateState(ws) {
    const existing = this.socketStates.get(ws);
    if (existing) return existing;
    const onClose = () => this.clear(ws);
    const created = {
      queues: createPriorityQueues(), queuedCount: ZERO, queuedBytes: ZERO,
      consecutiveCriticalWrites: ZERO, consecutiveElevatedWrites: ZERO,
      stalledSinceMs: STALL_UNSET, lastObservedBufferedBytes: ZERO,
      phase: WRITER_PHASE.IDLE, schedule: {kind: SCHEDULE_KIND.NONE, handle: undefined}, onClose,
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
    const handle = this.timeSource.setTimeout(() => this.drainNext(ws, state), this.pollMs);
    handle?.unref?.();
    state.schedule = {kind: SCHEDULE_KIND.BACKPRESSURE, handle};
  }

  reclaimOtherBufferedSockets(ws, requiredBytes, maxStalledSinceMs = null) {
    const evicted = new Set();
    while (!this.hasTotalSocketBufferedHeadroom(requiredBytes)) {
      const victim = selectBufferedSocketEvictionVictim(
        this.listCandidatePeerSockets(), this.socketStates, ws, evicted, maxStalledSinceMs,
      );
      if (!victim) return false;
      evicted.add(victim.ws);
      this.failAndResetSocket(victim.ws, RESET.TOTAL_SOCKET_BUFFERED_BYTES_EXCEEDED, {
        queuedResponses: victim.queuedResponses, queuedBytes: victim.queuedBytes,
        bufferedBytes: victim.bufferedBytes,
        totalSocketBufferedBytes: this.readTotalSocketBufferedBytes(),
        maxTotalSocketBufferedBytes: this.maxTotalSocketBufferedBytes, evictedForOtherSocket: true,
      });
    }
    return true;
  }

  reclaimTotalSocketBufferedHeadroom(ws, state, head) {
    if (!this.reclaimOtherBufferedSockets(ws, head.byteLength)) {
      this.resetSocketWithQueueMetrics(ws, state, RESET.TOTAL_SOCKET_BUFFERED_BYTES_EXCEEDED, {
        totalSocketBufferedBytes: this.readTotalSocketBufferedBytes(),
        maxTotalSocketBufferedBytes: this.maxTotalSocketBufferedBytes,
        nextFrameBytes: head.byteLength,
      });
      return;
    }
    if (this.isSocketStateActive(ws, state)) {
      state.stalledSinceMs = STALL_UNSET;
      state.lastObservedBufferedBytes = ZERO;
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
    this.resetSocketWithQueueMetrics(ws, state, RESET.STALL_TIMEOUT, {
      stalledMs, maxStallMs: this.maxStallMs, nextFrameBytes: head.byteLength,
    });
  }

  handlePostWriteDrainMonitor(ws, state) {
    const buffered = socketBufferedBytes(ws);
    if (buffered < this.highWaterBytes) {
      state.stalledSinceMs = STALL_UNSET;
      state.lastObservedBufferedBytes = ZERO;
      state.phase = WRITER_PHASE.IDLE;
      return;
    }
    const nowMs = this.timeSource.now();
    updateStallDrainClock(state, nowMs, buffered);
    const stalledMs = nowMs - state.stalledSinceMs;
    if (stalledMs >= this.maxStallMs) {
      this.failAndResetSocket(ws, RESET.STALL_TIMEOUT, {
        stalledMs, maxStallMs: this.maxStallMs,
        queuedResponses: ZERO, queuedBytes: ZERO, bufferedBytes: buffered,
      });
      return;
    }
    this.scheduleDrain(ws, state, false);
  }

  scheduleAfterWrite(ws, state) {
    const buffered = socketBufferedBytes(ws);
    const nextHead = peekNextQueuedFrame(state, this.priorityFairnessBurst);
    const immediate = nextHead === null ?
      buffered < this.highWaterBytes : this.canWriteFrame(ws, nextHead.byteLength);
    state.stalledSinceMs = immediate ? STALL_UNSET : this.timeSource.now();
    state.lastObservedBufferedBytes = immediate ? ZERO : buffered;
    this.scheduleDrain(ws, state, immediate);
  }

  finishDrainTurn(ws, state) {
    if (state.queuedCount === ZERO && socketBufferedBytes(ws) < this.highWaterBytes) {
      cancelWriterSchedule(state, this.timeSource);
      state.stalledSinceMs = STALL_UNSET;
      state.lastObservedBufferedBytes = ZERO;
      state.phase = WRITER_PHASE.IDLE;
      return;
    }
    this.scheduleAfterWrite(ws, state);
  }

  popNextQueuedFrame(state) {
    const tier = selectNextPriorityTier(state, this.priorityFairnessBurst);
    if (tier === null) return null;
    const frame = state.queues[tier].shift();
    state.queuedCount = Math.max(ZERO, state.queuedCount - ONE);
    state.queuedBytes = Math.max(ZERO, state.queuedBytes - frame.byteLength);
    this.totalQueuedBytes = Math.max(ZERO, this.totalQueuedBytes - frame.byteLength);
    updatePriorityFairnessCounter(state, tier);
    return frame;
  }

  writeOneQueuedFrame(ws, state) {
    const head = this.popNextQueuedFrame(state);
    let step;
    if (!head) {
      step = {status: DRAIN_STEP.EMPTY, wireBytes: ZERO};
    } else {
      const writeResult = writeSerializedFrame(ws, head.payload);
      if (writeResult.outcome !== FRAME_WRITE_OUTCOME.WRITTEN) {
        this.resetSocketWithQueueMetrics(ws, state, RESET.SOCKET_WRITE_FAILED, {
          error: capErrorText(writeResult.error, this.maxErrorTextChars),
          frameBytes: head.byteLength,
        });
        step = {status: DRAIN_STEP.CLOSED, wireBytes: ZERO};
      } else if (!this.isSocketStateActive(ws, state)) {
        this.clear(ws);
        step = {status: DRAIN_STEP.CLOSED, wireBytes: ZERO};
      } else {
        step = {status: DRAIN_STEP.WRITTEN, wireBytes: wireFrameBytes(head.byteLength)};
      }
    }
    return step;
  }

  canDrainHealthyHead(ws, state, byteLength, allowExpiredStalledReclaim) {
    if (!this.canWriteFramePerSocket(ws, byteLength)) return false;
    if (!this.hasTotalSocketBufferedHeadroom(byteLength)) {
      if (!allowExpiredStalledReclaim) return false;
      const maxStalledSinceMs = this.timeSource.now() - this.maxStallMs;
      if (!this.reclaimOtherBufferedSockets(ws, byteLength, maxStalledSinceMs)) return false;
    }
    return this.isSocketStateActive(ws, state) && this.canWriteFrame(ws, byteLength);
  }

  drainHealthySocketForRoom(ws, state, needsMoreRoom) {
    let drainedFrames = ZERO;
    let drainedBytes = ZERO;
    while (state.queuedCount > ZERO) {
      const stillTight = needsMoreRoom();
      if (!stillTight &&
          (drainedFrames >= this.maxDrainBatchFrames ||
           drainedBytes >= this.maxDrainBatchBytes)) break;
      const head = peekNextQueuedFrame(state, this.priorityFairnessBurst);
      if (!this.canDrainHealthyHead(ws, state, head.byteLength, stillTight)) break;
      const step = this.writeOneQueuedFrame(ws, state);
      if (step.status !== DRAIN_STEP.WRITTEN) return false;
      drainedFrames += ONE;
      drainedBytes += step.wireBytes;
    }
    if (drainedFrames > ZERO && this.isSocketStateActive(ws, state)) {
      this.finishDrainTurn(ws, state);
    }
    return this.isSocketStateActive(ws, state);
  }

  drainHealthySocketsForTotalRoom(ws, state, byteLength) {
    const needsRoom = () => this.totalQueuedBytes + byteLength > this.maxTotalQueuedBytes;
    if (state.queuedCount > ZERO && !this.drainHealthySocketForRoom(ws, state, needsRoom)) {
      return false;
    }
    if (!needsRoom()) return this.isSocketStateActive(ws, state);
    for (const [candidateWs, candidateState] of [...this.socketStates.entries()]) {
      if (candidateWs === ws || candidateState.queuedCount === ZERO ||
          candidateState.stalledSinceMs !== STALL_UNSET) continue;
      this.drainHealthySocketForRoom(candidateWs, candidateState, needsRoom);
      if (!needsRoom()) break;
    }
    return this.isSocketStateActive(ws, state);
  }

  drainNext(ws, state) {
    state.schedule = {kind: SCHEDULE_KIND.NONE, handle: undefined};
    if (this.socketStates.get(ws) !== state) return;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.clear(ws);
      return;
    }
    if (state.queuedCount === ZERO) {
      this.handlePostWriteDrainMonitor(ws, state);
      return;
    }
    let framesWritten = ZERO;
    let bytesWritten = ZERO;
    while (state.queuedCount > ZERO) {
      const head = peekNextQueuedFrame(state, this.priorityFairnessBurst);
      if (!this.canWriteFrame(ws, head.byteLength)) {
        if (framesWritten === ZERO) {
          this.handleBackpressuredDrain(ws, state, head);
          return;
        }
        break;
      }
      if (this.isDrainBatchBudgetReached(framesWritten, bytesWritten, head.byteLength)) break;
      const step = this.writeOneQueuedFrame(ws, state);
      if (step.status !== DRAIN_STEP.WRITTEN) return;
      framesWritten += ONE;
      bytesWritten += step.wireBytes;
    }
    this.finishDrainTurn(ws, state);
  }

  activateWriter(ws, state, immediate) {
    state.phase = WRITER_PHASE.ACTIVE;
    this.scheduleDrain(ws, state, immediate);
  }

  activateAfterWrite(ws, state) {
    state.phase = WRITER_PHASE.ACTIVE;
    this.scheduleAfterWrite(ws, state);
  }

  writeImmediateFrame(ws, state, wirePayload, byteLength) {
    const writeResult = writeSerializedFrame(ws, wirePayload);
    if (writeResult.outcome !== FRAME_WRITE_OUTCOME.WRITTEN) {
      this.resetSocketWithQueueMetrics(ws, state, RESET.SOCKET_WRITE_FAILED, {
        error: capErrorText(writeResult.error, this.maxErrorTextChars),
        frameBytes: byteLength,
      });
      return;
    }
    if (!this.isSocketStateActive(ws, state)) {
      this.clear(ws);
      return;
    }
    this.activateAfterWrite(ws, state);
  }

  checkPreSerializationQueueBounds(ws, state) {
    const needsRoom = () =>
      state.queuedCount >= this.maxQueuedResponses || state.queuedBytes >= this.maxQueuedBytes;
    if (needsRoom() && !this.drainHealthySocketForRoom(ws, state, needsRoom)) return false;
    if (state.queuedCount >= this.maxQueuedResponses) {
      this.resetSocketWithQueueMetrics(
        ws, state, RESET.QUEUE_LENGTH_EXCEEDED, {maxQueuedResponses: this.maxQueuedResponses},
      );
      return false;
    }
    if (state.queuedBytes >= this.maxQueuedBytes) {
      this.resetSocketWithQueueMetrics(
        ws, state, RESET.QUEUE_BYTES_EXCEEDED, {maxQueuedBytes: this.maxQueuedBytes},
      );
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
      if (cleanupStateOnThrow) this.clear(ws);
      // Rethrow synchronously to preserve W-ENV-8 boundary classification.
      throw serialized.error;
    } else {
      wirePayload = serializeQueuedErrorResponseFrame(
        message, serialized.error, this.maxErrorTextChars,
      );
    }
    let byteLength = Buffer.byteLength(wirePayload, UTF8_ENCODING);
    if (byteLength > this.maxFrameBytes) {
      this.oversizedFrames += ONE;
      this.onFrameOversized(ws, {
        messageId: message?.messageId ?? null, byteLength, maxFrameBytes: this.maxFrameBytes,
      });
      wirePayload = serializeQueuedErrorResponseFrame(
        message,
        ROUTER_ERROR_MSG.serviceResponseFrameOversized(byteLength, this.maxFrameBytes),
        this.maxErrorTextChars,
        ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
      );
      byteLength = Buffer.byteLength(wirePayload, UTF8_ENCODING);
    }
    return {wirePayload, byteLength};
  }

  resetForTotalQueuedBytes(ws, state, byteLength) {
    this.resetSocketWithQueueMetrics(ws, state, RESET.TOTAL_QUEUED_BYTES_EXCEEDED, {
      frameBytes: byteLength,
      totalQueuedBytes: this.totalQueuedBytes,
      maxTotalQueuedBytes: this.maxTotalQueuedBytes,
    });
  }

  evictPeerForTotalQueuedBytes(victim) {
    this.resetSocketWithQueueMetrics(victim.ws, victim.state, RESET.TOTAL_QUEUED_BYTES_EXCEEDED, {
      totalQueuedBytes: this.totalQueuedBytes,
      maxTotalQueuedBytes: this.maxTotalQueuedBytes,
      evictedForOtherSocket: true,
    });
  }

  ensureSocketFitsTotalQueuedCap(ws, state, byteLength, wsStalled) {
    if (state.queuedBytes + byteLength <= this.maxTotalQueuedBytes) return true;
    if (!wsStalled && !this.drainHealthySocketForRoom(
      ws, state, () => state.queuedBytes + byteLength > this.maxTotalQueuedBytes,
    )) return false;
    if (state.queuedBytes + byteLength > this.maxTotalQueuedBytes) {
      this.resetForTotalQueuedBytes(ws, state, byteLength);
      return false;
    }
    return true;
  }

  evictToMakeRoom(ws, state, byteLength, wsStalled) {
    if (!this.ensureSocketFitsTotalQueuedCap(ws, state, byteLength, wsStalled)) return false;
    let drainedHealthy = false;
    while (this.totalQueuedBytes + byteLength > this.maxTotalQueuedBytes) {
      const victim = selectEvictionVictim(this.socketStates, ws, wsStalled);
      const victimStalled = Boolean(victim) && victim.state.stalledSinceMs !== STALL_UNSET;
      if (!wsStalled && !drainedHealthy && (!victim || victim.ws === ws || !victimStalled)) {
        drainedHealthy = true;
        if (!this.drainHealthySocketsForTotalRoom(ws, state, byteLength)) return false;
        continue;
      }
      if (!victim || victim.ws === ws) {
        this.resetForTotalQueuedBytes(ws, state, byteLength);
        return false;
      }
      this.evictPeerForTotalQueuedBytes(victim);
    }
    return this.isSocketStateActive(ws, state);
  }

  ensurePerSocketEnqueueRoom(ws, state, byteLength) {
    const needsRoom = () =>
      state.queuedCount + ONE > this.maxQueuedResponses ||
      state.queuedBytes + byteLength > this.maxQueuedBytes;
    if (needsRoom() && !this.drainHealthySocketForRoom(ws, state, needsRoom)) return false;
    if (state.queuedCount + ONE > this.maxQueuedResponses) {
      this.resetSocketWithQueueMetrics(ws, state, RESET.QUEUE_LENGTH_EXCEEDED, {
        maxQueuedResponses: this.maxQueuedResponses, frameBytes: byteLength,
      });
      return false;
    }
    if (state.queuedBytes + byteLength > this.maxQueuedBytes) {
      this.resetSocketWithQueueMetrics(ws, state, RESET.QUEUE_BYTES_EXCEEDED, {
        maxQueuedBytes: this.maxQueuedBytes, frameBytes: byteLength,
      });
      return false;
    }
    return true;
  }

  scheduleEnqueuedHead(ws, state) {
    const headWritable = this.canWriteFrame(
      ws, peekNextQueuedFrame(state, this.priorityFairnessBurst).byteLength,
    );
    const wakeBackpressured = state.phase !== WRITER_PHASE.IDLE &&
      headWritable && state.schedule.kind === SCHEDULE_KIND.BACKPRESSURE;
    const markStalled = !headWritable && state.stalledSinceMs === STALL_UNSET;
    state.stalledSinceMs = wakeBackpressured ? STALL_UNSET :
      (markStalled ? this.timeSource.now() : state.stalledSinceMs);
    state.lastObservedBufferedBytes = wakeBackpressured ? ZERO :
      (markStalled ? socketBufferedBytes(ws) : state.lastObservedBufferedBytes);
    if (state.phase === WRITER_PHASE.IDLE) this.activateWriter(ws, state, headWritable);
    else if (wakeBackpressured) this.scheduleDrain(ws, state, true);
  }

  tryDirectWriteOversizedQueueFrame(ws, state, wirePayload, byteLength) {
    if (byteLength <= this.maxQueuedBytes && byteLength <= this.maxTotalQueuedBytes) return false;
    if (state.queuedCount > ZERO &&
        !this.drainHealthySocketForRoom(ws, state, () => state.queuedCount > ZERO)) return true;
    if (state.queuedCount === ZERO && this.canDrainHealthyHead(ws, state, byteLength, true)) {
      this.writeImmediateFrame(ws, state, wirePayload, byteLength);
      return true;
    }
    return false;
  }

  enqueuePreparedFrame(ws, state, wirePayload, byteLength, priority) {
    if (this.tryDirectWriteOversizedQueueFrame(ws, state, wirePayload, byteLength)) return;
    if (!this.ensurePerSocketEnqueueRoom(ws, state, byteLength)) return;
    const wsPerSocketStalled = !this.canWriteFramePerSocket(ws, byteLength);
    if (this.totalQueuedBytes + byteLength > this.maxTotalQueuedBytes &&
      !this.evictToMakeRoom(ws, state, byteLength, wsPerSocketStalled)) return;
    state.queues[priority].push({payload: wirePayload, byteLength});
    state.queuedCount += ONE;
    state.queuedBytes += byteLength;
    this.totalQueuedBytes += byteLength;
    this.scheduleEnqueuedHead(ws, state);
  }

  enqueue(ws, message, options = undefined) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const priority = normalizeResponsePriority(options);
    const existed = this.socketStates.has(ws);
    const state = this.getOrCreateState(ws);
    const canWriteNowBase = state.phase === WRITER_PHASE.IDLE &&
      state.queuedCount === ZERO && socketBufferedBytes(ws) < this.highWaterBytes;
    if (!canWriteNowBase && !this.checkPreSerializationQueueBounds(ws, state)) return;
    const {wirePayload, byteLength} = this.prepareOutboundFrame(
      ws, message, canWriteNowBase, !existed,
    );
    if (canWriteNowBase && this.canWriteFrame(ws, byteLength)) {
      this.writeImmediateFrame(ws, state, wirePayload, byteLength);
      return;
    }
    this.enqueuePreparedFrame(ws, state, wirePayload, byteLength, priority);
  }
}

export {ServiceResponseWriter};
