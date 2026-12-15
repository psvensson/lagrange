/**
 * Quest renamed-column-catalog-references (owner direction 2026-12-05 set 7:
 * reliable migration behaviour; item 17, demonstrated defects only).
 *
 * After a migration renames or drops a column, nothing in the table's catalog
 * still names the old column: the target builder rewrites every part it can
 * rewrite in the cutover's one compare-and-set (the column, primaryKey,
 * tableConstraints; the cutover derives tables.partition_key from the stored
 * target schema by CREATE's rule, and a target yielding none is exposed with
 * nothing written), and admission refuses, typed,
 * before the lane claim, a RENAME or DROP of a column a part it cannot
 * rewrite names (a CHECK text; for DROP the key or a UNIQUE constraint; an
 * index row; a global index's own table). An in-flight split or merge is
 * refused by the migration's bind (TOPOLOGY_IN_FLIGHT), after the claim.
 *
 * REAL: SQLParser, MigrationPipeline, MigrationCoordinator from admission to
 * COMPLETED; over the two-advancers harness (migration-two-advancers-harness.js)
 * a real SQLQueryEngine for the control-plane reads and SQLite replicas of the
 * production system tables (tables, partitions, indices, schema_migrations);
 * PartitionResolver.resolvePartitions, DistributedWriteCoordinator
 * .createWritePlan and .enforceCrossPartitionUniqueConstraints over the
 * post-cutover row.
 * SUBSTITUTED: the control-plane write path and the user partitions (in-memory
 * SQLite applying the statements as given); in the census and UNIQUE cases
 * the control plane of migration-coordinator-core-harness.js. The routing
 * partitions carry hand-set ranges; a routed row is applied as its own SQL on
 * the chosen partition.
 * Measured on the local base (main 4bf95cbab plus the
 * altered-column-metadata-canonical candidate) where each case is red.
 */
import assert from 'node:assert/strict';
import {mock, test} from 'node:test';
import Database from 'better-sqlite3';

import {INITIAL_PARTITION_IDS} from '../../src/bootstrap/system-table-schemas-constants.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {MIGRATION_SQL, MigrationCoordinator} from '../../src/migration/migration-coordinator.js';
import {
  MIGRATION_ERROR_CODE,
  MIGRATION_STATUS,
  MIGRATION_TABLE_CONSTRAINT_TYPE,
  MIGRATION_TERMINAL_STATUSES,
} from '../../src/migration/migration-constants.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {resolveDeclaredPrimaryKeyColumns} from
  '../../src/partition/partition-boundary-representation.js';
import {DistributedWriteCoordinator} from
  '../../src/query/distributed/distributed-write-coordinator.js';
import {PartitionResolver} from '../../src/query/partition-resolver.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {renderTableDefinitionSql} from '../../src/query/sql-table-definition.js';
import {buildSchemaDefinition, derivePartitionKey} from
  '../../src/query/table-creation-service-schema-derivation.js';
import {createCoordinatorHarness} from './migration-coordinator-core-harness.js';
import {
  ALTER,
  MIGRATIONS_PARTITION,
  NODE_A,
  USER_PARTITIONS,
  admit,
  composeCluster,
  durableMigrationStatus,
  pumpVirtualClock,
} from './migration-two-advancers-harness.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) config.initialize();

const TABLE = 'items';
const ADVANCES = 12;
const TABLES_PARTITION = INITIAL_PARTITION_IDS.tables;
const INDICES_PARTITION = INITIAL_PARTITION_IDS.indices;
const UPDATE_TABLES = /^\s*UPDATE\s+tables\s+SET\s+(.*?)\s+WHERE\b/isu;

// CREATE TABLE's catalog schema for the statement.
function schemaOf(createSql) {
  const ast = new SQLParser(createSql).parse();
  return {tableName: TABLE, ...buildSchemaDefinition(ast.columns, ast)};
}

function outcomeOf(promise) {
  return promise.then((answer) => ({answer}), (thrown) => ({thrown}));
}

