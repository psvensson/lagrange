import assert from 'node:assert/strict';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {
  RaftRsReplicaLifecycleOwner,
} from '../../src/raft/raft-rs-replica-lifecycle-owner.js';
import {sendMessages} from '../../src/raft/raft-rs-peer-delivery.js';
import {PEER_DELIVERY_OUTCOME} from '../../src/raft/raft-rs-runtime-owner-constants.js';
import {GROUP_RETIREMENT_REASON} from '../../src/partition/group-retirement-evidence.js';

test('Bug 4A: retire(GROUP_RETIRED) aborts hung in-flight outbound peer deliveries immediately', async () => {
  const db = new Database(':memory:');
  try {
    const owner = new RaftRsReplicaLifecycleOwner({
      db,
      groupId: 'merchant_events-p1',
      peerId: '1',
      replicaIdentity: 'r-source-1',
    });
    const incarnation = owner.incarnation;
    let rejectHungDelivery = null;
    let sendCalls = 0;

    const group = {
      groupId: 'merchant_events-p1',
      replicaIdentity: 'r-source-1',
      lifecycleIncarnation: incarnation,
      peerDelivery: new Map(),
      pendingSnapshotPeers: new Map(),
      resolvePeerAddress: (peerId) => `dead-node-${peerId}/raft`,
      sendToPeer: () => {
        sendCalls += 1;
        return new Promise((_resolve, reject) => {
          rejectHungDelivery = reject;
        });
      },
    };

    const messages = [
      {from: '1', to: '2', msgType: 'MsgAppend'},
      {from: '1', to: '2', msgType: 'MsgHeartbeat'},
    ];
    const turn = owner.execute(() => sendMessages(group, messages));
    assert.equal(turn.settled, false, 'turn is waiting on hung peer delivery');
    assert.equal(sendCalls, 1, 'first message dispatched to dead peer');

    const startedAt = Date.now();
    const retired = await owner.retire(GROUP_RETIREMENT_REASON);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(retired.outcome, 'CORE_OK', 'retirement completes durably');
    assert.ok(elapsedMs < 500, `retire() must drain promptly, took ${elapsedMs}ms`);
    assert.equal(sendCalls, 1, 'queued second message to dead peer was never sent');

    const deliveryObs = group.peerDelivery.get('2');
    assert.equal(deliveryObs?.outcome, PEER_DELIVERY_OUTCOME.FAILED);
    assert.equal(deliveryObs?.reason, 'replica-lifecycle-retiring');

    // Late rejection of the abandoned transport promise must not cause unhandledRejection.
    rejectHungDelivery(new Error('late socket reset'));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    db.close();
  }
});

test('Bug 4A: queued turns hitting sendMessages during retirement drain with zero network I/O', async () => {
  const db = new Database(':memory:');
  try {
    const owner = new RaftRsReplicaLifecycleOwner({
      db,
      groupId: 'merchant_events-p2',
      peerId: '1',
      replicaIdentity: 'r-source-2',
    });
    const incarnation = owner.incarnation;
    let sendCalls = 0;
    const group = {
      groupId: 'merchant_events-p2',
      replicaIdentity: 'r-source-2',
      lifecycleIncarnation: incarnation,
      peerDelivery: new Map(),
      pendingSnapshotPeers: new Map(),
      resolvePeerAddress: () => 'dead-node/raft',
      sendToPeer: () => {
        sendCalls += 1;
        return new Promise(() => {});
      },
    };

    // First turn hangs in sendToPeer; second turn is queued behind it and calls sendMessages after first settles.
    const firstTurn = owner.execute(() => sendMessages(group, [
      {from: '1', to: '2', msgType: 'MsgAppend'},
    ]));
    const secondTurn = owner.execute(() => ({
      settled: false,
      pending: firstTurn.pending.then(() => {
        const queuedSend = sendMessages(group, [
          {from: '1', to: '3', msgType: 'MsgHeartbeat'},
        ]);
        assert.equal(queuedSend.settled, true, 'queued sendMessages short-circuits synchronously');
        return null;
      }),
    }));
    assert.equal(secondTurn.settled, false);

    const retired = await owner.retire(GROUP_RETIREMENT_REASON);
    assert.equal(retired.outcome, 'CORE_OK');
    assert.equal(sendCalls, 1, 'queued turn sent zero network requests after retire began');
  } finally {
    db.close();
  }
});
