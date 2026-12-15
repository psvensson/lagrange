// Deterministic 3-replica falsifier suite for Canonical Quorum-Backed ReadIndex
// and Read Authority (Increment 1).
//
// Proves:
//   1. Positive controls: RF3 quorum readIndex + SQLite row read (and 1-WASM-
//      crossing / 0-SQLite-tx fast path on ReadState Ready), RF1 singleton
//      resolves synchronously in 1 turn with 0 heartbeats, and invalid inputs
//      / follower calls refuse closed.
//   2. Deposed / partitioned stale leader falsifier: old leader A partitioned
//      from {B, C} BEFORE check_quorum expires (while observeCurrentAuthority()
//      STILL reports LEADER) refuses readIndex closed (QUORUM_UNAVAILABLE),
//      never serves stale v1, while B commits and serves v2; healing mid-
//      readIndex settles A immediately with AUTHORITY_LOST.
//   3. New leader before commit_to_current_term() refuses immediately with
//      CURRENT_TERM_NOT_COMMITTED, then succeeds once current term commits.
//   4. Delayed local apply (certifiedReadIndex > appliedIndex) stays pending
//      until local apply finishes and observes row N; deposed mid-apply fails
//      closed with AUTHORITY_LOST.
//   5. Stale pooled SQLite read view rejection: pre-barrier WAL snapshot fails
//      closed with READ_VIEW_UNAVAILABLE (STALE_READ_VIEW_BELOW_BARRIER),
//      closes & evicts the handle (never returns it to pool), while a fresh
//      view succeeds with certified barrier provenance and sees row N.
//   6. Dropped 1st context-bearing heartbeat (next heartbeat tick retries and
//      succeeds), duplicated MsgHeartbeatResponse (idempotent), concurrent
//      readIndex coalescing, AbortSignal cancel + late response ignored, port
//      close & runtime replacement (INCARNATION_CHANGED), and single-shot
//      linearizable answerLeaderQualifiedRead witness (positive + stale-leader
//      refusal without fallback).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import Database from 'better-sqlite3';

import {
  LEADER_READ_REQUEST_FIELD,
  OWNER_FACT_UNAVAILABLE_REASON,
  leaderReadWitnessRefusal,
  linearizableReadOf,
} from '../../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {
  diffRaftDurabilityCensusSnapshots,
  readRaftDurabilityCensusSnapshot,
} from '../../../src/diagnostics/raft-durability-census.js';
import {PartitionService} from '../../../src/partition/partition-service.js';
import {
  PARTITION_SERVICE_OPERATION,
  PARTITION_SERVICE_VALUE,
} from '../../../src/partition/partition-service-constants.js';
import {QUERY_RESULT_REQUEST_FIELD} from '../../../src/query/query-result-budget.js';
import {decodeTypedRowSet} from '../../../src/query/sql-value-codec.js';
import {RAFT_ROLE} from '../../../src/raft/constants.js';
import {genesisStamp} from '../../../src/raft/raft-committed-membership-stamp.js';
import {
  RAFT_OPERATION,
  RAFT_OPERATION_OUTCOME,
  RAFT_READ_INDEX_REFUSAL,
} from '../../../src/raft/raft-operation-port-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../../src/raft/raft-rs-ingress-constants.js';
import {RaftRsDurableStore} from '../../../src/raft/raft-rs-durable-store.js';
import {
  createReadIndexState,
  executeReadIndexCommand,
  startReadIndexCommand,
} from '../../../src/raft/raft-rs-read-index.js';
import {
  setActualCoreEntryObserver,
  setCoreFaultInjector,
} from '../../../src/raft/raft-rs-runtime-owner.js';
import {
  CORE_OPERATION,
  HEALTHY,
  USABLE,
} from '../../../src/raft/raft-rs-runtime-owner-constants.js';
import {tuningOf} from '../../../src/raft/raft-rs-runtime-tuning.js';
import {settledTurn, turnChainValue} from '../../../src/raft/raft-rs-turn-answer.js';
import {READ_VIEW_BARRIER_REASON} from '../../../src/service/call-shard-read-view-accounting.js';
import {PAGED_EXECUTION_ERROR_CODE} from '../../../src/service/call-shard-read-view-cursor.js';
import {createShardReadViewManager} from '../../../src/service/call-shard-read-view-manager.js';
import {VirtualTimeSource} from '../../../src/time/time-source.js';
import {buildDeliveryEnvelope} from '../../../src/transport/transport-semantic-outcome.js';
import {
  DELIVERED_TO_PEER,
  PartitionNodeCluster,
} from './partition-node-cluster.js';

const {CORE_OK, CORE_REFUSED} = RAFT_OPERATION_OUTCOME;
const PARTITION_ID = 'read-index-auth-p1';
const REPLICA_A = 'ri-a';
const REPLICA_B = 'ri-b';
const REPLICA_C = 'ri-c';
const RF3_REPLICAS = Object.freeze([REPLICA_A, REPLICA_B, REPLICA_C]);
const SETTLE_LIMIT = 400;
const KV_DDL = 'CREATE TABLE IF NOT EXISTS kv (id INTEGER PRIMARY KEY, val TEXT NOT NULL)';
const KV_UPSERT = 'INSERT OR REPLACE INTO kv (id, val) VALUES (?, ?)';
const KV_SELECT = 'SELECT val FROM kv WHERE id = ?';
const KV_SCHEMA = Object.freeze({
  columns: Object.freeze([
    Object.freeze({name: 'id', type: 'INTEGER', primaryKey: true}),
    Object.freeze({name: 'val', type: 'TEXT', notNull: true}),
  ]),
});

