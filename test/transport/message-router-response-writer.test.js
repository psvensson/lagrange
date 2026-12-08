import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import WebSocket from 'ws';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CONSENSUS_SEND_REFUSAL,
  ROUTER_MESSAGE_TYPE,
  SERVICE_RESPONSE_WRITER_RESET_REASON,
  TRANSPORT_DEFAULT,
  TRANSPORT_EVENT,
} from '../../src/constants/transport.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {createPortAllocator} from '../../src/test-helpers/port-allocator.js';
import {
  ConnectionState,
  MessageRouter,
} from '../../src/transport/message-router.js';
import {sendRaw} from '../../src/transport/message-router-delivery-behaviors.js';
import {ServiceResponseWriter} from
  '../../src/transport/message-router-response-writer.js';
import {ROUTER_CONNECTION_CLOSED_ERROR_CODE} from
  '../../src/transport/transport-error-codes.js';
import {
  TRANSPORT_DELIVERY_OUTCOME_REASON_CODE,
  TRANSPORT_DELIVERY_OUTCOME_STATE,
  deliveryTransportOf,
  isDeliveredTransportDeliveryOutcome,
} from '../../src/transport/transport-semantic-outcome.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

const HOST = '127.0.0.1';

class MockBufferedSocket extends EventEmitter {
  constructor(initialBuffered = 0, options = {}) {
    super();
    this.readyState = WebSocket.OPEN;
    this.bufferedAmount = initialBuffered;
    this.sent = [];
    this.rawSent = [];
    this.terminated = false;
    this._onSend = options.onSend || null;
  }

  send(data) {
    const raw = String(data);
    if (this._onSend) {
      this._onSend(raw, this);
    }
    this.rawSent.push(raw);
    this.sent.push(JSON.parse(raw));
  }

  terminate() {
    if (this.terminated) {
      return;
    }
    this.terminated = true;
    this.readyState = WebSocket.CLOSED;
    this.emit(TRANSPORT_EVENT.CLOSE);
  }
}

const nextImmediate = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }
    await sleep(5);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function configureRouterProcess(nodeId, transportOverrides = {}) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: nodeId},
    logging: {level: 'fatal'},
    transport: transportOverrides,
  });
  LoggingService.getInstance().initialize({level: 'fatal'});
}

function resetRouterProcess() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

function buildRaftHeartbeat(groupId, index) {
  return {
    protocol: 'raft-rs',
    groupId,
    from: '1',
    to: '2',
    message: {
      msgType: 8,
      from: '1',
      to: '2',
      term: '1',
      logTerm: '1',
      index: String(index),
      commit: '1',
      entries: [],
    },
  };
}

function buildServiceResponse(messageId, payloadText = 'ok') {
  return {
    type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
    messageId,
    sourceAddress: 'peer/router',
    result: {payload: payloadText},
  };
}

function attachPeerRecord(router, peerNodeId, ws, overrides = {}) {
  const record = {
    connectionId: `conn-${peerNodeId}-1`,
    nodeId: peerNodeId,
    address: `ws://${HOST}:49999`,
    configuredAddress: `ws://${HOST}:49999`,
    observedAddress: null,
    state: ConnectionState.CONNECTED,
    ws,
    isIncoming: false,
    isSelfConnection: false,
    bootIncarnation: TEST_BOOT_INCARNATION,
    reconnectAttempts: 0,
    reconnectTimeout: null,
    reconnectDueAt: null,
    pingInterval: null,
    missedPings: 0,
    ackTimeoutStreak: 0,
    lastAckAt: null,
    lastAckTimeoutAt: null,
    ...overrides,
  };
  router.nodeConnections.set(peerNodeId, record);
  return record;
}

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