// One ALTER through the real pipeline and coordinator over the core harness;
// every partition is an in-memory SQLite table built from the source schema
// that applies the step as given. Advanced until COMPLETED if admitted.
async function alterOverCoreHarness(sourceSchema, sql, options = {}) {
  const partitionIds = options.partitionIds || [`${TABLE}-p1`];
  const dbs = new Map(partitionIds.map((partitionId) => {
    const db = new Database(':memory:');
    db.exec(renderTableDefinitionSql(TABLE, sourceSchema));
    return [partitionId, db];
  }));
  const deliveries = [];
  const errorLogs = [];
  const harness = createCoordinatorHarness({tableId: TABLE, tableName: TABLE,
    initialSchema: sourceSchema, indices: options.indices,
    logger: {info() {}, warn() {}, debug() {}, error: (message, fields) => {
      errorLogs.push(`${fields?.code ?? message} ${fields?.failure ?? ''}`);
    }},
    partitions: partitionIds.map((partitionId) => ({partition_id: partitionId, table_id: TABLE})),
    executeOnPartition: async (partitionId, stepSql) => {
      deliveries.push(partitionId);
      try {
        dbs.get(partitionId).exec(stepSql);
        options.afterDelivery?.(harness.state);
        return {success: true, rows: []};
      } catch (error) {
        return {success: false, error: error.message, rows: []};
      }
    }});
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  // Every statement the coordinator issues (reads included: executeReadSql
  // issues through executeSql), by its SQL.
  const statements = [];
  const execute = harness.coordinator.executeSql.bind(harness.coordinator);
  harness.coordinator.executeSql = (statement, ...rest) => {
    statements.push(statement);
    return execute(statement, ...rest);
  };
  const count = (statement) => statements.filter((entry) => entry === statement).length;
  const catalogBefore = structuredClone(harness.state.tables);
  const pipeline = new MigrationPipeline({migrationCoordinator: harness.coordinator});
  const admission = await outcomeOf(pipeline.handleAlterTable(new SQLParser(sql).parse()));
  if (admission.answer) options.afterAdmission?.(harness.state);
  const statusOf = () => harness.state.migrations[0]?.status ?? null;
  let advances = 0;
  for (; admission.answer && advances < ADVANCES &&
    statusOf() !== MIGRATION_STATUS.COMPLETED; advances += 1) {
    await harness.coordinator.advanceMigration(admission.answer.migrationId);
  }
  return {admission, advances, catalogBefore, count, dbs, deliveries, errorLogs, harness,
    status: statusOf()};
}

// Refused at admission, typed and final, with nothing written: no partition
// delivery, no migration row (so no lane), the catalog row unchanged.
function assertRefusedBeforeClaim(run, label) {
  assert.deepEqual({
    code: run.admission.thrown?.code, retryable: run.admission.thrown?.retryable,
    deliveries: run.deliveries.length, migrations: run.harness.state.migrations.length,
    catalog: run.harness.state.tables,
  }, {
    code: MIGRATION_ERROR_CODE.SPEC_INVALID_FOR_SOURCE, retryable: false,
    deliveries: 0, migrations: 0, catalog: run.catalogBefore,
  }, `${label}: ${run.admission.thrown?.message ?? `admitted, ${run.status}`}`);
}

const KEYED = `CREATE TABLE ${TABLE} (id INTEGER, tenant TEXT, email TEXT, note TEXT, ` +
  'PRIMARY KEY (id, tenant), UNIQUE (email))';
const SINGLE_KEY = `CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, email TEXT UNIQUE, note TEXT)`;
// A key and a UNIQUE declared in another case than their columns.
const CASED = `CREATE TABLE ${TABLE} (id INTEGER, tenant TEXT, email TEXT, note TEXT, ` +
  'PRIMARY KEY (ID, TENANT), UNIQUE (EMAIL))';
const CHECKED = `CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, qty INTEGER CHECK (qty > 0), ` +
  'qt INTEGER, lim INTEGER, legacy INTEGER, note TEXT CHECK (note <> \'legacy\'), ' +
  'CHECK (lim >= 0))';

const SOURCE_BYTES_REFUSALS = [
  ['DROP of a composite-primary-key member', KEYED, 'DROP COLUMN tenant'],
  ['DROP of the single primary key (the partition key)', SINGLE_KEY, 'DROP COLUMN id'],
  ['DROP of a table-UNIQUE column', KEYED, 'DROP COLUMN email'],
  ['DROP of a column-UNIQUE column', SINGLE_KEY, 'DROP COLUMN email'],
  ['DROP of a key member declared in another case', CASED, 'DROP COLUMN tenant'],
  ['DROP of a UNIQUE column declared in another case', CASED, 'DROP COLUMN email'],
  ['RENAME of a column its own CHECK names', CHECKED, 'RENAME COLUMN qty TO amount'],
  ['RENAME of a column a table CHECK names', CHECKED, 'RENAME COLUMN lim TO cap'],
  ['DROP of a column a table CHECK names', CHECKED, 'DROP COLUMN lim'],
  ['RENAME of a column another column\'s CHECK names only inside a string literal ' +
    '(conservative: refused)', CHECKED, 'RENAME COLUMN legacy TO old'],
];

for (const [label, createSql, change] of SOURCE_BYTES_REFUSALS) {
  test(`w-catalog-reference-census (${label}): refused at admission, typed, with 0 ` +
    'deliveries, no migration row and the catalog row unchanged', async (t) => {
    const run = await alterOverCoreHarness(schemaOf(createSql), `ALTER TABLE ${TABLE} ${change}`);
    t.diagnostic(`MEASURED: ${run.admission.thrown?.message ?? `admitted, ${run.status}, ` +
      `deliveries ${run.deliveries.length}`}`);
    assertRefusedBeforeClaim(run, label);
  });
}

