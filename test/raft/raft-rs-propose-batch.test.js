// Focused verification for Multi-Raft Increment 2a — Native `propose_batch`
// thin WASM binding (Alternative A):
//   1. Batch of k=8 normal entries emits 1 MsgAppend per follower (not 8),
//      coalesces follower FULL syncs 8x (matching leader), invokes `propose_batch`
//      and `status` once each, and applies all 8 entries in exact order with
//      independent per-item settlement.
//   2. > 1 MiB total batch (3 x 512 KiB entries exceeding DEFAULT_MAX_SIZE_PER_MSG):
//      leader persists all 3, bcast_append sends a bounded prefix <= 1 MiB,
//      follower ACK triggers send_append_aggressively for remaining entries,
//      and all 3 commit & apply across all replicas with zero stall or oversized frame.
//   3. Empty batch `[]`, non-Uint8Array elements, and non-Array inputs are refused
//      cleanly with tagged `raft-rs-refusal` (never a WASM trap).
//   4. Non-leader (Follower / Candidate) `propose_batch` is refused locally without
//      forwarding `MsgPropose`.
//   5. Mixed `submittedTerm` batch partitions cleanly: stale items settle immediately
//      with `SUBMITTING_LEADERSHIP_ENDED` while matching items batch together in order
//      (both >1 via `propose_batch` and ==1 via single `propose`).
//   6. Leadership transfer in progress (`lead_transferee.is_some()`): `propose_batch`
//      returns retryable `TRANSFER_IN_PROGRESS` for every item in the batch.
//   7. k > 8 (16 entries in one batch, exceeding DEFAULT_MAX_INFLIGHT_MSGS = 8):
//      commits in 1 round with 1 MsgAppend per follower and 1 FULL sync per replica.
//   8. Interleaved ConfChange (ADMIT learner), single propose, proposeBatch, and
//      follower restart preserve membership semantics, command order, FULL syncs,
//      and durable recovery across all replicas including the new learner.

import assert from 'node:assert/strict';
import {test} from 'node:test';
import {TextEncoder} from 'node:util';

import {
  RAFT_LEADERSHIP_TRANSFER_REASON,
  RAFT_LEADERSHIP_TRANSFER_SUCCESSOR,
  RAFT_MEMBERSHIP_OPERATION,
  RAFT_OPERATION_OUTCOME,
  RAFT_PROPOSAL_REFUSAL,
} from '../../src/raft/raft-operation-port-constants.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../src/raft/raft-rs-ingress-constants.js';
import {finishBatchedPropose} from '../../src/raft/raft-rs-proposal-term.js';
import {settledTurn, turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {REPLICA_DB_PRAGMA} from '../../src/storage/storage-constants.js';
import {
  DURABLE_EVENT,
  SQLITE_SYNCHRONOUS,
  installDurableCommitObserver,
} from './raft-rs-backend/durable-commit-observer.js';
import {PartitionNodeCluster} from './raft-rs-backend/partition-node-cluster.js';
import {loadRaftRsCore} from './raft-rs-backend/raw-raft-rs-test-core.js';

const ENCODER = new TextEncoder();
const FOUNDING = Object.freeze(['pb2a-a', 'pb2a-b', 'pb2a-c']);
const SETTLE_ROUNDS = 400;
const COMMIT_ROUNDS = 200;
const MAX_SIZE_PER_MSG_BYTES = 1024 * 1024;
const CORE_REFUSAL_KIND = 'raft-rs-refusal';
const ROLE_LEADER_CODE = 2;

function configureWalNormal(_replicaId, db) {
  db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
  db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
  return db;
}

function encodedEntryBytes(entry) {
  return entry.data ? Buffer.from(entry.data, 'base64').length : 0;
}

function messageEntriesBytes(message) {
  let total = 0;
  for (const entry of message.entries || []) total += encodedEntryBytes(entry);
  return total;
}

function countFullCommits(events) {
  return events.filter((event) =>
    event.type === DURABLE_EVENT.COMMIT &&
    event.level >= SQLITE_SYNCHRONOUS.FULL).length;
}

function assertTaggedRefusal(fn, pattern, label) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught !== null && typeof caught === 'object', `${label}: must throw refusal object`);
  assert.equal(caught.kind, CORE_REFUSAL_KIND, `${label}: must be tagged ${CORE_REFUSAL_KIND}`);
  assert.match(String(caught.message), pattern, `${label}: refusal message mismatch`);
}