test('per-socket queue count, byte caps, and write failures bound memory and reset cleanly with zero leaks',
  async () => {
    const clock = new VirtualTimeSource({startMs: 1000});
    const resets = [];
    const writer = new ServiceResponseWriter({
      highWaterBytes: 256,
      maxSocketBufferedBytes: 2048,
      maxFrameBytes: 2048,
      maxQueuedResponses: 3,
      maxQueuedBytes: 400,
      maxTotalQueuedBytes: 4096,
      maxErrorTextChars: 64,
      pollMs: 25,
      timeSource: clock,
      onSocketReset: (ws, reason, details) => resets.push({ws, reason, details}),
    });
    const wsCount = new MockBufferedSocket(256);
    const wsBytes = new MockBufferedSocket(256);
    const wsWriteFail = new MockBufferedSocket(0, {
      onSend: () => {
        throw new Error('e'.repeat(300));
      },
    });
    try {
      // 1. Queue length cap with pre-serialization fast-fail.
      writer.enqueue(wsCount, buildServiceResponse('c1', 'a'));
      writer.enqueue(wsCount, buildServiceResponse('c2', 'b'));
      writer.enqueue(wsCount, buildServiceResponse('c3', 'c'));
      assert.equal(writer.getQueueDepth(wsCount), 3);
      assert.equal(wsCount.listenerCount(TRANSPORT_EVENT.CLOSE), 1);
      assert.equal(clock.pendingTimerCount(), 1);

      let serializedFourth = false;
      const lazyPayload = Object.defineProperty({}, 'data', {
        enumerable: true,
        get() {
          serializedFourth = true;
          return 'never-reached';
        },
      });
      writer.enqueue(wsCount, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'c4',
        result: lazyPayload,
      });
      assert.equal(serializedFourth, false, 'full queue fast-fails before JSON.stringify');
      assert.equal(resets.length, 1);
      assert.equal(resets[0].ws, wsCount);
      assert.equal(resets[0].reason, SERVICE_RESPONSE_WRITER_RESET_REASON.QUEUE_LENGTH_EXCEEDED);
      assert.equal(writer.getQueueDepth(wsCount), 0);
      assert.equal(wsCount.listenerCount(TRANSPORT_EVENT.CLOSE), 0);
      assert.equal(clock.pendingTimerCount(), 0);
      assert.equal(writer.getStats().totalQueuedBytes, 0);
      assert.equal(writer.getStats().activeSockets, 0);

      // 2. Per-socket byte cap resets socket and releases all queued bytes/timers/listeners.
      const msg1 = buildServiceResponse('b1', 'x'.repeat(160));
      const msg2 = buildServiceResponse('b2', 'y'.repeat(160));
      writer.enqueue(wsBytes, msg1);
      const expectedBytes1 = Buffer.byteLength(JSON.stringify(msg1), 'utf8');
      assert.equal(writer.getStats().totalQueuedBytes, expectedBytes1);
      writer.enqueue(wsBytes, msg2);
      assert.equal(resets.length, 2);
      assert.equal(resets[1].ws, wsBytes);
      assert.equal(resets[1].reason, SERVICE_RESPONSE_WRITER_RESET_REASON.QUEUE_BYTES_EXCEEDED);
      assert.equal(writer.getStats().totalQueuedBytes, 0);
      assert.equal(writer.getStats().activeSockets, 0);
      assert.equal(wsBytes.listenerCount(TRANSPORT_EVENT.CLOSE), 0);
      assert.equal(clock.pendingTimerCount(), 0);

      // 3. Immediate write failure triggers failAndResetSocket (not silent clear) with capped error.
      writer.enqueue(wsWriteFail, buildServiceResponse('wf1', 'ok'));
      assert.equal(resets.length, 3);
      assert.equal(resets[2].ws, wsWriteFail);
      assert.equal(resets[2].reason, SERVICE_RESPONSE_WRITER_RESET_REASON.SOCKET_WRITE_FAILED);
      assert.equal(resets[2].details.error.length, 64);
      assert.equal(writer.getStats().socketResets, 3);
      assert.equal(wsWriteFail.listenerCount(TRANSPORT_EVENT.CLOSE), 0);

      // 4. Queued serialization error text is capped to maxErrorTextChars.
      const wsCap = new MockBufferedSocket(0);
      const hugeThrow = Object.defineProperty({}, 'boom', {
        enumerable: true,
        get() {
          throw new Error('z'.repeat(400));
        },
      });
      writer.enqueue(wsCap, buildServiceResponse('cap-1', 'ok'));
      writer.enqueue(wsCap, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
        messageId: 'cap-2',
        sourceAddress: 'peer/router',
        result: hugeThrow,
      });
      await nextImmediate();
      assert.equal(wsCap.sent[1].messageId, 'cap-2');
      assert.equal(wsCap.sent[1].error.length, 64);
    } finally {
      writer.clearAll();
    }
  });

