import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {TABLES} from '../../src/constants/index.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  PARTICIPANT_IMPLICIT_BEGIN_APPLIED_FIELD,
  PARTICIPANT_IMPLICIT_BEGIN_FIELD,
  PARTICIPANT_TRANSACTION_FAILURE_CODE as CODE,
  PARTICIPANT_TRANSACTION_STATE as STATE,
} from '../../src/partition/partition-participant-transaction-constants.js';
import {
  hasParticipantSession,
  findParticipantSession,
} from '../../src/partition/partition-participant-transaction-session.js';
import {
  raiseParticipantCutoverPause,
} from '../../src/partition/partition-participant-transaction-pause.js';
import {
  PARTITION_SERVICE_MESSAGE_TYPE,
  PARTITION_SERVICE_OPERATION,
} from '../../src/partition/partition-service-constants.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {QUERY_ERROR_CODE, QUERY_OPERATION} from '../../src/query/query-constants.js';
import {turnChainValue} from '../../src/raft/raft-rs-turn-answer.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';
import {waitForCondition} from '../partition/partition-service-test-support.js';
import {createMockSystemCache} from '../query/sql-query-engine-test-support.js';
import {
  createTransactionPersistenceGateway,
} from '../test-helpers/transaction-persistence-gateway.js';
import {
  INSERT_SQL,
  V3,
  applyProposal,
  bindingOf,
  clearFixtureSingletons,
  commitMessage,
  identityOf,
  isDecisionCommand,
  isPrepareCommand,
  onFixtureLeader,
  prepareMessage,
  queryMessage,
  resetFixtureSingletons,
  resumeFixtureParticipantAdmission,
  rowCount,
  send,
  startReplica,
  temporaryDbPath,
  txMessage,
} from '../test-helpers/participant-transaction-fixture.js';

const QUIET_LOGGER = Object.freeze({debug() {}, info() {}, warn() {}, error() {}});
const NODE_ID = 'piggyback-node';
const PAYMENT_TABLES = Object.freeze(['warehouse', 'district', 'customer', 'history']);

const SIMPLE_SCHEMA = Object.freeze({
  columns: [
    {name: 'id', type: 'TEXT', primaryKey: true},
    {name: 'balance', type: 'INTEGER'},
    {name: 'note', type: 'TEXT'},
  ],
  primaryKey: ['id'],
  tableConstraints: [],
});

async function startRealLeaderPartition(tmpDir, {partitionId, tableName, systemCache}) {
  const service = new PartitionService(withFoundingStamp({
    partitionId,
    tableId: tableName,
    tableName,
    replicaId: `${partitionId}-r1`,
    replicaIds: [`${partitionId}-r1`],
    nodeId: NODE_ID,
    systemTableCache: systemCache,
    dbPath: path.join(tmpDir, `${partitionId}.db`),
    keyRange: {start: null, end: null},
    schema: SIMPLE_SCHEMA,
  }));
  await service.initialize();
  service.startElection();
  await turnChainValue(service.raft.campaign());
  await waitForCondition(() => service.role === 'leader', 3000, 5);
  await resumeFixtureParticipantAdmission(service);
  return service;
}

