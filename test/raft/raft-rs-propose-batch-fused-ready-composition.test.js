// Composed interaction witnesses for Multi-Raft Increment 2a (`propose_batch`)
// + Increment 2b (`poll_ready` / `tick_and_poll_ready`, F2).

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {readRaftDurabilityCensusSnapshot} from '../../src/diagnostics/raft-durability-census.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  RAFT_EVENT, RAFT_LEADERSHIP_TRANSFER_REASON, RAFT_LEADERSHIP_TRANSFER_SUCCESSOR,
  RAFT_MEMBERSHIP_OPERATION, RAFT_OPERATION_OUTCOME, RAFT_PROPOSAL_REFUSAL,
} from '../../src/raft/raft-operation-port-constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../src/raft/raft-rs-ingress-constants.js';
import {setActualCoreEntryObserver, setCoreFaultInjector} from '../../src/raft/raft-rs-runtime-owner.js';
import {
  CORE_OPERATION, PEER_DELIVERY_OUTCOME, RUNTIME_REASON,
} from '../../src/raft/raft-rs-runtime-owner-constants.js';
import {tuningOf} from '../../src/raft/raft-rs-runtime-tuning.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {installDurableCommitObserver} from './raft-rs-backend/durable-commit-observer.js';
import {DELIVERED_TO_PEER} from './raft-rs-backend/partition-node-cluster.js';
import {
  FOUNDING, FOUR_VOTERS, assertFollowerIncomingSnapshotSlowFullSync,
  assertRawOversizeBatchFastFollowup, assertTurns, configureWalNormal, countFullCommits,
  createHarness, flushHostTurn, peerDeliveryOf, proposeBatchOk, readDurableState,
  stageLeaderSelfRemovalReturn, tickUntilPending,
} from './raft-rs-backend/propose-batch-fused-ready-harness.js';

const {CORE_OK, CORE_REFUSED, CORE_FATAL, HOST_FAILURE} = RAFT_OPERATION_OUTCOME;

test('1. multi-entry propose_batch (k=8 + >1 MiB 3x512 KiB) + poll_ready', async () => {
  assertRawOversizeBatchFastFollowup();
  const observer = installDurableCommitObserver();
  const h = createHarness({partitionId: 'cmp-s1'});
  try {
    const leaderId = await h.elect();
    const leaderPort = h.cluster.node(leaderId);
    assert.equal((await turnChainValue(leaderPort.propose('warm'))).outcome, CORE_OK);
    h.settle();

    const evStart = observer.events.length;
    const k8 = Array.from({length: 8}, (_, i) => `k8-${i}`);
    await assertTurns(h.measure(() => leaderPort.proposeBatch(k8)), CORE_OK);
    const ops = h.measure.lastOps();
    assert.equal(ops.filter((op) => op === CORE_OPERATION.PROPOSE_BATCH).length, 1);
    assert.equal(ops.includes(CORE_OPERATION.POLL_READY), true);
    assert.equal(ops.includes(CORE_OPERATION.TAKE_READY), false);
    h.settle();
    assert.equal(countFullCommits(observer.events.slice(evStart)), 3);
    for (const id of FOUNDING) assert.deepEqual(h.cluster.replica(id).appliedCommands.slice(1), k8);

    const pad = 'z'.repeat(512 * 1024);
    await proposeBatchOk(leaderPort, [{seq: 1, pad}, {seq: 2, pad}, {seq: 3, pad}]);
    h.settle();
    for (const id of FOUNDING) {
      assert.deepEqual(h.cluster.replica(id).appliedCommands.slice(9).map((c) => c.seq), [1, 2, 3]);
    }
  } finally {
    observer.uninstall();
    h.dispose();
  }
});