test('w-catalog-reference-census (CHECK tokens): a column whose name is only a prefix ' +
  'of a CHECK-named identifier is not refused, and a DROP of a column that only its own ' +
  'CHECK names completes', async () => {
  for (const change of ['RENAME COLUMN qt TO q2', 'DROP COLUMN qty']) {
    const run = await alterOverCoreHarness(schemaOf(CHECKED), `ALTER TABLE ${TABLE} ${change}`);
    assert.equal(run.status, MIGRATION_STATUS.COMPLETED,
      `${change}: ${run.admission.thrown?.message ?? run.status}`);
  }
});

test('w-catalog-reference-census (a key and a UNIQUE declared in another case than their ' +
  'columns): a RENAME of either completes with a record naming only the new column', async () => {
  const records = {};
  for (const [kind, change] of [['key', 'RENAME COLUMN tenant TO org'],
    ['unique', 'RENAME COLUMN email TO mail']]) {
    const run = await alterOverCoreHarness(schemaOf(CASED), `ALTER TABLE ${TABLE} ${change}`);
    const row = run.harness.state.tables[0];
    const schema = JSON.parse(row.schema_definition);
    records[kind] = {status: run.status, partitionKey: row.partition_key,
      primaryKey: schema.primaryKey, constraints: schema.tableConstraints.map((c) => c.columns)};
  }
  assert.deepEqual(records, {
    key: {status: MIGRATION_STATUS.COMPLETED, partitionKey: 'ID,org', primaryKey: ['ID', 'org'],
      constraints: [['ID', 'org'], ['EMAIL']]},
    unique: {status: MIGRATION_STATUS.COMPLETED, partitionKey: 'ID,TENANT',
      primaryKey: ['ID', 'TENANT'], constraints: [['ID', 'TENANT'], ['mail']]},
  });
});

// What a table holds: its columns and its UNIQUE column sets, as the real
// SQLite partition holds them and as the catalog record declares them.
function partitionHolds(db) {
  const unique = db.prepare(`PRAGMA index_list(${TABLE})`).all()
    .filter((index) => index.unique && index.origin === 'u')
    .map((index) => db.prepare(`PRAGMA index_info("${index.name}")`).all()
      .map((column) => column.name));
  return {columns: db.prepare(`PRAGMA table_info(${TABLE})`).all().map((c) => c.name),
    unique: unique.map((names) => names.join()).sort()};
}

function catalogHolds(schema) {
  const unique = [
    ...schema.columns.filter((column) => column.unique).map((column) => [column.name]),
    ...schema.tableConstraints.filter((constraint) =>
      constraint.type === MIGRATION_TABLE_CONSTRAINT_TYPE.UNIQUE).map((c) => c.columns)];
  return {columns: schema.columns.map((column) => column.name),
    unique: unique.map((names) => names.join()).sort()};
}

test('w-catalog-reference-census (identifiers equal only as SQLite folds them, ASCII ' +
  'A to Z): with columns "ä" and "Ä" and UNIQUE ("Ä"), a RENAME and a DROP of "ä" complete ' +
  'with a catalog record equal to what the real SQLite partition holds', async (t) => {
  const createSql = `CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY, "ä" TEXT, "Ä" TEXT, ` +
    'UNIQUE ("Ä"))';
  const held = {};
  for (const [kind, change] of [['rename', 'RENAME COLUMN "ä" TO x'], ['drop', 'DROP COLUMN "ä"']]) {
    const run = await alterOverCoreHarness(schemaOf(createSql), `ALTER TABLE ${TABLE} ${change}`);
    t.diagnostic(`MEASURED ${kind}: ${run.admission.thrown?.message ?? run.status}; catalog ` +
      `${run.harness.state.tables[0].schema_definition}`);
    held[kind] = {status: run.status,
      catalog: catalogHolds(JSON.parse(run.harness.state.tables[0].schema_definition)),
      partition: partitionHolds(run.dbs.get(`${TABLE}-p1`))};
  }
  assert.deepEqual(held, {
    rename: {status: MIGRATION_STATUS.COMPLETED, catalog: held.rename.partition,
      partition: {columns: ['id', 'x', 'Ä'], unique: ['Ä']}},
    drop: {status: MIGRATION_STATUS.COMPLETED, catalog: held.drop.partition,
      partition: {columns: ['id', 'Ä'], unique: ['Ä']}},
  });
});

const INDEX_ROWS = [
  ['a local index row naming the column', 'RENAME COLUMN note TO memo',
    {index_name: 'idx_note', column_names: '["note"]', is_global: 0}],
  ['a local index row naming the dropped column', 'DROP COLUMN note',
    {index_name: 'idx_note', column_names: '["note"]', is_global: 0}],
  ['a global index row naming the column', 'RENAME COLUMN note TO memo',
    {index_name: 'gidx_note', column_names: '["note"]', is_global: 1}],
  ['a global index on another column (its own row keeps the base key)',
    'RENAME COLUMN id TO uid',
    {index_name: 'gidx_email', column_names: '["email"]', is_global: 1}],
  ['an index row whose column list is not JSON (unreadable: names the column)',
    'RENAME COLUMN note TO memo', {index_name: 'idx_bad', column_names: 'not json', is_global: 0}],
  ['an index row whose column list is an object (unreadable: names the column)',
    'RENAME COLUMN note TO memo',
    {index_name: 'idx_bad', column_names: '{"columns":[]}', is_global: 0}],
  ['an index row whose column list is null (unreadable: names the column)',
    'RENAME COLUMN note TO memo', {index_name: 'idx_bad', column_names: null, is_global: 0}],
];

