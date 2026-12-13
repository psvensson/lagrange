// Shared deterministic harness and raw WASM interaction helpers for
// Multi-Raft Increment 2a (`propose_batch`) + Increment 2b (`poll_ready` /
// `tick_and_poll_ready`) composition witnesses.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {RAFT_ROLE} from '../../../src/raft/constants.js';
import {
  RAFT_LEADERSHIP_TRANSFER_SUCCESSOR,
  RAFT_MEMBERSHIP_OPERATION,
  RAFT_OPERATION_OUTCOME,
} from '../../../src/raft/raft-operation-port-constants.js';
import {RAFT_OPERATION_PORT_REQUEST} from '../../../src/raft/raft-operation-port-request.js';
import {RaftRsDurableStore} from '../../../src/raft/raft-rs-durable-store.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../../src/raft/raft-rs-ingress-constants.js';
import {
  setActualCoreEntryObserver,
  setCoreFaultInjector,
} from '../../../src/raft/raft-rs-runtime-owner.js';
import {tuningOf} from '../../../src/raft/raft-rs-runtime-tuning.js';
import {turnChainValue} from '../../../src/raft/raft-rs-turn-answer.js';
import {REPLICA_DB_PRAGMA} from '../../../src/storage/storage-constants.js';
import {VirtualTimeSource} from '../../../src/time/time-source.js';
import {DURABLE_EVENT, SQLITE_SYNCHRONOUS} from './durable-commit-observer.js';
import {DELIVERED_TO_PEER, PartitionNodeCluster} from './partition-node-cluster.js';
import {loadRaftRsCore} from './raw-raft-rs-test-core.js';

const FOUNDING = Object.freeze(['cmp-a', 'cmp-b', 'cmp-c']);
const FOUR_VOTERS = Object.freeze(['cmp-1', 'cmp-2', 'cmp-3', 'cmp-4']);
const SETTLE_LIMIT = 400;
const RAW_TUNING = Object.freeze({
  electionTick: 10, heartbeatTick: 2, preVote: false, checkQuorum: true,
});

function configureWalNormal(_replicaId, db) {
  db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
  db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
  return db;
}

const flushHostTurn = () => new Promise((resolve) => setImmediate(resolve));
const countFullCommits = (events) => events.filter((ev) =>
  ev.type === DURABLE_EVENT.COMMIT && ev.level >= SQLITE_SYNCHRONOUS.FULL).length;
const peerDeliveryOf = (status, peerId) =>
  status.peers?.find((peer) => peer.peerId === peerId)?.delivery;

function readDurableState(dbFile, groupId) {
  const ro = new Database(dbFile, {readonly: true});
  try {
    const hs = ro.prepare(
      'SELECT term, commit_index FROM _raft_rs_hard_state WHERE group_id = ?').get(groupId);
    const app = ro.prepare(
      'SELECT applied_index, voters, learners FROM _raft_rs_applied_state WHERE group_id = ?',
    ).get(groupId);
    return {
      term: hs ? String(hs.term) : '0',
      commit: hs ? String(hs.commit_index) : '0',
      applied: app ? String(app.applied_index) : '0',
      voters: app ? JSON.parse(app.voters) : [],
      learners: app ? JSON.parse(app.learners) : [],
    };
  } finally {
    ro.close();
  }
}

async function assertTurns(turns, outcome, reason = null) {
  const answers = await Promise.all(turns.map((t) => turnChainValue(t)));
  for (const ans of answers) {
    assert.equal(ans.outcome, outcome);
    if (reason !== null) assert.equal(ans.reason, reason);
  }
  return answers;
}

const proposeBatchOk = (port, items) =>
  assertTurns(port.proposeBatch(items), RAFT_OPERATION_OUTCOME.CORE_OK);

function tickUntilPending(port, maxTicks, measure = null) {
  const ops = [];
  for (let i = 0; i < maxTicks; i += 1) {
    const turn = measure ? measure(() => port.tick()) : port.tick();
    if (measure) ops.push(...measure.lastOps());
    if (!turn.settled) return {turn, ops};
  }
  throw new Error('expected pending async tick turn');
}

class ComposedPartitionCluster extends PartitionNodeCluster {
  constructor(options) {
    super(options);
    this.snapshotCatchupNeededFor = options.snapshotCatchupNeededFor ?? null;
    this.afterRollbackFor = options.afterRollbackFor ?? null;
  }

  requestFor(replicaId, bootstrapReplicaIds, db) {
    return {
      ...super.requestFor(replicaId, bootstrapReplicaIds, db),
      [RAFT_OPERATION_PORT_REQUEST.SNAPSHOT_CATCHUP_NEEDED]: (decision) =>
        this.snapshotCatchupNeededFor?.(replicaId, decision),
      [RAFT_OPERATION_PORT_REQUEST.APPLY_TRANSACTION_ROLLED_BACK]: (detail) =>
        this.afterRollbackFor?.(replicaId, detail),
    };
  }
}