test('2. async transport: delayed sendToPeer on fastAdvanced and coalesced commit Ready',
  async () => {
    let holdMode = null;
    let pendingSend = null;
    const order = [];
    const holdOnce = (tag, from, to, envelope, queue) => {
      holdMode = null;
      pendingSend = Promise.withResolvers();
      return pendingSend.promise.then(() => {
        order.push(tag);
        queue.push({from, to, envelope});
        return DELIVERED_TO_PEER;
      });
    };
    const h = createHarness({
      partitionId: 'cmp-s2',
      onSend: ({from, to, envelope, queue}) => {
        if (from !== FOUNDING[0]) return undefined;
        if (holdMode === 'hb' && envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT) {
          return holdOnce('hb-send-resolved', from, to, envelope, queue);
        }
        if (holdMode === 'commit' && envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
            envelope.message.entries.length === 0) {
          return holdOnce('commit-send-resolved', from, to, envelope, queue);
        }
        return undefined;
      },
      applyFor: (replicaId, command, {effects}) => {
        if (replicaId === FOUNDING[0] && typeof command === 'string' && command.startsWith('cb-')) {
          effects.afterCommit.push(() => order.push(`afterCommit:${command}`));
        }
      },
    });
    try {
      const leaderId = await h.elect();
      const leaderPort = h.cluster.node(leaderId);
      const hbTicks = tuningOf(h.cluster.replica(leaderId).request.timing).heartbeatTick;

      holdMode = 'hb';
      const {turn: hbTurn, ops: hbOps} = tickUntilPending(leaderPort, hbTicks * 2, h.measure);
      assert.ok(pendingSend !== null);
      assert.equal(hbOps.includes(CORE_OPERATION.TICK_AND_POLL_READY), true);
      assert.equal(hbOps.includes('persist_ready'), false);
      assert.equal(hbOps.includes(CORE_OPERATION.ADVANCE_APPEND), false);

      const queuedTurn = h.measure(() => leaderPort.propose('serialized-after-hb'));
      assert.equal(queuedTurn.settled, false);
      assert.deepEqual(h.entries, []);

      const hbDone = turnChainValue(hbTurn).then((res) => (order.push('hb-turn-settled'), res));
      pendingSend.resolve();
      assert.equal((await hbDone).outcome, CORE_OK);
      assert.equal((await turnChainValue(queuedTurn)).outcome, CORE_OK);
      assert.ok(order.indexOf('hb-send-resolved') < order.indexOf('hb-turn-settled'));
      h.settle();

      const batch = ['cb-0', 'cb-1', 'cb-2', 'cb-3'];
      await proposeBatchOk(leaderPort, batch);
      h.deliver((item) => item.to !== leaderId);
      holdMode = 'commit';
      pendingSend = null;
      h.deliver((item) => item.to === leaderId);
      assert.ok(pendingSend !== null);
      assert.equal(order.some((ev) => ev.startsWith('afterCommit:')), false);
      pendingSend.resolve();
      await flushHostTurn();
      await flushHostTurn();
      const resolveIdx = order.indexOf('commit-send-resolved');
      assert.ok(resolveIdx >= 0 && order.indexOf('afterCommit:cb-0') > resolveIdx);
      assert.deepEqual(order.filter((ev) => ev.startsWith('afterCommit:')),
        batch.map((b) => `afterCommit:${b}`));
    } finally {
      h.dispose();
    }
  });