async function withMultiPartitionWorld(tableNames, run, routerOptions = {}) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID}});
  LoggingService.getInstance().initialize({level: 'fatal'});
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piggyback-begin-'));
  const tables = tableNames.map((tableName) => ({
    table_id: tableName,
    table_name: tableName,
    primaryKey: 'id',
    active_partition_version: 1,
    schema: SIMPLE_SCHEMA,
  }));
  const partitions = tableNames.map((tableName, idx) => ({
    partition_id: `${tableName}-p${idx + 1}`,
    table_id: tableName,
    table_name: tableName,
    partition_key_start: null,
    partition_key_end: null,
    partition_version: 1,
    leader_node_id: NODE_ID,
  }));
  const servicesRows = partitions.map((p) => ({
    service_id: `${p.partition_id}-r1`,
    service_type: 'partition',
    partition_id: p.partition_id,
    node_id: NODE_ID,
    raft_role: 'leader',
    address: `${NODE_ID}/partition/${p.partition_id}`,
    status: 'active',
  }));
  const systemCache = createMockSystemCache(tables, partitions, servicesRows);
  const gateway = createTransactionPersistenceGateway();
  const services = new Map();
  for (const part of partitions) {
    const svc = await startRealLeaderPartition(tmpDir, {
      partitionId: part.partition_id,
      tableName: part.table_name,
      systemCache,
    });
    services.set(part.partition_id, svc);
  }
  const deliveries = [];
  const messageRouter = {
    async deliver(address, message) {
      const partitionId = address.split('/')[2];
      const copy = structuredClone(message);
      deliveries.push({partitionId, message: copy});
      if (typeof routerOptions.intercept === 'function') {
        const intercepted = await routerOptions.intercept(partitionId, copy, services);
        if (intercepted !== undefined) {
          return intercepted;
        }
      }
      const svc = services.get(partitionId);
      const answer = await svc.handleApplicationMessage(copy);
      return buildDeliveryEnvelope({acknowledged: true}, answer);
    },
  };
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache,
    messageRouter,
    controlPlaneSystemTableGateway: gateway,
    autoStartDistributedTransactionRecovery: false,
    unrefRetryDelayTimers: true,
    logger: QUIET_LOGGER,
  });
  engine.transactionCoordinator.sleep = async () => {};
  engine.transactionCoordinator.logger = QUIET_LOGGER;
  try {
    return await run({engine, gateway, services, deliveries, partitions});
  } finally {
    await engine.shutdown();
    for (const svc of services.values()) {
      await svc.shutdown();
    }
    gateway.db.close();
    fs.rmSync(tmpDir, {recursive: true, force: true});
    ConfigurationManager.resetInstance();
    LoggingService.resetInstance();
  }
}

