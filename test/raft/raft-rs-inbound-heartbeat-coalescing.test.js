// Deterministic witnesses for Track 2: raft-rs follower inbound context-free
// MsgHeartbeat queue coalescing and stale-term heartbeat eviction.
//
// Proves:
//   1. Queue bound & commit ordering: 500 context-free MsgHeartbeat(from=1,
//      term=7, commit=10) followed by MsgAppend(index=11) leave at most 1
//      heartbeat ahead of MsgAppend(11); a later MsgHeartbeat(from=1, term=7,
//      commit=11) removes the stale commit=10 slot and appends commit=11 AFTER
//      MsgAppend(11) so MsgAppend(11) drains first and commit=11 immediately
//      follows (also verified at queue capacity bounds and across compaction).
//   2. Out-of-order lower-commit heartbeat: an arriving context-free
//      MsgHeartbeat(commit=9) when commit=11 is already queued for the same
//      (from, term) is superseded without downgrading commit or reordering.
//   3. Higher-term eviction (safe against PreVote): higher-term MsgRequestVote,
//      MsgAppend, MsgHeartbeat, and MsgSnapshot evict stale lower-term
//      context-free heartbeats; higher-term MsgRequestPreVote (and PreVote
//      response / MsgTransferLeader) NEVER evict current-term heartbeats.
//   4. ReadIndex context preservation: MsgHeartbeat envelopes with non-empty
//      context (base64 string, Buffer, Uint8Array, Array, opaque object) are
//      NEVER dropped, coalesced, or evicted, and Buffer/Uint8Array snapshots
//      isolate caller mutation.
//   5. Live raft-rs runtime witness (PartitionNodeCluster): a burst of 500+500
//      stale heartbeats around a leader MsgAppend(N) and commit-advancing
//      MsgHeartbeat(commit=N) drains in ONE turn (2 steps, not 1002), advances
//      follower appliedIndex === commitIndex === lastIndex === N immediately,
//      leaves zero leaked inbound counts/timers/refusals, and preserves live
//      PreVote vs real RequestVote eviction invariants.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_OPERATION_OUTCOME} from '../../src/raft/raft-operation-port-constants.js';
import {
  RAFT_RS_MESSAGE_TYPE,
  RAFT_RS_TRANSPORT_PROTOCOL,
} from '../../src/raft/raft-rs-ingress-constants.js';
import {admitRaftRsMessage} from '../../src/raft/raft-rs-ingress.js';
import {
  clearInboundQueue,
  createInboundQueueState,
  dequeueInboundEnvelope,
  hasHigherTermInboundQueued,
  inboundQueueLength,
  queueInboundEnvelope,
} from '../../src/raft/raft-rs-inbound-queue.js';
import {
  DEFAULT_MAX_INBOUND_QUEUE_BYTES,
  DEFAULT_MAX_INBOUND_QUEUE_LENGTH,
  RUNTIME_REASON,
} from '../../src/raft/raft-rs-runtime-owner-constants.js';
import {tuningOf} from '../../src/raft/raft-rs-runtime-tuning.js';
import {setActualCoreEntryObserver} from '../../src/raft/raft-rs-runtime-owner.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {
  DELIVERED_TO_PEER,
  PARTITION_TIMING,
  PartitionNodeCluster,
} from './raft-rs-backend/partition-node-cluster.js';

const GROUP_ID = 'hb-coalesce-group';
const FOLLOWER_PEER = '2';
const LEADER_PEER = '1';
const CANDIDATE_PEER = '3';
const BURST_SIZE = 500;
const ENVELOPE_FIXED_BYTES = 64;
const SETTLE_LIMIT = 400;
const WARM_ROUNDS = 3;

function makeGroup() {
  return createInboundQueueState();
}

function makeEnvelope(message) {
  return {groupId: GROUP_ID, to: FOLLOWER_PEER, message};
}

function heartbeatEnvelope({from = LEADER_PEER, term = '7', commit = '10', context} = {}) {
  const message = {
    msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT,
    from,
    to: FOLLOWER_PEER,
    term,
    commit,
  };
  if (context !== undefined) {
    message.context = context;
  }
  return makeEnvelope(message);
}

function appendEnvelope({
  from = LEADER_PEER, term = '7', index = '11', commit = '10', entries = [],
} = {}) {
  return makeEnvelope({
    msgType: RAFT_RS_MESSAGE_TYPE.APPEND,
    from,
    to: FOLLOWER_PEER,
    term,
    index,
    logTerm: term,
    commit,
    entries,
  });
}

function voteEnvelope({msgType, from = CANDIDATE_PEER, term = '8', index = '11'} = {}) {
  return makeEnvelope({
    msgType,
    from,
    to: FOLLOWER_PEER,
    term,
    index,
    logTerm: term,
  });
}

function drainAll(group) {
  const drained = [];
  while (inboundQueueLength(group) > 0) {
    drained.push(dequeueInboundEnvelope(group));
  }
  return drained;
}

test('1. context-free MsgHeartbeat burst coalesces to 1 and newer commit moves after MsgAppend',
  () => {
    const group = makeGroup();
    for (let i = 0; i < BURST_SIZE; i += 1) {
      assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({commit: '10'})), true);
    }
    assert.equal(inboundQueueLength(group), 1,
      '500 context-free heartbeats coalesce to 1 queued slot');
    assert.equal(group.inbound.length, 1,
      'backing array stays compact without tombstone accumulation');
    assert.equal(group.inboundBytes, ENVELOPE_FIXED_BYTES);

    assert.equal(queueInboundEnvelope(group, appendEnvelope({index: '11', commit: '10'})), true);
    assert.equal(inboundQueueLength(group), 2,
      'at most 1 context-free heartbeat precedes MsgAppend(11)');

    // Interleaved duplicate commit=10 heartbeats stay bounded and never pile up.
    for (let i = 0; i < BURST_SIZE; i += 1) {
      assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({commit: '10'})), true);
    }
    assert.equal(inboundQueueLength(group), 2,
      'additional commit=10 heartbeats coalesce cleanly without queue growth');

    // Commit-advancing heartbeat removes any older commit=10 slot and lands AFTER MsgAppend(11).
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({commit: '11'})), true);
    assert.equal(inboundQueueLength(group), 2);
    assert.equal(group.inboundBytes, ENVELOPE_FIXED_BYTES * 2);

    const drained = drainAll(group);
    assert.equal(drained.length, 2);
    assert.equal(drained[0].message.msgType, RAFT_RS_MESSAGE_TYPE.APPEND);
    assert.equal(drained[0].message.index, '11');
    assert.equal(drained[1].message.msgType, RAFT_RS_MESSAGE_TYPE.HEARTBEAT);
    assert.equal(drained[1].message.commit, '11');
    assert.equal(inboundQueueLength(group), 0);
    assert.equal(group.inboundBytes, 0);
    assert.equal(group.inboundHeartbeats.size, 0);
    assert.equal(dequeueInboundEnvelope(group), undefined);
  });

