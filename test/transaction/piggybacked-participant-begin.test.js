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

async function startRealLeaderPartition(
  tmpDir,
  {
    partitionId, tableName, systemCache, nodeId = NODE_ID,
    keyRange = {start: null, end: null}, schema = SIMPLE_SCHEMA,
  },
) {
  const service = new PartitionService(withFoundingStamp({
    partitionId,
    tableId: tableName,
    tableName,
    replicaId: `${partitionId}-r1`,
    replicaIds: [`${partitionId}-r1`],
    nodeId,
    systemTableCache: systemCache,
    dbPath: path.join(tmpDir, `${partitionId}.db`),
    keyRange,
    schema,
  }));
  await service.initialize();
  service.startElection();
  await turnChainValue(service.raft.campaign());
  await waitForCondition(() => service.role === 'leader', 3000, 5);
  await resumeFixtureParticipantAdmission(service);
  return service;
}

async function withCustomMultiPartitionWorld(worldSpec, run, routerOptions = {}) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID}});
  LoggingService.getInstance().initialize({level: 'fatal'});
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piggyback-begin-'));
  const {tables, partitions, servicesRows, extraEngineOptions = {}} = worldSpec;
  const systemCache = createMockSystemCache(tables, partitions, servicesRows);
  const gateway = createTransactionPersistenceGateway();
  const tableByName = new Map(tables.map((t) => [t.table_name, t]));
  const services = new Map();
  for (const part of partitions) {
    const tableDef = tableByName.get(part.table_name);
    const svc = await startRealLeaderPartition(tmpDir, {
      partitionId: part.partition_id,
      tableName: part.table_name,
      systemCache,
      nodeId: part.service_node_id ?? NODE_ID,
      keyRange: {start: part.partition_key_start ?? null, end: part.partition_key_end ?? null},
      schema: tableDef?.schema ?? SIMPLE_SCHEMA,
    });
    services.set(part.partition_id, svc);
  }
  const deliveries = [];
  const messageRouter = {
    async deliver(address, message) {
      const partitionId = address.split('/')[2];
      const copy = structuredClone(message);
      deliveries.push({address, partitionId, message: copy});
      if (typeof routerOptions.intercept === 'function') {
        const intercepted = await routerOptions.intercept(partitionId, copy, services, address);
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
    ...extraEngineOptions,
  });
  engine.transactionCoordinator.sleep = async () => {};
  engine.transactionCoordinator.logger = QUIET_LOGGER;
  try {
    return await run({engine, gateway, services, deliveries, partitions, systemCache});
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

async function withMultiPartitionWorld(tableNames, run, routerOptions = {}) {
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
  return withCustomMultiPartitionWorld({tables, partitions, servicesRows}, run, routerOptions);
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

test('Regression: cross-partition UNIQUE violation before delivery does not strand participant and allows COMMIT', async () => {
  const uniqueUsersSchema = {
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'email', type: 'TEXT', unique: true},
    ],
    primaryKey: ['id'],
    tableConstraints: [],
  };
  const tables = [{
    table_id: 'users',
    table_name: 'users',
    primaryKey: 'id',
    partition_key: 'id',
    partition_key_type: 'TEXT',
    active_partition_version: 1,
    schema: uniqueUsersSchema,
  }];
  const partitions = [
    {
      partition_id: 'users-p1',
      table_id: 'users',
      table_name: 'users',
      partition_key_start: null,
      partition_key_end: 'm',
      partition_version: 1,
      leader_node_id: NODE_ID,
    },
    {
      partition_id: 'users-p2',
      table_id: 'users',
      table_name: 'users',
      partition_key_start: 'm',
      partition_key_end: null,
      partition_version: 1,
      leader_node_id: NODE_ID,
    },
  ];
  const servicesRows = partitions.map((p) => ({
    service_id: `${p.partition_id}-r1`,
    service_type: 'partition',
    partition_id: p.partition_id,
    node_id: NODE_ID,
    raft_role: 'leader',
    address: `${NODE_ID}/partition/${p.partition_id}`,
    status: 'active',
  }));

  await withCustomMultiPartitionWorld(
    {tables, partitions, servicesRows},
    async ({engine, services, deliveries}) => {
    // Seed existing row on users-p1 outside transaction
      assert.equal((await engine.executeQuery(
        'INSERT INTO users (id, email) VALUES (?, ?)', ['a1', 'taken@example.com'],
      )).success, true);

      deliveries.length = 0;
      const sessionId = 'cross-part-unique-tx';
      const begun = await engine.executeQuery('BEGIN', [], {sessionId});
      assert.equal(begun.success, true);

      // Valid write on users-p1
      const firstInsert = await engine.executeQuery(
        'INSERT INTO users (id, email) VALUES (?, ?)', ['b1', 'fresh@example.com'], {sessionId},
      );
      assert.equal(firstInsert.success, true, firstInsert.error);

      // Cross-partition UNIQUE violation targeting users-p2: fails in coordinator check before QUERY reaches users-p2
      const duplicateInsert = await engine.executeQuery(
        'INSERT INTO users (id, email) VALUES (?, ?)', ['z1', 'taken@example.com'], {sessionId},
      );
      assert.equal(duplicateInsert.success, false, 'duplicate email across partitions must fail');
      assert.match(String(duplicateInsert.error || ''), /UNIQUE/iu);

      // Client catches the error and commits: users-p2 must NOT be stranded without an active session
      const committed = await engine.executeQuery('COMMIT', [], {
        sessionId,
        expectedTransactionId: begun.transactionId,
      });
      assert.equal(committed.success, true, committed.error);

      // Verify exact committed state on both partitions
      assert.deepEqual(
        services.get('users-p1').db.prepare('SELECT id, email FROM users ORDER BY id').all(),
        [
          {id: 'a1', email: 'taken@example.com'},
          {id: 'b1', email: 'fresh@example.com'},
        ],
      );
      assert.deepEqual(
        services.get('users-p2').db.prepare('SELECT id, email FROM users ORDER BY id').all(),
        [],
      );
    });
});

test('Regression: GSI pre-delivery failure does not strand base or index participants and allows COMMIT', async () => {
  const accountsSchema = {
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'email', type: 'TEXT'},
    ],
    primaryKey: ['id'],
    tableConstraints: [],
  };
  const indexSchema = {
    columns: [
      {name: 'email', type: 'TEXT', primaryKey: true},
      {name: 'id', type: 'TEXT', primaryKey: true},
    ],
    primaryKey: ['email', 'id'],
    tableConstraints: [],
  };
  const tables = [
    {
      table_id: 'accounts',
      table_name: 'accounts',
      primaryKey: 'id',
      partition_key: 'id',
      partition_key_type: 'TEXT',
      active_partition_version: 1,
      schema: accountsSchema,
    },
    {
      table_id: '__idx_accounts_email',
      table_name: '__idx_accounts_email',
      primaryKey: ['email', 'id'],
      partition_key: 'email',
      partition_key_type: 'TEXT',
      active_partition_version: 1,
      schema: indexSchema,
    },
  ];
  const partitions = [
    {
      partition_id: 'accounts-p1',
      table_id: 'accounts',
      table_name: 'accounts',
      partition_key_start: null,
      partition_key_end: 'm',
      partition_version: 1,
      leader_node_id: NODE_ID,
    },
    {
      partition_id: 'accounts-p2',
      table_id: 'accounts',
      table_name: 'accounts',
      partition_key_start: 'm',
      partition_key_end: null,
      partition_version: 1,
      leader_node_id: NODE_ID,
    },
    {
      partition_id: 'idx-p1',
      table_id: '__idx_accounts_email',
      table_name: '__idx_accounts_email',
      partition_key_start: null,
      partition_key_end: 'm',
      partition_version: 1,
      leader_node_id: NODE_ID,
    },
    {
      partition_id: 'idx-p2',
      table_id: '__idx_accounts_email',
      table_name: '__idx_accounts_email',
      partition_key_start: 'm',
      partition_key_end: null,
      partition_version: 1,
      leader_node_id: NODE_ID,
    },
  ];
  const servicesRows = partitions.map((p) => ({
    service_id: `${p.partition_id}-r1`,
    service_type: 'partition',
    partition_id: p.partition_id,
    node_id: NODE_ID,
    raft_role: 'leader',
    address: `${NODE_ID}/partition/${p.partition_id}`,
    status: 'active',
  }));

  let failFirstIndexOp = false;
  const activeIndex = {
    indexId: 'idx_accounts_email-gen1',
    indexName: 'idx_accounts_email',
    tableName: 'accounts',
    datasetName: '__idx_accounts_email',
    columnNames: ['email'],
    state: 'READ_WRITE',
    isGlobal: true,
    generation: 1,
  };
  const fakeCoordinator = {
    getIndexesForTable: (tableName) => (tableName === 'accounts' ? [activeIndex] : []),
    resolveTableSchema: () => ({basePrimaryKeyColumns: ['id']}),
    _recordWriteMetric() {},
    writeMaintenance: {
      getActiveIndexesForTable: (tableName) => (tableName === 'accounts' ? [activeIndex] : []),
      planInsertMaintenance: ({insertedRows}) => {
        const operations = [];
        const enlistedIndexPartitions = [];
        for (const afterRow of insertedRows || []) {
          const indexPartitionId = afterRow.email < 'm' ? 'idx-p1' : 'idx-p2';
          if (!enlistedIndexPartitions.includes(indexPartitionId)) {
            enlistedIndexPartitions.push(indexPartitionId);
          }
          operations.push({
            indexPartitionId,
            datasetName: '__idx_accounts_email',
            sql: 'INSERT INTO "__idx_accounts_email" ("email", "id") VALUES (?, ?)',
            params: [afterRow.email, afterRow.id],
          });
        }
        return {operations, enlistedIndexPartitions};
      },
    },
  };
  const fakeIndexService = {
    initialized: false,
    globalIndexCoordinator: fakeCoordinator,
    getGlobalIndexCoordinator: () => fakeCoordinator,
  };

  await withCustomMultiPartitionWorld(
    {tables, partitions, servicesRows, extraEngineOptions: {indexService: fakeIndexService}},
    async ({engine, services}) => {
      const sessionId = 'gsi-pre-delivery-tx';
      const begun = await engine.executeQuery('BEGIN', [], {sessionId});
      assert.equal(begun.success, true);

      // 1. Insert row on accounts-p1 (also stages idx-p1) -> succeeds
      const ins1 = await engine.executeQuery(
        'INSERT INTO accounts (id, email) VALUES (?, ?)', ['a1', 'alice@example.com'], {sessionId},
      );
      assert.equal(ins1.success, true, ins1.error);

      // 2. Multi-row INSERT spanning accounts-p1 + accounts-p2 and idx-p1 + idx-p2,
      // where the first sequential index op on idx-p1 fails before idx-p2 is ever contacted!
      failFirstIndexOp = true;
      const ins2 = await engine.executeQuery(
        'INSERT INTO accounts (id, email) VALUES (?, ?), (?, ?)',
        ['b1', 'bob@example.com', 'z1', 'zoe@example.com'],
        {sessionId},
      );
      failFirstIndexOp = false;
      assert.equal(ins2.success, false, 'failed index op must fail statement');

      // 3. Client catches error and commits: idx-p2 (and accounts-p2) must NOT be stranded
      const committed = await engine.executeQuery('COMMIT', [], {
        sessionId,
        expectedTransactionId: begun.transactionId,
      });
      assert.equal(committed.success, true, committed.error);
      assert.ok(
        services.get('accounts-p1').db.prepare('SELECT id FROM accounts WHERE id = ?').get('a1'),
        'committed transaction preserved first staged row',
      );
    },
    {
      intercept: async (partitionId, copy) => {
        if (failFirstIndexOp && partitionId === 'idx-p1' &&
            copy.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY) {
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            error: 'simulated sequential index staging failure on idx-p1',
            errorCode: 'SQLITE_CONSTRAINT',
            failureCode: CODE.STATEMENT_FAILED,
            partitionId,
          });
        }
        return undefined;
      },
    },
  );
});