test('3. send failure (sync throw, async reject, {delivered: false}) on fastAdvanced & batch',
  async () => {
    let failMode = null;
    const targetFollower = FOUNDING[2];
    const h = createHarness({
      partitionId: 'cmp-s3',
      onSend: ({from, to, envelope}) => {
        if (from !== FOUNDING[0] || to !== targetFollower || failMode === null) return undefined;
        const isHb = envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT;
        const isApp = envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
          envelope.message.entries.length > 0;
        if (failMode === 'sync-throw' && isHb) {
          failMode = null;
          throw new Error('sync-hb-send-failure');
        }
        if (failMode === 'async-reject' && isHb) {
          failMode = null;
          return Promise.reject(new Error('async-hb-send-failure'));
        }
        if (failMode === 'undelivered' && isApp) {
          failMode = null;
          return {delivered: false};
        }
        return undefined;
      },
    });
    let unsub = null;
    try {
      const leaderId = await h.elect();
      const leaderPort = h.cluster.node(leaderId);
      const targetPeerId = h.cluster.raftPeerIdOf(targetFollower);
      const statusEvents = [];
      unsub = leaderPort.subscribe(RAFT_EVENT.STATUS_CHANGED, (st) => statusEvents.push(st));
      const hbTicks = tuningOf(h.cluster.replica(leaderId).request.timing).heartbeatTick;

      for (const mode of ['sync-throw', 'async-reject']) {
        const before = statusEvents.length;
        failMode = mode;
        for (let i = 0; i < hbTicks * 2 && failMode !== null; i += 1) {
          assert.equal((await turnChainValue(leaderPort.tick())).outcome, CORE_OK);
        }
        assert.equal(failMode, null);
        assert.ok(statusEvents.slice(before).some((st) =>
          peerDeliveryOf(st, targetPeerId)?.outcome === PEER_DELIVERY_OUTCOME.FAILED));
      }

      const beforeBatch = statusEvents.length;
      failMode = 'undelivered';
      const batch = ['sf-0', 'sf-1', 'sf-2', 'sf-3'];
      await proposeBatchOk(leaderPort, batch);
      assert.equal(failMode, null);
      assert.ok(statusEvents.slice(beforeBatch).some((st) =>
        peerDeliveryOf(st, targetPeerId)?.outcome === PEER_DELIVERY_OUTCOME.FAILED));
      assert.equal(leaderPort.readStatus().role, RAFT_ROLE.LEADER);

      h.settleHeartbeats(leaderId, 6);
      for (const id of FOUNDING) assert.deepEqual(h.cluster.replica(id).appliedCommands, batch);
      assert.equal(peerDeliveryOf(leaderPort.readStatus(), targetPeerId)?.outcome,
        PEER_DELIVERY_OUTCOME.DELIVERED);
    } finally {
      unsub?.();
      h.dispose();
    }
  });

test('4. leadership transfer (fastAdvanced MsgTimeoutNow under async transport) + propose_batch',
  async () => {
    let holdTimeoutNow = false;
    let heldTimeoutItem = null;
    let releaseTimeoutSend = null;
    const h = createHarness({
      partitionId: 'cmp-s4',
      onSend: ({from, to, envelope}) => {
        if (!holdTimeoutNow || envelope.message.msgType !== RAFT_RS_MESSAGE_TYPE.TIMEOUT_NOW) {
          return undefined;
        }
        holdTimeoutNow = false;
        heldTimeoutItem = {from, to, envelope};
        const deferred = Promise.withResolvers();
        releaseTimeoutSend = () => deferred.resolve(DELIVERED_TO_PEER);
        return deferred.promise;
      },
    });
    try {
      const oldLeader = await h.elect();
      const oldPort = h.cluster.node(oldLeader);
      assert.equal((await turnChainValue(oldPort.propose('warm-xfer'))).outcome, CORE_OK);
      h.settle();

      holdTimeoutNow = true;
      const xferTurn = h.measure(() => oldPort.transferLeadership({
        successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.MOST_CAUGHT_UP,
      }));
      assert.ok(releaseTimeoutSend !== null && !xferTurn.settled);
      assert.equal(h.measure.lastOps().includes(CORE_OPERATION.POLL_READY), true);
      assert.equal(h.measure.lastOps().includes('persist_ready'), false);

      releaseTimeoutSend();
      const xferAnswer = await turnChainValue(xferTurn);
      assert.equal(xferAnswer.outcome, CORE_OK);
      assert.equal(xferAnswer.reason, RAFT_LEADERSHIP_TRANSFER_REASON.TRANSFER_REQUESTED);

      const blocked = await assertTurns(oldPort.proposeBatch(['blk-0', 'blk-1']),
        HOST_FAILURE, RAFT_LEADERSHIP_TRANSFER_REASON.TRANSFER_IN_PROGRESS);
      assert.ok(blocked.every((a) => a.retryable === true));

      h.queue.push(heldTimeoutItem);
      h.settle();
      const newLeader = h.cluster.leaderReplicaId();
      assert.ok(newLeader !== null && newLeader !== oldLeader);

      await assertTurns(oldPort.proposeBatch(['stale-0', 'stale-1']),
        CORE_REFUSED, RAFT_PROPOSAL_REFUSAL.SUBMITTING_LEADERSHIP_ENDED);

      const fresh = ['post-xfer-0', 'post-xfer-1', 'post-xfer-2'];
      await proposeBatchOk(h.cluster.node(newLeader), fresh);
      h.settle();
      for (const id of FOUNDING) {
        assert.deepEqual(h.cluster.replica(id).appliedCommands.slice(1), fresh);
      }
    } finally {
      h.dispose();
    }
  });

