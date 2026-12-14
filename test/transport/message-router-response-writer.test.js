import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import WebSocket from 'ws';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CONSENSUS_SEND_REFUSAL,
  OUTBOUND_DELIVERY_PRIORITY,
  ROUTER_MESSAGE_TYPE,
  SERVICE_RESPONSE_WRITER_RESET_REASON,
  TRANSPORT_DEFAULT,
  TRANSPORT_EVENT,
} from '../../src/constants/transport.js';
import {PARTICIPANT_RELEASE_PRIORITY} from
  '../../src/partition/partition-participant-transaction-cutover-constants.js';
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
import {
  ROUTER_CONNECTION_CLOSED_ERROR_CODE,
  ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE,
} from '../../src/transport/transport-error-codes.js';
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

      // Queued responses that fit within the turn batch budget drain together
      // in one event-loop turn while bufferedAmount === 0.
      await nextImmediate();
      assert.equal(ws.sent.length, 5);
      assert.deepEqual(ws.sent.slice(3).map((frame) => frame.messageId), ['r2', 'r3']);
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
      assert.equal(ws.sent.length, 3);
      assert.equal(ws.sent[1].messageId, 'bad-2');
      assert.equal(ws.sent[1].type, ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE);
      assert.equal(typeof ws.sent[1].error, 'string');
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
      assert.equal(facts.errorCode, ROUTER_RESPONSE_FRAME_OVERSIZED_ERROR_CODE);
      assert.equal(facts.reasonCode,
        TRANSPORT_DELIVERY_OUTCOME_REASON_CODE.RESPONSE_FRAME_OVERSIZED);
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

test('B-2: 9 slow peers with 3.9 MiB responses stay below 24 MiB total cap, never starve 10th peer Raft, and reset on stall',
  async () => {
    configureRouterProcess('b2-router', {reconnectIntervalMs: 60000});
    const clock = new VirtualTimeSource({startMs: 1000});
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'b2-router',
      timeSource: clock,
      serviceResponseBackpressurePollMs: 100,
    });
    try {
      const slowSockets = [];
      const payload39Mib = 'X'.repeat(3900 * 1024);
      for (let i = 1; i <= 9; i += 1) {
        const ws = new MockBufferedSocket(0, {
          onSend: (raw, sock) => {
            sock.bufferedAmount += Buffer.byteLength(raw, 'utf8') +
              TRANSPORT_DEFAULT.WS_MAX_FRAME_HEADER_BYTES;
          },
        });
        attachPeerRecord(router, `slow-${i}`, ws);
        slowSockets.push(ws);
      }
      const wsHealthy = new MockBufferedSocket(0);
      attachPeerRecord(router, 'healthy-10', wsHealthy);

      for (let i = 0; i < slowSockets.length; i += 1) {
        router.sendRaw(slowSockets[i], buildServiceResponse(`big-${i + 1}`, payload39Mib));
      }

      const totalBufferedNow = slowSockets.reduce((sum, s) => sum + s.bufferedAmount, 0);
      assert.ok(
        totalBufferedNow <= TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_TOTAL_SOCKET_BUFFERED_BYTES,
        `total buffered (${totalBufferedNow}) stays <= 24 MiB cap`,
      );
      assert.ok(
        slowSockets.some((s) => router.serviceResponseWriter.getQueueDepth(s) > 0),
        'excess 3.9 MiB responses beyond 24 MiB cap are held in queue',
      );
      assert.ok(clock.pendingTimerCount() > 0, 'stuck >1 MiB writers stay monitored, never go idle');

      // Healthy 10th peer sends Raft heartbeats with >= 8 MiB dedicated headroom: zero TOTAL_BUFFER_EXCEEDED.
      const raftBeforeReset = await router.deliver(
        'healthy-10/partition/g1-r2',
        buildRaftHeartbeat('g1', 1),
      );
      assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(raftBeforeReset)), true);
      assert.equal(
        router.getStats().consensusDelivery.sendRefusals[
          CONSENSUS_SEND_REFUSAL.TOTAL_BUFFER_EXCEEDED
        ] ?? 0,
        0,
      );

      // Advance past maxStallMs: first wave of stuck peers resets, freeing total headroom.
      clock.advance(TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_STALL_MS);
      const firstWaveResets = slowSockets.filter((s) => s.terminated).length;
      assert.ok(firstWaveResets >= 6, `first wave stuck peers reset (count=${firstWaveResets})`);

      // Advance one more stall window so remaining stuck peers also reset cleanly.
      clock.advance(TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_STALL_MS);
      assert.equal(
        slowSockets.every((s) => s.terminated),
        true,
        'all 9 permanently stuck slow peers deterministically reset',
      );
      assert.equal(wsHealthy.terminated, false, 'healthy 10th peer is never reset');
      assert.equal(router.getStats().serviceResponseWriter.totalQueuedBytes, 0);
      assert.equal(router.getStats().serviceResponseWriter.activeSockets, 0);

      const raftAfterReset = await router.deliver(
        'healthy-10/partition/g1-r2',
        buildRaftHeartbeat('g1', 2),
      );
      assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(raftAfterReset)), true);
      assert.equal(
        router.getStats().consensusDelivery.sendRefusals[
          CONSENSUS_SEND_REFUSAL.TOTAL_BUFFER_EXCEEDED
        ] ?? 0,
        0,
      );
    } finally {
      await router.shutdown();
      resetRouterProcess();
    }
  });

