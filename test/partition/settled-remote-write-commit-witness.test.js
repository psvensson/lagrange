import assert from 'node:assert/strict';
import {test} from 'node:test';
import Database from 'better-sqlite3';
import {buildAdminWriteReceipt} from '../../src/admin/admin-write-receipt.js';
import {
  SETTLED_REMOTE_WRITE_STATE,
  answerSettledRemoteWrite,
  committedStatementEntryKey,
  createCommittedStatementOutcomeTable,
  recordCommittedStatementOutcome,
} from '../../src/partition/partition-committed-statement-outcome.js';
import {
  PARTITION_COMMITTED_COMMAND_OUTCOME,
  PARTITION_SERVICE_OPERATION,
} from '../../src/partition/partition-service-constants.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';

function createLeaderServiceStub(db, {
  partitionId = 'orders-p1',
  tableName = 'orders',
  nodeId = 'node-2',
  replicaId = 'orders-p1-r2',
  term = 2,
} = {}) {
  const service = Object.create(PartitionService.prototype);
  service.partitionId = partitionId;
  service.tableName = tableName;
  service.nodeId = nodeId;
  service.replicaId = replicaId;
  service.role = RAFT_ROLE.LEADER;
  service.isLeader = true;
  service.initialized = true;
  service.isShutdown = false;
  service.db = db;
  service.pendingWrites = new Map();
  service.pendingOwnerCommandDigests = new WeakMap();
  service.removedReplicas = new Set();
  service.removalServingAdmissionFenced = false;
  service.timeSource = {now: () => 1_700_000_000_000};
  service.raft = {
    getCurrentTerm: () => term,
    readStatus: () => ({role: RAFT_ROLE.LEADER, term}),
  };
  service.logger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
  service.buildRemoteReadAuthorityWitness = () => ({
    partitionId,
    replicaId,
    nodeId,
    role: RAFT_ROLE.LEADER,
    term,
  });
  service.getCommittedEntryKey = (entry) => committedStatementEntryKey(entry);
  service.getPendingCommittedWriteOutcome = (entryId) =>
    service.pendingWrites.get(entryId) || null;
  service.noteWriteAcknowledgedOnNode = (result) => ({
    ...result,
    acceptingNodeId: nodeId,
    acknowledgedAtMs: 1_700_000_000_000,
  });
  return service;
}

test('Settled remote write replay after leader failover preserves operationId and ' +
  'idempotencyKey on durableCommitWitness so buildAdminWriteReceipt marks ' +
  'commitWitnessComplete=true', async () => {
  const db = new Database(':memory:');
  try {
    createCommittedStatementOutcomeTable(db);
    const service = createLeaderServiceStub(db, {
      partitionId: 'orders-p1',
      nodeId: 'node-2',
      replicaId: 'orders-p1-r2',
      term: 2,
    });
    const entryId = 'entry-failover-replay-1';
    const operationId = 'op-failover-replay-1';
    const idempotencyKey = 'idem-failover-replay-1';
    const sql = 'INSERT INTO orders (id, amount) VALUES (?, ?)';
    const params = [101, 500];

    // Write originally committed and settled under term 1 at logIndex 42 before failover.
    const entryKey = committedStatementEntryKey({entryId});
    recordCommittedStatementOutcome(service, {
      entryKey,
      outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
      index: 42,
      term: 1,
      result: {changes: 1, lastInsertRowid: 101},
    });

    const retryPayload = {
      sql,
      params,
      operation: PARTITION_SERVICE_OPERATION.WRITE,
      entryId,
      operationId,
      idempotencyKey,
    };

    // 1. Direct production owner: answerSettledRemoteWrite
    const direct = answerSettledRemoteWrite(service, retryPayload, {
      isEligible: true,
      leaderRole: RAFT_ROLE.LEADER,
    });
    assert.equal(direct?.state, SETTLED_REMOTE_WRITE_STATE.SETTLED);
    assert.equal(direct.result?.success, true);
    assert.deepEqual(direct.result?.durableCommitWitness, {
      partitionId: 'orders-p1',
      leaderNodeId: 'node-2',
      leaderReplicaId: 'orders-p1-r2',
      term: 1,
      logIndex: 42,
      entryId,
      operationId,
      idempotencyKey,
    });

    // 2. End-to-end through handleRemoteQuery + buildAdminWriteReceipt
    const remoteReply = await service.handleRemoteQuery(retryPayload);
    assert.equal(remoteReply?.success, true);
    const receipt = buildAdminWriteReceipt({
      operationId,
      idempotencyKey,
      participantResults: [remoteReply],
    });
    assert.equal(
      receipt.commitWitnessComplete,
      true,
      'settled failover replay must satisfy buildAdminWriteReceipt commitWitnessComplete',
    );
    assert.deepEqual(receipt.missingCommitWitnessPartitions, []);
    assert.deepEqual(receipt.durableCommitWitnesses, [{
      partitionId: 'orders-p1',
      leaderNodeId: 'node-2',
      leaderReplicaId: 'orders-p1-r2',
      term: 1,
      logIndex: 42,
      entryId,
      operationId,
      idempotencyKey,
    }]);
  } finally {
    db.close();
  }
});

test('Negative controls: omitted operationId/idempotencyKey are never fabricated, and ' +
  'mismatched participant identity fails closed in buildAdminWriteReceipt', async () => {
  const db = new Database(':memory:');
  try {
    createCommittedStatementOutcomeTable(db);
    const service = createLeaderServiceStub(db);
    const entryId = 'entry-no-identity-1';
    recordCommittedStatementOutcome(service, {
      entryKey: committedStatementEntryKey({entryId}),
      outcome: PARTITION_COMMITTED_COMMAND_OUTCOME.APPLIED,
      index: 19,
      term: 1,
      result: {changes: 1, lastInsertRowid: 1},
    });

    const bareReply = await service.handleRemoteQuery({
      sql: 'INSERT INTO orders (id, amount) VALUES (?, ?)',
      params: [1, 10],
      operation: PARTITION_SERVICE_OPERATION.WRITE,
      entryId,
    });
    assert.equal(bareReply?.success, true);
    assert.equal(bareReply.durableCommitWitness?.operationId, undefined);
    assert.equal(bareReply.durableCommitWitness?.idempotencyKey, undefined);

    // Mismatched operationId/idempotencyKey fails closed in buildAdminWriteReceipt
    const mismatchedReceipt = buildAdminWriteReceipt({
      operationId: 'expected-op',
      idempotencyKey: 'expected-idem',
      participantResults: [bareReply],
    });
    assert.equal(mismatchedReceipt.commitWitnessComplete, false);
    assert.deepEqual(mismatchedReceipt.missingCommitWitnessPartitions, ['orders-p1']);

    const wrongIdentityReply = await service.handleRemoteQuery({
      sql: 'INSERT INTO orders (id, amount) VALUES (?, ?)',
      params: [1, 10],
      operation: PARTITION_SERVICE_OPERATION.WRITE,
      entryId,
      operationId: 'other-op',
      idempotencyKey: 'other-idem',
    });
    const wrongReceipt = buildAdminWriteReceipt({
      operationId: 'expected-op',
      idempotencyKey: 'expected-idem',
      participantResults: [wrongIdentityReply],
    });
    assert.equal(wrongReceipt.commitWitnessComplete, false);
    assert.deepEqual(wrongReceipt.missingCommitWitnessPartitions, ['orders-p1']);
  } finally {
    db.close();
  }
});
