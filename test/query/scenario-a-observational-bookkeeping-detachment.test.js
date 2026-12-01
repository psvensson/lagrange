import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';

import {TABLES} from '../../src/constants/index.js';
import {
  CDC_POLICY_CLASS,
  getSystemTableCdcPolicy,
} from '../../src/cache/cdc-table-policy.js';
import {getSchemaByTableName} from '../../src/bootstrap/system-table-schemas-constants.js';
import {generateCreateTableSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {LogsOwner} from '../../src/control-plane/owners/logs-owner.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {LogsTableService} from '../../src/logging/logs-table-service.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {
  createTransactionPersistenceGateway,
} from '../test-helpers/transaction-persistence-gateway.js';
import {
  coordinatorReplicaOf,
  hostedCoordinatorReplicasOf,
} from '../test-helpers/coordinator-table-replica-fixture.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {
  TRANSACTION_SHAPE,
  isDecisionWrite,
  isManifestFreezeWrite,
  measureTransactionShape,
  measureWriteTransaction,
  mutationLabelOf,
  participantDeliveryOf,
  runCrashScenario,
} from './transaction-progress-write-witness-support.js';

const QUIET_LOGGER = Object.freeze({
  debug() {},
  info() {},
  warn() {},
  error() {},
});
const TIMED_OUT = Symbol('TIMED_OUT');
const BOUND_MS = 250;
const ADMISSION_BOUND_MS = 500;
const CONTROL_HOLD_MS = 120;
const DIGEST_LEN = 64;

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return {promise, resolve, reject};
}

function raceWithTimeout(promise, ms) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), ms);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function buildPrepareEvidence(partitionId) {
  return {
    preparedDigest: `digest-${partitionId}`.padEnd(DIGEST_LEN, '0'),
    prepareIndex: 1,
    prepareTerm: 1,
  };
}

function collectJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function setupEngineWithGateway(t, gatewayOptions = {}, engineOptions = {}) {
  const gateway = createTransactionPersistenceGateway(gatewayOptions);
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger: QUIET_LOGGER,
    controlPlaneSystemTableGateway: gateway,
    autoStartDistributedTransactionRecovery: false,
    ...engineOptions,
  });
  const coordinator = engine.transactionCoordinator;
  coordinator.beginParticipant = async () => {};
  coordinator.prepareParticipant = async (_sessionId, partitionId) =>
    buildPrepareEvidence(partitionId);
  coordinator.commitParticipant = async () => {};
  coordinator.rollbackParticipant = async () => ({
    success: true,
    state: 'ROLLED_BACK',
    outcome: 'NOT_COMMITTED',
  });
  return {gateway, engine, coordinator};
}

test('A2-Census: sql_write_operations has zero authoritative production readers while sql_transactions remains authoritative for recovery', async (t) => {
  const policy = getSystemTableCdcPolicy(TABLES.SQL_WRITE_OPERATIONS);
  assert.equal(
    policy?.policyClass,
    CDC_POLICY_CLASS.CONTROL_NO_INTERNAL_PROPAGATION,
    'sql_write_operations has no CDC propagation consumer',
  );
  assert.equal(policy?.internalCachePropagation, false);

  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  const txId = 'a'.repeat(32);
  gateway.seed(TABLES.SQL_TRANSACTIONS, {
    transaction_id: txId,
    session_id: 'census-session',
    status: 'PREPARED',
    transaction_epoch: 1,
    timeout_deadline: 1,
    transaction_mode: 'EXPLICIT',
    participant_set_state: 'FROZEN',
    participant_set_text: JSON.stringify([[`${txId}:p1`, 'p1']]),
    commit_mode: 'TWO_PHASE_COMMIT',
    frozen_participant_count: 1,
    created_at: 1,
    updated_at: 2,
  });
  gateway.seed(TABLES.SQL_WRITE_OPERATIONS, {
    operation_id: 'census-op-1',
    transaction_id: txId,
    statement_type: 'UPDATE',
    status: 'SUCCEEDED',
    idempotency_key: 'census-op-1',
    payload_hash: '0'.repeat(40),
    partition_ids: '["p1"]',
    retry_count: 0,
    last_error: null,
    created_at: 1,
    updated_at: 2,
  });

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger: QUIET_LOGGER,
    controlPlaneSystemTableGateway: gateway,
    cdcIntegrationService: hostedCoordinatorReplicasOf([
      coordinatorReplicaOf(gateway.db, {leads: true}),
    ]),
    autoStartDistributedTransactionRecovery: false,
  });
  t.after(() => engine.shutdown());

  const discovered = engine.loadDistributedTransactionRecoveryState();
  assert.equal(discovered.transactions.length, 1,
    'healthy control: recovery discovery reads authoritative sql_transactions rows');
  assert.deepEqual(discovered.writeOperations, [],
    'recovery discovery returns no sql_write_operations rows');

  const authoritativeRead = await engine.readDistributedTransactionRecoveryState(txId);
  assert.equal(authoritativeRead.state, 'available',
    'healthy control: authoritative recovery readback returns available authority');
  assert.equal(authoritativeRead.transaction?.transaction_id, txId,
    'healthy control: authoritative recovery readback returns sql_transactions row');
  assert.equal(Object.hasOwn(authoritativeRead, 'writeOperations'), false,
    'authoritative recovery readback never reads or returns sql_write_operations rows');

  const srcRoot = path.resolve(process.cwd(), 'src');
  const readerHits = [];
  const selectPattern = /SELECT\b[\s\S]{0,160}\bsql_write_operations\b/i;
  const authoritativeReadPattern =
    /readAuthoritativeRows\s*\(\s*(?:TABLES\.SQL_WRITE_OPERATIONS|'sql_write_operations')/;
  for (const file of collectJsFiles(srcRoot)) {
    const content = fs.readFileSync(file, 'utf8');
    if (selectPattern.test(content) || authoritativeReadPattern.test(content)) {
      readerHits.push(path.relative(process.cwd(), file));
    }
  }
  assert.deepEqual(readerHits, [],
    'no production module in src/ queries or authoritatively reads sql_write_operations');
});