function createHarness({
  partitionId, replicaIds = FOUNDING, onSend = null, applyFor = null,
  snapshotCatchupNeededFor = null, afterRollbackFor = null, wrapDatabase = configureWalNormal,
} = {}) {
  const clock = new VirtualTimeSource({startMs: 1000});
  const queue = [];
  const entries = [];
  let measuring = false;
  const cluster = new ComposedPartitionCluster({
    partitionId, replicaIds, wrapDatabase, applyFor, snapshotCatchupNeededFor, afterRollbackFor,
    substrateFor: () => ({timeSource: clock}),
    sendFor: (from, address, envelope) => {
      const to = cluster.replicaIdOf(address);
      if (cluster.isolated.has(from) || cluster.isolated.has(to)) return DELIVERED_TO_PEER;
      if (onSend) {
        const override = onSend({from, to, envelope, cluster, queue});
        if (override !== undefined) return override;
      }
      queue.push({from, to, envelope});
      return DELIVERED_TO_PEER;
    },
  });
  setActualCoreEntryObserver((obs) => {
    if (measuring) entries.push(obs);
  });

  const deliver = (predicate = () => true) => {
    const selected = [];
    const kept = [];
    for (const item of queue.splice(0)) (predicate(item) ? selected : kept).push(item);
    queue.push(...kept);
    for (const item of selected) cluster.node(item.to).step(item.envelope);
    clock.advance(0);
    return selected;
  };
  const settle = (limit = SETTLE_LIMIT) => {
    for (let r = 0; r < limit; r += 1) {
      if (queue.length === 0) return;
      deliver();
    }
    throw new Error(`${partitionId}: did not settle`);
  };
  const tickLeaderHeartbeat = (leaderId) => {
    const hb = tuningOf(cluster.replica(leaderId).request.timing).heartbeatTick;
    for (let t = 0; t < hb; t += 1) cluster.node(leaderId).tick();
  };
  const settleHeartbeats = (leaderId, rounds = 4) => {
    for (let r = 0; r < rounds; r += 1) {
      tickLeaderHeartbeat(leaderId);
      settle();
    }
  };
  const elect = async (candidateId = replicaIds[0]) => {
    await turnChainValue(cluster.node(candidateId).campaign());
    settle();
    settleHeartbeats(candidateId, 4);
    assert.equal(cluster.node(candidateId).readStatus().role, RAFT_ROLE.LEADER);
    return candidateId;
  };
  const measure = (fn) => {
    entries.length = 0;
    measuring = true;
    try {
      return fn();
    } finally {
      measuring = false;
    }
  };
  measure.lastOps = () => entries.map((e) => e.operation);
  const dispose = () => {
    setCoreFaultInjector(null);
    setActualCoreEntryObserver(null);
    for (const replica of cluster.replicas.values()) {
      if (replica.db?.open && replica.db.inTransaction) replica.db.exec('ROLLBACK');
    }
    cluster.dispose();
  };
  return {
    cluster, clock, queue, entries, deliver, settle, tickLeaderHeartbeat,
    settleHeartbeats, elect, measure, dispose,
  };
}

function drainRaw(core, handle) {
  const out = [];
  for (let i = 0; i < 32 && core.has_ready(handle); i += 1) {
    const rd = core.take_ready(handle);
    core.persist_ready(handle);
    const lr = core.advance_append(handle);
    core.advance_apply(handle);
    out.push(...(rd.messages || []), ...(rd.persistedMessages || []), ...(lr.messages || []));
  }
  return out;
}

function assertRawOversizeBatchFastFollowup() {
  const core = loadRaftRsCore();
  const peers = ['1', '2', '3'];
  const hs = new Map(peers.map((id) =>
    [id, core.create_node({id, peers, learners: [], ...RAW_TUNING})]));
  try {
    core.campaign(hs.get('1'));
    for (let r = 0; r < 6; r += 1) {
      for (const h of hs.values()) for (const m of drainRaw(core, h)) core.step(hs.get(m.to), m);
    }
    const big = new Uint8Array(512 * 1024).fill(7);
    core.propose_batch(hs.get('1'), [big, big, big]);
    const pAppend = core.poll_ready(hs.get('1'));
    assert.equal(pAppend.fastAdvanced, false);
    core.persist_ready(hs.get('1'));
    const lr1 = core.advance_append(hs.get('1'));
    core.advance_apply(hs.get('1'));
    for (const m of [...(pAppend.ready.messages || []), ...(lr1.messages || [])]) {
      core.step(hs.get(m.to), m);
    }
    for (const m of drainRaw(core, hs.get('2'))) core.step(hs.get(m.to), m);
    const pCommit = core.poll_ready(hs.get('1'));
    assert.equal(pCommit.fastAdvanced, false);
    core.persist_ready(hs.get('1'));
    core.advance_append(hs.get('1'));
    core.advance_apply(hs.get('1'));
    for (const m of drainRaw(core, hs.get('3'))) core.step(hs.get(m.to), m);
    const pFollow = core.poll_ready(hs.get('1'));
    assert.equal(pFollow?.fastAdvanced, true);
    assert.ok(pFollow.messages.some((m) =>
      m.to === '3' && m.msgType === RAFT_RS_MESSAGE_TYPE.APPEND && m.entries.length > 0));
  } finally {
    for (const h of hs.values()) core.free(h);
  }
}