test('B-2b: healthy peer blocked solely by sub-highWater buffered slow peers reclaims total headroom without self-reset',
  async () => {
    configureRouterProcess('b2b-router', {reconnectIntervalMs: 60000});
    const clock = new VirtualTimeSource({startMs: 2000});
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'b2b-router',
      timeSource: clock,
      consensusMaxPeerBufferedBytes: 4096,
      consensusMaxTotalBufferedBytes: 4096,
      serviceResponseBufferHighWaterBytes: 1024,
      serviceResponseMaxSocketBufferedBytes: 2048,
      serviceResponseMaxTotalSocketBufferedBytes: 2048,
      serviceResponseMaxFrameBytes: 1024,
      serviceResponseMaxStallMs: 300,
      serviceResponseBackpressurePollMs: 50,
    });
    try {
      // Three slow peers sit below highWater (700B each = 2100B > 2048B total cap).
      const wsSlow1 = new MockBufferedSocket(800);
      const wsSlow2 = new MockBufferedSocket(700);
      const wsSlow3 = new MockBufferedSocket(600);
      const wsHealthy = new MockBufferedSocket(0);
      attachPeerRecord(router, 'sub-slow-1', wsSlow1);
      attachPeerRecord(router, 'sub-slow-2', wsSlow2);
      attachPeerRecord(router, 'sub-slow-3', wsSlow3);
      attachPeerRecord(router, 'sub-healthy', wsHealthy);

      router.sendRaw(wsHealthy, buildServiceResponse('h-small', 'ok'));
      assert.equal(wsHealthy.sent.length, 0, 'held while total socket buffered exceeds cap');

      clock.advance(300);
      await nextImmediate();

      assert.equal(wsSlow1.terminated, true, 'heaviest buffered slow peer evicted to reclaim headroom');
      assert.equal(wsHealthy.terminated, false, 'healthy peer is never reset');
      assert.equal(wsHealthy.sent.length, 1, 'healthy peer flushes immediately after reclamation');
      assert.equal(wsHealthy.sent[0].messageId, 'h-small');

      // Post-write drain progress resets the stall clock until bufferedAmount drops < highWater.
      const wsDraining = new MockBufferedSocket(0, {
        onSend: (_raw, sock) => {
          sock.bufferedAmount = 1500;
        },
      });
      attachPeerRecord(router, 'sub-draining', wsDraining);
      router.sendRaw(wsDraining, buildServiceResponse('drain-1', 'ok'));
      clock.advance(200);
      wsDraining.bufferedAmount = 1300;
      clock.advance(200);
      wsDraining.bufferedAmount = 1100;
      clock.advance(200);
      wsDraining.bufferedAmount = 500;
      clock.advance(50);
      assert.equal(wsDraining.terminated, false, 'actively draining >highWater socket is never reset');
    } finally {
      await router.shutdown();
      resetRouterProcess();
    }
  });