for (const [label, change, indexRow] of INDEX_ROWS) {
  test(`w-catalog-reference-census (${label}): refused at admission, typed, with 0 ` +
    'deliveries, no migration row and the catalog row unchanged', async (t) => {
    const run = await alterOverCoreHarness(schemaOf(SINGLE_KEY), `ALTER TABLE ${TABLE} ${change}`,
      {indices: [{table_id: TABLE, ...indexRow}]});
    t.diagnostic(`MEASURED: ${run.admission.thrown?.message ?? `admitted, ${run.status}`}`);
    assertRefusedBeforeClaim(run, label);
  });
}

test('w-catalog-reference-census (index rows that name nothing, and ADD): a RENAME past ' +
  'an index row whose column list is [] completes after 1 index read; an ADD reads no index ' +
  'row', async () => {
  const empty = await alterOverCoreHarness(schemaOf(SINGLE_KEY),
    `ALTER TABLE ${TABLE} RENAME COLUMN note TO memo`,
    {indices: [{table_id: TABLE, index_name: 'idx_none', column_names: '[]', is_global: 0}]});
  const add = await alterOverCoreHarness(schemaOf(SINGLE_KEY),
    `ALTER TABLE ${TABLE} ADD COLUMN extra TEXT`,
    {indices: [{table_id: TABLE, index_name: 'idx_note', column_names: '["note"]', is_global: 0}]});
  assert.deepEqual([empty, add].map((run) => ({status: run.status,
    indexReads: run.count(MIGRATION_SQL.SELECT_TABLE_INDEX_COLUMNS)})), [
    {status: MIGRATION_STATUS.COMPLETED, indexReads: 1},
    {status: MIGRATION_STATUS.COMPLETED, indexReads: 0},
  ]);
});

test('w-catalog-reference-census (a global index\'s own table): any ALTER of it is ' +
  'refused at admission, typed', async () => {
  const dataset = {...schemaOf(`CREATE TABLE ${TABLE} (note TEXT, id INTEGER, ` +
    'PRIMARY KEY (note, id))'), baseTableName: 'base', indexName: 'gidx_note',
  columnNames: ['note'], basePrimaryKeyColumns: ['id'], partitionKey: 'note'};
  for (const change of ['ADD COLUMN extra TEXT', 'RENAME COLUMN id TO uid']) {
    assertRefusedBeforeClaim(
      await alterOverCoreHarness(dataset, `ALTER TABLE ${TABLE} ${change}`), change);
  }
});

test('w-catalog-reference-census (schema parts that name no column, unreachable kinds): ' +
  'CREATE writes no `indices` into a user row, and no ALTER COLUMN TYPE form parses', () => {
  assert.equal(Object.hasOwn(schemaOf(KEYED), 'indices'), false);
  const parsed = ['ALTER COLUMN note TYPE TEXT', 'ALTER COLUMN note SET DATA TYPE TEXT',
    'MODIFY COLUMN note TEXT', 'MODIFY note TEXT', 'CHANGE note note TEXT']
    .filter((change) => {
      try {
        new SQLParser(`ALTER TABLE ${TABLE} ${change}`).parse();
        return true;
      } catch {
        return false;
      }
    });
  assert.deepEqual(parsed, [], 'ALTER_COLUMN_TYPE is unreachable from SQL');
});

// ---------------------------------------------------------------------------
// Over the two-advancers harness: the production tables and indices schemas.
// ---------------------------------------------------------------------------

function catalogRow(cluster, tableId = 'users') {
  const row = cluster.plane.replicaOf(NODE_A, TABLES_PARTITION)
    .prepare('SELECT * FROM tables WHERE table_id = ?').get(tableId);
  return row ? {...row} : null;
}

function migrationRows(cluster) {
  return cluster.plane.replicaOf(NODE_A, MIGRATIONS_PARTITION)
    .prepare('SELECT status, active_lane_key, error_message FROM schema_migrations').all();
}

function indexRows(cluster) {
  return cluster.plane.replicaOf(NODE_A, INDICES_PARTITION)
    .prepare('SELECT index_name, column_names FROM indices ORDER BY index_name').all();
}