test('Positive witness: TPC-C payment-style 4-partition read/write tx sends 0 separate PARTICIPANT_BEGIN RPCs and commits with exact visibility', async () => {
  await withMultiPartitionWorld(
    PAYMENT_TABLES,
    async ({engine, services, deliveries, partitions}) => {
    // Seed initial rows outside transaction
      assert.equal((await engine.executeQuery(
        'INSERT INTO warehouse (id, balance, note) VALUES (?, ?, ?)', ['w1', 1000, 'init'],
      )).success, true);
      assert.equal((await engine.executeQuery(
        'INSERT INTO district (id, balance, note) VALUES (?, ?, ?)', ['d1', 500, 'init'],
      )).success, true);
      assert.equal((await engine.executeQuery(
        'INSERT INTO customer (id, balance, note) VALUES (?, ?, ?)', ['c1', 200, 'init'],
      )).success, true);

      deliveries.length = 0;
      const sessionId = 'tpcc-payment-1';
      const begun = await engine.executeQuery('BEGIN', [], {sessionId});
      assert.equal(begun.success, true);

      // 1. Read warehouse, then update warehouse (read -> write promotion on same partition)
      const wRead = await engine.executeQuery(
        'SELECT id, balance FROM warehouse WHERE id = ?', ['w1'], {sessionId},
      );
      assert.equal(wRead.success, true, wRead.error);
      assert.deepEqual(wRead.rows, [{id: 'w1', balance: 1000}]);

      const wUpd = await engine.executeQuery(
        'UPDATE warehouse SET balance = balance + ? WHERE id = ?', [50, 'w1'], {sessionId},
      );
      assert.equal(wUpd.success, true, wUpd.error);

      // 2. Update district (first touch = write)
      const dUpd = await engine.executeQuery(
        'UPDATE district SET balance = balance + ? WHERE id = ?', [50, 'd1'], {sessionId},
      );
      assert.equal(dUpd.success, true, dUpd.error);

      // 3. Read customer, update customer twice (read + write + second write on same partition)
      const cRead = await engine.executeQuery(
        'SELECT id, balance FROM customer WHERE id = ?', ['c1'], {sessionId},
      );
      assert.equal(cRead.success, true, cRead.error);
      assert.deepEqual(cRead.rows, [{id: 'c1', balance: 200}]);

      const cUpd1 = await engine.executeQuery(
        'UPDATE customer SET balance = balance - ? WHERE id = ?', [50, 'c1'], {sessionId},
      );
      assert.equal(cUpd1.success, true, cUpd1.error);

      const cUpd2 = await engine.executeQuery(
        'UPDATE customer SET note = ? WHERE id = ?', ['paid-50', 'c1'], {sessionId},
      );
      assert.equal(cUpd2.success, true, cUpd2.error);

      // 4. Insert history row (4th partition, first touch = write)
      const hIns = await engine.executeQuery(
        'INSERT INTO history (id, balance, note) VALUES (?, ?, ?)', ['h1', 50, 'w1-d1-c1'],
        {sessionId},
      );
      assert.equal(hIns.success, true, hIns.error);

      // Commit across all 4 partitions
      const committed = await engine.executeQuery('COMMIT', [], {
        sessionId,
        expectedTransactionId: begun.transactionId,
      });
      assert.equal(committed.success, true, committed.error);

      // Verify 0 separate PARTICIPANT_BEGIN RPCs!
      const separateBegins = deliveries.filter(
        (d) => d.message.type === QUERY_OPERATION.TRANSACTION &&
        d.message.operation === QUERY_OPERATION.BEGIN,
      );
      assert.equal(separateBegins.length, 0, 'must send 0 separate PARTICIPANT_BEGIN RPCs');

      // Verify implicitBegin: true was sent EXACTLY once per partition (4 total across 4 partitions)
      const implicitBegins = deliveries.filter(
        (d) => d.message.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY &&
        d.message[PARTICIPANT_IMPLICIT_BEGIN_FIELD] === true,
      );
      assert.equal(implicitBegins.length, 4, 'exactly 1 piggybacked implicitBegin per partition');
      assert.deepEqual(
        implicitBegins.map((d) => d.partitionId).sort(),
        partitions.map((p) => p.partition_id).sort(),
      );

      // Verify same-partition follow-up queries did NOT carry implicitBegin: true
      const nonBeginQueries = deliveries.filter(
        (d) => d.message.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY &&
        d.message[PARTICIPANT_IMPLICIT_BEGIN_FIELD] !== true,
      );
      assert.equal(nonBeginQueries.length, 3, '3 follow-up statements sent without implicitBegin');

      // Verify exact durable visibility on every partition's SQLite DB
      assert.equal(
        services.get('warehouse-p1').db.prepare('SELECT balance FROM warehouse WHERE id = ?').get('w1').balance,
        1050,
      );
      assert.equal(
        services.get('district-p2').db.prepare('SELECT balance FROM district WHERE id = ?').get('d1').balance,
        550,
      );
      assert.deepEqual(
        services.get('customer-p3').db.prepare('SELECT balance, note FROM customer WHERE id = ?').get('c1'),
        {balance: 150, note: 'paid-50'},
      );
      assert.deepEqual(
        services.get('history-p4').db.prepare('SELECT id, balance, note FROM history WHERE id = ?').get('h1'),
        {id: 'h1', balance: 50, note: 'w1-d1-c1'},
      );

      // Verify 2PC PREPARE + COMMIT reached all 4 partitions
      const prepares = deliveries.filter((d) => d.message.operation === QUERY_OPERATION.PREPARE);
      const commits = deliveries.filter((d) => d.message.operation === QUERY_OPERATION.COMMIT);
      assert.equal(prepares.length, 4);
      assert.equal(commits.length, 4);
    });
});