test('1b. capacity checks are atomic on overflow and allow in-bound coalescing at full length',
  () => {
    const group = makeGroup();
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({term: '7', commit: '10'})), true);
    for (let i = 1; i < DEFAULT_MAX_INBOUND_QUEUE_LENGTH; i += 1) {
      assert.equal(queueInboundEnvelope(group, appendEnvelope({term: '7', index: String(i)})),
        true);
    }
    assert.equal(inboundQueueLength(group), DEFAULT_MAX_INBOUND_QUEUE_LENGTH);

    // Coalescing a higher-commit heartbeat for the already-queued (1, 7) keeps count at bound.
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({term: '7', commit: '11'})), true);
    assert.equal(inboundQueueLength(group), DEFAULT_MAX_INBOUND_QUEUE_LENGTH);
    assert.equal(group.inboundHeartbeats.size, 1);

    // An uncoalescable same-term append at full queue is rejected without mutating state.
    const bytesBefore = group.inboundBytes;
    assert.equal(queueInboundEnvelope(group, appendEnvelope({term: '7', index: '99999'})), false);
    assert.equal(inboundQueueLength(group), DEFAULT_MAX_INBOUND_QUEUE_LENGTH);
    assert.equal(group.inboundBytes, bytesBefore);

    // Byte-bound overflow rejection with a higher-term append does NOT evict queued heartbeats.
    const oversized = appendEnvelope({
      term: '8',
      index: '1',
      entries: [{term: '8', index: '1', entryType: 0, data: 'A'.repeat(
        DEFAULT_MAX_INBOUND_QUEUE_BYTES,
      )}],
    });
    assert.equal(queueInboundEnvelope(group, oversized), false);
    assert.equal(inboundQueueLength(group), DEFAULT_MAX_INBOUND_QUEUE_LENGTH);
    assert.equal(group.inboundBytes, bytesBefore);
    assert.equal(group.inboundHeartbeats.size, 1,
      'rejected higher-term envelope leaves previously queued heartbeat untouched');
    clearInboundQueue(group);
    assert.equal(inboundQueueLength(group), 0);
    assert.equal(group.inboundBytes, 0);
    assert.equal(group.inboundHeartbeats.size, 0);
  });

test('2. out-of-order lower-commit heartbeat is dropped without downgrading commit or order',
  () => {
    const group = makeGroup();
    assert.equal(queueInboundEnvelope(group, appendEnvelope({index: '11', commit: '10'})), true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({commit: '11'})), true);
    const bytesBefore = group.inboundBytes;

    // Delayed lower-commit arrivals from the same (from, term) are superseded cleanly.
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({commit: '9'})), true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({commit: '10'})), true);
    assert.equal(inboundQueueLength(group), 2);
    assert.equal(group.inboundBytes, bytesBefore);

    const drained = drainAll(group);
    assert.deepEqual(
      drained.map((env) => ({msgType: env.message.msgType, commit: env.message.commit})),
      [
        {msgType: RAFT_RS_MESSAGE_TYPE.APPEND, commit: '10'},
        {msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT, commit: '11'},
      ],
      'commit=11 remains after MsgAppend(11) and is never downgraded by commit=9/10',
    );
    assert.equal(group.inboundBytes, 0);
    assert.equal(group.inboundHeartbeats.size, 0);
  });

test('3. higher-term eviction evicts stale heartbeats on real term-advancing types only, ' +
  'never on MsgRequestPreVote', () => {
  // PreVote and non-term-advancing types must NEVER evict current-term heartbeats.
  for (const nonEvictingType of [
    RAFT_RS_MESSAGE_TYPE.REQUEST_PRE_VOTE,
    RAFT_RS_MESSAGE_TYPE.REQUEST_PRE_VOTE_RESPONSE,
    RAFT_RS_MESSAGE_TYPE.TRANSFER_LEADER,
  ]) {
    const group = makeGroup();
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({term: '7', commit: '10'})), true);
    assert.equal(queueInboundEnvelope(group, voteEnvelope({
      msgType: nonEvictingType,
      term: '8',
    })), true);
    assert.equal(inboundQueueLength(group), 2,
      `msgType=${nonEvictingType} at higher term must not evict current-term heartbeat`);
    assert.equal(group.inboundHeartbeats.size, 1);
    const drained = drainAll(group);
    assert.deepEqual(
      drained.map((env) => ({msgType: env.message.msgType, term: env.message.term})),
      [
        {msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT, term: '7'},
        {msgType: nonEvictingType, term: '8'},
      ],
    );
    assert.equal(group.inboundBytes, 0);
  }

  // Real higher-term term-advancing messages evict stale lower-term context-free heartbeats.
  const evictingCases = [
    {
      label: 'MsgRequestVote',
      envelope: voteEnvelope({msgType: RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE, term: '8'}),
    },
    {
      label: 'MsgAppend',
      envelope: appendEnvelope({from: CANDIDATE_PEER, term: '8', index: '12', commit: '11'}),
    },
    {
      label: 'MsgHeartbeat',
      envelope: heartbeatEnvelope({from: CANDIDATE_PEER, term: '8', commit: '12'}),
    },
    {
      label: 'MsgSnapshot',
      envelope: makeEnvelope({
        msgType: RAFT_RS_MESSAGE_TYPE.SNAPSHOT,
        from: CANDIDATE_PEER,
        to: FOLLOWER_PEER,
        term: '8',
      }),
    },
  ];
  for (const {label, envelope} of evictingCases) {
    const group = makeGroup();
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({from: '1', term: '6', commit: '8'})),
      true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({from: '1', term: '7', commit: '10'})),
      true);
    assert.equal(inboundQueueLength(group), 1, `${label}: term 7 already evicted term 6`);
    assert.equal(hasHigherTermInboundQueued(group, '6'), true);
    assert.equal(hasHigherTermInboundQueued(group, '7'), false);

    assert.equal(queueInboundEnvelope(group, envelope), true);
    assert.equal(inboundQueueLength(group), 1,
      `${label} at term 8 evicts stale term 7 context-free heartbeat`);
    assert.equal(hasHigherTermInboundQueued(group, '7'), true);
    const drained = drainAll(group);
    assert.equal(drained.length, 1);
    assert.equal(drained[0].message.msgType, envelope.message.msgType);
    assert.equal(drained[0].message.term, '8');
    assert.equal(group.inboundBytes, 0);
    assert.equal(group.inboundHeartbeats.size, 0);
  }
});

