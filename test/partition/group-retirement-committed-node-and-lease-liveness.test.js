import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  readCommittedGroupMembers,
  retireFrozenGroupMembers,
} from '../../src/partition/group-retirement-members.js';
import {
  createGroupRetirementRedrive,
} from '../../src/partition/group-retirement-redrive.js';
import {SPLIT_ACK_CHECKPOINT_FIELD} from '../../src/partition/split-ack-constants.js';
import {PARTITION_TRANSITION_STATE} from '../../src/partition/partition-constants.js';
import {
  COMMITTED_MEMBERSHIP_ANSWER_KIND,
} from '../../src/raft/raft-committed-membership-constants.js';
import {deriveRaftRsPeerId} from '../../src/raft/raft-rs-peer-identity.js';
import {raftRsConfStateKey} from '../../src/raft/raft-rs-conf-state-key.js';
import {
  ReplicaOperationField,
  ReplicaOperationMessageType,
  ReplicaOperationResponseStatus,
} from '../../src/rebalancer/replica-operation-constants.js';
import {
  buildDeliveryEnvelope,
  buildTransportDeliveryOutcome,
} from '../../src/transport/transport-semantic-outcome.js';

function createFakeScheduler() {
  let nextId = 1;
  let now = 0;
  const timers = new Map();
  return {
    get now() {
      return now;
    },
    get activeCount() {
      return timers.size;
    },
    setTimeout(fn, delayMs) {
      const id = nextId++;
      timers.set(id, {fn, at: now + Math.max(0, Number(delayMs) || 0)});
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advanceBy(ms) {
      const target = now + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers.entries()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
            earliest = entry;
            earliestId = id;
          }
        }
        if (!earliest) break;
        timers.delete(earliestId);
        now = earliest.at;
        earliest.fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = target;
    },
  };
}

function buildRetirementOwner({
  partitionId = 'merchant_events-p1',
  workflowId = 'wf-split-1',
  tableId = 'tbl-merchant-events',
  attempt = 1,
  fenceToken = 3,
  checkpoint = {},
  readCommittedGroupMembersImpl,
  listPartitionServiceRowsImpl,
}) {
  const participantKey = `source:${partitionId}`;
  let currentWorkflow = {
    workflowId,
    tableId,
    status: PARTITION_TRANSITION_STATE.SPLIT_SOURCE_DISSOLVING,
    fenceToken,
    workflowOwnerId: 'node-7-split',
    metadata: {workflowAttempt: attempt},
    participants: new Map([
      [participantKey, {
        partitionId,
        fenceToken,
        checkpoint: {...checkpoint},
        updatedAt: 1000,
      }],
    ]),
  };
  const owner = {
    workflowOwnerId: 'node-7-split',
    now: () => 2000,
    resolveWorkflowState: (id) => (id === workflowId ? currentWorkflow : null),
    readCommittedGroupMembers: readCommittedGroupMembersImpl,
    listPartitionServiceRows: listPartitionServiceRowsImpl,
    workflowCoordinator: {
      getWorkflowById: (id) => (id === workflowId ? currentWorkflow : null),
      claimWorkflow: async () => ({
        accepted: true,
        workflow: currentWorkflow,
      }),
      updateWorkflow: async (_id, change) => {
        const next = change(currentWorkflow);
        if (next && typeof next === 'object' && next.workflowId) {
          currentWorkflow = next;
        }
        return currentWorkflow;
      },
    },
  };
  return {
    owner,
    participantKey,
    evidence: {workflowId, tableId, attempt, fenceToken},
    getCheckpoint: () => currentWorkflow.participants.get(participantKey).checkpoint,
  };
}