test('B-3: rejectBeforeSend duplicate-close path keeps RECONNECTING, emits close once, and preserves reconnect timer',
  async () => {
    configureRouterProcess('b3-router', {reconnectIntervalMs: 5000});
    const clock = new VirtualTimeSource({startMs: 3000});
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'b3-router',
      timeSource: clock,
    });
    router.initialized = true;
    try {
      const ws = new MockBufferedSocket(0);
      ws.readyState = WebSocket.CLOSED;
      const conn = attachPeerRecord(router, 'peer-b3', ws, {isIncoming: false});
      // Wire the real close listener just like establishConnection does.
      ws.on(TRANSPORT_EVENT.CLOSE, () => {
        router.handleConnectionClose(conn.nodeId, conn.connectionId, ws);
      });
      let closeEvents = 0;
      router.on(TRANSPORT_EVENT.CONNECTION_CLOSED, () => {
        closeEvents += 1;
      });

      // Two concurrent pre-send calls hit rejectBeforeSend on the same closed socket.
      await assert.rejects(
        () => router.sendMessage(
          conn, 'peer-b3/service/op', 'b3-m1', {type: 'OP'}, 'peer-b3', 'b3-c1', 1000,
        ),
        (err) => err?.code === ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      );
      await assert.rejects(
        () => router.sendMessage(
          conn, 'peer-b3/service/op', 'b3-m2', {type: 'OP'}, 'peer-b3', 'b3-c2', 1000,
        ),
        (err) => err?.code === ROUTER_CONNECTION_CLOSED_ERROR_CODE,
      );

      assert.equal(closeEvents, 1, 'CONNECTION_CLOSED emitted exactly once');
      assert.equal(conn.state, ConnectionState.RECONNECTING, 'state stays RECONNECTING');
      assert.equal(Boolean(conn.reconnectTimeout), true, 'reconnect timer remains armed');
      assert.equal(
        router.resolveReconnectDisposition(conn).state,
        ConnectionState.RECONNECTING,
        'PENDING reconnect disposition never clobbers state to null/DISCONNECTED',
      );
    } finally {
      await router.shutdown();
      resetRouterProcess();
    }
  });

test('NB-1/NB-2/NB-3: throwing victim terminate is isolated, 14B WS header counted, fractional bounds rejected',
  async () => {
    configureRouterProcess('nb-router', {reconnectIntervalMs: 5000});
    const clock = new VirtualTimeSource({startMs: 4000});
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'nb-router',
      timeSource: clock,
      serviceResponseBufferHighWaterBytes: 256,
      serviceResponseMaxSocketBufferedBytes: 2048,
      serviceResponseMaxTotalSocketBufferedBytes: 8192,
      serviceResponseMaxFrameBytes: 1024,
      serviceResponseMaxQueuedBytes: 1024,
      serviceResponseMaxTotalQueuedBytes: 600,
      serviceResponseMaxStallMs: 0.5,
      serviceResponseMaxQueuedResponses: 0.25,
    });
    try {
      // NB-3: fractional (0, 1) bounds must not floor to 0.
      assert.equal(
        router.serviceResponseWriter.maxStallMs,
        TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_STALL_MS,
      );
      assert.equal(
        router.serviceResponseWriter.maxQueuedResponses,
        TRANSPORT_DEFAULT.SERVICE_RESPONSE_MAX_QUEUED_RESPONSES,
      );

      // NB-1: victim socket whose terminate() throws during eviction never breaks healthy enqueue.
      const wsVictim = new MockBufferedSocket(256);
      wsVictim.terminate = () => {
        throw new Error('victim terminate boom');
      };
      const wsHealthy = new MockBufferedSocket(0);
      attachPeerRecord(router, 'nb-victim', wsVictim);
      attachPeerRecord(router, 'nb-healthy', wsHealthy);

      router.sendRaw(wsVictim, buildServiceResponse('v1', 'x'.repeat(350)));
      router.sendRaw(wsHealthy, buildServiceResponse('h1', 'ok'));
      assert.doesNotThrow(() => {
        router.sendRaw(wsHealthy, buildServiceResponse('h2', 'y'.repeat(250)));
      }, 'throwing victim terminate must never leak into healthy peer enqueue');
      await nextImmediate();
      assert.deepEqual(wsHealthy.sent.map((frame) => frame.messageId), ['h1', 'h2']);
      assert.equal(router.nodeConnections.get('nb-victim').state, ConnectionState.RECONNECTING);

      // NB-2: 14-byte WS header is accounted for in canWriteFrame headroom check.
      const msg = buildServiceResponse('hdr-check', 'a'.repeat(100));
      const payloadBytes = Buffer.byteLength(JSON.stringify(msg), 'utf8');
      const wsHdr = new MockBufferedSocket(0);
      const headerWriter = new ServiceResponseWriter({
        highWaterBytes: 1000,
        maxSocketBufferedBytes: payloadBytes + 100,
        maxTotalSocketBufferedBytes: 4096,
        maxFrameBytes: payloadBytes + 50,
        timeSource: clock,
      });
      try {
        // buffered + payloadBytes === maxSocketBufferedBytes, but +14 header exceeds cap.
        wsHdr.bufferedAmount = 100;
        assert.equal(headerWriter.canWriteFrame(wsHdr, payloadBytes), false);
        // Once buffered drains by 14 bytes, payload + 14 fits exactly.
        wsHdr.bufferedAmount = 100 - TRANSPORT_DEFAULT.WS_MAX_FRAME_HEADER_BYTES;
        assert.equal(headerWriter.canWriteFrame(wsHdr, payloadBytes), true);
      } finally {
        headerWriter.clearAll();
      }
    } finally {
      await router.shutdown();
      resetRouterProcess();
    }
  });

