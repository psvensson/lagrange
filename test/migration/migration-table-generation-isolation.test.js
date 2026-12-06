/**
 * Table-generation isolation of schema migrations (Quest
 * migration-table-generation-isolation, owner direction 2026-12-05 set 7,
 * section 5 and item 8).
 *
 * The table's transition record (managed-workflow-record-store.js) is the
 * canonical table transition authority; a migration occupies it from its
 * bind until it is terminal. No product path drops a user table: DROP TABLE
 * is refused before any catalog, partition or migration write, with the
 * typed unsupported-feature refusal (0A000) that every unsupported statement
 * type answers. A migration acts only on its own table id and that id's
 * partitions, so a table re-created under the same name (a fresh id) is
 * never reached by an older migration.
 *
 * REAL: SQLQueryEngine, PostgresWireAdapter, SQLParser, the pg-wire failure
 * mapping, MigrationCoordinator (admission, bind, advance, cutover).
 * SUBSTITUTED: the control-plane write path and the partition executor
 * (migration-coordinator-core-harness.js), the message router (a recorder).
 * SIMULATED: the removal and re-creation of a table row, done on the
 * double's rows because no product path performs them.
 */

import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {createSqlRequest} from '../../src/query/sql-request.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {TableCreationService} from '../../src/query/table-creation-service.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {MIGRATION_SQL} from '../../src/migration/migration-coordinator.js';
import {MIGRATION_STATUS, MIGRATION_TYPE} from '../../src/migration/migration-constants.js';
import {resolveFailureSqlState} from '../../src/runtime/pgwire-result-mapper.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {createTestPostgresWireAdapter} from '../helpers/pgwire-auth-handler.js';
import {createTransactionPersistenceGateway} from
  '../test-helpers/transaction-persistence-gateway.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {createAlterSpec, createCoordinatorHarness} from './migration-coordinator-core-harness.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) {
  config.initialize();
}
const logging = LoggingService.getInstance();
if (!logging.isInitialized()) {
  logging.initialize({level: 'fatal'});
}

// The wire values, not the constants: an absent constant must not equal an absent code.
const FEATURE_NOT_SUPPORTED = '0A000';
const UNSUPPORTED_SQL_FEATURE = 'UNSUPPORTED_SQL_FEATURE';
const UNSUPPORTED_STATEMENT = /Unsupported statement type: /u;
const RECORD_STATE = 'partition_transition_state';
const TABLE_NAME = 'users';
const PG_SESSION = 'generation-pg';

// One partition of table-1, unavailable while `availability.up` is false;
// every partition delivery recorded.
function createMigrationHarness() {
  const availability = {up: false};
  const partitionCalls = [];
  const harness = createCoordinatorHarness({
    partitions: [{partition_id: 'table-1-p1', table_id: 'table-1'}],
    executeOnPartition: async (partitionId, sql) => {
      partitionCalls.push({partitionId, sql});
      return availability.up ? {success: true, rows: []} :
        {success: false, error: 'partition unavailable'};
    },
  });
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  const migrationStatements = [];
  const sqlCore = harness.coordinator.sqlCore;
  const executeQuery = sqlCore.executeQuery.bind(sqlCore);
  sqlCore.executeQuery = (sql, params) => {
    migrationStatements.push({sql, params: [...(params || [])]});
    return executeQuery(sql, params);
  };
  const migrationRow = (migrationId) => harness.state.migrations
    .find((row) => row.migration_id === migrationId);
  const tableRow = (tableId) => harness.state.tables.find((row) => row.table_id === tableId);
  return {availability, harness, migrationRow, migrationStatements, partitionCalls, tableRow};
}

// A migration admitted (its table's record occupied) and advanced once into
// DUAL_WRITE while its partition is unavailable.
async function migrationInDualWrite() {
  const run = createMigrationHarness();
  const migrationId = await run.harness.coordinator.initiateMigration(TABLE_NAME,
    createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1));
  await run.harness.coordinator.advanceMigration(migrationId);
  return {...run, migrationId};
}