test('3b. compaction across interior tombstones keeps heartbeat slot indices and bytes exact',
  () => {
    const group = makeGroup();
    // Create 80 interleaved appends + heartbeats so interior tombstones trigger compaction.
    for (let i = 1; i <= 80; i += 1) {
      assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({
        from: LEADER_PEER, term: '7', commit: String(i),
      })), true);
      assert.equal(queueInboundEnvelope(group, appendEnvelope({
        from: LEADER_PEER, term: '7', index: String(i), commit: String(i),
      })), true);
    }
    assert.equal(inboundQueueLength(group), 81, '80 appends plus 1 coalesced heartbeat');
    assert.equal(group.inboundHeartbeats.size, 1);

    // Higher-term RequestVote must evict the exact post-compaction heartbeat slot.
    assert.equal(queueInboundEnvelope(group, voteEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE, term: '8',
    })), true);
    assert.equal(inboundQueueLength(group), 81, '80 appends plus 1 term-8 RequestVote');
    assert.equal(group.inboundHeartbeats.size, 0);

    const drained = drainAll(group);
    assert.equal(drained.length, 81);
    assert.equal(drained.some((env) => env.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT),
      false, 'evicted heartbeat never appears in drained output');
    assert.equal(drained.at(-1).message.msgType, RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE);
    assert.equal(group.inboundBytes, 0);
    assert.equal(group.inboundHeartbeats.size, 0);
  });

test('4. ReadIndex context-bearing MsgHeartbeats are never dropped, coalesced, or evicted',
  () => {
    const group = makeGroup();
    const bufCtx = Buffer.from('read-1');
    const u8Ctx = new Uint8Array([10, 20, 30]);
    const strCtx = Buffer.from('read-str').toString('base64');
    const arrCtx = [1, 2, 3];
    const opaqueCtx = {readId: 'opaque-read'};

    // Interleave context-free and context-bearing heartbeats.
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({term: '7', commit: '10'})), true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({
      term: '7', commit: '10', context: strCtx,
    })), true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({
      term: '7', commit: '10', context: strCtx,
    })), true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({
      term: '7', commit: '10', context: bufCtx,
    })), true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({
      term: '7', commit: '10', context: u8Ctx,
    })), true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({
      term: '7', commit: '10', context: arrCtx,
    })), true);
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({
      term: '7', commit: '10', context: opaqueCtx,
    })), true);

    // Mutate caller buffers after enqueue to verify snapshot isolation.
    bufCtx.fill(0);
    u8Ctx.fill(0);
    arrCtx.push(99);

    // Same-term context-free heartbeat coalesces ONLY the context-free slot, never ReadIndex ones.
    assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({term: '7', commit: '11'})), true);
    assert.equal(inboundQueueLength(group), 7,
      '6 context-bearing heartbeats + 1 coalesced context-free heartbeat');

    // Higher-term RequestVote evicts ONLY the context-free heartbeat, never ReadIndex ones.
    assert.equal(queueInboundEnvelope(group, voteEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE, term: '8',
    })), true);
    assert.equal(inboundQueueLength(group), 7,
      'all 6 context-bearing heartbeats survive higher-term eviction + RequestVote appended');

    const drained = drainAll(group);
    assert.equal(drained.length, 7);
    assert.equal(drained[0].message.context, strCtx);
    assert.equal(drained[1].message.context, strCtx);
    assert.deepEqual(drained[2].message.context, Buffer.from('read-1'));
    assert.deepEqual(drained[3].message.context, new Uint8Array([10, 20, 30]));
    assert.deepEqual(drained[4].message.context, [1, 2, 3]);
    assert.deepEqual(drained[5].message.context, opaqueCtx);
    assert.equal(drained[6].message.msgType, RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE);
    assert.equal(group.inboundBytes, 0);
    assert.equal(group.inboundHeartbeats.size, 0);

    // Empty-context representations (undefined, null, '', 0-byte Buffer/Uint8Array, []) coalesce.
    for (const emptyContext of [undefined, null, '', Buffer.alloc(0), new Uint8Array(0), []]) {
      assert.equal(queueInboundEnvelope(group, heartbeatEnvelope({
        term: '9', commit: '20', context: emptyContext,
      })), true);
    }
    assert.equal(inboundQueueLength(group), 1,
      'all empty-context heartbeat variants coalesce to a single slot');
    drainAll(group);
    assert.equal(group.inboundBytes, 0);
    assert.equal(group.inboundHeartbeats.size, 0);
  });

function flushSelectedEnvelopes(queue, cluster, clock, predicate) {
  const remaining = [];
  const batch = [];
  for (const item of queue) {
    if (predicate(item)) batch.push(item);
    else remaining.push(item);
  }
  queue.length = 0;
  queue.push(...remaining);
  for (const item of batch) {
    cluster.node(item.to).step(item.envelope);
  }
  clock.advance(0);
}