test('5. ConfChange (ADMIT, REMOVE voter, leader self-removal) + propose_batch', async () => {
  const timeoutNowSent = [];
  const h = createHarness({
    partitionId: 'cmp-s5', replicaIds: FOUR_VOTERS,
    onSend: ({from, to, envelope}) => {
      if (envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.TIMEOUT_NOW) {
        timeoutNowSent.push({from, to});
      }
      return undefined;
    },
  });
  try {
    const leaderId = await h.elect(FOUR_VOTERS[0]);
    const leaderPort = h.cluster.node(leaderId);
    const learnerId = 'cmp-learner';
    h.cluster.addReplica(learnerId, [...FOUR_VOTERS]);
    const learnerPeerId = h.cluster.raftPeerIdOf(learnerId);
    const removedVoterId = FOUR_VOTERS[3];
    const leaderPeerId = h.cluster.raftPeerIdOf(leaderId);

    await assertTurns([
      ...leaderPort.proposeBatch(['m-pre-0', 'm-pre-1']),
      leaderPort.proposeConfChange({
        type: RAFT_MEMBERSHIP_OPERATION.ADMIT, operationId: 'op-admit-cmp',
        replicaIdentity: learnerId, nodeId: 'node-learner',
      }),
      ...leaderPort.proposeBatch(['m-mid-0', 'm-mid-1']),
    ], CORE_OK);
    h.settle();
    assert.ok(readDurableState(h.cluster.dbFileOf(leaderId), 'cmp-s5')
      .learners.includes(learnerPeerId));

    await assertTurns([
      leaderPort.proposeConfChange({
        type: RAFT_MEMBERSHIP_OPERATION.REMOVE_PEER, operationId: 'op-rm-v',
        replicaIdentity: removedVoterId,
      }),
      ...leaderPort.proposeBatch(['m-rm-0', 'm-rm-1']),
    ], CORE_OK);
    h.settle();
    h.cluster.isolate(removedVoterId);

    const [successor, witness] = [FOUR_VOTERS[1], FOUR_VOTERS[2]];
    await stageLeaderSelfRemovalReturn(h, leaderId, successor, witness);
    const ops = h.measure(() => (h.deliver((item) => item.to === leaderId), h.measure.lastOps()));
    for (const op of [CORE_OPERATION.POLL_READY, 'apply_conf_change',
      CORE_OPERATION.ADVANCE_APPEND, 'advance_apply']) {
      assert.equal(ops.includes(op), true, `self-removal executed ${op}`);
    }
    assert.ok(timeoutNowSent.some((ev) => ev.from === leaderId));
    assert.equal(leaderPort.readStatus().role, RAFT_ROLE.FOLLOWER);
    assert.equal(readDurableState(h.cluster.dbFileOf(leaderId), 'cmp-s5')
      .voters.includes(leaderPeerId), false);

    h.cluster.heal(successor);
    h.settle();
    const surviving = [successor, witness];
    for (let r = 0; r < 20 && surviving.every((id) =>
      h.cluster.node(id).readStatus().role !== RAFT_ROLE.LEADER); r += 1) {
      h.cluster.node(witness).tick();
      h.settle();
    }
    const nextLeader = surviving.find((id) =>
      h.cluster.node(id).readStatus().role === RAFT_ROLE.LEADER);
    assert.ok(nextLeader);
    const afterSelf = ['m-after-self-0', 'm-after-self-1'];
    await proposeBatchOk(h.cluster.node(nextLeader), afterSelf);
    h.settle();
    for (const id of surviving) {
      assert.deepEqual(h.cluster.replica(id).appliedCommands.slice(-2), afterSelf);
    }
  } finally {
    h.dispose();
  }
});