test('A2-W1a: held sql_write_operations persistence does not delay an exact COMMIT answer', async (t) => {
  const holdWriteOps = createDeferred();
  let heldWriteOpMutations = 0;
  const {gateway, engine, coordinator} = setupEngineWithGateway(t, {
    beforeMutation: async (mutation) => {
      if (mutation.tableName === TABLES.SQL_WRITE_OPERATIONS) {
        heldWriteOpMutations += 1;
        await holdWriteOps.promise;
      }
    },
  });
  let commitPromise = null;
  t.after(async () => {
    holdWriteOps.resolve();
    if (commitPromise) {
      await commitPromise.catch(() => {});
    }
    await engine.shutdown();
    gateway.db.close();
  });

  const sessionId = 'a2-w1a-commit-session';
  const begun = await coordinator.begin(sessionId);
  assert.equal(begun.success, true);

  for (let i = 1; i <= 2; i += 1) {
    const writeRes = await coordinator.executeWriteStatement(
      sessionId,
      {
        operationId: `a2-w1a-op-${i}`,
        sql: 'UPDATE stock SET quantity = quantity - 1 WHERE item_id = ?',
        partitionIds: ['stock-p1'],
      },
      async () => ({success: true, affectedRows: 1}),
    );
    assert.equal(writeRes.success, true);
  }

  commitPromise = coordinator.commit(sessionId);
  const settled = await raceWithTimeout(commitPromise, BOUND_MS);
  assert.notEqual(
    settled,
    TIMED_OUT,
    `COMMIT blocked for >${BOUND_MS}ms waiting on held sql_write_operations persistence ` +
      `(heldWriteOpMutations=${heldWriteOpMutations})`,
  );
  assert.equal(settled.success, true);
  assert.equal(settled.operation, 'COMMIT');
  assert.equal(settled.transactionId, begun.transactionId);
  assert.deepEqual(settled.participants, ['stock-p1']);
});