test('legitimate ~1.8 MiB SERVICE_RESPONSE (> 1 MiB highWater, <= 4 MiB maxFrame) delivers cleanly without Raft refusal',
  async () => {
    configureRouterProcess('large-resp');
    const ports = createPortAllocator(import.meta.url);
    const respPort = ports.getPort();
    const reqPort = ports.getPort();
    const responder = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'large-resp',
      wsHost: HOST,
      wsPort: respPort,
    });
    const requester = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'large-req',
      wsHost: HOST,
      wsPort: reqPort,
    });
    try {
      await responder.initialize({startServer: true});
      await requester.initialize({startServer: true});
      const raftReceived = [];
      requester.register('large-req/partition/g1-r2', (env) => {
        raftReceived.push(env.payload);
        return null;
      });
      const expectedChunk = 'A'.repeat(1800 * 1024);
      responder.register('large-resp/service/chunk', () => ({
        chunk: expectedChunk,
      }));
      await requester.connectToNode('large-resp', `ws://${HOST}:${respPort}`);
      await waitUntil(
        () => responder.getCurrentPrimaryConnectionBootIncarnation('large-req') !== null &&
          requester.getCurrentPrimaryConnectionBootIncarnation('large-resp') !== null,
        'both routers connected and bidirectionally identified',
      );

      const delivery = await requester.deliver('large-resp/service/chunk', {type: 'FETCH_CHUNK'});
      assert.equal(
        isDeliveredTransportDeliveryOutcome(deliveryTransportOf(delivery)),
        true,
        '~1.8 MiB legitimate response delivered cleanly under default bounds',
      );
      assert.equal(delivery.answer.chunk.length, expectedChunk.length);
      assert.equal(responder.getStats().serviceResponseWriter.oversizedFrames, 0);
      assert.equal(responder.getStats().serviceResponseWriter.socketResets, 0);

      const raftOutcome = await responder.deliver(
        'large-req/partition/g1-r2',
        buildRaftHeartbeat('g1', 1),
      );
      assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(raftOutcome)), true);
      await waitUntil(() => raftReceived.length === 1, 'Raft heartbeat received after 1.8 MiB reply');
      assert.equal(
        responder.getStats().consensusDelivery.sendRefusals[
          CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED
        ] ?? 0,
        0,
      );
    } finally {
      await requester.shutdown();
      await responder.shutdown();
      resetRouterProcess();
    }
  });

