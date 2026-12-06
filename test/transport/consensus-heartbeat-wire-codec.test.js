import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  CONSENSUS_RECEIPT_REFUSAL,
  CONSENSUS_SEND_REFUSAL,
  ROUTER_MESSAGE_TYPE,
} from '../../src/constants/transport.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  RAFT_RS_MESSAGE_TYPE as RAFT,
  RAFT_RS_TRANSPORT_PROTOCOL,
} from '../../src/raft/raft-rs-ingress-constants.js';
import {
  ConnectionState,
  MessageRouter,
} from '../../src/transport/message-router.js';
import {
  deliveryTransportOf,
  isDeliveredTransportDeliveryOutcome,
} from '../../src/transport/transport-semantic-outcome.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

function configureRouter(nodeId = 'hb-node-a') {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: nodeId},
    logging: {level: 'error'},
  });
  LoggingService.getInstance().initialize({level: 'error'});
}

function resetRouter() {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
}

function canonicalHeartbeat({
  groupId = 'artifact_payload_chunks-p1',
  from = '1',
  to = '2',
  msgType = RAFT.HEARTBEAT,
  term = '3',
  commit = '42',
} = {}) {
  return {
    protocol: RAFT_RS_TRANSPORT_PROTOCOL,
    groupId,
    from,
    to,
    message: {
      from,
      to,
      term,
      logTerm: '0',
      index: '0',
      msgType,
      entries: [],
      commit,
      reject: false,
      rejectHint: '0',
    },
  };
}

function createFakeSocket({bufferedAmount = 0, onSend = null} = {}) {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.bufferedAmount = bufferedAmount;
  ws.rawFrames = [];
  ws.send = (raw) => {
    if (onSend) onSend(raw, ws);
    ws.rawFrames.push(raw);
  };
  ws.terminate = () => {
    ws.readyState = 3;
    ws.emit('close');
  };
  return ws;
}

function attachPeer(router, peerNodeId, ws, connectionId = `conn-${peerNodeId}-1`) {
  const record = {
    connectionId,
    nodeId: peerNodeId,
    address: `ws://${peerNodeId}:9999`,
    configuredAddress: `ws://${peerNodeId}:9999`,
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
  };
  router.nodeConnections.set(peerNodeId, record);
  return record;
}

test('canonical ordinary heartbeats compact to definition then 4-tuple reference, ' +
  'preserve exact JsMessageOut shape, and keep byte accounting exact', async () => {
  configureRouter('00000000-0000-4000-8000-000000000001');
  const sender = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: '00000000-0000-4000-8000-000000000001',
  });
  const receiver = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: '00000000-0000-4000-8000-000000000002',
  });
  try {
    const targetAddress =
      '00000000-0000-4000-8000-000000000002/partition/replace-replica-72515ce5507bcc14a3baf46841f58ba4';
    const received = [];
    receiver.register(targetAddress, (env) => {
      received.push(env.payload);
      return null;
    });
    const ws = createFakeSocket({
      onSend: (raw) => receiver.receiveConsensusEnvelope(JSON.parse(raw), null),
    });
    attachPeer(sender, '00000000-0000-4000-8000-000000000002', ws, 'conn-epoch-1');

    const hb1 = canonicalHeartbeat({term: '3', commit: '42'});
    const p1 = sender.deliver(targetAddress, hb1);
    const reserved1 = sender.getStats().consensusDelivery.pendingBatchBytes;
    assert.ok(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(await p1)));
    assert.equal(Buffer.byteLength(ws.rawFrames[0]), reserved1,
      'first compact frame byte length equals pendingBatchBytes reservation');

    const hb2 = canonicalHeartbeat({term: '3', commit: '43', msgType: RAFT.HEARTBEAT_RESPONSE});
    const p2 = sender.deliver(targetAddress, hb2);
    const reserved2 = sender.getStats().consensusDelivery.pendingBatchBytes;
    assert.ok(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(await p2)));
    assert.equal(Buffer.byteLength(ws.rawFrames[1]), reserved2,
      'subsequent compact frame byte length equals pendingBatchBytes reservation');

    await new Promise((resolve) => setImmediate(resolve));

    const frame1 = JSON.parse(ws.rawFrames[0]);
    const frame2 = JSON.parse(ws.rawFrames[1]);
    assert.ok(frame1.hbEpoch.startsWith('conn-epoch-1:hb:'));
    assert.equal(frame2.hbEpoch, frame1.hbEpoch);
    assert.ok(Array.isArray(frame1.envelopes[0]) && frame1.envelopes[0].length === 8,
      'first heartbeat defines connection-local slot (length 8)');
    assert.ok(Array.isArray(frame2.envelopes[0]) && frame2.envelopes[0].length === 4,
      'subsequent heartbeat uses compact 4-tuple reference');
    assert.ok(
      Buffer.byteLength(JSON.stringify(frame2.envelopes[0])) < 30,
      'compact reference tuple stays under 30 bytes vs ~390 bytes full JSON',
    );
    assert.deepEqual(received, [hb1, hb2],
      'receiver reconstructs byte-for-byte identical JsMessageOut payloads');
  } finally {
    await sender.shutdown();
    await receiver.shutdown();
    resetRouter();
  }
});