test('cross-socket maxTotalQueuedBytes evicts heaviest stalled peer while preserving healthy peers',
  async () => {
    const clock = new VirtualTimeSource({startMs: 1000});
    const resets = [];
    const writer = new ServiceResponseWriter({
      highWaterBytes: 256,
      maxSocketBufferedBytes: 4096,
      maxFrameBytes: 2048,
      maxQueuedResponses: 16,
      maxQueuedBytes: 1500,
      maxTotalQueuedBytes: 1200,
      pollMs: 50,
      timeSource: clock,
      onSocketReset: (ws, reason, details) => resets.push({ws, reason, details}),
    });
    const wsHealthy = new MockBufferedSocket(0);
    const wsSlowHeavy = new MockBufferedSocket(256);
    const wsSlowLight = new MockBufferedSocket(256);
    const wsTieOld = new MockBufferedSocket(256);
    const wsTieNew = new MockBufferedSocket(256);
    try {
      // Healthy peer writes first frame immediately and queues a second frame (actively draining).
      writer.enqueue(wsHealthy, buildServiceResponse('h1', 'a'.repeat(50)));
      writer.enqueue(wsHealthy, buildServiceResponse('h2', 'b'.repeat(80)));
      // Two stalled slow peers fill most of the cross-socket budget.
      writer.enqueue(wsSlowHeavy, buildServiceResponse('sh1', 'x'.repeat(250)));
      writer.enqueue(wsSlowHeavy, buildServiceResponse('sh2', 'x'.repeat(250)));
      writer.enqueue(wsSlowLight, buildServiceResponse('sl1', 'y'.repeat(200)));

      // Healthy peer enqueues h3 pushing total > 1200 -> heaviest stalled peer is evicted.
      writer.enqueue(wsHealthy, buildServiceResponse('h3', 'c'.repeat(250)));
      assert.equal(resets.length, 1);
      assert.equal(resets[0].ws, wsSlowHeavy, 'heaviest stalled socket is evicted');
      assert.equal(
        resets[0].reason,
        SERVICE_RESPONSE_WRITER_RESET_REASON.TOTAL_QUEUED_BYTES_EXCEEDED,
      );
      assert.equal(writer.getQueueDepth(wsHealthy), 2, 'healthy peer kept h2 and h3 queued');
      assert.equal(writer.getQueueDepth(wsSlowLight), 1, 'lighter slow peer survived');

      // A stalled slow peer exceeding total budget must NEVER tear down the healthy peer.
      writer.enqueue(wsSlowLight, buildServiceResponse('sl2', 'y'.repeat(700)));
      assert.equal(resets.length, 2);
      assert.equal(resets[1].ws, wsSlowLight, 'stalled peer resets itself, never healthy peer');
      assert.equal(writer.getQueueDepth(wsHealthy), 2);

      // Healthy peer drains h2 and h3 cleanly.
      await nextImmediate();
      await nextImmediate();
      assert.deepEqual(wsHealthy.sent.map((frame) => frame.messageId), ['h1', 'h2', 'h3']);

      // Equal queuedBytes tie-breaks to the oldest stalledSinceMs socket.
      writer.enqueue(wsTieOld, buildServiceResponse('to1', 't'.repeat(350)));
      clock.advance(10);
      writer.enqueue(wsTieNew, buildServiceResponse('tn1', 't'.repeat(350)));
      const wsHealthy2 = new MockBufferedSocket(0);
      writer.enqueue(wsHealthy2, buildServiceResponse('h4', 'ok'));
      writer.enqueue(wsHealthy2, buildServiceResponse('h5', 'z'.repeat(400)));
      assert.equal(resets.length, 3);
      assert.equal(resets[2].ws, wsTieOld, 'oldest stalled socket evicted on byte tie');
      assert.equal(writer.getQueueDepth(wsTieNew), 1);
      assert.equal(writer.getQueueDepth(wsHealthy2), 1);
    } finally {
      writer.clearAll();
    }
  });