function trackPromise(promise) {
  const state = {settled: false, value: null};
  promise.then((value) => {
    state.settled = true;
    state.value = value;
  });
  return state;
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createRf3Harness({onSend = null, replicaIds = RF3_REPLICAS} = {}) {
  const clock = new VirtualTimeSource({startMs: 1000});
  const queue = [];
  const partitioned = new Set();
  const coreEntries = [];
  let measuring = false;
  const cluster = new PartitionNodeCluster({
    partitionId: PARTITION_ID,
    replicaIds,
    substrateFor: () => ({timeSource: clock}),
    applyFor: (replicaId, command) => {
      if (command?.kind === 'kv') {
        const db = cluster.replica(replicaId).db;
        db.prepare(KV_UPSERT).run(command.id, command.val);
      }
    },
    sendFor: (from, address, envelope) => {
      const to = cluster.replicaIdOf(address);
      if (partitioned.has(from) || partitioned.has(to)) {
        return DELIVERED_TO_PEER;
      }
      if (onSend) {
        const override = onSend({from, to, envelope, cluster, queue});
        if (override !== undefined) return override;
      }
      queue.push({from, to, envelope});
      return DELIVERED_TO_PEER;
    },
  });
  for (const id of replicaIds) {
    cluster.replica(id).db.exec(KV_DDL);
  }
  setActualCoreEntryObserver((obs) => {
    if (measuring) coreEntries.push(obs);
  });

  const readKv = (replicaId, key) =>
    cluster.replica(replicaId).db.prepare(KV_SELECT).get(key)?.val ?? null;

  const deliver = (predicate = () => true) => {
    const selected = [];
    const kept = [];
    for (const item of queue.splice(0)) {
      (predicate(item) ? selected : kept).push(item);
    }
    queue.push(...kept);
    for (const item of selected) {
      if (partitioned.has(item.from) || partitioned.has(item.to)) continue;
      cluster.node(item.to).step(item.envelope);
    }
    clock.advance(0);
    return selected;
  };

  const settle = () => {
    for (let round = 0; round < SETTLE_LIMIT; round += 1) {
      if (queue.length === 0) return;
      deliver();
    }
    throw new Error('read-index harness did not settle');
  };

  const expireFollowerLeases = async (replicaIdsToTick) => {
    const timing = cluster.replica(replicaIdsToTick[0]).request.timing;
    const electionTicks = tuningOf(timing).electionTick;
    for (let i = 0; i < electionTicks + 2; i += 1) {
      for (const id of replicaIdsToTick) {
        await turnChainValue(cluster.node(id).tick());
      }
      queue.length = 0;
    }
  };

  const elect = async (leaderId) => {
    await turnChainValue(cluster.node(leaderId).campaign());
    settle();
    const hbTicks = tuningOf(cluster.replica(leaderId).request.timing).heartbeatTick;
    for (let i = 0; i < hbTicks; i += 1) {
      await turnChainValue(cluster.node(leaderId).tick());
    }
    settle();
    assert.equal(cluster.node(leaderId).readStatus().role, RAFT_ROLE.LEADER);
  };

  const commitKv = async (leaderId, id, val) => {
    const res = await turnChainValue(cluster.node(leaderId).propose({kind: 'kv', id, val}));
    assert.equal(res.outcome, CORE_OK);
    settle();
  };

  const tickHeartbeats = async (replicaId, rounds = 1) => {
    const hbTicks = tuningOf(cluster.replica(replicaId).request.timing).heartbeatTick;
    for (let r = 0; r < rounds; r += 1) {
      for (let i = 0; i < hbTicks; i += 1) {
        await turnChainValue(cluster.node(replicaId).tick());
      }
    }
  };

  const measure = (fn) => {
    coreEntries.length = 0;
    measuring = true;
    try {
      return fn();
    } finally {
      measuring = false;
    }
  };

  const dispose = () => {
    setActualCoreEntryObserver(null);
    setCoreFaultInjector(null);
    cluster.dispose();
  };

  return {
    cluster, clock, queue, partitioned, coreEntries, readKv, deliver, settle,
    elect, expireFollowerLeases, commitKv, tickHeartbeats, measure, dispose,
  };
}

test('1. positive controls: RF3 quorum readIndex + SQLite read (fast path), RF1 singleton 1-turn, and input/follower refusals',
  async () => {
    const rf3 = createRf3Harness();
    try {
      await rf3.elect(REPLICA_A);
      await rf3.commitKv(REPLICA_A, 1, 'v1');
      assert.equal(rf3.readKv(REPLICA_A, 1), 'v1');

      // Malformed requests & follower refusal fail closed immediately.
      const malformed = [
        null, {}, {timeoutMs: 0}, {timeoutMs: -5}, {timeoutMs: 1.5}, {timeoutMs: 100, signal: {}},
      ];
      for (const bad of malformed) {
        const res = await turnChainValue(
          rf3.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX](bad));
        assert.equal(res.outcome, CORE_REFUSED);
        assert.equal(res.reason, RAFT_READ_INDEX_REFUSAL.MALFORMED_REQUEST);
      }
      const followerRes = await turnChainValue(
        rf3.cluster.node(REPLICA_B)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 500}));
      assert.equal(followerRes.outcome, CORE_REFUSED);
      assert.equal(followerRes.reason, RAFT_READ_INDEX_REFUSAL.NOT_LEADER);

      // RF3 quorum ReadIndex: sends context-bearing heartbeats, quorum replies
      // fast-advance on the 1-WASM-crossing / 0-SQLite-tx fast path!
      const turn = rf3.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 500});
      assert.equal(turn.settled, false, 'RF3 readIndex waits for quorum heartbeat confirmation');
      const hbEnvelopes = rf3.queue.filter(
        (m) => m.from === REPLICA_A &&
          m.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT,
      );
      assert.equal(
        hbEnvelopes.length, 2, 'leader broadcast context-bearing heartbeats to both followers');
      assert.ok(hbEnvelopes.every((m) => Boolean(m.envelope.message.context)),
        'every readIndex heartbeat carries non-empty wire rctx');

      // Deliver heartbeats to followers -> followers reply with matching context.
      rf3.deliver((m) => m.to !== REPLICA_A);
      const censusBefore = readRaftDurabilityCensusSnapshot();
      rf3.measure(() => {
        rf3.deliver((m) => m.to === REPLICA_A);
      });
      const censusDiff = diffRaftDurabilityCensusSnapshots(
        readRaftDurabilityCensusSnapshot(), censusBefore);
      assert.equal(censusDiff.sync.commitCount, 0,
        'pure ReadState confirmation Ready performs 0 SQLite syncs');
      assert.ok(
        rf3.coreEntries.some((e) => e.operation === CORE_OPERATION.POLL_READY) &&
        !rf3.coreEntries.some((e) => e.operation === CORE_OPERATION.TAKE_READY),
        'pure ReadState confirmation Ready stayed on fused poll_ready fast path',
      );

      const barrier = await turnChainValue(turn);
      assert.equal(barrier.outcome, CORE_OK);
      assert.equal(Object.isFrozen(barrier), true);
      assert.equal(barrier.groupId, PARTITION_ID);
      assert.equal(barrier.replicaIdentity, REPLICA_A);
      assert.equal(barrier.term, rf3.cluster.node(REPLICA_A).readStatus().term);
      assert.ok(barrier.readIndex >= 2);
      assert.ok(barrier.appliedIndex >= barrier.readIndex);
      assert.equal(barrier.confState.voters.length, 3);
      assert.equal(rf3.readKv(REPLICA_A, 1), 'v1');
    } finally {
      rf3.dispose();
    }

    // RF1 singleton resolves synchronously in 1 turn with 0 heartbeats.
    const rf1 = createRf3Harness({replicaIds: [REPLICA_A]});
    try {
      await rf1.elect(REPLICA_A);
      await rf1.commitKv(REPLICA_A, 1, 'solo-v1');
      rf1.queue.length = 0;
      const soloTurn = rf1.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 500});
      assert.equal(soloTurn.settled, true, 'RF1 singleton resolves synchronously in 1 turn');
      assert.equal(soloTurn.result.outcome, CORE_OK);
      assert.equal(rf1.queue.length, 0, 'RF1 singleton sends 0 heartbeats');
      assert.equal(rf1.readKv(REPLICA_A, 1), 'solo-v1');
    } finally {
      rf1.dispose();
    }
  });