// A local index named by its row (as CREATE INDEX leaves it) and a global
// index whose own catalog row is a tables row naming the base column.
function seedIndexes(cluster) {
  for (const db of cluster.user.dbs.values()) db.exec('CREATE INDEX idx_users_name ON users(name)');
  const insert = 'INSERT INTO indices (index_id, table_id, table_name, index_name, ' +
    'column_names, index_type, is_global, is_unique, state, created_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
  cluster.plane.replicate(INDICES_PARTITION, insert,
    ['idx-1', 'users', 'users', 'idx_users_name', '["name"]', 'btree', 0, 0, 'READY', 1]);
  cluster.plane.replicate(INDICES_PARTITION, insert,
    ['gidx-1', 'users', 'users', 'gidx_users_name', '["name"]', 'btree', 1, 0, 'READY', 1]);
  cluster.plane.replicate(TABLES_PARTITION, 'INSERT INTO tables (table_id, table_name, ' +
    'schema_definition, partition_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ['gidx_users_name', 'gidx_users_name', JSON.stringify({tableName: 'gidx_users_name',
    columns: [{name: 'name', type: 'TEXT'}, {name: 'id', type: 'INTEGER'}],
    primaryKey: ['name', 'id'], baseTableName: 'users', indexName: 'gidx_users_name',
    columnNames: ['name'], basePrimaryKeyColumns: ['id'], partitionKey: 'name'}),
  'name', 1, 1]);
}

// Every partition delivery of either node, recorded and then executed.
function deliveringTo(deliveries) {
  return (nodeId, args, execute) => {
    deliveries.push(args[0]);
    return execute(...args);
  };
}

async function completeOnClusterA(cluster, sql) {
  const admission = await outcomeOf(admit(cluster.a, sql));
  if (admission.answer) {
    mock.timers.enable({apis: ['setTimeout']});
    try {
      await pumpVirtualClock(cluster.a.coordinator.recoverMigrations());
    } finally {
      mock.timers.reset();
    }
  }
  return admission;
}

test('w-catalog-reference-census (index rows over the production schemas): a RENAME of ' +
  'a column named by a local index row and a global index row is refused at admission, ' +
  'typed, with 0 deliveries and the catalog and index rows unchanged', async (t) => {
  const deliveries = [];
  const cluster = composeCluster({partitionHook: deliveringTo(deliveries)});
  seedIndexes(cluster);
  const before = {users: catalogRow(cluster), dataset: catalogRow(cluster, 'gidx_users_name'),
    indices: indexRows(cluster)};
  const admission = await completeOnClusterA(cluster,
    'ALTER TABLE users RENAME COLUMN name TO nick');
  // The DDL rebuildIndex builds from the row (index-service-partition-methods.js).
  const rebuild = (() => {
    try {
      const copy = new Database(cluster.user.dbs.get(USER_PARTITIONS[0]).serialize());
      copy.exec('CREATE INDEX idx_rebuilt ON users(name)');
      return 'applies';
    } catch (error) {
      return error.message;
    }
  })();
  t.diagnostic(`MEASURED: admission ${admission.thrown?.code ?? 'admitted'}; status ` +
    `${durableMigrationStatus(cluster)}; index rows ${JSON.stringify(indexRows(cluster))}; ` +
    `partition index columns ${JSON.stringify(cluster.user.dbs.get(USER_PARTITIONS[0])
      .prepare('PRAGMA index_info(idx_users_name)').all().map((column) => column.name))}; ` +
    `dataset columnNames ${JSON.parse(catalogRow(cluster, 'gidx_users_name')
      .schema_definition).columnNames}; rebuild from the row: ${rebuild}`);
  assert.deepEqual({
    code: admission.thrown?.code, retryable: admission.thrown?.retryable,
    deliveries: deliveries.length, migrations: migrationRows(cluster),
    users: catalogRow(cluster), dataset: catalogRow(cluster, 'gidx_users_name'),
    indices: indexRows(cluster),
  }, {
    code: MIGRATION_ERROR_CODE.SPEC_INVALID_FOR_SOURCE, retryable: false,
    deliveries: 0, migrations: [], ...before,
  });
});

test('w-catalog-reference-census (index-row read unavailable): admission answers its ' +
  'existing retryable storage refusal, never "no index found", with nothing written',
async () => {
  const deliveries = [];
  const cluster = composeCluster({partitionHook: deliveringTo(deliveries),
    readHook: (nodeId, args, executeRead) =>
      (args[0] === MIGRATION_SQL.SELECT_TABLE_INDEX_COLUMNS ?
        {success: false, error: 'indices replica unavailable'} :
        executeRead(...args))});
  const before = catalogRow(cluster);
  const admission = await completeOnClusterA(cluster,
    'ALTER TABLE users RENAME COLUMN name TO nick');
  assert.deepEqual({code: admission.thrown?.code, retryable: admission.thrown?.retryable,
    deliveries: deliveries.length, migrations: migrationRows(cluster),
    users: catalogRow(cluster)},
  {code: MIGRATION_ERROR_CODE.STORAGE_UNAVAILABLE, retryable: true,
    deliveries: 0, migrations: [], users: before});
});