test('oversized single SERVICE_RESPONSE settles requester with small error frame and leaves Raft flowing',
  async () => {
    configureRouterProcess('ov-resp');
    const ports = createPortAllocator(import.meta.url);
    const respPort = ports.getPort();
    const reqPort = ports.getPort();
    const responder = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'ov-resp',
      wsHost: HOST,
      wsPort: respPort,
      consensusMaxPeerBufferedBytes: 8192,
      serviceResponseMaxSocketBufferedBytes: 6144,
      serviceResponseMaxFrameBytes: 1024,
      serviceResponseBufferHighWaterBytes: 512,
    });
    const requester = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'ov-req',
      wsHost: HOST,
      wsPort: reqPort,
    });
    try {
      await responder.initialize({startServer: true});
      await requester.initialize({startServer: true});
      const raftReceived = [];
      requester.register('ov-req/partition/g1-r2', (envelope) => {
        raftReceived.push(envelope.payload);
        return null;
      });
      responder.register('ov-resp/service/oversized', () => ({
        blob: 'B'.repeat(4096),
      }));
      await requester.connectToNode('ov-resp', `ws://${HOST}:${respPort}`);
      await waitUntil(
        () => responder.nodeConnections.get('ov-req')?.state === ConnectionState.CONNECTED,
        'responder adopted requester connection',
      );

      const responderWs = responder.nodeConnections.get('ov-req').ws;
      let maxWrittenBytes = 0;
      const origSend = responderWs.send.bind(responderWs);
      responderWs.send = (data, ...rest) => {
        maxWrittenBytes = Math.max(maxWrittenBytes, Buffer.byteLength(String(data), 'utf8'));
        return origSend(data, ...rest);
      };

      const delivery = await requester.deliver('ov-resp/service/oversized', {type: 'GET_BIG'});
      const facts = deliveryTransportOf(delivery);
      assert.equal(facts.deliveryState, TRANSPORT_DELIVERY_OUTCOME_STATE.FAILED);
      assert.equal(facts.reasonCode, TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.HANDLER_FAILED);
      assert.match(delivery.transport.error, /exceeds max limit 1024 bytes/u);
      assert.ok(maxWrittenBytes <= 512, `oversized raw payload never written (max=${maxWrittenBytes})`);
      assert.ok(responderWs.bufferedAmount < TRANSPORT_DEFAULT.CONSENSUS_MAX_PEER_BUFFERED_BYTES);

      const writerStats = responder.getStats().serviceResponseWriter;
      assert.equal(writerStats.oversizedFrames, 1);
      assert.equal(writerStats.socketResets, 0);
      assert.equal(responder.nodeConnections.get('ov-req').state, ConnectionState.CONNECTED);

      // Raft heartbeat flows unimpeded over the exact same socket.
      const raftOutcome = await responder.deliver(
        'ov-req/partition/g1-r2',
        buildRaftHeartbeat('g1', 1),
      );
      assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(raftOutcome)), true);
      await waitUntil(() => raftReceived.length === 1, 'raft heartbeat delivered after oversized refusal');
      assert.deepEqual(responder.getStats().consensusDelivery.sendRefusals, {});
    } finally {
      await requester.shutdown();
      await responder.shutdown();
      resetRouterProcess();
    }
  });