test('1. k=8 proposeBatch emits 1 MsgAppend per follower, drops follower FULL syncs 8x, ' +
  'and applies all 8 entries in exact order with independent settlement', async () => {
  const observer = installDurableCommitObserver();
  const leaderAppends = [];
  let recording = false;
  let leaderId = null;
  const cluster = new PartitionNodeCluster({
    partitionId: 'pb2a-k8',
    replicaIds: [...FOUNDING],
    wrapDatabase: configureWalNormal,
    sendFor: (from, peerAddress, packet) => {
      if (recording && from === leaderId &&
          packet.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
          packet.message.entries.length > 0) {
        leaderAppends.push({
          to: cluster.replicaIdOf(peerAddress),
          entryCount: packet.message.entries.length,
        });
      }
      return undefined;
    },
  });
  try {
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() !== null, {rounds: SETTLE_ROUNDS}),
      true, 'setup: leader elected');
    leaderId = cluster.leaderReplicaId();
    const followers = FOUNDING.filter((id) => id !== leaderId);
    const leaderPort = cluster.node(leaderId);

    // Warm up one entry so initial leader term no-op and replication state are settled.
    assert.equal((await turnChainValue(leaderPort.propose('warm-0'))).outcome,
      RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(cluster.settle(() => FOUNDING.every((id) =>
      cluster.replica(id).appliedCommands.length === 1), {rounds: COMMIT_ROUNDS}), true);

    const eventsBefore = observer.events.length;
    const coreEntriesBefore = cluster.coreEntries.length;
    recording = true;

    const batch = Array.from({length: 8}, (_, index) => `batch-k8-${index}`);
    const turns = leaderPort.proposeBatch(batch);
    assert.equal(turns.length, 8);
    const answers = await Promise.all(turns.map((turn) => turnChainValue(turn)));
    for (const answer of answers) {
      assert.equal(answer.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    }

    const proposeOps = cluster.coreEntries
      .slice(coreEntriesBefore)
      .filter((entry) => entry.groupId === 'pb2a-k8')
      .map((entry) => entry.operation);
    const proposeBatchIndex = proposeOps.indexOf('propose_batch');
    assert.equal(proposeOps.filter((op) => op === 'propose_batch').length, 1,
      'exactly 1 native propose_batch core call');
    assert.equal(proposeOps.filter((op) => op === 'propose').length, 0,
      'zero single-propose calls for multi-entry batch');
    assert.equal(
      proposeOps.slice(0, proposeBatchIndex).filter((op) => op === 'status').length,
      1,
      'status read once before propose_batch for the entire batch (not 8 times)',
    );

    assert.equal(cluster.settle(() => FOUNDING.every((id) =>
      cluster.replica(id).appliedCommands.length === 9), {rounds: COMMIT_ROUNDS}), true,
    'all 8 batched entries committed and applied on all 3 replicas');

    for (const follower of followers) {
      const toFollower = leaderAppends.filter((append) => append.to === follower);
      assert.equal(toFollower.length, 1,
        `follower ${follower} received 1 entry-bearing MsgAppend (not 8)`);
      assert.equal(toFollower[0].entryCount, 8,
        `follower ${follower} MsgAppend carried all 8 entries`);
    }

    const fullCommits = countFullCommits(observer.events.slice(eventsBefore));
    assert.equal(fullCommits, 3,
      `3 total FULL syncs (1 leader + 1 per follower, 8x drop on followers); got ${fullCommits}`);

    for (const id of FOUNDING) {
      assert.deepEqual(cluster.replica(id).appliedCommands.slice(1), batch,
        `replica ${id} applied all 8 entries in exact submission order`);
    }
  } finally {
    observer.uninstall();
    cluster.dispose();
  }
});

