/**
 * The transaction-path telemetry export changes nothing production does
 * (quest transaction-path-telemetry-export, sealed constraint
 * production-unchanged).
 *
 * What this probe proves. Five one-participant transactions run through the
 * real SQLQueryEngine composition (transaction-telemetry-production-
 * scenarios.js): a committed write, a rolled-back write, a COMMIT whose
 * PREPARE the participant refuses, a client ROLLBACK whose fan-out fails
 * followed by a COMMIT that re-drives the recorded ROLLBACK, and a
 * transaction recovered from rows whose recorded COMMIT the node drives
 * (recovery gives it its telemetry handle when it restores it). For each, these
 * equal the values measured at the base commit
 * (transaction-telemetry-production-baseline.js): the gateway mutation
 * sequence, the router delivery sequence, the answer fields a client reads
 * (success, operation, stage, errorCode), the host timers armed through the
 * globals or an imported node:timers binding, async hook creations, the
 * number of promises created (an added await or promise link changes it),
 * metrics.* log tags and the decision trace. The export's per-purpose
 * submission counts equal the base's for the committed write and sum to the
 * gateway mutation count in every scenario (for the recovered transaction,
 * its entry completed without a sample). A static witness holds the hint
 * rule: only the telemetry owners and the answer path read the telemetry.
 *
 * What it does not prove. Participants answer through a recording router: no
 * partition, Raft group or transport runs, so Raft journal writes are not
 * observed. Their identity follows by inference only: no file under
 * src/raft, src/partition, src/control-plane, src/transport or src/workflow
 * changes in this quest, and the delivery sequence into them is identical.
 * It covers neither several participants nor concurrent sessions, nor the
 * other recovery paths, nor timing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {TRANSACTION_FAILURE_REFUSAL} from
  '../../src/diagnostics/transaction-telemetry-collection.js';
import {COMMIT_POINT_REACHED_FIELD} from
  '../../src/query/distributed/distributed-transaction-commit-point.js';
import {TRANSACTION_STATUS} from
  '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {AST_TYPE} from '../../src/query/parser-constants.js';
import {QUERY_ERROR_CODE, QUERY_OPERATION} from '../../src/query/query-constants.js';
import {PG_ERROR_CODE, PG_TRANSACTION_STATE} from
  '../../src/runtime/pgwire-protocol-constants.js';
import {resolveFailureSqlState} from '../../src/runtime/pgwire-result-mapper.js';
import {resolveFailedStatementOutcome} from '../../src/runtime/pgwire-transaction-outcome.js';
import {
  readTransactionTelemetryAnswer,
  transactionSampleOf,
} from '../diagnostics/transaction-telemetry-sample-reader.js';
import {withTelemetryNode} from '../diagnostics/transaction-telemetry-witness-node.js';
import {TRANSACTION_TELEMETRY_PRODUCTION_BASELINE as BASELINE} from
  './transaction-telemetry-production-baseline.js';
import {PRODUCTION_SCENARIO, observeProductionScenario} from
  './transaction-telemetry-production-scenarios.js';

const SRC_ROOT = 'src';
const JS_SUFFIX = '.js';
const B1_SESSION_ID = 'b1-recorded-rollback-commit-session';
const B1_INSERT_SQL = 'INSERT INTO users (id, name) VALUES (?, ?)';
const B1_INSERT_PARAMS = Object.freeze(['u-b1', 'Alice']);
const B1_ROLLBACK_REFUSED_CODE = 'ROLLBACK_REFUSED_FOR_B1_WITNESS';
const PGWIRE_OUTCOME_KIND_ENGINE_ERROR = 'engine_error';
const PGWIRE_OUTCOME_KIND_ERROR = 'error';
const OBSERVED_FIELDS = Object.freeze(['gatewayMutations', 'deliveries', 'answers',
  'armedHostPrimitives', 'promiseCreations', 'asyncHookCreations', 'metricsTags',
  'decisionTrace']);

// The read and answer side of the telemetry: nothing that decides may use it.
const TELEMETRY_READ_SYMBOLS = Object.freeze([
  'readTransactionTelemetrySection',
  'readParticipantRequestTelemetrySection',
  'indexParticipantRequests',
  'participantRequestsOfSample',
  'createTransactionTelemetryAnswerBuilder',
  'transactionTelemetryAnswerBuilder',
  'collectTransactionTelemetry',
  'deriveTransactionTelemetryWindow',
  'validateTransactionTelemetryAnswer',
  'snapshotTelemetryObservations',
  'readTelemetryRingSince',
  'retainedTelemetryRingValues',
]);
const TELEMETRY_READERS = Object.freeze(new Set([
  'src/admin/admin-transaction-telemetry-answer.js',
  'src/admin/admin-websocket-diagnostics-route-methods.js',
  'src/admin/admin-websocket-api-base.js',
  'src/entrypoint-runtime-admin-composition.js',
  'src/diagnostics/transaction-telemetry-collection.js',
  'src/diagnostics/telemetry-histogram.js',
  'src/query/distributed/distributed-transaction-telemetry.js',
  'src/query/query-executor-delivery-telemetry.js',
]));
// The stores live on their owners, which create them and read nothing else.
const STORE_FIELD = /\b(transactionTelemetry|participantRequestTelemetry)\b/gu;
const STORE_CREATORS = Object.freeze(new Map([
  ['src/query/distributed/distributed-transaction-coordinator.js', 1],
  ['src/query/query-executor-partition-delivery.js', 1],
]));

// The telemetry of the scenario's transaction: its sample, or, recovered
// from rows, its entry completed without a sample.
function telemetryOf(scenario, run) {
  if (scenario !== PRODUCTION_SCENARIO.RECOVERED_COMMIT) {
    return transactionSampleOf(run.engine, run.transactionId);
  }
  const entry = readTransactionTelemetryAnswer(run.engine).sections.coordinator.withoutSample
    .entries.find((candidate) => candidate.identity.transactionId === run.transactionId);
  assert.ok(entry, 'the recovered transaction completed without a sample');
  return entry;
}

function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

function sourceFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(child));
    else if (entry.name.endsWith(JS_SUFFIX)) files.push(child);
  }
  return files;
}

for (const scenario of Object.values(PRODUCTION_SCENARIO)) {
  test(`${scenario} behaves exactly as at the base commit: mutations, deliveries, ` +
    'answers, armed timers, promises, async hooks, metrics tags and decision trace',
  async () => {
    const expected = BASELINE.scenarios[scenario];
    const run = await observeProductionScenario(scenario);
    try {
      for (const field of OBSERVED_FIELDS) {
        assert.deepEqual(run.observation[field], expected[field], `${scenario}: ${field}`);
      }
      const submissions = telemetryOf(scenario, run).metadata.submissionCountByPurpose;
      assert.equal(sum(Object.values(submissions)), expected.gatewayMutations.length,
        'the export accounts for every gateway mutation under a named purpose');
      if (expected.submissionCountByPurpose !== undefined) {
        assert.deepEqual(submissions, expected.submissionCountByPurpose,
          'the export names each submission\'s purpose as the base recorded it');
      }
    } finally {
      await run.dispose();
    }
  });
}

test('nothing that decides reads the telemetry: its read symbols and stores stay with ' +
  'the telemetry owners, the answer builder, its route and its binding', () => {
  const readers = [];
  const storeUses = [];
  for (const file of sourceFiles(SRC_ROOT)) {
    const relative = file.split(path.sep).join('/');
    const source = fs.readFileSync(file, 'utf8');
    if (!TELEMETRY_READERS.has(relative) &&
        TELEMETRY_READ_SYMBOLS.some((symbol) => source.includes(symbol))) {
      readers.push(relative);
    }
    const storeMentions = source.match(STORE_FIELD)?.length ?? 0;
    if (!TELEMETRY_READERS.has(relative) &&
        storeMentions !== (STORE_CREATORS.get(relative) ?? 0)) {
      storeUses.push(`${relative}: ${storeMentions}`);
    }
  }
  assert.deepEqual(readers, [], 'no other src module uses a telemetry read symbol');
  assert.deepEqual(storeUses, [], 'only the owners create the stores; nothing else reads them');
});

test('B1 dual witness: driving a recorded ROLLBACK on COMMIT with no preparation returns ' +
  'stage ROLLED_BACK to the client and PG-wire while telemetry records failure.stage ROLLING_BACK',
async () => {
  let rollbackAttempts = 0;
  await withTelemetryNode({
    onDeliver(message, partitionId) {
      if (message.type === QUERY_OPERATION.TRANSACTION &&
          message.operation === QUERY_OPERATION.ROLLBACK) {
        rollbackAttempts += 1;
        if (rollbackAttempts === 1) {
          return {
            success: false,
            operation: QUERY_OPERATION.ROLLBACK,
            partitionId,
            transactionId: message.transactionId,
            participantId: message.participantId,
            failureCode: B1_ROLLBACK_REFUSED_CODE,
            error: 'rollback refused',
          };
        }
      }
      return undefined;
    },
  }, async (node) => {
    const begin = await node.engine.executeQuery('BEGIN', [], {sessionId: B1_SESSION_ID});
    assert.equal(begin.success, true, 'precondition: BEGIN opens the transaction');
    const insert = await node.engine.executeQuery(B1_INSERT_SQL, [...B1_INSERT_PARAMS],
      {sessionId: B1_SESSION_ID});
    assert.equal(insert.success, true, 'precondition: write enlists participant');

    const failedRollback = await node.engine.executeQuery('ROLLBACK', [],
      {sessionId: B1_SESSION_ID, expectedTransactionId: begin.transactionId});
    assert.equal(failedRollback.success, false,
      'precondition: first ROLLBACK fan-out fails after recording ROLLBACK decision');
    assert.equal(
      node.engine.transactionCoordinator.getTransaction(B1_SESSION_ID)?.status,
      TRANSACTION_STATUS.ROLLING_BACK,
      'precondition: transaction stays ROLLING_BACK with recorded ROLLBACK decision',
    );

    const commit = await node.engine.executeQuery('COMMIT', [],
      {sessionId: B1_SESSION_ID, expectedTransactionId: begin.transactionId});
    assert.equal(commit.success, false);
    assert.equal(commit.operation, QUERY_OPERATION.COMMIT);
    assert.equal(commit.stage, TRANSACTION_STATUS.ROLLED_BACK,
      'client COMMIT answer must report post-rollback stage ROLLED_BACK (never ROLLING_BACK)');
    assert.equal(commit.errorCode, QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE);
    assert.equal(commit[COMMIT_POINT_REACHED_FIELD], false);
    assert.equal(node.engine.transactionCoordinator.getTransaction(B1_SESSION_ID), null,
      'transaction is settled and cleared from the session');

    const directPgOutcome = resolveFailedStatementOutcome({
      stateBefore: PG_TRANSACTION_STATE.IN_TRANSACTION,
      statementType: AST_TYPE.COMMIT,
      failure: commit,
      engineHoldsTransaction: () => false,
    });
    assert.deepEqual(directPgOutcome, {
      kind: PGWIRE_OUTCOME_KIND_ENGINE_ERROR,
      state: PG_TRANSACTION_STATE.IDLE,
    }, 'PG-wire maps the definite pre-commit-point COMMIT failure to idle engine_error');
    assert.equal(resolveFailureSqlState(commit), PG_ERROR_CODE.INTERNAL_ERROR);

    const stageProjectedOutcome = resolveFailedStatementOutcome({
      stateBefore: PG_TRANSACTION_STATE.IN_TRANSACTION,
      statementType: AST_TYPE.COMMIT,
      failure: {...commit, [COMMIT_POINT_REACHED_FIELD]: true},
      engineHoldsTransaction: () => false,
    });
    assert.equal(stageProjectedOutcome.kind, PGWIRE_OUTCOME_KIND_ERROR);
    assert.equal(stageProjectedOutcome.sqlState, PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN);
    assert.equal(stageProjectedOutcome.state, PG_TRANSACTION_STATE.IDLE);
    assert.equal(stageProjectedOutcome.outcomeUnknown, true);
    assert.equal(stageProjectedOutcome.detail.engine_stage, TRANSACTION_STATUS.ROLLED_BACK,
      'PG-wire outcomeUnknown detail.engine_stage consumes the post-rollback stage ROLLED_BACK');
    assert.equal(stageProjectedOutcome.detail.engine_error_code,
      QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE);

    const answer = await node.readAnswer(0);
    const sample = answer.sections.coordinator.samples.entries.find(
      (entry) => entry.identity.transactionId === begin.transactionId);
    assert.ok(sample, 'GET /api/admin/diagnostics/transactions exports the settled sample');
    assert.equal(sample.outcome, TRANSACTION_STATUS.ROLLED_BACK);
    assert.deepEqual(sample.failure, {
      stage: TRANSACTION_STATUS.ROLLING_BACK,
      refusalCause: TRANSACTION_FAILURE_REFUSAL.NOT_REFUSED,
      errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
    }, 'telemetry records the pre-settlement failure stage ROLLING_BACK');
  });
});