test('Concurrent first-touch requests to the same partition serialize without racing two implicitBegin RPCs', async () => {
  let firstRequestEntered = null;
  const firstEnteredPromise = new Promise((resolve) => {
    firstRequestEntered = resolve;
  });
  let releaseFirstRequest = null;
  const firstReleasePromise = new Promise((resolve) => {
    releaseFirstRequest = resolve;
  });
  let firstQueryHeld = false;

  await withMultiPartitionWorld(['warehouse'], async ({engine, deliveries}) => {
    assert.equal((await engine.executeQuery(
      'INSERT INTO warehouse (id, balance, note) VALUES (?, ?, ?)', ['w1', 100, 'a'],
    )).success, true);

    deliveries.length = 0;
    const sessionId = 'concurrent-first-touch';
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true);

    // Run two concurrent SELECTs against the SAME newly enlisted partition inside one read statement
    const concurrentResult = await engine.transactionCoordinator.executeReadStatement(
      sessionId,
      begun.transactionId,
      async ({identity, enlist}) => {
        const enlisted = await enlist(['warehouse-p1'], undefined, {deferBeginToStatement: true});
        assert.equal(enlisted.success, true);
        const p1 = engine.queryExecutor.executeOnPartition(
          'warehouse-p1',
          'SELECT id, balance FROM warehouse WHERE id = ?',
          ['w1'],
          true,
          true,
          false,
          {sessionId, transactionIdentity: identity},
        );
        // Wait until first request is actually in flight before issuing the concurrent second request
        await firstEnteredPromise;
        const p2 = engine.queryExecutor.executeOnPartition(
          'warehouse-p1',
          'SELECT id, note FROM warehouse WHERE id = ?',
          ['w1'],
          true,
          true,
          false,
          {sessionId, transactionIdentity: identity},
        );
        // Give p2 event-loop turns to hit the single-flight barrier while p1 is still held
        await new Promise((resolve) => setTimeout(resolve, 25));
        assert.equal(
          deliveries.filter((d) => d.message.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY).length,
          1,
          'second concurrent request must wait behind in-flight implicitBegin before dispatching',
        );
        releaseFirstRequest();
        const [r1, r2] = await Promise.all([p1, p2]);
        return {r1, r2};
      },
    );

    assert.equal(concurrentResult.r1.success, true);
    assert.equal(concurrentResult.r2.success, true);
    assert.deepEqual(concurrentResult.r1.rows, [{id: 'w1', balance: 100}]);
    assert.deepEqual(concurrentResult.r2.rows, [{id: 'w1', note: 'a'}]);

    const queryDeliveries = deliveries.filter(
      (d) => d.message.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
    );
    assert.equal(queryDeliveries.length, 2);
    assert.equal(queryDeliveries[0].message[PARTICIPANT_IMPLICIT_BEGIN_FIELD], true,
      'first request carries implicitBegin: true');
    assert.equal(queryDeliveries[1].message[PARTICIPANT_IMPLICIT_BEGIN_FIELD], undefined,
      'second concurrent request must NOT carry implicitBegin: true');
    assert.equal(
      deliveries.filter((d) => d.message.operation === QUERY_OPERATION.BEGIN).length,
      0,
      '0 separate BEGIN RPCs',
    );

    const committed = await engine.executeQuery('COMMIT', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(committed.success, true);
  }, {
    intercept: async (_partitionId, copy) => {
      if (!firstQueryHeld && copy.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY &&
          copy[PARTICIPANT_IMPLICIT_BEGIN_FIELD] === true) {
        firstQueryHeld = true;
        firstRequestEntered();
        await firstReleasePromise;
      }
      return undefined;
    },
  });
});