test('A2-W1b: held sql_write_operations persistence does not delay an exact ROLLBACK answer', async (t) => {
  const holdWriteOps = createDeferred();
  let heldWriteOpMutations = 0;
  const {gateway, engine, coordinator} = setupEngineWithGateway(t, {
    beforeMutation: async (mutation) => {
      if (mutation.tableName === TABLES.SQL_WRITE_OPERATIONS) {
        heldWriteOpMutations += 1;
        await holdWriteOps.promise;
      }
    },
  });
  let rollbackPromise = null;
  t.after(async () => {
    holdWriteOps.resolve();
    if (rollbackPromise) {
      await rollbackPromise.catch(() => {});
    }
    await engine.shutdown();
    gateway.db.close();
  });

  const sessionId = 'a2-w1b-rollback-session';
  const begun = await coordinator.begin(sessionId);
  assert.equal(begun.success, true);

  const writeRes = await coordinator.executeWriteStatement(
    sessionId,
    {
      operationId: 'a2-w1b-op-1',
      sql: 'UPDATE stock SET quantity = quantity - 1 WHERE item_id = 1',
      partitionIds: ['stock-p1'],
    },
    async () => ({success: true, affectedRows: 1}),
  );
  assert.equal(writeRes.success, true);

  rollbackPromise = coordinator.rollback(sessionId);
  const settled = await raceWithTimeout(rollbackPromise, BOUND_MS);
  assert.notEqual(
    settled,
    TIMED_OUT,
    `ROLLBACK blocked for >${BOUND_MS}ms waiting on held sql_write_operations persistence ` +
      `(heldWriteOpMutations=${heldWriteOpMutations})`,
  );
  assert.equal(settled.success, true);
  assert.equal(settled.operation, 'ROLLBACK');
  assert.equal(settled.transactionId, begun.transactionId);
  assert.deepEqual(settled.participants, ['stock-p1']);
});

test('A2-W1c (healthy control): rejected sql_write_operations mutation still yields exact COMMIT success', async (t) => {
  const {gateway, engine, coordinator} = setupEngineWithGateway(t, {
    beforeMutation: async (mutation) => {
      if (mutation.tableName === TABLES.SQL_WRITE_OPERATIONS) {
        throw new Error('simulated sql_write_operations partition unavailable');
      }
    },
  });
  t.after(async () => {
    await engine.shutdown();
    gateway.db.close();
  });

  const sessionId = 'a2-w1c-rejected-control';
  const begun = await coordinator.begin(sessionId);
  assert.equal(begun.success, true);

  const writeRes = await coordinator.executeWriteStatement(
    sessionId,
    {
      operationId: 'a2-w1c-op-1',
      sql: 'UPDATE stock SET quantity = quantity - 1 WHERE item_id = 1',
      partitionIds: ['stock-p1'],
    },
    async () => ({success: true, affectedRows: 1}),
  );
  assert.equal(writeRes.success, true);

  const committed = await coordinator.commit(sessionId);
  assert.equal(committed.success, true);
  assert.equal(committed.operation, 'COMMIT');
  assert.equal(committed.transactionId, begun.transactionId);
  assert.deepEqual(committed.participants, ['stock-p1']);
});

test('A2-W2a: write-statement admission and shutdown do not block behind held sql_write_operations bookkeeping', async (t) => {
  const holdWriteOps = createDeferred();
  let heldWriteOpMutations = 0;
  const {gateway, engine, coordinator} = setupEngineWithGateway(t, {
    beforeMutation: async (mutation) => {
      if (mutation.tableName === TABLES.SQL_WRITE_OPERATIONS) {
        heldWriteOpMutations += 1;
        await holdWriteOps.promise;
      }
    },
  });
  let blockedWritePromise = null;
  let commitPromise = null;
  t.after(async () => {
    holdWriteOps.resolve();
    if (blockedWritePromise) {
      await blockedWritePromise.catch(() => {});
    }
    if (commitPromise) {
      await commitPromise.catch(() => {});
    }
    await engine.shutdown();
    gateway.db.close();
  });

  const sessionId = 'a2-w2a-admission-session';
  const begun = await coordinator.begin(sessionId);
  assert.equal(begun.success, true);

  // 5 * 32 + 1 = 161 writes exceeds MAX_IN_FLIGHT_TX_WRITE_OPERATION_BATCHES (4)
  // when each 32-row batch flushes into held sql_write_operations persistence.
  const totalWrites = 161;
  for (let i = 1; i <= totalWrites; i += 1) {
    blockedWritePromise = coordinator.executeWriteStatement(
      sessionId,
      {
        operationId: `a2-w2a-op-${i}`,
        sql: 'UPDATE stock SET quantity = quantity - 1 WHERE item_id = ?',
        partitionIds: ['stock-p1'],
      },
      async () => ({success: true, affectedRows: 1}),
    );
    const writeRes = await raceWithTimeout(blockedWritePromise, ADMISSION_BOUND_MS);
    assert.notEqual(
      writeRes,
      TIMED_OUT,
      `write statement #${i} blocked for >${ADMISSION_BOUND_MS}ms behind held ` +
        `sql_write_operations bookkeeping (heldWriteOpMutations=${heldWriteOpMutations})`,
    );
    assert.equal(writeRes.success, true);
    blockedWritePromise = null;
  }

  // R13 bound (M3): in-memory tx.writeOperations is bounded to 64 entries and
  // retains the latest tail operation outcome via O(1) tail scan.
  const txSnapshot = coordinator.getTransaction(sessionId);
  assert.equal(txSnapshot.writeOperations.length, 64,
    'in-memory tx.writeOperations must stay bounded at MAX_IN_MEMORY_WRITE_OPERATIONS (64)');
  assert.equal(txSnapshot.writeOperations[63].operationId, `a2-w2a-op-${totalWrites}`);
  assert.equal(txSnapshot.writeOperations[63].status, 'SUCCEEDED');

  commitPromise = coordinator.commit(sessionId);
  const committed = await raceWithTimeout(commitPromise, BOUND_MS);
  assert.notEqual(committed, TIMED_OUT,
    'COMMIT after 161 writes must not block behind held sql_write_operations bookkeeping');
  assert.equal(committed.success, true);
  commitPromise = null;

  assert.equal(coordinator.inFlightWriteOperationPersists?.size ?? 0, 0,
    'no transactional sql_write_operations persists remain in flight');
});

