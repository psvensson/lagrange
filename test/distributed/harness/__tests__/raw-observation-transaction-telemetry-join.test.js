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
  JOIN_STATE,
  joinClientRequestsToServerTelemetry,
} from '../raw-observation-transaction-telemetry-join.js';
import {
  summarizeTrialTransactionTelemetry,
} from '../raw-observation-transaction-telemetry.js';
import {
  arrayEvery,
  arrayFind,
  arrayMap,
} from '../real-product-captured-intrinsics.js';

const REQUEST = arrayFind(buildFixtureRun().observations.requests,
  (request) => request.operationKind === 'order_status');
const STATEMENT_CATALOG = ['SELECT id FROM orders WHERE id = $1'];
const SERVER_IDENTITY = Object.freeze({sessionId: 'session-1', transactionId: 'transaction-1'});

// Produce a completed sample through the coordinator and admin owners.
// SQL and transport are outside this offline evidence-join witness.
function buildServerSample(identity, {writeCount = 0, readCount = 1} = {}) {
  const coordinator = {
    transactionTelemetry: createCoordinatorTelemetryStore(),
    transactionsBySession: new Map(),
    ...distributedTransactionTelemetryReadMethods,
  };
  const tx = {...identity, transactionEpoch: 1};
  tx.telemetry = createTransactionTelemetry(coordinator, tx.transactionId,
    tx.sessionId, tx.transactionEpoch);
  coordinator.transactionsBySession.set(tx.sessionId, tx);
  for (let i = 0; i < writeCount; i += 1) {
    const operation = queueTransactionOperation(coordinator, TRANSACTION_OPERATION_KIND.WRITE);
    startTransactionOperation(coordinator, tx.sessionId, operation);
    settleTransactionOperation(coordinator, tx.sessionId, operation);
  }
  for (let i = 0; i < readCount; i += 1) {
    const operation = queueTransactionOperation(coordinator, TRANSACTION_OPERATION_KIND.READ);
    startTransactionOperation(coordinator, tx.sessionId, operation);
    settleTransactionOperation(coordinator, tx.sessionId, operation);
  }
  finalizeTransactionTelemetry(coordinator, tx, COMMITTED_SERVER_OUTCOME);
  const answer = readTransactionTelemetryAnswer({
    transactionCoordinator: coordinator,
    queryExecutor: {participantRequestTelemetry: createParticipantRequestTelemetryStore()},
  });
  assert.deepEqual(validateTransactionTelemetryAnswer(answer), {valid: true, reason: null});
  const samples = transactionSamplesOf(answer);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].readStatementCount, readCount);
  assert.equal(samples[0].writeStatementCount, writeCount);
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

test('joinClientRequestsToServerTelemetry: direct transactionId without sessionId retains ' +
  'exact match', () => {
  const {result, sample} = joinIdentity({transactionId: 'transaction-1'});
  assert.equal(result.joinSummary.exactJoinedAttempts, 1);
  assert.equal(result.joinSummary.ambiguousAttempts, 0);
  assert.equal(result.joinSummary.unmatchedAttempts, 0);
  assert.equal(result.joinedPairs.length, 1);
  assert.equal(result.joinedPairs[0].sample, sample);
  assert.equal(result.candidates[0].joinState, JOIN_STATE.EXACT);
});

for (const clientIdentity of [{}, {sessionId: 'session-1'}]) {
  test('joinClientRequestsToServerTelemetry: absent transactionId classifies as ambiguous ' +
    `(${Object.keys(clientIdentity).join(',') || 'both'})`, () => {
    const {result} = joinIdentity(clientIdentity);
    assert.equal(result.joinSummary.exactJoinedAttempts, 0);
    assert.equal(result.joinSummary.ambiguousAttempts, 1);
    assert.equal(result.joinSummary.unmatchedAttempts, 0);
    assert.equal(result.joinedPairs.length, 0);
    assert.equal(result.candidates[0].joinState, JOIN_STATE.AMBIGUOUS);
  });
}

function buildCommittedRequest({
  opId,
  operationKind = 'order_status',
  startedMs,
  endedMs,
  attemptFields = {},
  requestFields = {},
}) {
  const attempt = buildBenchmarkAttemptRecord({
    ...REQUEST.attempts[0],
    startedMs,
    endedMs,
    outcome: OPERATION_OUTCOME.COMMITTED,
    ...attemptFields,
  });
  return {
    ...REQUEST,
    opId,
    operationKind,
    executionStartedAtMs: startedMs,
    completedAtMs: endedMs,
    executionElapsedMs: endedMs - startedMs,
    ...requestFields,
    attempts: [attempt],
  };
}