test('failed ws.send or connection replacement discards provisional slot definitions ' +
  'so the next send or successor connection still defines its slot', async () => {
  configureRouter('node-a');
  const sender = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 'node-a',
  });
  const receiver = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 'node-b',
  });
  try {
    const targetAddress = 'node-b/partition/g1-r2';
    const received = [];
    receiver.register(targetAddress, (env) => {
      received.push(env.payload);
      return null;
    });

    let failSend = true;
    const ws1 = createFakeSocket({
      onSend: (raw) => {
        if (failSend) throw new Error('transient send failure');
        receiver.receiveConsensusEnvelope(JSON.parse(raw), null);
      },
    });
    const conn1 = attachPeer(sender, 'node-b', ws1, 'epoch-1');

    const hb1 = canonicalHeartbeat({groupId: 'g1', term: '1', commit: '1'});
    const failedOutcome = await sender.deliver(targetAddress, hb1);
    assert.equal(isDeliveredTransportDeliveryOutcome(deliveryTransportOf(failedOutcome)), false);

    failSend = false;
    const hb2 = canonicalHeartbeat({groupId: 'g1', term: '1', commit: '2'});
    assert.ok(isDeliveredTransportDeliveryOutcome(
      deliveryTransportOf(await sender.deliver(targetAddress, hb2)),
    ));
    const retryFrame = JSON.parse(ws1.rawFrames[0]);
    assert.equal(retryFrame.envelopes[0].length, 8,
      'after failed ws.send, next heartbeat re-emits the 8-tuple definition');

    // Replace connection with a new incarnation -> new epoch and fresh slot definition.
    sender.retireConnection(conn1);
    const ws2 = createFakeSocket({
      onSend: (raw) => receiver.receiveConsensusEnvelope(JSON.parse(raw), null),
    });
    attachPeer(sender, 'node-b', ws2, 'epoch-2');
    const hb3 = canonicalHeartbeat({groupId: 'g1', term: '2', commit: '5'});
    assert.ok(isDeliveredTransportDeliveryOutcome(
      deliveryTransportOf(await sender.deliver(targetAddress, hb3)),
    ));
    await new Promise((resolve) => setImmediate(resolve));

    const reconnectFrame = JSON.parse(ws2.rawFrames[0]);
    assert.ok(reconnectFrame.hbEpoch.startsWith('epoch-2:hb:'));
    assert.notEqual(reconnectFrame.hbEpoch, retryFrame.hbEpoch);
    assert.equal(reconnectFrame.envelopes[0].length, 8,
      'successor connection defines slots fresh under new hbEpoch');
    assert.deepEqual(received, [hb2, hb3]);

    // Real scheduleReconnect path: same connectionInfo & connectionId with a new socket
    // after peer restart gets a fresh hbEpoch and re-emits the 8-tuple definition.
    const sameConn = sender.nodeConnections.get('node-b');
    const ws3 = createFakeSocket({
      onSend: (raw) => receiver.receiveConsensusEnvelope(JSON.parse(raw), null),
    });
    sameConn.ws = ws3;
    receiver.consensusDelivery.inboundHeartbeatTables.clear();
    const hb4 = canonicalHeartbeat({groupId: 'g1', term: '2', commit: '6'});
    assert.ok(isDeliveredTransportDeliveryOutcome(
      deliveryTransportOf(await sender.deliver(targetAddress, hb4)),
    ));
    await new Promise((resolve) => setImmediate(resolve));
    const reusedConnFrame = JSON.parse(ws3.rawFrames[0]);
    assert.notEqual(reusedConnFrame.hbEpoch, reconnectFrame.hbEpoch,
      'new socket on reused connectionInfo/connectionId gets a fresh hbEpoch');
    assert.equal(reusedConnFrame.envelopes[0].length, 8,
      'reused connectionInfo with new socket re-emits 8-tuple definition');
    assert.deepEqual(received, [hb2, hb3, hb4]);
  } finally {
    await sender.shutdown();
    await receiver.shutdown();
    resetRouter();
  }
});

