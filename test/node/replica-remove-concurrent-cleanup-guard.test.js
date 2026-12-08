import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  assignReplicaHandlerRemoveExecutionMethods,
} from '../../src/node/replica-handler-remove-execution-methods.js';
import {
  REPLICA_REMOVAL_COMPLETION_DEFERRED,
} from '../../src/node/replica-removal-debt-errors.js';
import {ReplicaStatus} from '../../src/rebalancer/replica-status.js';

function createStubHandler() {
  class StubReplicaHandler {}
  assignReplicaHandlerRemoveExecutionMethods(StubReplicaHandler);
  const handler = new StubReplicaHandler();

  let currentOwnerToken = null;
  let takeoverCalls = 0;
  let releaseCleanup = null;
  const cleanupStarted = new Promise((resolve) => {
    handler._signalCleanupStarted = resolve;
  });
  const cleanupGate = new Promise((resolve) => {
    releaseCleanup = resolve;
  });

  handler.nodeId = 'n0003';
  handler.shuttingDown = false;
  handler.localServices = new Map([['r1', {replicaId: 'r1', raft: null}]]);
  handler.localReplicas = new Map([['r1', {
    replicaId: 'r1',
    partitionId: 'p1',
    status: ReplicaStatus.REMOVING,
  }]]);
  handler.inProgressOperations = new Map();
  handler.logger = {info() {}, warn() {}, error() {}, debug() {}};
  handler.throwIfShuttingDown = () => {};
  handler.getTrackedService = (id) => handler.localServices.get(id) || null;
  handler.getLocalReplica = (id) => handler.localReplicas.get(id) || null;
  handler.setLocalReplica = (id, value) => {
    handler.localReplicas.set(id, value);
    return value;
  };
  handler.hasInProgressReplicaRemoval = () => false;
  handler.emitExecutorOutcome = () => {};
  handler.emit = () => {};
  handler.recordGroupRetiredTombstone = () => {};
  handler.replicaStateMachine = {
    state: ReplicaStatus.REMOVING,
    getState() {
      return this.state;
    },
    async bindAuthoritativeRemovalAuthority(replicaId, {partitionId, nodeId}) {
      return {
        kind: ReplicaStatus.REMOVING,
        replicaId,
        partitionId,
        nodeId,
      };
    },
    async settleCanonicalLeaderClearDebt() {
      return true;
    },
    async completeDurableRemovalWithAuthority(replicaId, _auth, action, onComplete) {
      const guard = {
        requireRemoving: async () => true,
        isCurrent: () => true,
        beginExactDelete: () => true,
        confirmDeleted: async () => true,
      };
      const applied = await action(guard);
      if (applied) {
        this.state = null;
        onComplete();
      }
      return applied;
    },
  };
  handler.getReplicaCleanupTombstoneOwner = () => ({
    async takeoverRemoving(authority) {
      takeoverCalls += 1;
      currentOwnerToken = `cleanup-token-${takeoverCalls}`;
      return {...authority, ownerToken: currentOwnerToken};
    },
    async requireCurrent(cleanupAuthority) {
      return cleanupAuthority.ownerToken === currentOwnerToken;
    },
    async release(cleanupAuthority) {
      return cleanupAuthority.ownerToken === currentOwnerToken;
    },
  });
  handler.cleanupRemovedReplicaLocalRuntime = async (
    replicaId,
    _partitionId,
    _service,
    cleanupAuthority,
  ) => {
    handler._signalCleanupStarted();
    await cleanupGate;
    const stillCurrent = await handler.getReplicaCleanupTombstoneOwner()
      .requireCurrent(cleanupAuthority);
    if (!stillCurrent) {
      throw new Error(`Replica cleanup ownership changed for ${replicaId}`);
    }
  };

  return {
    handler,
    cleanupStarted,
    releaseCleanup,
    getTakeoverCalls: () => takeoverCalls,
  };
}

test('Bug 4B: concurrent reconcileRemovedReplicaCleanup defers instead of preempting active removeReplicaAsync', async () => {
  const {handler, cleanupStarted, releaseCleanup, getTakeoverCalls} =
    createStubHandler();

  const removePromise = handler.removeReplicaAsync({
    operationId: 'op-1',
    partitionId: 'p1',
    replicaId: 'r1',
    reason: 'group-retired',
    groupRetirement: {retire: true},
    groupRetirementEvidence: {workflowId: 'wf-1', tableId: 't1', attempt: 1, fenceToken: 1},
  });

  await cleanupStarted;
  assert.equal(getTakeoverCalls(), 1, 'active removeReplicaAsync took cleanup ownership');

  // Redrive retry hits reconcileRemovedReplicaCleanup while removeReplicaAsync is mid-cleanup!
  await assert.rejects(
    () => handler.reconcileRemovedReplicaCleanup('r1', 'p1', 'op-2'),
    (error) => {
      assert.equal(error.code, REPLICA_REMOVAL_COMPLETION_DEFERRED);
      assert.equal(error.deferRetry, true);
      return true;
    },
    'concurrent redrive must defer cleanly without preempting active removal',
  );
  assert.equal(getTakeoverCalls(), 1, 'cleanup ownership token was NOT preempted');

  releaseCleanup();
  await removePromise;
  assert.equal(handler.replicaStateMachine.getState('r1'), null,
    'removeReplicaAsync completed and did not strand ReplicaStateMachine in removing');
  assert.equal(handler.localServices.has('r1'), false);
});

test('Bug 4B: concurrent reconcileRemovedReplicaCleanup calls for the same replica do not preempt each other', async () => {
  const {handler, cleanupStarted, releaseCleanup, getTakeoverCalls} =
    createStubHandler();

  const first = handler.reconcileRemovedReplicaCleanup('r1', 'p1', 'op-1');
  await cleanupStarted;
  assert.equal(getTakeoverCalls(), 1);

  await assert.rejects(
    () => handler.reconcileRemovedReplicaCleanup('r1', 'p1', 'op-2'),
    {code: REPLICA_REMOVAL_COMPLETION_DEFERRED, deferRetry: true},
  );
  assert.equal(getTakeoverCalls(), 1, 'second reconcile did not steal cleanup token');

  releaseCleanup();
  const ran = await first;
  assert.equal(ran, true);
  assert.equal(handler.replicaStateMachine.getState('r1'), null);
});