test('canonical-workload-and-exact-attempt-join: positional same-session pairing without ' +
  'transactionId is non-exact and excluded from attribution', () => {
  const requests = [
    buildCommittedRequest({
      opId: 'measurement:1:1',
      startedMs: 100,
      endedMs: 120,
      attemptFields: {sessionId: 'session-1', timeline: [[0, 100, 120, 'ok']]},
    }),
    buildCommittedRequest({
      opId: 'measurement:1:2',
      startedMs: 130,
      endedMs: 150,
      attemptFields: {sessionId: 'session-1', timeline: [[0, 130, 150, 'ok']]},
    }),
  ];
  assert.equal(validateBenchmarkAccounting(requests).committed, 2);
  const samples = [
    buildServerSample({sessionId: 'session-1', transactionId: 'tx-server-1'}),
    buildServerSample({sessionId: 'session-1', transactionId: 'tx-server-2'}),
  ];
  const observations = {
    statementCatalog: STATEMENT_CATALOG,
    requests,
    transactionTelemetry: {status: 'measured', samples, withoutSample: [], nodes: []},
  };
  const result = joinClientRequestsToServerTelemetry(observations);
  assert.equal(result.joinSummary.totalClientAttempts, 2);
  assert.equal(result.joinSummary.exactJoinedAttempts, 0,
    'positional same-session pairing without transactionId must not count as exact');
  assert.equal(result.joinSummary.joinedAttempts, 0);
  assert.equal(result.joinSummary.exactJoinedRequests, 0);
  assert.equal(result.joinSummary.joinedRequests, 0);
  assert.equal(result.joinSummary.ambiguousAttempts, 2);
  assert.equal(result.joinSummary.ambiguousRequests, 2);
  assert.equal(result.joinSummary.unmatchedAttempts, 0);
  assert.equal(result.joinedPairs.length, 0);
  assert.equal(
    arrayEvery(result.candidates, (cand) => cand.joinState === JOIN_STATE.AMBIGUOUS),
    true,
    'positional same-session candidates without transactionId must classify as ambiguous',
  );
  const trialSummary = summarizeTrialTransactionTelemetry(observations);
  assert.equal(trialSummary.byOperationKind.order_status.joinedCount, 0);
  assert.equal(trialSummary.byOperationKind.order_status.samples, 0);
});

test('canonical-workload-and-exact-attempt-join: count-heuristic session-group pairing without ' +
  'transactionId is non-exact and excluded from attribution', () => {
  const requests = [
    buildCommittedRequest({
      opId: 'measurement:2:1',
      operationKind: 'new_order',
      startedMs: 200,
      endedMs: 260,
      requestFields: {workerId: 1, serverConnectionId: 101},
      attemptFields: {serverConnectionId: 101},
    }),
    buildCommittedRequest({
      opId: 'measurement:2:2',
      operationKind: 'new_order',
      startedMs: 270,
      endedMs: 330,
      requestFields: {workerId: 1, serverConnectionId: 101},
      attemptFields: {serverConnectionId: 101},
    }),
  ];
  assert.equal(validateBenchmarkAccounting(requests).committed, 2);
  const samples = [
    buildServerSample(
      {sessionId: 'server-sess-1', transactionId: 'tx-heuristic-1'},
      {writeCount: 5, readCount: 3},
    ),
    buildServerSample(
      {sessionId: 'server-sess-1', transactionId: 'tx-heuristic-2'},
      {writeCount: 5, readCount: 3},
    ),
  ];
  const observations = {
    statementCatalog: [],
    requests,
    transactionTelemetry: {status: 'measured', samples, withoutSample: [], nodes: []},
  };
  const result = joinClientRequestsToServerTelemetry(observations);
  assert.equal(result.joinSummary.totalClientAttempts, 2);
  assert.equal(result.joinSummary.exactJoinedAttempts, 0,
    'count-heuristic session-group pairing without transactionId must not count as exact');
  assert.equal(result.joinSummary.joinedAttempts, 0);
  assert.equal(result.joinSummary.exactJoinedRequests, 0);
  assert.equal(result.joinSummary.joinedRequests, 0);
  assert.equal(result.joinSummary.ambiguousAttempts, 2);
  assert.equal(result.joinSummary.ambiguousRequests, 2);
  assert.equal(result.joinSummary.unmatchedAttempts, 0);
  assert.equal(result.joinedPairs.length, 0);
  assert.equal(
    arrayEvery(result.candidates, (cand) => cand.joinState === JOIN_STATE.AMBIGUOUS),
    true,
    'count-heuristic session-group candidates without transactionId must classify as ambiguous',
  );
  const trialSummary = summarizeTrialTransactionTelemetry(observations);
  assert.equal(trialSummary.byOperationKind.new_order.joinedCount, 0);
  assert.equal(trialSummary.byOperationKind.new_order.samples, 0);
});

