import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {test} from 'node:test';

import {getSchemaByTableName} from '../../src/bootstrap/system-table-schemas-constants.js';
import {generateCreateTableSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {LogsOwner} from '../../src/control-plane/owners/logs-owner.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {LogsTableService} from '../../src/logging/logs-table-service.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {PartitionResolver} from '../../src/query/partition-resolver.js';
import {createSqlRequest} from '../../src/query/sql-request.js';
import {AST_TEMPLATE_KEY_SYMBOL} from '../../src/query/sql-parse-cache.js';
import {
  PARTICIPANT_TRANSACTION_FAILURE_CODE,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {PGWIRE_AUTH_ACTION} from '../../src/runtime/pgwire-auth-constants.js';
import {PGWIRE_AUTH_MODE} from '../../src/runtime/pgwire-descriptor.js';
import {PostgresWireRuntimeModule} from '../../src/runtime/pgwire-runtime-module.js';
import {ServiceDispatcher} from '../../src/service/service-dispatcher.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {
  createTransactionPersistenceGateway,
} from '../test-helpers/transaction-persistence-gateway.js';
import {answerParticipantTransactionRequest} from '../test-helpers/participant-protocol-double.js';
import {
  INSERT_SQL, applyProposal, beginMessage, clearFixtureSingletons,
  commitMessage, identityOf, isDecisionCommand, isPrepareCommand,
  onFixtureLeader, prepareMessage, queryMessage, resetFixtureSingletons, send,
} from '../test-helpers/participant-transaction-fixture.js';
import {createCommittedServeEligibilityOwner} from '../control-plane/serve-eligibility-test-support.js';
import {createMockSystemCache} from './sql-query-engine-test-support.js';

const QUIET_LOGGER = Object.freeze({debug() {}, info() {}, warn() {}, error() {}});
function buildPrepareEvidence(partitionId) {
  return {preparedDigest: `digest-${partitionId}`.padEnd(64, '0'), prepareIndex: 1, prepareTerm: 1};
}
test('Review Witness 1: structural plan cache isolates cached templates from caller mutation of returned diagnostics and plan metadata across multi-partition parameter routing', async (t) => {
  const cache = createMockSystemCache(
    [{
      table_id: 'warehouse', table_name: 'warehouse', primaryKey: 'id',
      partition_key_type: 'INTEGER', active_partition_version: 1,
      schema_json: JSON.stringify({
        tableName: 'warehouse', primaryKey: 'id',
        columns: [{name: 'id', type: 'INTEGER', primaryKey: true}, {name: 'ytd_cents', type: 'INTEGER'}],
      }),
    }],
    [
      {partition_id: 'warehouse-p1', table_id: 'warehouse', table_name: 'warehouse',
        partition_version: 1, partition_key_start: null, partition_key_end: '50', status: 'active'},
      {partition_id: 'warehouse-p2', table_id: 'warehouse', table_name: 'warehouse',
        partition_version: 1, partition_key_start: '50', partition_key_end: null, status: 'active'},
    ],
  );
  const resolver = new PartitionResolver(cache, QUIET_LOGGER);
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: cache, partitionResolver: resolver, logger: QUIET_LOGGER,
    autoStartDistributedTransactionRecovery: false,
  });
  t.after(() => engine.shutdown());
  const routedPartitions = [];
  engine.queryExecutor.executeSelect = async (_ast, partitionIds, params) => {
    routedPartitions.push({partitionIds: [...partitionIds], params: [...params]});
    const id = Number(params[0]);
    return {success: true, rows: [{id, ytd_cents: id * 100}]};
  };
  const sql = 'SELECT id, ytd_cents FROM warehouse WHERE id = $1 LIMIT 5';
  const firstResult = await engine.executeQuery(sql, [10], {
    dialect: 'postgresql', sessionId: 'plan-isolation-sess',
  });
  assert.equal(firstResult.success, true);
  assert.deepEqual(firstResult.rows, [{id: 10, ytd_cents: 1000}]);
  assert.deepEqual(firstResult.distributedDiagnostics?.tablePlans?.[0]?.partitions, ['warehouse-p1']);
  firstResult.distributedDiagnostics.tableGraph[0].tableName = 'corrupted_table';
  firstResult.distributedDiagnostics.tableGraph.length = 0;
  firstResult.distributedDiagnostics.tablePlans[0].projectedColumns.push('corrupted_col');
  firstResult.distributedDiagnostics.tablePlans[0].projectedColumns.length = 0;
  if (firstResult.distributedDiagnostics.tablePlans[0].localPredicate) {
    firstResult.distributedDiagnostics.tablePlans[0].localPredicate.operator = '!=';
    if (firstResult.distributedDiagnostics.tablePlans[0].localPredicate.right) {
      firstResult.distributedDiagnostics.tablePlans[0].localPredicate.right.index = 99;
    }
  }
  if (firstResult.distributedPlan?.mergePlan) firstResult.distributedPlan.mergePlan.limit = 0;
  const secondResult = await engine.executeQuery(sql, [10], {
    dialect: 'postgresql', sessionId: 'plan-isolation-sess',
  });
  assert.equal(secondResult.success, true);
  assert.deepEqual(secondResult.rows, [{id: 10, ytd_cents: 1000}]);
  assert.equal(secondResult.distributedDiagnostics.tableGraph.length, 1);
  assert.equal(secondResult.distributedDiagnostics.tableGraph[0].tableName, 'warehouse');
  assert.deepEqual(
    secondResult.distributedDiagnostics.tablePlans[0].projectedColumns,
    ['id', 'ytd_cents'],
  );
  assert.deepEqual(
    secondResult.distributedDiagnostics.tablePlans[0].partitions,
    ['warehouse-p1'],
  );

  // Third execution with a parameter routing to the second partition ($1 = 75 -> warehouse-p2):
  const thirdResult = await engine.executeQuery(sql, [75], {
    dialect: 'postgresql',
    sessionId: 'plan-isolation-sess',
  });
  assert.equal(thirdResult.success, true);
  assert.deepEqual(thirdResult.rows, [{id: 75, ytd_cents: 7500}]);
  assert.deepEqual(
    thirdResult.distributedDiagnostics.tablePlans[0].partitions,
    ['warehouse-p2'],
  );
  assert.deepEqual(
    routedPartitions.map((entry) => entry.partitionIds),
    [['warehouse-p1'], ['warehouse-p1'], ['warehouse-p2']],
  );
});

