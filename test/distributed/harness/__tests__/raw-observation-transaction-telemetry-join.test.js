import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  TRANSACTION_OPERATION_KIND,
  validateTransactionTelemetryAnswer,
} from '../../../../src/diagnostics/transaction-telemetry-collection.js';
import {
  createCoordinatorTelemetryStore,
  createTransactionTelemetry,
  distributedTransactionTelemetryReadMethods,
  finalizeTransactionTelemetry,
  queueTransactionOperation,
  settleTransactionOperation,
  startTransactionOperation,
} from '../../../../src/query/distributed/distributed-transaction-telemetry.js';
import {createParticipantRequestTelemetryStore} from
  '../../../../src/query/query-executor-delivery-telemetry.js';
import {
  readTransactionTelemetryAnswer,
  transactionSamplesOf,
} from '../../../diagnostics/transaction-telemetry-sample-reader.js';
import {
  OPERATION_OUTCOME,
  buildBenchmarkAttemptRecord,
  validateBenchmarkAccounting,
} from '../benchmark-operation-outcome.js';
import {buildFixtureRun} from '../comparative-benchmark-fixtures.js';
import {
  COMMITTED_SERVER_OUTCOME,
  joinClientRequestsToServerTelemetry,
} from '../raw-observation-transaction-telemetry-join.js';
import {arrayFind} from '../real-product-captured-intrinsics.js';

const REQUEST = arrayFind(buildFixtureRun().observations.requests,
  (request) => request.operationKind === 'order_status');
const STATEMENT_CATALOG = ['SELECT id FROM orders WHERE id = $1'];
const SERVER_IDENTITY = Object.freeze({sessionId: 'session-1', transactionId: 'transaction-1'});

// Produce a completed one-read sample through the coordinator and admin owners.
// SQL and transport are outside this offline evidence-join witness.
function buildServerSample(identity) {
  const coordinator = {
    transactionTelemetry: createCoordinatorTelemetryStore(),
    transactionsBySession: new Map(),
    ...distributedTransactionTelemetryReadMethods,
  };
  const tx = {...identity, transactionEpoch: 1};
  tx.telemetry = createTransactionTelemetry(coordinator, tx.transactionId,
    tx.sessionId, tx.transactionEpoch);
  coordinator.transactionsBySession.set(tx.sessionId, tx);
  const operation = queueTransactionOperation(coordinator, TRANSACTION_OPERATION_KIND.READ);
  startTransactionOperation(coordinator, tx.sessionId, operation);
  settleTransactionOperation(coordinator, tx.sessionId, operation);
  finalizeTransactionTelemetry(coordinator, tx, COMMITTED_SERVER_OUTCOME);
  const answer = readTransactionTelemetryAnswer({
    transactionCoordinator: coordinator,
    queryExecutor: {participantRequestTelemetry: createParticipantRequestTelemetryStore()},
  });
  assert.deepEqual(validateTransactionTelemetryAnswer(answer), {valid: true, reason: null});
  const samples = transactionSamplesOf(answer);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].readStatementCount, 1);
  assert.equal(samples[0].writeStatementCount, 0);
  return samples[0];
}

function joinIdentity(clientIdentity, serverIdentity = SERVER_IDENTITY) {
  const attempt = buildBenchmarkAttemptRecord({
    ...REQUEST.attempts[0],
    ...clientIdentity,
    outcome: OPERATION_OUTCOME.COMMITTED,
    timeline: [[0, REQUEST.executionStartedAtMs, REQUEST.completedAtMs, 'ok']],
  });
  const request = {...REQUEST, attempts: [attempt]};
  assert.equal(validateBenchmarkAccounting([request]).committed, 1);
  const sample = buildServerSample(serverIdentity);
  const result = joinClientRequestsToServerTelemetry({
    statementCatalog: STATEMENT_CATALOG,
    requests: [request],
    transactionTelemetry: {samples: [sample], withoutSample: []},
  });
  assert.equal(result.joinSummary.totalClientAttempts, 1);
  return {result, sample};
}

const CONFLICTS = [
  {name: 'same session cannot replace a known transaction with another transaction',
    client: {sessionId: 'session-1', transactionId: 'transaction-missing'}},
  {name: 'direct transaction match cannot override a conflicting known session',
    client: {sessionId: 'session-missing', transactionId: 'transaction-1'}},
  {name: 'session-group alignment cannot override a conflicting known session',
    client: {sessionId: 'session-missing'}},
  {name: 'connection-group alignment cannot override a conflicting known transaction',
    client: {transactionId: 'transaction-missing'}},
];

for (const {name, client} of CONFLICTS) {
  test(`joinClientRequestsToServerTelemetry: ${name}`, () => {
    const {result} = joinIdentity(client);
    assert.equal(result.joinSummary.exactJoinedAttempts, 0,
      'an explicitly contradictory identity must not be joined by any later route');
    assert.equal(result.joinSummary.ambiguousAttempts, 0,
      'a contradictory identity is incompatible, not an ambiguous candidate');
    assert.equal(result.joinSummary.unmatchedAttempts, 1);
    assert.equal(result.joinedPairs.length, 0);
  });
}

test('joinClientRequestsToServerTelemetry: matching explicit identities retain their sample', () => {
  const {result, sample} = joinIdentity(SERVER_IDENTITY);
  assert.equal(result.joinSummary.exactJoinedAttempts, 1);
  assert.equal(result.joinSummary.ambiguousAttempts, 0);
  assert.equal(result.joinSummary.unmatchedAttempts, 0);
  assert.equal(result.joinedPairs.length, 1);
  assert.equal(result.joinedPairs[0].sample, sample);
  assert.deepEqual(result.joinedPairs[0].sample.identity,
    {...SERVER_IDENTITY, transactionEpoch: 1});
});

for (const clientIdentity of [{}, {sessionId: 'session-1'}, {transactionId: 'transaction-1'}]) {
  test('joinClientRequestsToServerTelemetry: existing matching remains when client identity ' +
    `fields are absent (${Object.keys(clientIdentity).join(',') || 'both'})`, () => {
    const {result, sample} = joinIdentity(clientIdentity);
    assert.equal(result.joinSummary.exactJoinedAttempts, 1);
    assert.equal(result.joinedPairs.length, 1);
    assert.equal(result.joinedPairs[0].sample, sample);
  });
}