test('Bug 3A: readCommittedGroupMembers preserves stamp.nodeIds for voters and learners', async () => {
  const partitionId = 'merchant_events-p1';
  const voterPeerId = deriveRaftRsPeerId('r-leader');
  const learnerPeerId = deriveRaftRsPeerId('f0bcb225');
  const reader = {
    nodeId: 'n0007',
    systemTableCache: {
      get: (table, key) => (table === 'partitions' && key === partitionId ?
        {partition_id: partitionId, leader_node_id: 'n0001'} : null),
      getAll: (table) => (table === 'services' ? [
        {partition_id: partitionId, replica_id: 'r-leader', node_id: 'n0001',
          service_type: 'partition', status: 'active'},
      ] : []),
    },
    messageRouter: {
      deliver: async (address, payload) => {
        assert.equal(address, 'n0001/service/replica-handler');
        assert.equal(
          payload[ReplicaOperationField.TYPE],
          ReplicaOperationMessageType.READ_COMMITTED_MEMBERSHIP,
        );
        const voters = [voterPeerId];
        const learners = [learnerPeerId];
        return buildDeliveryEnvelope(
          buildTransportDeliveryOutcome({acknowledged: true}),
          {
            status: ReplicaOperationResponseStatus.COMPLETED,
            [ReplicaOperationField.MEMBERSHIP]: {
              kind: COMMITTED_MEMBERSHIP_ANSWER_KIND.COMMITTED,
              voters,
              votersOutgoing: [],
              learners,
              learnersNext: [],
              appliedIndex: 42,
              configurationKey: raftRsConfStateKey({
                voters, votersOutgoing: [], learners, learnersNext: [],
              }),
              membershipGenerationIndex: 10,
              commitIndex: 42,
              term: 4,
              leaderId: 'r-leader',
              gateOpen: true,
              identities: {[voterPeerId]: 'r-leader', [learnerPeerId]: 'f0bcb225'},
              nodeIds: {[voterPeerId]: 'n0001', [learnerPeerId]: 'n0002'},
            },
          },
        );
      },
    },
  };

  const committed = await readCommittedGroupMembers(reader, partitionId);
  assert.deepEqual([...committed.replicaIds].sort(), ['f0bcb225', 'r-leader']);
  assert.deepEqual(committed.nodeIdsByReplicaId, {
    'r-leader': 'n0001',
    'f0bcb225': 'n0002',
  });
});

test('Bug 3A: committed learner absent from services rows dissolves cleanly via stamp.nodeIds', async () => {
  const delivered = [];
  const {owner, participantKey, evidence, getCheckpoint} = buildRetirementOwner({
    readCommittedGroupMembersImpl: async () => ({
      replicaIds: ['r-voter-1', 'f0bcb225'],
      nodeIdsByReplicaId: {'r-voter-1': 'n0001', 'f0bcb225': 'n0002'},
    }),
    // Learner f0bcb225 has NO visible services row on the workflow owner.
    listPartitionServiceRowsImpl: () => [
      {partition_id: 'merchant_events-p1', replica_id: 'r-voter-1', node_id: 'n0001'},
    ],
  });

  const dissolved = await retireFrozenGroupMembers(owner, {
    workflowId: evidence.workflowId,
    participantKey,
    partitionId: 'merchant_events-p1',
    evidence,
    deliver: async ({replicaId, nodeId}) => {
      delivered.push({replicaId, nodeId});
      return {status: 'completed'};
    },
  });

  assert.deepEqual([...dissolved].sort(), ['f0bcb225', 'r-voter-1']);
  assert.deepEqual(delivered, [
    {replicaId: 'f0bcb225', nodeId: 'n0002'},
    {replicaId: 'r-voter-1', nodeId: 'n0001'},
  ]);
  assert.deepEqual(
    getCheckpoint()[SPLIT_ACK_CHECKPOINT_FIELD.MEMBER_NODE_IDS],
    {'r-voter-1': 'n0001', 'f0bcb225': 'n0002'},
    'committed member node ids are persisted alongside required replicas',
  );
});

test('Bug 3A: post-freeze pass resolves missing member address from committed membership', async () => {
  const delivered = [];
  const {owner, participantKey, evidence} = buildRetirementOwner({
    checkpoint: {
      [SPLIT_ACK_CHECKPOINT_FIELD.REQUIRED_REPLICA_IDS]: ['f0bcb225', 'r-voter-1'],
      [SPLIT_ACK_CHECKPOINT_FIELD.MEMBER_NODE_IDS]: {'r-voter-1': 'n0001'},
      [SPLIT_ACK_CHECKPOINT_FIELD.DISSOLVED_REPLICA_IDS]: ['r-voter-1'],
    },
    readCommittedGroupMembersImpl: async () => ({
      replicaIds: ['r-voter-1', 'f0bcb225'],
      nodeIdsByReplicaId: {'r-voter-1': 'n0001', 'f0bcb225': 'n0002'},
    }),
    listPartitionServiceRowsImpl: () => [],
  });

  const dissolved = await retireFrozenGroupMembers(owner, {
    workflowId: evidence.workflowId,
    participantKey,
    partitionId: 'merchant_events-p1',
    evidence,
    deliver: async ({replicaId, nodeId}) => {
      delivered.push({replicaId, nodeId});
      return {status: 'completed'};
    },
  });

  assert.deepEqual([...dissolved].sort(), ['f0bcb225', 'r-voter-1']);
  assert.deepEqual(delivered, [{replicaId: 'f0bcb225', nodeId: 'n0002'}]);
});

