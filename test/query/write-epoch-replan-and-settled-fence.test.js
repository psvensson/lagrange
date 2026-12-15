import {test} from 'node:test';
import assert from 'node:assert/strict';

import {createTimeoutBudget} from '../../src/control-plane/timeout-budget.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {PARTITION_SERVICE_MESSAGE_TYPE, PARTITION_WRITE_LEADERSHIP_REFUSAL} from
  '../../src/partition/partition-service-constants.js';
import {PARTITION_COMMITTED_STATEMENT_RECORD_STATE} from
  '../../src/partition/partition-committed-statement-outcome-constants.js';
import {PARTICIPANT_TRANSACTION_FAILURE_CODE} from
  '../../src/partition/partition-participant-transaction-constants.js';
import {SPLIT_DESCRIPTOR_ERROR} from '../../src/partition/partition-split-descriptor-command.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {
  QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
  buildParticipantFailureEntry,
} from '../../src/query/query-execution-budget.js';
import {COMMIT_POINT_REACHED_FIELD} from
  '../../src/query/distributed/distributed-transaction-commit-point.js';
import {DistributedWriteCoordinator} from
  '../../src/query/distributed/distributed-write-coordinator.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {METADATA_AUTHORITY_REFRESH_OUTCOME} from
  '../../src/query/sql-query-engine-metadata-authority-refresh.js';
import {
  executeAutocommitWriteWithEpochReplan,
} from '../../src/query/sql-query-engine-write-epoch-replan.js';
import {
  resolveFailedStatementOutcome,
} from '../../src/runtime/pgwire-transaction-outcome.js';
import {
  PG_ERROR_CODE,
  PG_TRANSACTION_STATE,
} from '../../src/runtime/pgwire-protocol-constants.js';
import {
  insertBatchedScenarioBRows,
} from '../../examples/scenario-b-risk-decision/scenario-b-service-compiler.js';

function buildLogger() {
  return {info() {}, warn() {}, error() {}, debug() {}};
}

function buildRemotePartitionContext(overrides = {}) {
  const proto = PartitionService.prototype;
  return {
    partitionId: 'account_events-p1',
    tableId: 'tbl-account-events',
    tableName: 'account_events',
    role: RAFT_ROLE.LEADER,
    initialized: true,
    removalServingAdmissionFenced: false,
    db: {open: true},
    logger: buildLogger(),
    splitReplication: null,
    mergeReplication: null,
    pendingOwnerCommandDigests: new WeakMap(),
    participantTransactionSessions: new Map(),
    systemTableCache: {
      get: () => ({table_id: 'tbl-account-events', active_partition_version: 2}),
    },
    isWriteQuery: proto.isWriteQuery,
    canAdmitSettledRemoteWriteDuringRemoval: proto.canAdmitSettledRemoteWriteDuringRemoval,
    isRemovalServingRequestType: proto.isRemovalServingRequestType,
    resolveLeaderAddress: () => null,
    getPendingCommittedWriteOutcome: () => null,
    getCommittedEntryKey: (entry) => `key:${entry.entryId}`,
    answerSettledWrite: () => undefined,
    isSettledRedelivery: () => false,
    buildRemoteReadAuthorityWitness: () => null,
    rejectStalePartitionEpochWrite: proto.rejectStalePartitionEpochWrite,
    resolveLocalActivePartitionVersion: proto.resolveLocalActivePartitionVersion,
    resolveEpochEvidenceGapOutcome: proto.resolveEpochEvidenceGapOutcome,
    ...overrides,
  };
}