test('mixed urgent AppendEntries and compact ordinary heartbeats share one FIFO batch ' +
  'and fail closed on missing hbEpoch or unknown slot id', async () => {
  configureRouter('node-a');
  const sender = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 'node-a',
  });
  const receiver = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 'node-b',
  });
  try {
    const targetAddress = 'node-b/partition/g1-r2';
    const received = [];
    receiver.register(targetAddress, (env) => {
      received.push(env.payload);
      return null;
    });
    const ws = createFakeSocket({
      onSend: (raw) => receiver.receiveConsensusEnvelope(JSON.parse(raw), null),
    });
    attachPeer(sender, 'node-b', ws, 'epoch-mix');

    const urgent = canonicalHeartbeat({groupId: 'g1', term: '4', commit: '10'});
    urgent.message.msgType = RAFT.APPEND;
    urgent.message.logTerm = '4';
    urgent.message.index = '11';
    const ordinary = canonicalHeartbeat({groupId: 'g1', term: '4', commit: '11'});

    // Enqueue urgent first, then compact heartbeat in the same batch -> upgrades header mid-batch.
    const d1 = sender.deliver(targetAddress, urgent);
    const d2 = sender.deliver(targetAddress, ordinary);
    const reserved = sender.getStats().consensusDelivery.pendingBatchBytes;
    const outcomes = await Promise.all([d1, d2]);
    assert.ok(outcomes.every((o) => isDeliveredTransportDeliveryOutcome(deliveryTransportOf(o))));
    assert.equal(ws.rawFrames.length, 1);
    assert.equal(Buffer.byteLength(ws.rawFrames[0]), reserved,
      'mid-batch hbEpoch header upgrade keeps byte reservation exact');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(received, [urgent, ordinary]);

    // Malformed frames: unknown slot, missing hbEpoch (ref & def), and stale retiring-epoch
    // frame must fail closed WITHOUT clobbering the active epoch's decode table.
    const activeEpoch = JSON.parse(ws.rawFrames[0]).hbEpoch;
    receiver.receiveConsensusEnvelope({
      type: ROUTER_MESSAGE_TYPE.CONSENSUS_ENVELOPE,
      sourceNodeId: 'node-a',
      hbEpoch: activeEpoch,
      envelopes: [[999, RAFT.HEARTBEAT, '4', '12']],
    }, null);
    receiver.receiveConsensusEnvelope({
      type: ROUTER_MESSAGE_TYPE.CONSENSUS_ENVELOPE,
      sourceNodeId: 'node-a',
      envelopes: [[0, RAFT.HEARTBEAT, '4', '12']],
    }, null);
    receiver.receiveConsensusEnvelope({
      type: ROUTER_MESSAGE_TYPE.CONSENSUS_ENVELOPE,
      sourceNodeId: 'node-a',
      envelopes: [[0, RAFT.HEARTBEAT, '4', '12', targetAddress, 'g1', '1', '2']],
    }, null);
    receiver.receiveConsensusEnvelope({
      type: ROUTER_MESSAGE_TYPE.CONSENSUS_ENVELOPE,
      sourceNodeId: 'node-a',
      hbEpoch: 'stale-retiring-epoch',
      envelopes: [[0, RAFT.HEARTBEAT, '4', '12']],
    }, null);
    // Subsequent active-epoch 4-tuple reference still decodes cleanly (not clobbered!).
    const afterStale = canonicalHeartbeat({groupId: 'g1', term: '4', commit: '13'});
    assert.ok(isDeliveredTransportDeliveryOutcome(
      deliveryTransportOf(await sender.deliver(targetAddress, afterStale)),
    ));
    await new Promise((resolve) => setImmediate(resolve));
    const refusals = receiver.getStats().consensusDelivery.receiptRefusals;
    assert.equal(refusals[CONSENSUS_RECEIPT_REFUSAL.MALFORMED_ENVELOPE], 4);
    assert.equal(received.length, 3, 'active epoch survived stale retiring-epoch frame');
    assert.deepEqual(received[2], afterStale);
    const peerBufRefusals =
      sender.getStats().consensusDelivery.sendRefusals[
        CONSENSUS_SEND_REFUSAL.PEER_BUFFER_EXCEEDED
      ] ?? 0;
    assert.equal(peerBufRefusals, 0);
  } finally {
    await sender.shutdown();
    await receiver.shutdown();
    resetRouter();
  }
});

