import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import WebSocket from 'ws';
import {
  ROUTER_MESSAGE_TYPE,
  TRANSPORT_DEFAULT,
  TRANSPORT_EVENT,
} from '../../src/constants/transport.js';
import {sendRaw} from '../../src/transport/message-router-delivery-behaviors.js';
import {ServiceResponseWriter} from
  '../../src/transport/message-router-response-writer.js';

class MockBufferedSocket extends EventEmitter {
  constructor(initialBuffered = 0) {
    super();
    this.readyState = WebSocket.OPEN;
    this.bufferedAmount = initialBuffered;
    this.sent = [];
  }

  send(data) {
    this.sent.push(JSON.parse(String(data)));
  }
}

const nextImmediate = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('sendRaw writes first SERVICE_RESPONSE immediately and lets ACK/PONG jump queued bursts',
  async () => {
    const writer = new ServiceResponseWriter();
    const router = {serviceResponseWriter: writer};
    const ws = new MockBufferedSocket(0);
    try {
      sendRaw(router, ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'r1',
        result: {rows: [1]},
      });
      sendRaw(router, ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'r2',
        result: {rows: [2]},
      });
      sendRaw(router, ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'r3',
        result: {rows: [3]},
      });
      // Control frames bypass the SERVICE_RESPONSE queue immediately.
      sendRaw(router, ws, {
        type: ROUTER_MESSAGE_TYPE.ACK,
        messageId: 'ack-1',
        acknowledged: true,
      });
      sendRaw(router, ws, {
        type: ROUTER_MESSAGE_TYPE.PONG,
        timestamp: 42,
      });

      assert.deepEqual(
        ws.sent.map((frame) => frame.type),
        [
          ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
          ROUTER_MESSAGE_TYPE.ACK,
          ROUTER_MESSAGE_TYPE.PONG,
        ],
        'first response writes immediately and ACK/PONG jump ahead of queued r2/r3',
      );
      assert.equal(writer.getQueueDepth(ws), 2);

      // Drain remaining two responses one per event-loop turn.
      await nextImmediate();
      assert.equal(ws.sent.length, 4);
      assert.equal(ws.sent[3].messageId, 'r2');
      assert.equal(writer.getQueueDepth(ws), 1);

      await nextImmediate();
      assert.equal(ws.sent.length, 5);
      assert.equal(ws.sent[4].messageId, 'r3');
      assert.equal(writer.getQueueDepth(ws), 0);
    } finally {
      writer.clearAll();
    }
  });

test('ServiceResponseWriter pauses while ws.bufferedAmount >= high-water mark and clears on close',
  async () => {
    assert.ok(
      TRANSPORT_DEFAULT.SERVICE_RESPONSE_BUFFER_HIGH_WATER_BYTES <
        TRANSPORT_DEFAULT.CONSENSUS_MAX_PEER_BUFFERED_BYTES / 4,
      'response high-water mark stays well below consensus peer buffer limit',
    );
    const highWater = 1024;
    const writer = new ServiceResponseWriter({highWaterBytes: highWater, pollMs: 5});
    const ws = new MockBufferedSocket(highWater);
    try {
      writer.enqueue(ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'bp-1',
        result: {ok: true},
      });
      writer.enqueue(ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'bp-2',
        result: {ok: true},
      });

      assert.equal(ws.sent.length, 0, 'queued while bufferedAmount >= highWater');
      assert.equal(writer.getQueueDepth(ws), 2);

      await sleep(15);
      assert.equal(ws.sent.length, 0, 'remains paused while buffer stays full');

      // Once socket buffer drains below highWater, queued frames flush.
      ws.bufferedAmount = 0;
      await sleep(20);
      assert.equal(ws.sent.length, 2, 'queued frames flush after buffer drains');
      assert.deepEqual(ws.sent.map((m) => m.messageId), ['bp-1', 'bp-2']);

      // Closing a socket immediately drops queued responses.
      ws.bufferedAmount = highWater;
      writer.enqueue(ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'dropped-on-close',
        result: {},
      });
      assert.equal(writer.getQueueDepth(ws), 1);
      ws.readyState = WebSocket.CLOSED;
      ws.emit(TRANSPORT_EVENT.CLOSE);
      assert.equal(writer.getQueueDepth(ws), 0);
    } finally {
      writer.clearAll();
    }
  });

test('ServiceResponseWriter isolates serialization errors per frame without dropping queued replies',
  async () => {
    const writer = new ServiceResponseWriter();
    const ws = new MockBufferedSocket(0);
    try {
      // Immediate write rethrows serialization errors for W-ENV-8 caller handling.
      const unreadable = Object.defineProperty({}, 'rows', {
        enumerable: true,
        get() {
          throw new Error('wenv8 immediate boom');
        },
      });
      assert.throws(
        () => writer.enqueue(ws, {
          type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
          messageId: 'imm-bad',
          sourceAddress: 'node-a/router',
          result: unreadable,
        }),
        /wenv8 immediate boom/u,
      );
      assert.equal(ws.sent.length, 0);

      // Queued serialization failure emits a correlated error response and keeps
      // unrelated queued responses intact on the healthy socket.
      writer.enqueue(ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'ok-1',
        sourceAddress: 'node-a/router',
        result: {v: 1},
      });
      writer.enqueue(ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'bad-2',
        sourceAddress: 'node-a/router',
        result: {n: 1n},
      });
      writer.enqueue(ws, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'ok-3',
        sourceAddress: 'node-a/router',
        result: {v: 3},
      });

      assert.equal(ws.sent.length, 1);
      assert.equal(writer.getQueueDepth(ws), 2);

      await nextImmediate();
      assert.equal(ws.sent.length, 2);
      assert.equal(ws.sent[1].messageId, 'bad-2');
      assert.equal(ws.sent[1].type, ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE);
      assert.equal(typeof ws.sent[1].error, 'string');
      assert.equal(writer.getQueueDepth(ws), 1);

      await nextImmediate();
      assert.equal(ws.sent.length, 3);
      assert.deepEqual(ws.sent[2], {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'ok-3',
        sourceAddress: 'node-a/router',
        result: {v: 3},
      });
      assert.equal(writer.getQueueDepth(ws), 0);
    } finally {
      writer.clearAll();
    }
  });