class LiveFollowerScenario {
  constructor(partitionId) {
    this.clock = new VirtualTimeSource({startMs: 0});
    this.queue = [];
    this.replicas = [1, 2, 3].map((idx) => `${partitionId}-r${idx}`);
    const enqueue = (from, address, envelope) => {
      this.queue.push({from, to: this.cluster.replicaIdOf(address), envelope});
      return DELIVERED_TO_PEER;
    };
    this.cluster = new PartitionNodeCluster({
      partitionId,
      replicaIds: this.replicas,
      substrateFor: () => ({timeSource: this.clock}),
      sendFor: enqueue,
    });
  }

  port(replicaId) {
    return this.cluster.node(replicaId);
  }

  deliver(predicate) {
    flushSelectedEnvelopes(this.queue, this.cluster, this.clock, predicate);
  }

  settle(predicate = () => true) {
    let round = 0;
    while (round < SETTLE_LIMIT) {
      if (!this.queue.some(predicate)) return;
      this.deliver(predicate);
      round += 1;
    }
    throw new Error('partition did not settle');
  }

  take(predicate) {
    const index = this.queue.findIndex(predicate);
    return index < 0 ? null : this.queue.splice(index, 1)[0];
  }

  heartbeat(leaderId) {
    const ticks = tuningOf(PARTITION_TIMING).heartbeatTick;
    for (let tick = 0; tick < ticks; tick += 1) {
      this.port(leaderId).tick();
    }
  }

  async elect(leaderId) {
    await turnChainValue(this.port(leaderId).campaign());
    this.settle();
    for (let round = 0; round < WARM_ROUNDS; round += 1) {
      this.heartbeat(leaderId);
      this.settle();
    }
    assert.equal(this.port(leaderId).readStatus().role, RAFT_ROLE.LEADER);
  }

  dispose() {
    setActualCoreEntryObserver(null);
    this.cluster.dispose();
  }
}