test('2. deposed / partitioned stale leader falsifier: fails closed while observeCurrentAuthority still says LEADER, and healing mid-readIndex settles AUTHORITY_LOST',
  async () => {
    const h = createRf3Harness();
    try {
      await h.elect(REPLICA_A);
      await h.commitKv(REPLICA_A, 1, 'v1');
      const oldTerm = h.cluster.node(REPLICA_A).readStatus().term;
      assert.equal(h.readKv(REPLICA_A, 1), 'v1');
      assert.equal(h.readKv(REPLICA_B, 1), 'v1');

      // Partition A from {B, C} BEFORE A's check_quorum expires (do NOT tick A!).
      h.partitioned.add(REPLICA_A);
      h.queue.length = 0;

      // Expire B and C's follower check_quorum lease on A, then elect B at term+1
      // in {B, C} and commit v2 on B (while A has never ticked and still leads!).
      await h.expireFollowerLeases([REPLICA_B, REPLICA_C]);
      await h.elect(REPLICA_B);
      const newTerm = h.cluster.node(REPLICA_B).readStatus().term;
      assert.ok(newTerm > oldTerm, 'B elected at strictly higher term');
      await h.commitKv(REPLICA_B, 1, 'v2');
      assert.equal(h.readKv(REPLICA_B, 1), 'v2');
      assert.equal(h.readKv(REPLICA_A, 1), 'v1', 'stale partitioned A still has v1 locally');

      // Critical falsifier precondition: A's local observeCurrentAuthority STILL claims LEADER!
      const staleAuth = h.cluster.node(REPLICA_A)[RAFT_OPERATION.OBSERVE_CURRENT_AUTHORITY]();
      assert.equal(staleAuth.outcome, CORE_OK);
      assert.equal(staleAuth.role, RAFT_ROLE.LEADER,
        'local authority observation alone still believes partitioned A is LEADER');

      // A.readIndex MUST fail closed (QUORUM_UNAVAILABLE), NEVER return stale v1!
      const staleReadTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 250});
      assert.equal(staleReadTurn.settled, false);
      h.clock.advance(250);
      const staleRead = await turnChainValue(staleReadTurn);
      assert.equal(staleRead.outcome, CORE_REFUSED);
      assert.equal(staleRead.reason, RAFT_READ_INDEX_REFUSAL.QUORUM_UNAVAILABLE);

      // Meanwhile new leader B confirms quorum and reads v2.
      const freshTurn = h.cluster.node(REPLICA_B)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 500});
      h.settle();
      const freshBarrier = await turnChainValue(freshTurn);
      assert.equal(freshBarrier.outcome, CORE_OK);
      assert.equal(freshBarrier.term, newTerm);
      assert.equal(h.readKv(REPLICA_B, 1), 'v2');

      // Heal partition mid-readIndex on A (while A STILL thinks it leads):
      // B's higher-term heartbeat deposes A -> A settles AUTHORITY_LOST immediately!
      assert.equal(h.cluster.node(REPLICA_A).readStatus().role, RAFT_ROLE.LEADER);
      const midHealTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 5000});
      assert.equal(midHealTurn.settled, false);
      h.partitioned.delete(REPLICA_A);
      await h.tickHeartbeats(REPLICA_B, 1);
      h.settle();
      const midHealRes = await turnChainValue(midHealTurn);
      assert.equal(midHealRes.outcome, CORE_REFUSED);
      assert.equal(midHealRes.reason, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST);
      assert.equal(h.cluster.node(REPLICA_A).readStatus().role, RAFT_ROLE.FOLLOWER);
    } finally {
      h.dispose();
    }
  });

test('3. new leader before commit_to_current_term() refuses CURRENT_TERM_NOT_COMMITTED, then succeeds after no-op commits',
  async () => {
    const h = createRf3Harness();
    try {
      await turnChainValue(h.cluster.node(REPLICA_A).campaign());
      // Complete PreVote + Vote rounds while holding the term-1 no-op MsgAppend.
      for (let round = 0; round < 6; round += 1) {
        h.deliver((m) =>
          m.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.REQUEST_PRE_VOTE ||
          m.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.REQUEST_PRE_VOTE_RESPONSE ||
          m.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE ||
          m.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE_RESPONSE);
      }

      // A is now LEADER in term 1, but its term-1 no-op MsgAppend has NOT been acked yet!
      assert.equal(h.cluster.node(REPLICA_A).readStatus().role, RAFT_ROLE.LEADER);
      assert.equal(
        h.cluster.node(REPLICA_A)[RAFT_OPERATION.OBSERVE_CURRENT_AUTHORITY]().currentTermApplied,
        false,
      );

      const earlyTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 500});
      assert.equal(earlyTurn.settled, true, 'uncommitted current term refuses synchronously');
      assert.equal(earlyTurn.result.outcome, CORE_REFUSED);
      assert.equal(earlyTurn.result.reason, RAFT_READ_INDEX_REFUSAL.CURRENT_TERM_NOT_COMMITTED);

      // Now let the term-1 no-op replicate and commit -> readIndex succeeds.
      h.settle();
      const okTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 500});
      h.settle();
      const okRes = await turnChainValue(okTurn);
      assert.equal(okRes.outcome, CORE_OK);
    } finally {
      h.dispose();
    }
  });

