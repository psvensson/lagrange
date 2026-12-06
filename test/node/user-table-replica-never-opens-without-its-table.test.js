/**
 * Quest user-table-replica-never-opens-without-its-table (owner direction
 * 2026-12-05 set 7: product correctness and recovery; item 17, demonstrated
 * defects only).
 *
 * A user-table replica is never opened without its table:
 *  - at the owner of open, a user table with no table of its own after
 *    createTable is refused typed, whatever the schema option holds; its own
 *    table is found by quoted and case-insensitive name, another object of
 *    the name is not its table, and system tables are exempt;
 *  - a recovery learner whose leader sent no schema is refused typed before
 *    anything is registered or opened; behind a snapshot-replaced leader the
 *    learner is refused instead of diverging, and the leader's writes go on;
 *  - controls: a learner of a long-lived leader still opens from the leader's
 *    schema and converges; a system-table learner opens with its declared
 *    schema.
 * On the base (cfc0daf6f plus the exact-shape candidate) the table-less open
 * succeeded and the learner of a replaced leader opened with no table.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import Database from 'better-sqlite3';

import {AddressManager} from '../../src/address/address-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {NodeService} from '../../src/node/node-service.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {TABLES} from '../../src/constants/index.js';
import {getSchemaByTableName} from '../../src/bootstrap/system-table-schemas-constants.js';
import {ReplicaHandler} from '../../src/node/replica-handler.js';
import {handleMaterializeRecoveryLearner, recoveryMaterializePayload} from
  '../../src/node/replica-handler-membership-recovery-decision.js';
import {PARTITION_MEMBERSHIP_RECOVERY_ERROR as RECOVERY_ERROR} from
  '../../src/partition/partition-membership-recovery-constants.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {buildReplacementServiceOptions} from '../../src/partition/partition-reopen-options.js';
import {admitPartitionRaftLearner} from
  '../../src/partition/partition-service-raft-membership-administration.js';
import {PARTITION_WRITE_LEADERSHIP_REFUSAL} from
  '../../src/partition/partition-service-constants.js';
import {committedStampOfAnswer, genesisStamp, replicaIdsOfStamp} from
  '../../src/raft/raft-committed-membership-stamp.js';
import {COMMITTED_MEMBERSHIP_READ_PURPOSE} from
  '../../src/raft/raft-committed-membership-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {ReplicaOperationResponseStatus} from '../../src/rebalancer/replica-operation-constants.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {attachPartitionReleaseOwners} from '../partition/partition-release-fixture.js';
import {withFoundingStamp} from '../partition/partition-founding-stamp.js';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440e08';
const TABLE = 'items';
const PARTITION = 'items-p1';
const LEADER = [`${PARTITION}-r1`, 'node-1'];
const LEARNER = [`${PARTITION}-r2`, 'node-2'];
const SCHEMA = Object.freeze({tableName: TABLE, columns: [
  {name: 'id', type: 'INTEGER', primaryKey: true},
  {name: 'payload', type: 'TEXT'},
]});
const USER_TABLE_ABSENT_AT_OPEN = 'partition_user_table_absent_at_open';
const NO_SUCH_TABLE = /no such table/u;
const WRITE_RETRY_BUDGET_MS = 5000;
const WRITE_RETRY_MS = 100;
const INSERT_SQL = `INSERT INTO ${TABLE} (id, payload) VALUES (?, ?)`;
const OWN_TABLE_DDL = 'id INTEGER PRIMARY KEY, payload TEXT';

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: NODE_ID},
    raft: {heartbeatIntervalMs: 20, electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300}});
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  NodeService.resetInstance();
});

// ---------------------------------------------------------------------------
// The owner of open.

async function withDirectory(prefix, run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const opened = [];
  const open = async (options) => {
    const service = new PartitionService({...options, systemTableCache: new SystemTableCache()});
    opened.push(service);
    await service.initialize();
    return service;
  };
  try {
    await run({directory, open, opened});
  } finally {
    for (const service of opened) await service.shutdown().catch(() => undefined);
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

function replicaOptions(dbPath, extra = {}) {
  return withFoundingStamp({partitionId: PARTITION, tableId: TABLE, tableName: TABLE,
    replicaId: LEADER[0], nodeId: NODE_ID, dbPath, ...extra});
}

// A file prepared before the open, holding the given DDL.
function prepareFile(dbPath, statements) {
  const db = new Database(dbPath);
  try {
    for (const statement of statements) db.exec(statement);
  } finally {
    db.close();
  }
}

function objectsNamed(dbPath, name) {
  const db = new Database(dbPath, {readonly: true});
  try {
    return db.prepare('SELECT type, name FROM sqlite_schema WHERE name = ? COLLATE NOCASE')
      .all(name);
  } finally {
    db.close();
  }
}

// Opens and answers the refusal (null when the open succeeded) or the service.
async function openOutcome(open, options) {
  let service = null;
  try {
    service = await open(options);
  } catch (error) {
    return {refusal: error, service: null};
  }
  return {refusal: null, service};
}

test('w-user-table-open-without-table-refused-typed: a user-table replica with no schema ' +
  'over a file without its table is refused typed at open, its handle closed', async () => {
  await withDirectory('user-table-open-refused-', async ({directory, open, opened}) => {
    const dbPath = path.join(directory, 'refused.db');
    const {refusal, service} = await openOutcome(open, replicaOptions(dbPath));
    assert.equal(refusal?.code, USER_TABLE_ABSENT_AT_OPEN,
      `the open is refused typed (${refusal?.message ?? 'opened'})`);
    assert.equal(service, null);
    assert.equal(opened.at(-1).db, null, 'the refused handle is closed');
    assert.deepEqual(objectsNamed(dbPath, TABLE), [], 'no table was created');
    const control = await open(replicaOptions(path.join(directory, 'control.db'),
      {schema: SCHEMA}));
    assert.ok(control.db.prepare('SELECT name FROM sqlite_schema WHERE name = ?').get(TABLE),
      'control: the same open with its schema creates the table and opens');
  });
});

test('w-degenerate-schema-refused-typed: a schema option of {}, {columns: null} or a string ' +
  'creates no table and the open is refused typed', async () => {
  await withDirectory('user-table-degenerate-', async ({directory, open}) => {
    const cases = [['empty-object', {}], ['null-columns', {columns: null}],
      ['string', TABLE]];
    for (const [label, schema] of cases) {
      const dbPath = path.join(directory, `${label}.db`);
      const {refusal} = await openOutcome(open, replicaOptions(dbPath, {schema}));
      assert.equal(refusal?.code, USER_TABLE_ABSENT_AT_OPEN,
        `${label}: refused typed (${refusal?.message ?? 'opened'})`);
      assert.deepEqual(objectsNamed(dbPath, TABLE), [], `${label}: no table`);
    }
  });
});

test('w-own-table-found-by-quoted-and-case-insensitive-name: a user-table replica with no ' +
  'schema opens over a file holding its own table', async () => {
  await withDirectory('user-table-own-table-', async ({directory, open}) => {
    const cases = [['order', 'CREATE TABLE "order"'], ['my-table', 'CREATE TABLE "my-table"'],
      [TABLE, 'CREATE TABLE "Items"']];
    for (const [tableName, create] of cases) {
      const dbPath = path.join(directory, `${tableName}.db`);
      prepareFile(dbPath, [`${create} (${OWN_TABLE_DDL})`]);
      const {refusal, service} = await openOutcome(open, replicaOptions(dbPath,
        {tableId: tableName, tableName}));
      assert.equal(refusal, null, `${tableName}: opens (${refusal?.message ?? 'ok'})`);
      assert.equal(service.tableName, tableName);
    }
  });
});

test('w-own-table-found-by-quoted-and-case-insensitive-name: a snapshot replacement (no ' +
  'schema) over the image holding its table opens and serves its rows', async () => {
  await withDirectory('user-table-replacement-', async ({directory, open}) => {
    const first = await open(replicaOptions(path.join(directory, 'replica.db'),
      {schema: SCHEMA}));
    first.db.prepare(INSERT_SQL).run(7, 'before-replacement');
    const replacement = buildReplacementServiceOptions(first);
    await first.shutdown();
    assert.equal('schema' in replacement, false, 'user-table replacement carries no schema');
    const reopened = await open(replacement);
    assert.deepEqual(reopened.db.prepare(`SELECT id, payload FROM ${TABLE}`).all(),
      [{id: 7, payload: 'before-replacement'}]);
  });
});

test('w-other-object-of-the-name-refused: another table, or a view or index of the ' +
  'replica\'s name, is not its table; the open is refused typed', async () => {
  await withDirectory('user-table-other-object-', async ({directory, open}) => {
    const other = `CREATE TABLE other (${OWN_TABLE_DDL})`;
    const cases = [['other-table', [other]],
      ['view', [other, `CREATE VIEW "${TABLE}" AS SELECT id FROM other`]],
      ['index', [other, `CREATE INDEX "${TABLE}" ON other (payload)`]]];
    for (const [label, statements] of cases) {
      const dbPath = path.join(directory, `${label}.db`);
      prepareFile(dbPath, statements);
      const {refusal} = await openOutcome(open, replicaOptions(dbPath));
      assert.equal(refusal?.code, USER_TABLE_ABSENT_AT_OPEN,
        `${label}: refused typed (${refusal?.message ?? 'opened'})`);
    }
  });
});

test('w-system-table-exempt: a system table that is not exact-shape opens with no schema ' +
  'and no table of its own', async () => {
  await withDirectory('system-table-exempt-', async ({directory, open}) => {
    const dbPath = path.join(directory, 'services.db');
    const {refusal, service} = await openOutcome(open, replicaOptions(dbPath, {
      partitionId: 'services-p1', replicaId: 'services-p1-r1',
      tableId: TABLES.SERVICES, tableName: TABLES.SERVICES}));
    assert.equal(refusal, null, `opens (${refusal?.message ?? 'ok'})`);
    assert.equal(service.isSystemTable, true);
    assert.deepEqual(objectsNamed(dbPath, TABLES.SERVICES).filter(({type}) =>
      type === 'table'), [], 'no table of its own');
  });
});

// ---------------------------------------------------------------------------
// The recovery learner.

const VALID_STAMP = genesisStamp([LEARNER[0]], {[LEARNER[0]]: LEARNER[1]});

// The real learner materialization on a real handler; `opened` records every
// partition service it constructs.
async function materialize(request, check) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'user-table-learner-refused-'));
  const dbPath = path.join(directory, `${LEARNER[0]}.db`);
  const opened = [];
  const handler = new ReplicaHandler({nodeId: LEARNER[1], ownerIncarnation: 1,
    systemTableCache: new SystemTableCache(), cdcIntegrationService: {},
    createPartitionService: (options) => {
      const service = new PartitionService(options);
      opened.push(service);
      return service;
    },
    dataDir: directory});
  handler.getPartitionDbPath = () => dbPath;
  try {
    let answer = null;
    try {
      answer = await handleMaterializeRecoveryLearner(handler, {
        partitionId: PARTITION, tableId: TABLE, tableName: TABLE, keyRange: null,
        targetReplicaId: LEARNER[0], targetNodeId: LEARNER[1], targetNodeBootIncarnation: 1,
        targetReplicaCreatedAt: 1, decisionId: 'learner-schema-refused', memberBindings: [],
        ...request});
    } catch (error) {
      answer = {thrown: error.message};
    }
    await check({answer, opened, handler, dbPath});
  } finally {
    for (const service of opened) await service.shutdown().catch(() => undefined);
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

function assertNothingOpened({opened, handler, dbPath}) {
  assert.equal(opened.length, 0, 'no partition service is constructed');
  assert.equal(handler.getTrackedService(LEARNER[0]), null, 'nothing is registered');
  assert.equal(handler.localReplicas.has(LEARNER[0]), false, 'no local replica is set');
  assert.equal(fs.existsSync(dbPath), false, 'no database file is opened');
}

test('w-learner-without-schema-refused-typed: a user-table learner whose leader sent no ' +
  'schema is refused typed; nothing is registered, no file is opened', async () => {
  for (const schema of [undefined, null]) {
    await materialize({schema, bootstrapMembership: VALID_STAMP}, (observed) => {
      assert.equal(observed.answer.status, ReplicaOperationResponseStatus.ERROR,
        JSON.stringify(observed.answer));
      assert.equal(observed.answer.failureCode, RECOVERY_ERROR.TARGET_SCHEMA_UNAVAILABLE);
      assert.equal(observed.answer.error, 'membership_recovery_target_schema_unavailable');
      assertNothingOpened(observed);
    });
  }
});

test('w-learner-without-schema-refused-typed: an invalid stamp is TARGET_INVALID first, ' +
  'with or without a schema', async () => {
  for (const schema of [null, SCHEMA]) {
    await materialize({schema, bootstrapMembership: null}, (observed) => {
      assert.equal(observed.answer.status, ReplicaOperationResponseStatus.ERROR);
      assert.equal(observed.answer.failureCode, RECOVERY_ERROR.TARGET_INVALID);
      assertNothingOpened(observed);
    });
  }
});

// The replica's own rows and committed outcomes, read from its file.
function readReplica(file) {
  const db = new Database(file, {readonly: true});
  try {
    const table = db.prepare('SELECT name FROM sqlite_schema WHERE type = ? AND name = ?')
      .get('table', TABLE);
    const outcomes = db.prepare('SELECT entry_key, outcome, failure_message FROM ' +
      '_partition_statement_outcomes ORDER BY log_index').all();
    return {table: Boolean(table),
      rows: table ? db.prepare(`SELECT id, payload FROM ${TABLE} ORDER BY id`).all() : null,
      outcomes,
      appliedIndex: Number(RaftRsDurableStore.readAppliedIndexIn(db, PARTITION))};
  } finally {
    db.close();
  }
}

async function writeUntilAdmitted(leader, id) {
  const deadline = Date.now() + WRITE_RETRY_BUDGET_MS;
  let answer = await leader.executeQuery(INSERT_SQL, [id, `row-${id}`], {entryId: `row-${id}`});
  while (answer.failureCode === PARTITION_WRITE_LEADERSHIP_REFUSAL.CUTOVER_PAUSED &&
      Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WRITE_RETRY_MS));
    answer = await leader.executeQuery(INSERT_SQL, [id, `row-${id}`], {entryId: `row-${id}`});
  }
  return answer;
}

// A real raft-rs group whose user-table leader is either long-lived (opened
// with its schema) or recreated the way snapshot catch-up recreates it
// (buildReplacementServiceOptions, over its own file); its recovery payload
// is materialized by the real learner path on a real handler.
async function withLearnerOf(leaderKind, run) {
  const group = await formAdmittedGroup({partitionId: PARTITION, members: [LEADER],
    tempPrefix: 'user-table-learner-', budgetMs: 8000,
    serviceOptions: {tableId: TABLE, tableName: TABLE, schema: SCHEMA}});
  const directory = path.dirname(group.dbFileOf(LEADER));
  let owners = null;
  let learnerHandler = null;
  try {
    owners = await attachPartitionReleaseOwners(group.services, {directory, budgetMs: 8000});
    await owners.release(PARTITION);
    let leader = group.services[0];
    for (const id of [1, 2]) {
      const answer = await leader.executeQuery(INSERT_SQL, [id, `row-${id}`],
        {entryId: `row-${id}`});
      assert.equal(answer.success, true, `setup: write ${id}`);
    }
    if (leaderKind === 'replaced') {
      const original = leader;
      await original.shutdown();
      leader = new PartitionService({...buildReplacementServiceOptions(original),
        transport: original.transport, systemTableCache: original.systemTableCache});
      await leader.initialize();
      group.services[0] = leader;
      owners.host(leader);
      assert.equal(await group.waitFor(() =>
        leader.raft.readStatus().role === RAFT_ROLE.LEADER), true, 'setup: replacement leads');
      assert.equal(leader.schema, null, 'setup: the replacement carries no schema');
      await owners.release(PARTITION);
    }
    assert.equal((await leader.executeQuery(INSERT_SQL, [10, 'row-10'],
      {entryId: 'row-10'})).success, true, 'setup: the leader serves writes');
    learnerHandler = new ReplicaHandler({nodeId: LEARNER[1], ownerIncarnation: 1,
      systemTableCache: new SystemTableCache(), cdcIntegrationService: {},
      createPartitionService: (options) => new PartitionService(options),
      messageRouter: leader.transport, dataDir: directory});
    learnerHandler.registerWithRouter(leader.transport);
    learnerHandler.getPartitionDbPath = () => group.dbFileOf(LEARNER);
    const stamp = committedStampOfAnswer(await leader.raft.readCommittedMembership({
      purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP}));
    const payload = recoveryMaterializePayload(leader, {targetReplicaId: LEARNER[0],
      targetNodeId: LEARNER[1], targetNodeBootIncarnation: 1, targetReplicaCreatedAt: 1,
      decisionId: 'learner-schema-decision'}, null);
    let materialized = null;
    try {
      materialized = await handleMaterializeRecoveryLearner(learnerHandler,
        {...payload, bootstrapMembership: stamp});
    } catch (error) {
      materialized = {thrown: error.message};
    }
    await run({group, leader, learnerHandler, payload, materialized});
  } finally {
    await learnerHandler?.getTrackedService(LEARNER[0])?.shutdown();
    learnerHandler?.unregisterFromRouter(group.services[0].transport);
    await owners?.dispose();
    await group.dispose();
  }
}

test('w-replaced-leader-learner-refused-not-diverged: the learner of a snapshot-replaced ' +
  'leader is refused typed, never admitted, nothing diverges and writes go on',
{timeout: 60000}, async () => {
  await withLearnerOf('replaced', async ({group, leader, learnerHandler, payload,
    materialized}) => {
    assert.equal(payload.schema, null, 'the replaced leader sends no schema');
    assert.equal(materialized.status, ReplicaOperationResponseStatus.ERROR,
      `the materialize is refused (${JSON.stringify(materialized)})`);
    assert.equal(materialized.failureCode, RECOVERY_ERROR.TARGET_SCHEMA_UNAVAILABLE);
    assert.equal(learnerHandler.getTrackedService(LEARNER[0]), null, 'nothing registered');
    assert.equal(fs.existsSync(group.dbFileOf(LEARNER)), false, 'no learner file');
    const stamp = committedStampOfAnswer(await leader.raft.readCommittedMembership({
      purpose: COMMITTED_MEMBERSHIP_READ_PURPOSE.BOOTSTRAP}));
    assert.deepEqual(replicaIdsOfStamp(stamp, LEADER[0]), [LEADER[0]],
      'the learner is not a member');
    const leaderReplica = readReplica(group.dbFileOf(LEADER));
    assert.deepEqual(leaderReplica.outcomes.filter(({failure_message: message}) =>
      NO_SUCH_TABLE.test(message ?? '')), [], 'no committed statement_failed no such table');
    const answer = await leader.executeQuery(INSERT_SQL, [3, 'row-3'], {entryId: 'row-3'});
    assert.equal(answer.success, true, `writes go on (${answer.failureCode ?? 'ok'})`);
  });
});

test('w-long-lived-leader-learner-converges: the learner of a long-lived leader opens from ' +
  'the leader\'s schema, catches up to its rows and outcomes, and writes go on',
{timeout: 60000}, async () => {
  await withLearnerOf('long-lived', async ({group, leader, payload, materialized}) => {
    assert.deepEqual(payload.schema, SCHEMA, 'the long-lived leader sends its schema');
    assert.equal(materialized.status, ReplicaOperationResponseStatus.COMPLETED,
      JSON.stringify(materialized));
    const admission = admitPartitionRaftLearner(leader, {replicaIdentity: LEARNER[0],
      nodeId: LEARNER[1], operationId: 'learner-schema-decision'});
    await admission.settled;
    const caughtUp = () => readReplica(group.dbFileOf(LEARNER)).appliedIndex >=
      Number(leader.raft.readStatus().commitIndex);
    assert.equal(await group.waitFor(caughtUp), true, 'the learner applies to commit');
    const answer = await writeUntilAdmitted(leader, 3);
    assert.equal(answer.success, true, `writes go on (${answer.failureCode ?? 'ok'})`);
    assert.equal(await group.waitFor(caughtUp), true);
    const learner = readReplica(group.dbFileOf(LEARNER));
    const leaderReplica = readReplica(group.dbFileOf(LEADER));
    assert.deepEqual(learner.outcomes.filter(({failure_message: message}) =>
      NO_SUCH_TABLE.test(message ?? '')), [], 'no committed statement_failed no such table');
    assert.deepEqual(learner.rows, leaderReplica.rows, 'the learner holds the leader\'s rows');
    assert.deepEqual(learner.outcomes, leaderReplica.outcomes,
      'the learner committed the leader\'s outcomes');
  });
});

test('w-system-table-learner-declared-schema: a system-table learner whose leader sent no ' +
  'schema opens with its declared schema; a user-table learner with the leader\'s', async () => {
  const cases = [[TABLES.NODES, null, getSchemaByTableName(TABLES.NODES)],
    [TABLES.SERVICES, null, getSchemaByTableName(TABLES.SERVICES)],
    [TABLE, SCHEMA, SCHEMA]];
  for (const [tableName, schema, expected] of cases) {
    assert.ok(expected, `${tableName}: a schema is expected`);
    const captured = [];
    const constructionStop = new Error('stop after construction options');
    const handler = {
      nodeId: NODE_ID,
      systemTableCache: new SystemTableCache(),
      getTrackedService: () => null,
      getPartitionDbPath: (id, replicaId) => `${id}/${replicaId}.db`,
      throwIfShuttingDown() {},
      async createPartitionService(options) {
        captured.push(options);
        throw constructionStop;
      },
    };
    await assert.rejects(handleMaterializeRecoveryLearner(handler, {
      partitionId: `${tableName}-p1`, tableId: tableName, tableName, schema, keyRange: null,
      targetReplicaId: LEARNER[0], targetNodeId: NODE_ID, decisionId: 'declared',
      memberBindings: [], bootstrapMembership: genesisStamp([LEARNER[0]],
        {[LEARNER[0]]: NODE_ID})}), (error) => error === constructionStop);
    assert.deepEqual(captured[0]?.schema, expected, `${tableName}: the opening schema`);
  }
});
