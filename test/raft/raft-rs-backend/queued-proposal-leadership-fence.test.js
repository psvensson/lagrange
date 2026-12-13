// A proposal the rs-raft port QUEUED behind its group's busy turn
// (raft-rs-runtime-owner.js executeCommand: a PROPOSE while the group's turn
// is busy joins group.queuedProposals; drainQueuedProposalBatch later runs
// perform(PROPOSE), which steps every queued inbound envelope first and then
// invokes the core's propose). Nothing compares the leadership the proposal
// was submitted under with the core's at that step, and raft-rs 0.7 forwards a
// follower's proposal to the leader it knows (raft.rs step_follower,
// MsgPropose). The property (owner contract "no fresh placement decision
// authorized by an expired tenure"; record write-kernel-tenure-fence-record.md
// section 7): a proposal submitted to a replica's port while it led at one term
// never enters consensus under another leadership. The write kernel cannot
// hold this line: once it called raft.propose, the bytes belong to the port.
//
// Schedule, on three real rs-raft ports (PartitionNodeCluster): the leader's
// turn is suspended inside a real Ready delivery; a proposal submitted to it
// then is queued behind that turn; the two other replicas elect a successor at
// a higher term while the leader is suspended (their messages wait in its
// inbound queue); the delivery is released and the queued proposal's turn
// runs. Owner of the repair: the raft runtime owner (not edited by this
// witness's writer). Expected RED until the port refuses, at its propose step,
// a proposal whose submitting leadership has ended.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {DELIVERED_TO_PEER, PartitionNodeCluster} from './partition-node-cluster.js';
import {
  diffRaftDurabilityCensusSnapshots,
  readRaftDurabilityCensusSnapshot,
} from '../../../src/diagnostics/raft-durability-census.js';
import {RAFT_ROLE} from '../../../src/raft/constants.js';
import {
  RAFT_OPERATION_OUTCOME,
  RAFT_PROPOSAL_REFUSAL,
} from '../../../src/raft/raft-operation-port-constants.js';
import {
  pendingTurn,
  settleBatchTurn,
  turnChainValue,
} from '../../../src/raft/raft-rs-turn-answer.js';

const REPLICAS = Object.freeze(['queued-fence-a', 'queued-fence-b', 'queued-fence-c']);
const WITNESS_COMMAND = 'proposal-submitted-under-the-previous-leadership';
const SUSPEND_ATTEMPTS = 12;
const ELECTION_ROUNDS = 400;
// Enough rounds for the successor's first append and a heartbeat (heartbeat
// interval 5 ticks at the cluster's timing) to wait in the leader's inbound.
const SUCCESSOR_CONTACT_ROUNDS = 12;
const COMMIT_ROUNDS = 200;

function isThenable(value) {
  return value !== null && typeof value?.then === 'function';
}

test('port: a proposal queued behind a busy turn does not enter consensus under the ' +
  'leadership that succeeded the one it was submitted under', async () => {
  const committed = [];
  const suspension = {armed: false, from: null, release: null};
  const cluster = new PartitionNodeCluster({
    partitionId: 'queued-proposal-leadership-fence',
    replicaIds: [...REPLICAS],
    // The suspended envelope is delivered when the send settles, so the
    // delivery is slow rather than lost.
    sendFor: (fromReplicaId, peerAddress, packet) => {
      if (!suspension.armed || fromReplicaId !== suspension.from) return undefined;
      suspension.armed = false;
      return new Promise((resolve) => {
        suspension.release = () => {
          cluster.queue(fromReplicaId, peerAddress, packet);
          resolve(DELIVERED_TO_PEER);
        };
      });
    },
    applyFor: (replicaId, command, {index, term}) => {
      committed.push({replicaId, command, index: Number(index), term: Number(term)});
    },
  });
  try {
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() !== null), true,
      'setup: the real group elects a leader');
    const leader = cluster.leaderReplicaId();
    const others = REPLICAS.filter((replicaId) => replicaId !== leader);
    const port = cluster.node(leader);
    const submittedTerm = Number(port.readStatus().term);

    suspension.from = leader;
    suspension.armed = true;
    let busy = turnChainValue(port.propose('suspends-the-leader'));
    for (let attempt = 0; attempt < SUSPEND_ATTEMPTS && suspension.release === null;
      attempt += 1) {
      busy = turnChainValue(port.tick());
    }
    assert.equal(typeof suspension.release, 'function',
      'premise: the leader is suspended inside a real Ready delivery');
    const queued = turnChainValue(port.propose(WITNESS_COMMAND));
    assert.equal(isThenable(queued), true,
      'premise: the proposal is queued behind the leader\'s busy turn');

    cluster.tickers = others;
    const successorOf = () => others.find((replicaId) => {
      const status = cluster.node(replicaId).readStatus();
      return status.role === RAFT_ROLE.LEADER && Number(status.term) > submittedTerm;
    }) ?? null;
    assert.equal(cluster.settle(() => successorOf() !== null, {rounds: ELECTION_ROUNDS}), true,
      'premise: a successor is elected at a higher term while the leader is suspended');
    const successor = successorOf();
    cluster.settle(() => false, {rounds: SUCCESSOR_CONTACT_ROUNDS});

    suspension.release();
    await busy;
    const answer = await queued;
    cluster.tickers = [successor];
    cluster.settle(() => committed.some((one) => one.replicaId === successor &&
      one.command === WITNESS_COMMAND), {rounds: COMMIT_ROUNDS});

    const after = port.readStatus();
    const report = JSON.stringify({leader, successor, submittedTerm,
      successorTerm: Number(cluster.node(successor).readStatus().term),
      queuedAnswer: {outcome: answer?.outcome ?? null, reason: answer?.reason ?? null},
      leaderAfter: {role: after.role, term: Number(after.term), leaderId: after.leaderId},
      witnessCommits: committed.filter((one) => one.command === WITNESS_COMMAND)});
    assert.deepEqual(committed.filter((one) => one.command === WITNESS_COMMAND &&
      one.term !== submittedTerm).map((one) => `${one.replicaId}@${one.term}`), [],
    `the proposal submitted while ${leader} led at term ${submittedTerm} entered consensus ` +
      `under another leadership; ${report}`);
  } finally {
    cluster.dispose();
  }
});

