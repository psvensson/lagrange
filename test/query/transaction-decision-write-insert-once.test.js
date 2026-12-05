/**
 * Quest transaction-decision-write-certified-single-row.
 *
 * W-S4: the decision write is insert-once through the production write path.
 * The persistence method, the control-plane gateway's mutation submission and
 * outcome classifier, the CDC integration service's UPDATE and the SQL engine
 * that maps the partition's answer to a count are the production owners; the
 * partition is one SQLite database holding sql_transactions' production schema
 * that answers in the partition write answer's shapes (a counted answer, a
 * settled replay of the loser's own write, an answer with no count). NOT
 * exercised: Raft replication of the decision UPDATE and committed-statement
 * replay.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {CDCIntegrationService} from '../../src/cdc/cdc-integration-service.js';
import {
  ControlPlaneSystemTableGateway,
} from '../../src/control-plane/control-plane-system-table-gateway.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {TABLES} from '../../src/constants/index.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {generateCreateTableSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {getSchemaByTableName} from '../../src/bootstrap/system-table-schemas-constants.js';
import {PARTITION_SETTLED_REPLAY} from
  '../../src/partition/partition-committed-statement-outcome-constants.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {buildTransactionDecisionRecord, recordTransactionDecision} from
  '../../src/query/distributed/distributed-transaction-decision.js';
import {TRANSACTION_DECISION_RECORDING} from
  '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {participantSetTextOf} from
  '../../src/query/distributed/distributed-transaction-participant-manifest.js';
import {createSqlitePartitionSqlEngine} from '../helpers/sqlite-partition-sql-engine.js';
import {createTransactionPersistenceGateway} from
  '../test-helpers/transaction-persistence-gateway.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';

const quietLogger = {debug() {}, info() {}, warn() {}, error() {}};
const COORDINATOR_PARTITION = 'sql_transactions-p1';
const TRANSACTION_ID = 'ws4000000000000000000000000000x';
const SESSION_ID = 'session-ws4';
const EPOCH = 7;
const PARTICIPANTS = Object.freeze(['t0-p1', 't1-p1']);

// The partition write answers the persistence path can meet for the decision
// UPDATE, each from the partition's own answer shapes (PARTITION_SETTLED_REPLAY
// names the replay states; a settled replay of an ordinary statement answers
// the count its first answer retained).
const ANSWER = Object.freeze({
  COUNTED: 'counted',
  REPLAY: 'settled replay of the statement\'s own retained answer',
  UNCOUNTED: 'no count',
});

function answerOf(kind, changes) {
  switch (kind) {
  case ANSWER.COUNTED:
    return {success: true, rows: [], changes};
  case ANSWER.REPLAY:
    return {success: true, rows: [], changes, lastInsertRowid: 0, logIndex: 11,
      replayOfLogIndex: 11, settledReplay: PARTITION_SETTLED_REPLAY.OUTCOME_RETAINED};
  default:
    return {success: true, rows: []};
  }
}

// `prepared` false is a recovery's transaction: it holds no prepared digests.
function transactionOf(prepared = true) {
  return {transactionId: TRANSACTION_ID, participants: new Map(PARTICIPANTS
    .map((partitionId) => [partitionId, {partitionId,
      ...(prepared ? {preparedDigest: `prepared-${partitionId}`} : {})}]))};
}

function decisionRow(decision, prepared) {
  const tx = transactionOf(prepared);
  const record = decision === null ? null : buildTransactionDecisionRecord(tx, decision);
  return {tx, row: {transaction_id: TRANSACTION_ID, session_id: SESSION_ID,
    transaction_epoch: EPOCH, timeout_deadline: 9_000_000, transaction_mode: 'EXPLICIT',
    created_at: 1, updated_at: 1,
    status: record === null ? 'PREPARING' : 'ROLLING_BACK',
    participant_set_state: 'FROZEN',
    participant_set_text: participantSetTextOf(TRANSACTION_ID, PARTICIPANTS),
    commit_mode: 'TWO_PHASE_COMMIT', frozen_participant_count: PARTICIPANTS.length,
    decision: record?.decision ?? null, decision_text: record?.decisionText ?? null,
    decision_digest: record?.decisionDigest ?? null}};
}

// The decision write's path from the persistence method to a partition answer
// of `kind`, over a partition holding `recorded` (null, COMMIT or ROLLBACK).
function decisionWritePath(t, {kind, recorded, undelivered = false, recordedPrepared = true}) {
  const config = ConfigurationManager.getInstance();
  if (!config.isInitialized()) config.initialize();
  const table = {name: TABLES.SQL_TRANSACTIONS, primaryKey: 'transaction_id',
    ddl: generateCreateTableSQL(getSchemaByTableName(TABLES.SQL_TRANSACTIONS))};
  const partition = {partition_id: COORDINATOR_PARTITION, partition_key_start: null,
    partition_key_end: null, partition_key_type: 'TEXT'};
  const sql = createSqlitePartitionSqlEngine({table, partitions: [partition]});
  t.after(() => sql.close());
  const store = createTransactionPersistenceGateway({
    db: sql.databases.get(COORDINATOR_PARTITION)});
  const seeded = decisionRow(recorded, recordedPrepared);
  store.seed(TABLES.SQL_TRANSACTIONS, seeded.row);

  const writes = [];
  const router = sql.engine.messageRouter;
  const deliver = router.deliver.bind(router);
  router.deliver = async (address, message) => {
    const isUpdate = /^\s*UPDATE\b/iu.test(message.sql ?? '');
    if (isUpdate && undelivered) {
      // The partition answers the decision UPDATE without having applied it.
      writes.push({sql: message.sql, changes: undefined});
      return buildDeliveryEnvelope({acknowledged: true}, answerOf(kind, undefined));
    }
    const delivered = await deliver(address, message);
    if (!isUpdate) return delivered;
    const changes = delivered.answer.changes;
    writes.push({sql: message.sql, changes});
    return buildDeliveryEnvelope({acknowledged: true}, answerOf(kind, changes));
  };

  const cdc = new CDCIntegrationService({nodeId: 'ws4-node', sqlQueryEngine: sql.engine});
  const gateway = new ControlPlaneSystemTableGateway({nodeId: 'ws4-node',
    cdcIntegrationService: cdc});
  const reads = [];
  gateway.readAuthoritativeRows = async (...args) => {
    reads.push(args[1]);
    return store.readAuthoritativeRows(...args);
  };
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger: quietLogger, controlPlaneSystemTableGateway: gateway,
    autoStartDistributedTransactionRecovery: false, migrationAutoWire: false});
  t.after(() => engine.shutdown());
  return {engine, store, writes, reads, gateway, tx: seeded.tx, row: seeded.row, cdc};
}

function lateCommitRecord({tx, row}) {
  return {...buildTransactionDecisionRecord(tx, 'COMMIT'), sessionId: row.session_id,
    transactionEpoch: row.transaction_epoch, participantSetText: row.participant_set_text};
}

function storedDecision(store) {
  const [row] = store.rows(TABLES.SQL_TRANSACTIONS);
  return {decision: row.decision, digest: row.decision_digest, status: row.status};
}

test('W-S4 control: the decision write over the real path records COMMIT on an ' +
  'undecided row', async (t) => {
  const path = decisionWritePath(t, {kind: ANSWER.COUNTED, recorded: null});
  await path.engine.persistDistributedTransactionDecision(lateCommitRecord(path));
  assert.deepEqual(path.writes.map((write) => write.changes), [1]);
  assert.equal(storedDecision(path.store).decision, 'COMMIT');
});

for (const kind of Object.values(ANSWER)) {
  test(`W-S4: a COMMIT write over a recorded ROLLBACK is refused (${kind})`,
    async (t) => {
      const path = decisionWritePath(t, {kind, recorded: 'ROLLBACK'});
      const before = storedDecision(path.store);
      await assert.rejects(
        () => path.engine.persistDistributedTransactionDecision(lateCommitRecord(path)),
        (error) => error.errorCode === QUERY_ERROR_CODE.TRANSACTION_DECISION_RECORDED ||
          error.code === QUERY_ERROR_CODE.TRANSACTION_DECISION_RECORDED);
      assert.deepEqual(path.writes.map((write) => write.changes), [0],
        'the guarded UPDATE changed no row');
      assert.deepEqual(storedDecision(path.store), before);
    });
}

for (const kind of Object.values(ANSWER)) {
  test(`W-S4: the writer that loses follows the recorded ROLLBACK (${kind})`, async (t) => {
    const path = decisionWritePath(t, {kind, recorded: 'ROLLBACK'});
    const tx = {transactionId: TRANSACTION_ID, sessionId: path.row.session_id,
      transactionEpoch: path.row.transaction_epoch,
      participantSetText: path.row.participant_set_text, participants: path.tx.participants,
      decision: null};
    await recordTransactionDecision(path.engine.transactionCoordinator, tx, 'COMMIT');
    assert.equal(tx.decision?.decision, 'ROLLBACK',
      'the coordinator holds the recorded decision, not the one it attempted');
  });
}

function unreadableRow(path) {
  path.gateway.readAuthoritativeRows = async () => ({success: false});
}

function persistErrorCode(error) {
  return error.errorCode ?? error.code;
}

test('a certified single-row write is recorded without reading the row back ' +
  '(counted, and the settled replay of the writer\'s own write)', async (t) => {
  for (const kind of [ANSWER.COUNTED, ANSWER.REPLAY]) {
    const path = decisionWritePath(t, {kind, recorded: null});
    await path.engine.persistDistributedTransactionDecision(lateCommitRecord(path));
    assert.deepEqual(path.writes.map((write) => write.changes), [1], kind);
    assert.equal(path.reads.length, 0, `${kind}: no row read`);
    assert.equal(storedDecision(path.store).decision, 'COMMIT', kind);
  }
});

test('an answer with no count on a first write is recorded when the row then ' +
  'shows this writer\'s digest', async (t) => {
  const path = decisionWritePath(t, {kind: ANSWER.UNCOUNTED, recorded: null});
  const record = lateCommitRecord(path);
  await path.engine.persistDistributedTransactionDecision(record);
  assert.equal(path.reads.length, 1, 'the row was read back once');
  assert.equal(storedDecision(path.store).digest, record.decisionDigest);
});

test('an answer with no count over this writer\'s own recorded decision is ' +
  'accepted', async (t) => {
  const path = decisionWritePath(t, {kind: ANSWER.UNCOUNTED, recorded: 'COMMIT'});
  await path.engine.persistDistributedTransactionDecision(lateCommitRecord(path));
  assert.deepEqual(path.writes.map((write) => write.changes), [0]);
  assert.equal(path.reads.length, 1);
});

test('an answer with no count and an unreadable row fails typed and the ' +
  'writer does not hold or fan out a decision', async (t) => {
  const path = decisionWritePath(t, {kind: ANSWER.UNCOUNTED, recorded: null});
  unreadableRow(path);
  await assert.rejects(
    () => path.engine.persistDistributedTransactionDecision(lateCommitRecord(path)),
    (error) => persistErrorCode(error) === QUERY_ERROR_CODE.TRANSACTION_STATE_PERSIST_FAILED);
  const tx = {transactionId: TRANSACTION_ID, sessionId: path.row.session_id,
    transactionEpoch: path.row.transaction_epoch,
    participantSetText: path.row.participant_set_text, participants: path.tx.participants,
    decision: null};
  const outcome = await recordTransactionDecision(
    path.engine.transactionCoordinator, tx, 'COMMIT');
  assert.equal(outcome, TRANSACTION_DECISION_RECORDING.IN_DOUBT);
  assert.equal(tx.decision, null, 'no decision is held, so none is sent to a participant');
});

test('an answer with no count over an undecided row is not a recorded decision',
  async (t) => {
    const path = decisionWritePath(t,
      {kind: ANSWER.UNCOUNTED, recorded: null, undelivered: true});
    await assert.rejects(
      () => path.engine.persistDistributedTransactionDecision(lateCommitRecord(path)),
      (error) => persistErrorCode(error) === QUERY_ERROR_CODE.TRANSACTION_STATE_PERSIST_FAILED);
    assert.equal(storedDecision(path.store).decision, null);
  });

test('an answer with no count over the same decision recorded with another digest ' +
  'is refused and the loser follows the recorded record', async (t) => {
  // A recovery's ROLLBACK (no prepared digests) was recorded first; the
  // coordinator's ROLLBACK carries its prepared digests, so the digests differ.
  const path = decisionWritePath(t,
    {kind: ANSWER.UNCOUNTED, recorded: 'ROLLBACK', recordedPrepared: false});
  const own = buildTransactionDecisionRecord(transactionOf(), 'ROLLBACK');
  const recordedDigest = storedDecision(path.store).digest;
  assert.notEqual(own.decisionDigest, recordedDigest);
  const write = {...own, sessionId: path.row.session_id,
    transactionEpoch: path.row.transaction_epoch,
    participantSetText: path.row.participant_set_text};
  await assert.rejects(
    () => path.engine.persistDistributedTransactionDecision(write),
    (error) => persistErrorCode(error) === QUERY_ERROR_CODE.TRANSACTION_DECISION_RECORDED);
  assert.equal(storedDecision(path.store).digest, recordedDigest);
  const tx = {transactionId: TRANSACTION_ID, sessionId: path.row.session_id,
    transactionEpoch: path.row.transaction_epoch,
    participantSetText: path.row.participant_set_text,
    participants: transactionOf().participants, decision: null};
  const outcome = await recordTransactionDecision(
    path.engine.transactionCoordinator, tx, 'ROLLBACK');
  assert.equal(outcome, TRANSACTION_DECISION_RECORDING.RECORDED);
  assert.equal(tx.decision.decisionDigest, recordedDigest,
    'the loser holds the recorded record, not its own');
  assert.notEqual(tx.decision.decisionDigest, own.decisionDigest);
});

test('an answer with no count and a read-back that throws fails typed with the ' +
  'read\'s error as cause; the recorder is in doubt and holds no decision', async (t) => {
  const path = decisionWritePath(t, {kind: ANSWER.UNCOUNTED, recorded: null});
  const readError = new Error('read transport down');
  path.gateway.readAuthoritativeRows = async () => {
    throw readError;
  };
  await assert.rejects(
    () => path.engine.persistDistributedTransactionDecision(lateCommitRecord(path)),
    (error) => persistErrorCode(error) === QUERY_ERROR_CODE.TRANSACTION_STATE_PERSIST_FAILED &&
      error.cause === readError);
  const tx = {transactionId: TRANSACTION_ID, sessionId: path.row.session_id,
    transactionEpoch: path.row.transaction_epoch,
    participantSetText: path.row.participant_set_text, participants: path.tx.participants,
    decision: null};
  const outcome = await recordTransactionDecision(
    path.engine.transactionCoordinator, tx, 'COMMIT');
  assert.equal(outcome, TRANSACTION_DECISION_RECORDING.IN_DOUBT);
  assert.equal(tx.decision, null);
});