test('Regression: SELECT ... FOR UPDATE with subquery / LIMIT 0 does not strand participant on COMMIT', async () => {
  await withMultiPartitionWorld(['left_t', 'right_t'], async ({engine, services, deliveries}) => {
    assert.equal((await engine.executeQuery(
      'INSERT INTO left_t (id, balance, note) VALUES (?, ?, ?)', ['a1', 10, 'l'],
    )).success, true);
    assert.equal((await engine.executeQuery(
      'INSERT INTO right_t (id, balance, note) VALUES (?, ?, ?)', ['a1', 20, 'r'],
    )).success, true);

    deliveries.length = 0;
    const sessionId = 'subquery-for-update-tx';
    const begun = await engine.executeQuery('BEGIN', [], {sessionId});
    assert.equal(begun.success, true);

    // 1. Subquery locking read where outer table is pruned empty while subquery table has 1 partition:
    // canDeferSelectBegin must return false so right_t-p2 is not stranded without an active session.
    const subSelect = await engine.executeQuery(
      'SELECT id, balance FROM left_t WHERE id = ? AND id = ? AND id IN (SELECT id FROM right_t) FOR UPDATE',
      ['a1', 'b2'],
      {sessionId},
    );
    assert.equal(subSelect.success, true, subSelect.error);
    assert.deepEqual(subSelect.rows, []);

    // 2. LIMIT 0 locking read on single partition must also commit cleanly without stranding.
    const limitZeroSelect = await engine.executeQuery(
      'SELECT id FROM right_t LIMIT 0 FOR UPDATE',
      [],
      {sessionId},
    );
    assert.equal(limitZeroSelect.success, true, limitZeroSelect.error);
    assert.deepEqual(limitZeroSelect.rows, []);

    // COMMIT must succeed cleanly without NOT_ACTIVE on any enlisted participant
    const committed = await engine.executeQuery('COMMIT', [], {
      sessionId,
      expectedTransactionId: begun.transactionId,
    });
    assert.equal(committed.success, true, committed.error);
    assert.equal(hasParticipantSession(services.get('left_t-p1')), false);
    assert.equal(hasParticipantSession(services.get('right_t-p2')), false);
  });
});