test('5. live raft-rs follower drains 500+500 stale heartbeats + append + commit heartbeat in ' +
  'one turn with immediate commit/apply advance and exact timer/queue custody', async () => {
  const partitionId = 'live-hb-coalesce-r4';
  const scenario = new LiveFollowerScenario(partitionId);
  const [LEADER, FOLLOWER, OTHER] = scenario.replicas;
  try {
    await scenario.elect(LEADER);
    await turnChainValue(scenario.port(LEADER).propose({entry: 'base'}));
    scenario.settle();
    scenario.heartbeat(LEADER);
    scenario.settle();

    const baseStatus = scenario.port(FOLLOWER).readStatus();
    const baseIndex = baseStatus.lastIndex;
    assert.equal(baseStatus.appliedIndex, baseIndex);
    assert.equal(baseStatus.commitIndex, baseIndex);

    // Capture a real leader context-free MsgHeartbeat(commit = baseIndex).
    scenario.heartbeat(LEADER);
    const staleHeartbeat = scenario.take((item) =>
      item.to === FOLLOWER && item.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT);
    assert.ok(staleHeartbeat, 'leader produced stale-commit heartbeat');
    assert.equal(Number(staleHeartbeat.envelope.message.commit), baseIndex);
    scenario.settle((item) => item.to !== FOLLOWER);
    scenario.queue = scenario.queue.filter((item) => item.to !== FOLLOWER);

    // Part 5a (exact r4 follower stall): propose entry N, let FOLLOWER append N
    // and reply AppendResponse(N) so LEADER commits N and emits a real
    // MsgHeartbeat(commit = N) for FOLLOWER while FOLLOWER is still at
    // appliedIndex === commitIndex === N - 1.
    const nextIndex = baseIndex + 1;
    await turnChainValue(scenario.port(LEADER).propose({entry: 'r4-stall-entry'}));
    const appendN = scenario.take((item) =>
      item.to === FOLLOWER &&
      item.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
      (item.envelope.message.entries ?? []).length > 0);
    assert.ok(appendN, 'leader produced MsgAppend(N) for follower');
    // Deliver ONLY MsgAppend(N) to FOLLOWER so FOLLOWER persists N (lastIndex=N)
    // while commitIndex/appliedIndex remain baseIndex (N-1).
    scenario.port(FOLLOWER).step(appendN.envelope);
    scenario.clock.advance(0);
    const appendedStatus = scenario.port(FOLLOWER).readStatus();
    assert.equal(appendedStatus.lastIndex, nextIndex);
    assert.equal(appendedStatus.commitIndex, baseIndex);
    assert.equal(appendedStatus.appliedIndex, baseIndex);
    // Let LEADER receive FOLLOWER's AppendResponse(N) and commit N without
    // delivering the leader's commit broadcast to FOLLOWER yet.
    scenario.settle((item) => item.to !== FOLLOWER);
    assert.equal(scenario.port(LEADER).readStatus().commitIndex, nextIndex,
      'leader committed N after follower AppendResponse(N)');
    scenario.queue = scenario.queue.filter((item) => item.to !== FOLLOWER);
    scenario.heartbeat(LEADER);
    const commitHeartbeatN = scenario.take((item) =>
      item.to === FOLLOWER &&
      item.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.HEARTBEAT &&
      Number(item.envelope.message.commit) === nextIndex);
    assert.ok(commitHeartbeatN, 'leader produced real MsgHeartbeat(commit = N)');
    scenario.settle((item) => item.to !== FOLLOWER);
    scenario.queue = scenario.queue.filter((item) => item.to !== FOLLOWER);
    assert.equal(scenario.clock.pendingTimerCount(), 0,
      'setup leaves zero pending timers before measured r4 burst');

    // Burst 500 stale commit=(N-1) heartbeats -> real commit=N heartbeat ->
    // 500 out-of-order stale commit=(N-1) heartbeats into FOLLOWER.
    for (let i = 0; i < BURST_SIZE; i += 1) {
      const res = turnChainValue(scenario.port(FOLLOWER).step(staleHeartbeat.envelope));
      assert.equal(res.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
      assert.equal(res.reason, RUNTIME_REASON.INBOUND_ENQUEUED);
    }
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 1,
      '500 stale heartbeats coalesce to 1 in the real runtime owner');

    assert.equal(
      turnChainValue(scenario.port(FOLLOWER).step(commitHeartbeatN.envelope)).reason,
      RUNTIME_REASON.INBOUND_ENQUEUED,
    );
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 1,
      'commit=N heartbeat coalesces with and replaces stale commit=N-1 slot');

    for (let i = 0; i < BURST_SIZE; i += 1) {
      assert.equal(
        turnChainValue(scenario.port(FOLLOWER).step(staleHeartbeat.envelope)).reason,
        RUNTIME_REASON.INBOUND_ENQUEUED,
      );
    }
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 1,
      '500 out-of-order lower-commit heartbeats are superseded without downgrading commit=N');
    assert.equal(scenario.clock.pendingTimerCount(), 1,
      'exactly one owned inbound drain timer is armed');

    let followerSteps = 0;
    setActualCoreEntryObserver((entry) => {
      if (entry.groupId === partitionId && entry.operation === 'step') {
        followerSteps += 1;
      }
    });
    scenario.clock.advance(0);
    setActualCoreEntryObserver(null);

    const afterPartA = scenario.port(FOLLOWER).readStatus();
    assert.equal(followerSteps, 1,
      'single drain turn stepped exactly 1 coalesced heartbeat, not 1001');
    assert.equal(afterPartA.lastIndex, nextIndex);
    assert.equal(afterPartA.commitIndex, nextIndex,
      'follower commitIndex immediately reached N in one drain turn');
    assert.equal(afterPartA.appliedIndex, nextIndex,
      'follower appliedIndex immediately reached N in one drain turn');
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 0);
    assert.equal(scenario.clock.pendingTimerCount(), 0);
    assert.deepEqual(afterPartA.inboundStepRefusals ?? [], [],
      'coalesced heartbeats record zero spurious queue-full refusals');
    scenario.queue = scenario.queue.filter((item) => item.to !== FOLLOWER);

    // Part 5b (Append -> Commit-Heartbeat ordering): propose entry M = N + 1,
    // burst 500 stale commit=N heartbeats -> MsgAppend(M) -> 500 stale commit=N
    // heartbeats -> MsgHeartbeat(commit=M). Removing stale commit=N and
    // appending commit=M AFTER MsgAppend(M) guarantees MsgAppend(M) persists M
    // before commit=M steps (avoiding local-log-guard PEER_COMMIT_BEYOND_LOCAL_LOG
    // and immediately advancing commitIndex/appliedIndex to M in one drain turn).
    const indexM = nextIndex + 1;
    await turnChainValue(scenario.port(LEADER).propose({entry: 'append-then-commit-hb'}));
    const appendM = scenario.take((item) =>
      item.to === FOLLOWER &&
      item.envelope.message.msgType === RAFT_RS_MESSAGE_TYPE.APPEND &&
      (item.envelope.message.entries ?? []).length > 0);
    assert.ok(appendM, 'leader produced MsgAppend(M) for follower');
    scenario.settle((item) => item.to !== FOLLOWER);
    assert.equal(scenario.port(LEADER).readStatus().commitIndex, indexM);
    scenario.queue = scenario.queue.filter((item) => item.to !== FOLLOWER);

    const commitHeartbeatM = {
      ...commitHeartbeatN.envelope,
      message: {...commitHeartbeatN.envelope.message, commit: String(indexM)},
    };
    for (let i = 0; i < BURST_SIZE; i += 1) {
      scenario.port(FOLLOWER).step(commitHeartbeatN.envelope);
    }
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 1);
    scenario.port(FOLLOWER).step(appendM.envelope);
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 2);
    for (let i = 0; i < BURST_SIZE; i += 1) {
      scenario.port(FOLLOWER).step(commitHeartbeatN.envelope);
    }
    scenario.port(FOLLOWER).step(commitHeartbeatM);
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 2,
      'commit=M heartbeat removes older commit=N ahead of MsgAppend(M) and appends after it');
    assert.equal(scenario.clock.pendingTimerCount(), 1);

    let partBSteps = 0;
    setActualCoreEntryObserver((entry) => {
      if (entry.groupId === partitionId && entry.operation === 'step') {
        partBSteps += 1;
      }
    });
    scenario.clock.advance(0);
    setActualCoreEntryObserver(null);

    const afterDrain = scenario.port(FOLLOWER).readStatus();
    const afterAuthority = scenario.port(FOLLOWER).observeCurrentAuthority();
    assert.equal(partBSteps, 2,
      'single drain turn stepped exactly 2 envelopes (MsgAppend(M) then MsgHeartbeat(M))');
    assert.equal(afterDrain.lastIndex, indexM);
    assert.equal(afterDrain.commitIndex, indexM,
      'follower commitIndex immediately reached M in one drain turn without reseed hold');
    assert.equal(afterDrain.appliedIndex, indexM,
      'follower appliedIndex immediately reached M in one drain turn');
    assert.equal(afterAuthority.inboundQueued, 0,
      'inbound queue emptied cleanly with zero leaked count');
    assert.equal(scenario.clock.pendingTimerCount(), 0,
      'drain timer retired cleanly with zero leaked handles');
    assert.deepEqual(afterDrain.inboundStepRefusals ?? [], [],
      'zero inbound refusals or local-log-guard holds');

    // Part 5c: Live PreVote vs real RequestVote eviction witness on the real runtime owner.
    const termNow = BigInt(afterDrain.term);
    const otherPeer = scenario.cluster.raftPeerIdOf(OTHER);
    const followerPeer = scenario.cluster.raftPeerIdOf(FOLLOWER);
    for (let i = 0; i < 200; i += 1) {
      scenario.port(FOLLOWER).step(commitHeartbeatM);
    }
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 1);

    const preVote = {
      groupId: partitionId,
      to: followerPeer,
      message: {
        msgType: RAFT_RS_MESSAGE_TYPE.REQUEST_PRE_VOTE,
        from: otherPeer,
        to: followerPeer,
        term: String(termNow + 1n),
        index: String(indexM),
        logTerm: String(termNow),
      },
    };
    assert.equal(
      turnChainValue(scenario.port(FOLLOWER).step(preVote)).reason,
      RUNTIME_REASON.INBOUND_ENQUEUED,
    );
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 2,
      'live higher-term MsgRequestPreVote preserves current-term context-free heartbeat');

    const realVote = {
      groupId: partitionId,
      to: followerPeer,
      message: {
        msgType: RAFT_RS_MESSAGE_TYPE.REQUEST_VOTE,
        from: otherPeer,
        to: followerPeer,
        term: String(termNow + 1n),
        index: String(indexM),
        logTerm: String(termNow),
      },
    };
    assert.equal(
      turnChainValue(scenario.port(FOLLOWER).step(realVote)).reason,
      RUNTIME_REASON.INBOUND_ENQUEUED,
    );
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 2,
      'live higher-term MsgRequestVote evicts stale current-term heartbeat (keeping PreVote + Vote)');

    scenario.clock.advance(0);
    assert.equal(scenario.port(FOLLOWER).observeCurrentAuthority().inboundQueued, 0);
    assert.equal(scenario.clock.pendingTimerCount(), 0);
  } finally {
    scenario.dispose();
  }
});