test('Review Witness 2: write-operation batching flushes intermediate UPSERT_BATCH at MAX_BUFFERED_WRITE_OPERATION_ROWS = 32 and flushes remaining rows at manifest freeze', async (t) => {
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger: QUIET_LOGGER,
    controlPlaneSystemTableGateway: gateway,
    autoStartDistributedTransactionRecovery: false,
  });
  t.after(() => engine.shutdown());
  const coordinator = engine.transactionCoordinator;
  coordinator.beginParticipant = async () => {};
  coordinator.prepareParticipant = async (_s, pid) => buildPrepareEvidence(pid);
  coordinator.commitParticipant = async () => {};

  const begun = await coordinator.begin('batch-threshold-session');
  assert.equal(begun.success, true);

  for (let i = 1; i <= 35; i += 1) {
    const res = await coordinator.executeWriteStatement(
      'batch-threshold-session',
      {operationId: `batch-op-${i}`, sql: 'UPDATE stock SET quantity = quantity - 1 WHERE item_id = ?', partitionIds: ['stock-p1']},
      async () => ({success: true, affectedRows: 1}),
    );
    assert.equal(res.success, true);
  }
  const midWriteBatches = gateway.mutations.filter(
    (m) => m.tableName === 'sql_write_operations' && m.operation === 'upsert_batch',
  );
  assert.equal(midWriteBatches.length, 1, 'reaching 32 buffered write operations must flush one intermediate upsert_batch');
  assert.equal(midWriteBatches[0].rows.length, 32);

  const committed = await coordinator.commit('batch-threshold-session');
  assert.equal(committed.success, true);
  const allWriteBatches = gateway.mutations.filter(
    (m) => m.tableName === 'sql_write_operations' && m.operation === 'upsert_batch',
  );
  assert.equal(allWriteBatches.length, 2);
  assert.equal(allWriteBatches[0].rows.length, 32);
  assert.equal(allWriteBatches[1].rows.length, 3);
  assert.equal(gateway.rows('sql_write_operations').length, 35);
});