test('Bug 3B: exhausted member-retirement redrive stops renewing lease so peers can take over', async () => {
  const retryScheduler = createFakeScheduler();
  const leaseScheduler = createFakeScheduler();
  let rowListener = null;
  let renewCalls = 0;
  let redriveCalls = 0;

  const workflow = {
    workflowOwnerId: 'node-7-split',
    workflowLeaseMs: 300,
    logger: {warn() {}, error() {}, info() {}},
    observeSystemRows: (listener) => {
      rowListener = listener;
      return () => {
        rowListener = null;
      };
    },
    workflowCoordinator: {
      getWorkflowById: () => ({workflowOwnerId: 'node-7-split'}),
      claimWorkflow: async () => {
        renewCalls += 1;
        return {accepted: true, workflow: {workflowOwnerId: 'node-7-split'}};
      },
    },
  };
  const redrive = createGroupRetirementRedrive(workflow, {
    groupRetirementScheduler: retryScheduler,
    groupRetirementLeaseScheduler: leaseScheduler,
  });

  const reportIncomplete = () => redrive.report({
    workflowId: 'wf-deadlock-1',
    partitionId: 'merchant_events-p1',
    attempt: 1,
    unacknowledged: [{replicaId: 'f0bcb225', nodeId: 'n0002', refusal: null}],
    redrive: async () => {
      redriveCalls += 1;
      reportIncomplete();
    },
  });

  reportIncomplete();
  await new Promise((resolve) => setImmediate(resolve));

  // Exhaust all FALLBACK_ATTEMPTS (8).
  for (let i = 0; i < 12; i += 1) {
    await retryScheduler.advanceBy(60_000);
  }

  assert.equal(
    redrive.isDriving('wf-deadlock-1', 1),
    false,
    'entry is exhausted after fallback attempts',
  );
  const renewCountAtExhaustion = renewCalls;

  // Advance lease scheduler by 20x leaseMs — renewal MUST NOT keep firing!
  await leaseScheduler.advanceBy(6000);
  assert.equal(
    renewCalls,
    renewCountAtExhaustion,
    'exhausted member-retirement entry must stop renewing workflow lease',
  );
  assert.equal(leaseScheduler.activeCount, 0, 'no zombie lease timer armed');

  // Row event can still resume cleanly without re-arming zombie lease renewals.
  const redrivesBeforeEvent = redriveCalls;
  assert.ok(rowListener, 'system row listener stays active for event-driven resume');
  rowListener('services', 'UPDATE', {
    partition_id: 'merchant_events-p1',
    replica_id: 'f0bcb225',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(redriveCalls > redrivesBeforeEvent, 'row event still triggers redrive');
  await leaseScheduler.advanceBy(1000);
  assert.equal(
    renewCalls,
    renewCountAtExhaustion,
    're-reported exhausted entry does not re-arm zombie lease renewal',
  );
  redrive.shutdown();
});

test('Bug 3B: descriptor-obligation-only exhausted entry keeps lease renewal armed', async () => {
  const retryScheduler = createFakeScheduler();
  const leaseScheduler = createFakeScheduler();
  let renewCalls = 0;
  let wakes = 0;

  const workflow = {
    workflowOwnerId: 'node-7-split',
    workflowLeaseMs: 300,
    logger: {warn() {}, error() {}, info() {}},
    observeSystemRows: () => () => {},
    workflowCoordinator: {
      getWorkflowById: () => ({workflowOwnerId: 'node-7-split'}),
      claimWorkflow: async () => {
        renewCalls += 1;
        return {accepted: true, workflow: {workflowOwnerId: 'node-7-split'}};
      },
    },
  };
  const redrive = createGroupRetirementRedrive(workflow, {
    groupRetirementScheduler: retryScheduler,
    groupRetirementLeaseScheduler: leaseScheduler,
  });

  const reportDescriptorOnly = () => redrive.report({
    workflowId: 'wf-desc-1',
    partitionId: 'orders-p1',
    attempt: 1,
    unacknowledged: [],
    membershipUnavailable: false,
    redrive: async () => {
      wakes += 1;
      reportDescriptorOnly();
    },
  });

  reportDescriptorOnly();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 12; i += 1) {
    await retryScheduler.advanceBy(60_000);
  }
  const renewBefore = renewCalls;
  const wakesBefore = wakes;
  await leaseScheduler.advanceBy(300);
  assert.ok(renewCalls > renewBefore, 'descriptor-only entry retains lease renewal');
  assert.ok(wakes > wakesBefore, 'healthy lease renewal still wakes descriptor-only entry');
  redrive.shutdown();
});