const ENTRY_FIXED_BYTES = 32;

function wireHeartbeatEnvelope(options = {}) {
  const {
    msgType = RAFT_RS_MESSAGE_TYPE.HEARTBEAT,
    from = LEADER_PEER,
    to = FOLLOWER_PEER,
    term = '7',
    commit = '10',
    includeEntries = true,
    context,
  } = options;
  const message = {
    from,
    to,
    term,
    logTerm: '0',
    index: '0',
    msgType,
    commit,
    reject: false,
    rejectHint: '0',
  };
  if (includeEntries) {
    message.entries = Object.hasOwn(options, 'entries') ? options.entries : [];
  }
  if (context !== undefined) {
    message.context = context;
  }
  return {
    protocol: RAFT_RS_TRANSPORT_PROTOCOL,
    groupId: GROUP_ID,
    from: message.from,
    to: message.to,
    message,
  };
}

function countDescriptorVisits(fn) {
  const original = Object.getOwnPropertyDescriptor;
  let visits = 0;
  Object.getOwnPropertyDescriptor = (target, key) => {
    visits += 1;
    return original(target, key);
  };
  try {
    const result = fn();
    return {result, visits};
  } finally {
    Object.getOwnPropertyDescriptor = original;
  }
}

test('6. production-shaped empty-entries heartbeats and responses avoid descriptor traversal ' +
  'while preserving isolation, field presence, aliases, coalescing and queue limits', () => {
  for (const msgType of [
    RAFT_RS_MESSAGE_TYPE.HEARTBEAT,
    RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
  ]) {
    const group = makeGroup();
    const inbound = wireHeartbeatEnvelope({msgType});
    const originalEntries = inbound.message.entries;
    const admission = admitRaftRsMessage({
      envelope: inbound,
      localGroupId: GROUP_ID,
      localPeerId: FOLLOWER_PEER,
    });
    assert.equal(admission.admitted, true,
      `production-shaped msgType=${msgType} envelope must pass ingress admission`);

    const {result: queued, visits} = countDescriptorVisits(
      () => queueInboundEnvelope(group, inbound),
    );
    assert.equal(queued, true);
    assert.equal(visits, 0,
      `msgType=${msgType} with plain empty entries avoids deepFreeze descriptor traversal`);
    assert.equal(group.inboundBytes, ENVELOPE_FIXED_BYTES);

    // Caller mutations after enqueue must not leak into the queued snapshot.
    inbound.from = 'mutated-sender';
    inbound.message.commit = '999';
    inbound.message.reject = true;
    assert.throws(() => {
      originalEntries.push({term: '9', index: '9'});
    }, TypeError, 'original plain empty entries array is frozen in place');

    const snap = dequeueInboundEnvelope(group);
    assert.deepEqual(snap, wireHeartbeatEnvelope({msgType}));
    assert.equal(Object.hasOwn(snap.message, 'entries'), true);
    assert.strictEqual(snap.message.entries, originalEntries);
    assert.equal(Object.isFrozen(snap), true);
    assert.equal(Object.isFrozen(snap.message), true);
    assert.equal(Object.isFrozen(snap.message.entries), true);
    assert.equal(group.inboundBytes, 0);
  }

  // Presence vs absence of entries, already-frozen empty entries, and single getter read.
  const group = makeGroup();
  const absentEnv = wireHeartbeatEnvelope({includeEntries: false});
  const undefEnv = wireHeartbeatEnvelope({entries: undefined});
  const nullEnv = wireHeartbeatEnvelope({entries: null});
  const preFrozenEntries = Object.freeze([]);
  const preFrozenEnv = wireHeartbeatEnvelope({
    msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
    entries: preFrozenEntries,
  });

  for (const [label, env] of [
    ['absent', absentEnv],
    ['undefined', undefEnv],
    ['null', nullEnv],
    ['preFrozen', preFrozenEnv],
  ]) {
    const {result, visits} = countDescriptorVisits(() => queueInboundEnvelope(group, env));
    assert.equal(result, true, `${label} envelope queues`);
    assert.equal(visits, 0, `${label} envelope stays on flat freeze`);
  }
  const drainedShapes = drainAll(group);
  // absent, undefined and null are all context-free heartbeats with same (from, term, commit)
  // so they coalesce to the latest arrival (nullEnv), followed by preFrozenEnv response.
  assert.equal(drainedShapes.length, 2);
  assert.equal(Object.hasOwn(drainedShapes[0].message, 'entries'), true);
  assert.equal(drainedShapes[0].message.entries, null);
  assert.strictEqual(drainedShapes[1].message.entries, preFrozenEntries);
  assert.equal(Object.isFrozen(drainedShapes[1].message.entries), true);

  // Verify absent and undefined entries independently without coalescing.
  assert.equal(queueInboundEnvelope(group, absentEnv), true);
  const absentSnap = dequeueInboundEnvelope(group);
  assert.equal(Object.hasOwn(absentSnap.message, 'entries'), false);
  assert.equal(queueInboundEnvelope(group, undefEnv), true);
  const undefSnap = dequeueInboundEnvelope(group);
  assert.equal(Object.hasOwn(undefSnap.message, 'entries'), true);
  assert.equal(undefSnap.message.entries, undefined);

  // Getter on message is read once during shallow copy (no TOCTOU double-read).
  let primitiveReads = 0;
  const getterFlatEnv = wireHeartbeatEnvelope({
    msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
  });
  Object.defineProperty(getterFlatEnv.message, 'probeTag', {
    enumerable: true,
    get() {
      primitiveReads += 1;
      return primitiveReads === 1 ? 'stable' : {mutated: true};
    },
  });
  const {visits: getterVisits} = countDescriptorVisits(
    () => queueInboundEnvelope(group, getterFlatEnv),
  );
  assert.equal(primitiveReads, 1, 'message getter is read only once');
  assert.equal(getterVisits, 0);
  const getterSnap = dequeueInboundEnvelope(group);
  assert.equal(getterSnap.message.probeTag, 'stable');

  // Coalescing, FIFO ordering, and capacity limits still hold for wire empty-entries messages.
  for (let i = 0; i < 50; i += 1) {
    assert.equal(queueInboundEnvelope(group, wireHeartbeatEnvelope({commit: '10'})), true);
  }
  assert.equal(inboundQueueLength(group), 1);
  assert.equal(queueInboundEnvelope(group, wireHeartbeatEnvelope({
    msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
    commit: '10',
  })), true);
  assert.equal(queueInboundEnvelope(group, wireHeartbeatEnvelope({commit: '11'})), true);
  assert.equal(queueInboundEnvelope(group, wireHeartbeatEnvelope({commit: '9'})), true);
  assert.equal(inboundQueueLength(group), 2);
  assert.equal(group.inboundBytes, ENVELOPE_FIXED_BYTES * 2);

  const ordered = drainAll(group);
  assert.deepEqual(
    ordered.map((env) => ({msgType: env.message.msgType, commit: env.message.commit})),
    [
      {msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE, commit: '10'},
      {msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT, commit: '11'},
    ],
  );
  assert.equal(group.inboundBytes, 0);

  // Length capacity limit still rejects overflow cleanly with wire empty-entries envelopes.
  for (let i = 0; i < DEFAULT_MAX_INBOUND_QUEUE_LENGTH; i += 1) {
    assert.equal(queueInboundEnvelope(group, wireHeartbeatEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
      commit: String(i),
    })), true);
  }
  const bytesAtCap = group.inboundBytes;
  assert.equal(queueInboundEnvelope(group, wireHeartbeatEnvelope({
    msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
    commit: 'overflow',
  })), false);
  assert.equal(inboundQueueLength(group), DEFAULT_MAX_INBOUND_QUEUE_LENGTH);
  assert.equal(group.inboundBytes, bytesAtCap);
  clearInboundQueue(group);
  assert.equal(group.inboundBytes, 0);
});