test('ServiceResponseWriter drains byte- and frame-bounded batches at bufferedAmount === 0', async () => {
  const writer = new ServiceResponseWriter({
    highWaterBytes: 1024, maxSocketBufferedBytes: 4096, maxTotalSocketBufferedBytes: 8192,
    maxDrainBatchBytes: 600, maxDrainBatchFrames: 4,
  });
  const ws = new MockBufferedSocket(0);
  try {
    for (let i = 1; i <= 8; i += 1) writer.enqueue(ws, buildServiceResponse(`b-${i}`, 'a'.repeat(30)));
    assert.equal(ws.sent.length, 1);
    assert.equal(writer.getQueueDepth(ws), 7);
    await nextImmediate();
    assert.equal(ws.sent.length, 5, 'drains maxDrainBatchFrames=4 in first turn');
    assert.equal(writer.getQueueDepth(ws), 3);
    await nextImmediate();
    assert.equal(ws.sent.length, 8);
    assert.equal(writer.getQueueDepth(ws), 0);

    // Byte cap bounds larger frames (~300B each, budget 600B => 1 frame/turn) at buffered=0.
    writer.enqueue(ws, buildServiceResponse('lg-0', 'ok'));
    for (let i = 1; i <= 3; i += 1) writer.enqueue(ws, buildServiceResponse(`lg-${i}`, 'x'.repeat(230)));
    await nextImmediate();
    assert.deepEqual(ws.sent.slice(8).map((f) => f.messageId), ['lg-0', 'lg-1']);
    await nextImmediate();
    await nextImmediate();
    assert.deepEqual(ws.sent.slice(8).map((f) => f.messageId), ['lg-0', 'lg-1', 'lg-2', 'lg-3']);
  } finally {
    writer.clearAll();
  }
});

test('ServiceResponseWriter enforces CRITICAL > READINESS > BACKGROUND 3-tier starvation-free fairness', async () => {
  const writer = new ServiceResponseWriter({
    highWaterBytes: 8192, maxDrainBatchBytes: 8192, maxDrainBatchFrames: 64,
    maxQueuedResponses: 64, priorityFairnessBurst: 3,
  });
  const ws = new MockBufferedSocket(0);
  const wsSustained = new MockBufferedSocket(0);
  const readOpt = {deliveryPriority: OUTBOUND_DELIVERY_PRIORITY.READINESS};
  const critOpt = {deliveryPriority: PARTICIPANT_RELEASE_PRIORITY};
  try {
    writer.enqueue(ws, buildServiceResponse('first-imm', 'ok'));
    writer.enqueue(ws, buildServiceResponse('bg-1', 'bulk'));
    writer.enqueue(ws, buildServiceResponse('bg-2', 'bulk'));
    writer.enqueue(ws, buildServiceResponse('readiness-1', 'ready'), readOpt);
    for (let i = 1; i <= 5; i += 1) writer.enqueue(ws, buildServiceResponse(`crit-${i}`, 'r'), critOpt);
    await nextImmediate();
    assert.deepEqual(ws.sent.map((f) => f.messageId), [
      'first-imm', 'crit-1', 'crit-2', 'crit-3', 'readiness-1', 'bg-1', 'crit-4', 'crit-5', 'bg-2',
    ], 'CRITICAL yields to READINESS ahead of BACKGROUND and neither starves');
    assert.equal(ws.sent.every((f) => !Object.hasOwn(f, 'deliveryPriority')), true);

    // Sustained 30 CRITICAL + 5 READINESS + 10 BACKGROUND: READINESS beats BACKGROUND, no starvation.
    writer.enqueue(wsSustained, buildServiceResponse('seed', 'ok'));
    for (let i = 1; i <= 10; i += 1) writer.enqueue(wsSustained, buildServiceResponse(`b-${i}`, 'b'));
    for (let i = 1; i <= 5; i += 1) writer.enqueue(wsSustained, buildServiceResponse(`r-${i}`, 'r'), readOpt);
    for (let i = 1; i <= 30; i += 1) writer.enqueue(wsSustained, buildServiceResponse(`c-${i}`, 'c'), critOpt);
    await nextImmediate();
    const ids = wsSustained.sent.slice(1).map((f) => f.messageId);
    assert.equal(ids.length, 45);
    for (let i = 1; i <= 5; i += 1) {
      assert.ok(ids.indexOf(`r-${i}`) < ids.indexOf(`b-${i}`), `r-${i} drains before b-${i}`);
    }
    assert.ok(ids.indexOf('r-5') < ids.indexOf('c-30'), 'all READINESS drained under CRITICAL load');
    assert.ok(ids.indexOf('b-5') < ids.indexOf('c-30'), 'BACKGROUND progressed under CRITICAL load');
  } finally {
    writer.clearAll();
  }
});