test('settled write redelivery answers before stale-epoch fence while unsettled stale writes remain rejected', async () => {
  const proto = PartitionService.prototype;
  const settledEntryId = 'entry-settled-1';
  const context = buildRemotePartitionContext({
    answerSettledWrite: (entry, entryKey) => (entryKey === `key:${settledEntryId}` ? {
      success: true,
      changes: 25,
      settledReplay: 'applied-outcome-retained',
      entryId: entry.entryId,
    } : undefined),
  });

  const settledRes = await proto.handleRemoteQuery.call(context, {
    sql: 'INSERT INTO account_events VALUES (?)',
    params: ['ev-1'],
    entryId: settledEntryId,
    expectedPartitionVersion: 1,
  });
  assert.equal(settledRes.success, true);
  assert.equal(settledRes.changes, 25);
  assert.equal(settledRes.settledReplay, 'applied-outcome-retained');

  const staleRes = await proto.handleRemoteQuery.call(context, {
    sql: 'INSERT INTO account_events VALUES (?)',
    params: ['ev-2'],
    entryId: 'entry-unsettled-2',
    expectedPartitionVersion: 1,
  });
  assert.equal(staleRes.success, false);
  assert.equal(staleRes.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
});

test('F2/F3/F4: pending owner-command collision returns COLLISION, rejected pending returns failure, participant tx & SELECT/DDL/system-ingress never bypass guards', async () => {
  const proto = PartitionService.prototype;

  // F2a: pending owner-command / split-descriptor digest collision refuses ordinary SQL.
  const pendingOwnerPromise = new Promise(() => {});
  const digests = new WeakMap([[pendingOwnerPromise, 'split-descriptor:digest-abc']]);
  const collisionCtx = buildRemotePartitionContext({
    pendingOwnerCommandDigests: digests,
    getPendingCommittedWriteOutcome: (id) => (id === 'entry-owner-1' ? pendingOwnerPromise : null),
  });
  const collisionRes = await proto.handleRemoteQuery.call(collisionCtx, {
    sql: 'INSERT INTO account_events VALUES (?)',
    params: ['ev-x'],
    entryId: 'entry-owner-1',
  });
  assert.equal(collisionRes.success, false);
  assert.equal(collisionRes.failureCode, SPLIT_DESCRIPTOR_ERROR.COLLISION);

  // F2b: rejected pending promise resolves to remoteQueryFailure (not unhandled rejection).
  const rejectedPending = Promise.reject(new Error('pending write aborted'));
  rejectedPending.catch(() => {});
  const rejectCtx = buildRemotePartitionContext({
    getPendingCommittedWriteOutcome: (id) => (id === 'entry-fail-1' ? rejectedPending : null),
  });
  const failedRes = await proto.handleRemoteQuery.call(rejectCtx, {
    sql: 'INSERT INTO account_events VALUES (?)',
    params: ['ev-y'],
    entryId: 'entry-fail-1',
  });
  assert.equal(failedRes.success, false);
  assert.match(failedRes.error, /pending write aborted/u);

  // F3: participant-transaction wire payload (transactionId/participantId/commitMode/transactionEpoch)
  // is NOT intercepted by settled-write shortcut or removal gate.
  let settledCalled = 0;
  const txCtx = buildRemotePartitionContext({
    removalServingAdmissionFenced: true,
    answerSettledWrite: () => {
      settledCalled += 1;
      return {success: true, changes: 1};
    },
    isSettledRedelivery: () => true,
  });
  const txAdmission = proto.resolveRemovalServingAdmission.call(txCtx, {
    type: PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
    sql: 'INSERT INTO account_events VALUES (?)',
    entryId: 'entry-settled-1',
    transactionId: 'tx-1',
    participantId: 'tx-1:account_events-p1',
    commitMode: 'TWO_PHASE',
    transactionEpoch: 1,
  });
  assert.equal(txAdmission.allowed, false);
  assert.equal(settledCalled, 0);

  // F4: removal fence admits settled write, blocks SELECT even with pending entryId, blocks uninitialized.
  const removalCtx = buildRemotePartitionContext({
    removalServingAdmissionFenced: true,
    getPendingCommittedWriteOutcome: (id) => (id === 'entry-pending-1' ? Promise.resolve({success: true}) : null),
    isSettledRedelivery: (p) => p.entryId === 'entry-settled-during-removal',
  });
  assert.equal(proto.resolveRemovalServingAdmission.call(removalCtx, {
    type: PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
    sql: 'INSERT INTO account_events VALUES (?)',
    entryId: 'entry-settled-during-removal',
  }).allowed, true);
  assert.equal(proto.resolveRemovalServingAdmission.call(removalCtx, {
    type: PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
    sql: 'SELECT COUNT(*) FROM account_events',
    entryId: 'entry-pending-1',
  }).allowed, false, 'SELECT carrying a pending write entryId must stay fenced');
  assert.equal(proto.resolveRemovalServingAdmission.call(removalCtx, {
    type: PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
    sql: 'INSERT INTO account_events VALUES (?)',
    entryId: 'entry-new-during-removal',
  }).allowed, false);
  const uninitCtx = buildRemotePartitionContext({
    initialized: false,
    removalServingAdmissionFenced: true,
    isSettledRedelivery: () => {
      throw new Error('must not query db when uninitialized');
    },
  });
  assert.equal(proto.resolveRemovalServingAdmission.call(uninitCtx, {
    type: PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
    sql: 'INSERT INTO account_events VALUES (?)',
    entryId: 'entry-uninit',
  }).allowed, false);
});

test('F5: deliveryDisposition pre_submission_route_unavailable survives QueryExecutor.executeInsert -> DistributedWriteCoordinator.executePlan -> buildParticipantFailureEntry -> epoch replan', async () => {
  const executor = new QueryExecutor({
    logger: buildLogger(),
    messageRouter: {},
    systemCache: {},
  });
  executor.executeOnPartition = async (partitionId) => ({
    success: false,
    partitionId,
    error: 'Partition service not found',
    deliveryDisposition: QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
  });

  const coordinator = new DistributedWriteCoordinator({
    queryExecutor: executor,
    partitionResolver: {
      resolvePartitionForKey: () => 'account_events-p1',
    },
    getTablePartitions: () => [{
      partition_id: 'account_events-p1',
      partition_key_start: null,
      partition_key_end: null,
    }],
    getTableInfo: () => ({table_name: 'account_events', primaryKey: 'account_id'}),
  });
  const ast = new SQLParser(
    'INSERT INTO account_events (account_id, event_id) VALUES (?, ?)',
  ).parse();
  const writePlan = coordinator.createWritePlan(ast, ['acc-1', 'ev-1'], {sessionId: 'sess-f5'});
  const planResult = await coordinator.executePlan(writePlan, ['acc-1', 'ev-1'], {});
  assert.equal(planResult.success, false);
  assert.equal(
    planResult.firstFailedParticipant?.deliveryDisposition,
    QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
  );
  assert.equal(
    buildParticipantFailureEntry(planResult.firstFailedParticipant).deliveryDisposition,
    QUERY_PARTITION_DELIVERY_PRE_SUBMISSION_ROUTE_UNAVAILABLE,
  );

  // Feed that real executePlan failure directly into executeAutocommitWriteWithEpochReplan.
  let version = 1;
  let refreshCount = 0;
  let attempts = 0;
  const engine = {
    transactionCoordinator: {getTransaction: () => null},
    nowFn: () => 1000,
    getTableInfo: () => ({active_partition_version: version, partition_transition_state: null}),
    resolveWriteFencePartitionVersion: (info) => info.active_partition_version,
    getTablePartitions: () => (version === 1 ?
      [{
        partition_id: 'account_events-p1',
        partition_key_start: null,
        partition_key_end: null,
        partition_key_type: 'TEXT',
        partition_version: 1,
      }] :
      [
        {
          partition_id: 'account_events-p1_left',
          partition_key_start: null,
          partition_key_end: 'm',
          partition_key_type: 'TEXT',
          partition_version: 2,
        },
        {
          partition_id: 'account_events-p1_right',
          partition_key_start: 'm',
          partition_key_end: null,
          partition_key_type: 'TEXT',
          partition_version: 2,
        },
      ]),
    refreshTableRoutingMetadataFromAuthority: async () => {
      refreshCount += 1;
      version = 2;
      return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND};
    },
  };
  const replanRes = await executeAutocommitWriteWithEpochReplan(engine, {
    tableName: 'account_events',
    sessionId: 'sess-f5',
    runOnce: async () => {
      attempts += 1;
      return attempts === 1 ? planResult : {success: true, changes: 1};
    },
  });
  assert.equal(replanRes.success, true);
  assert.equal(refreshCount, 1);
  assert.equal(attempts, 2);
  assert.equal(PARTITION_COMMITTED_STATEMENT_RECORD_STATE.SETTLED, 'settled');
});