test('w-catalog-reference-census (an in-flight split holds the transition record): the ' +
  'bind refuses TOPOLOGY_IN_FLIGHT after the claim, with 0 partition deliveries, the ' +
  'catalog row byte-equal, the lane released and no non-terminal migration row',
async (t) => {
  const deliveries = [];
  const cluster = composeCluster({partitionHook: deliveringTo(deliveries)});
  cluster.plane.replicate(TABLES_PARTITION, 'UPDATE tables SET partition_transition_state = ?, ' +
    'partition_transition_metadata = ? WHERE table_id = ?',
  ['split_preparing', JSON.stringify({workflowId: 'split-users-1', primaryKeyColumn: 'id'}),
    'users']);
  const before = catalogRow(cluster);
  const admission = await completeOnClusterA(cluster,
    'ALTER TABLE users RENAME COLUMN id TO uid');
  const rows = migrationRows(cluster);
  t.diagnostic(`MEASURED: admission ${admission.thrown?.code ?? 'admitted'}; rows ` +
    JSON.stringify(rows));
  assert.deepEqual({
    code: admission.thrown?.code, deliveries: deliveries.length,
    catalog: catalogRow(cluster), lanes: rows.map((row) => row.active_lane_key),
    nonTerminal: rows.filter((row) => !MIGRATION_TERMINAL_STATUSES.has(row.status)),
  }, {
    code: MIGRATION_ERROR_CODE.TOPOLOGY_IN_FLIGHT, deliveries: 0, catalog: before,
    lanes: [null], nonTerminal: [],
  });
});

// ---------------------------------------------------------------------------
// Routing and the one owner of the target record, over the real catalog.
// ---------------------------------------------------------------------------

const ROUTING_PARTITIONS = Object.freeze([
  {partition_id: USER_PARTITIONS[0], table_id: 'users', partition_key_start: null,
    partition_key_end: 10, partition_key_type: 'INTEGER', partition_version: 1},
  {partition_id: USER_PARTITIONS[1], table_id: 'users', partition_key_start: 10,
    partition_key_end: null, partition_key_type: 'INTEGER', partition_version: 1},
]);

// The partitions a statement is routed to, or the routing's refusal.
function routeOf(tableInfo, sql) {
  try {
    return routeWith(tableInfo, sql);
  } catch (error) {
    return `threw ${error.code} ${error.message}`;
  }
}

function routeWith(tableInfo, sql) {
  const resolver = new PartitionResolver({});
  const ast = new SQLParser(sql).parse();
  if (ast.type === 'SELECT') {
    return resolver.resolvePartitions('users', ast.where, ROUTING_PARTITIONS.map((p) => ({...p})),
      {tableInfo, params: []});
  }
  const writes = new DistributedWriteCoordinator({partitionResolver: resolver,
    getTablePartitions: () => ROUTING_PARTITIONS.map((p) => ({...p})),
    getTableInfo: () => tableInfo});
  return [...writes.createWritePlan(ast, []).partitionStatements.keys()];
}

// RENAME id TO uid completed over the two-advancers harness; every UPDATE of
// `tables` recorded with its SET list.
async function renameKeyOverCluster() {
  const tablesWrites = [];
  const cluster = composeCluster({writeHook: (nodeId, args, executeWrite) => {
    const set = UPDATE_TABLES.exec(args[0]);
    if (set) tablesWrites.push({set: set[1], sql: args[0]});
    return executeWrite(...args);
  }});
  const before = catalogRow(cluster);
  const admission = await completeOnClusterA(cluster, 'ALTER TABLE users RENAME COLUMN id TO uid');
  return {admission, after: catalogRow(cluster), before, cluster, tablesWrites};
}

test('w-routing-after-rename: over two key ranges, a point read by the renamed key prunes ' +
  'to its partition, an INSERT routes by the renamed key in any column position, and no ' +
  'primary key lands in two partitions', async (t) => {
  const {after, before, cluster} = await renameKeyOverCluster();
  assert.equal(durableMigrationStatus(cluster), MIGRATION_STATUS.COMPLETED);
  const routes = {
    pointRead: routeOf(after, 'SELECT * FROM users WHERE uid = 15'),
    keyLast: routeOf(after, 'INSERT INTO users (name, uid) VALUES (5, 15)'),
    keyFirst: routeOf(after, 'INSERT INTO users (uid, name) VALUES (15, \'y\')'),
  };
  t.diagnostic(`MEASURED post-cutover partition_key ${after.partition_key}; routes ` +
    JSON.stringify(routes));
  // A node whose cache still holds the pre-cutover row (fed directly; the
  // cache change path itself is not exercised here).
  const lagging = (sql) => routeOf(before, sql);
  t.diagnostic('MEASURED lagging row (pre-cutover) routes: ' + JSON.stringify({
    keyLast: lagging('INSERT INTO users (name, uid) VALUES (5, 15)'),
    pointRead: lagging('SELECT * FROM users WHERE uid = 15')}));
  for (const [sql, ids] of [
    ['INSERT INTO users (name, uid) VALUES (5, 15)', routes.keyLast],
    ['INSERT INTO users (uid, name) VALUES (15, \'y\')', routes.keyFirst],
  ]) {
    for (const id of Array.isArray(ids) ? ids : []) {
      try {
        cluster.user.dbs.get(id).exec(sql);
      } catch {
        // The owning partition refuses the duplicate key.
      }
    }
  }
  const holding = USER_PARTITIONS.filter((id) => cluster.user.dbs.get(id)
    .prepare('SELECT 1 FROM users WHERE uid = 15').get());
  assert.deepEqual({...routes, holding}, {pointRead: [USER_PARTITIONS[1]],
    keyLast: [USER_PARTITIONS[1]], keyFirst: [USER_PARTITIONS[1]],
    holding: [USER_PARTITIONS[1]]});
});