test('2. >1 MiB batch (3 x 512 KiB) persists on leader, sends bounded <=1 MiB prefix, ' +
  'and commits all 3 via send_append_aggressively with zero stall', async () => {
  const leaderAppends = [];
  let recording = false;
  let leaderId = null;
  const cluster = new PartitionNodeCluster({
    partitionId: 'pb2a-oversize',
    replicaIds: [...FOUNDING],
    wrapDatabase: configureWalNormal,
    sendFor: (from, peerAddress, packet) => {
      if (recording && from === leaderId &&
          packet.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
          packet.message.entries.length > 0) {
        leaderAppends.push({
          to: cluster.replicaIdOf(peerAddress),
          entryCount: packet.message.entries.length,
          payloadBytes: messageEntriesBytes(packet.message),
        });
      }
      return undefined;
    },
  });
  try {
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() !== null, {rounds: SETTLE_ROUNDS}),
      true, 'setup: leader elected');
    leaderId = cluster.leaderReplicaId();
    const followers = FOUNDING.filter((id) => id !== leaderId);
    const leaderPort = cluster.node(leaderId);

    // Warm up replication so followers are in Replicate state.
    assert.equal((await turnChainValue(leaderPort.propose('warm-big'))).outcome,
      RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(cluster.settle(() => FOUNDING.every((id) =>
      cluster.replica(id).appliedCommands.length === 1), {rounds: COMMIT_ROUNDS}), true);

    recording = true;
    const chunk = 'x'.repeat(512 * 1024);
    const payloads = [
      {seq: 1, pad: chunk},
      {seq: 2, pad: chunk},
      {seq: 3, pad: chunk},
    ];
    const turns = leaderPort.proposeBatch(payloads);
    const answers = await Promise.all(turns.map((turn) => turnChainValue(turn)));
    for (const answer of answers) {
      assert.equal(answer.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    }

    assert.equal(cluster.settle(() => FOUNDING.every((id) =>
      cluster.replica(id).appliedCommands.length === 4), {rounds: COMMIT_ROUNDS}), true,
    'all 3 x 512 KiB entries committed and applied across all replicas without stalling');

    for (const follower of followers) {
      const frames = leaderAppends.filter((append) => append.to === follower);
      assert.ok(frames.length >= 2,
        `follower ${follower} received >=2 bounded MsgAppend frames for 1.5 MiB batch`);
      assert.ok(frames[0].entryCount < 3,
        `first MsgAppend to ${follower} sent bounded prefix (<3 entries)`);
      for (const frame of frames) {
        assert.ok(frame.payloadBytes <= MAX_SIZE_PER_MSG_BYTES + 1024,
          `MsgAppend to ${follower} stayed within 1 MiB cap (got ${frame.payloadBytes} bytes)`);
      }
      const totalEntries = frames.reduce((sum, frame) => sum + frame.entryCount, 0);
      assert.equal(totalEntries, 3, `all 3 entries delivered to ${follower}`);
    }

    for (const id of FOUNDING) {
      const seqs = cluster.replica(id).appliedCommands.slice(1).map((cmd) => cmd.seq);
      assert.deepEqual(seqs, [1, 2, 3], `replica ${id} applied all 3 large entries in order`);
    }
  } finally {
    cluster.dispose();
  }
});