test('Review Witness 3: production-default shorter conflict wait (600 ms with staged writes) expires boundedly, rolls back cleanly, and lets subsequent transactions progress', async () => {
  resetFixtureSingletons();
  try {
    await onFixtureLeader(async (leader, proposed) => {
      leader.concurrencyGranularity = 'row-key';
      leader.cdcIntegrationService = {};
      delete leader.conflictSettleWaitMs;

      const txHolder = identityOf('1'.repeat(32), {sessionId: 'holder-sess'});
      const txContender = identityOf('2'.repeat(32), {sessionId: 'contender-sess'});
      assert.equal((await send(leader, beginMessage(txHolder))).success, true);
      assert.equal((await send(leader, beginMessage(txContender))).success, true);
      assert.equal((await send(leader, queryMessage(txHolder, INSERT_SQL, ['shared-k', 'v-holder']))).success, true);
      assert.equal((await send(leader, queryMessage(txContender, INSERT_SQL, ['own-k', 'v-own']))).success, true);

      const t0 = performance.now();
      const conflictReply = await send(leader, queryMessage(txContender, INSERT_SQL, ['shared-k', 'v-contend']));
      const elapsedMs = performance.now() - t0;

      assert.equal(conflictReply.success, false);
      assert.equal(conflictReply.failureCode, PARTICIPANT_TRANSACTION_FAILURE_CODE.ALREADY_ACTIVE);
      assert.equal(elapsedMs >= 500 && elapsedMs < 1800, true, `expected ~600 ms wait, observed ${Math.round(elapsedMs)} ms`);

      const rbContender = await send(leader, {...beginMessage(txContender), operation: 'ROLLBACK'});
      assert.equal(rbContender.success, true);

      const prepHolderP = send(leader, prepareMessage(txHolder));
      await applyProposal(leader, proposed,
        (entry) => entry.transactionId === txHolder.transactionId && isPrepareCommand(entry));
      const prepHolder = await prepHolderP;
      assert.equal(prepHolder.success, true);

      const commitHolderP = send(leader, commitMessage(txHolder, prepHolder.preparedDigest));
      await applyProposal(leader, proposed,
        (entry) => entry.transactionId === txHolder.transactionId && isDecisionCommand(entry));
      assert.equal((await commitHolderP).success, true);

      const txRetry = identityOf('3'.repeat(32), {sessionId: 'contender-sess'});
      assert.equal((await send(leader, beginMessage(txRetry))).success, true);
      assert.equal(
        (await send(leader, queryMessage(txRetry, INSERT_SQL, ['own-k', 'v-retry']))).success, true);
      const prepRetryP = send(leader, prepareMessage(txRetry));
      await applyProposal(leader, proposed,
        (entry) => entry.transactionId === txRetry.transactionId && isPrepareCommand(entry));
      const prepRetry = await prepRetryP;
      assert.equal(prepRetry.success, true);
      const commitRetryP = send(leader, commitMessage(txRetry, prepRetry.preparedDigest));
      await applyProposal(leader, proposed,
        (entry) => entry.transactionId === txRetry.transactionId && isDecisionCommand(entry));
      assert.equal((await commitRetryP).success, true);
    });
  } finally {
    clearFixtureSingletons();
  }
});

test('Review Witness 4: BEGIN retries CUTOVER_PAUSED deferral and same-connection ROLLBACK recovers after transient sql_transactions freeze failure', async (t) => {
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger: QUIET_LOGGER,
    controlPlaneSystemTableGateway: gateway,
    autoStartDistributedTransactionRecovery: false,
  });
  t.after(() => engine.shutdown());
  const coordinator = engine.transactionCoordinator;
  coordinator.participantRetryBaseDelayMs = 5;
  coordinator.participantRetryMaxDelayMs = 20;

  // 1. Cutover-paused BEGIN (deferRetry: true) is retried during enlistment:
  let itemBeginAttempts = 0;
  const rolledBackParticipants = [];
  coordinator.beginParticipant = async (_s, partitionId, identity) => {
    if (partitionId === 'item-p1') {
      itemBeginAttempts += 1;
      if (itemBeginAttempts === 1) {
        const cutoverErr = new Error('Participant transaction cutover is paused');
        cutoverErr.failureCode = PARTICIPANT_TRANSACTION_FAILURE_CODE.CUTOVER_PAUSED;
        cutoverErr.deferRetry = true;
        throw cutoverErr;
      }
    }
    return {success: true, transactionId: identity.transactionId};
  };
  coordinator.prepareParticipant = async (_s, pid) => buildPrepareEvidence(pid);
  coordinator.commitParticipant = async () => ({success: true});
  coordinator.rollbackParticipant = async (_s, partitionId, request) => {
    rolledBackParticipants.push({
      partitionId,
      transactionId: request.transactionId,
      participantId: request.participantId,
    });
    return {success: true, state: 'ROLLED_BACK', outcome: 'NOT_COMMITTED'};
  };

  const sessionId = 'pgwire-worker-conn-1';
  const tx1 = await coordinator.begin(sessionId);
  assert.equal(tx1.success, true);

  const readRes = await coordinator.executeReadStatement(
    sessionId,
    tx1.transactionId,
    async ({enlist}) => enlist(['item-p1']),
  );
  assert.equal(readRes.success, true);
  assert.equal(
    itemBeginAttempts,
    2,
    'read-only BEGIN must retry transient CUTOVER_PAUSED deferral',
  );

  const writeRes = await coordinator.executeWriteStatement(
    sessionId,
    {
      operationId: 'w-stock-1',
      sql: 'UPDATE stock SET quantity = quantity - 1 WHERE id = 1',
      partitionIds: ['stock-p1'],
    },
    async () => ({success: true, affectedRows: 1}),
  );
  assert.equal(writeRes.success, true);

  // 2. Simulate transient sql_transactions freeze failure during ROLLBACK (e.g. sql_transactions-p1 in cutover):
  let failFreezeOnce = true;
  const origPersistSet = coordinator.persistTransactionParticipantSet.bind(coordinator);
  coordinator.persistTransactionParticipantSet = async (record, previousText) => {
    if (failFreezeOnce && record.participantSetState === 'FROZEN') {
      failFreezeOnce = false;
      throw new Error('Control-plane mutation timed out after 30000ms (table=sql_transactions)');
    }
    return origPersistSet(record, previousText);
  };

  await assert.rejects(
    coordinator.rollback(sessionId),
    /timed out after 30000ms/u,
  );
  assert.equal(
    coordinator.recoveredTransactionIds.has(tx1.transactionId),
    true,
    'failed freeze enrolls transactionId in authoritative recovery',
  );

  // 3. While sql_transactions authoritative read is unavailable, same-connection ROLLBACK fails closed (in doubt):
  const origReadAuth = gateway.readAuthoritativeRows.bind(gateway);
  gateway.readAuthoritativeRows = async () => ({success: false, error: 'cutover paused'});
  const heldRollback = await coordinator.rollback(sessionId);
  assert.equal(heldRollback.success, false);
  assert.equal(heldRollback.errorCode, 'TRANSACTION_DECISION_IN_DOUBT');
  assert.equal(
    rolledBackParticipants.length,
    0,
    'no participant ROLLBACK before authoritative read succeeds',
  );

  // 4. Once sql_transactions-p1 cutover completes, retrying ROLLBACK on the same connection
  // validates authority, freezes, records ROLLBACK, rolls back stock-p1 with exact identity, and releases the session:
  gateway.readAuthoritativeRows = origReadAuth;
  const recoveredRollback = await coordinator.rollback(sessionId);
  assert.equal(recoveredRollback.success, true);
  assert.equal(recoveredRollback.transactionId, tx1.transactionId);
  assert.equal(
    rolledBackParticipants.some(
      (p) =>
        p.partitionId === 'stock-p1' &&
        p.transactionId === tx1.transactionId &&
        p.participantId === `${tx1.transactionId}:stock-p1`,
    ),
    true,
    'participant ROLLBACK preserves exact transaction and participant identities',
  );
  assert.equal(coordinator.hasActiveTransaction(sessionId), false);

  // 5. Useful work (BEGIN -> Write -> COMMIT) immediately succeeds on the same session/connection:
  const tx2 = await coordinator.begin(sessionId);
  assert.equal(tx2.success, true);
  assert.notEqual(tx2.transactionId, tx1.transactionId);
  const write2 = await coordinator.executeWriteStatement(
    sessionId,
    {
      operationId: 'w-stock-2',
      sql: 'UPDATE stock SET quantity = quantity - 1 WHERE id = 2',
      partitionIds: ['stock-p1'],
    },
    async () => ({success: true, affectedRows: 1}),
  );
  assert.equal(write2.success, true);
  const commit2 = await coordinator.commit(sessionId);
  assert.equal(commit2.success, true);
  assert.equal(commit2.transactionId, tx2.transactionId);
});

function createDeferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return {promise, resolve};
}

test('Review Witness 5 (3B): non-decision-bearing sql_write_operations flushes do not block subsequent interactive writes or MANIFEST_FREEZE/PREPARE/DECISION/COMMIT_FANOUT, and drain boundedly at terminal SETTLEMENT and shutdown', async (t) => {
  const holdWriteOps = createDeferred();
  const writeOpBatchStarted = createDeferred();
  let heldBatchCount = 0;
  const gateway = createTransactionPersistenceGateway({
    beforeMutation: async (mutation) => {
      if (mutation.tableName === 'sql_write_operations') {
        heldBatchCount += 1;
        writeOpBatchStarted.resolve();
        await holdWriteOps.promise;
      }
    },
  });
  t.after(() => gateway.db.close());

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger: QUIET_LOGGER,
    controlPlaneSystemTableGateway: gateway,
    autoStartDistributedTransactionRecovery: false,
  });
  t.after(() => engine.shutdown());
  const coordinator = engine.transactionCoordinator;

  const events = [];
  const commitFanoutDone = createDeferred();
  coordinator.beginParticipant = async (_s, pid) => {
    events.push(`begin:${pid}`);
  };
  coordinator.prepareParticipant = async (_s, pid) => {
    events.push(`prepare:${pid}`);
    return buildPrepareEvidence(pid);
  };
  coordinator.commitParticipant = async (_s, pid) => {
    events.push(`commit:${pid}`);
    commitFanoutDone.resolve();
  };

  const sessionId = 'non-blocking-bookkeeping-sess';
  const begun = await coordinator.begin(sessionId);
  assert.equal(begun.success, true);

  // Execute 35 writes: statement 32 triggers a 32-row UPSERT_BATCH on sql_write_operations
  // which is held by holdWriteOps.promise. Statements 33..35 must complete without waiting
  // on holdWriteOps because in-flight batches (1) < MAX_IN_FLIGHT_TX_WRITE_OPERATION_BATCHES (4).
  for (let i = 1; i <= 35; i += 1) {
    const res = await coordinator.executeWriteStatement(
      sessionId,
      {
        operationId: `nb-op-${i}`,
        sql: 'UPDATE stock SET quantity = quantity - 1 WHERE item_id = ?',
        partitionIds: ['stock-p1'],
      },
      async () => ({success: true, affectedRows: 1}),
    );
    assert.equal(res.success, true);
  }
  await writeOpBatchStarted.promise;
  assert.equal(heldBatchCount, 1, 'first 32-row batch is in flight while statements 33..35 completed');
  assert.equal(coordinator.inFlightWriteOperationPersists.size, 1);

  // Start COMMIT while holdWriteOps is still held:
  // freezeParticipantSet flushes the remaining 3 rows (second batch) and MANIFEST_FREEZE,
  // PREPARE_FANOUT, DECISION, and COMMIT_FANOUT all proceed without waiting for sql_write_operations!
  let commitSettled = false;
  const commitPromise = coordinator.commit(sessionId).then((res) => {
    commitSettled = true;
    return res;
  });

  await commitFanoutDone.promise;
  assert.equal(heldBatchCount, 2, 'second 3-row batch was flushed at freeze');
  assert.deepEqual(events, ['begin:stock-p1', 'prepare:stock-p1', 'commit:stock-p1'],
    'MANIFEST_FREEZE, PREPARE_FANOUT, DECISION, and COMMIT_FANOUT all completed while sql_write_operations was still in flight');
  assert.equal(commitSettled, false,
    'terminal COMMIT settlement waits for in-flight sql_write_operations batches before resolving');

  holdWriteOps.resolve();
  const committed = await commitPromise;
  assert.equal(committed.success, true);
  assert.equal(commitSettled, true);
  assert.equal(coordinator.inFlightWriteOperationPersists.size, 0,
    'all in-flight bookkeeping promises are drained and removed on completion');
  assert.equal(gateway.rows('sql_write_operations').length, 35);

  // Failed interactive write statement in an active transaction buffers its FAILED outcome
  // without synchronously blocking the statement return on sql_write_operations Raft
  // persistence, and flushes/drains it at rollback():
  coordinator.rollbackParticipant = async () => ({
    success: true,
    state: 'ROLLED_BACK',
    outcome: 'NOT_COMMITTED',
  });
  const failedSessionId = 'non-blocking-failed-write-sess';
  const begunFailedTx = await coordinator.begin(failedSessionId);
  assert.equal(begunFailedTx.success, true);

  const succeededBeforeConflict = await coordinator.executeWriteStatement(
    failedSessionId,
    {
      operationId: 'nb-fail-op-1',
      sql: 'UPDATE stock SET quantity = quantity - 1 WHERE item_id = 1',
      partitionIds: ['stock-p1'],
    },
    async () => ({success: true, affectedRows: 1}),
  );
  assert.equal(succeededBeforeConflict.success, true);

  const failedConflictWrite = await coordinator.executeWriteStatement(
    failedSessionId,
    {
      operationId: 'nb-fail-op-2',
      sql: 'UPDATE stock SET quantity = quantity - 1 WHERE item_id = 2',
      partitionIds: ['stock-p1'],
    },
    async () => ({
      success: false,
      error: 'Participant transaction already active on conflicting row key',
      errorCode: 'TRANSACTION_CONFLICT',
    }),
  );
  assert.equal(failedConflictWrite.success, false);
  assert.equal(
    gateway.rows('sql_write_operations').length,
    35,
    'failed interactive write statement must buffer its FAILED outcome without synchronous sql_write_operations persistence',
  );
  const activeTx = coordinator.transactionsBySession.get(failedSessionId);
  assert.equal(activeTx.pendingWriteOperationRecords.length, 2);
  assert.equal(activeTx.pendingWriteOperationRecords[1].status, 'FAILED');

  const rolledBack = await coordinator.rollback(failedSessionId);
  assert.equal(rolledBack.success, true);
  assert.equal(gateway.rows('sql_write_operations').length, 37);
  const persistedFailedRow = gateway.rows('sql_write_operations').find(
    (row) => row.operation_id === 'nb-fail-op-2',
  );
  assert.equal(persistedFailedRow?.status, 'FAILED');
});