test('F6/F7: real createTimeoutBudget enforces shared deadline, cancellation & ABSENT stop replan, and null options/expectedTransactionId/durableCommitWitness are safe', async () => {
  let fakeNow = 10_000;
  let refreshCount = 0;
  let runCount = 0;
  const seenTimeouts = [];
  const engine = {
    transactionCoordinator: {getTransaction: () => null},
    nowFn: () => fakeNow,
    getTableInfo: () => ({active_partition_version: 1, partition_transition_state: null}),
    resolveWriteFencePartitionVersion: (info) => info.active_partition_version,
    getTablePartitions: () => [{partition_id: 'p1'}],
    refreshTableRoutingMetadataFromAuthority: async () => {
      refreshCount += 1;
      return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND};
    },
  };

  // F6a: Real createTimeoutBudget (no .remainingMs() method!) expires -> stops replan immediately.
  const expiredBudget = createTimeoutBudget({
    configuredBudgetMs: 100,
    startedAtMs: 9_800,
    now: () => fakeNow,
  });
  const expiredRes = await executeAutocommitWriteWithEpochReplan(engine, {
    tableName: 'account_events',
    sessionId: 'sess-budget',
    queryOptions: {timeoutBudget: expiredBudget},
    runOnce: async () => {
      runCount += 1;
      return {success: false, errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH};
    },
  });
  assert.equal(expiredRes.success, false);
  assert.equal(runCount, 1);
  assert.equal(refreshCount, 0);

  // F6b: Shared timeoutMs is clamped across attempts, never amplified 8x.
  let version = 1;
  const sharedEngine = {
    ...engine,
    getTableInfo: () => ({active_partition_version: version, partition_transition_state: null}),
    refreshTableRoutingMetadataFromAuthority: async () => {
      version = 2;
      return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND};
    },
  };
  await executeAutocommitWriteWithEpochReplan(sharedEngine, {
    tableName: 'account_events',
    sessionId: 'sess-shared-timeout',
    queryOptions: {timeoutMs: 500},
    runOnce: async (attemptOpts) => {
      seenTimeouts.push(attemptOpts.timeoutMs);
      if (version === 1) {
        fakeNow += 120;
        return {success: false, errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH};
      }
      return {success: true};
    },
  });
  assert.deepEqual(seenTimeouts, [500, 380]);

  // F7a: null queryOptions does not throw; expectedTransactionId never replans.
  const nullOptRes = await executeAutocommitWriteWithEpochReplan(sharedEngine, {
    tableName: 'account_events',
    sessionId: 'sess-null-opts',
    queryOptions: null,
    runOnce: async () => ({success: true}),
  });
  assert.equal(nullOptRes.success, true);

  let expectedTxRuns = 0;
  const expectedTxRes = await executeAutocommitWriteWithEpochReplan(engine, {
    tableName: 'account_events',
    sessionId: 'sess-expected-tx',
    queryOptions: {expectedTransactionId: 'tx-explicit-99'},
    runOnce: async () => {
      expectedTxRuns += 1;
      return {success: false, errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH};
    },
  });
  assert.equal(expectedTxRes.success, false);
  assert.equal(expectedTxRuns, 1);

  // F7b: participantResults with durableCommitWitness blocks replan.
  let witnessRuns = 0;
  const witnessRes = await executeAutocommitWriteWithEpochReplan(engine, {
    tableName: 'account_events',
    sessionId: 'sess-witness',
    runOnce: async () => {
      witnessRuns += 1;
      return {
        success: false,
        errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
        participantResults: [{partitionId: 'p1', success: true, durableCommitWitness: {index: 7}}],
      };
    },
  });
  assert.equal(witnessRes.success, false);
  assert.equal(witnessRuns, 1);

  // F7c: ABSENT refresh outcome stops replan immediately.
  let absentRuns = 0;
  const absentEngine = {
    ...engine,
    refreshTableRoutingMetadataFromAuthority: async () => ({
      outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.ABSENT,
    }),
  };
  const absentRes = await executeAutocommitWriteWithEpochReplan(absentEngine, {
    tableName: 'dropped_table',
    sessionId: 'sess-absent',
    runOnce: async () => {
      absentRuns += 1;
      return {success: false, errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH};
    },
  });
  assert.equal(absentRes.success, false);
  assert.equal(absentRuns, 1);
});