test('pre-write headroom gate holds valid frame below consensus peer limit until drain without PEER_BUFFER_EXCEEDED',
  async () => {
    configureRouterProcess('hw-router');
    const clock = new VirtualTimeSource({startMs: 5000});
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'hw-router',
      timeSource: clock,
      consensusMaxPeerBufferedBytes: 8192,
      serviceResponseMaxSocketBufferedBytes: 6144,
      serviceResponseBufferHighWaterBytes: 4096,
      serviceResponseMaxFrameBytes: 4096,
      serviceResponseBackpressurePollMs: 10,
    });
    try {
      const ws = new MockBufferedSocket(3072, {
        onSend: (raw, sock) => {
          sock.bufferedAmount += Buffer.byteLength(raw, 'utf8');
        },
      });
      attachPeerRecord(router, 'peer-hw', ws);

      // Frame is valid (<= 4096 maxFrameBytes) and ws.bufferedAmount (3072) < highWater (4096),
      // yet 3072 + ~3600 > 6144 maxSocketBufferedBytes, so it must be held until drain.
      const largeValid = buildServiceResponse('valid-large', 'v'.repeat(3500));
      router.sendRaw(ws, largeValid);
      assert.equal(ws.sent.length, 0, 'held while buffered + frameBytes > maxSocketBufferedBytes');
      assert.equal(router.serviceResponseWriter.getQueueDepth(ws), 1);
      assert.equal(ws.bufferedAmount, 3072);

      // Dedicated Raft headroom remains available below 8192: zero PEER_BUFFER_EXCEEDED.
      const raftBeforeDrain = await router.deliver(
        'peer-hw/partition/g1-r2',
        buildRaftHeartbeat('g1', 1),
      );
      assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(raftBeforeDrain)), true);
      assert.equal(
        router.getStats().consensusDelivery.sendRefusals[
          CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED
        ] ?? 0,
        0,
      );

      // Drain socket buffer so 2000 + ~3600 <= 6144 -> response flushes on next virtual poll.
      ws.bufferedAmount = 2000;
      clock.advance(10);
      assert.equal(
        ws.sent.some((frame) => frame.messageId === 'valid-large'),
        true,
        'valid frame flushed once buffered + frameBytes fit inside maxSocketBufferedBytes',
      );
      assert.ok(ws.bufferedAmount <= 6144, `socket stayed below 6144 (actual=${ws.bufferedAmount})`);

      // Subsequent Raft frame still fits within the 2048-byte reserved Raft headroom.
      const raftAfterFlush = await router.deliver(
        'peer-hw/partition/g1-r2',
        buildRaftHeartbeat('g1', 2),
      );
      assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(raftAfterFlush)), true);
      assert.equal(
        router.getStats().consensusDelivery.sendRefusals[
          CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED
        ] ?? 0,
        0,
      );
    } finally {
      await router.shutdown();
      resetRouterProcess();
    }
  });

test('stall watchdog resets stuck outbound and adopted inbound peers despite inbound traffic, spares progressing peers and self',
  async () => {
    configureRouterProcess('stall-node', {reconnectIntervalMs: 5000});
    const clock = new VirtualTimeSource({startMs: 10000});
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'stall-node',
      timeSource: clock,
      serviceResponseBufferHighWaterBytes: 256,
      serviceResponseMaxStallMs: 500,
      serviceResponseBackpressurePollMs: 50,
    });
    const progressResets = [];
    const progressWriter = new ServiceResponseWriter({
      highWaterBytes: 256,
      maxStallMs: 500,
      pollMs: 50,
      timeSource: clock,
      onSocketReset: (ws, reason) => progressResets.push({ws, reason}),
    });
    try {
      const wsOut = new MockBufferedSocket(256);
      const wsIn = new MockBufferedSocket(256);
      const wsSelf = new MockBufferedSocket(256);
      const connOut = attachPeerRecord(router, 'peer-out', wsOut, {isIncoming: false});
      const connIn = attachPeerRecord(router, 'peer-in', wsIn, {isIncoming: true});
      const connSelf = attachPeerRecord(router, 'stall-node', wsSelf, {isSelfConnection: true});
      let selfDisconnectEmitted = false;
      router.on(TRANSPORT_EVENT.SELF_DISCONNECT, () => {
        selfDisconnectEmitted = true;
      });

      router.sendRaw(wsOut, buildServiceResponse('out-1', 'x'.repeat(32)));
      router.sendRaw(wsIn, buildServiceResponse('in-1', 'x'.repeat(32)));
      router.sendRaw(wsSelf, buildServiceResponse('self-1', 'x'.repeat(32)));

      // Fresh inbound traffic must NOT suppress the outbound stall watchdog.
      for (let step = 0; step < 4; step += 1) {
        clock.advance(100);
        router.recordNodeInboundActivity('peer-out');
        router.recordNodeInboundActivity('peer-in');
      }
      assert.equal(wsOut.terminated, false, 'not reset before maxStallMs');
      assert.equal(wsIn.terminated, false, 'not reset before maxStallMs');

      clock.advance(100);
      assert.equal(wsOut.terminated, true, 'stuck outbound peer reset at maxStallMs');
      assert.equal(wsIn.terminated, true, 'stuck adopted inbound peer reset at maxStallMs');
      assert.equal(connOut.state, ConnectionState.RECONNECTING);
      assert.equal(connIn.state, ConnectionState.RECONNECTING);
      assert.equal(connIn.isIncoming, false, 'adopted peer transitioned to outbound reconnect owner');
      assert.equal(selfDisconnectEmitted, false, 'self-connection reset never triggers SELF_DISCONNECT');
      assert.equal(wsSelf.terminated, false, 'self-connection socket is not terminated');
      assert.equal(connSelf.state, ConnectionState.CONNECTED);
      assert.equal(router.getStats().serviceResponseWriter.totalQueuedBytes, 0);
      assert.equal(router.getStats().serviceResponseWriter.activeSockets, 0);

      // Slow-but-progressing peer writing 1 frame every 400ms (< 500ms maxStallMs) is never reset.
      const wsProgress = new MockBufferedSocket(256, {
        onSend: (_raw, sock) => {
          sock.bufferedAmount = 256;
        },
      });
      for (let i = 1; i <= 4; i += 1) {
        progressWriter.enqueue(wsProgress, buildServiceResponse(`prog-${i}`, 'ok'));
      }
      for (let i = 0; i < 4; i += 1) {
        clock.advance(350);
        wsProgress.bufferedAmount = 0;
        clock.advance(50);
      }
      assert.equal(progressResets.length, 0, 'slow-but-progressing peer is never reset');
      assert.deepEqual(
        wsProgress.sent.map((frame) => frame.messageId),
        ['prog-1', 'prog-2', 'prog-3', 'prog-4'],
      );
    } finally {
      progressWriter.clearAll();
      await router.shutdown();
      resetRouterProcess();
    }
  });