test('Negative controls on real PartitionService: non-leader, stale epoch, cutover pause, origin pending, invalid flag, post-commit/post-abort zombie rejection', async () => {
  resetFixtureSingletons();
  try {
    await onFixtureLeader(async (leader, proposed) => {
      // 1. Identity-less or malformed implicitBegin fails closed with IDENTITY_REQUIRED
      const noIdentity = await send(leader, {
        type: PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
        sql: INSERT_SQL,
        params: ['bad-no-id', 'v'],
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
      });
      assert.equal(noIdentity.success, false);
      assert.equal(noIdentity.failureCode, CODE.IDENTITY_REQUIRED);
      assert.equal(rowCount(leader, 'bad-no-id'), 0);

      const badFlag = await send(leader, {
        ...queryMessage(identityOf('a'.repeat(32)), INSERT_SQL, ['bad-flag', 'v']),
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: 'yes',
      });
      assert.equal(badFlag.success, false);
      assert.equal(badFlag.failureCode, CODE.IDENTITY_REQUIRED);
      assert.equal(rowCount(leader, 'bad-flag'), 0);

      // 2. Stale partition epoch fails closed BEFORE opening any session or executing SQL
      const origCache = leader.systemTableCache;
      leader.systemTableCache = {
        get: (type, key) => (type === TABLES.TABLES && key === 'test_table' ?
          {table_id: 'test_table', table_name: 'test_table', active_partition_version: 2} : null),
      };
      const staleTx = identityOf('b'.repeat(32));
      const staleRes = await send(leader, {
        ...queryMessage(staleTx, INSERT_SQL, ['stale-row', 'v']),
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
        expectedPartitionVersion: 1,
      });
      assert.equal(staleRes.success, false);
      assert.equal(staleRes.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
      assert.equal(findParticipantSession(leader, staleTx), null,
        'stale epoch refusal must NOT open a participant session');
      assert.equal(rowCount(leader, 'stale-row'), 0);
      leader.systemTableCache = origCache;

      // 3. Cutover pause fails closed with CUTOVER_PAUSED (deferRetry: true) and opens NO session
      raiseParticipantCutoverPause(leader);
      const pausedTx = identityOf('c'.repeat(32));
      const pausedRes = await send(leader, {
        ...queryMessage(pausedTx, INSERT_SQL, ['paused-row', 'v']),
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
      });
      await resumeFixtureParticipantAdmission(leader);
      assert.equal(pausedRes.success, false);
      assert.equal(pausedRes.failureCode, CODE.CUTOVER_PAUSED);
      assert.equal(pausedRes.deferRetry, true);
      assert.equal(findParticipantSession(leader, pausedTx), null,
        'CUTOVER_PAUSED refusal must NOT open a participant session');
      assert.equal(rowCount(leader, 'paused-row'), 0);

      // 4. Positive implicitBegin + idempotent redelivery of same write entryId + 2PC COMMIT
      const okTx = identityOf('d'.repeat(32));
      const firstWrite = await send(leader, {
        ...queryMessage(okTx, INSERT_SQL, ['ok-1', 'v1']),
        entryId: 'entry-ok-1',
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
      });
      assert.equal(firstWrite.success, true, JSON.stringify(firstWrite));
      assert.equal(firstWrite.provisional, true);
      assert.equal(firstWrite[PARTICIPANT_IMPLICIT_BEGIN_APPLIED_FIELD], true);
      assert.ok(findParticipantSession(leader, okTx) !== null);

      // Duplicate redelivery (lost response simulation) with SAME entryId + implicitBegin: true is idempotent
      const dupWrite = await send(leader, {
        ...queryMessage(okTx, INSERT_SQL, ['ok-1', 'v1']),
        entryId: 'entry-ok-1',
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
      });
      assert.equal(dupWrite.success, true);
      assert.equal(dupWrite.idempotent, true);
      assert.equal(findParticipantSession(leader, okTx).operations.length, 1,
        'idempotent redelivery must not stage the write twice');

      // Wrong epoch on active session is refused with IDENTITY_MISMATCH
      const wrongEpoch = await send(leader, {
        ...queryMessage({...okTx, transactionEpoch: okTx.transactionEpoch + 1},
          INSERT_SQL, ['wrong-ep', 'v']),
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
      });
      assert.equal(wrongEpoch.success, false);
      assert.equal(wrongEpoch.failureCode, CODE.IDENTITY_MISMATCH);

      // PREPARE -> while PREPARED, late implicitBegin is refused with SEALED (no zombie session!)
      const prepPromise = send(leader, prepareMessage(okTx));
      await applyProposal(leader, proposed, isPrepareCommand);
      const prepared = await prepPromise;
      assert.equal(prepared.success, true);

      const whilePrepared = await send(leader, {
        ...queryMessage(okTx, INSERT_SQL, ['zombie-prep', 'v']),
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
      });
      assert.equal(whilePrepared.success, false);
      assert.equal(whilePrepared.failureCode, CODE.SEALED);
      assert.equal(hasParticipantSession(leader), false);

      // COMMIT -> after COMMITTED, late implicitBegin is refused with TERMINAL (no zombie resurrection!)
      const commitPromise = send(leader, commitMessage(okTx, prepared.preparedDigest));
      await applyProposal(
        leader,
        proposed,
        (entry) => entry.transactionId === okTx.transactionId && isDecisionCommand(entry),
      );
      const committed = await commitPromise;
      assert.equal(committed.success, true);
      assert.equal(rowCount(leader, 'ok-1'), 1);

      const afterCommit = await send(leader, {
        ...queryMessage(okTx, INSERT_SQL, ['zombie-commit', 'v']),
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
      });
      assert.equal(afterCommit.success, false);
      assert.equal(afterCommit.failureCode, CODE.TERMINAL);
      assert.equal(afterCommit.state, STATE.COMMITTED);
      assert.equal(hasParticipantSession(leader), false);
      assert.equal(rowCount(leader, 'zombie-commit'), 0);

      // 5. After bound ROLLBACK tombstone, late implicitBegin is refused with TERMINAL (no zombie resurrection!)
      const abortedTx = identityOf('e'.repeat(32));
      const rbPromise = send(leader, txMessage(
        PARTITION_SERVICE_OPERATION.ROLLBACK,
        abortedTx,
        bindingOf(abortedTx, V3.DECISION.ROLLBACK, null),
      ));
      await applyProposal(
        leader,
        proposed,
        (entry) => entry.transactionId === abortedTx.transactionId && isDecisionCommand(entry),
      );
      const rolledBack = await rbPromise;
      assert.equal(rolledBack.success, true);

      const afterAbort = await send(leader, {
        ...queryMessage(abortedTx, INSERT_SQL, ['zombie-abort', 'v']),
        [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
      });
      assert.equal(afterAbort.success, false);
      assert.equal(afterAbort.failureCode, CODE.TERMINAL);
      assert.equal(afterAbort.state, STATE.ROLLED_BACK);
      assert.equal(hasParticipantSession(leader), false);
      assert.equal(rowCount(leader, 'zombie-abort'), 0);

      // 6. Non-leader replica refuses implicitBegin fail-closed without opening session or executing SQL
      const {directory, dbPath} = temporaryDbPath();
      const follower = await startReplica('r-follower', {dbPath});
      try {
        const nonLeaderTx = identityOf('f'.repeat(32));
        const nonLeaderRes = await send(follower, {
          ...queryMessage(nonLeaderTx, INSERT_SQL, ['follower-row', 'v']),
          [PARTICIPANT_IMPLICIT_BEGIN_FIELD]: true,
        });
        assert.equal(nonLeaderRes.success, false);
        assert.equal(findParticipantSession(follower, nonLeaderTx), null);
        assert.equal(rowCount(follower, 'follower-row'), 0);
      } finally {
        await follower.shutdown();
        fs.rmSync(directory, {recursive: true, force: true});
      }
    });
  } finally {
    clearFixtureSingletons();
  }
});

test('Negative control: lost response on piggybacked begin+op keeps participant tracked for ROLLBACK and blocks second implicitBegin', async () => {
  let dropFirstReply = true;
  await withMultiPartitionWorld(['warehouse'], async ({engine, services, deliveries}) => {
    const svc = services.get('warehouse-p1');
    engine.queryExecutor.queryTimeoutMs = 150;
    engine.queryExecutor.leaderRetryDelayMs = 10;

    const sessionId = 'lost-response-tx';
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true);

    // First write executes begin+stage on the real participant, but transport drops the response
    const firstWrite = await engine.executeQuery(
      'INSERT INTO warehouse (id, balance, note) VALUES (?, ?, ?)',
      ['w-lost', 42, 'staged-but-reply-lost'],
      {sessionId},
    );
    assert.equal(firstWrite.success, false, 'write fails when transport drops response');

    // Participant MUST have opened the volatile session on the server AND coordinator MUST still track it
    const tx = engine.transactionCoordinator.transactionsBySession.get(sessionId);
    const tracked = tx.participants.get('warehouse-p1');
    assert.ok(tracked, 'participant remains tracked in coordinator participant set');
    assert.equal(tracked.beginDeliveryMayHaveReached, true,
      'coordinator recorded beginDeliveryMayHaveReached=true after lost response');
    assert.equal(hasParticipantSession(svc), true,
      'participant actually opened session before reply was lost');

    // Now transport recovers: a second statement MUST NOT send implicitBegin: true again
    dropFirstReply = false;
    const beforeSecond = deliveries.length;
    const secondWrite = await engine.executeQuery(
      'INSERT INTO warehouse (id, balance, note) VALUES (?, ?, ?)',
      ['w-second', 99, 'after-loss'],
      {sessionId},
    );
    assert.equal(secondWrite.success, true, secondWrite.error);
    const secondDeliveries = deliveries.slice(beforeSecond).filter(
      (d) => d.message.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
    );
    assert.equal(secondDeliveries.length, 1);
    assert.equal(secondDeliveries[0].message[PARTICIPANT_IMPLICIT_BEGIN_FIELD], undefined,
      'second statement after lost response must NOT send implicitBegin: true again');

    // ROLLBACK MUST reach warehouse-p1, discard volatile session, persist tombstone, and leave 0 rows
    const rolledBack = await engine.executeQuery('ROLLBACK', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(rolledBack.success, true, rolledBack.error);
    assert.equal(hasParticipantSession(svc), false, 'ROLLBACK cleared participant volatile session');
    const appliedCount = svc.db.prepare('SELECT COUNT(*) AS n FROM warehouse').get().n;
    assert.equal(appliedCount, 0, 'rolled-back transaction applied 0 rows');
    const durableRow = svc.db.prepare(
      'SELECT state, decision FROM _participant_transactions WHERE transaction_id = ?',
    ).get(begun.transactionId);
    assert.deepEqual(durableRow, {state: STATE.ROLLED_BACK, decision: 'ROLLBACK'});
  }, {
    intercept: async (partitionId, copy, services) => {
      if (dropFirstReply && copy.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY) {
        // Execute on the real participant, then simulate lost response on the wire!
        await services.get(partitionId).handleApplicationMessage(copy);
        throw new Error('simulated transport disconnect after participant begin+stage');
      }
      return undefined;
    },
  });
});

test('Statement failure after implicitBegin marks participant ACTIVE (no duplicate implicitBegin) and transient CUTOVER_PAUSED retries cleanly', async () => {
  let pausedOnce = false;
  await withMultiPartitionWorld(['warehouse'], async ({engine, services, deliveries}) => {
    const svc = services.get('warehouse-p1');
    assert.equal((await engine.executeQuery(
      'INSERT INTO warehouse (id, balance, note) VALUES (?, ?, ?)', ['existing', 10, 'seed'],
    )).success, true);

    deliveries.length = 0;
    const sessionId = 'cutover-and-stmt-fail';
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true);

    // Pause partition before first statement; interceptor resumes admission after 1st CUTOVER_PAUSED reply
    raiseParticipantCutoverPause(svc);

    // First statement tries duplicate PK insert -> hits CUTOVER_PAUSED once, retries after pause lifts,
    // opens session (implicitBeginApplied: true), then fails with STATEMENT_FAILED (PK constraint).
    const dupInsert = await engine.executeQuery(
      'INSERT INTO warehouse (id, balance, note) VALUES (?, ?, ?)', ['existing', 20, 'dup'],
      {sessionId},
    );
    assert.equal(dupInsert.success, false, 'duplicate PK insert fails deterministically');
    assert.equal(dupInsert.failureCode, CODE.STATEMENT_FAILED);
    assert.equal(hasParticipantSession(svc), true, 'session opened after CUTOVER_PAUSED cleared');

    // Second statement (valid insert) MUST NOT send implicitBegin: true because session is already ACTIVE
    const beforeSecond = deliveries.length;
    const validInsert = await engine.executeQuery(
      'INSERT INTO warehouse (id, balance, note) VALUES (?, ?, ?)', ['fresh', 30, 'ok'],
      {sessionId},
    );
    assert.equal(validInsert.success, true, validInsert.error);
    const secondQueries = deliveries.slice(beforeSecond).filter(
      (d) => d.message.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
    );
    assert.equal(secondQueries.length, 1);
    assert.equal(secondQueries[0].message[PARTICIPANT_IMPLICIT_BEGIN_FIELD], undefined,
      'follow-up statement after statement-failed implicitBegin must not resend implicitBegin');

    const committed = await engine.executeQuery('COMMIT', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(committed.success, true, committed.error);
    assert.equal(
      deliveries.filter((d) => d.message.operation === QUERY_OPERATION.BEGIN).length,
      0,
      '0 separate BEGIN RPCs even across CUTOVER_PAUSED retry',
    );
    assert.deepEqual(
      svc.db.prepare('SELECT id, balance FROM warehouse ORDER BY id').all(),
      [{id: 'existing', balance: 10}, {id: 'fresh', balance: 30}],
    );
  }, {
    intercept: async (partitionId, copy, services) => {
      if (!pausedOnce && copy.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY &&
          copy[PARTICIPANT_IMPLICIT_BEGIN_FIELD] === true) {
        const svc = services.get(partitionId);
        const answer = await svc.handleApplicationMessage(copy);
        if (answer?.failureCode === CODE.CUTOVER_PAUSED) {
          pausedOnce = true;
          await resumeFixtureParticipantAdmission(svc);
        }
        return buildDeliveryEnvelope({acknowledged: true}, answer);
      }
      return undefined;
    },
  });
});
