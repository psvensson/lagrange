// Focused witnesses for Multi-Raft Increment 2b — Fused Per-Group Ready
// (`poll_ready` and `tick_and_poll_ready`, Prototype F2).
//
// Proves:
//   1. Quiet ticks cross WASM once (`tick_and_poll_ready` -> `null`, zero serde).
//   2. Storage-empty heartbeat Readies fast-advance in 1 WASM crossing while
//      delivering all outbound messages and accurately recording durability
//      census `readies.emptyCount` and per-role `readyEmptyCount`.
//   3. A `softState` transition on a storage-empty Ready (e.g. leader
//      check-quorum step-down or follower learning leader at same term) still
//      sets `readyChanged = true` and emits ROLE, LEADER_CHANGE, and
//      STATUS_CHANGED.
//   4. Storage-bearing (`entries`, `hardState`, `snapshot`) and apply-bearing
//      (`committedEntries`) Readies NEVER fast-advance (return
//      `{fastAdvanced: false, ready}`, retain `pending_ready`, refuse
//      concurrent `poll_ready`/`tick_and_poll_ready`, and preserve
//      PERSIST -> COMMITTED -> SEND), while storage-empty `readStates` Readies
//      fast-advance in 1 crossing carrying `readStates` (Fork Fix #11).
//   5. `!persistenceAdmitted` (`USER_TRANSACTION_OPEN`) defers before
//      `poll_ready` so the Ready stays whole in the core until `ROLLBACK`.

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  diffRaftDurabilityCensusSnapshots,
  readRaftDurabilityCensusSnapshot,
} from '../../src/diagnostics/raft-durability-census.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {
  RAFT_EVENT,
  RAFT_OPERATION_OUTCOME,
} from '../../src/raft/raft-operation-port-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../src/raft/raft-rs-ingress-constants.js';
import {
  setActualCoreEntryObserver,
  setCoreFaultInjector,
} from '../../src/raft/raft-rs-runtime-owner.js';
import {
  CORE_OPERATION,
  RUNTIME_REASON,
} from '../../src/raft/raft-rs-runtime-owner-constants.js';
import {tuningOf} from '../../src/raft/raft-rs-runtime-tuning.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  DELIVERED_TO_PEER,
  PartitionNodeCluster,
} from './raft-rs-backend/partition-node-cluster.js';
import {loadRaftRsCore} from './raft-rs-backend/raw-raft-rs-test-core.js';

const PARTITION_ID = 'fused-ready-p1';
const LEADER = 'fr-r1';
const FOLLOWER_A = 'fr-r2';
const FOLLOWER_B = 'fr-r3';
const FOUNDING = Object.freeze([LEADER, FOLLOWER_A, FOLLOWER_B]);
const SETTLE_LIMIT = 300;
const TUNING = Object.freeze({
  electionTick: 10,
  heartbeatTick: 2,
  preVote: false,
  checkQuorum: true,
});

function drainRaw(core, handle) {
  const outbound = [];
  for (let i = 0; i < 32 && core.has_ready(handle); i += 1) {
    const rd = core.take_ready(handle);
    core.persist_ready(handle);
    const light = core.advance_append(handle);
    core.advance_apply(handle);
    outbound.push(
      ...(rd.messages || []),
      ...(rd.persistedMessages || []),
      ...(light.messages || []),
    );
  }
  return outbound;
}