test('6. snapshots (both directions): outbound fastAdvanced catchup & incoming slow FULL sync',
  async () => {
    const observer = installDurableCommitObserver();
    const catchup = [];
    const h = createHarness({
      partitionId: 'cmp-s6',
      snapshotCatchupNeededFor: (replicaId, decision) => catchup.push({replicaId, decision}),
    });
    try {
      assertFollowerIncomingSnapshotSlowFullSync(observer);
      const leaderId = await h.elect();
      const laggingId = FOUNDING[2];
      const leaderPort = h.cluster.node(leaderId);

      await proposeBatchOk(leaderPort, ['sn-0', 'sn-1', 'sn-2', 'sn-3']);
      h.settle();
      h.cluster.isolate(laggingId);
      await proposeBatchOk(leaderPort, ['sn-4', 'sn-5', 'sn-6', 'sn-7']);
      h.settle();

      const leaderStore = new RaftRsDurableStore(h.cluster.replica(leaderId).db);
      const prog = leaderStore.readDurableProgress('cmp-s6');
      assert.equal(leaderStore.compactCommittedPrefix(
        'cmp-s6', {toIndex: Number(prog.appliedIndex)}, () => undefined).changed, true);
      assert.equal((await turnChainValue(leaderPort.tick())).outcome, CORE_OK);

      h.cluster.heal(laggingId);
      const emptyBefore = readRaftDurabilityCensusSnapshot().readies.emptyCount;
      for (let r = 0; r < 12 && catchup.length === 0; r += 1) h.settleHeartbeats(leaderId, 1);
      assert.ok(catchup.length >= 1 && catchup[0].replicaId === leaderId);
      assert.ok(catchup[0].decision.leaderBoundary >= Number(prog.appliedIndex));
      assert.ok(readRaftDurabilityCensusSnapshot().readies.emptyCount > emptyBefore);

      const st = leaderPort.readStatus();
      const laggingStore = new RaftRsDurableStore(h.cluster.replica(laggingId).db);
      laggingStore.persistReady('cmp-s6', {
        hardState: {term: String(st.term), vote: st.peerId, commit: String(prog.appliedIndex)},
        snapshot: {metadata: {
          index: String(prog.appliedIndex), term: String(st.term), confState: st.confState,
        }},
        entries: [], mustSync: true,
      });
      laggingStore.putAppliedState('cmp-s6', String(prog.appliedIndex), st.confState);
      h.cluster.restart(laggingId);

      const postSnap = ['sn-post-0', 'sn-post-1', 'sn-post-2'];
      await proposeBatchOk(leaderPort, postSnap);
      h.settleHeartbeats(leaderId, 6);
      for (const id of FOUNDING) {
        assert.deepEqual(h.cluster.replica(id).appliedCommands.slice(-3), postSnap);
      }
    } finally {
      observer.uninstall();
      h.dispose();
    }
  });