test('4. delayed local apply (readIndex > appliedIndex) stays pending until applied and observes row N; deposed mid-apply fails AUTHORITY_LOST',
  async () => {
    let pauseNextCommitSend = false;
    let releaseSend = null;
    const h = createRf3Harness({
      onSend: ({from, to, envelope, queue}) => {
        if (pauseNextCommitSend && from === REPLICA_A &&
            envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
            BigInt(envelope.message.commit ?? '0') >= 3n) {
          pauseNextCommitSend = false;
          const deferred = Promise.withResolvers();
          releaseSend = () => {
            queue.push({from, to, envelope});
            deferred.resolve(DELIVERED_TO_PEER);
          };
          return deferred.promise;
        }
        return undefined;
      },
    });
    try {
      await h.elect(REPLICA_A);
      await h.commitKv(REPLICA_A, 1, 'v1');
      const appliedBefore = h.cluster.node(REPLICA_A).readStatus().appliedIndex;

      // Propose row 2 (index = appliedBefore + 1), replicate to followers, hold acks.
      const prop = await turnChainValue(h.cluster.node(REPLICA_A).propose({kind: 'kv', id: 2, val: 'row-N'}));
      assert.equal(prop.outcome, CORE_OK);
      h.deliver((m) => m.to !== REPLICA_A);
      const appendAcks = h.queue.splice(0);
      assert.ok(appendAcks.length >= 2);

      // Issue readIndex BEFORE A steps the appendAcks so the ReadState and
      // committedEntries land in the same apply window (or certifiedReadIndex = N).
      // First step appendAcks with send paused BEFORE applyEntries executes!
      pauseNextCommitSend = true;
      for (const ack of appendAcks) {
        h.cluster.node(REPLICA_A).step(ack.envelope);
      }
      // Also enqueue a readIndex right now (queued while A's commit Ready is paused pre-apply).
      h.clock.advance(0);
      await flushMicrotasks();
      assert.ok(releaseSend !== null, 'commit Ready paused before applyEntries');
      assert.equal(h.cluster.node(REPLICA_A).readStatus().appliedIndex, appliedBefore,
        'appliedIndex has not advanced to N while paused pre-apply');

      // Queue readIndex while paused; it MUST NOT resolve until apply completes!
      const delayedTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 2000});
      const tracked = trackPromise(turnChainValue(delayedTurn));
      await flushMicrotasks();
      assert.equal(tracked.settled, false, 'readIndex remains pending while apply is paused');

      // Release apply -> appliedIndex advances to N, heartbeats confirm quorum,
      // and readIndex settles with appliedIndex >= readIndex and sees row-N!
      releaseSend();
      await flushMicrotasks();
      h.settle();
      const barrier = await turnChainValue(delayedTurn);
      assert.equal(barrier.outcome, CORE_OK);
      assert.equal(barrier.readIndex, appliedBefore + 1);
      assert.ok(barrier.appliedIndex >= barrier.readIndex);
      assert.equal(h.readKv(REPLICA_A, 2), 'row-N');

      // Part B: Deposed mid-apply -> fails AUTHORITY_LOST!
      // Start a readIndex, get quorum ReadState while an entry is still unapplied
      // by pausing commit send on row 3 AND simultaneously delivering higher-term
      // vote/heartbeat from B before apply completes.
      const appliedBeforeDepose = h.cluster.node(REPLICA_A).readStatus().appliedIndex;
      await turnChainValue(h.cluster.node(REPLICA_A).propose({kind: 'kv', id: 3, val: 'row-3'}));
      h.deliver((m) => m.to !== REPLICA_A);
      const row3Acks = h.queue.splice(0);

      // Start readIndex & collect follower heartbeat acks for A.
      const deposeReadTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX](
        {timeoutMs: 5000});
      h.deliver((m) => m.to !== REPLICA_A);
      const hbAcks = h.queue.splice(0);
      assert.ok(hbAcks.length >= 2);

      // Now pause A's commit broadcast before applyEntries, feed BOTH row3Acks
      // and hbAcks (so ReadState certifies while row 3 is still pre-apply!), then
      // partition A, elect B at term+1, and enqueue B's higher-term heartbeat onto A
      // BEFORE releasing apply!
      pauseNextCommitSend = true;
      for (const ack of [...row3Acks, ...hbAcks]) {
        h.cluster.node(REPLICA_A).step(ack.envelope);
      }
      h.clock.advance(0);
      await flushMicrotasks();
      assert.equal(h.cluster.node(REPLICA_A).readStatus().appliedIndex, appliedBeforeDepose);

      // Elect B at term+1 among {B, C} and enqueue B's higher-term heartbeat on A.
      h.partitioned.add(REPLICA_A);
      await h.expireFollowerLeases([REPLICA_B, REPLICA_C]);
      await h.elect(REPLICA_B);
      h.partitioned.delete(REPLICA_A);
      await h.tickHeartbeats(REPLICA_B, 1);
      const higherTermHb = h.queue.find(
        (m) => m.from === REPLICA_B && m.to === REPLICA_A &&
          m.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT,
      );
      assert.ok(higherTermHb, 'new leader B emitted higher-term heartbeat to A');
      h.cluster.node(REPLICA_A).step(higherTermHb.envelope);

      // Release A's paused send -> higher-term inbound is already queued on A,
      // so A MUST refuse to certify and settle AUTHORITY_LOST!
      releaseSend();
      await flushMicrotasks();
      h.settle();
      const deposedRes = await turnChainValue(deposeReadTurn);
      assert.equal(deposedRes.outcome, CORE_REFUSED);
      assert.equal(deposedRes.reason, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST);
    } finally {
      h.dispose();
    }
  });