test('port: proposeBatch submits concurrent proposals in one multi-entry leader sync ' +
  'preserving order, individual settlement, empty/single/closed handling, and term fence',
async () => {
  const cluster = new PartitionNodeCluster({
    partitionId: 'propose-batch-contract',
    replicaIds: ['pb-a', 'pb-b', 'pb-c'],
  });
  try {
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() !== null), true,
      'setup: group elects a leader');
    const leader = cluster.leaderReplicaId();
    const follower = ['pb-a', 'pb-b', 'pb-c'].find((id) => id !== leader);
    const leaderPort = cluster.node(leader);
    const followerPort = cluster.node(follower);

    assert.deepEqual(leaderPort.proposeBatch([]), [], 'empty batch returns []');
    const singleTurns = leaderPort.proposeBatch(['single-item']);
    assert.equal(singleTurns.length, 1);
    assert.equal((await turnChainValue(singleTurns[0])).outcome, RAFT_OPERATION_OUTCOME.CORE_OK);

    // Idle leader proposeBatch of 4 commands shares 1 proposal turn and 1 leader FULL sync.
    const censusBefore = readRaftDurabilityCensusSnapshot();
    const batchCmds = ['batch-0', 'batch-1', 'batch-2', 'batch-3'];
    const turns = leaderPort.proposeBatch(batchCmds);
    assert.equal(turns.length, batchCmds.length, 'one turn per batched proposal');
    const answers = await Promise.all(turns.map((turn) => turnChainValue(turn)));
    for (const answer of answers) {
      assert.equal(answer.outcome, RAFT_OPERATION_OUTCOME.CORE_OK);
    }
    const afterPropose = diffRaftDurabilityCensusSnapshots(
      readRaftDurabilityCensusSnapshot(), censusBefore);
    assert.equal(afterPropose.proposals.turnCount, 1, '1 batched proposal turn ran');
    assert.equal(afterPropose.proposals.batchedTurnCount, 1, 'counted as a batched turn');
    assert.equal(afterPropose.proposals.extraBatchedCount, 3, '3 extra batched proposals');
    assert.equal(afterPropose.sync.multiEntryReadyCount, 1, 'leader persisted 1 multi-entry Ready');

    assert.equal(cluster.settle(() => ['pb-a', 'pb-b', 'pb-c'].every((id) =>
      cluster.replica(id).appliedCommands.length === 5), {rounds: COMMIT_ROUNDS}), true,
    'all 5 entries committed and applied across all replicas');
    assert.deepEqual(
      cluster.replica(leader).appliedCommands.slice(1),
      batchCmds,
      'committed-entry order matches exact proposeBatch submission order',
    );

    // Non-leader proposeBatch refuses every item individually with SUBMITTING_LEADERSHIP_ENDED.
    const followerAnswers = await Promise.all(
      followerPort.proposeBatch(['f-1', 'f-2']).map((turn) => turnChainValue(turn)));
    for (const answer of followerAnswers) {
      assert.equal(answer.outcome, RAFT_OPERATION_OUTCOME.CORE_REFUSED);
      assert.equal(answer.reason, RAFT_PROPOSAL_REFUSAL.SUBMITTING_LEADERSHIP_ENDED);
    }

    // Closed port refuses every item in proposeBatch with zero hanging promises.
    followerPort.close();
    const closedTurns = followerPort.proposeBatch(['c-1', 'c-2', 'c-3']);
    assert.equal(closedTurns.length, 3);
    for (const turn of closedTurns) {
      assert.equal(turn.settled, true);
      assert.equal(turn.result.outcome, RAFT_OPERATION_OUTCOME.CORE_REFUSED);
    }
  } finally {
    cluster.dispose();
  }
});