test('canonical-workload-and-exact-attempt-join: duplicate non-warmup server transactionId ' +
  'classifies as ambiguous rather than exact', () => {
  const requests = [
    buildCommittedRequest({
      opId: 'measurement:dup:1',
      startedMs: 250,
      endedMs: 265,
      attemptFields: {
        sessionId: 'session-1',
        transactionId: 'tx-dup-1',
        timeline: [[0, 250, 265, 'ok']],
      },
    }),
  ];
  assert.equal(validateBenchmarkAccounting(requests).committed, 1);
  const samples = [
    buildServerSample({sessionId: 'session-1', transactionId: 'tx-dup-1'}),
    buildServerSample({sessionId: 'session-1', transactionId: 'tx-dup-1'}),
  ];
  const observations = {
    statementCatalog: STATEMENT_CATALOG,
    requests,
    transactionTelemetry: {status: 'measured', samples, withoutSample: [], nodes: []},
  };
  const result = joinClientRequestsToServerTelemetry(observations);
  assert.equal(result.joinSummary.totalClientAttempts, 1);
  assert.equal(result.joinSummary.exactJoinedAttempts, 0);
  assert.equal(result.joinSummary.ambiguousAttempts, 1);
  assert.equal(result.joinSummary.unmatchedAttempts, 0);
  assert.equal(result.joinedPairs.length, 0);
  assert.equal(result.candidates[0].joinState, JOIN_STATE.AMBIGUOUS);
});

test('canonical-workload-and-exact-attempt-join: direct wire transactionId without client ' +
  'counts is not vetoed by heuristic kind counts', () => {
  const requests = [
    buildCommittedRequest({
      opId: 'measurement:nocounts:1',
      operationKind: 'new_order',
      startedMs: 280,
      endedMs: 295,
      attemptFields: {
        sessionId: 'session-1',
        transactionId: 'tx-wire-nocounts-1',
      },
    }),
  ];
  assert.equal(validateBenchmarkAccounting(requests).committed, 1);
  const samples = [
    buildServerSample(
      {sessionId: 'session-1', transactionId: 'tx-wire-nocounts-1'},
      {writeCount: 1, readCount: 0},
    ),
  ];
  const observations = {
    statementCatalog: [],
    requests,
    transactionTelemetry: {status: 'measured', samples, withoutSample: [], nodes: []},
  };
  const result = joinClientRequestsToServerTelemetry(observations);
  assert.equal(result.joinSummary.exactJoinedAttempts, 1);
  assert.equal(result.joinSummary.ambiguousAttempts, 0);
  assert.equal(result.joinSummary.unmatchedAttempts, 0);
  assert.equal(result.joinedPairs.length, 1);
  assert.equal(result.candidates[0].joinState, JOIN_STATE.EXACT);
  assert.equal(result.joinedPairs[0].sample.identity.transactionId, 'tx-wire-nocounts-1');
});

test('canonical-workload-and-exact-attempt-join: healthy control joins direct wire ' +
  'transactionId attempts as exact', () => {
  const requests = [
    buildCommittedRequest({
      opId: 'measurement:3:1',
      startedMs: 300,
      endedMs: 315,
      attemptFields: {
        sessionId: 'session-1',
        transactionId: 'tx-wire-1',
        timeline: [[0, 300, 315, 'ok']],
      },
    }),
    buildCommittedRequest({
      opId: 'measurement:3:2',
      startedMs: 320,
      endedMs: 335,
      attemptFields: {
        sessionId: 'session-1',
        transactionId: 'tx-wire-2',
        timeline: [[0, 320, 335, 'ok']],
      },
    }),
  ];
  assert.equal(validateBenchmarkAccounting(requests).committed, 2);
  const samples = [
    buildServerSample({sessionId: 'session-1', transactionId: 'tx-wire-1'}),
    buildServerSample({sessionId: 'session-1', transactionId: 'tx-wire-2'}),
  ];
  const observations = {
    statementCatalog: STATEMENT_CATALOG,
    requests,
    transactionTelemetry: {status: 'measured', samples, withoutSample: [], nodes: []},
  };
  const result = joinClientRequestsToServerTelemetry(observations);
  assert.equal(result.joinSummary.totalClientAttempts, 2);
  assert.equal(result.joinSummary.exactJoinedAttempts, 2);
  assert.equal(result.joinSummary.exactJoinedRequests, 2);
  assert.equal(result.joinSummary.joinedRequests, 2);
  assert.equal(result.joinSummary.ambiguousAttempts, 0);
  assert.equal(result.joinSummary.unmatchedAttempts, 0);
  assert.equal(result.joinedPairs.length, 2);
  assert.equal(arrayEvery(result.candidates, (cand) => cand.joinState === JOIN_STATE.EXACT), true);
  assert.deepEqual(
    arrayMap(result.joinedPairs, (pair) => pair.sample.identity.transactionId),
    ['tx-wire-1', 'tx-wire-2'],
  );
  const trialSummary = summarizeTrialTransactionTelemetry(observations);
  assert.equal(trialSummary.byOperationKind.order_status.joinedCount, 2);
  assert.equal(trialSummary.byOperationKind.order_status.samples, 2);
});

test('canonical-workload-and-exact-attempt-join: negative control rejects contradictory ' +
  'explicit transactionId on matching session', () => {
  const {result} = joinIdentity({sessionId: 'session-1', transactionId: 'transaction-wrong'});
  assert.equal(result.joinSummary.exactJoinedAttempts, 0);
  assert.equal(result.joinSummary.ambiguousAttempts, 0);
  assert.equal(result.joinSummary.unmatchedAttempts, 1);
  assert.equal(result.joinedPairs.length, 0);
  assert.equal(result.candidates[0].joinState, JOIN_STATE.UNMATCHED);
});