test('5. stale pooled SQLite read view rejection: evicts/closes stale pre-barrier handle (never returns to pool), fresh view sees row N',
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-index-view-'));
    const dbPath = path.join(tmpDir, 'shard.sqlite');
    const writerDb = new Database(dbPath);
    writerDb.pragma('journal_mode = WAL');
    const durableStore = new RaftRsDurableStore(writerDb);
    const confState = {voters: ['1'], learners: [], votersOutgoing: [], learnersNext: [], autoLeave: false};
    writerDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT NOT NULL);');
    writerDb.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run(1, 'v3');
    durableStore.putBootstrapAppliedState(PARTITION_ID, confState, {
      bootstrapIndex: '0', admissionIndex: '0', membershipGenerationIndex: '0',
    });
    durableStore.persistReady(PARTITION_ID, {
      hardState: {term: '1', vote: '1', commit: '3'},
      entries: [{term: '1', index: '3', entryType: 0, data: null}],
    });
    durableStore.putAppliedState(PARTITION_ID, '3', confState);

    const partitionService = {
      partitionId: PARTITION_ID,
      replicaId: REPLICA_A,
      dbPath,
      storageIncarnationId: 'inc-barrier-1',
      checkpointGeneration: 1,
      db: writerDb,
    };

    const openedHandles = [];
    let advanceDbAfterPin = false;
    const mgr = createShardReadViewManager({
      maxIdleReaders: 4,
      reapIntervalMs: 0,
      onSnapshotStage: (stage, info) => {
        if (stage === 'after_open') {
          openedHandles.push(info.readerDb);
        }
        // Simulate a pooled reader pinning WAL snapshot at applied=3 right before
        // writer commits applied=5 (row N), proving pre-barrier WAL snapshot rejection!
        if (stage === 'after_pin' && advanceDbAfterPin) {
          advanceDbAfterPin = false;
          writerDb.prepare('INSERT INTO items (id, val) VALUES (?, ?)').run(2, 'row-N');
          durableStore.persistReady(PARTITION_ID, {
            hardState: {term: '1', vote: '1', commit: '5'},
            entries: [{term: '1', index: '5', entryType: 0, data: null}],
          });
          durableStore.putAppliedState(PARTITION_ID, '5', confState);
        }
      },
    });
    try {
      // Seed the reader pool with one idle handle by acquiring & releasing a plain view.
      const warmView = await mgr.acquireReadView({
        invocationId: 'inv-warm',
        partitionId: PARTITION_ID,
        partitionService,
        statement: 'SELECT id, val FROM items ORDER BY id ASC',
        keyColumns: ['id'],
        deferReaper: true,
      });
      mgr.releaseReadView(warmView.readViewId);
      assert.equal(mgr.stats().readerPool.idleCount, 1, 'warm handle returned to pool');
      const pooledHandle = openedHandles[0];
      assert.equal(pooledHandle.open, true);

      // Invalid / unsettled / foreign / unsafe-integer readBarriers are rejected before touching pool.
      const invalidBarriers = [
        ['unsettled outcome', PARTITION_ID, partitionService, {
          outcome: CORE_REFUSED, groupId: PARTITION_ID, replicaIdentity: REPLICA_A,
          readIndex: 5, appliedIndex: 5, term: 1,
        }],
        ['foreign group', PARTITION_ID, partitionService, {
          outcome: CORE_OK, groupId: 'other-partition', replicaIdentity: REPLICA_A,
          readIndex: 5, appliedIndex: 5, term: 1,
        }],
        ['foreign replica', PARTITION_ID, partitionService, {
          outcome: CORE_OK, groupId: PARTITION_ID, replicaIdentity: REPLICA_B,
          readIndex: 5, appliedIndex: 5, term: 1,
        }],
        ['missing replicaIdentity', PARTITION_ID, partitionService, {
          outcome: CORE_OK, groupId: PARTITION_ID,
          readIndex: 5, appliedIndex: 5, term: 1,
        }],
        ['empty replicaIdentity', PARTITION_ID, partitionService, {
          outcome: CORE_OK, groupId: PARTITION_ID, replicaIdentity: '',
          readIndex: 5, appliedIndex: 5, term: 1,
        }],
        ['empty partitionId with no service partitionId', '', {
          ...partitionService, partitionId: '',
        }, {
          outcome: CORE_OK, groupId: PARTITION_ID, replicaIdentity: REPLICA_A,
          readIndex: 5, appliedIndex: 5, term: 1,
        }],
        ['unsafe bigint readIndex', PARTITION_ID, partitionService, {
          outcome: CORE_OK, groupId: PARTITION_ID, replicaIdentity: REPLICA_A,
          readIndex: 9007199254740993n, appliedIndex: 9007199254740993n, term: 1,
        }],
        ['unsafe decimal string readIndex', PARTITION_ID, partitionService, {
          outcome: CORE_OK, groupId: PARTITION_ID, replicaIdentity: REPLICA_A,
          readIndex: '9007199254740993', appliedIndex: '9007199254740993', term: 1,
        }],
        ['unsafe bigint term', PARTITION_ID, partitionService, {
          outcome: CORE_OK, groupId: PARTITION_ID, replicaIdentity: REPLICA_A,
          readIndex: 5, appliedIndex: 5, term: 9007199254740993n,
        }],
      ];
      for (const [label, targetPartitionId, targetService, badBarrier] of invalidBarriers) {
        await assert.rejects(
          () => mgr.acquireReadView({
            invocationId: `inv-bad-${label}`,
            partitionId: targetPartitionId,
            partitionService: targetService,
            statement: 'SELECT id, val FROM items ORDER BY id ASC',
            keyColumns: ['id'],
            readBarrier: badBarrier,
            deferReaper: true,
          }),
          (err) => err?.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE &&
            err?.subReason === READ_VIEW_BARRIER_REASON.INVALID_READ_BARRIER,
          `invalid barrier rejected: ${label}`,
        );
      }
      assert.equal(mgr.stats().readerPool.idleCount, 1, 'pool untouched on invalid barriers');

      // Acquire with certified barrier at index 5 while pooled handle pins pre-barrier index 3!
      const certifiedBarrier = Object.freeze({
        outcome: CORE_OK,
        groupId: PARTITION_ID,
        replicaIdentity: REPLICA_A,
        readIndex: 5,
        appliedIndex: 5,
        term: 1,
        lifecycleIncarnation: 1,
        runtimeGeneration: 1,
      });
      advanceDbAfterPin = true;
      await assert.rejects(
        () => mgr.acquireReadView({
          invocationId: 'inv-stale-pooled',
          partitionId: PARTITION_ID,
          partitionService,
          statement: 'SELECT id, val FROM items ORDER BY id ASC',
          keyColumns: ['id'],
          readBarrier: certifiedBarrier,
          deferReaper: true,
        }),
        (err) => err?.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE &&
          err?.subReason === READ_VIEW_BARRIER_REASON.STALE_READ_VIEW_BELOW_BARRIER &&
          err.message.includes('STALE_READ_VIEW_BELOW_BARRIER'),
      );

      // CRITICAL: stale pooled handle MUST be closed and evicted, NEVER returned to pool!
      assert.equal(pooledHandle.open, false, 'stale pre-barrier pooled reader handle was closed');
      assert.equal(mgr.stats().readerPool.idleCount, 0, 'stale handle was NOT returned to pool');
      assert.equal(mgr.stats().activeViewCount, 0, 'no leaked active view');

      // Fresh view now pins WAL at applied=5 >= barrier.readIndex and observes row-N!
      const freshView = await mgr.acquireReadView({
        invocationId: 'inv-fresh',
        partitionId: PARTITION_ID,
        partitionService,
        statement: 'SELECT id, val FROM items ORDER BY id ASC',
        keyColumns: ['id'],
        readBarrier: certifiedBarrier,
        deferReaper: true,
      });
      assert.equal(freshView.snapshotAppliedIndex, '5');
      assert.equal(freshView.certifiedReadBarrier.readIndex, 5);
      assert.equal(freshView.certifiedReadBarrier.term, 1);
      const page = mgr.readPage({
        readViewId: freshView.readViewId,
        statement: 'SELECT id, val FROM items ORDER BY id ASC',
        keyColumns: ['id'],
      });
      assert.deepEqual(page.rows, [{id: 1, val: 'v3'}, {id: 2, val: 'row-N'}]);
      assert.equal(page.pageMeta.certifiedReadBarrier.readIndex, 5);
      mgr.releaseReadView(freshView.readViewId);
    } finally {
      mgr.shutdown();
      writerDb.close();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

test('6. dropped 1st heartbeat retry, duplicated response idempotency, concurrent coalescing, AbortSignal cancel + late response, port close & runtime replacement',
  async () => {
    let dropFirstCtxHeartbeat = false;
    const h = createRf3Harness({
      onSend: ({from, envelope}) => {
        if (dropFirstCtxHeartbeat && from === REPLICA_A &&
            envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT &&
            Boolean(envelope.message.context)) {
          return DELIVERED_TO_PEER;
        }
        return undefined;
      },
    });
    try {
      await h.elect(REPLICA_A);
      await h.commitKv(REPLICA_A, 1, 'v1');

      // 6a. Dropped 1st context-bearing heartbeat: next heartbeat tick retries & succeeds.
      dropFirstCtxHeartbeat = true;
      const retryTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 2000});
      assert.equal(h.queue.length, 0, 'first round of context-bearing heartbeats was dropped');
      dropFirstCtxHeartbeat = false;
      await h.tickHeartbeats(REPLICA_A, 1);
      assert.ok(h.queue.some((m) =>
        m.from === REPLICA_A &&
        m.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT &&
        Boolean(m.envelope.message.context),
      ), 'next heartbeat tick re-broadcast context-bearing heartbeat');
      h.settle();
      const retryRes = await turnChainValue(retryTurn);
      assert.equal(retryRes.outcome, CORE_OK);

      // 6b. Duplicated MsgHeartbeatResponse is idempotent.
      const dupTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 2000});
      h.deliver((m) => m.to !== REPLICA_A);
      const responses = h.queue.filter((m) => m.to === REPLICA_A);
      assert.ok(responses.length >= 2);
      // Duplicate the first follower's response before delivering all.
      h.queue.unshift({...responses[0]});
      h.settle();
      const dupRes = await turnChainValue(dupTurn);
      assert.equal(dupRes.outcome, CORE_OK);

      // 6c. Concurrent readIndex coalescing (3 concurrent callers all resolve CORE_OK).
      const c1 = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 2000});
      const c2 = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 2000});
      const c3 = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 2000});
      h.settle();
      const [r1, r2, r3] = await Promise.all([
        turnChainValue(c1), turnChainValue(c2), turnChainValue(c3),
      ]);
      for (const r of [r1, r2, r3]) {
        assert.equal(r.outcome, CORE_OK);
        assert.ok(r.appliedIndex >= r.readIndex);
      }

      // 6d. AbortSignal cancel + late response for cancelled rctx safely ignored.
      const ac = new AbortController();
      const cancelTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({
        timeoutMs: 5000,
        signal: ac.signal,
      });
      h.deliver((m) => m.to !== REPLICA_A); // followers queue late replies
      ac.abort();
      const cancelRes = await turnChainValue(cancelTurn);
      assert.equal(cancelRes.outcome, CORE_REFUSED);
      assert.equal(cancelRes.reason, RAFT_READ_INDEX_REFUSAL.CANCELLED);
      // Now deliver the late MsgHeartbeatResponses for the cancelled rctx: must not throw/fail!
      h.settle();
      const afterCancel = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 2000});
      h.settle();
      assert.equal((await turnChainValue(afterCancel)).outcome, CORE_OK);

      // 6e. Runtime replacement (WASM trap) settles pending readIndex with INCARNATION_CHANGED.
      const trapTurn = h.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX]({timeoutMs: 5000});
      h.queue.length = 0;
      let trapOnce = true;
      setCoreFaultInjector((groupId, operation) => {
        if (trapOnce && groupId === PARTITION_ID &&
            operation === CORE_OPERATION.TICK_AND_POLL_READY) {
          trapOnce = false;
          throw new globalThis.WebAssembly.RuntimeError(
            'simulated trap for readIndex replacement witness');
        }
      });
      await turnChainValue(h.cluster.node(REPLICA_A).tick());
      setCoreFaultInjector(null);
      // Next tick triggers replaceRuntime -> invalidateRuntimeGroups settles pending readIndex!
      await turnChainValue(h.cluster.node(REPLICA_A).tick());
      const trapRes = await turnChainValue(trapTurn);
      assert.equal(trapRes.outcome, CORE_REFUSED);
      assert.equal(trapRes.reason, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED);
    } finally {
      h.dispose();
    }

    // 6f. Port close settles pending readIndex immediately with INCARNATION_CHANGED.
    const hClose = createRf3Harness();
    try {
      await hClose.elect(REPLICA_A);
      const closeTurn = hClose.cluster.node(REPLICA_A)[RAFT_OPERATION.READ_INDEX](
        {timeoutMs: 5000});
      hClose.cluster.node(REPLICA_A).close();
      const closeRes = await turnChainValue(closeTurn);
      assert.equal(closeRes.outcome, CORE_REFUSED);
      assert.equal(closeRes.reason, RAFT_READ_INDEX_REFUSAL.INCARNATION_CHANGED);
    } finally {
      hClose.dispose();
    }
  });