test('7. persistence refusal (USER_TRANSACTION_OPEN) before batch, poll_ready, and async send',
  async () => {
    let openTxOnAsyncHb = false;
    let releaseHb = null;
    let leaderDb = null;
    const h = createHarness({
      partitionId: 'cmp-s7',
      onSend: ({from, to, envelope, queue}) => {
        if (!openTxOnAsyncHb || from !== FOUNDING[0] ||
            envelope.message.msgType !== RAFT_RS_MESSAGE_TYPE.HEARTBEAT) return undefined;
        openTxOnAsyncHb = false;
        const deferred = Promise.withResolvers();
        releaseHb = () => {
          leaderDb.exec('BEGIN');
          queue.push({from, to, envelope});
          deferred.resolve(DELIVERED_TO_PEER);
        };
        return deferred.promise;
      },
    });
    try {
      const leaderId = await h.elect();
      const leaderPort = h.cluster.node(leaderId);
      leaderDb = h.cluster.replica(leaderId).db;

      leaderDb.exec('BEGIN');
      await assertTurns(h.measure(() => leaderPort.proposeBatch(['tx-ref-0', 'tx-ref-1'])),
        HOST_FAILURE, RUNTIME_REASON.USER_TRANSACTION_OPEN);
      assert.deepEqual(h.entries, []);
      leaderDb.exec('ROLLBACK');

      let arm = true;
      setCoreFaultInjector((groupId, op) => {
        if (arm && groupId === 'cmp-s7' && op === CORE_OPERATION.PROPOSE_BATCH) {
          arm = false;
          leaderDb.exec('BEGIN');
        }
      });
      await assertTurns(h.measure(() => leaderPort.proposeBatch(['tx-def-0', 'tx-def-1'])),
        CORE_OK, RUNTIME_REASON.READY_DEFERRED);
      setCoreFaultInjector(null);
      assert.equal(h.entries.some((e) => e.operation === CORE_OPERATION.POLL_READY), false);
      leaderDb.exec('ROLLBACK');
      assert.equal((await turnChainValue(leaderPort.tick())).outcome, CORE_OK);
      h.settle();
      assert.deepEqual(h.cluster.replica(leaderId).appliedCommands, ['tx-def-0', 'tx-def-1']);

      const hbTicks = tuningOf(h.cluster.replica(leaderId).request.timing).heartbeatTick;
      openTxOnAsyncHb = true;
      const {turn: hbTurn} = tickUntilPending(leaderPort, hbTicks * 2);
      assert.ok(releaseHb !== null);
      releaseHb();
      assert.equal((await turnChainValue(hbTurn)).outcome, CORE_OK);
      assert.equal(leaderDb.inTransaction, true);
      const nextRefused = await turnChainValue(leaderPort.tick());
      assert.equal(nextRefused.outcome, HOST_FAILURE);
      assert.equal(nextRefused.reason, RUNTIME_REASON.USER_TRANSACTION_OPEN);
      leaderDb.exec('ROLLBACK');

      await proposeBatchOk(leaderPort, ['tx-ok-0', 'tx-ok-1']);
      h.settle();
      assert.deepEqual(h.cluster.replica(leaderId).appliedCommands.slice(-2), ['tx-ok-0', 'tx-ok-1']);
    } finally {
      h.dispose();
    }
  });