test('A2-W2b (healthy control): non-transactional failed write tracking drains cleanly on shutdown', async (t) => {
  const holdNonTxFailure = createDeferred();
  const nonTxStarted = createDeferred();
  const {gateway, engine} = setupEngineWithGateway(t, {
    beforeMutation: async (mutation) => {
      if (mutation.tableName === TABLES.SQL_WRITE_OPERATIONS) {
        nonTxStarted.resolve();
        await holdNonTxFailure.promise;
      }
    },
  });
  t.after(() => {
    holdNonTxFailure.resolve();
    gateway.db.close();
  });

  engine.fireNonTransactionalWriteResult(
    {
      operationId: 'a2-w2b-nontx-fail-1',
      idempotencyKey: 'a2-w2b-nontx-fail-1',
      partitionStatements: new Map([['users-p1', []]]),
    },
    'UPDATE',
    {success: false, error: 'constraint failed'},
  );
  await nonTxStarted.promise;

  let shutdownDone = false;
  const shutdownPromise = engine.shutdown().then(() => {
    shutdownDone = true;
  });
  await raceWithTimeout(shutdownPromise, CONTROL_HOLD_MS);
  assert.equal(shutdownDone, false,
    'engine.shutdown() drains tracked in-flight non-transactional failed write persistence');

  holdNonTxFailure.resolve();
  await shutdownPromise;
  assert.equal(shutdownDone, true);
  assert.equal(gateway.rows(TABLES.SQL_WRITE_OPERATIONS).length, 1);
  assert.equal(gateway.rows(TABLES.SQL_WRITE_OPERATIONS)[0].operation_id, 'a2-w2b-nontx-fail-1');
});

test('A2-Control-C1 (negative control): held authoritative decision UPDATE must keep COMMIT waiting until released', async (t) => {
  const holdDecision = createDeferred();
  const decisionStarted = createDeferred();
  const {gateway, engine, coordinator} = setupEngineWithGateway(t, {
    beforeMutation: async (mutation) => {
      if (mutation.tableName === TABLES.SQL_TRANSACTIONS &&
          mutation.data?.decision === 'COMMIT') {
        decisionStarted.resolve();
        await holdDecision.promise;
      }
    },
  });
  t.after(async () => {
    holdDecision.resolve();
    await engine.shutdown();
    gateway.db.close();
  });

  const sessionId = 'a2-ctrl-c1-decision-hold';
  const begun = await coordinator.begin(sessionId);
  assert.equal(begun.success, true);
  await coordinator.executeWriteStatement(
    sessionId,
    {operationId: 'c1-op-1', sql: 'UPDATE stock SET q = 1', partitionIds: ['stock-p1']},
    async () => ({success: true, affectedRows: 1}),
  );

  const commitPromise = coordinator.commit(sessionId);
  await decisionStarted.promise;
  const whileHeld = await raceWithTimeout(commitPromise, CONTROL_HOLD_MS);
  assert.equal(whileHeld, TIMED_OUT,
    'authoritative decision UPDATE hold must keep COMMIT waiting');

  holdDecision.resolve();
  const committed = await commitPromise;
  assert.equal(committed.success, true);
  assert.equal(committed.transactionId, begun.transactionId);
});