test('Review Witness 6 (3C): SqlParseCache shares cloneAstValue with _paramMapping and template isolation, and PG SELECT column descriptors are memoized with exact catalog schema validation and DDL invalidation', async (t) => {
  const tableRows = [{
    table_id: 'warehouse', table_name: 'warehouse', primaryKey: 'id',
    partition_key_type: 'INTEGER', active_partition_version: 1,
    schema: JSON.stringify({
      tableName: 'warehouse', primaryKey: 'id',
      columns: [
        {name: 'id', type: 'INTEGER', primaryKey: true},
        {name: 'ytd_cents', type: 'INTEGER'},
      ],
    }),
  }];
  const partitionRows = [{
    partition_id: 'warehouse-p1', table_id: 'warehouse', table_name: 'warehouse',
    partition_version: 1, partition_key_start: null, partition_key_end: null, status: 'active',
  }];
  const cache = createMockSystemCache(tableRows, partitionRows);
  const resolver = new PartitionResolver(cache, QUIET_LOGGER);
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: cache, partitionResolver: resolver, logger: QUIET_LOGGER,
    autoStartDistributedTransactionRecovery: false,
  });
  t.after(() => engine.shutdown());

  const receivedParams = [];
  engine.queryExecutor.executeSelect = async (_ast, _pids, params) => {
    receivedParams.push([...params]);
    return {success: true, rows: [{id: params[1], ytd_cents: params[0]}]};
  };

  // 1. Out-of-order PostgreSQL parameters ($2, $1) test _paramMapping preservation across repeated parseCache clones:
  const sql = 'SELECT id, ytd_cents FROM warehouse WHERE ytd_cents >= $2 AND id = $1';
  const descReq = createSqlRequest({
    statement: sql, parameters: [], tenantId: 'default', sessionId: 'pg-3c-sess',
    executionMode: 'describe', dialect: 'postgresql',
  });
  const described = await engine.executeRequest(descReq);
  assert.equal(described.success, true);
  assert.deepEqual(described.columns.map((c) => [c.name, c.oid]), [['id', 23], ['ytd_cents', 23]]);

  // Verify cached AST retains _paramMapping and AST_TEMPLATE_KEY_SYMBOL:
  const clone1 = engine.parseCache.get(sql, 'postgresql');
  assert.equal(typeof clone1[AST_TEMPLATE_KEY_SYMBOL], 'string');
  assert.deepEqual(clone1._paramMapping, [2, 1]);
  clone1._paramMapping.push(999);
  clone1.where.left.operator = '<';
  const clone2 = engine.parseCache.get(sql, 'postgresql');
  assert.deepEqual(clone2._paramMapping, [2, 1], 'mutating cloned AST does not corrupt cached _paramMapping');
  assert.equal(clone2.where.left.operator, '>=', 'mutating cloned AST does not corrupt cached WHERE subtree');

  // 2. Execute twice via executeRequest(SQL_STATEMENT): attachPgColumnDescriptors reuses the validated descriptor memo:
  const execReq1 = createSqlRequest({
    statement: sql, parameters: [42, 5000], tenantId: 'default', sessionId: 'pg-3c-sess',
    executionMode: 'sql_statement', dialect: 'postgresql',
  });
  const res1 = await engine.executeRequest(execReq1);
  assert.equal(res1.success, true);
  assert.equal(res1.columnDescriptors, described.columns);

  const execReq2 = createSqlRequest({
    statement: sql, parameters: [77, 9000], tenantId: 'default', sessionId: 'pg-3c-sess',
    executionMode: 'sql_statement', dialect: 'postgresql',
  });
  const res2 = await engine.executeRequest(execReq2);
  assert.equal(res2.success, true);
  assert.equal(res2.columnDescriptors, described.columns);
  assert.deepEqual(receivedParams, [[5000, 42], [9000, 77]]);

  // 3. When catalog schema changes (e.g., ytd_cents changed from INTEGER to TEXT), memo invalidates automatically:
  tableRows[0].schema = JSON.stringify({
    tableName: 'warehouse', primaryKey: 'id',
    columns: [{name: 'id', type: 'INTEGER', primaryKey: true}, {name: 'ytd_cents', type: 'TEXT'}],
  });
  const resAfterSchemaChange = await engine.executeRequest(execReq1);
  assert.equal(resAfterSchemaChange.success, true);
  assert.notEqual(resAfterSchemaChange.columnDescriptors, described.columns);
  assert.deepEqual(resAfterSchemaChange.columnDescriptors.map((c) => [c.name, c.oid]), [['id', 23], ['ytd_cents', 25]]);

  // 4. resetPreparedStatements() clears SqlParseCache:
  engine.resetPreparedStatements();
  assert.equal(engine.parseCache.peekReadOnly(sql, 'postgresql'), null);
});