test('8. application failure mid-batch rolls back tx, halts before advance, and recovers',
  async () => {
    let failTarget = 'af-1';
    let rollbackCalls = 0;
    let afterCommitCalls = 0;
    const h = createHarness({
      partitionId: 'cmp-s8',
      wrapDatabase: (replicaId, db) => {
        configureWalNormal(replicaId, db);
        db.exec('CREATE TABLE IF NOT EXISTS app_rows (val TEXT PRIMARY KEY)');
        return db;
      },
      applyFor: (replicaId, command, {effects}) => {
        if (replicaId !== FOUNDING[0] || typeof command !== 'string') return;
        h.cluster.replica(replicaId).db.prepare('INSERT INTO app_rows (val) VALUES (?)').run(command);
        if (command === failTarget) {
          failTarget = null;
          throw new Error('mid-batch-apply-boom');
        }
        effects.afterCommit.push(() => {
          afterCommitCalls += 1;
        });
      },
      afterRollbackFor: (replicaId) => {
        if (replicaId === FOUNDING[0]) rollbackCalls += 1;
      },
    });
    try {
      const leaderId = await h.elect();
      const leaderPort = h.cluster.node(leaderId);
      const batch = ['af-0', 'af-1', 'af-2', 'af-3'];
      await proposeBatchOk(leaderPort, batch);
      h.deliver((item) => item.to !== leaderId);
      for (const ack of h.queue.splice(0).filter((item) => item.to === leaderId)) {
        leaderPort.step(ack.envelope);
      }

      const appliedBefore = readDurableState(h.cluster.dbFileOf(leaderId), 'cmp-s8').applied;
      const failedTurn = h.measure(() => turnChainValue(leaderPort.tick()));
      const failedOps = h.measure.lastOps();
      assert.equal(failedTurn.outcome, HOST_FAILURE);
      assert.equal(failedTurn.recoveryRequired, true);
      assert.equal(rollbackCalls, 1);
      assert.equal(afterCommitCalls, 0);
      assert.equal(failedOps.includes(CORE_OPERATION.ADVANCE_APPEND), false);
      assert.equal(failedOps.includes('advance_apply'), false);
      assert.deepEqual(h.cluster.replica(leaderId).db.prepare('SELECT val FROM app_rows').all(), []);
      assert.equal(readDurableState(h.cluster.dbFileOf(leaderId), 'cmp-s8').applied, appliedBefore);

      const recovered = h.measure(() => turnChainValue(leaderPort.tick()));
      assert.equal(recovered.outcome, CORE_OK);
      assert.equal(h.entries.some((e) => e.operation === CORE_OPERATION.POLL_READY ||
        e.operation === CORE_OPERATION.TICK_AND_POLL_READY), true);
      const rowsAfter = h.cluster.replica(leaderId).db
        .prepare('SELECT val FROM app_rows ORDER BY val').all().map((r) => r.val);
      assert.deepEqual(rowsAfter, batch);
      assert.equal(afterCommitCalls, 4);
    } finally {
      h.dispose();
    }
  });

async function verifyGenerationChangeDuringAsyncSend(kind) {
  const partitionId = `cmp-s9-${kind}`;
  let armed = false;
  let releasePending = null;
  const h = createHarness({
    partitionId,
    onSend: ({from, to, envelope, queue}) => {
      if (!armed || from !== FOUNDING[0]) return undefined;
      const matches = kind === 'fast' ?
        envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT :
        (envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
          envelope.message.entries.length > 0);
      if (!matches) return undefined;
      armed = false;
      const deferred = Promise.withResolvers();
      releasePending = () => {
        queue.push({from, to, envelope});
        deferred.resolve(DELIVERED_TO_PEER);
      };
      return deferred.promise;
    },
  });
  const origConsoleError = console.error;
  let unsub = null;
  try {
    const leaderId = await h.elect();
    const leaderPort = h.cluster.node(leaderId);
    let statusAfterTrap = 0;
    let counting = false;
    unsub = leaderPort.subscribe(RAFT_EVENT.STATUS_CHANGED, () => {
      if (counting) statusAfterTrap += 1;
    });

    armed = true;
    const pendingTurns = kind === 'fast' ?
      [tickUntilPending(leaderPort,
        tuningOf(h.cluster.replica(leaderId).request.timing).heartbeatTick * 2).turn] :
      leaderPort.proposeBatch(['gen-slow-0', 'gen-slow-1']);
    assert.ok(releasePending !== null && !pendingTurns[0].settled);

    console.error = () => undefined;
    setCoreFaultInjector((groupId, op) => {
      if (groupId === partitionId && op === CORE_OPERATION.TICK_AND_POLL_READY) {
        setCoreFaultInjector(null);
        throw new globalThis.WebAssembly.RuntimeError(`s9-${kind}-trap`);
      }
    });
    assert.equal((await turnChainValue(h.cluster.node(FOUNDING[1]).tick())).outcome, CORE_FATAL);

    const staleCoreOps = [];
    setActualCoreEntryObserver((obs) => {
      if (obs.groupId === partitionId) staleCoreOps.push(obs.operation);
    });
    counting = true;
    releasePending();
    await assertTurns(pendingTurns, HOST_FAILURE, RUNTIME_REASON.GENERATION_CHANGED);
    counting = false;
    setActualCoreEntryObserver(null);
    console.error = origConsoleError;
    assert.equal(statusAfterTrap, 0);
    assert.deepEqual(staleCoreOps, []);
  } finally {
    console.error = origConsoleError;
    unsub?.();
    h.dispose();
  }
}