function createScenario({onSend = null} = {}) {
  const clock = new VirtualTimeSource({startMs: 1000});
  const queue = [];
  const entries = [];
  let measuring = false;
  const cluster = new PartitionNodeCluster({
    partitionId: PARTITION_ID,
    replicaIds: FOUNDING,
    substrateFor: () => ({timeSource: clock}),
    sendFor: (from, address, envelope) => {
      const to = cluster.replicaIdOf(address);
      if (onSend) {
        const override = onSend({from, to, envelope, cluster});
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
    for (const item of queue.splice(0)) {
      (predicate(item) ? selected : kept).push(item);
    }
    queue.push(...kept);
    for (const item of selected) cluster.node(item.to).step(item.envelope);
    clock.advance(0);
    return selected;
  };

  const settle = () => {
    for (let round = 0; round < SETTLE_LIMIT; round += 1) {
      if (queue.length === 0) return;
      deliver();
    }
    throw new Error('fused-ready scenario did not settle');
  };

  const elect = async () => {
    await turnChainValue(cluster.node(LEADER).campaign());
    settle();
    const hbTicks = tuningOf(cluster.replica(LEADER).request.timing).heartbeatTick;
    for (let warm = 0; warm < 4; warm += 1) {
      for (let t = 0; t < hbTicks; t += 1) cluster.node(LEADER).tick();
      settle();
    }
    assert.equal(cluster.node(LEADER).readStatus().role, RAFT_ROLE.LEADER);
    assert.equal(cluster.node(FOLLOWER_A).readStatus().leaderId, LEADER);
    assert.equal(cluster.node(FOLLOWER_B).readStatus().leaderId, LEADER);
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

  const dispose = () => {
    setActualCoreEntryObserver(null);
    cluster.dispose();
  };

  return {cluster, clock, queue, entries, deliver, settle, elect, measure, dispose};
}

test('quiet tick uses 1 WASM crossing (tick_and_poll_ready -> null) and opens 0 Readies',
  async () => {
    const core = loadRaftRsCore();
    const h = core.create_node({id: '1', peers: ['1', '2', '3'], learners: [], ...TUNING});
    try {
      assert.strictEqual(core.poll_ready(h), null, 'quiet poll_ready returns null');
      assert.strictEqual(core.tick_and_poll_ready(h), null,
        'quiet tick_and_poll_ready returns null with zero serde allocation');
    } finally {
      core.free(h);
    }

    const s = createScenario();
    try {
      await s.elect();
      const censusBefore = readRaftDurabilityCensusSnapshot();
      const res = s.measure(() => turnChainValue(s.cluster.node(FOLLOWER_A).tick()));
      const censusAfter = readRaftDurabilityCensusSnapshot();
      const diff = diffRaftDurabilityCensusSnapshots(censusAfter, censusBefore);
      assert.equal(res.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.deepEqual(
        s.entries.map((e) => e.operation),
        [CORE_OPERATION.TICK_AND_POLL_READY],
        'quiet follower tick crosses WASM exactly once via tick_and_poll_ready',
      );
      assert.equal(diff.readies.totalCount, 0, 'quiet tick records 0 Readies');
      assert.equal(s.queue.length, 0, 'quiet tick sends 0 messages');
    } finally {
      s.dispose();
    }
  });

test('storage-empty leader heartbeat Ready fast-advances in 1 crossing, delivers all ' +
  'heartbeats, and records durability census emptyCount accurately', async () => {
  const s = createScenario();
  try {
    await s.elect();
    const hbTicks = tuningOf(s.cluster.replica(LEADER).request.timing).heartbeatTick;
    // Advance until right before a heartbeat fires (find the exact tick that emits heartbeats).
    let heartbeatTickOps = null;
    let censusDiff = null;
    let heartbeatsSent = 0;
    for (let attempt = 0; attempt < hbTicks * 2; attempt += 1) {
      const beforeQueue = s.queue.length;
      const beforeCensus = readRaftDurabilityCensusSnapshot();
      const res = s.measure(() => turnChainValue(s.cluster.node(LEADER).tick()));
      assert.equal(res.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      const sentNow = s.queue.slice(beforeQueue).filter((item) =>
        item.from === LEADER &&
        item.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT);
      if (sentNow.length > 0) {
        heartbeatTickOps = s.entries.map((e) => e.operation);
        censusDiff = diffRaftDurabilityCensusSnapshots(
          readRaftDurabilityCensusSnapshot(), beforeCensus);
        heartbeatsSent = sentNow.length;
        break;
      }
    }
    assert.equal(heartbeatsSent, 2, 'leader heartbeat Ready delivered heartbeats to both followers');
    assert.deepEqual(
      heartbeatTickOps,
      [CORE_OPERATION.TICK_AND_POLL_READY],
      'storage-empty leader heartbeat Ready completed in exactly 1 WASM crossing (down from 6)',
    );
    assert.equal(censusDiff.readies.totalCount, 1, 'census counted 1 Ready');
    assert.equal(censusDiff.readies.emptyCount, 1, 'census recorded 1 empty Ready');
    assert.equal(censusDiff.byRole.leader.readyEmptyCount, 1,
      'leader role bucket recorded 1 empty Ready');
    assert.equal(censusDiff.sync.commitCount, 0, 'empty heartbeat Ready triggered 0 fsyncs');

    // Follower stepping the heartbeat also fast-advances in 1 poll_ready crossing (after step).
    const hbForA = s.queue.find((item) => item.to === FOLLOWER_A);
    assert.ok(hbForA, 'heartbeat envelope queued for follower A');
    const followerCensusBefore = readRaftDurabilityCensusSnapshot();
    s.measure(() => {
      s.cluster.node(FOLLOWER_A).step(hbForA.envelope);
      s.clock.advance(0);
    });
    const followerDiff = diffRaftDurabilityCensusSnapshots(
      readRaftDurabilityCensusSnapshot(), followerCensusBefore);
    assert.deepEqual(
      s.entries.map((e) => e.operation),
      ['step', CORE_OPERATION.POLL_READY],
      'quiet follower heartbeat step + fast-advanced Ready takes exactly 2 crossings (step + poll_ready)',
    );
    assert.equal(followerDiff.readies.emptyCount, 1, 'follower empty Ready counted in census');
    assert.equal(followerDiff.byRole.follower.readyEmptyCount, 1,
      'follower role bucket recorded 1 empty Ready');
    assert.ok(s.queue.some((item) =>
      item.from === FOLLOWER_A &&
      item.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE),
    'follower delivered HEARTBEAT_RESPONSE after fast-advance');
  } finally {
    s.dispose();
  }
});

function assertRawCheckQuorumStepDown() {
  const core = loadRaftRsCore();
  const h1 = core.create_node({id: '1', peers: ['1', '2', '3'], learners: [], ...TUNING});
  const h2 = core.create_node({id: '2', peers: ['1', '2', '3'], learners: [], ...TUNING});
  try {
    core.campaign(h1);
    for (const m of drainRaw(core, h1)) {
      if (m.to === '2') core.step(h2, m);
    }
    for (const m of drainRaw(core, h2)) {
      if (m.to === '1') core.step(h1, m);
    }
    drainRaw(core, h1);
    assert.equal(core.status(h1).raftState, 2, 'node 1 is leader');
    let stepDownPoll = null;
    for (let t = 0; t < TUNING.electionTick * 2; t += 1) {
      const polled = core.tick_and_poll_ready(h1);
      if (polled?.softState?.raftState === 0) {
        stepDownPoll = polled;
        break;
      }
      if (polled && !polled.fastAdvanced) {
        core.persist_ready(h1);
        core.advance_append(h1);
        core.advance_apply(h1);
      }
    }
    assert.ok(stepDownPoll, 'check-quorum timeout produced softState step-down Ready');
    assert.equal(stepDownPoll.fastAdvanced, true,
      'storage-empty check-quorum step-down fast-advanced cleanly');
    assert.deepEqual(stepDownPoll.softState, {lead: '0', raftState: 0});
  } finally {
    core.free(h1);
    core.free(h2);
  }
}

test('softState transition on a storage-empty Ready sets readyChanged=true and emits ' +
  'ROLE, LEADER_CHANGE, and STATUS_CHANGED', async () => {
  assertRawCheckQuorumStepDown();

  const s = createScenario();
  const observedEvents = [];
  let unsubs = [];
  try {
    await s.elect();
    const leaderPort = s.cluster.node(LEADER);
    const watched = [
      RAFT_EVENT.FOLLOWER,
      RAFT_EVENT.LEADER_CHANGE,
      RAFT_EVENT.STATUS_CHANGED,
    ];
    unsubs = watched.map((eventName) =>
      leaderPort.subscribe(eventName, (payload) => observedEvents.push({eventName, payload})));
    const electionTicks = tuningOf(s.cluster.replica(LEADER).request.timing).electionTick;
    for (let t = 0; t < electionTicks * 2; t += 1) {
      s.queue.length = 0;
      const res = turnChainValue(leaderPort.tick());
      assert.equal(res.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      if (leaderPort.readStatus().role === RAFT_ROLE.FOLLOWER) break;
    }
    const statusAfter = leaderPort.readStatus();
    assert.equal(statusAfter.role, RAFT_ROLE.FOLLOWER, 'isolated leader stepped down to follower');
    assert.equal(statusAfter.leaderId, null, 'stepped-down leader has no leaderId');
    assert.ok(observedEvents.some((e) => e.eventName === RAFT_EVENT.FOLLOWER),
      'storage-empty softState step-down emitted FOLLOWER role event');
    assert.ok(observedEvents.some((e) =>
      e.eventName === RAFT_EVENT.LEADER_CHANGE && e.payload === null),
    'storage-empty softState step-down emitted LEADER_CHANGE(null)');
    assert.ok(observedEvents.some((e) =>
      e.eventName === RAFT_EVENT.STATUS_CHANGED && e.payload.role === RAFT_ROLE.FOLLOWER),
    'storage-empty softState step-down emitted STATUS_CHANGED with follower role');
  } finally {
    for (const unsub of unsubs) unsub();
    s.dispose();
  }
});

function assertSlowSoloReadies(core, track) {
  const solo = track(core.create_node({id: '1', peers: ['1'], learners: [], ...TUNING}));
  core.campaign(solo);
  const campPoll = core.poll_ready(solo);
  assert.equal(campPoll.fastAdvanced, false, 'campaign Ready (hardState/entries) never fast-advances');
  assert.ok(campPoll.ready.hardState, 'slow Ready carries hardState');
  assert.throws(
    () => core.poll_ready(solo),
    (err) => err?.kind === 'raft-rs-refusal' && /pending ready already held/u.test(err.message),
    'poll_ready refuses while pending_ready is held',
  );
  assert.throws(
    () => core.tick_and_poll_ready(solo),
    (err) => err?.kind === 'raft-rs-refusal' && /pending ready already held/u.test(err.message),
    'tick_and_poll_ready refuses while pending_ready is held without mutating core',
  );
  core.persist_ready(solo);
  core.advance_append(solo);
  core.advance_apply(solo);
  drainRaw(core, solo);
  assert.equal(core.status(solo).raftState, 2, 'solo node is leader');

  core.propose(solo, new Uint8Array([1, 2, 3]));
  const propPoll = core.poll_ready(solo);
  assert.equal(propPoll.fastAdvanced, false, 'entry-bearing Ready never fast-advances');
  assert.ok(propPoll.ready.entries.length > 0, 'slow Ready carries appended entries');
  core.persist_ready(solo);
  core.advance_append(solo);
  core.advance_apply(solo);
  drainRaw(core, solo);

  const ctxBytes = new Uint8Array(Buffer.from('read-ctx'));
  const readIdxMeta = core.read_index(solo, ctxBytes);
  assert.equal(readIdxMeta.term, core.status(solo).term);
  const readStatePoll = core.poll_ready(solo);
  assert.equal(readStatePoll.fastAdvanced, true,
    'storage-empty ReadState-bearing Ready fast-advances in 1 crossing (Fork Fix #11)');
  assert.equal(readStatePoll.readStates.length, 1);
  assert.equal(readStatePoll.readStates[0].requestCtx, Buffer.from(ctxBytes).toString('base64'));
  assert.equal(readStatePoll.readStates[0].index, readIdxMeta.committed);
  drainRaw(core, solo);
}

function advancePolledFollower(core, follower, leader, poll) {
  if (!poll.fastAdvanced) {
    core.persist_ready(follower);
    const lr = core.advance_append(follower);
    core.advance_apply(follower);
    const out = [
      ...(poll.ready.messages || []),
      ...(poll.ready.persistedMessages || []),
      ...(lr.messages || []),
    ];
    for (const reply of out) {
      if (reply.to === '1') core.step(leader, reply);
    }
    return;
  }
  for (const reply of [...(poll.messages || []), ...(poll.persistedMessages || [])]) {
    if (reply.to === '1') core.step(leader, reply);
  }
}

function assertSlowSnapshotReady(core, track) {
  const confState = {
    voters: ['1', '2'], learners: [], votersOutgoing: [], learnersNext: [], autoLeave: false,
  };
  const snapLeader = track(core.create_node({
    id: '1', peers: [], learners: [], applied: '5', ...TUNING,
    bootstrap: {
      confState, entries: [], hardState: {term: '1', vote: '1', commit: '5'},
      snapshot: {metadata: {index: '5', term: '1', confState}},
    },
  }));
  const snapFollower = track(core.create_node({
    id: '2', peers: ['1', '2'], learners: [], applied: '0', ...TUNING,
  }));
  core.campaign(snapLeader);
  let sawSnapshotSlow = false;
  for (let round = 0; round < 15 && !sawSnapshotSlow; round += 1) {
    for (const m of drainRaw(core, snapLeader)) {
      if (m.to !== '2') continue;
      core.step(snapFollower, m);
      const fPoll = core.poll_ready(snapFollower);
      if (fPoll === null) continue;
      if (m.msgType === RAFT_RS_MESSAGE_TYPE.SNAPSHOT) {
        assert.equal(fPoll.fastAdvanced, false, 'snapshot-bearing Ready never fast-advances');
        assert.ok(fPoll.ready.snapshot, 'slow Ready carries snapshot');
        sawSnapshotSlow = true;
      }
      advancePolledFollower(core, snapFollower, snapLeader, fPoll);
    }
    core.tick(snapLeader);
  }
  assert.equal(sawSnapshotSlow, true, 'verified snapshot-bearing Ready stayed on slow path');
}

function assertSlowCommittedReady(core, track) {
  const n1 = track(core.create_node({id: '1', peers: ['1', '2', '3'], learners: [], ...TUNING}));
  const n2 = track(core.create_node({id: '2', peers: ['1', '2', '3'], learners: [], ...TUNING}));
  const n3 = track(core.create_node({id: '3', peers: ['1', '2', '3'], learners: [], ...TUNING}));
  const byId = new Map([['1', n1], ['2', n2], ['3', n3]]);
  core.campaign(n1);
  for (let r = 0; r < 6; r += 1) {
    for (const h of [n1, n2, n3]) {
      for (const m of drainRaw(core, h)) core.step(byId.get(m.to), m);
    }
  }
  assert.equal(core.status(n1).raftState, 2);
  core.propose(n1, new Uint8Array([9, 9]));
  for (const m of drainRaw(core, n1)) core.step(byId.get(m.to), m);
  for (const m of drainRaw(core, n2)) core.step(byId.get(m.to), m);
  for (const m of drainRaw(core, n3)) core.step(byId.get(m.to), m);
  const commitMsgs = drainRaw(core, n1).filter((m) => m.to === '2');
  assert.ok(commitMsgs.length > 0, 'leader produced commit-advancing message for follower 2');
  for (const m of commitMsgs) core.step(n2, m);
  const commitPoll = core.poll_ready(n2);
  assert.equal(commitPoll.fastAdvanced, false,
    'apply-bearing Ready (committedEntries) NEVER fast-advances');
  assert.ok(commitPoll.ready.committedEntries.length > 0,
    'slow Ready carries committedEntries');
  core.persist_ready(n2);
  core.advance_append(n2);
  core.advance_apply(n2);
}

test('storage-bearing (entries, hardState, snapshot) and apply-bearing (committedEntries) ' +
  'Readies NEVER fast-advance, while storage-empty readStates fast-advance with readStates', () => {
  const core = loadRaftRsCore();
  const handles = [];
  const track = (h) => {
    handles.push(h);
    return h;
  };
  try {
    assertSlowSoloReadies(core, track);
    assertSlowSnapshotReady(core, track);
    assertSlowCommittedReady(core, track);
  } finally {
    for (const h of handles) core.free(h);
  }
});

test('!persistenceAdmitted (USER_TRANSACTION_OPEN) defers before poll_ready so Ready ' +
  'stays whole in the core and drains cleanly after ROLLBACK', async () => {
  const s = createScenario();
  let dbRef = null;
  try {
    await s.elect();
    const leaderReplica = s.cluster.replica(LEADER);
    dbRef = leaderReplica.db;

    // Case 1: user transaction open BEFORE tick() -> refused before entering core at all.
    leaderReplica.db.exec('BEGIN');
    const refusedTick = s.measure(() => turnChainValue(s.cluster.node(LEADER).tick()));
    assert.equal(refusedTick.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE);
    assert.equal(refusedTick.reason, RUNTIME_REASON.USER_TRANSACTION_OPEN);
    assert.deepEqual(s.entries, [], '0 core crossings when USER_TRANSACTION_OPEN before tick');
    leaderReplica.db.exec('ROLLBACK');

    // Case 2: user transaction opens AFTER step() produces a Ready, BEFORE poll_ready runs.
    // Propose an entry, deliver append to followers, queue follower acks on leader, then
    // open a user transaction right when leader steps the ack so drainReady hits
    // !persistenceAdmitted BEFORE calling poll_ready and leaves the Ready whole in the core.
    const proposed = await turnChainValue(s.cluster.node(LEADER).propose({op: 'defer-before-poll'}));
    assert.equal(proposed.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    s.deliver((item) => item.to !== LEADER);
    const acks = s.queue.filter((item) => item.to === LEADER);
    assert.ok(acks.length >= 2, 'followers replied with append acks');
    for (const ack of acks) s.cluster.node(LEADER).step(ack.envelope);
    s.queue.length = 0;

    let armBeginOnStep = true;
    setCoreFaultInjector((groupId, operation) => {
      if (armBeginOnStep && groupId === PARTITION_ID && operation === 'step') {
        armBeginOnStep = false;
        dbRef.exec('BEGIN');
      }
    });
    const deferredTurn = s.measure(() => turnChainValue(s.cluster.node(LEADER).tick()));
    setCoreFaultInjector(null);
    assert.equal(leaderReplica.db.inTransaction, true,
      'user transaction opened after step before poll_ready');
    assert.equal(deferredTurn.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(deferredTurn.reason, RUNTIME_REASON.READY_DEFERRED,
      'drainReady deferred with READY_DEFERRED before calling poll_ready under USER_TRANSACTION_OPEN');
    assert.equal(
      s.entries.some((e) =>
        e.operation === CORE_OPERATION.POLL_READY ||
        e.operation === CORE_OPERATION.TICK_AND_POLL_READY),
      false,
      'neither poll_ready nor tick_and_poll_ready was called while USER_TRANSACTION_OPEN',
    );
    assert.equal(leaderReplica.appliedCommands.length, 0,
      'deferred Ready stayed whole in the core and was not prematurely applied');

    // Roll back the user transaction and confirm the deferred Ready drains cleanly.
    leaderReplica.db.exec('ROLLBACK');
    const afterRollback = turnChainValue(s.cluster.node(LEADER).tick());
    assert.equal(afterRollback.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    s.settle();
    assert.equal(leaderReplica.appliedCommands.length, 1,
      'deferred Ready drained and applied cleanly after ROLLBACK');
  } finally {
    setCoreFaultInjector(null);
    if (dbRef && dbRef.open && dbRef.inTransaction) dbRef.exec('ROLLBACK');
    s.dispose();
  }
});