function classifyTransactionMutationPurpose(mutation) {
  if (mutation.tableName === 'sql_transactions' &&
      (mutation.data?.participant_set_state === 'FROZEN' || mutation.data?.decision === 'COMMIT')) {
    return 'correctness';
  }
  if (mutation.tableName === 'sql_transactions' ||
      mutation.tableName === 'sql_transaction_participants') {
    return 'recovery';
  }
  if (mutation.tableName === 'sql_write_operations') {
    return 'bookkeeping';
  }
  return 'observability';
}

test('Review Witness 7: routine wire auth, service dispatch, queries, conflict retries, participant prepare refusals, and distributed transactions emit zero replicated logs-p1 writes and account for every replicated mutation by purpose', async (t) => {
  LogsTableService.resetInstance();
  LoggingService.resetInstance();
  const gateway = createTransactionPersistenceGateway();
  gateway.db.exec(generateCreateTableSQL(getSchemaByTableName('logs')));
  gateway.upsertSystemTableRows = (tableName, rows, options) =>
    gateway.submitMutation({operation: 'upsert_batch', tableName, rows}, options);
  const loggingService = LoggingService.getInstance();
  loggingService.initialize({
    nodeId: 'witness-7-node', level: 'info', persistLevel: 'info', persistMetricsLogs: false,
  });
  const logsOwner = new LogsOwner({controlPlaneSystemTableGateway: gateway});
  const logsTableService = LogsTableService.getInstance({
    logsOwner, batchSize: 1, flushChunkSize: 32,
  });
  logsTableService.initialize({logsOwner});
  await logsTableService.connectToLoggingService();
  await logsTableService.flush({scheduleThroughWorkClass: false});
  gateway.mutations.length = 0;

  const cache = createMockSystemCache(
    [
      {table_id: 'warehouse', table_name: 'warehouse', primaryKey: 'id', partition_key_type: 'INTEGER', active_partition_version: 1},
      {table_id: 'stock', table_name: 'stock', primaryKey: 'id', partition_key_type: 'INTEGER', active_partition_version: 1},
    ],
    [
      {partition_id: 'warehouse-p1', table_id: 'warehouse', table_name: 'warehouse', partition_version: 1, partition_key_start: null, partition_key_end: '50', status: 'active'},
      {partition_id: 'warehouse-p2', table_id: 'warehouse', table_name: 'warehouse', partition_version: 1, partition_key_start: '50', partition_key_end: null, status: 'active'},
      {partition_id: 'stock-p1', table_id: 'stock', table_name: 'stock', partition_version: 1, partition_key_start: null, partition_key_end: null, status: 'active'},
    ],
  );
  let failNextPrepare = false;
  let prepareAttempts = 0;
  const router = {
    async deliver(address, message) {
      const partitionId = address.split('/')[2];
      if (message.type === 'TRANSACTION') {
        if (message.operation === 'PREPARE') {
          prepareAttempts += 1;
          if (failNextPrepare && partitionId === 'warehouse-p2') {
            failNextPrepare = false;
            return buildDeliveryEnvelope({acknowledged: true}, {
              success: false, operation: 'PREPARE', partitionId,
              transactionId: message.transactionId, participantId: message.participantId,
              failureCode: PARTICIPANT_TRANSACTION_FAILURE_CODE.PREPARE_REFUSED,
              refusalCause: 'conflict', state: 'REFUSED', outcome: 'NOT_COMMITTED',
            });
          }
        }
        return buildDeliveryEnvelope(
          {acknowledged: true}, answerParticipantTransactionRequest(message, partitionId));
      }
      return buildDeliveryEnvelope({acknowledged: true}, {
        success: true, rows: [{id: 1, ytd_cents: 100}], changes: 1, affectedRows: 1,
      });
    },
  };
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: cache,
    partitionResolver: new PartitionResolver(cache, loggingService.forSubsystem('query')),
    messageRouter: router, controlPlaneSystemTableGateway: gateway,
    logger: loggingService.forSubsystem('query'), autoStartDistributedTransactionRecovery: false,
  });
  t.after(async () => {
    await engine.shutdown();
    LogsTableService.resetInstance();
    LoggingService.resetInstance();
    gateway.db.close();
  });

  // 1. Wire auth & per-query Parse/Execute authorization with explicit subsystem logger:
  const pgMod = new PostgresWireRuntimeModule({
    logger: loggingService.forSubsystem('postgres-wire-adapter'),
  });
  const authHandler = pgMod._authHandlerFactory({authMode: PGWIRE_AUTH_MODE.PASSWORD}, {
    pgwireCredentialVerifier: async () => ({
      authenticated: true, tenantId: 't1', principal: 'oltp-user', roles: ['application'],
    }),
  });
  const authn = await authHandler.authenticate({
    user: 'oltp-user', database: 't1', password: 'secret',
  });
  assert.equal(authn.authenticated, true);
  assert.equal(
    authHandler.authorizeQuery(authn.context, PGWIRE_AUTH_ACTION.EXECUTE_QUERY).authorized, true);
  assert.equal(
    authHandler.authorizeQuery(authn.context, PGWIRE_AUTH_ACTION.EXECUTE_QUERY).authorized, true);

  // 2. Routine ServiceDispatcher.dispatch:
  const dispatcher = new ServiceDispatcher({
    messageRouter: {
      deliver: async () => buildDeliveryEnvelope({acknowledged: true}, {processed: true}),
    },
    leaderResolver: async () => ({
      targetAddress: 'node-1/partition/warehouse-p1-r1', targetNodeId: 'node-1',
    }),
    authenticate: async () => ({principal: 'oltp-user', tenantId: 't1'}),
    authorize: async () => ({allowed: true}),
    logger: loggingService.forSubsystem('service-dispatcher'),
  });
  const dispatched = await dispatcher.dispatch({
    messageId: 'm-1', serviceId: 'svc-1', operation: 'query', payload: {sql: 'SELECT 1'},
  });
  assert.equal(dispatched.answer.processed, true);

  // 3. Read query + single-partition autocommit write + statement conflict retry:
  engine.transactionCoordinator.participantRetryBaseDelayMs = 1;
  engine.transactionCoordinator.participantRetryMaxDelayMs = 2;
  assert.equal((await engine.executeQuery(
    'SELECT id FROM warehouse WHERE id = $1', [1],
    {dialect: 'postgresql', sessionId: 'w7-read-sess'})).success, true);
  assert.equal((await engine.executeQuery(
    'UPDATE warehouse SET ytd_cents = $1 WHERE id = $2', [200, 1],
    {dialect: 'postgresql', sessionId: 'w7-write-sess'})).success, true);
  const preparesBeforeRetry = prepareAttempts;
  failNextPrepare = true;
  assert.equal((await engine.executeQuery(
    'UPDATE warehouse SET ytd_cents = $1', [300],
    {dialect: 'postgresql', sessionId: 'w7-retry-sess'})).success, true);
  assert.equal(
    prepareAttempts - preparesBeforeRetry >= 3, true,
    'conflicted statement autocommit retried and succeeded');
  await logsTableService.flush({scheduleThroughWorkClass: false});
  assert.equal(gateway.mutations.filter((m) => m.tableName === 'logs').length, 0,
    'wire auth, service dispatch, read, autocommit write, and conflict retry emit zero logs');

  // 4. Participant PREPARE conflict refusal on Raft apply path (ROW_REFUSED):
  await onFixtureLeader(async (leader, proposed) => {
    await logsTableService.flush({scheduleThroughWorkClass: false});
    gateway.mutations.length = 0;
    leader.logger = loggingService.forSubsystem('partition');
    const txB = identityOf('b'.repeat(32), {sessionId: 'p-sess-b'});
    assert.equal((await send(leader, beginMessage(txB))).success, true);
    assert.equal((await send(leader, queryMessage(txB, INSERT_SQL, ['k-2', 'v-b']))).success, true);
    const prepBP = send(leader, prepareMessage(txB));
    proposed.at(-1).preparedDigest = '0'.repeat(64);
    await applyProposal(leader, proposed,
      (e) => e.transactionId === txB.transactionId && isPrepareCommand(e));
    const prepB = await prepBP;
    assert.equal(prepB.success, false);
    assert.equal(prepB.failureCode, PARTICIPANT_TRANSACTION_FAILURE_CODE.PREPARE_REFUSED);
    await logsTableService.flush({scheduleThroughWorkClass: false});
    assert.equal(gateway.mutations.filter((m) => m.tableName === 'logs').length, 0,
      'participant PREPARE refusal (ROW_REFUSED) must not emit replicated logs mutations');
    leader.logger = QUIET_LOGGER;
  });
  await logsTableService.flush({scheduleThroughWorkClass: false});

  // 5. Multi-partition explicit BEGIN ... COMMIT distributed business transaction:
  gateway.mutations.length = 0;
  const txSession = 'w7-dist-tx-sess';
  assert.equal((await engine.executeQuery('BEGIN', [], {sessionId: txSession})).success, true);
  assert.equal((await engine.executeQuery('UPDATE warehouse SET ytd_cents = $1 WHERE id = $2', [500, 1], {
    dialect: 'postgresql', sessionId: txSession,
  })).success, true);
  assert.equal((await engine.executeQuery('UPDATE stock SET ytd_cents = $1 WHERE id = $2', [400, 1], {
    dialect: 'postgresql', sessionId: txSession,
  })).success, true);
  assert.equal((await engine.executeQuery('COMMIT', [], {sessionId: txSession})).success, true);

  await logsTableService.flush({scheduleThroughWorkClass: false});
  const logMutations = gateway.mutations.filter((m) => m.tableName === 'logs');
  assert.equal(logMutations.length, 0, 'routine workload must emit zero replicated logs-p1 mutations');

  const classified = gateway.mutations.map((m) => ({
    tableName: m.tableName,
    operation: m.operation,
    purpose: classifyTransactionMutationPurpose(m),
  }));
  assert.deepEqual(classified, [
    {tableName: 'sql_transactions', operation: 'insert', purpose: 'recovery'},
    {tableName: 'sql_write_operations', operation: 'upsert_batch', purpose: 'bookkeeping'},
    {tableName: 'sql_transactions', operation: 'update', purpose: 'correctness'},
    {tableName: 'sql_transactions', operation: 'update', purpose: 'correctness'},
    {tableName: 'sql_transaction_participants', operation: 'upsert_batch', purpose: 'recovery'},
    {tableName: 'sql_transactions', operation: 'update', purpose: 'recovery'},
  ]);

  // 6. Negative control: an accidental info() call on the execution logger is caught as a logs mutation:
  loggingService.forSubsystem('query').info('negative-control-accidental-info-log');
  await logsTableService.flush({scheduleThroughWorkClass: false});
  assert.equal(gateway.mutations.filter((m) => m.tableName === 'logs').length, 1);
});