test('Regression: follower LEADER_REDIRECT -> 4 CUTOVER_PAUSED replies -> success on transactional read with implicitBegin', async () => {
  const remoteLeaderNodeId = 'remote-leader-node';
  const followerAddress = 'follower-node/partition/warehouse-p1';
  const leaderAddress = `${remoteLeaderNodeId}/partition/warehouse-p1`;
  const tables = [{
    table_id: 'warehouse',
    table_name: 'warehouse',
    primaryKey: 'id',
    active_partition_version: 1,
    schema: SIMPLE_SCHEMA,
  }];
  const partitions = [{
    partition_id: 'warehouse-p1',
    table_id: 'warehouse',
    table_name: 'warehouse',
    partition_key_start: null,
    partition_key_end: null,
    partition_version: 1,
    leader_node_id: 'follower-node',
    service_node_id: remoteLeaderNodeId,
  }];
  // Stale cache only knows follower-node as leader until leadership update converges
  const servicesRows = [
    {
      service_id: 'warehouse-p1-r-stale',
      service_type: 'partition',
      partition_id: 'warehouse-p1',
      node_id: 'follower-node',
      raft_role: 'leader',
      address: followerAddress,
      status: 'active',
    },
  ];

  let interceptReads = false;
  let redirectCount = 0;
  let cutoverPausedReplies = 0;

  await withCustomMultiPartitionWorld(
    {tables, partitions, servicesRows},
    async ({engine, services, deliveries, systemCache}) => {
      // Seed directly via real leader PartitionService so queryExecutor has NO cached leader affinity
      const leaderSvc = services.get('warehouse-p1');
      const seeded = await leaderSvc.handleApplicationMessage({
        type: PARTITION_SERVICE_MESSAGE_TYPE.QUERY,
        sql: 'INSERT INTO warehouse (id, balance, note) VALUES (?, ?, ?)',
        params: ['w1', 1000, 'seed'],
      });
      assert.equal(seeded.success, true, seeded.error);

      deliveries.length = 0;
      const sessionId = 'redirect-cutover-read-tx';
      const begun = await engine.executeQuery('BEGIN', [], {sessionId});
      assert.equal(begun.success, true);

      raiseParticipantCutoverPause(leaderSvc);
      interceptReads = true;

      const readRes = await engine.executeQuery(
        'SELECT id, balance FROM warehouse WHERE id = ?',
        ['w1'],
        {sessionId, timeoutMs: 5000},
      );
      interceptReads = false;

      assert.equal(readRes.success, true, readRes.error);
      assert.deepEqual(readRes.rows, [{id: 'w1', balance: 1000}]);
      assert.equal(cutoverPausedReplies, 4,
        'transactional read must survive 4 redirected CUTOVER_PAUSED replies (> default 3 read attempt limit)');
      assert.ok(redirectCount >= 5, `expected >= 5 follower redirects, observed ${redirectCount}`);
      assert.equal(
        deliveries.filter((d) => d.message.operation === QUERY_OPERATION.BEGIN).length,
        0,
        '0 separate BEGIN RPCs across redirected CUTOVER_PAUSED retries',
      );

      // Cache converges to the real leader before COMMIT releases the read-only session
      systemCache.services.push({
        service_id: 'warehouse-p1-r1',
        service_type: 'partition',
        partition_id: 'warehouse-p1',
        node_id: remoteLeaderNodeId,
        raft_role: 'leader',
        address: leaderAddress,
        status: 'active',
      });
      const committed = await engine.executeQuery('COMMIT', [], {
        sessionId,
        expectedTransactionId: begun.transactionId,
      });
      assert.equal(committed.success, true, committed.error);
    },
    {
      intercept: async (partitionId, copy, services, address) => {
        if (address === followerAddress && copy.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY) {
          if (interceptReads) {
            redirectCount += 1;
          }
          return buildDeliveryEnvelope({acknowledged: true}, {
            success: false,
            error: 'Not leader',
            errorCode: 'NOT_LEADER',
            redirect: 'LEADER_REDIRECT',
            isLeader: false,
            leaderAddress,
            leaderNodeId: remoteLeaderNodeId,
            partitionId,
          });
        }
        if (interceptReads && address === leaderAddress &&
            copy.type === PARTITION_SERVICE_MESSAGE_TYPE.QUERY &&
            copy[PARTICIPANT_IMPLICIT_BEGIN_FIELD] === true) {
          const svc = services.get(partitionId);
          if (cutoverPausedReplies >= 4) {
            await resumeFixtureParticipantAdmission(svc);
          }
          const answer = await svc.handleApplicationMessage(copy);
          if (answer?.failureCode === CODE.CUTOVER_PAUSED) {
            cutoverPausedReplies += 1;
          }
          return buildDeliveryEnvelope({acknowledged: true}, answer);
        }
        return undefined;
      },
    },
  );
});
