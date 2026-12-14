/**
 * Measured witness for ServiceResponseWriter stall-progress tracking:
 *
 * 1. Real loopback WebSocket actively draining under concurrent direct ws.send()
 *    refill (keeping ws.bufferedAmount >= highWaterBytes) MUST NOT falsely reset
 *    with stall_timeout and MUST deliver queued SERVICE_RESPONSE frames.
 * 2. Real loopback WebSocket with paused receiver (full kernel SO_SNDBUF) AND
 *    concurrent direct ws.send() MUST STILL reset with stall_timeout within
 *    maxStallMs (kernel flushedBytes === bytesWritten - writableLength stays
 *    constant).
 * 3. Mock socket without _socket: burst-then-drain (1.05M -> 5.8M -> 4.0M ->
 *    2.5M -> 1.2M -> 0) counts active drain and delivers, whereas flat or
 *    monotonically climbing mock sockets still hit stall_timeout at exact
 *    maxStallMs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import WebSocket, {WebSocketServer} from 'ws';
import {ServiceResponseWriter} from '../../src/transport/message-router-response-writer.js';
import {
  ROUTER_MESSAGE_TYPE,
  SERVICE_RESPONSE_WRITER_RESET_REASON,
} from '../../src/constants/transport.js';

function createFakeClock(startMs = 10_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimeout: (fn, delayMs) => {
      const id = nextId;
      nextId += 1;
      const runAt = nowMs + Math.max(0, Number(delayMs) || 0);
      timers.set(id, {fn, runAt});
      return {id, unref() {}};
    },
    clearTimeout: (handle) => {
      if (handle && typeof handle.id === 'number') timers.delete(handle.id);
    },
    advance(deltaMs) {
      const target = nowMs + deltaMs;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers) {
          if (entry.runAt <= target && (!earliest || entry.runAt < earliest.runAt)) {
            earliestId = id;
            earliest = entry;
          }
        }
        if (!earliest) break;
        timers.delete(earliestId);
        nowMs = earliest.runAt;
        earliest.fn();
      }
      nowMs = target;
    },
  };
}

class MockSocketWithoutNetHandle extends EventEmitter {
  constructor(initialBuffered = 0) {
    super();
    this.readyState = WebSocket.OPEN;
    this.bufferedAmount = initialBuffered;
    this.sent = [];
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }
}

function buildServiceResponse(messageId, payload = 'ok') {
  return {
    type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
    messageId,
    sourceAddress: 'node-a/service/test',
    payload,
  };
}

function readFlushedBytes(ws) {
  const sock = ws?._socket;
  const handle = sock?._handle;
  if (Number.isFinite(handle?.bytesWritten) && Number.isFinite(handle?.writeQueueSize)) {
    return Math.max(0, handle.bytesWritten - handle.writeQueueSize);
  }
  if (Number.isFinite(sock?.bytesWritten) && Number.isFinite(sock?.writableLength)) {
    return Math.max(0, sock.bytesWritten - sock.writableLength);
  }
  return null;
}

async function openLoopbackPair() {
  const wss = new WebSocketServer({host: '127.0.0.1', port: 0});
  await new Promise((resolve) => wss.once('listening', resolve));
  const {port} = wss.address();
  let serverWs = null;
  const serverConnected = new Promise((resolve) => {
    wss.once('connection', (ws) => {
      serverWs = ws;
      resolve();
    });
  });
  const clientWs = new WebSocket(`ws://127.0.0.1:${port}`);
  await Promise.all([
    serverConnected,
    new Promise((resolve) => clientWs.once('open', resolve)),
  ]);
  return {
    wss,
    serverWs,
    clientWs,
    async close() {
      clientWs.terminate();
      serverWs.terminate();
      await new Promise((resolve) => wss.close(resolve));
    },
  };
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('real loopback socket actively draining under concurrent direct ws.send() refill ' +
  'never falsely resets with stall_timeout and delivers queued responses', async () => {
  const pair = await openLoopbackPair();
  const resets = [];
  const receivedResponseIds = [];
  const writer = new ServiceResponseWriter({
    highWaterBytes: 32 * 1024,
    maxSocketBufferedBytes: 8 * 1024 * 1024,
    maxTotalSocketBufferedBytes: 16 * 1024 * 1024,
    maxStallMs: 160,
    pollMs: 10,
    onSocketReset: (ws, reason, details) => {
      resets.push({ws, reason, details});
      ws.terminate();
    },
  });

  // Track bypass bytes received while keeping clientWs.bufferedAmount strictly above
  // its initial backpressure floor on every poll tick (steady-state refill).
  let bypassFramesReceived = 0;
  pair.serverWs.on('message', (data, isBinary) => {
    if (isBinary) {
      bypassFramesReceived += 1;
      return;
    }
    const parsed = JSON.parse(data.toString('utf8'));
    if (parsed.type === ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE) {
      receivedResponseIds.push(parsed.messageId);
    }
  });

  let paceTimer = null;
  let refillTimer = null;
  let activeOnData = null;
  let drainListener = null;
  try {
    const bypassChunk = Buffer.alloc(64 * 1024, 0x61);
    // Warm up loopback TCP autotuning and build steady backpressure >= 1 MiB.
    pair.serverWs._socket.pause();
    for (let i = 0; i < 200; i += 1) {
      pair.clientWs.send(bypassChunk);
    }
    let lastFlushed = readFlushedBytes(pair.clientWs);
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const nextFlushed = readFlushedBytes(pair.clientWs);
      if (nextFlushed === lastFlushed && pair.clientWs._socket.writableLength > 1024 * 1024) break;
      lastFlushed = nextFlushed;
    }

    // Start continuous refill keeping bufferedAmount strictly >= initialFloor
    // while the server drains 1.5 MiB chunks every 35ms (enough to trigger TCP
    // window updates so client kernel flushedBytes advances every tick).
    const initialFloor = pair.clientWs.bufferedAmount;
    assert.ok(
      initialFloor >= 1024 * 1024,
      `expected >= 1 MiB backpressure before enqueue, got ${initialFloor}`,
    );

    const flushedBefore = readFlushedBytes(pair.clientWs);
    assert.ok(Number.isFinite(flushedBefore), 'real ws._socket exposes flushed bytes');

    writer.enqueue(pair.clientWs, buildServiceResponse('resp-active-1', 'p1'));
    writer.enqueue(pair.clientWs, buildServiceResponse('resp-active-2', 'p2'));
    assert.equal(writer.getQueueDepth(pair.clientWs), 2, 'responses queued under backpressure');

    let minObservedBuffered = pair.clientWs.bufferedAmount;
    const topUpBuffer = () => {
      if (pair.clientWs.readyState !== WebSocket.OPEN) return;
      while (pair.clientWs.bufferedAmount < initialFloor + 2 * 1024 * 1024) {
        pair.clientWs.send(bypassChunk);
      }
      minObservedBuffered = Math.min(minObservedBuffered, pair.clientWs.bufferedAmount);
    };
    topUpBuffer();
    drainListener = topUpBuffer;
    pair.clientWs._socket.on('drain', drainListener);
    refillTimer = setInterval(topUpBuffer, 5);

    paceTimer = setInterval(() => {
      if (pair.serverWs.readyState !== WebSocket.OPEN || activeOnData !== null) return;
      let readBytes = 0;
      activeOnData = (buf) => {
        readBytes += buf.length;
        topUpBuffer();
        if (readBytes >= 1500 * 1024) {
          pair.serverWs._socket.removeListener('data', activeOnData);
          activeOnData = null;
          if (pair.serverWs.readyState === WebSocket.OPEN) {
            pair.serverWs._socket.pause();
          }
        }
      };
      pair.serverWs._socket.on('data', activeOnData);
      pair.serverWs._socket.resume();
    }, 35);

    // Sustain concurrent refill + active TCP drain well past 2.5x maxStallMs (440ms > 160ms).
    await new Promise((resolve) => setTimeout(resolve, 440));

    clearInterval(refillTimer);
    refillTimer = null;
    clearInterval(paceTimer);
    paceTimer = null;
    pair.clientWs._socket.removeListener('drain', drainListener);
    drainListener = null;
    if (activeOnData) {
      pair.serverWs._socket.removeListener('data', activeOnData);
      activeOnData = null;
    }
    const queueDepthDuringRefill = writer.getQueueDepth(pair.clientWs);
    const flushedDuringDrain = readFlushedBytes(pair.clientWs);
    pair.serverWs._socket.resume();

    assert.ok(
      minObservedBuffered >= initialFloor,
      `test setup must keep bufferedAmount >= initialFloor (${minObservedBuffered} >= ${initialFloor})`,
    );
    assert.equal(resets.length, 0,
      `actively draining socket must not reset (got: ${JSON.stringify(resets.map((r) => r.reason))})`);
    assert.equal(queueDepthDuringRefill, 2,
      'queued responses remained pending during active refill without premature reset');
    assert.ok(
      flushedDuringDrain > flushedBefore + 1024 * 1024,
      `expected kernel flushed bytes to advance by >1 MiB (${flushedBefore} -> ${flushedDuringDrain})`,
    );

    await waitUntil(
      () => receivedResponseIds.length === 2,
      5000,
      'both queued SERVICE_RESPONSE frames delivered after refill burst',
    );
    assert.deepEqual(receivedResponseIds, ['resp-active-1', 'resp-active-2']);
    assert.ok(bypassFramesReceived > 0, 'server actively received bypass frames');
    assert.equal(resets.length, 0, 'still zero resets after drain completed');
  } finally {
    if (refillTimer) clearInterval(refillTimer);
    if (paceTimer) clearInterval(paceTimer);
    if (drainListener) pair.clientWs._socket?.removeListener('drain', drainListener);
    if (activeOnData) pair.serverWs._socket?.removeListener('data', activeOnData);
    writer.clearAll();
    await pair.close();
  }
});

test('real loopback socket with paused receiver and full kernel buffer still resets with ' +
  'stall_timeout under concurrent direct ws.send()', async () => {
  const pair = await openLoopbackPair();
  const resets = [];
  let flushedAtReset = null;
  const writer = new ServiceResponseWriter({
    highWaterBytes: 32 * 1024,
    maxSocketBufferedBytes: 64 * 1024 * 1024,
    maxTotalSocketBufferedBytes: 64 * 1024 * 1024,
    maxStallMs: 140,
    pollMs: 15,
    onSocketReset: (ws, reason, details) => {
      flushedAtReset = readFlushedBytes(ws);
      resets.push({ws, reason, details});
      ws.terminate();
    },
  });

  let refillTimer = null;
  try {
    pair.serverWs._socket.pause();
    const chunk = Buffer.alloc(64 * 1024, 0x62);
    // Saturate loopback TCP send+receive buffers until kernel flushedBytes stops advancing.
    for (let i = 0; i < 250; i += 1) {
      pair.clientWs.send(chunk);
    }
    let flushedBefore = readFlushedBytes(pair.clientWs);
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      const nextFlushed = readFlushedBytes(pair.clientWs);
      if (nextFlushed === flushedBefore && pair.clientWs._socket.writableLength > 0) break;
      flushedBefore = nextFlushed;
    }
    assert.ok(pair.clientWs._socket.writableLength > 0, 'kernel TCP send buffer saturated');

    const startedAt = Date.now();
    writer.enqueue(pair.clientWs, buildServiceResponse('resp-dead-1', 'x'));

    // Concurrent bypass writers keep calling ws.send() on the dead socket.
    refillTimer = setInterval(() => {
      if (pair.clientWs.readyState === WebSocket.OPEN) {
        pair.clientWs.send(chunk);
      }
    }, 20);

    await waitUntil(() => resets.length === 1, 1500, 'stalled dead socket reset');
    const elapsedMs = Date.now() - startedAt;

    assert.equal(resets[0].reason, SERVICE_RESPONSE_WRITER_RESET_REASON.STALL_TIMEOUT);
    assert.ok(resets[0].details.stalledMs >= 140,
      `expected stalledMs >= 140, got ${resets[0].details.stalledMs}`);
    assert.ok(elapsedMs < 1000, `dead socket reset promptly (${elapsedMs}ms)`);
    assert.equal(flushedAtReset, flushedBefore,
      'kernel flushedBytes remained constant while receiver was paused');
  } finally {
    if (refillTimer) clearInterval(refillTimer);
    writer.clearAll();
    await pair.close();
  }
});

test('mock socket without _socket: burst-then-drain resets stall clock and delivers ' +
  'queued response even while staying above initial buffered floor', () => {
  const clock = createFakeClock(20_000);
  const resets = [];
  const writer = new ServiceResponseWriter({
    highWaterBytes: 1024,
    maxSocketBufferedBytes: 16 * 1024 * 1024,
    maxTotalSocketBufferedBytes: 32 * 1024 * 1024,
    maxStallMs: 500,
    pollMs: 50,
    timeSource: clock,
    onSocketReset: (ws, reason, details) => resets.push({ws, reason, details}),
  });
  try {
    const ws = new MockSocketWithoutNetHandle(1_050_000);
    writer.enqueue(ws, buildServiceResponse('burst-drain-1', 'ok'));

    // External burst pushes bufferedAmount from 1.05M -> 5.8M at t=200ms.
    clock.advance(200);
    ws.bufferedAmount = 5_800_000;
    clock.advance(50);
    assert.equal(resets.length, 0);

    // Active drain drops 5.8M -> 4.0M at t=400ms (still > initial 1.05M).
    clock.advance(150);
    ws.bufferedAmount = 4_000_000;
    clock.advance(50);
    assert.equal(resets.length, 0, 'draining 5.8M -> 4.0M resets stall clock');

    // Past original t0 + 500ms: continues draining 4.0M -> 2.5M -> 1.2M.
    clock.advance(250);
    ws.bufferedAmount = 2_500_000;
    clock.advance(50);
    assert.equal(resets.length, 0, 'draining 4.0M -> 2.5M resets stall clock past t0 + maxStallMs');

    clock.advance(250);
    ws.bufferedAmount = 1_200_000;
    clock.advance(50);
    assert.equal(resets.length, 0, 'draining 2.5M -> 1.2M keeps socket alive');

    // Drops below highWaterBytes and flushes queued response.
    ws.bufferedAmount = 0;
    clock.advance(50);
    assert.equal(resets.length, 0);
    assert.deepEqual(ws.sent.map((frame) => frame.messageId), ['burst-drain-1']);
  } finally {
    writer.clearAll();
  }
});

test('mock socket without _socket: flat, monotonically climbing, and climb-then-flat ' +
  'sockets still reset with stall_timeout at exact maxStallMs', () => {
  const cases = [
    {
      name: 'flat bufferedAmount',
      steps: [
        {advanceMs: 200, buffered: 1_050_000},
        {advanceMs: 250, buffered: 1_050_000},
      ],
    },
    {
      name: 'monotonically climbing bufferedAmount',
      steps: [
        {advanceMs: 150, buffered: 1_200_000},
        {advanceMs: 150, buffered: 1_400_000},
        {advanceMs: 150, buffered: 1_600_000},
      ],
    },
    {
      name: 'climb then flat bufferedAmount',
      steps: [
        {advanceMs: 150, buffered: 1_400_000},
        {advanceMs: 300, buffered: 1_400_000},
      ],
    },
  ];

  for (const scenario of cases) {
    const clock = createFakeClock(30_000);
    const resets = [];
    const writer = new ServiceResponseWriter({
      highWaterBytes: 1024,
      maxSocketBufferedBytes: 16 * 1024 * 1024,
      maxTotalSocketBufferedBytes: 32 * 1024 * 1024,
      maxStallMs: 500,
      pollMs: 50,
      timeSource: clock,
      onSocketReset: (ws, reason, details) => resets.push({ws, reason, details}),
    });
    try {
      const ws = new MockSocketWithoutNetHandle(1_050_000);
      writer.enqueue(ws, buildServiceResponse(`stuck-${scenario.name}`, 'x'));
      for (const step of scenario.steps) {
        ws.bufferedAmount = step.buffered;
        clock.advance(step.advanceMs);
      }
      assert.equal(resets.length, 0, `${scenario.name}: must not reset before maxStallMs`);
      clock.advance(50);
      assert.equal(resets.length, 1, `${scenario.name}: must reset at exact maxStallMs`);
      assert.equal(resets[0].reason, SERVICE_RESPONSE_WRITER_RESET_REASON.STALL_TIMEOUT);
      assert.equal(resets[0].details.stalledMs, 500);
    } finally {
      writer.clearAll();
    }
  }
});