// The real engine over the harness's catalog view; every partition delivery
// recorded.
function createEngine(harnessState, migrationCoordinator) {
  const partitionRow = (row) => ({...row, table_name: TABLE_NAME, partition_key_start: null,
    partition_key_end: null, partition_version: 1, state: 'NORMAL', leader_node_id: 'test-node'});
  const lists = {
    tables: () => harnessState.tables.map((row) => ({...row, primaryKey: 'id',
      active_partition_version: 1})),
    partitions: () => harnessState.partitions.map(partitionRow),
    services: () => harnessState.partitions.map((row) => ({service_id: row.partition_id,
      service_type: 'partition', partition_id: row.partition_id, node_id: 'test-node',
      raft_role: 'leader', address: `test-node/partition/${row.partition_id}`,
      status: 'active'})),
  };
  const getAll = (type) => (lists[type] ? lists[type]() : []);
  const systemCache = {
    get: (type, key) => (type === 'tables' ?
      getAll(type).find((row) => row.table_name === key || row.table_id === key) || null : null),
    filter: (type, predicate) => getAll(type).filter(predicate),
    find: (type, predicate) => getAll(type).find(predicate) || null,
    getAll,
  };
  const baseGateway = createTransactionPersistenceGateway();
  const gateway = {...baseGateway,
    readRows: (name, sql, params = []) => baseGateway.readAuthoritativeRows(name, sql, params)};
  const tableCreationService = new TableCreationService({systemTableCache: systemCache,
    controlPlaneSystemTableGateway: gateway,
    partitionProvisioner: async () => ({success: false, error: 'no provisioning'})});
  const delivered = [];
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache,
    tableCreationService,
    migrationPipeline: new MigrationPipeline({migrationCoordinator}),
    messageRouter: {async deliver(address, message) {
      delivered.push({address, type: message.type});
      return buildDeliveryEnvelope({acknowledged: true}, {success: true, rows: [], changes: 1});
    }},
    controlPlaneSystemTableGateway: gateway,
  });
  return {delivered, engine, tableCreationService};
}

async function createPgAdapter(engine) {
  const adapter = createTestPostgresWireAdapter({sqlCore: engine});
  await adapter.authenticate(PG_SESSION, {tenantId: 'tenant-generation'});
  return adapter;
}

function engineRequest(engine, statement) {
  return engine.executeRequest(createSqlRequest({statement, parameters: [],
    sessionId: 'generation-session'}));
}

// DROP TABLE through the engine and pg-wire while a migration occupies the
// table's record: refused, nothing delivered, no migration statement, the
// catalog row (record included) and the migration row unchanged.
async function assertDropRefusedWhileMigrating(t, statement) {
  const run = await migrationInDualWrite();
  t.equal(run.tableRow('table-1')[RECORD_STATE], 'schema_migration',
    'the migration occupies the table\'s transition record');
  t.equal(run.migrationRow(run.migrationId).status, MIGRATION_STATUS.DUAL_WRITE,
    'the migration is in DUAL_WRITE');
  const {delivered, engine, tableCreationService} =
    createEngine(run.harness.state, run.harness.coordinator);
  t.teardown(() => tableCreationService.shutdown());
  const tableBefore = structuredClone(run.tableRow('table-1'));
  const migrationBefore = structuredClone(run.migrationRow(run.migrationId));
  const statementsBefore = run.migrationStatements.length;
  const callsBefore = run.partitionCalls.length;
  const adapter = await createPgAdapter(engine);
  for (const [surface, answer] of [
    ['engine', await engineRequest(engine, statement)],
    ['pg-wire', await adapter.execute(PG_SESSION, statement)],
  ]) {
    t.equal(answer.success, false, `${surface}: ${statement} refused`);
    t.match(String(answer.error), UNSUPPORTED_STATEMENT, `${surface}: the unsupported-statement refusal`);
  }
  t.equal(delivered.length, 0, 'no partition delivery');
  t.equal(run.partitionCalls.length - callsBefore, 0, 'no migration partition step');
  t.equal(run.migrationStatements.length - statementsBefore, 0, 'no migration statement');
  t.same(run.tableRow('table-1'), tableBefore, 'the catalog row and its record are unchanged');
  t.same(run.migrationRow(run.migrationId), migrationBefore, 'the migration row is unchanged');
}

test('w-drop-refused-while-migrating: DROP TABLE of a table whose record a ' +
  'migration occupies is refused before any write', async (t) => {
  await assertDropRefusedWhileMigrating(t, `DROP TABLE ${TABLE_NAME}`);
});

test('w-drop-if-exists-refused: DROP TABLE IF EXISTS is refused the same way',
  async (t) => {
    await assertDropRefusedWhileMigrating(t, `DROP TABLE IF EXISTS ${TABLE_NAME}`);
  });

// The table row of `users` is removed and the name re-created under a fresh
// id with the same source bytes (SIMULATED on the double's rows: no product
// path drops a table).
function recreateTableUnderNewId(run) {
  const oldRow = run.tableRow('table-1');
  run.harness.state.tables.splice(run.harness.state.tables.indexOf(oldRow), 1);
  run.harness.state.partitions.splice(0, run.harness.state.partitions.length,
    {partition_id: 'table-2-p1', table_id: 'table-2'});
  run.harness.state.tables.push({table_id: 'table-2', table_name: TABLE_NAME,
    schema_definition: oldRow.schema_definition});
  return structuredClone(run.tableRow('table-2'));
}