test('A2-Control-C2 (negative control): held authoritative manifest freeze UPDATE must keep COMMIT waiting until released', async (t) => {
  const holdFreeze = createDeferred();
  const freezeStarted = createDeferred();
  const {gateway, engine, coordinator} = setupEngineWithGateway(t, {
    beforeMutation: async (mutation) => {
      if (mutation.tableName === TABLES.SQL_TRANSACTIONS &&
          mutation.data?.participant_set_state === 'FROZEN') {
        freezeStarted.resolve();
        await holdFreeze.promise;
      }
    },
  });
  t.after(async () => {
    holdFreeze.resolve();
    await engine.shutdown();
    gateway.db.close();
  });

  const sessionId = 'a2-ctrl-c2-freeze-hold';
  const begun = await coordinator.begin(sessionId);
  assert.equal(begun.success, true);
  await coordinator.executeWriteStatement(
    sessionId,
    {operationId: 'c2-op-1', sql: 'UPDATE stock SET q = 1', partitionIds: ['stock-p1']},
    async () => ({success: true, affectedRows: 1}),
  );

  const commitPromise = coordinator.commit(sessionId);
  await freezeStarted.promise;
  const whileHeld = await raceWithTimeout(commitPromise, CONTROL_HOLD_MS);
  assert.equal(whileHeld, TIMED_OUT,
    'authoritative manifest freeze UPDATE hold must keep COMMIT waiting');

  holdFreeze.resolve();
  const committed = await commitPromise;
  assert.equal(committed.success, true);
  assert.equal(committed.transactionId, begun.transactionId);
});

test('A2-Control-C3 (recovery controls): crash before freeze, before decision, and after decision preserve exact recovery outcomes', async () => {
  const tables = ['users', 'orders'];

  const beforeFreeze = await runCrashScenario({
    tables,
    mutationHold: isManifestFreezeWrite,
    pastDeadline: true,
  });
  assert.equal(beforeFreeze.stopped, true);
  assert.equal(beforeFreeze.recovery.decision, 'ROLLBACK');
  assert.equal(beforeFreeze.recovery.status, 'ROLLED_BACK');
  assert.deepEqual(beforeFreeze.recovery.orphanedSessions, []);
  assert.deepEqual(beforeFreeze.recovery.violations, []);

  const beforeDecision = await runCrashScenario({
    tables,
    mutationHold: isDecisionWrite,
    pastDeadline: true,
  });
  assert.equal(beforeDecision.stopped, true);
  assert.equal(beforeDecision.recovery.decision, 'ROLLBACK');
  assert.equal(beforeDecision.recovery.status, 'ROLLED_BACK');
  assert.deepEqual(beforeDecision.recovery.orphanedSessions, []);
  assert.deepEqual(beforeDecision.recovery.violations, []);

  const afterDecision = await runCrashScenario({
    tables,
    deliveryHold: participantDeliveryOf('COMMIT'),
  });
  assert.equal(afterDecision.stopped, true);
  assert.equal(afterDecision.atStop.decision, 'COMMIT');
  assert.equal(afterDecision.recovery.decision, 'COMMIT');
  assert.equal(afterDecision.recovery.status, 'COMMITTED');
  assert.deepEqual(afterDecision.recovery.orphanedSessions, []);
  assert.deepEqual(afterDecision.recovery.violations, []);
});

test('A2-Control-C4 (logs-p1 control): routine transactional COMMIT emits zero replicated logs mutations', async (t) => {
  LogsTableService.resetInstance();
  LoggingService.resetInstance();
  const gateway = createTransactionPersistenceGateway();
  gateway.db.exec(generateCreateTableSQL(getSchemaByTableName('logs')));
  gateway.upsertSystemTableRows = (tableName, rows, options) =>
    gateway.submitMutation({operation: 'upsert_batch', tableName, rows}, options);
  const loggingService = LoggingService.getInstance();
  loggingService.initialize({
    nodeId: 'a2-logs-control-node',
    level: 'info',
    persistLevel: 'info',
    persistMetricsLogs: false,
  });
  const logsOwner = new LogsOwner({controlPlaneSystemTableGateway: gateway});
  const logsTableService = LogsTableService.getInstance({
    logsOwner,
    batchSize: 1,
    flushChunkSize: 32,
  });
  logsTableService.initialize({logsOwner});
  await logsTableService.connectToLoggingService();
  await logsTableService.flush({scheduleThroughWorkClass: false});
  gateway.mutations.length = 0;

  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    controlPlaneSystemTableGateway: gateway,
    logger: loggingService.forSubsystem('query'),
    autoStartDistributedTransactionRecovery: false,
  });
  t.after(async () => {
    await engine.shutdown();
    LogsTableService.resetInstance();
    LoggingService.resetInstance();
    gateway.db.close();
  });

  const coordinator = engine.transactionCoordinator;
  coordinator.beginParticipant = async () => {};
  coordinator.prepareParticipant = async (_s, pid) => buildPrepareEvidence(pid);
  coordinator.commitParticipant = async () => {};

  const sessionId = 'a2-logs-control-session';
  assert.equal((await coordinator.begin(sessionId)).success, true);
  assert.equal((await coordinator.executeWriteStatement(
    sessionId,
    {operationId: 'logs-ctrl-op-1', sql: 'UPDATE stock SET q = 1', partitionIds: ['stock-p1']},
    async () => ({success: true, affectedRows: 1}),
  )).success, true);
  assert.equal((await coordinator.commit(sessionId)).success, true);

  await logsTableService.flush({scheduleThroughWorkClass: false});
  assert.equal(
    gateway.mutations.filter((m) => m.tableName === 'logs').length,
    0,
    'routine transaction must emit zero replicated logs-p1 mutations',
  );
});