test('7. single-shot linearizable answerLeaderQualifiedRead witness (positive + stale-leader refusal with zero fallback)',
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-index-svc-'));
    const clock = new VirtualTimeSource({startMs: 5000});
    const queue = [];
    const partitioned = new Set();
    const replicaIds = [REPLICA_A, REPLICA_B, REPLICA_C];
    const founderNodeIds = {[REPLICA_A]: 'node-a', [REPLICA_B]: 'node-b', [REPLICA_C]: 'node-c'};
    const services = new Map();

    const makeTransport = (fromId) => {
      const handlers = new Map();
      return {
        register: (address, handler) => handlers.set(address, handler),
        unregister: (address) => handlers.delete(address),
        getRegisteredHandler: (address) => handlers.get(address) ?? null,
        unregisterExact: (address, handler) =>
          (handlers.get(address) === handler ? handlers.delete(address) : false),
        deliver: (peerAddress, envelope) => {
          const toId = replicaIds.find((id) => peerAddress.includes(id));
          if (toId && !partitioned.has(fromId) && !partitioned.has(toId)) {
            queue.push({from: fromId, to: toId, envelope});
          }
          return buildDeliveryEnvelope({acknowledged: true});
        },
      };
    };

    const deliver = () => {
      for (const item of queue.splice(0)) {
        if (partitioned.has(item.from) || partitioned.has(item.to)) continue;
        services.get(item.to).raft.step(item.envelope);
      }
      clock.advance(0);
    };

    const settle = () => {
      for (let i = 0; i < SETTLE_LIMIT; i += 1) {
        if (queue.length === 0) return;
        deliver();
      }
      throw new Error('partition service cluster did not settle');
    };

    try {
      for (const replicaId of replicaIds) {
        const svc = new PartitionService({
          partitionId: PARTITION_ID,
          tableId: 'items_tbl',
          tableName: 'items',
          replicaId,
          replicaIds,
          bootstrapMembership: genesisStamp(replicaIds, founderNodeIds),
          nodeId: founderNodeIds[replicaId],
          dbPath: path.join(tmpDir, `${replicaId}.sqlite`),
          schema: KV_SCHEMA,
          deferElection: true,
          timeSource: clock,
          transport: makeTransport(replicaId),
        });
        await svc.initialize();
        services.set(replicaId, svc);
      }

      const svcA = services.get(REPLICA_A);
      const svcB = services.get(REPLICA_B);
      svcA.raft.startScheduling();
      svcB.raft.startScheduling();
      services.get(REPLICA_C).raft.startScheduling();
      await turnChainValue(svcA.raft.campaign());
      settle();
      assert.equal(svcA.raft.readStatus().role, RAFT_ROLE.LEADER);

      // Commit a row through PartitionService's real Raft apply pipeline.
      const proposed = await turnChainValue(svcA.raft.propose({
        entryId: 'entry-lin-1',
        operationId: 'op-lin-1',
        type: PARTITION_SERVICE_OPERATION.QUERY,
        sql: 'INSERT INTO items (id, val) VALUES (?, ?)',
        params: [1, 'linearizable-v1'],
        originHlc: svcA.hlcClock?.tick?.() ?? '1:0:node-a',
      }));
      assert.equal(proposed.outcome, CORE_OK);
      settle();
      assert.equal(svcA.db.prepare('SELECT val FROM items WHERE id = 1').get()?.val, 'linearizable-v1');

      // Positive control: single-shot linearizable read via handleRemoteQuery.
      const linearizableRead = linearizableReadOf({timeoutMs: 1000});
      const readPromise = svcA.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [LEADER_READ_REQUEST_FIELD]: linearizableRead,
      });
      await flushMicrotasks();
      settle();
      const answer = await readPromise;
      assert.equal(answer.success, true);
      assert.deepEqual(decodeTypedRowSet(answer.rowSet), {
        columns: ['id', 'val'],
        rows: [[1n, 'linearizable-v1']],
      });
      assert.equal(answer.readAuthorityWitness.linearizable, true);
      assert.ok(answer.readAuthorityWitness.certifiedReadIndex >= 2);
      assert.ok(
        answer.readAuthorityWitness.appliedIndex >= answer.readAuthorityWitness.certifiedReadIndex);
      assert.equal(answer.readAuthorityWitness.term, svcA.raft.readStatus().term);
      assert.equal(
        leaderReadWitnessRefusal(answer.readAuthorityWitness, {
          partitionId: PARTITION_ID,
          read: linearizableRead,
        }),
        null,
        'certified linearizable witness satisfies leaderReadWitnessRefusal contract',
      );

      // Stale-leader falsifier: partition A while observeCurrentAuthority still says LEADER,
      // expire B/C leases and elect B at term+1; linearizable read on A MUST fail closed with NO rows!
      partitioned.add(REPLICA_A);
      queue.length = 0;
      const svcC = services.get(REPLICA_C);
      const electionTicks = tuningOf(svcB.raftTimingConfig).electionTick;
      for (let i = 0; i < electionTicks * 2 + 2; i += 1) {
        await turnChainValue(svcC.raft.tick());
        queue.length = 0;
      }
      await turnChainValue(svcB.raft.campaign());
      settle();
      assert.equal(svcB.raft.readStatus().role, RAFT_ROLE.LEADER);
      assert.equal(svcA.raft.observeCurrentAuthority().role, RAFT_ROLE.LEADER,
        'partitioned A still locally observes LEADER');

      const staleAnswerPromise = svcA.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 250}),
      });
      await flushMicrotasks();
      clock.advance(250);
      const staleAnswer = await staleAnswerPromise;
      assert.equal(staleAnswer.success, false, 'stale leader MUST NOT answer linearizable read');
      assert.equal(staleAnswer.rows, undefined, 'refused linearizable read ships no rows');
      assert.equal(staleAnswer.rowSet, undefined, 'refused linearizable read ships no rowSet');
      assert.equal(staleAnswer.failureCode, OWNER_FACT_UNAVAILABLE_REASON.QUORUM_UNAVAILABLE);
      assert.equal(staleAnswer.readIndexRefusal, RAFT_READ_INDEX_REFUSAL.QUORUM_UNAVAILABLE);
    } finally {
      for (const svc of services.values()) {
        await svc.shutdown();
      }
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

test('8. linearizable partition read regressions: genuine default timeout, expired/clamped deadline, missing raft.readIndex, barrier identity & DB custody across await',
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-index-lin-reg-'));
    const clock = new VirtualTimeSource({startMs: 10000});
    const svc = new PartitionService({
      partitionId: PARTITION_ID,
      tableId: 'items_tbl',
      tableName: 'items',
      replicaId: REPLICA_A,
      replicaIds: [REPLICA_A],
      bootstrapMembership: genesisStamp([REPLICA_A], {[REPLICA_A]: 'node-a'}),
      nodeId: 'node-a',
      dbPath: path.join(tmpDir, 'single.sqlite'),
      schema: KV_SCHEMA,
      deferElection: true,
      timeSource: clock,
    });
    try {
      await svc.initialize();
      svc.raft.startScheduling();
      await turnChainValue(svc.raft.campaign());
      const proposed = await turnChainValue(svc.raft.propose({
        entryId: 'entry-reg-1',
        operationId: 'op-reg-1',
        type: PARTITION_SERVICE_OPERATION.QUERY,
        sql: 'INSERT INTO items (id, val) VALUES (?, ?)',
        params: [1, 'reg-v1'],
        originHlc: svc.hlcClock?.tick?.() ?? '1:0:node-a',
      }));
      assert.equal(proposed.outcome, CORE_OK);

      // 8a. Default timeout is a genuine timeout (>= 1000 ms), NOT the 100-char SQL truncation constant.
      assert.ok(PARTITION_SERVICE_VALUE.LINEARIZABLE_READ_DEFAULT_TIMEOUT_MS >= 1000);
      assert.notEqual(
        PARTITION_SERVICE_VALUE.LINEARIZABLE_READ_DEFAULT_TIMEOUT_MS,
        PARTITION_SERVICE_VALUE.DEFAULT_QUERY_TIMEOUT_MS,
      );
      const originalRaft = svc.raft;
      const recordedTimeouts = [];
      const wrapReadIndex = (fn) => {
        svc.raft = Object.create(originalRaft, {
          readIndex: {value: fn},
        });
      };

      wrapReadIndex((req) => {
        recordedTimeouts.push(req.timeoutMs);
        return originalRaft.readIndex(req);
      });
      const defaultRes = await svc.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [LEADER_READ_REQUEST_FIELD]: linearizableReadOf(),
      });
      assert.equal(defaultRes.success, true);
      assert.equal(
        recordedTimeouts[0],
        PARTITION_SERVICE_VALUE.LINEARIZABLE_READ_DEFAULT_TIMEOUT_MS,
        'omitted timeoutMs uses genuine default timeout',
      );

      // 8b. Expired payload.resultDeadlineMs fails closed immediately without calling readIndex.
      recordedTimeouts.length = 0;
      const expiredRes = await svc.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [QUERY_RESULT_REQUEST_FIELD.DEADLINE_MS]: clock.now() - 5,
        [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 5000}),
      });
      assert.equal(expiredRes.success, false);
      assert.equal(expiredRes.failureCode, OWNER_FACT_UNAVAILABLE_REASON.QUORUM_UNAVAILABLE);
      assert.equal(expiredRes.readIndexRefusal, null);
      assert.equal(expiredRes.rowSet, undefined);
      assert.equal(recordedTimeouts.length, 0, 'expired deadline must not call readIndex');

      // 8c. Explicit read.timeoutMs > remaining deadlineMs is clamped to remaining.
      const clampedRes = await svc.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [QUERY_RESULT_REQUEST_FIELD.DEADLINE_MS]: clock.now() + 120,
        [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 5000}),
      });
      assert.equal(clampedRes.success, true);
      assert.deepEqual(recordedTimeouts, [120], 'timeout clamped to remaining deadline');

      // 8d. Missing service.raft or missing service.raft.readIndex returns typed QUORUM_UNAVAILABLE.
      svc.raft = null;
      const noRaftRes = await svc.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 1000}),
      });
      assert.equal(noRaftRes.success, false);
      assert.equal(noRaftRes.failureCode, OWNER_FACT_UNAVAILABLE_REASON.QUORUM_UNAVAILABLE);
      assert.equal(noRaftRes.readIndexRefusal, null);
      assert.equal(noRaftRes.rowSet, undefined);

      svc.raft = {observeCurrentAuthority: () => originalRaft.observeCurrentAuthority()};
      const noMethodRes = await svc.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 1000}),
      });
      assert.equal(noMethodRes.success, false);
      assert.equal(noMethodRes.failureCode, OWNER_FACT_UNAVAILABLE_REASON.QUORUM_UNAVAILABLE);
      assert.equal(noMethodRes.readIndexRefusal, null);

      // 8e. Mismatched barrier identity (foreign group / foreign replica / unsafe readIndex) refused closed.
      const realBarrier = await turnChainValue(originalRaft.readIndex({timeoutMs: 1000}));
      assert.equal(realBarrier.outcome, CORE_OK);
      for (const tampered of [
        {...realBarrier, groupId: 'foreign-group'},
        {...realBarrier, replicaIdentity: REPLICA_B},
        {...realBarrier, readIndex: Number.MAX_SAFE_INTEGER + 2},
      ]) {
        wrapReadIndex(() => settledTurn(tampered));
        const tamperedRes = await svc.handleRemoteQuery({
          sql: 'SELECT id, val FROM items WHERE id = ?',
          params: [1],
          [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 1000}),
        });
        assert.equal(tamperedRes.success, false);
        assert.equal(tamperedRes.failureCode, OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER);
        assert.equal(tamperedRes.rowSet, undefined);
      }

      // 8f. DB swap or storageIncarnationId bump or DB close across async readIndex await fails closed.
      const originalDb = svc.db;
      const originalIncarnation = svc.storageIncarnationId;
      const swapDb = new Database(path.join(tmpDir, 'swap.sqlite'));
      try {
        wrapReadIndex(async (req) => {
          const barrier = await turnChainValue(originalRaft.readIndex(req));
          svc.db = swapDb;
          return barrier;
        });
        const swappedRes = await svc.handleRemoteQuery({
          sql: 'SELECT id, val FROM items WHERE id = ?',
          params: [1],
          [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 1000}),
        });
        assert.equal(swappedRes.success, false);
        assert.equal(swappedRes.failureCode, OWNER_FACT_UNAVAILABLE_REASON.QUORUM_UNAVAILABLE);
        assert.equal(swappedRes.rowSet, undefined);
      } finally {
        svc.db = originalDb;
        swapDb.close();
      }

      wrapReadIndex(async (req) => {
        const barrier = await turnChainValue(originalRaft.readIndex(req));
        svc.storageIncarnationId = `${originalIncarnation}-replaced`;
        return barrier;
      });
      const incRes = await svc.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 1000}),
      });
      assert.equal(incRes.success, false);
      assert.equal(incRes.failureCode, OWNER_FACT_UNAVAILABLE_REASON.QUORUM_UNAVAILABLE);
      assert.equal(incRes.rowSet, undefined);
      svc.storageIncarnationId = originalIncarnation;

      wrapReadIndex(async (req) => {
        const barrier = await turnChainValue(originalRaft.readIndex(req));
        originalDb.close();
        return barrier;
      });
      const closedDbRes = await svc.handleRemoteQuery({
        sql: 'SELECT id, val FROM items WHERE id = ?',
        params: [1],
        [LEADER_READ_REQUEST_FIELD]: linearizableReadOf({timeoutMs: 1000}),
      });
      assert.equal(closedDbRes.success, false);
      assert.equal(closedDbRes.failureCode, OWNER_FACT_UNAVAILABLE_REASON.QUORUM_UNAVAILABLE);
      assert.equal(closedDbRes.rowSet, undefined);

      svc.raft = originalRaft;
    } finally {
      await svc.shutdown();
      fs.rmSync(tmpDir, {recursive: true, force: true});
    }
  });