test('socket-bound inbound dictionaries survive >512 live peers and reconnect churn without cross-peer eviction', async () => {
  configureRouter('cluster-node-0');
  const receiver = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 'cluster-node-0',
  });
  receiver.initialized = true;
  try {
    const targetAddress = 'cluster-node-0/partition/g1-r0';
    const received = [];
    receiver.register(targetAddress, (env) => {
      received.push(env.payload);
      return null;
    });

    // Establish Peer 1 with a live socket and define slot 0.
    const peer1Ws = createFakeSocket();
    attachPeer(receiver, 'cluster-node-1', peer1Ws, 'conn-peer-1');
    const peer1Delivery = receiver.connectionAuthorityOwner.captureIncomingDelivery(
      'cluster-node-1', peer1Ws,
    );
    assert.ok(peer1Delivery?.isCurrent());

    receiver.receiveConsensusEnvelope({
      type: ROUTER_MESSAGE_TYPE.CONSENSUS_ENVELOPE,
      sourceNodeId: 'cluster-node-1',
      hbEpoch: 'p1-epoch:hb:1',
      envelopes: [[0, RAFT.HEARTBEAT, '5', '100', targetAddress, 'g1', '1', '0']],
    }, peer1Delivery, peer1Ws);

    // Churn 600 distinct peers (> MAX_INBOUND_HEARTBEAT_TABLES=512) with live sockets.
    for (let i = 2; i <= 602; i += 1) {
      const peerId = `cluster-node-${i}`;
      const ws = createFakeSocket();
      const conn = attachPeer(receiver, peerId, ws, `conn-peer-${i}`);
      const delivery = receiver.connectionAuthorityOwner.captureIncomingDelivery(peerId, ws);
      receiver.receiveConsensusEnvelope({
        type: ROUTER_MESSAGE_TYPE.CONSENSUS_ENVELOPE,
        sourceNodeId: peerId,
        hbEpoch: `p${i}-epoch:hb:1`,
        envelopes: [[0, RAFT.HEARTBEAT, '5', String(i), targetAddress, 'g1', String(i), '0']],
      }, delivery, ws);
      if (i > 550) {
        receiver.retireConnection(conn);
      }
    }

    // Peer 1's 4-tuple reference MUST still decode cleanly with zero refusals or resets.
    receiver.receiveConsensusEnvelope({
      type: ROUTER_MESSAGE_TYPE.CONSENSUS_ENVELOPE,
      sourceNodeId: 'cluster-node-1',
      hbEpoch: 'p1-epoch:hb:1',
      envelopes: [[0, RAFT.HEARTBEAT, '5', '101']],
    }, peer1Delivery, peer1Ws);
    await new Promise((resolve) => setImmediate(resolve));

    const refusals = receiver.getStats().consensusDelivery.receiptRefusals;
    assert.equal(refusals[CONSENSUS_RECEIPT_REFUSAL.MALFORMED_ENVELOPE] ?? 0, 0);
    assert.equal(peer1Ws.readyState, 1, 'live peer 1 socket remains open');
    assert.equal(received.length, 603);
    assert.equal(received[602].message.commit, '101');
  } finally {
    await receiver.shutdown();
    resetRouter();
  }
});