async function assertShapeZeroWriteOperations(shape) {
  const shaped = await measureTransactionShape(shape);
  assert.equal(shaped.committed, true, `${shape.name} shape must commit`);

  const facts = await measureWriteTransaction({
    tables: shape.writes,
    finish: 'COMMIT',
  });
  assert.equal(facts.success, true, `${shape.name} write transaction must commit`);
  assert.equal(facts.row?.decision, 'COMMIT');
  assert.equal(facts.row?.status, 'COMMITTED');
  assert.deepEqual(facts.violations, []);

  const labels = facts.mutations.map(mutationLabelOf);
  const countOf = (label) => labels.filter((entry) => entry === label).length;

  // Healthy controls: authoritative coordinator proposals stay intact.
  assert.equal(countOf('registration'), 1, `${shape.name} must keep 1 registration proposal`);
  assert.equal(countOf('manifestFreeze'), 1, `${shape.name} must keep 1 manifestFreeze proposal`);
  assert.equal(countOf('decision'), 1, `${shape.name} must keep 1 decision proposal`);

  // Red witness assertion: zero non-authoritative sql_write_operations proposals.
  const writeOpCount = countOf('writeOperations');
  assert.equal(
    writeOpCount,
    0,
    `${shape.name} emitted ${writeOpCount} replicated sql_write_operations proposal(s) ` +
      `(coordinatorTableProposals=${shaped.coordinatorTableProposals}, ` +
      `workloadProposals=${shaped.workloadProposals}, totalProposals=${shaped.proposals}, ` +
      `rounds=${shaped.rounds})`,
  );
}

test('A2-W3a: NEW_ORDER emits zero replicated sql_write_operations proposals while preserving registration, manifestFreeze, and decision proposals', async () => {
  await assertShapeZeroWriteOperations(TRANSACTION_SHAPE.NEW_ORDER);
});

test('A2-W3b: PAYMENT emits zero replicated sql_write_operations proposals while preserving registration, manifestFreeze, and decision proposals', async () => {
  await assertShapeZeroWriteOperations(TRANSACTION_SHAPE.PAYMENT);
});

test('A2-W3c: 35-write transaction emits zero replicated sql_write_operations batch proposals', async (t) => {
  const {gateway, engine, coordinator} = setupEngineWithGateway(t);
  t.after(async () => {
    await engine.shutdown();
    gateway.db.close();
  });
  const sessionId = 'a2-w3-35-writes';
  assert.equal((await coordinator.begin(sessionId)).success, true);
  for (let i = 1; i <= 35; i += 1) {
    assert.equal((await coordinator.executeWriteStatement(
      sessionId,
      {operationId: `a2-w3-op-${i}`, sql: 'UPDATE stock SET q = q - 1', partitionIds: ['stock-p1']},
      async () => ({success: true, affectedRows: 1}),
    )).success, true);
  }
  assert.equal((await coordinator.commit(sessionId)).success, true);
  const multiBatchWriteOps = gateway.mutations.filter(
    (m) => mutationLabelOf(m) === 'writeOperations',
  );
  assert.equal(
    multiBatchWriteOps.length,
    0,
    `35-write transaction emitted ${multiBatchWriteOps.length} sql_write_operations mutation(s)`,
  );
});