test('executeAutocommitWriteWithEpochReplan NEVER replans OUTCOME_UNKNOWN, post-commit failures, or explicit transactions', async () => {
  let refreshCalls = 0;
  const baseEngine = {
    transactionCoordinator: {getTransaction: () => null},
    nowFn: () => 1000,
    getTableInfo: () => ({active_partition_version: 1}),
    resolveWriteFencePartitionVersion: (info) => info.active_partition_version,
    getTablePartitions: () => [{partition_id: 'p1'}],
    refreshTableRoutingMetadataFromAuthority: async () => {
      refreshCalls += 1;
      return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND};
    },
  };

  let runs = 0;
  const unknownRes = await executeAutocommitWriteWithEpochReplan(baseEngine, {
    tableName: 'account_events',
    sessionId: 'sess-unknown',
    runOnce: async () => {
      runs += 1;
      return {
        success: false,
        participantFailures: [
          {partitionId: 'p1', failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.OUTCOME_UNKNOWN},
          {partitionId: 'p2', errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH},
        ],
      };
    },
  });
  assert.equal(unknownRes.success, false);
  assert.equal(runs, 1);
  assert.equal(refreshCalls, 0);

  runs = 0;
  const postCommitRes = await executeAutocommitWriteWithEpochReplan(baseEngine, {
    tableName: 'account_events',
    sessionId: 'sess-post-commit',
    runOnce: async () => {
      runs += 1;
      return {
        success: false,
        errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH,
        [COMMIT_POINT_REACHED_FIELD]: true,
      };
    },
  });
  assert.equal(postCommitRes.success, false);
  assert.equal(runs, 1);
  assert.equal(refreshCalls, 0);

  const explicitEngine = {
    ...baseEngine,
    transactionCoordinator: {getTransaction: () => ({transactionId: 'tx-explicit-1'})},
  };
  runs = 0;
  const explicitRes = await executeAutocommitWriteWithEpochReplan(explicitEngine, {
    tableName: 'account_events',
    sessionId: 'sess-explicit',
    runOnce: async () => {
      runs += 1;
      return {success: false, errorCode: QUERY_ERROR_CODE.STALE_PARTITION_EPOCH};
    },
  });
  assert.equal(explicitRes.success, false);
  assert.equal(runs, 1);
  assert.equal(refreshCalls, 0);

  // Thrown TOPOLOGY_TRANSITION_ACTIVE replans when table version advances.
  let version = 1;
  const topoEngine = {
    ...baseEngine,
    getTableInfo: () => ({active_partition_version: version}),
    refreshTableRoutingMetadataFromAuthority: async () => {
      version = 2;
      return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND};
    },
  };
  let topoRuns = 0;
  const topoRes = await executeAutocommitWriteWithEpochReplan(topoEngine, {
    tableName: 'account_events',
    sessionId: 'sess-topo',
    runOnce: async () => {
      topoRuns += 1;
      if (topoRuns === 1) {
        const err = new Error('Topology transition active');
        err.failureCode = PARTICIPANT_TRANSACTION_FAILURE_CODE.TOPOLOGY_TRANSITION_ACTIVE;
        throw err;
      }
      return {success: true};
    },
  });
  assert.equal(topoRes.success, true);
  assert.equal(topoRuns, 2);
});