test('9. ReadIndex core & waiter hygiene: higher-term inbound pre-check avoids mutating raft-rs, and throwing timers.setTimeout cleans up waiter & AbortSignal listener',
  async () => {
    // 9a. Higher-term inbound queued -> startReadIndexCommand refuses AUTHORITY_LOST BEFORE calling READ_INDEX.
    const inboundGroup = {
      ...createReadIndexState(),
      groupId: PARTITION_ID,
      replicaIdentity: REPLICA_A,
      key: 1,
      closed: false,
      health: USABLE,
      gateOpen: true,
      reseedHold: null,
      lifecycleIncarnation: 1,
      inboundCount: 1,
      inboundHead: 0,
      inbound: [{message: {term: '9'}}],
      timers: new VirtualTimeSource({startMs: 1000}),
    };
    const waiter = {
      rctxKey: null,
      state: 'awaiting-quorum',
      term: null,
      termBigInt: null,
      runtimeGeneration: null,
      lifecycleIncarnation: 1,
      certifiedReadIndex: null,
      timer: null,
      signal: null,
      onAbort: null,
      deferred: Promise.withResolvers(),
      settled: false,
      result: null,
    };
    inboundGroup.queuedReadIndexes.add(waiter);
    const invokedOps = [];
    let drained = false;
    const preCheckTurn = startReadIndexCommand({
      group: inboundGroup,
      waiter,
      expectedGeneration: 1,
      runtimeHealth: HEALTHY,
      runtimeGeneration: 1,
      invokeCoreAt: (_g, _gen, op) => {
        invokedOps.push(op);
        if (op === CORE_OPERATION.STATUS) {
          return {ok: true, value: {term: '8'}};
        }
        throw new Error(`unexpected core op: ${op}`);
      },
      drainReady: () => {
        drained = true;
        return settledTurn({outcome: CORE_OK});
      },
    });
    const preCheckRes = await turnChainValue(preCheckTurn);
    assert.equal(preCheckRes.outcome, CORE_REFUSED);
    assert.equal(preCheckRes.reason, RAFT_READ_INDEX_REFUSAL.AUTHORITY_LOST);
    assert.deepEqual(
      invokedOps,
      [CORE_OPERATION.STATUS],
      'raft-rs READ_INDEX must not be invoked when higher-term inbound is already queued',
    );
    assert.equal(drained, false);
    assert.equal(inboundGroup.pendingReadIndexes.size, 0);
    assert.equal(inboundGroup.queuedReadIndexes.size, 0);

    // 9b. Throwing group.timers.setTimeout must clean up queuedReadIndexes and AbortSignal listener.
    const ac = new AbortController();
    let addCalls = 0;
    let removeCalls = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = (...args) => {
      addCalls += 1;
      return origAdd(...args);
    };
    ac.signal.removeEventListener = (...args) => {
      removeCalls += 1;
      return origRemove(...args);
    };
    const throwingGroup = {
      ...createReadIndexState(),
      groupId: PARTITION_ID,
      replicaIdentity: REPLICA_A,
      key: 2,
      closed: false,
      health: USABLE,
      gateOpen: true,
      reseedHold: null,
      lifecycleIncarnation: 1,
      timers: {
        setTimeout: () => {
          throw new Error('simulated clock failure');
        },
        clearTimeout: () => {},
      },
    };
    assert.throws(
      () => executeReadIndexCommand({
        group: throwingGroup,
        request: {timeoutMs: 1000, signal: ac.signal},
        runtimeHealth: HEALTHY,
        getRuntimeGeneration: () => 1,
        enqueue: () => {
          throw new Error('enqueue should not be reached');
        },
        perform: () => {
          throw new Error('perform should not be reached');
        },
      }),
      /simulated clock failure/u,
    );
    assert.equal(throwingGroup.queuedReadIndexes.size, 0, 'queuedReadIndexes cleaned up on throw');
    assert.equal(throwingGroup.pendingReadIndexes.size, 0);
    assert.equal(addCalls, 1);
    assert.equal(removeCalls, 1, 'AbortSignal listener removed on timer arm throw');
    ac.abort();
    assert.equal(throwingGroup.queuedReadIndexes.size, 0);
  });