test('7. context-bearing, non-empty, decorated empty-entries and symbol-bearing envelopes ' +
  'preserve general deepFreeze and isolation semantics', () => {
  const group = makeGroup();

  // Context with data alongside empty entries still clones context and deep-freezes.
  const bufCtx = Buffer.from('read-ctx');
  const u8Ctx = new Uint8Array([4, 5, 6]);
  const arrCtx = [7, 8];
  const ctxEnvBuf = wireHeartbeatEnvelope({context: bufCtx});
  const ctxEnvU8 = wireHeartbeatEnvelope({context: u8Ctx});
  const ctxEnvArr = wireHeartbeatEnvelope({context: arrCtx});
  for (const env of [ctxEnvBuf, ctxEnvU8, ctxEnvArr]) {
    const {result, visits} = countDescriptorVisits(() => queueInboundEnvelope(group, env));
    assert.equal(result, true);
    assert.ok(visits > 0, 'context-bearing envelope routes through deepFreeze');
  }
  bufCtx.fill(0);
  u8Ctx.fill(0);
  arrCtx.push(99);
  assert.equal(inboundQueueLength(group), 3, 'context-bearing heartbeats never coalesce');
  const drainedCtx = drainAll(group);
  assert.deepEqual(drainedCtx[0].message.context, Buffer.from('read-ctx'));
  assert.deepEqual(drainedCtx[1].message.context, new Uint8Array([4, 5, 6]));
  assert.deepEqual(drainedCtx[2].message.context, [7, 8]);
  assert.equal(Object.isFrozen(drainedCtx[0].message.entries), true);
  assert.equal(Object.isFrozen(drainedCtx[2].message.context), true);
  assert.equal(group.inboundBytes, 0);

  // Non-empty entries deep-freeze nested entry objects and preserve exact byte accounting.
  const nestedEntry = {term: '7', index: '11', data: 'abc', meta: {tag: 'v1'}};
  const nonEmptyEnv = appendEnvelope({entries: [nestedEntry]});
  const {result: nonEmptyQueued, visits: nonEmptyVisits} = countDescriptorVisits(
    () => queueInboundEnvelope(group, nonEmptyEnv),
  );
  assert.equal(nonEmptyQueued, true);
  assert.ok(nonEmptyVisits > 0);
  assert.equal(group.inboundBytes, ENVELOPE_FIXED_BYTES + ENTRY_FIXED_BYTES + 3);
  const nonEmptySnap = dequeueInboundEnvelope(group);
  assert.equal(Object.isFrozen(nonEmptySnap.message.entries[0]), true);
  assert.equal(Object.isFrozen(nonEmptySnap.message.entries[0].meta), true);
  assert.throws(() => {
    nestedEntry.meta.tag = 'mutated';
  }, TypeError);
  assert.equal(group.inboundBytes, 0);

  // Zero-length entries with enumerable expando object.
  const expandoEntries = [];
  expandoEntries.extra = {mutable: 1};
  const {visits: expandoVisits} = countDescriptorVisits(() => queueInboundEnvelope(
    group,
    wireHeartbeatEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
      entries: expandoEntries,
    }),
  ));
  assert.ok(expandoVisits > 0, 'expando zero-length entries falls through to deepFreeze');
  const expandoSnap = dequeueInboundEnvelope(group);
  assert.strictEqual(expandoSnap.message.entries, expandoEntries);
  assert.equal(Object.isFrozen(expandoEntries.extra), true);
  assert.equal(expandoSnap.message.entries.extra.mutable, 1);

  // Zero-length entries with non-enumerable hidden nested object.
  const hiddenEntries = [];
  const hiddenPayload = {secret: 42};
  Object.defineProperty(hiddenEntries, 'hidden', {value: hiddenPayload, enumerable: false});
  const {visits: hiddenVisits} = countDescriptorVisits(() => queueInboundEnvelope(
    group,
    wireHeartbeatEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
      entries: hiddenEntries,
    }),
  ));
  assert.ok(hiddenVisits > 0, 'hidden-prop zero-length entries falls through to deepFreeze');
  const hiddenSnap = dequeueInboundEnvelope(group);
  assert.strictEqual(hiddenSnap.message.entries, hiddenEntries);
  assert.equal(Object.isFrozen(hiddenPayload), true);
  assert.equal(hiddenSnap.message.entries.hidden.secret, 42);

  // Zero-length entries with Symbol-keyed nested object.
  const entrySym = Symbol('entryMeta');
  const symbolEntries = [];
  symbolEntries[entrySym] = {nested: 7};
  const {visits: symbolEntriesVisits} = countDescriptorVisits(() => queueInboundEnvelope(
    group,
    wireHeartbeatEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
      entries: symbolEntries,
    }),
  ));
  assert.ok(symbolEntriesVisits > 0, 'symbol-prop zero-length entries falls through to deepFreeze');
  const symbolEntriesSnap = dequeueInboundEnvelope(group);
  assert.strictEqual(symbolEntriesSnap.message.entries, symbolEntries);
  assert.equal(Object.isFrozen(symbolEntries[entrySym]), true);
  assert.equal(symbolEntriesSnap.message.entries[entrySym].nested, 7);

  // Zero-length entries with accessor property (getter must not be invoked).
  const accessorEntries = [];
  Object.defineProperty(accessorEntries, 'guarded', {
    enumerable: false,
    get() {
      throw new Error('accessor getter must not be invoked during snapshot');
    },
  });
  const {visits: accessorVisits} = countDescriptorVisits(() => queueInboundEnvelope(
    group,
    wireHeartbeatEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
      entries: accessorEntries,
    }),
  ));
  assert.ok(accessorVisits > 0, 'accessor zero-length entries falls through to deepFreeze');
  const accessorSnap = dequeueInboundEnvelope(group);
  assert.strictEqual(accessorSnap.message.entries, accessorEntries);
  assert.equal(Object.isFrozen(accessorEntries), true);

  // Zero-length Array subclass preserves prototype and deep-freezes.
  class SubclassEntries extends Array {}
  const subEntries = new SubclassEntries();
  const {visits: subVisits} = countDescriptorVisits(() => queueInboundEnvelope(
    group,
    wireHeartbeatEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
      entries: subEntries,
    }),
  ));
  assert.ok(subVisits > 0, 'subclass zero-length entries falls through to deepFreeze');
  const subSnap = dequeueInboundEnvelope(group);
  assert.strictEqual(subSnap.message.entries, subEntries);
  assert.equal(subSnap.message.entries instanceof SubclassEntries, true);
  assert.equal(Object.isFrozen(subEntries), true);

  // Zero-length Proxy around [] falls through to deepFreeze.
  const proxyEntries = new Proxy([], {});
  const {visits: proxyVisits} = countDescriptorVisits(() => queueInboundEnvelope(
    group,
    wireHeartbeatEnvelope({
      msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
      entries: proxyEntries,
    }),
  ));
  assert.ok(proxyVisits > 0, 'proxy zero-length entries falls through to deepFreeze');
  const proxySnap = dequeueInboundEnvelope(group);
  assert.strictEqual(proxySnap.message.entries, proxyEntries);
  assert.equal(Object.isFrozen(proxyEntries), true);

  // Enumerable Symbol property with mutable object on envelope (clean message) must deep-freeze.
  const envSym = Symbol('envMeta');
  const envSymEnvelope = wireHeartbeatEnvelope({
    msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
  });
  envSymEnvelope[envSym] = {scope: 'env'};
  const {visits: envSymVisits} = countDescriptorVisits(
    () => queueInboundEnvelope(group, envSymEnvelope),
  );
  assert.ok(envSymVisits > 0, 'symbol-bearing envelope falls through to deepFreeze');
  const envSymSnap = dequeueInboundEnvelope(group);
  assert.equal(Object.isFrozen(envSymSnap[envSym]), true);
  assert.equal(envSymSnap[envSym].scope, 'env');

  // Enumerable Symbol property with mutable object on message (clean envelope) must deep-freeze.
  const msgSym = Symbol('msgMeta');
  const msgSymEnvelope = wireHeartbeatEnvelope({
    msgType: RAFT_RS_MESSAGE_TYPE.HEARTBEAT_RESPONSE,
  });
  msgSymEnvelope.message[msgSym] = {scope: 'msg'};
  const {visits: msgSymVisits} = countDescriptorVisits(
    () => queueInboundEnvelope(group, msgSymEnvelope),
  );
  assert.ok(msgSymVisits > 0, 'symbol-bearing message falls through to deepFreeze');
  const msgSymSnap = dequeueInboundEnvelope(group);
  assert.equal(Object.isFrozen(msgSymSnap.message[msgSym]), true);
  assert.equal(msgSymSnap.message[msgSym].scope, 'msg');
  assert.equal(group.inboundBytes, 0);
});