test('F8: PG-wire maps IDLE STATEMENT_AUTOCOMMIT TRANSACTION_DECISION_IN_DOUBT and commitPointReached:true to 08007', () => {
  const inDoubtOutcome = resolveFailedStatementOutcome({
    stateBefore: PG_TRANSACTION_STATE.IDLE,
    statementType: 'INSERT',
    failure: {
      success: false,
      errorCode: QUERY_ERROR_CODE.TRANSACTION_DECISION_IN_DOUBT,
      error: 'transaction decision is in doubt',
    },
    engineHoldsTransaction: () => false,
  });
  assert.equal(inDoubtOutcome.kind, 'error');
  assert.equal(inDoubtOutcome.sqlState, PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN);
  assert.equal(inDoubtOutcome.outcomeUnknown, true);

  const postCommitOutcome = resolveFailedStatementOutcome({
    stateBefore: PG_TRANSACTION_STATE.IDLE,
    statementType: 'INSERT',
    failure: {
      success: false,
      errorCode: QUERY_ERROR_CODE.DISTRIBUTED_PARTICIPANT_FAILURE,
      [COMMIT_POINT_REACHED_FIELD]: true,
      error: 'commit fanout participant failure',
    },
    engineHoldsTransaction: () => false,
  });
  assert.equal(postCommitOutcome.kind, 'error');
  assert.equal(postCommitOutcome.sqlState, PG_ERROR_CODE.TRANSACTION_RESOLUTION_UNKNOWN);
  assert.equal(postCommitOutcome.outcomeUnknown, true);
});

