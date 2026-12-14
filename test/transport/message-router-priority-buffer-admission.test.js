/**
 * Measured RED -> GREEN witness for Bug B:
 * 1. ServiceResponseWriter priority-aware buffer admission eliminates priority
 *    inversion: CRITICAL and READINESS responses drain while
 *    highWaterBytes <= ws.bufferedAmount < maxSocketBufferedBytes (preserving
 *    >= 2 MiB Raft headroom below 8 MiB), while BACKGROUND still backpressures
 *    at highWaterBytes.
 * 2. Outbound SERVICE_MESSAGE pre-ws.send admission enforces the same
 *    priority-tiered socket buffer caps (BACKGROUND at highWaterBytes,
 *    CRITICAL/READINESS at maxSocketBufferedBytes) with typed retryable
 *    OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE so non-critical traffic never
 *    drives ws.bufferedAmount past 1 MiB and critical storms never breach 6 MiB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import WebSocket from 'ws';
import {ServiceResponseWriter} from '../../src/transport/message-router-response-writer.js';
import {MessageRouter} from '../../src/transport/message-router.js';
import {sendMessage} from '../../src/transport/message-router-ack-delivery.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  OUTBOUND_DELIVERY_PRIORITY,
  ROUTER_MESSAGE_TYPE,
  TRANSPORT_DEFAULT,
} from '../../src/constants/transport.js';
import {
  OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';

const MIB = 1024 * 1024;

class MockPrioritySocket extends EventEmitter {
  constructor(initialBuffered = 0) {
    super();
    this.readyState = WebSocket.OPEN;
    this.bufferedAmount = initialBuffered;
    this.sent = [];
    this.terminated = false;
  }

  send(data, _options, callback) {
    const cb = typeof _options === 'function' ? _options : callback;
    this.sent.push(JSON.parse(String(data)));
    if (typeof cb === 'function') cb(null);
  }

  terminate() {
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
  }
}

function buildResponse(messageId, body = 'ok') {
  return {
    type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
    messageId,
    sourceAddress: 'node-a/service/test',
    payload: body,
  };
}

async function createRealRouter(highWaterBytes = MIB, maxSocketBufferedBytes = 6 * MIB) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({});
  LoggingService.getInstance().initialize({level: 'error'});
  const router = new MessageRouter({
    bootIncarnation: 1,
    nodeId: 'node-sender',
    wsHost: '127.0.0.1',
    wsPort: 0,
    serviceResponseBufferHighWaterBytes: highWaterBytes,
    serviceResponseMaxSocketBufferedBytes: maxSocketBufferedBytes,
  });
  await router.initialize({startServer: false});
  return router;
}

test('ServiceResponseWriter drains CRITICAL and READINESS responses between highWaterBytes ' +
  'and maxSocketBufferedBytes while backpressuring BACKGROUND and capping elevated at maxSocketBufferedBytes',
async () => {
  const resets = [];
  const writer = new ServiceResponseWriter({
    highWaterBytes: MIB,
    maxSocketBufferedBytes: 6 * MIB,
    maxTotalSocketBufferedBytes: 8 * MIB,
    priorityFairnessBurst: 2,
    onSocketReset: (ws, reason, details) => resets.push({ws, reason, details}),
  });
  try {
    // 1. Socket at 2 MiB (above 1 MiB highWaterBytes, below 6 MiB maxSocketBufferedBytes).
    const ws = new MockPrioritySocket(2 * MIB);

    // Queue BACKGROUND frames -> must stay backpressured.
    writer.enqueue(ws, buildResponse('bg-1'), {
      deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.BACKGROUND,
    });
    writer.enqueue(ws, buildResponse('bg-2'), {
      deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.BACKGROUND,
    });
    assert.equal(ws.sent.length, 0, 'BACKGROUND stays queued when bufferedAmount >= highWaterBytes');
    assert.equal(writer.getQueueDepth(ws), 2);

    // Enqueue 3 CRITICAL + 2 READINESS (> priorityFairnessBurst=2!) -> ALL must drain
    // immediately without being stalled behind BACKGROUND or fairness override!
    for (let i = 1; i <= 3; i += 1) {
      writer.enqueue(ws, buildResponse(`crit-${i}`), {
        deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.CRITICAL,
      });
    }
    for (let i = 1; i <= 2; i += 1) {
      writer.enqueue(ws, buildResponse(`read-${i}`), {
        deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.READINESS,
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const sentIds = ws.sent.map((frame) => frame.messageId);
    assert.deepEqual(
      sentIds,
      ['crit-1', 'crit-2', 'read-1', 'crit-3', 'read-2'],
      'CRITICAL and READINESS drain immediately at 2 MiB without starving behind BACKGROUND',
    );
    assert.equal(writer.getQueueDepth(ws), 2, 'only the 2 BACKGROUND frames remain queued');
    assert.equal(resets.length, 0, 'zero socket resets');

    // 2. Socket at 6 MiB (at maxSocketBufferedBytes) -> CRITICAL & READINESS MUST backpressure
    //    to preserve dedicated 2 MiB Raft headroom below 8 MiB!
    ws.bufferedAmount = 6 * MIB;
    writer.enqueue(ws, buildResponse('crit-capped'), {
      deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.CRITICAL,
    });
    writer.enqueue(ws, buildResponse('read-capped'), {
      deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.READINESS,
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      ws.sent.some((f) => f.messageId === 'crit-capped' || f.messageId === 'read-capped'),
      false,
      'CRITICAL/READINESS must backpressure at maxSocketBufferedBytes (6 MiB)',
    );
    assert.equal(writer.getQueueDepth(ws), 4);
  } finally {
    writer.clearAll();
  }
});

test('outbound SERVICE_MESSAGE enforces priority-tiered ws.bufferedAmount backpressure ' +
  'caps before ws.send without closing socket', async () => {
  const router = await createRealRouter(MIB, 6 * MIB);
  const ws = new MockPrioritySocket(2 * MIB);
  const connection = {ws, connectionId: 'conn-1', state: 'connected'};
  try {
    // 1. At 2 MiB: BACKGROUND SERVICE_MESSAGE must reject with typed backpressure error
    //    BEFORE ws.send() and leave socket open!
    await assert.rejects(
      sendMessage(
        router,
        connection,
        'node-target/service/logs',
        'msg-bg-1',
        {type: 'QUERY', sql: 'INSERT INTO logs VALUES (1)'},
        'node-target',
        'corr-1',
        500,
        {deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.BACKGROUND},
      ),
      (error) => {
        assert.equal(error.code, OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE);
        assert.equal(error.backpressureScope, 'peer_socket_buffer');
        assert.equal(
          error.retryAfterMs,
          TRANSPORT_DEFAULT.OUTBOUND_QUEUE_BACKPRESSURE_RETRY_AFTER_MS,
        );
        return true;
      },
    );
    assert.equal(ws.sent.length, 0, 'BACKGROUND message must NOT enter ws.send at 2 MiB');
    assert.equal(ws.terminated, false, 'socket must remain open on backpressure refusal');
    assert.equal(router.pendingMessages.size, 0, 'no leaked pendingMessages entry');

    // 2. At 2 MiB: CRITICAL and READINESS SERVICE_MESSAGE MUST succeed!
    for (const [id, priority] of [
      ['msg-crit-1', OUTBOUND_DELIVERY_PRIORITY.CRITICAL],
      ['msg-read-1', OUTBOUND_DELIVERY_PRIORITY.READINESS],
    ]) {
      const ackPromise = sendMessage(
        router,
        connection,
        'node-target/service/replica-handler',
        id,
        {type: 'PING_OP'},
        'node-target',
        `corr-${id}`,
        5000,
        {deliveryPriority: priority},
      );
      const pending = router.pendingMessages.get(id);
      assert.ok(pending, `${priority} message registered in pendingMessages at 2 MiB`);
      pending.resolve({acknowledged: true});
      await ackPromise;
    }
    assert.deepEqual(
      ws.sent.map((frame) => frame.messageId),
      ['msg-crit-1', 'msg-read-1'],
      'CRITICAL and READINESS SERVICE_MESSAGE sent at 2 MiB',
    );

    // 3. At 6 MiB: CRITICAL and READINESS SERVICE_MESSAGE MUST ALSO reject with typed
    //    backpressure error so Raft keeps its dedicated 2 MiB headroom (6 -> 8 MiB)!
    ws.bufferedAmount = 6 * MIB;
    for (const [id, priority] of [
      ['msg-crit-cap', OUTBOUND_DELIVERY_PRIORITY.CRITICAL],
      ['msg-read-cap', OUTBOUND_DELIVERY_PRIORITY.READINESS],
    ]) {
      await assert.rejects(
        sendMessage(
          router,
          connection,
          'node-target/service/replica-handler',
          id,
          {type: 'PING_OP'},
          'node-target',
          `corr-${id}`,
          500,
          {deliveryPriority: priority},
        ),
        (error) => error?.code === OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE &&
          error?.backpressureScope === 'peer_socket_buffer',
      );
    }
    assert.equal(ws.sent.length, 2, 'no capped elevated messages sent past 6 MiB');
    assert.equal(ws.terminated, false);
    assert.equal(router.pendingMessages.size, 0);
  } finally {
    await router.shutdown();
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
});

test('Adversarial Check 1: SERVICE_MESSAGE enforces exact UTF-8 byte accounting, hard ceiling ' +
  'for large ordinary frames, and fail-closed refusal on unavailable bufferedAmount',
async () => {
  const highWaterBytes = 1024;
  const maxSocketBufferedBytes = 4096;
  const router = await createRealRouter(highWaterBytes, maxSocketBufferedBytes);
  try {
    // 1. Non-ASCII multi-byte UTF-8 near ceiling:
    //    '€' is 1 UTF-16 code unit (.length === 1) but 3 UTF-8 bytes.
    //    With buffered = 2500 and 700 '€' chars:
    //      JS .length (~850) -> 2500 + 850 + 14 = 3364 <= 4096 (BUGGY code would allow!)
    //      UTF-8 bytes (~2250) -> 2500 + 2250 + 14 = 4764 > 4096 (MUST reject!)
    const wsUtf8 = new MockPrioritySocket(2500);
    const connUtf8 = {ws: wsUtf8, connectionId: 'conn-utf8', state: 'connected'};
    const euroText = '€'.repeat(700);
    await assert.rejects(
      sendMessage(
        router,
        connUtf8,
        'node-target/service/replica-handler',
        'msg-utf8-near-ceiling',
        {type: 'UTF8_TEST', text: euroText},
        'node-target',
        'corr-utf8',
        500,
        {deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.CRITICAL},
      ),
      (error) => {
        assert.equal(error.code, OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE);
        assert.equal(error.backpressureScope, 'peer_socket_buffer');
        assert.equal(error.limitBytes, maxSocketBufferedBytes);
        return true;
      },
    );
    assert.equal(wsUtf8.sent.length, 0, 'non-ASCII UTF-8 frame exceeding maxSocketBufferedBytes must NOT send');
    assert.equal(wsUtf8.terminated, false, 'socket must remain open');

    // 2. Large ordinary (BACKGROUND) frame when buffered < highWaterBytes (512 < 1024)
    //    yet buffered + wireBytes > maxSocketBufferedBytes (512 + ~3800 > 4096):
    //    MUST reject on hard projected ceiling with limitBytes === maxSocketBufferedBytes!
    const wsLargeBg = new MockPrioritySocket(512);
    const connLargeBg = {ws: wsLargeBg, connectionId: 'conn-large-bg', state: 'connected'};
    await assert.rejects(
      sendMessage(
        router,
        connLargeBg,
        'node-target/service/logs',
        'msg-large-bg',
        {type: 'BULK', data: 'a'.repeat(3700)},
        'node-target',
        'corr-large-bg',
        500,
        {deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.BACKGROUND},
      ),
      (error) => {
        assert.equal(error.code, OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE);
        assert.equal(error.backpressureScope, 'peer_socket_buffer');
        assert.equal(error.limitBytes, maxSocketBufferedBytes);
        return true;
      },
    );
    assert.equal(wsLargeBg.sent.length, 0, 'large BACKGROUND frame breaching hard ceiling must NOT send');
    assert.equal(wsLargeBg.terminated, false, 'socket must remain open');

    // 3. Unavailable / invalid ws.bufferedAmount observations:
    //    throws, NaN, Infinity, -1, undefined -> ALL MUST fail closed with typed
    //    OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE, zero ws.send(), zero socket reset!
    const badBacklogCases = [
      ['throws', () => {
        const s = new MockPrioritySocket(0);
        Object.defineProperty(s, 'bufferedAmount', {
          get() {
            throw new Error('socket backlog unreadable');
          },
        });
        return s;
      }],
      ['NaN', () => new MockPrioritySocket(Number.NaN)],
      ['Infinity', () => new MockPrioritySocket(Number.POSITIVE_INFINITY)],
      ['negative', () => new MockPrioritySocket(-1)],
      ['undefined', () => {
        const s = new MockPrioritySocket(0);
        s.bufferedAmount = undefined;
        return s;
      }],
    ];
    for (const [label, makeWs] of badBacklogCases) {
      const wsBad = makeWs();
      const connBad = {ws: wsBad, connectionId: `conn-bad-${label}`, state: 'connected'};
      await assert.rejects(
        sendMessage(
          router,
          connBad,
          'node-target/service/replica-handler',
          `msg-bad-${label}`,
          {type: 'PING_OP'},
          'node-target',
          `corr-bad-${label}`,
          500,
          {deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.CRITICAL},
        ),
        (error) => {
          assert.equal(error.code, OUTBOUND_QUEUE_BACKPRESSURE_ERROR_CODE, `${label}: typed backpressure code`);
          assert.equal(error.retryable, true, `${label}: retryable`);
          assert.equal(error.bufferUnavailable, true, `${label}: marks bufferUnavailable`);
          return true;
        },
      );
      assert.equal(wsBad.sent.length, 0, `${label}: must NOT enter ws.send`);
      assert.equal(wsBad.terminated, false, `${label}: must NOT auto-reset socket`);
      assert.equal(router.pendingMessages.size, 0, `${label}: no leaked pendingMessages`);
    }
  } finally {
    await router.shutdown();
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
});

test('Adversarial Check 1b: ServiceResponseWriter accounts exact UTF-8 bytes, enforces hard ' +
  'ceiling for large BACKGROUND frames, and fails closed on unavailable bufferedAmount',
async () => {
  const resets = [];
  const writer = new ServiceResponseWriter({
    highWaterBytes: 1024,
    maxSocketBufferedBytes: 4096,
    maxTotalSocketBufferedBytes: 8192,
    maxFrameBytes: 8192,
    onSocketReset: (ws, reason, details) => resets.push({ws, reason, details}),
  });
  try {
    // 1. Non-ASCII UTF-8 near ceiling: 2500 buffered + 700 '€' (> 2100 UTF-8 bytes) > 4096
    const wsUtf8 = new MockPrioritySocket(2500);
    writer.enqueue(wsUtf8, buildResponse('resp-utf8', '€'.repeat(700)), {
      deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.CRITICAL,
    });
    assert.equal(wsUtf8.sent.length, 0, 'non-ASCII UTF-8 response exceeding maxSocketBufferedBytes stays queued');
    assert.equal(writer.getQueueDepth(wsUtf8), 1);

    // 2. Large BACKGROUND frame with buffered < highWaterBytes (512 < 1024) but projected > 4096
    const wsLargeBg = new MockPrioritySocket(512);
    writer.enqueue(wsLargeBg, buildResponse('resp-large-bg', 'a'.repeat(3700)), {
      deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.BACKGROUND,
    });
    assert.equal(wsLargeBg.sent.length, 0, 'large BACKGROUND response exceeding hard ceiling stays queued');
    assert.equal(writer.getQueueDepth(wsLargeBg), 1);

    // 3. Unavailable bufferedAmount (throws, NaN, -1, undefined) -> refuses immediate send, zero crash/reset
    for (const [label, makeWs] of [
      ['throws', () => {
        const s = new MockPrioritySocket(0);
        Object.defineProperty(s, 'bufferedAmount', {
          get() {
            throw new Error('unreadable');
          },
        });
        return s;
      }],
      ['NaN', () => new MockPrioritySocket(Number.NaN)],
      ['negative', () => new MockPrioritySocket(-1)],
      ['undefined', () => {
        const s = new MockPrioritySocket(0);
        s.bufferedAmount = undefined;
        return s;
      }],
    ]) {
      const wsBad = makeWs();
      writer.enqueue(wsBad, buildResponse(`resp-bad-${label}`), {
        deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.CRITICAL,
      });
      assert.equal(wsBad.sent.length, 0, `ServiceResponseWriter ${label}: must NOT send when bufferedAmount unreadable`);
      assert.equal(wsBad.terminated, false, `ServiceResponseWriter ${label}: must NOT reset immediately`);
    }
    assert.equal(resets.length, 0, 'zero immediate socket resets');
  } finally {
    writer.clearAll();
  }
});