test('end-to-end slow peer resets stalled socket, settles W-ENV-2, preserves RECONNECTING, reconnects, and keeps Raft healthy',
  async () => {
    configureRouterProcess('e2e-resp', {reconnectIntervalMs: 120});
    const ports = createPortAllocator(import.meta.url);
    const respPort = ports.getPort();
    const slowPort = ports.getPort();
    const healthyPort = ports.getPort();
    const responder = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'e2e-resp',
      wsHost: HOST,
      wsPort: respPort,
      serviceResponseBufferHighWaterBytes: 128,
      serviceResponseMaxStallMs: 80,
      serviceResponseBackpressurePollMs: 10,
    });
    const slowPeer = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'e2e-slow',
      wsHost: HOST,
      wsPort: slowPort,
    });
    const healthyPeer = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'e2e-healthy',
      wsHost: HOST,
      wsPort: healthyPort,
    });
    try {
      await responder.initialize({startServer: true});
      await slowPeer.initialize({startServer: true});
      await healthyPeer.initialize({startServer: true});

      const healthyRaft = [];
      const slowRaft = [];
      healthyPeer.register('e2e-healthy/partition/g1-r2', (env) => {
        healthyRaft.push(env.payload);
        return null;
      });
      slowPeer.register('e2e-slow/partition/g1-r3', (env) => {
        slowRaft.push(env.payload);
        return null;
      });
      responder.register('e2e-resp/service/work', () => ({ok: true, body: 'r'.repeat(256)}));

      await slowPeer.connectToNode('e2e-resp', `ws://${HOST}:${respPort}`);
      await healthyPeer.connectToNode('e2e-resp', `ws://${HOST}:${respPort}`);
      await waitUntil(
        () => responder.nodeConnections.get('e2e-slow')?.state === ConnectionState.CONNECTED &&
          responder.nodeConnections.get('e2e-healthy')?.state === ConnectionState.CONNECTED,
        'responder adopted both peer connections',
      );

      const responderSlowConn = responder.nodeConnections.get('e2e-slow');
      const stalledWs = responderSlowConn.ws;
      assert.equal(responderSlowConn.isIncoming, true, 'responder holds adopted inbound record');

      // Capture connection.state immediately after the async ws close listener runs.
      let stateAfterAsyncClose = null;
      stalledWs.once(TRANSPORT_EVENT.CLOSE, () => {
        stateAfterAsyncClose = responder.nodeConnections.get('e2e-slow')?.state ?? null;
      });
      Object.defineProperty(stalledWs, 'bufferedAmount', {
        configurable: true,
        get: () => 4096,
      });

      const stalledDelivery = slowPeer.deliver('e2e-resp/service/work', {type: 'SLOW_REQ'});
      const healthyRaftDuringStall = await responder.deliver(
        'e2e-healthy/partition/g1-r2',
        buildRaftHeartbeat('g1', 1),
      );
      assert.equal(
        isDeliveredTransportDeliveryOutcome(deliveryTransportOf(healthyRaftDuringStall)),
        true,
        'healthy peer Raft delivery stays unimpeded during slow-peer stall',
      );

      // Slow peer settles ACKed pendingResponse immediately upon responder reset (W-ENV-2).
      const stalledOutcome = await stalledDelivery;
      const stalledFacts = deliveryTransportOf(stalledOutcome);
      assert.equal(stalledFacts.deliveryState, TRANSPORT_DELIVERY_OUTCOME_STATE.DEFERRED);
      assert.equal(
        stalledFacts.reasonCode,
        TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.CONNECTION_CLOSED,
      );
      assert.equal(stalledFacts.errorCode, ROUTER_CONNECTION_CLOSED_ERROR_CODE);
      assert.equal(slowPeer.pendingResponses.size, 0);

      await waitUntil(() => stateAfterAsyncClose !== null, 'async close event fired on responder');
      assert.equal(
        stateAfterAsyncClose,
        ConnectionState.RECONNECTING,
        'duplicate close event must not clobber RECONNECTING back to DISCONNECTED',
      );
      assert.equal(responder.getStats().serviceResponseWriter.socketResets, 1);

      // Wait for automatic reconnect and bidirectional IDENTIFY on the winning socket pair.
      await waitUntil(
        () => responder.nodeConnections.get('e2e-slow')?.state === ConnectionState.CONNECTED &&
          responder.nodeConnections.get('e2e-slow')?.ws !== stalledWs &&
          responder.getCurrentPrimaryConnectionBootIncarnation('e2e-slow') !== null &&
          slowPeer.getCurrentPrimaryConnectionBootIncarnation('e2e-resp') !== null,
        'reconnected and bidirectionally identified with fresh socket',
      );

      const recoveredService = await slowPeer.deliver('e2e-resp/service/work', {type: 'AFTER_RESET'});
      assert.equal(
        isDeliveredTransportDeliveryOutcome(deliveryTransportOf(recoveredService)),
        true,
        'service responses succeed on replaced connection',
      );
      assert.equal(recoveredService.answer.ok, true);

      const healthyRaftAfter = await responder.deliver(
        'e2e-healthy/partition/g1-r2',
        buildRaftHeartbeat('g1', 2),
      );
      const slowRaftAfter = await responder.deliver(
        'e2e-slow/partition/g1-r3',
        buildRaftHeartbeat('g1', 3),
      );
      assert.equal(
        isDeliveredTransportDeliveryOutcome(deliveryTransportOf(healthyRaftAfter)),
        true,
      );
      assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(slowRaftAfter)), true);
      await waitUntil(
        () => healthyRaft.length === 2 && slowRaft.length === 1,
        'Raft envelopes received on healthy peer and reconnected slow peer',
      );
    } finally {
      await slowPeer.shutdown();
      await healthyPeer.shutdown();
      await responder.shutdown();
      resetRouterProcess();
    }
  });