test('9. runtime generation change during async sendMessages (fastAdvanced & slow-path)',
  async () => {
    await verifyGenerationChangeDuringAsyncSend('fast');
    await verifyGenerationChangeDuringAsyncSend('slow');
  });

test('10. restart (follower + leader) after propose_batch + ConfChange + fastAdvanced ticks',
  async () => {
    const h = createHarness({partitionId: 'cmp-s10'});
    try {
      const leaderId = await h.elect();
      const followerId = FOUNDING[1];
      const learnerId = 'cmp-s10-learner';
      const leaderPort = h.cluster.node(leaderId);
      h.cluster.addReplica(learnerId, [...FOUNDING]);
      const learnerPeerId = h.cluster.raftPeerIdOf(learnerId);

      const preBatch = ['rs-pre-0', 'rs-pre-1', 'rs-pre-2', 'rs-pre-3'];
      await assertTurns([
        ...leaderPort.proposeBatch(preBatch),
        leaderPort.proposeConfChange({
          type: RAFT_MEMBERSHIP_OPERATION.ADMIT, operationId: 'op-admit-s10',
          replicaIdentity: learnerId, nodeId: 'node-s10-learner',
        }),
      ], CORE_OK);
      h.settle();
      h.settleHeartbeats(leaderId, 4);
      const allFour = [...FOUNDING, learnerId];
      for (const id of allFour) assert.deepEqual(h.cluster.replica(id).appliedCommands, preBatch);

      h.cluster.restart(followerId);
      h.cluster.restart(leaderId);
      assert.deepEqual(h.cluster.replica(followerId).appliedCommands, []);
      assert.deepEqual(h.cluster.replica(leaderId).appliedCommands, []);

      const elecTicks = tuningOf(h.cluster.replica(FOUNDING[2]).request.timing).electionTick;
      for (let t = 0; t < elecTicks * 2 && h.cluster.leaderReplicaId() === null; t += 1) {
        h.cluster.node(FOUNDING[2]).tick();
        h.settle();
      }
      const newLeader = h.cluster.leaderReplicaId();
      assert.ok(newLeader !== null);

      const postBatch = ['rs-post-0', 'rs-post-1', 'rs-post-2'];
      await proposeBatchOk(h.cluster.node(newLeader), postBatch);
      h.settleHeartbeats(newLeader, 4);

      const expectedApplied = readDurableState(h.cluster.dbFileOf(newLeader), 'cmp-s10').applied;
      for (const id of allFour) {
        const durable = readDurableState(h.cluster.dbFileOf(id), 'cmp-s10');
        assert.equal(durable.commit, expectedApplied);
        assert.equal(durable.applied, expectedApplied);
        assert.ok(durable.learners.includes(learnerPeerId));
      }
      assert.deepEqual(h.cluster.replica(followerId).appliedCommands, postBatch);
      assert.deepEqual(h.cluster.replica(leaderId).appliedCommands, postBatch);
    } finally {
      h.dispose();
    }
  });