test('w-one-target-schema-owner: the builder builds the whole post-cutover schema for ' +
  'every ALTER kind (the stored target carries no partition key copy), and the cutover ' +
  'writes it with the key derived from it in its one compare-and-set, the WHERE unchanged',
async () => {
  const build = (createSql, change) => MigrationCoordinator.prototype.buildTargetSchema.call({},
    JSON.stringify(schemaOf(createSql)), new MigrationPipeline({migrationCoordinator: {}})
      .buildAlterSpec(new SQLParser(`ALTER TABLE ${TABLE} ${change}`).parse()), 'mig-owner');
  const targets = {
    add: build(KEYED, 'ADD COLUMN extra TEXT'),
    drop: build(KEYED, 'DROP COLUMN note'),
    renameMember: build(KEYED, 'RENAME COLUMN tenant TO org'),
    renameUnique: build(KEYED, 'RENAME COLUMN email TO mail'),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(targets).map(([kind, target]) =>
    [kind, {storedKeyCopy: Object.hasOwn(target, 'partitionKey'),
      primaryKey: target.schema.primaryKey,
      constraints: target.schema.tableConstraints.map((c) => c.columns)}])), {
    add: {storedKeyCopy: false, primaryKey: ['id', 'tenant'],
      constraints: [['id', 'tenant'], ['email']]},
    drop: {storedKeyCopy: false, primaryKey: ['id', 'tenant'],
      constraints: [['id', 'tenant'], ['email']]},
    renameMember: {storedKeyCopy: false, primaryKey: ['id', 'org'],
      constraints: [['id', 'org'], ['email']]},
    renameUnique: {storedKeyCopy: false, primaryKey: ['id', 'tenant'],
      constraints: [['id', 'tenant'], ['mail']]},
  });

  const {after, cluster, tablesWrites} = await renameKeyOverCluster();
  const catalogWrites = tablesWrites.filter((write) =>
    /\b(?:schema_definition|partition_key)\s*=/u.test(write.set));
  const physical = cluster.user.executed.filter((entry) => ALTER.test(entry.sql)).length;
  assert.deepEqual({
    status: durableMigrationStatus(cluster),
    catalogWrites: catalogWrites.map((write) => write.sql),
    partitionKey: after.partition_key,
    readerKey: resolveDeclaredPrimaryKeyColumns(after),
    columns: JSON.parse(after.schema_definition).columns.map((column) => column.name),
    physical,
  }, {
    status: MIGRATION_STATUS.COMPLETED,
    catalogWrites: [MIGRATION_SQL.UPDATE_TABLE_SCHEMA_FROM_SOURCE],
    partitionKey: 'uid', readerKey: ['uid'], columns: ['uid', 'name'],
    physical: USER_PARTITIONS.length,
  });
  assert.match(MIGRATION_SQL.UPDATE_TABLE_SCHEMA_FROM_SOURCE,
    /WHERE table_id = \? AND schema_definition = \?$/u, 'the compare-and-set WHERE');
});

test('w-unique-after-rename: the cross-partition UNIQUE check refuses a duplicate on the ' +
  'renamed column', async (t) => {
  const run = await alterOverCoreHarness(schemaOf(KEYED),
    `ALTER TABLE ${TABLE} RENAME COLUMN email TO mail`,
    {partitionIds: [`${TABLE}-p1`, `${TABLE}-p2`]});
  assert.equal(run.status, MIGRATION_STATUS.COMPLETED);
  run.dbs.get(`${TABLE}-p1`).exec(`INSERT INTO ${TABLE} (id, tenant, mail) VALUES (1, 'a', 'a@x')`);
  const probes = [];
  const splitKey = JSON.stringify([10, '']);
  const uniquePartitions = [
    {partition_id: `${TABLE}-p1`, table_id: TABLE, partition_key_start: null,
      partition_key_end: splitKey, partition_key_type: 'COMPOSITE', partition_version: 1},
    {partition_id: `${TABLE}-p2`, table_id: TABLE, partition_key_start: splitKey,
      partition_key_end: null, partition_key_type: 'COMPOSITE', partition_version: 1},
  ];
  const writes = new DistributedWriteCoordinator({
    getTablePartitions: () => uniquePartitions.map((p) => ({...p})),
    getTableInfo: () => run.harness.state.tables[0],
    queryExecutor: {executeOnPartitions: async (ids, probeSql, params) => {
      probes.push(probeSql);
      return ids.map((id) => ({success: true,
        rows: run.dbs.get(id).prepare(probeSql).all(...params)}));
    }}});
  const outcome = await outcomeOf(writes.enforceCrossPartitionUniqueConstraints(
    new SQLParser(`INSERT INTO ${TABLE} (id, tenant, mail) VALUES (20, 'b', 'a@x')`).parse(), []));
  t.diagnostic(`MEASURED: ${outcome.thrown ? `refused ${outcome.thrown.code}` : 'admitted'}, ` +
    `${probes.length} probes`);
  assert.equal(outcome.thrown?.code, 'SQLITE_CONSTRAINT_UNIQUE');
});