test('w-old-migration-never-reaches-new-generation: an older migration acts ' +
  'only on its own table id after the name is re-created', async (t) => {
  const run = await migrationInDualWrite();
  const newTableBefore = recreateTableUnderNewId(run);
  run.partitionCalls.length = 0;
  run.migrationStatements.length = 0;
  run.availability.up = true;
  for (let advance = 0; advance < 4; advance += 1) {
    await run.harness.coordinator.advanceMigration(run.migrationId);
  }
  t.same([...new Set(run.partitionCalls.map((call) => call.partitionId))], ['table-1-p1'],
    'physical steps reach only the old table id\'s partition');
  const catalogWrites = run.migrationStatements
    .filter((entry) => entry.sql === MIGRATION_SQL.UPDATE_TABLE_SCHEMA_FROM_SOURCE);
  t.ok(catalogWrites.length > 0, 'the cutover was attempted');
  t.same([...new Set(catalogWrites.map((entry) => entry.params.at(-2)))], ['table-1'],
    'every catalog compare-and-set names the old table id');
  t.same(run.tableRow('table-2'), newTableBefore,
    'the new generation\'s catalog row and record are untouched');
  t.notOk(run.migrationStatements.some((entry) => entry.params.includes('table-2')),
    'no migration statement names the new table id');
  t.equal(run.migrationRow(run.migrationId).status, MIGRATION_STATUS.CUTOVER_PENDING,
    'the old migration stays non-terminal (out of scope: reachable only once a drop exists)');
});

test('w-new-migration-on-recreated-name-admitted: the re-created name is ' +
  'admitted on its own lane', async (t) => {
  const run = await migrationInDualWrite();
  recreateTableUnderNewId(run);
  const newId = await run.harness.coordinator.initiateMigration(TABLE_NAME,
    createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 2));
  t.not(newId, run.migrationId, 'a new migration');
  t.equal(run.migrationRow(newId).table_id, 'table-2', 'bound to the new table id');
  t.equal(run.migrationRow(newId).active_lane_key, 'table-2', 'holding the new id\'s lane');
  t.equal(run.tableRow('table-2')[RECORD_STATE], 'schema_migration',
    'occupying the new generation\'s record');
  t.equal(run.migrationRow(run.migrationId).active_lane_key, 'table-1',
    'the older migration keeps only the old id\'s lane');
});

// Every statement type the census found reaching the unsupported-statement
// refusal: the engine's dispatch (DROP_TABLE), EXPLAIN DISTRIBUTED of a
// statement the planner does not plan, and a parsed statement the front end
// does not carry (both dialects).
const ENGINE_REFUSED = Object.freeze([
  'DROP TABLE users',
  'EXPLAIN DISTRIBUTED TRUNCATE TABLE users',
  'EXPLAIN DISTRIBUTED CREATE TABLE t2 (id TEXT PRIMARY KEY)',
  'EXPLAIN DISTRIBUTED ALTER TABLE users ADD COLUMN c TEXT',
  'EXPLAIN DISTRIBUTED CREATE INDEX i1 ON users (id)',
  'EXPLAIN DISTRIBUTED DROP TABLE users',
  'EXPLAIN DISTRIBUTED DROP INDEX i1',
  'EXPLAIN DISTRIBUTED BEGIN',
  'EXPLAIN DISTRIBUTED COMMIT',
  'EXPLAIN DISTRIBUTED ROLLBACK',
  'USE main',
  'DESC users',
  'LOCK TABLES users READ',
  'UNLOCK TABLES',
  'RENAME TABLE users TO b',
  'SET search_path = x',
  'CALL f()',
  'REPLACE INTO users (id) VALUES (\'r\')',
  'ANALYZE users',
  'ATTACH DATABASE \'x\' AS y',
]);
const PG_REFUSED = Object.freeze([
  'DROP TABLE users',
  'SHOW TABLES',
  'USE main',
  'SET search_path = x',
  'CALL f()',
  'REPLACE INTO users (id) VALUES (\'r\')',
]);

test('w-unsupported-statement-typed-0A000: every statement type that reaches ' +
  'the unsupported-statement refusal answers UNSUPPORTED_SQL_FEATURE (0A000)',
async (t) => {
  const run = createMigrationHarness();
  const {delivered, engine, tableCreationService} =
    createEngine(run.harness.state, run.harness.coordinator);
  t.teardown(() => tableCreationService.shutdown());
  const adapter = await createPgAdapter(engine);
  const answers = [];
  for (const sql of ENGINE_REFUSED) {
    answers.push(['engine', sql, await engineRequest(engine, sql)]);
  }
  for (const sql of PG_REFUSED) {
    answers.push(['pg-wire', sql, await adapter.execute(PG_SESSION, sql)]);
  }
  for (const [surface, sql, answer] of answers) {
    t.same({success: answer.success, errorCode: answer.errorCode,
      sqlState: resolveFailureSqlState(answer)},
    {success: false, errorCode: UNSUPPORTED_SQL_FEATURE, sqlState: FEATURE_NOT_SUPPORTED},
    `${surface}: ${sql}`);
    t.match(String(answer.error), UNSUPPORTED_STATEMENT, `${surface}: ${sql} names the refusal`);
  }
  t.equal(QUERY_ERROR_CODE.UNSUPPORTED_SQL_FEATURE, UNSUPPORTED_SQL_FEATURE,
    'the wire value is the constant');
  t.equal(delivered.length, 0, 'no refused statement reached a partition');
  t.equal(run.migrationStatements.length, 0, 'no refused statement reached the migration');
});
