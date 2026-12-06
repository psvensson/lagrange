/**
 * Recovery discovery from the engine's own local replica of
 * `sql_transactions` (lever 1 of the 2026-11-28 OLTP programme: coordinator
 * rows no longer propagate to every node's cache).
 *
 * Each test seeds BOTH inputs a discovery could read - the engine's system
 * cache (what a cache-fed discovery reads) and a local replica of the
 * coordinator table (what the local-replica discovery reads) - with the same
 * rows, so one file states the same claim against either source. Discovery
 * is a hint: whatever it finds, recovery re-reads the owner (the gateway's
 * authoritative read) before any stage.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {TABLES} from '../../src/constants/index.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {buildTransactionDecisionRecord} from
  '../../src/query/distributed/distributed-transaction-decision.js';
import {participantSetTextOf} from
  '../../src/query/distributed/distributed-transaction-participant-manifest.js';
import {
  RECOVERY_DECIDED_TAKEOVER_GRACE_MS,
  RECOVERY_SWEEP_DEFAULT_INTERVAL_MS,
} from '../../src/query/distributed/distributed-transaction-coordinator-constants.js';
import {
  coordinatorReplicaOf,
  coordinatorTableDb,
  hostedCoordinatorReplicasOf,
  insertCoordinatorRows,
} from '../test-helpers/coordinator-table-replica-fixture.js';
import {createTransactionPersistenceGateway} from
  '../test-helpers/transaction-persistence-gateway.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';

const NOW = 1_000_000;
const PARTS = Object.freeze(['t0-p1', 't1-p1', 't2-p1', 't3-p1', 't4-p1']);
const quietLogger = {debug() {}, info() {}, warn() {}, error() {}};

function idOf(prefix, index) {
  return `${prefix}${String(index).padStart(31 - prefix.length, '0')}x`;
}

// The periodic passes that first observe a decided row and leave it to its
// coordinator for the takeover grace (Quest recovery-decided-takeover-deferral):
// what each swept.
async function observeDecidedRows(coordinator) {
  const swept = [];
  for (let pass = 0; pass < Math.ceil(RECOVERY_DECIDED_TAKEOVER_GRACE_MS /
    coordinator.recoverySweepIntervalMs); pass += 1) {
    swept.push((await coordinator.runRecoverySweep()).swept);
  }
  return swept;
}

// A durable sql_transactions row in the shape the coordinator writes:
// `decided` rows carry a canonical decision record over `parts`.
function transactionRow(id, {status, decided = null, parts = PARTS,
  deadline = NOW - 1, sessionId = `session-${id.slice(0, 8)}`} = {}) {
  const base = {transaction_id: id, session_id: sessionId, transaction_epoch: 7,
    timeout_deadline: deadline, transaction_mode: 'EXPLICIT', created_at: 1,
    updated_at: 1};
  if (decided === null) {
    return {...base, status, participant_set_state: 'OPEN',
      participant_set_text: participantSetTextOf(id, []), commit_mode: 'NOT_SELECTED',
      frozen_participant_count: 0, decision: null, decision_text: null,
      decision_digest: null};
  }
  const record = buildTransactionDecisionRecord({transactionId: id,
    participants: new Map(parts.map((partitionId) => [partitionId,
      {partitionId, preparedDigest: `prepared-${partitionId}`}]))}, decided);
  return {...base, status, participant_set_state: 'FROZEN',
    participant_set_text: participantSetTextOf(id, parts),
    commit_mode: 'TWO_PHASE_COMMIT', frozen_participant_count: parts.length,
    decision: record.decision, decision_text: record.decisionText,
    decision_digest: record.decisionDigest};
}

function participantRows(id, status, parts = PARTS) {
  return parts.map((partitionId) => ({participant_id: `${id}:${partitionId}`,
    transaction_id: id, partition_id: partitionId, status,
    prepared_digest: `prepared-${partitionId}`, prepare_index: 3, prepare_term: 1,
    created_at: 1, updated_at: 2}));
}

// The cache a cache-fed discovery reads, holding the same rows.
function cacheWith(transactions, participants = []) {
  const cache = new SystemTableCache();
  for (const row of transactions) {
    cache.applySystemTableChange(TABLES.SQL_TRANSACTIONS, 'INSERT', row);
  }
  for (const row of participants) {
    cache.applySystemTableChange(TABLES.SQL_TRANSACTION_PARTICIPANTS, 'INSERT', row);
  }
  return cache;
}

function engineOf(t, {gateway, replicas = [], cache = new SystemTableCache(),
  logger = quietLogger}) {
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    logger, controlPlaneSystemTableGateway: gateway, systemCache: cache,
    cdcIntegrationService: hostedCoordinatorReplicasOf(replicas),
    autoStartDistributedTransactionRecovery: false, nowFn: () => NOW,
    migrationAutoWire: false});
  engine.transactionCoordinator.now = () => NOW;
  t.after(() => engine.shutdown());
  return engine;
}

function recordParticipantRequests(coordinator) {
  const calls = [];
  coordinator.commitParticipant = async (_session, partition, request) => {
    calls.push({op: 'COMMIT', partition, transactionId: request?.transactionId});
  };
  coordinator.rollbackParticipant = async (_session, partition, request) => {
    calls.push({op: 'ROLLBACK', partition, transactionId: request?.transactionId});
  };
  return calls;
}

function countAuthoritativeReads(gateway) {
  const reads = [];
  const read = gateway.readAuthoritativeRows.bind(gateway);
  gateway.readAuthoritativeRows = async (tableName, sql, params, options) => {
    reads.push({tableName, params});
    return read(tableName, sql, params, options);
  };
  return reads;
}

// Rows a discovery pass examines: what the replica's connection returned for
// sql_transactions and what the cache handed out for the coordinator tables.
function countExaminedRows(db, cache) {
  const counter = {rows: 0};
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const statement = prepare(sql);
    if (!String(sql).includes(TABLES.SQL_TRANSACTIONS)) return statement;
    const all = statement.all.bind(statement);
    return new Proxy(statement, {get(target, key) {
      if (key === 'all') {
        return (...args) => {
          const rows = all(...args);
          counter.rows += rows.length;
          return rows;
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }});
  };
  const getAll = cache.getAll.bind(cache);
  cache.getAll = (tableName) => {
    const rows = getAll(tableName);
    if (tableName === TABLES.SQL_TRANSACTIONS ||
        tableName === TABLES.SQL_TRANSACTION_PARTICIPANTS) {
      counter.rows += rows.length;
    }
    return rows;
  };
  return counter;
}

function timedPass(engine) {
  const started = process.hrtime.bigint();
  const payload = engine.loadDistributedTransactionRecoveryState();
  return {payload, ms: Number(process.hrtime.bigint() - started) / 1e6};
}

test('W3: one discovery pass examines the open rows only, never the history of ' +
  'terminal transactions', async (t) => {
  const open = Array.from({length: 5}, (_, index) =>
    transactionRow(idOf('open', index), {status: 'COMMITTING', decided: 'COMMIT'}));
  const results = {};
  for (const history of [0, 10_000]) {
    const terminal = Array.from({length: history}, (_, index) =>
      transactionRow(idOf('done', index), {status: 'COMMITTED', decided: 'COMMIT'}));
    const terminalParticipants = terminal.flatMap((row) =>
      participantRows(row.transaction_id, 'COMMITTED'));
    const db = coordinatorTableDb();
    t.after(() => db.close());
    insertCoordinatorRows(db, [...terminal, ...open]);
    const cache = cacheWith([...terminal, ...open], terminalParticipants);
    const gateway = createTransactionPersistenceGateway();
    t.after(() => gateway.db.close());
    const engine = engineOf(t, {gateway, cache,
      replicas: [coordinatorReplicaOf(db, {leads: true})]});
    timedPass(engine);
    const counter = countExaminedRows(db, cache);
    const {payload, ms} = timedPass(engine);
    results[history] = {examined: counter.rows, ms,
      discovered: payload.transactions.map((row) => row.transaction_id).sort()};
  }
  assert.deepEqual(results[10_000].discovered, results[0].discovered,
    'the same open rows are discovered whatever the history');
  assert.equal(results[0].discovered.length, 5);
  assert.ok(results[10_000].examined <= 5,
    `a pass examines O(open) rows, not history: examined ${results[10_000].examined}`);
  assert.ok(results[10_000].ms <= 4 * results[0].ms + 20,
    `a pass over 10,000 past transactions stays flat: ${results[10_000].ms.toFixed(1)} ms ` +
    `against ${results[0].ms.toFixed(1)} ms with none`);
});

test('W4: an engine whose node holds no replica of sql_transactions discovers ' +
  'nothing and reads no authority, whatever its cache holds', async (t) => {
  const abandoned = transactionRow(idOf('w4', 1), {status: 'COMMITTING',
    decided: 'COMMIT'});
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  gateway.seed(TABLES.SQL_TRANSACTIONS, abandoned);
  const engine = engineOf(t, {gateway, replicas: [],
    cache: cacheWith([abandoned], participantRows(abandoned.transaction_id, 'PREPARED'))});
  const reads = countAuthoritativeReads(gateway);
  const calls = recordParticipantRequests(engine.transactionCoordinator);
  const payload = engine.loadDistributedTransactionRecoveryState();
  const sweep = await engine.transactionCoordinator.runRecoverySweep();
  assert.deepEqual({discovered: payload.transactions.length, swept: sweep.swept,
    reads: reads.length, calls: calls.length},
  {discovered: 0, swept: 0, reads: 0, calls: 0});
});

test('lagging follower: a row the owner already finished is discovered from a ' +
  'stale local replica, re-read from the owner, and causes no write and no ' +
  'participant request', async (t) => {
  const id = idOf('lag', 1);
  const finished = transactionRow(id, {status: 'COMMITTED', decided: 'COMMIT'});
  const stale = {...finished, status: 'COMMITTING'};
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  gateway.seed(TABLES.SQL_TRANSACTIONS, finished);
  for (const row of participantRows(id, 'COMMITTED')) {
    gateway.seed(TABLES.SQL_TRANSACTION_PARTICIPANTS, row);
  }
  const follower = coordinatorTableDb();
  t.after(() => follower.close());
  insertCoordinatorRows(follower, [stale]);
  const engine = engineOf(t, {gateway,
    cache: cacheWith([stale], participantRows(id, 'PREPARED')),
    replicas: [coordinatorReplicaOf(follower, {leads: false})]});
  const coordinator = engine.transactionCoordinator;
  const reads = countAuthoritativeReads(gateway);
  const calls = recordParticipantRequests(coordinator);
  const mutationsBefore = gateway.mutations.length;
  assert.ok((await observeDecidedRows(coordinator)).every((swept) => swept === 0));
  const sweep = await coordinator.runRecoverySweep();
  assert.equal(sweep.swept, 1, 'the stale row is discovered');
  assert.ok(reads.length >= 1 && reads.every((read) => read.params[0] === id),
    'the owner is re-read for exactly the discovered transaction');
  assert.deepEqual({writes: gateway.mutations.length - mutationsBefore, calls},
    {writes: 0, calls: []}, 'a stale source never decides: no write, no request');
  assert.equal(gateway.rows(TABLES.SQL_TRANSACTIONS)[0].status, 'COMMITTED');
  assert.equal(coordinator.getRecoveryObligation(id), null,
    'the obligation ends once the owner shows it settled');
});

test('G3: a row that cannot be restored is reported with its transaction id on ' +
  'every pass and does not stop discovery of the other rows', async (t) => {
  const malformed = {...transactionRow(idOf('bad', 1), {status: 'COMMITTING',
    decided: 'COMMIT'}), session_id: ''};
  const good = transactionRow(idOf('good', 1), {status: 'COMMITTING',
    decided: 'COMMIT', parts: ['t0-p1']});
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  gateway.seed(TABLES.SQL_TRANSACTIONS, good);
  for (const row of participantRows(good.transaction_id, 'PREPARED', ['t0-p1'])) {
    gateway.seed(TABLES.SQL_TRANSACTION_PARTICIPANTS, row);
  }
  const db = coordinatorTableDb();
  t.after(() => db.close());
  insertCoordinatorRows(db, [malformed, good]);
  const warnings = [];
  const logger = {...quietLogger, warn: (_message, fields) => warnings.push(fields)};
  const engine = engineOf(t, {gateway, logger,
    cache: cacheWith([malformed, good],
      participantRows(good.transaction_id, 'PREPARED', ['t0-p1'])),
    replicas: [coordinatorReplicaOf(db, {leads: true})]});
  const coordinator = engine.transactionCoordinator;
  coordinator.logger = logger;
  const calls = recordParticipantRequests(coordinator);
  assert.ok((await observeDecidedRows(coordinator)).every((swept) => swept === 0));
  const first = await coordinator.runRecoverySweep();
  const second = await coordinator.runRecoverySweep();
  assert.deepEqual(calls, [{op: 'COMMIT', partition: 't0-p1',
    transactionId: good.transaction_id}], 'the restorable row is driven to its decision');
  assert.equal(first.resolved, 1);
  assert.equal(second.swept, 0);
  const refusals = warnings.filter((fields) =>
    fields?.errorCode === QUERY_ERROR_CODE.TRANSACTION_RECOVERY_INCOMPLETE);
  assert.equal(refusals.length, 2, 'the failing row is reported once per pass');
  assert.ok(refusals.every((fields) => fields.transactionId === malformed.transaction_id),
    'each report names the failing transaction');
});

test('G3: activation whose first discovery pass meets an unrestorable row still ' +
  'starts the sweep and answers its replay', async (t) => {
  const malformed = {...transactionRow(idOf('act', 1), {status: 'COMMITTING',
    decided: 'COMMIT'}), session_id: ''};
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  const db = coordinatorTableDb();
  t.after(() => db.close());
  insertCoordinatorRows(db, [malformed]);
  const engine = engineOf(t, {gateway, cache: cacheWith([malformed]),
    replicas: [coordinatorReplicaOf(db, {leads: true})]});
  let summary = null;
  let thrown = null;
  try {
    summary = await engine.activateDistributedTransactionRecovery();
  } catch (error) {
    thrown = error.errorCode ?? error.message;
  }
  assert.deepEqual({thrown, sweepRunning: engine.transactionCoordinator.recoverySweepTimer !== null,
    recovered: summary?.totalRecovered ?? null},
  {thrown: null, sweepRunning: true, recovered: 0});
});

test('readiness: a node holding no replica answers its activation replay at once, ' +
  'with nothing recovered and nothing failed', async (t) => {
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  const engine = engineOf(t, {gateway, replicas: []});
  const summary = await engine.activateDistributedTransactionRecovery();
  assert.deepEqual({total: summary.totalRecovered, failed: summary.failed},
    {total: 0, failed: 0});
});

test('Q1: a failed participant-row write leaves the transaction non-terminal, so ' +
  'status-only discovery still finds it', async (t) => {
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  const submit = gateway.submitMutation.bind(gateway);
  gateway.submitMutation = async (mutation, options) =>
    mutation.tableName === TABLES.SQL_TRANSACTION_PARTICIPANTS &&
      mutation.row?.status === 'COMMITTED' ?
      {success: false, error: 'participant row write refused'} :
      submit(mutation, options);
  const engine = engineOf(t, {gateway, replicas: []});
  const coordinator = engine.transactionCoordinator;
  coordinator.now = Date.now;
  coordinator.beginParticipant = async () => {};
  coordinator.prepareParticipant = async (_session, partitionId) => ({
    preparedDigest: `digest-${partitionId}`.padEnd(64, '0'), prepareIndex: 1,
    prepareTerm: 1});
  coordinator.commitParticipant = async () => {};
  const begun = await coordinator.begin('q1');
  assert.equal(begun.success, true);
  const written = await coordinator.executeWriteStatement('q1', {operationId: 'op-q1',
    sql: 'UPDATE t SET v = 1 WHERE id = 1', partitionIds: ['t0-p1']},
  async () => ({success: true, affectedRows: 1}));
  assert.equal(written.success, true);
  const committed = await coordinator.commit('q1').catch((error) => ({thrown: error.message}));
  const row = gateway.rows(TABLES.SQL_TRANSACTIONS)
    .find((entry) => entry.transaction_id === begun.transactionId);
  assert.notEqual(committed?.success, true, 'the COMMIT is not answered as settled');
  assert.equal(row.decision, 'COMMIT', 'the decision was recorded');
  assert.notEqual(row.status, 'COMMITTED', 'the status never reaches terminal');
  assert.notEqual(row.status, 'ROLLED_BACK');
});

test('RW4: while the owner cannot be read, a discovered transaction is held: no write, ' +
  'no participant request, the obligation retained', async (t) => {
  const id = idOf('rw4', 1);
  const decided = transactionRow(id, {status: 'COMMITTING', decided: 'COMMIT'});
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  gateway.seed(TABLES.SQL_TRANSACTIONS, decided);
  gateway.readAuthoritativeRows = async () => ({success: false, error: 'owner unreachable'});
  const replicaDb = coordinatorTableDb();
  t.after(() => replicaDb.close());
  insertCoordinatorRows(replicaDb, [decided]);
  const engine = engineOf(t, {gateway, cache: cacheWith([decided]),
    replicas: [coordinatorReplicaOf(replicaDb, {leads: true})]});
  const coordinator = engine.transactionCoordinator;
  const calls = recordParticipantRequests(coordinator);
  const mutationsBefore = gateway.mutations.length;
  assert.ok((await observeDecidedRows(coordinator)).every((swept) => swept === 0));
  const sweep = await coordinator.runRecoverySweep();
  assert.deepEqual({swept: sweep.swept, resolved: sweep.resolved,
    writes: gateway.mutations.length - mutationsBefore, calls,
    retained: coordinator.getRecoveryObligation(id)?.transactionId ?? null},
  {swept: 1, resolved: 0, writes: 0, calls: [], retained: id});
});

test('RW5: the coordinator\'s own transaction in flight is never restored by its own ' +
  'discovery pass, and its COMMIT reaches each participant once', async (t) => {
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  const cache = new SystemTableCache();
  const engine = engineOf(t, {gateway, cache,
    replicas: [coordinatorReplicaOf(gateway.db, {leads: true})]});
  const coordinator = engine.transactionCoordinator;
  coordinator.now = Date.now;
  coordinator.beginParticipant = async () => {};
  coordinator.prepareParticipant = async (_session, partitionId) => ({
    preparedDigest: `digest-${partitionId}`.padEnd(64, '0'), prepareIndex: 1,
    prepareTerm: 1});
  const commits = [];
  let releaseCommit;
  const commitHeld = new Promise((resolve) => {
    releaseCommit = resolve;
  });
  let reachedCommit;
  const commitReached = new Promise((resolve) => {
    reachedCommit = resolve;
  });
  coordinator.commitParticipant = async (_session, partitionId) => {
    commits.push(partitionId);
    reachedCommit();
    await commitHeld;
  };
  const begun = await coordinator.begin('rw5');
  await coordinator.executeWriteStatement('rw5', {operationId: 'op-rw5',
    sql: 'UPDATE t SET v = 1 WHERE id = 1', partitionIds: ['t0-p1']},
  async () => ({success: true, affectedRows: 1}));
  const commit = coordinator.commit('rw5');
  await commitReached;
  for (const row of gateway.rows(TABLES.SQL_TRANSACTIONS)) {
    cache.applySystemTableChange(TABLES.SQL_TRANSACTIONS, 'INSERT', row);
  }
  const live = gateway.rows(TABLES.SQL_TRANSACTIONS)
    .find((row) => row.transaction_id === begun.transactionId);
  const sweep = await coordinator.runRecoverySweep();
  releaseCommit();
  const answered = await commit;
  assert.equal(live.decision, 'COMMIT', 'the swept row was decided and in flight');
  assert.deepEqual({swept: sweep.swept, committed: answered.success, commits,
    held: coordinator.getRecoveryObligation(begun.transactionId)},
  {swept: 0, committed: true, commits: ['t0-p1'], held: null});
});

test('leader term-start barrier, replica readiness and 256-row page cursor over ' +
  'expired undecided rows', async (t) => {
  const expiredOpen = Array.from({length: 260}, (_, index) =>
    transactionRow(idOf('page', index), {status: 'ACTIVE', decided: null,
      deadline: NOW - 1}));
  const db = coordinatorTableDb();
  t.after(() => db.close());
  insertCoordinatorRows(db, expiredOpen);
  const cache = cacheWith(expiredOpen);
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  const unappliedLeader = coordinatorReplicaOf(db, {leads: true,
    termStartApplied: false});
  const shutdownReplica = {...coordinatorReplicaOf(db, {leads: false}),
    isShutdown: true};
  const uninitializedReplica = {...coordinatorReplicaOf(db, {leads: false}),
    initialized: false};
  const closedDbReplica = {...coordinatorReplicaOf(db, {leads: false}),
    db: {open: false}};
  const blockedEngine = engineOf(t, {gateway, cache,
    replicas: [unappliedLeader, shutdownReplica, uninitializedReplica,
      closedDbReplica]});
  assert.equal(blockedEngine.loadDistributedTransactionRecoveryState()
    .transactions.length, 0,
  'no row is discovered before a leader applies its term start or from a closed replica');
  const activeLeader = coordinatorReplicaOf(db, {leads: true,
    termStartApplied: true});
  const pagingEngine = engineOf(t, {gateway, cache, replicas: [activeLeader]});
  const firstPage = pagingEngine.loadDistributedTransactionRecoveryState()
    .transactions.map((row) => row.transaction_id);
  const secondPage = pagingEngine.loadDistributedTransactionRecoveryState()
    .transactions.map((row) => row.transaction_id);
  const wrappedPage = pagingEngine.loadDistributedTransactionRecoveryState()
    .transactions.map((row) => row.transaction_id);
  assert.deepEqual({first: firstPage.length, second: secondPage.length,
    overlap: firstPage.filter((id) => secondPage.includes(id)).length,
    wrappedEqualsFirst: JSON.stringify(wrappedPage) === JSON.stringify(firstPage)},
  {first: 256, second: 4, overlap: 0, wrappedEqualsFirst: true});
});

// Quest recovery-decided-takeover-deferral: a periodic pass (decidedPasses > 0)
// hands a decided row over only that many of this node's passes after the
// first one that saw its decision open; the activation pass (no options)
// takes it at once.
const PASSES = Math.ceil(RECOVERY_DECIDED_TAKEOVER_GRACE_MS / RECOVERY_SWEEP_DEFAULT_INTERVAL_MS);

function periodicPassOf(engine, decidedPasses = PASSES) {
  return () => engine.loadDistributedTransactionRecoveryState({decidedPasses})
    .transactions.map((row) => row.transaction_id);
}

function replicaEngineOf(t, rowsByReplica) {
  const dbs = rowsByReplica.map((rows) => {
    const db = coordinatorTableDb();
    t.after(() => db.close());
    insertCoordinatorRows(db, rows);
    return db;
  });
  const replicas = dbs.map((db, index) => coordinatorReplicaOf(db,
    {leads: index === 0, replicaId: `sql_transactions-p1-r${index + 1}`}));
  const gateway = createTransactionPersistenceGateway();
  t.after(() => gateway.db.close());
  return {db: dbs[0], replica: replicas[0], engine: engineOf(t, {gateway, replicas})};
}

// The 1-based periodic pass on which `id` is first handed over.
function firstHandedOverPass(pass, id, limit) {
  for (let number = 1; number <= limit; number += 1) {
    if (pass().includes(id)) return number;
  }
  return null;
}

test('deferral: undecided rows keep the deadline rule on a periodic pass, and the ' +
  'activation pass takes a decided row at once', (t) => {
  const live = idOf('dfu', 1);
  const expired = idOf('dfu', 2);
  const decided = idOf('dfu', 3);
  const {engine} = replicaEngineOf(t, [[
    transactionRow(live, {status: 'PREPARING', deadline: NOW + 1}),
    transactionRow(expired, {status: 'PREPARING', deadline: NOW}),
    transactionRow(decided, {status: 'COMMITTING', decided: 'COMMIT'})]]);
  assert.deepEqual(periodicPassOf(engine)(), [expired]);
  assert.deepEqual(engine.loadDistributedTransactionRecoveryState().transactions
    .map((row) => row.transaction_id), [expired, decided]);
});

test('deferral: a first observation is held only while its row is open: it ends when ' +
  'a page covering the row no longer returns it', (t) => {
  const id = idOf('dfe', 1);
  const {db, replica, engine} = replicaEngineOf(t, [[transactionRow(id,
    {status: 'COMMITTING', decided: 'COMMIT'})]]);
  const held = () => engine.recoveryDecidedFirstSeen?.get(replica)?.size;
  const pass = periodicPassOf(engine);
  assert.deepEqual(pass(), []);
  assert.equal(held(), 1, 'first observation recorded');
  db.prepare(`UPDATE ${TABLES.SQL_TRANSACTIONS} SET status = ? WHERE transaction_id = ?`)
    .run('COMMITTED', id);
  assert.deepEqual(pass(), []);
  assert.equal(held(), 0, 'the terminal row left the index: its observation is gone');
});

test('deferral: a decided row beyond the first 256-row page keeps its first ' +
  'observation while passes read the other page', (t) => {
  const rows = Array.from({length: 258}, (_, index) =>
    transactionRow(idOf('dfp', index), {status: 'ACTIVE', deadline: NOW + 600_000}));
  const decidedId = idOf('dfp', 300);
  rows.push(transactionRow(decidedId, {status: 'COMMITTING', decided: 'COMMIT'}));
  const {engine} = replicaEngineOf(t, [rows]);
  // Pass 1 reads page 1, pass 2 page 2 (first observation), pass 3 page 1
  // (observation kept), pass 4 page 2 (handed over when PASSES <= 2).
  assert.equal(firstHandedOverPass(periodicPassOf(engine), decidedId, 2 * PASSES + 4),
    2 + 2 * Math.ceil(PASSES / 2));
});

test('deferral: the observation is of the exact decision: a post-decision row first ' +
  'seen without its decision is counted again from the pass that first sees it', (t) => {
  const id = idOf('dfd', 1);
  const decided = transactionRow(id, {status: 'COMMITTING', decided: 'COMMIT'});
  const {db, engine} = replicaEngineOf(t, [[{...decided, decision: null,
    decision_text: null, decision_digest: null}]]);
  const pass = periodicPassOf(engine);
  assert.deepEqual(pass(), []);
  db.prepare(`UPDATE ${TABLES.SQL_TRANSACTIONS} SET decision = ?, decision_text = ?, ` +
    'decision_digest = ? WHERE transaction_id = ?')
    .run(decided.decision, decided.decision_text, decided.decision_digest, id);
  assert.equal(firstHandedOverPass(pass, id, PASSES + 3), PASSES + 1);
});

test('deferral: passes are counted per node, not per replica: decided rows on two ' +
  'replicas are handed over on the same pass', (t) => {
  const first = idOf('dfa', 1);
  const second = idOf('dfb', 1);
  const {engine} = replicaEngineOf(t, [
    [transactionRow(first, {status: 'COMMITTING', decided: 'COMMIT'})],
    [transactionRow(second, {status: 'ROLLING_BACK', decided: 'ROLLBACK'})]]);
  const passes = 2;
  const pass = periodicPassOf(engine, passes);
  const seen = [];
  for (let number = 1; number <= passes + 1; number += 1) seen.push(pass().sort());
  assert.deepEqual(seen, [[], [], [first, second].sort()]);
});

test('deferral: a page\'s cleanup drops only the observations of ids it covers: decided ' +
  'rows at the first and last slot of a full page and on the short next page are each ' +
  'kept across the other page\'s passes and handed over', (t) => {
  // 270 open rows: page 1 holds ids 0-255 (its last id is page 2's cursor),
  // page 2 holds ids 256-269. Passes alternate: page 1 on odd, page 2 on even.
  const ids = Array.from({length: 270}, (_, index) => idOf('dfc', index));
  const watched = [ids[0], ids[255], ids[269]];
  const {replica, engine} = replicaEngineOf(t, [ids.map((id) => watched.includes(id) ?
    transactionRow(id, {status: 'COMMITTING', decided: 'COMMIT'}) :
    transactionRow(id, {status: 'ACTIVE', deadline: NOW + 600_000}))]);
  const passes = 3;
  const pass = periodicPassOf(engine, passes);
  const handedOn = new Map();
  const held = [];
  for (let number = 1; number <= 7; number += 1) {
    for (const id of pass()) {
      if (watched.includes(id) && !handedOn.has(id)) handedOn.set(id, number);
    }
    held.push(engine.recoveryDecidedFirstSeen.get(replica).size);
  }
  // Page-1 rows are first seen on pass 1, the page-2 row on pass 2; each is
  // handed over on the first visit of its page at least `passes` passes later.
  assert.deepEqual(watched.map((id) => handedOn.get(id) ?? null), [5, 5, 6]);
  assert.deepEqual(held, [2, 3, 3, 3, 3, 3, 3]);
});