// ---------------------------------------------------------------------------
// The cutover derives the partition key from the stored target schema.
// ---------------------------------------------------------------------------

function withStoredTarget(state, rewrite) {
  const row = state.migrations[0];
  if (!row.damaged) {
    row.target_schema = rewrite(row.target_schema);
    row.damaged = true;
  }
}

function keylessTarget(targetBytes) {
  const target = JSON.parse(targetBytes);
  const {primaryKey: _primaryKey, ...schema} = target.schema;
  return JSON.stringify({...target, schema: {...schema,
    columns: schema.columns.map(({primaryKey: _flag, ...column}) => column),
    tableConstraints: schema.tableConstraints.filter((c) =>
      c.type !== MIGRATION_TABLE_CONSTRAINT_TYPE.PRIMARY_KEY)}});
}

const DAMAGED_TARGETS = [
  ['unparseable', () => 'not json'],
  ['no schema', (bytes) => JSON.stringify({alterSpec: JSON.parse(bytes).alterSpec})],
  ['no key columns', keylessTarget],
];

for (const [label, rewrite] of DAMAGED_TARGETS) {
  test('w-cutover-derived-partition-key (stored target damaged after the partitions altered: ' +
    `${label}): the cutover writes nothing, keeps custody and the lane, with its typed ` +
    'code on the attempt record, logged once per advance', async (t) => {
    const run = await alterOverCoreHarness(schemaOf(KEYED),
      `ALTER TABLE ${TABLE} RENAME COLUMN note TO memo`,
      {afterDelivery: (state) => withStoredTarget(state, rewrite)});
    const row = run.harness.state.migrations[0];
    const catalogOf = (rows) => rows.map((table) => ({
      schema: table.schema_definition, key: table.partition_key ?? null}));
    const exposure = `${MIGRATION_ERROR_CODE.CUTOVER_TARGET_INVALID} ` +
      `${MIGRATION_ERROR_CODE.CUTOVER_TARGET_INVALID}: `;
    t.diagnostic(`MEASURED: ${run.status}; ${row?.error_message}; ${run.advances} advances; ` +
      `error logs ${JSON.stringify(run.errorLogs.slice(0, 1))} x ${run.errorLogs.length}`);
    assert.deepEqual({
      status: run.status, deliveries: run.deliveries.length,
      catalogWrites: run.count(MIGRATION_SQL.UPDATE_TABLE_SCHEMA_FROM_SOURCE),
      catalog: catalogOf(run.harness.state.tables),
      custody: run.harness.state.tables[0].partition_transition_state,
      laneHeld: Boolean(row.active_lane_key),
      attempt: String(row.error_message).startsWith(
        `${MIGRATION_ERROR_CODE.CUTOVER_TARGET_INVALID}: `),
      exposures: run.errorLogs.filter((entry) => entry.startsWith(exposure)).length,
      otherErrors: run.errorLogs.filter((entry) => !entry.startsWith(exposure)),
    }, {
      status: MIGRATION_STATUS.CUTOVER_PENDING, deliveries: 1, catalogWrites: 0,
      catalog: catalogOf(run.catalogBefore), custody: 'schema_migration', laneHeld: true,
      attempt: true, exposures: run.advances,
      otherErrors: [],
    });
  });
}

test('w-cutover-derived-partition-key (an older-shape stored target carrying a ' +
  'partitionKey of \'\' or a wrong value): the copy is ignored and the written key is ' +
  'CREATE\'s', async () => {
  const createKey = derivePartitionKey(schemaOf(`CREATE TABLE ${TABLE} (id INTEGER, ` +
    'org TEXT, email TEXT, note TEXT, PRIMARY KEY (id, org), UNIQUE (email))').primaryKey);
  const written = [];
  for (const copy of ['', 'note']) {
    const run = await alterOverCoreHarness(schemaOf(KEYED),
      `ALTER TABLE ${TABLE} RENAME COLUMN tenant TO org`, {afterAdmission: (state) =>
        withStoredTarget(state, (bytes) => JSON.stringify({...JSON.parse(bytes),
          partitionKey: copy}))});
    written.push({status: run.status, partitionKey: run.harness.state.tables[0].partition_key});
  }
  assert.deepEqual(written, [
    {status: MIGRATION_STATUS.COMPLETED, partitionKey: createKey},
    {status: MIGRATION_STATUS.COMPLETED, partitionKey: createKey},
  ]);
  assert.equal(createKey, 'id,org');
});