test('3 & 4. raw WASM propose_batch guards: empty batch, non-Uint8Array, non-Array, ' +
  'and non-leader (Follower/Candidate) refuse cleanly without trap or MsgPropose forwarding', () => {
  const core = loadRaftRsCore();
  const hLeader = core.create_node({
    id: '1', peers: ['1'], electionTick: 10, heartbeatTick: 2,
  });
  const hFollower = core.create_node({
    id: '2', peers: ['1', '2', '3'], electionTick: 10, heartbeatTick: 2,
  });
  const hCandidate = core.create_node({
    id: '3', peers: ['1', '2', '3'], electionTick: 10, heartbeatTick: 2,
  });
  try {
    // Elect single-node leader.
    core.campaign(hLeader);
    if (core.has_ready(hLeader)) {
      core.take_ready(hLeader);
      core.persist_ready(hLeader);
      core.advance_append(hLeader);
      core.advance_apply(hLeader);
    }
    assert.equal(core.status(hLeader).raftState, ROLE_LEADER_CODE, 'node 1 is Leader');

    // Empty batch must refuse cleanly (never hit raft-rs fatal!("stepped empty MsgProp")).
    assertTaggedRefusal(() => core.propose_batch(hLeader, []),
      /propose_batch: empty batch/u, 'empty batch');

    // Non-Uint8Array elements must refuse cleanly.
    const validBytes = ENCODER.encode('ok');
    assertTaggedRefusal(() => core.propose_batch(hLeader, [validBytes, 'not-uint8array']),
      /propose_batch: entry at index 1 is not a Uint8Array/u, 'string element');
    assertTaggedRefusal(() => core.propose_batch(hLeader, [null]),
      /propose_batch: entry at index 0 is not a Uint8Array/u, 'null element');
    assertTaggedRefusal(() => core.propose_batch(hLeader, [123]),
      /propose_batch: entry at index 0 is not a Uint8Array/u, 'number element');
    assertTaggedRefusal(() => core.propose_batch(hLeader, 'not-an-array'),
      /propose_batch: entries must be an Array/u, 'non-array argument');

    // Handle remains healthy and accepts a valid batch after refusals (no WASM trap).
    core.propose_batch(hLeader, [ENCODER.encode('a'), ENCODER.encode('b')]);
    assert.equal(core.has_ready(hLeader), true, 'leader remains healthy after input refusals');
    const rd = core.take_ready(hLeader);
    assert.equal(rd.entries.length, 2, 'valid batch appended 2 entries after refusals');
    core.persist_ready(hLeader);
    core.advance_append(hLeader);
    core.advance_apply(hLeader);

    // Follower knowing a leader (via heartbeat) must refuse locally without forwarding MsgPropose.
    core.step(hFollower, {
      from: '1', to: '2', term: '1', msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT, commit: '0',
    });
    if (core.has_ready(hFollower)) {
      core.take_ready(hFollower);
      core.persist_ready(hFollower);
      core.advance_append(hFollower);
      core.advance_apply(hFollower);
    }
    assert.equal(core.status(hFollower).lead, '1', 'follower knows leader 1');
    assertTaggedRefusal(
      () => core.propose_batch(hFollower, [ENCODER.encode('f1'), ENCODER.encode('f2')]),
      /propose_batch: not leader/u,
      'follower with known leader',
    );
    assert.equal(core.has_ready(hFollower), false,
      'follower queued zero outbound messages (never forwarded MsgPropose)');

    // Candidate must also refuse locally without forwarding MsgPropose.
    core.campaign(hCandidate);
    if (core.has_ready(hCandidate)) {
      core.take_ready(hCandidate);
      core.persist_ready(hCandidate);
      core.advance_append(hCandidate);
      core.advance_apply(hCandidate);
    }
    assert.equal(core.status(hCandidate).raftState, 1, 'node 3 is Candidate');
    assertTaggedRefusal(
      () => core.propose_batch(hCandidate, [ENCODER.encode('c1'), ENCODER.encode('c2')]),
      /propose_batch: not leader/u,
      'candidate',
    );
    assert.equal(core.has_ready(hCandidate), false,
      'candidate queued zero outbound messages');
  } finally {
    core.free(hLeader);
    core.free(hFollower);
    core.free(hCandidate);
  }
});