test('inbound dictionary eviction/miss on a live authenticated primary socket triggers autonomous reset and fresh-epoch recovery, while stale sockets cannot reset primary', async () => {
  configureRouter('node-a');
  const sender = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 'node-a',
  });
  const receiver = new MessageRouter({
    bootIncarnation: TEST_BOOT_INCARNATION,
    nodeId: 'node-b',
  });
  sender.initialized = true;
  receiver.initialized = true;
  try {
    const targetAddress = 'node-b/partition/g1-r2';
    const received = [];
    receiver.register(targetAddress, (env) => {
      received.push(env.payload);
      return null;
    });

    let closeEvents = 0;
    const recvWs1 = createFakeSocket();
    recvWs1.on('close', () => {
      closeEvents += 1;
    });
    const recvConn1 = attachPeer(receiver, 'node-a', recvWs1, 'recv-conn-1');
    const delivery1 = receiver.connectionAuthorityOwner.captureIncomingDelivery('node-a', recvWs1);
    assert.ok(delivery1?.isCurrent());

    const sendWs1 = createFakeSocket({
      onSend: (raw) => receiver.receiveConsensusEnvelope(JSON.parse(raw), delivery1, recvWs1),
    });
    attachPeer(sender, 'node-b', sendWs1, 'send-conn-1');

    // First heartbeat defines slot 0 on recvWs1.
    const hb1 = canonicalHeartbeat({groupId: 'g1', term: '6', commit: '20'});
    assert.ok(isDeliveredTransportDeliveryOutcome(
      deliveryTransportOf(await sender.deliver(targetAddress, hb1)),
    ));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(received.length, 1);

    // A stale/retired socket's dictionary miss (delivery.isCurrent() === false) must fail
    // closed WITHOUT resetting the live primary socket recvWs1.
    const staleWs = createFakeSocket();
    const staleDelivery = Object.freeze({
      senderNodeId: 'node-a',
      connectionId: 'retired-conn-0',
      isCurrent: () => false,
    });
    receiver.receiveConsensusEnvelope({
      type: ROUTER_MESSAGE_TYPE.CONSENSUS_ENVELOPE,
      sourceNodeId: 'node-a',
      hbEpoch: 'retired:hb:1',
      envelopes: [[0, RAFT.HEARTBEAT, '6', '20']],
    }, staleDelivery, staleWs);
    assert.equal(recvWs1.readyState, 1, 'stale socket miss must not touch live primary socket');
    assert.equal(closeEvents, 0);

    // Simulate eviction / loss of the active inbound dictionary on live socket recvWs1.
    receiver.consensusDelivery.inboundHeartbeatTablesBySocket.delete(recvWs1);

    // Next compact 4-tuple ref from sender fails closed AND autonomously resets recvWs1.
    const hb2 = canonicalHeartbeat({groupId: 'g1', term: '6', commit: '21'});
    assert.ok(isDeliveredTransportDeliveryOutcome(
      deliveryTransportOf(await sender.deliver(targetAddress, hb2)),
    ));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(recvWs1.readyState, 3, 'desynced live inbound socket terminated autonomously');
    assert.equal(closeEvents, 1);
    assert.equal(recvConn1.ws, null, 'receiver handleConnectionClose cleared closed socket');
    assert.equal(
      receiver.getStats().consensusDelivery.receiptRefusals[
        CONSENSUS_RECEIPT_REFUSAL.MALFORMED_ENVELOPE
      ],
      2,
    );

    // Peer reconnects with fresh socket pair -> sender allocates fresh hbEpoch & 8-tuple def.
    const recvWs2 = createFakeSocket();
    attachPeer(receiver, 'node-a', recvWs2, 'recv-conn-2');
    const delivery2 = receiver.connectionAuthorityOwner.captureIncomingDelivery('node-a', recvWs2);
    assert.ok(delivery2?.isCurrent());

    const sendWs2 = createFakeSocket({
      onSend: (raw) => receiver.receiveConsensusEnvelope(JSON.parse(raw), delivery2, recvWs2),
    });
    sender.nodeConnections.get('node-b').ws = sendWs2;

    const hb3 = canonicalHeartbeat({groupId: 'g1', term: '6', commit: '22'});
    const hb4 = canonicalHeartbeat({groupId: 'g1', term: '6', commit: '23'});
    assert.ok(isDeliveredTransportDeliveryOutcome(
      deliveryTransportOf(await sender.deliver(targetAddress, hb3)),
    ));
    assert.ok(isDeliveredTransportDeliveryOutcome(
      deliveryTransportOf(await sender.deliver(targetAddress, hb4)),
    ));
    await new Promise((resolve) => setImmediate(resolve));

    const firstReconnectFrame = JSON.parse(sendWs2.rawFrames[0]);
    const secondReconnectFrame = JSON.parse(sendWs2.rawFrames[1]);
    assert.equal(firstReconnectFrame.envelopes[0].length, 8, 'reconnected socket re-defines slot');
    assert.equal(secondReconnectFrame.envelopes[0].length, 4, 'subsequent frame returns to 4-tuple');
    assert.equal(
      receiver.getStats().consensusDelivery.receiptRefusals[
        CONSENSUS_RECEIPT_REFUSAL.MALFORMED_ENVELOPE
      ],
      2,
      'zero additional refusals after autonomous reconnect recovery',
    );
    assert.deepEqual(received, [hb1, hb3, hb4]);
  } finally {
    await sender.shutdown();
    await receiver.shutdown();
    resetRouter();
  }
});