async function stageLeaderSelfRemovalReturn(h, targetLeader, successor, witness) {
  await turnChainValue(h.cluster.node(targetLeader).transferLeadership({
    successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED, replicaIdentity: successor,
  }));
  h.settle();
  assert.equal(h.cluster.node(successor).readStatus().role, RAFT_ROLE.LEADER);
  const rmTurn = h.cluster.node(successor).proposeConfChange({
    type: RAFT_MEMBERSHIP_OPERATION.REMOVE_PEER, replicaIdentity: targetLeader,
  });
  assert.equal((await turnChainValue(rmTurn)).outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  h.deliver((item) => item.to === targetLeader || item.to === witness);
  h.cluster.isolate(successor);
  h.queue.length = 0;
  const elecTicks = tuningOf(h.cluster.replica(witness).request.timing).electionTick;
  for (let i = 0; i < elecTicks; i += 1) h.cluster.node(witness).tick();
  h.queue.length = 0;
  await turnChainValue(h.cluster.node(targetLeader).campaign());
  for (let r = 0; r < 12 && h.cluster.node(targetLeader).readStatus().role !== RAFT_ROLE.LEADER;
    r += 1) {
    h.deliver((item) => item.to === witness);
    h.deliver((item) => item.to === targetLeader);
  }
  assert.equal(h.cluster.node(targetLeader).readStatus().role, RAFT_ROLE.LEADER);
  h.deliver((item) => item.to === witness);
}

function forwardFollowerPollReplies(core, h1, h2, fPoll) {
  if (fPoll.fastAdvanced) {
    for (const rep of [...(fPoll.messages || []), ...(fPoll.persistedMessages || [])]) {
      if (rep.to === '1') core.step(h1, rep);
    }
    return;
  }
  core.persist_ready(h2);
  const lr = core.advance_append(h2);
  core.advance_apply(h2);
  const out = [...(fPoll.ready.messages || []), ...(fPoll.ready.persistedMessages || []),
    ...(lr.messages || [])];
  for (const rep of out) if (rep.to === '1') core.step(h1, rep);
}

function assertFollowerIncomingSnapshotSlowFullSync(observer) {
  const core = loadRaftRsCore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmp-s6-snap-'));
  const db = new Database(path.join(dir, 'follower.sqlite'));
  configureWalNormal('2', db);
  const store = new RaftRsDurableStore(db);
  const confState = {
    voters: ['1', '2'], learners: [], votersOutgoing: [], learnersNext: [], autoLeave: false,
  };
  const h1 = core.create_node({
    id: '1', peers: [], learners: [], applied: '5', ...RAW_TUNING,
    bootstrap: {
      confState, entries: [], hardState: {term: '1', vote: '1', commit: '5'},
      snapshot: {metadata: {index: '5', term: '1', confState}},
    },
  });
  const h2 = core.create_node({id: '2', peers: ['1', '2'], learners: [], applied: '0', ...RAW_TUNING});
  try {
    core.campaign(h1);
    let sawSnap = false;
    const evStart = observer.events.length;
    for (let r = 0; r < 15 && !sawSnap; r += 1) {
      for (const m of drainRaw(core, h1)) {
        if (m.to !== '2') continue;
        core.step(h2, m);
        const fPoll = core.poll_ready(h2);
        if (fPoll === null) continue;
        if (m.msgType === RAFT_RS_MESSAGE_TYPE.SNAPSHOT) {
          assert.equal(fPoll.fastAdvanced, false);
          assert.ok(fPoll.ready.snapshot);
          store.persistReady('cmp-s6-raw', fPoll.ready);
          sawSnap = true;
        }
        forwardFollowerPollReplies(core, h1, h2, fPoll);
      }
      core.tick(h1);
    }
    assert.equal(sawSnap, true);
    assert.ok(countFullCommits(observer.events.slice(evStart)) >= 1);
  } finally {
    core.free(h1);
    core.free(h2);
    db.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

export {
  FOUNDING,
  FOUR_VOTERS,
  assertFollowerIncomingSnapshotSlowFullSync,
  assertRawOversizeBatchFastFollowup,
  assertTurns,
  configureWalNormal,
  countFullCommits,
  createHarness,
  flushHostTurn,
  peerDeliveryOf,
  proposeBatchOk,
  readDurableState,
  stageLeaderSelfRemovalReturn,
  tickUntilPending,
};