test('MessageRouter propagates inbound deliveryPriority so CRITICAL release replies jump queued bulk replies', async () => {
  configureRouterProcess('prio-resp');
  const ports = createPortAllocator(import.meta.url);
  const respPort = ports.getPort();
  const responder = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION, nodeId: 'prio-resp', wsHost: HOST, wsPort: respPort,
    serviceResponseBufferHighWaterBytes: 1024, serviceResponseMaxSocketBufferedBytes: 2048,
    serviceResponseMaxDrainBatchFrames: 16,
  });
  const requester = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION, nodeId: 'prio-req', wsHost: HOST, wsPort: ports.getPort(),
  });
  try {
    await responder.initialize({startServer: true});
    await requester.initialize({startServer: true});
    const releaseGates = [];
    responder.register('prio-resp/service/bulk', () => new Promise((resolve) => {
      releaseGates.push(() => resolve({kind: 'bulk'}));
    }));
    responder.register('prio-resp/service/replica-handler', () => ({kind: 'release'}));
    await requester.connectToNode('prio-resp', `ws://${HOST}:${respPort}`);
    await waitUntil(() => responder.getCurrentPrimaryConnectionBootIncarnation('prio-req') !== null, 'adopted');
    const responderWs = responder.nodeConnections.get('prio-req').ws;
    const sentResponseOrder = [];
    const origSend = responderWs.send.bind(responderWs);
    responderWs.send = (data, ...rest) => {
      const parsed = JSON.parse(String(data));
      if (parsed.type === ROUTER_MESSAGE_TYPE.SERVICE_RESPONSE) sentResponseOrder.push(parsed);
      return origSend(data, ...rest);
    };
    const bulkDeliveries = [1, 2, 3].map((i) =>
      requester.deliver('prio-resp/service/bulk', {messageId: `bulk-${i}`, kind: 'q'}));
    await waitUntil(() => releaseGates.length === 3, 'all 3 bulk requests arrived');
    Object.defineProperty(responderWs, 'bufferedAmount', {configurable: true, get: () => 2048});
    for (const release of releaseGates) release();
    await waitUntil(() => responder.serviceResponseWriter.getQueueDepth(responderWs) === 3, 'queued');
    const criticalDelivery = requester.deliver(
      'prio-resp/service/replica-handler',
      {messageId: 'crit-release-1', type: 'PARTICIPANT_RELEASE'},
      {deliveryPriority: PARTICIPANT_RELEASE_PRIORITY},
    );
    await waitUntil(() => responder.serviceResponseWriter.getQueueDepth(responderWs) === 4, 'crit queued');
    delete responderWs.bufferedAmount;
    const [critResult, ...bulkResults] = await Promise.all([criticalDelivery, ...bulkDeliveries]);
    assert.equal(critResult.answer.kind, 'release');
    assert.equal(bulkResults.every((item) => item.answer.kind === 'bulk'), true);
    assert.equal(sentResponseOrder[0].messageId, 'crit-release-1');
    assert.equal(Object.hasOwn(sentResponseOrder[0], 'deliveryPriority'), false);
  } finally {
    await Promise.all([requester.shutdown(), responder.shutdown()]);
    resetRouterProcess();
  }
});