test('insertBatchedScenarioBRows reconciles 08007 idempotently using composite PK and re-checks presence on single-row 08007 retry', async () => {
  const committed = new Set(['acc-1|ev-1', 'acc-1|ev-2']);
  const observedSelects = [];
  let singleInsertEv3Attempts = 0;
  let duplicateInserts = 0;

  const executeSql = async (sql, params) => {
    if (sql.startsWith('SELECT COUNT(*)')) {
      observedSelects.push({sql, params});
      const key = `${params[0]}|${params[1]}`;
      return {rows: [{row_count: committed.has(key) ? 1 : 0}]};
    }
    if (params.length > 9) {
      const err = new Error('the transaction\'s outcome is unknown; some changes may have been committed');
      err.code = '08007';
      throw err;
    }
    const key = `${params[1]}|${params[0]}`;
    if (committed.has(key)) {
      duplicateInserts += 1;
      const dupErr = new Error('duplicate key value violates unique constraint');
      dupErr.code = '23505';
      throw dupErr;
    }
    committed.add(key);
    if (params[0] === 'ev-3' && singleInsertEv3Attempts === 0) {
      singleInsertEv3Attempts += 1;
      const err = new Error('the transaction\'s outcome is unknown; some changes may have been committed');
      err.code = '08007';
      throw err;
    }
    return {rows: []};
  };

  const rows = [
    {eventId: 'ev-1', accountId: 'acc-1', amountCents: 100, riskPoints: 10, flagged: 0, crossEntityAlert: 0, payloadChecksum: 'c1', eventPayload: 'p1', byteSize: 64},
    {eventId: 'ev-2', accountId: 'acc-1', amountCents: 200, riskPoints: 20, flagged: 0, crossEntityAlert: 0, payloadChecksum: 'c2', eventPayload: 'p2', byteSize: 64},
    {eventId: 'ev-3', accountId: 'acc-1', amountCents: 300, riskPoints: 30, flagged: 0, crossEntityAlert: 0, payloadChecksum: 'c3', eventPayload: 'p3', byteSize: 64},
  ];
  const insertSql =
    'INSERT INTO account_events (event_id, account_id, amount_cents, risk_points, flagged, ' +
    'cross_entity_alert, payload_checksum, event_payload, byte_size)';
  await insertBatchedScenarioBRows(
    executeSql,
    (idx) => `$${idx}`,
    insertSql,
    rows,
    (r) => [
      r.eventId, r.accountId, r.amountCents, r.riskPoints, r.flagged,
      r.crossEntityAlert, r.payloadChecksum, r.eventPayload, r.byteSize,
    ],
  );

  assert.equal(duplicateInserts, 0);
  assert.equal(committed.has('acc-1|ev-3'), true);
  assert.equal(singleInsertEv3Attempts, 1);
  assert.ok(observedSelects.every((q) => q.sql.includes('WHERE account_id = $1 AND event_id = $2')));
  assert.equal(observedSelects.length, 4);
});
