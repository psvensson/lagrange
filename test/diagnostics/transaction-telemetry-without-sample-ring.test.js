/**
 * Transactions completed without a sample (quest
 * transaction-path-telemetry-export, F1 and F5 of the second verification).
 * F1: more restored transactions end than the ring holds; the answer keeps
 * exactly the newest 128, in completion order, names how many it dropped,
 * and the catalogued counter still counts every one. F5: recovery gives a
 * restored transaction its handle when it restores it, so the entry's start
 * precedes every request the transaction makes; a request made before its
 * first metadata write and then evicted makes the entry EVICTED, never a
 * measured entry without that request.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {createTransactionTelemetryAnswerBuilder} from
  '../../src/admin/admin-transaction-telemetry-answer.js';
import {TABLES} from '../../src/constants/index.js';
import {
  PARTICIPANT_REQUEST_OPERATION,
  PARTICIPANT_REQUEST_OUTCOME,
  PARTICIPANT_REQUESTS_STATE,
  PARTICIPANT_REQUESTS_UNAVAILABLE_REASON,
  TRANSACTION_METADATA_PERSIST_PURPOSE,
  TRANSACTION_METADATA_PURPOSE_HANDOFF,
  TRANSACTION_OPERATION_KIND,
  TRANSACTION_TELEMETRY_OBSERVATION,
  TRANSACTION_WITHOUT_SAMPLE_REASON,
  validateTransactionTelemetryAnswer,
} from '../../src/diagnostics/transaction-telemetry-collection.js';
import {PARTICIPANT_TRANSACTION_DECISION} from
  '../../src/partition/partition-participant-transaction-constants.js';
import {TRANSACTION_STATUS} from
  '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {
  createCoordinatorTelemetryStore,
  createTransactionTelemetry,
  distributedTransactionTelemetryReadMethods,
  finalizeTransactionTelemetry,
  handParticipantWritePurpose,
  handTransactionStatusWritePurpose,
  noteMetadataMutation,
  noteMetadataPersistElapsed,
  noteParticipantRowMutation,
  noteParticipantRowPersistElapsed,
  noteTransactionRestored,
  noteTransactionRowMutation,
  noteTransactionRowPersistElapsed,
} from '../../src/query/distributed/distributed-transaction-telemetry.js';
import {
  begin,
  createParticipantRequestTelemetryStore,
  noteSubmission,
  settle,
} from '../../src/query/query-executor-delivery-telemetry.js';
import {QUERY_OPERATION} from '../../src/query/query-constants.js';
import {recoveryDecisionColumns, recoveryRowsOf} from
  '../test-helpers/transaction-recovery-rows-fixture.js';
import {
  PARTITION_ID as WITNESS_PARTITION_ID,
  mutationsOf,
  withTelemetryNode,
} from './transaction-telemetry-witness-node.js';

const WITHOUT_SAMPLE_CAPACITY = 128;
const REQUEST_RING_CAPACITY = 16384;
const OVERFLOW = 40;
const ENDED = WITHOUT_SAMPLE_CAPACITY + OVERFLOW;
const COMMITTED = 'COMMITTED';
const PARTITION_ID = 'tbl-6f1c2a9e-3b8d-4c7e-9a51-0d2e4f6b8c13-p1';
const WHOLE_RING = Object.freeze({sinceSequence: 0, bootIncarnation: 0, telemetryEpoch: 0});
const REASON = TRANSACTION_WITHOUT_SAMPLE_REASON.RECOVERED_FROM_ROWS;
const COUNTER = `${TRANSACTION_TELEMETRY_OBSERVATION.COMPLETED_WITHOUT_SAMPLE}.${REASON}`;
const SETTLEMENT = TRANSACTION_METADATA_PERSIST_PURPOSE.SETTLEMENT;
const PERSIST_MS = 0.1;

function transactionIdOf(index) {
  return index.toString(16).padStart(32, '0');
}

// A transaction as recoverFromSystemTables restores it, given its handle the
// way recovery gives it.
function restoredTransaction(index) {
  const tx = {transactionId: transactionIdOf(index), sessionId: `recovered-session-${index}`,
    transactionEpoch: 1, recoveryDiscovered: true};
  noteTransactionRestored(tx);
  return tx;
}

function createNode() {
  return {
    transactionCoordinator: {transactionTelemetry: createCoordinatorTelemetryStore(),
      ...distributedTransactionTelemetryReadMethods},
    queryExecutor: {participantRequestTelemetry: createParticipantRequestTelemetryStore()},
  };
}

function deliverRequest(node, transactionId) {
  const record = begin(PARTITION_ID, false);
  noteSubmission(record, {type: QUERY_OPERATION.TRANSACTION, operation: QUERY_OPERATION.COMMIT,
    transactionId});
  settle(node.queryExecutor, record, {success: true});
}

function readWithoutSample(node) {
  const build = createTransactionTelemetryAnswerBuilder({nodeId: 'ring-node', bootIncarnation: 1});
  return build({sqlQueryEngine: node, cursor: WHOLE_RING}).answer.sections.coordinator;
}

test('more restored transactions end than the without-sample ring holds: the answer keeps ' +
  'the newest 128 in order, names the dropped ones and counts every one', () => {
  const node = createNode();
  for (let index = 1; index <= ENDED; index += 1) {
    finalizeTransactionTelemetry(node.transactionCoordinator, restoredTransaction(index),
      COMMITTED);
  }
  const {withoutSample, observations} = readWithoutSample(node);
  assert.equal(withoutSample.capacity, WITHOUT_SAMPLE_CAPACITY);
  assert.equal(withoutSample.entries.length, WITHOUT_SAMPLE_CAPACITY,
    'the ring holds exactly its bound');
  assert.equal(withoutSample.droppedCount, OVERFLOW, 'the answer names how many it dropped');
  const newest = Array.from({length: WITHOUT_SAMPLE_CAPACITY},
    (_, offset) => transactionIdOf(OVERFLOW + 1 + offset));
  assert.deepEqual(withoutSample.entries.map((entry) => entry.identity.transactionId), newest,
    'the newest transactions are kept, in completion order');
  assert.deepEqual(withoutSample.entries.map((entry) => entry.completionSequence),
    Array.from({length: WITHOUT_SAMPLE_CAPACITY}, (_, offset) => OVERFLOW + 1 + offset));
  assert.ok(withoutSample.entries.every((entry) => entry.reason === REASON &&
    entry.outcome === COMMITTED), 'each entry names its reason and outcome');
  assert.equal(observations[COUNTER].count, ENDED, 'the counter counts every transaction');
});

test('a restored transaction whose request precedes its first metadata write: once that ' +
  'request is evicted its entry reads EVICTED, never measured without it', () => {
  const node = createNode();
  const coordinator = node.transactionCoordinator;
  const tx = restoredTransaction(1);
  deliverRequest(node, tx.transactionId);
  noteMetadataMutation(tx, SETTLEMENT);
  noteMetadataPersistElapsed(coordinator, tx, SETTLEMENT, PERSIST_MS);
  finalizeTransactionTelemetry(coordinator, tx, COMMITTED);
  const [retained] = readWithoutSample(node).withoutSample.entries;
  assert.equal(retained.participantRequests.state, PARTICIPANT_REQUESTS_STATE.MEASURED);
  assert.equal(retained.participantRequests.entries.length, 1,
    'the request made before the first metadata write is the entry\'s');
  assert.ok(retained.participantRequests.entries[0].startOffsetMs >= 0,
    'the entry starts when recovery restored it, before its request');
  for (let index = 0; index < REQUEST_RING_CAPACITY; index += 1) {
    deliverRequest(node, transactionIdOf(REQUEST_RING_CAPACITY + index));
  }
  const [evicted] = readWithoutSample(node).withoutSample.entries;
  assert.deepEqual(evicted.participantRequests, {
    state: PARTICIPANT_REQUESTS_STATE.UNAVAILABLE,
    reason: PARTICIPANT_REQUESTS_UNAVAILABLE_REASON.EVICTED,
  }, 'a request of the entry left the ring: the entry says so');
});

test('unhanded row-write purpose slots start at NO_PURPOSE_HANDED and never credit a real ' +
  'purpose until the caller hands one', () => {
  const node = createNode();
  const coordinator = node.transactionCoordinator;
  const workflowsById = new Map();
  coordinator.workflowCoordinator = {workflowsById};
  const sampledTx = {transactionId: transactionIdOf(10), sessionId: 'sampled-session',
    transactionEpoch: 1};
  sampledTx.telemetry = createTransactionTelemetry(coordinator, sampledTx.transactionId,
    sampledTx.sessionId, sampledTx.transactionEpoch);
  workflowsById.set(sampledTx.transactionId, sampledTx);
  assert.equal(sampledTx.telemetry.statusWritePurpose,
    TRANSACTION_METADATA_PERSIST_PURPOSE.REGISTRATION);
  assert.equal(sampledTx.telemetry.participantWritePurpose,
    TRANSACTION_METADATA_PURPOSE_HANDOFF.NO_PURPOSE_HANDED,
    'a sampled handle has no default participant-row purpose');
  noteParticipantRowMutation(coordinator, sampledTx.transactionId);
  noteParticipantRowPersistElapsed(coordinator, sampledTx.transactionId, PERSIST_MS);
  const restoredTx = restoredTransaction(11);
  workflowsById.set(restoredTx.transactionId, restoredTx);
  assert.equal(restoredTx.telemetry.statusWritePurpose,
    TRANSACTION_METADATA_PURPOSE_HANDOFF.NO_PURPOSE_HANDED);
  assert.equal(restoredTx.telemetry.participantWritePurpose,
    TRANSACTION_METADATA_PURPOSE_HANDOFF.NO_PURPOSE_HANDED,
    'a restored handle starts with both row-write purpose slots at NO_PURPOSE_HANDED');
  noteTransactionRowMutation(restoredTx);
  noteTransactionRowPersistElapsed(coordinator, restoredTx.transactionId, PERSIST_MS);
  noteParticipantRowMutation(coordinator, restoredTx.transactionId);
  noteParticipantRowPersistElapsed(coordinator, restoredTx.transactionId, PERSIST_MS);
  assert.ok(Object.values(sampledTx.telemetry.submissionCountByPurpose).every((n) => n === 0));
  assert.ok(Object.values(restoredTx.telemetry.submissionCountByPurpose).every((n) => n === 0),
    'unhanded row writes never credit a real purpose');
  handTransactionStatusWritePurpose(restoredTx, SETTLEMENT);
  handParticipantWritePurpose(restoredTx, SETTLEMENT);
  noteTransactionRowMutation(restoredTx);
  noteParticipantRowMutation(coordinator, restoredTx.transactionId);
  assert.equal(restoredTx.telemetry.submissionCountByPurpose[SETTLEMENT], 2);
});

const E2E_RECOVERED_COMMIT_ID = 'e'.repeat(32);
const E2E_RECOVERED_ROLLBACK_ID = 'f'.repeat(32);
const E2E_COMMIT_SESSION_ID = 'e2e-recovered-commit-session';
const E2E_ROLLBACK_SESSION_ID = 'e2e-recovered-rollback-session';
const RECOVERY_QUEUED_OBS =
  `${TRANSACTION_TELEMETRY_OBSERVATION.QUEUED_TO_START}.${TRANSACTION_OPERATION_KIND.RECOVERY}`;
const RECOVERY_RUN_OBS =
  `${TRANSACTION_TELEMETRY_OBSERVATION.RUN}.${TRANSACTION_OPERATION_KIND.RECOVERY}`;

function sumPurposeCounts(byPurpose) {
  return Object.values(byPurpose).reduce((total, count) => total + count, 0);
}

function seedAndRestoreRecoveryRows(node, rows) {
  rows.transactions.forEach((row) => node.gateway.seed(TABLES.SQL_TRANSACTIONS, row));
  rows.participants.forEach((row) => node.gateway.seed(TABLES.SQL_TRANSACTION_PARTICIPANTS, row));
  node.engine.transactionCoordinator.recoverFromSystemTables(rows);
}

function assertRecoveredWithoutSampleEntry(entry, {
  gateway,
  transactionId,
  sessionId,
  expectedOutcome,
  expectedRequestOperation,
}) {
  assert.ok(entry, `withoutSample retains the recovered ${expectedOutcome} entry`);
  assert.equal(entry.reason, REASON);
  assert.equal(entry.outcome, expectedOutcome);
  assert.equal(entry.identity.sessionId, sessionId);
  const gatewayMutations = mutationsOf(gateway, transactionId);
  assert.ok(gatewayMutations.length > 0, `recovery persisted metadata for ${expectedOutcome}`);
  assert.equal(sumPurposeCounts(entry.metadata.submissionCountByPurpose), gatewayMutations.length,
    `submissionCountByPurpose accounts for every gateway mutation of ${expectedOutcome}`);
  assert.ok(entry.metadata.submissionCountByPurpose[SETTLEMENT] > 0,
    `settlement metadata submissions are counted for ${expectedOutcome}`);
  assert.ok(entry.metadata.persistMsByPurpose[SETTLEMENT] >= 0,
    `settlement metadata persistence time is recorded for ${expectedOutcome}`);
  assert.equal(entry.participantRequests.state, PARTICIPANT_REQUESTS_STATE.MEASURED);
  assert.ok(entry.participantRequests.entries.some(
    (req) => req.partitionId === WITNESS_PARTITION_ID &&
      req.operation === expectedRequestOperation &&
      req.outcome === PARTICIPANT_REQUEST_OUTCOME.ACCEPTED),
  `joined participantRequests includes accepted ${expectedRequestOperation}`);
}

test('end-to-end recoverFromSystemTables + runRecoverySweep on a real SQLQueryEngine exports ' +
  'withoutSample entries, RECOVERED_FROM_ROWS counts and metadata persistence for both ' +
  'recorded COMMIT and recorded ROLLBACK', async () => {
  await withTelemetryNode({}, async (node) => {
    const commitRows = recoveryRowsOf({
      transactionId: E2E_RECOVERED_COMMIT_ID,
      sessionId: E2E_COMMIT_SESSION_ID,
      partitions: [WITNESS_PARTITION_ID],
      overrides: {
        status: TRANSACTION_STATUS.COMMITTING,
        ...recoveryDecisionColumns(
          E2E_RECOVERED_COMMIT_ID, [WITNESS_PARTITION_ID], PARTICIPANT_TRANSACTION_DECISION.COMMIT),
      },
    });
    const rollbackRows = recoveryRowsOf({
      transactionId: E2E_RECOVERED_ROLLBACK_ID,
      sessionId: E2E_ROLLBACK_SESSION_ID,
      partitions: [WITNESS_PARTITION_ID],
      overrides: {
        status: TRANSACTION_STATUS.ROLLING_BACK,
        ...recoveryDecisionColumns(
          E2E_RECOVERED_ROLLBACK_ID, [WITNESS_PARTITION_ID],
          PARTICIPANT_TRANSACTION_DECISION.ROLLBACK),
      },
    });

    seedAndRestoreRecoveryRows(node, commitRows);
    seedAndRestoreRecoveryRows(node, rollbackRows);

    const sweep = await node.engine.transactionCoordinator.runRecoverySweep();
    assert.equal(sweep.swept, 2);
    assert.equal(sweep.resolved, 2);
    assert.equal(sweep.failed, 0);
    assert.equal(sweep.deferred, 0);

    const answer = await node.readAnswer(0);
    assert.deepEqual(validateTransactionTelemetryAnswer(answer), {valid: true, reason: null});

    const coordinator = answer.sections.coordinator;
    assert.equal(coordinator.samples.entries.length, 0,
      'recovered transactions never fabricate sampled entries');
    assert.equal(coordinator.withoutSample.droppedCount, 0);
    assert.equal(coordinator.withoutSample.entries.length, 2);
    assert.equal(coordinator.observations[COUNTER].count, 2,
      'RECOVERED_FROM_ROWS counter increments for both COMMIT and ROLLBACK recoveries');
    assert.equal(coordinator.observations[RECOVERY_QUEUED_OBS].count, 2);
    assert.equal(coordinator.observations[RECOVERY_RUN_OBS].count, 2);

    const commitEntry = coordinator.withoutSample.entries.find(
      (entry) => entry.identity.transactionId === E2E_RECOVERED_COMMIT_ID);
    const rollbackEntry = coordinator.withoutSample.entries.find(
      (entry) => entry.identity.transactionId === E2E_RECOVERED_ROLLBACK_ID);

    assertRecoveredWithoutSampleEntry(commitEntry, {
      gateway: node.gateway,
      transactionId: E2E_RECOVERED_COMMIT_ID,
      sessionId: E2E_COMMIT_SESSION_ID,
      expectedOutcome: TRANSACTION_STATUS.COMMITTED,
      expectedRequestOperation: PARTICIPANT_REQUEST_OPERATION.COMMIT,
    });
    assertRecoveredWithoutSampleEntry(rollbackEntry, {
      gateway: node.gateway,
      transactionId: E2E_RECOVERED_ROLLBACK_ID,
      sessionId: E2E_ROLLBACK_SESSION_ID,
      expectedOutcome: TRANSACTION_STATUS.ROLLED_BACK,
      expectedRequestOperation: PARTICIPANT_REQUEST_OPERATION.ROLLBACK,
    });

    for (const purpose of Object.values(TRANSACTION_METADATA_PERSIST_PURPOSE)) {
      const expectedPurposeCount =
        commitEntry.metadata.submissionCountByPurpose[purpose] +
        rollbackEntry.metadata.submissionCountByPurpose[purpose];
      const obsId = `${TRANSACTION_TELEMETRY_OBSERVATION.METADATA_PERSIST}.${purpose}`;
      assert.equal(coordinator.observations[obsId].count, expectedPurposeCount,
        `node-level ${obsId} count matches recovered submissionCountByPurpose.${purpose}`);
    }
  });
});