test('5. mixed submittedTerm batch partitions cleanly: stale items refused immediately, ' +
  'matching items batch in order (both >1 via propose_batch and ==1 via propose)', async () => {
  const b0 = ENCODER.encode('stale-0');
  const b1 = ENCODER.encode('match-1');
  const b2 = ENCODER.encode('stale-2');
  const b3 = ENCODER.encode('match-3');
  const d1 = Promise.withResolvers();
  const d2 = Promise.withResolvers();
  const d3 = Promise.withResolvers();
  const calls = [];
  const batchSizes = [];
  let drainCount = 0;

  const coreOk = Object.freeze({outcome: RAFT_OPERATION_OUTCOME.CORE_OK});
  const turn = finishBatchedPropose({
    first: {bytes: b0, submittedTerm: '1'},
    extraBatch: [
      {bytes: b1, submittedTerm: '2', deferred: d1},
      {bytes: b2, submittedTerm: '1', deferred: d2},
      {bytes: b3, submittedTerm: '2', deferred: d3},
    ],
    core: (op, arg) => {
      calls.push({op, arg});
      if (op === 'status') return {ok: true, value: {raftState: ROLE_LEADER_CODE, term: '2'}};
      return {ok: true, value: undefined};
    },
    answerRefused: (refused) => refused,
    drainReady: () => {
      drainCount += 1;
      return settledTurn(coreOk);
    },
    recordBatch: (size) => batchSizes.push(size),
  });

  const [r0, r1, r2, r3] = await Promise.all([
    turnChainValue(turn), d1.promise, d2.promise, d3.promise,
  ]);
  assert.equal(calls.length, 2, '1 status read + 1 propose_batch call');
  assert.equal(calls[0].op, 'status');
  assert.equal(calls[1].op, 'propose_batch');
  assert.deepEqual(calls[1].arg, [b1, b3], 'only matching items proposed in exact order');
  assert.deepEqual(batchSizes, [2], 'census recorded matching batch size 2');
  assert.equal(drainCount, 1, 'drainReady ran once');

  assert.equal(r0.outcome, RAFT_OPERATION_OUTCOME.CORE_REFUSED);
  assert.equal(r0.reason, RAFT_PROPOSAL_REFUSAL.SUBMITTING_LEADERSHIP_ENDED);
  assert.equal(r0.submittedTerm, 1);
  assert.equal(r0.term, 2);
  assert.equal(r1.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
  assert.equal(r2.outcome, RAFT_OPERATION_OUTCOME.CORE_REFUSED);
  assert.equal(r2.reason, RAFT_PROPOSAL_REFUSAL.SUBMITTING_LEADERSHIP_ENDED);
  assert.equal(r3.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);

  // Single matching survivor (matching.length === 1) takes existing single `propose` path.
  const singleCalls = [];
  const dSingle = Promise.withResolvers();
  const singleTurn = finishBatchedPropose({
    first: {bytes: b0, submittedTerm: '1'},
    extraBatch: [{bytes: b1, submittedTerm: '2', deferred: dSingle}],
    core: (op, arg) => {
      singleCalls.push({op, arg});
      if (op === 'status') return {ok: true, value: {raftState: ROLE_LEADER_CODE, term: '2'}};
      return {ok: true, value: undefined};
    },
    answerRefused: (refused) => refused,
    drainReady: () => settledTurn(coreOk),
    recordBatch: () => undefined,
  });
  const [sr0, sr1] = await Promise.all([turnChainValue(singleTurn), dSingle.promise]);
  assert.deepEqual(singleCalls.map((call) => call.op), ['status', 'propose'],
    'matching.length === 1 calls single propose (not propose_batch)');
  assert.equal(singleCalls[1].arg, b1);
  assert.equal(sr0.reason, RAFT_PROPOSAL_REFUSAL.SUBMITTING_LEADERSHIP_ENDED);
  assert.equal(sr1.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
});

test('6. leadership transfer in progress: propose_batch returns retryable ' +
  'TRANSFER_IN_PROGRESS for every item in the batch', async () => {
  let holdTimeoutNow = false;
  const cluster = new PartitionNodeCluster({
    partitionId: 'pb2a-transfer',
    replicaIds: [...FOUNDING],
    wrapDatabase: configureWalNormal,
    sendFor: (_from, _peerAddress, packet) => {
      if (holdTimeoutNow && packet.message.msgType === RAFT_RS_MESSAGE_TYPE.TIMEOUT_NOW) {
        // Drop MsgTimeoutNow so lead_transferee stays armed on the leader while we test.
        return {delivered: true};
      }
      return undefined;
    },
  });
  try {
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() !== null, {rounds: SETTLE_ROUNDS}),
      true, 'setup: leader elected');
    const leaderId = cluster.leaderReplicaId();
    const leaderPort = cluster.node(leaderId);

    // Ensure followers are caught up so transferLeadership emits MsgTimeoutNow immediately.
    assert.equal((await turnChainValue(leaderPort.propose('warm-xfer'))).outcome,
      RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(cluster.settle(() => FOUNDING.every((id) =>
      cluster.replica(id).appliedCommands.length === 1), {rounds: COMMIT_ROUNDS}), true);

    holdTimeoutNow = true;
    const xfer = await turnChainValue(leaderPort.transferLeadership({
      successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.MOST_CAUGHT_UP,
    }));
    assert.equal(xfer.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(xfer.reason, RAFT_LEADERSHIP_TRANSFER_REASON.TRANSFER_REQUESTED);

    const coreEntriesBefore = cluster.coreEntries.length;
    const turns = leaderPort.proposeBatch(['during-xfer-0', 'during-xfer-1', 'during-xfer-2']);
    const answers = await Promise.all(turns.map((turn) => turnChainValue(turn)));

    const batchOps = cluster.coreEntries
      .slice(coreEntriesBefore)
      .filter((entry) => entry.operation === 'propose_batch');
    assert.equal(batchOps.length, 1, 'propose_batch entered the core once during transfer');

    for (let index = 0; index < answers.length; index += 1) {
      assert.equal(answers[index].outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE,
        `item ${index} mapped to HOST_FAILURE`);
      assert.equal(answers[index].reason, RAFT_LEADERSHIP_TRANSFER_REASON.TRANSFER_IN_PROGRESS,
        `item ${index} mapped to TRANSFER_IN_PROGRESS`);
      assert.equal(answers[index].retryable, true, `item ${index} is retryable`);
      assert.equal(answers[index].recoveryRequired, false, `item ${index} leaves group usable`);
    }
  } finally {
    cluster.dispose();
  }
});

test('7. k=16 (> DEFAULT_MAX_INFLIGHT_MSGS=8) commits in 1 round with 1 MsgAppend ' +
  'per follower and 1 FULL sync per replica without inflight saturation', async () => {
  const observer = installDurableCommitObserver();
  const leaderAppends = [];
  let recording = false;
  let leaderId = null;
  const cluster = new PartitionNodeCluster({
    partitionId: 'pb2a-k16',
    replicaIds: [...FOUNDING],
    wrapDatabase: configureWalNormal,
    sendFor: (from, peerAddress, packet) => {
      if (recording && from === leaderId &&
          packet.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
          packet.message.entries.length > 0) {
        leaderAppends.push({
          to: cluster.replicaIdOf(peerAddress),
          entryCount: packet.message.entries.length,
        });
      }
      return undefined;
    },
  });
  try {
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() !== null, {rounds: SETTLE_ROUNDS}),
      true, 'setup: leader elected');
    leaderId = cluster.leaderReplicaId();
    const followers = FOUNDING.filter((id) => id !== leaderId);
    const leaderPort = cluster.node(leaderId);

    assert.equal((await turnChainValue(leaderPort.propose('warm-k16'))).outcome,
      RAFT_OPERATION_OUTCOME.CORE_OK);
    assert.equal(cluster.settle(() => FOUNDING.every((id) =>
      cluster.replica(id).appliedCommands.length === 1), {rounds: COMMIT_ROUNDS}), true);

    const eventsBefore = observer.events.length;
    recording = true;

    const batch = Array.from({length: 16}, (_, index) => `batch-k16-${index}`);
    const turns = leaderPort.proposeBatch(batch);
    const answers = await Promise.all(turns.map((turn) => turnChainValue(turn)));
    for (const answer of answers) {
      assert.equal(answer.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    }

    assert.equal(cluster.settle(() => FOUNDING.every((id) =>
      cluster.replica(id).appliedCommands.length === 17), {rounds: COMMIT_ROUNDS}), true,
    'all 16 batched entries committed and applied across all replicas');

    for (const follower of followers) {
      const frames = leaderAppends.filter((append) => append.to === follower);
      assert.equal(frames.length, 1,
        `follower ${follower} received 1 MsgAppend carrying all 16 entries`);
      assert.equal(frames[0].entryCount, 16);
    }

    const fullCommits = countFullCommits(observer.events.slice(eventsBefore));
    assert.equal(fullCommits, 3,
      `16 entries committed with 3 total FULL syncs (1 leader + 2 followers); got ${fullCommits}`);

    for (const id of FOUNDING) {
      assert.deepEqual(cluster.replica(id).appliedCommands.slice(1), batch,
        `replica ${id} applied all 16 entries in exact order`);
    }
  } finally {
    observer.uninstall();
    cluster.dispose();
  }
});

test('8. interleaved ConfChange (ADMIT learner), single propose, proposeBatch, ' +
  'and follower restart preserve membership, order, FULL syncs, and recovery', async () => {
  const observer = installDurableCommitObserver();
  const learnerId = 'pb2a-d';
  const cluster = new PartitionNodeCluster({
    partitionId: 'pb2a-cc-restart',
    replicaIds: [...FOUNDING],
    wrapDatabase: configureWalNormal,
  });
  try {
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() !== null, {rounds: SETTLE_ROUNDS}),
      true, 'setup: leader elected');
    const leaderId = cluster.leaderReplicaId();
    const followers = FOUNDING.filter((id) => id !== leaderId);
    const leaderPort = cluster.node(leaderId);

    // Register learner peer identity and start it alongside founding voters.
    cluster.addReplica(learnerId, [...FOUNDING]);
    const learnerPeerId = cluster.raftPeerIdOf(learnerId);

    const beforeBatch = ['cc-pre-0', 'cc-pre-1', 'cc-pre-2', 'cc-pre-3'];
    const afterBatch = ['cc-post-0', 'cc-post-1', 'cc-post-2', 'cc-post-3'];
    const eventsBefore = observer.events.length;

    // Interleave multi-entry batch -> ConfChange ADMIT -> single propose -> multi-entry batch.
    const preTurns = leaderPort.proposeBatch(beforeBatch);
    const confTurn = leaderPort.proposeConfChange({
      type: RAFT_MEMBERSHIP_OPERATION.ADMIT,
      operationId: 'op-admit-pb2a-d',
      replicaIdentity: learnerId,
      nodeId: `node-${learnerId}`,
    });
    const singleTurn = leaderPort.propose('cc-single-between');
    const postTurns = leaderPort.proposeBatch(afterBatch);

    const preAnswers = await Promise.all(preTurns.map((turn) => turnChainValue(turn)));
    const confAnswer = await turnChainValue(confTurn);
    const singleAnswer = await turnChainValue(singleTurn);
    const postAnswers = await Promise.all(postTurns.map((turn) => turnChainValue(turn)));

    for (const answer of [...preAnswers, confAnswer, singleAnswer, ...postAnswers]) {
      assert.equal(answer.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    }

    const expectedBeforeRestart = [...beforeBatch, 'cc-single-between', ...afterBatch];
    const allFour = [...FOUNDING, learnerId];
    assert.equal(cluster.settle(() => allFour.every((id) =>
      cluster.coreConfState(id).learners.includes(learnerPeerId) &&
      cluster.replica(id).appliedCommands.length === expectedBeforeRestart.length),
    {rounds: SETTLE_ROUNDS}), true,
    'learner admitted and all 9 interleaved entries applied across all 4 replicas');

    for (const id of allFour) {
      assert.deepEqual(cluster.replica(id).appliedCommands, expectedBeforeRestart,
        `replica ${id} applied exact interleaved command sequence`);
    }

    // Restart one follower and verify another batched round commits and recovers cleanly.
    const restartedFollower = followers[0];
    cluster.restart(restartedFollower);
    const recoveryBatch = ['cc-rec-0', 'cc-rec-1', 'cc-rec-2', 'cc-rec-3'];
    const currentLeader = cluster.leaderReplicaId() ?? leaderId;
    const recAnswers = await Promise.all(
      cluster.node(currentLeader).proposeBatch(recoveryBatch).map((turn) => turnChainValue(turn)),
    );
    for (const answer of recAnswers) {
      assert.equal(answer.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    }

    const expectedFinal = [...expectedBeforeRestart, ...recoveryBatch];
    const nonRestarted = allFour.filter((id) => id !== restartedFollower);
    assert.equal(cluster.settle(() =>
      nonRestarted.every((id) =>
        cluster.replica(id).appliedCommands.length === expectedFinal.length) &&
      cluster.replica(restartedFollower).appliedCommands.length === recoveryBatch.length,
    {rounds: SETTLE_ROUNDS}), true,
    'restarted follower applies post-restart batch without re-applying pre-restart entries');

    for (const id of nonRestarted) {
      assert.deepEqual(cluster.replica(id).appliedCommands, expectedFinal,
        `replica ${id} converged to exact post-restart command log`);
    }
    assert.deepEqual(cluster.replica(restartedFollower).appliedCommands, recoveryBatch,
      'restarted follower applied exact post-restart batch in order');
    assert.equal(
      cluster.coreStatus(restartedFollower).applied,
      cluster.coreStatus(currentLeader).applied,
      'restarted follower durable applied index matches leader',
    );
    assert.ok(
      cluster.coreConfState(restartedFollower).learners.includes(learnerPeerId),
      'restarted follower preserved committed learner ConfState across restart',
    );
    assert.ok(countFullCommits(observer.events.slice(eventsBefore)) >= allFour.length,
      'FULL durable commits recorded across replicas during interleaved batch + ConfChange');
  } finally {
    observer.uninstall();
    cluster.dispose();
  }
});