test('settleBatchTurn and idle proposeBatch reject item 0 and items 1..N-1 with the same error ' +
  'on async rejection', async () => {
  const expectedError = new Error('injected-async-batch-rejection');
  const d1 = Promise.withResolvers();
  const d2 = Promise.withResolvers();
  const settled = settleBatchTurn(
    [{deferred: d1}, {deferred: d2}],
    null,
    pendingTurn(Promise.reject(expectedError)),
  );
  assert.equal(settled.settled, false);
  const [r0, r1, r2] = await Promise.allSettled([
    turnChainValue(settled), d1.promise, d2.promise,
  ]);
  assert.equal(r0.status, 'rejected', 'item 0 rejected instead of fulfilling with undefined');
  assert.strictEqual(r0.reason, expectedError);
  assert.equal(r1.status, 'rejected');
  assert.strictEqual(r1.reason, expectedError);
  assert.equal(r2.status, 'rejected');
  assert.strictEqual(r2.reason, expectedError);

  // Real-port regression: idle proposeBatch awaiting a pending inbound drain whose
  // async resume throws must reject item 0 AND items 1..N-1 with the same error.
  let throwOnNow = false;
  let releaseSend = null;
  let armSend = false;
  const cluster = new PartitionNodeCluster({
    partitionId: 'propose-batch-async-reject',
    replicaIds: ['pbr-a', 'pbr-b', 'pbr-c'],
    substrateFor: (id) => ({
      timeSource: {
        now: () => {
          if (id === 'pbr-a' && throwOnNow) {
            throwOnNow = false;
            throw expectedError;
          }
          return Date.now();
        },
        setTimeout: (fn, ms, ...args) => setTimeout(fn, ms, ...args),
        clearTimeout: (h) => clearTimeout(h),
        setInterval: (fn, ms, ...args) => setInterval(fn, ms, ...args),
        clearInterval: (h) => clearInterval(h),
        charge: () => undefined,
      },
    }),
    sendFor: (from, address, packet) => {
      if (!armSend || from !== 'pbr-a') return undefined;
      armSend = false;
      return new Promise((resolve) => {
        releaseSend = () => {
          cluster.queue(from, address, packet);
          resolve(DELIVERED_TO_PEER);
        };
      });
    },
  });
  try {
    cluster.tickers = ['pbr-a'];
    assert.equal(cluster.settle(() => cluster.leaderReplicaId() === 'pbr-a',
      {rounds: ELECTION_ROUNDS}), true, 'setup: pbr-a elected leader');
    const leaderPort = cluster.node('pbr-a');
    // Queue an inbound envelope on idle leader (without firing its scheduled drain)
    // so idle proposeBatch enters drainInbound, suspends on async send, then throws
    // on async resume inside drainInbound's continuation.
    await turnChainValue(leaderPort.propose('warm-for-inbound'));
    cluster.deliverAll();
    const hb = cluster.replica('pbr-a').inbox.shift();
    assert.ok(hb !== undefined, 'setup: follower response queued for pbr-a');
    leaderPort.step(hb);
    armSend = true;
    const turns = leaderPort.proposeBatch(['rej-0', 'rej-1', 'rej-2']);
    assert.equal(typeof releaseSend, 'function', 'premise: idle proposeBatch suspended in drain');
    throwOnNow = true;
    releaseSend();
    const outcomes = await Promise.all(turns.map((turn) => turnChainValue(turn)));
    for (let i = 0; i < outcomes.length; i += 1) {
      assert.equal(outcomes[i]?.outcome, RAFT_OPERATION_OUTCOME.HOST_FAILURE,
        `real-port item ${i} contained as HOST_FAILURE (never undefined or raw throw)`);
      assert.equal(outcomes[i].reason, expectedError.message,
        `real-port item ${i} preserved exact failure reason`);
      assert.strictEqual(outcomes[i], outcomes[0],
        `real-port item ${i} matched item 0 contained outcome`);
    }
  } finally {
    cluster.dispose();
  }
});