test('retireConnection and handleConnectionClose clear writer immediately and late handlers skip retired sockets',
  async () => {
    configureRouterProcess('retire-node', {reconnectIntervalMs: 5000});
    const clock = new VirtualTimeSource({startMs: 2000});
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'retire-node',
      timeSource: clock,
      serviceResponseBufferHighWaterBytes: 256,
    });
    router.initialized = true;
    try {
      // 1. retireConnection clears writer state, bytes, timers, and close listener immediately.
      const ws1 = new MockBufferedSocket(256);
      const conn1 = attachPeerRecord(router, 'peer-1', ws1);
      router.sendRaw(ws1, buildServiceResponse('r1', 'payload'));
      router.sendRaw(ws1, buildServiceResponse('r2', 'payload'));
      assert.equal(router.serviceResponseWriter.getQueueDepth(ws1), 2);
      assert.equal(ws1.listenerCount(TRANSPORT_EVENT.CLOSE), 1);

      router.retireConnection(conn1);
      assert.equal(router.serviceResponseWriter.getQueueDepth(ws1), 0);
      assert.equal(router.getStats().serviceResponseWriter.totalQueuedBytes, 0);
      assert.equal(router.getStats().serviceResponseWriter.activeSockets, 0);
      assert.equal(ws1.listenerCount(TRANSPORT_EVENT.CLOSE), 0);
      assert.equal(clock.pendingTimerCount(), 0);

      // 2. handleConnectionClose clears writer immediately and ignores duplicate close with stale ws.
      const ws2 = new MockBufferedSocket(256);
      const conn2 = attachPeerRecord(router, 'peer-2', ws2);
      router.sendRaw(ws2, buildServiceResponse('c1', 'payload'));
      assert.equal(router.serviceResponseWriter.getQueueDepth(ws2), 1);

      router.handleConnectionClose('peer-2', conn2.connectionId);
      assert.equal(router.serviceResponseWriter.getQueueDepth(ws2), 0);
      assert.equal(router.getStats().serviceResponseWriter.totalQueuedBytes, 0);
      assert.equal(ws2.listenerCount(TRANSPORT_EVENT.CLOSE), 0);
      assert.equal(conn2.state, ConnectionState.RECONNECTING);
      assert.equal(conn2.reconnectAttempts, 1);

      // Duplicate async ws close for the already-cleared socket must not clobber RECONNECTING.
      router.handleConnectionClose('peer-2', conn2.connectionId, ws2);
      assert.equal(conn2.state, ConnectionState.RECONNECTING);
      assert.equal(conn2.reconnectAttempts, 1);

      // 3. Late handler resolve/reject with delivery.isCurrent() === false never re-enqueues.
      const ws3 = new MockBufferedSocket(256);
      const conn3 = attachPeerRecord(router, 'peer-3', ws3);
      let resolveLate;
      let rejectLate;
      router.register('retire-node/service/late-ok', () => new Promise((resolve) => {
        resolveLate = resolve;
      }));
      router.register('retire-node/service/late-err', () => new Promise((_resolve, reject) => {
        rejectLate = reject;
      }));
      const deliveryOk = router.connectionAuthorityOwner.captureIncomingDelivery('peer-3', ws3);
      const deliveryErr = router.connectionAuthorityOwner.captureIncomingDelivery('peer-3', ws3);
      assert.equal(deliveryOk.isCurrent(), true);
      assert.equal(deliveryErr.isCurrent(), true);

      router.handleServiceMessage(ws3, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_MESSAGE,
        messageId: 'late-ok-1',
        sourceAddress: 'peer-3/router',
        sourceNodeId: 'peer-3',
        targetAddress: 'retire-node/service/late-ok',
        payload: {},
      }, deliveryOk);
      router.handleServiceMessage(ws3, {
        type: ROUTER_MESSAGE_TYPE.SERVICE_MESSAGE,
        messageId: 'late-err-1',
        sourceAddress: 'peer-3/router',
        sourceNodeId: 'peer-3',
        targetAddress: 'retire-node/service/late-err',
        payload: {},
      }, deliveryErr);
      // Let Promise.resolve().then(() => handler(...)) start both handlers while current.
      await Promise.resolve();
      assert.equal(typeof resolveLate, 'function');
      assert.equal(typeof rejectLate, 'function');

      router.retireConnection(conn3);
      assert.equal(deliveryOk.isCurrent(), false);
      assert.equal(deliveryErr.isCurrent(), false);

      resolveLate({answer: 'stale'});
      rejectLate(new Error('stale boom'));
      await sleep(10);

      const serviceResponses = ws3.sent.filter(
        (frame) => frame.type === ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE,
      );
      assert.equal(serviceResponses.length, 0, 'late completions never write to retired socket');
      assert.equal(router.serviceResponseWriter.getQueueDepth(ws3), 0);
      assert.equal(router.getStats().serviceResponseWriter.activeSockets, 0);
    } finally {
      await router.shutdown();
      resetRouterProcess();
    }
  });