test('ServiceResponseWriter spares healthy peers (incl. large frames) and unstalled active peers at t=0 while resetting slow peers',
  async () => {
    const clock = new VirtualTimeSource({startMs: 1000});
    const resets = [];
    const writer = new ServiceResponseWriter({
      highWaterBytes: 1024, maxSocketBufferedBytes: 4096, maxTotalSocketBufferedBytes: 8192,
      maxQueuedResponses: 4, maxQueuedBytes: 1024, maxTotalQueuedBytes: 1500,
      maxDrainBatchBytes: 1024, maxDrainBatchFrames: 4, timeSource: clock,
      onSocketReset: (ws, reason, details) => {
        resets.push({ws, reason, details});
        ws.terminate();
      },
    });
    const wsHealthyA = new MockBufferedSocket(0);
    const wsHealthyB = new MockBufferedSocket(0);
    const wsRealSlow = new MockBufferedSocket(0, {
      onSend: (raw, sock) => {
        sock.bufferedAmount += Buffer.byteLength(raw, 'utf8');
      },
    });
    const activeResets = [];
    const activeA = new MockBufferedSocket(0, {
      onSend: (_raw, sock) => {
        sock.bufferedAmount = 700;
      },
    });
    const activeB = new MockBufferedSocket(700);
    const wsThird = new MockBufferedSocket(0);
    const totalActiveBuf = () =>
      activeA.bufferedAmount + activeB.bufferedAmount + wsThird.bufferedAmount;
    const activeWriter = new ServiceResponseWriter({
      highWaterBytes: 1024, maxSocketBufferedBytes: 2048, maxTotalSocketBufferedBytes: 1450,
      maxQueuedResponses: 2, maxStallMs: 5000, timeSource: clock,
      listBufferedPeerSockets: () => [activeA, activeB, wsThird],
      getTotalSocketBufferedBytes: totalActiveBuf,
      onSocketReset: (ws, reason) => activeResets.push({ws, reason}),
    });
    const largeResets = [];
    const largeWriter = new ServiceResponseWriter({
      highWaterBytes: 1024, maxSocketBufferedBytes: 4096, maxFrameBytes: 2048,
      maxQueuedBytes: 512, maxTotalQueuedBytes: 2048,
      onSocketReset: (ws, reason) => largeResets.push({ws, reason}),
    });
    const wsLarge = new MockBufferedSocket(0);
    try {
      for (let i = 1; i <= 20; i += 1) writer.enqueue(wsHealthyA, buildServiceResponse(`fast-a-${i}`, 'a'.repeat(180)));
      for (let i = 1; i <= 10; i += 1) writer.enqueue(wsHealthyB, buildServiceResponse(`fast-b-${i}`, 'b'.repeat(180)));
      for (let turn = 0; turn < 10; turn += 1) await nextImmediate();
      assert.equal(resets.length, 0);
      assert.equal(wsHealthyA.sent.length, 20);
      assert.equal(wsHealthyB.sent.length, 10);

      for (let i = 1; i <= 10; i += 1) writer.enqueue(wsRealSlow, buildServiceResponse(`slow-${i}`, 's'.repeat(450)));
      assert.equal(resets.length, 1);
      assert.equal(resets[0].ws, wsRealSlow);
      assert.ok(resets[0].details.bufferedBytes >= 1024 && wsRealSlow.bufferedAmount <= 4096);

      // Active sub-highWater peers (registered activeA + unregistered activeB) at t=0ms with maxStallMs=5000.
      activeWriter.enqueue(activeA, buildServiceResponse('a-0', 'ok'));
      for (let i = 1; i <= 4; i += 1) activeWriter.enqueue(wsThird, buildServiceResponse(`t-${i}`, 'x'.repeat(100)));
      assert.equal(activeResets.some((r) => r.ws === activeA || r.ws === activeB), false);
      assert.equal(activeA.terminated || activeB.terminated, false);

      // Large valid frame (maxQueuedBytes=512 < 1200B <= maxFrameBytes=2048) with queuedCount >= 1.
      largeWriter.enqueue(wsLarge, buildServiceResponse('s-0', 'ok'));
      largeWriter.enqueue(wsLarge, buildServiceResponse('s-1', 'ok'));
      largeWriter.enqueue(wsLarge, buildServiceResponse('big-2', 'L'.repeat(1200)));
      await nextImmediate();
      assert.equal(largeResets.length, 0);
      assert.deepEqual(wsLarge.sent.map((f) => f.messageId), ['s-0', 's-1', 'big-2']);
    } finally {
      writer.clearAll();
      activeWriter.clearAll();
      largeWriter.clearAll();
    }
  });
