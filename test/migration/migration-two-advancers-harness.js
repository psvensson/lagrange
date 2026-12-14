/**
 * The two-advancer composition of one schema migration: two nodes, each with
 * a real MigrationCoordinator and MigrationPipeline over a real SQLQueryEngine
 * for reads, over one durable control plane and one set of user-table
 * partitions. What is real and what is substituted is stated in
 * test/migration/migration-two-advancers-one-migration.test.js.
 *
 * Schedule seams (none of which takes the decision under test):
 *  - writeSchedule.beforeWrite(sql, params): runs before an autocommit
 *    control-plane write applies (another advancer's write landing first);
 *  - writeSchedule.afterWrite(sql, params): runs after an autocommit write or
 *    a COMMIT has applied, so a schedule gates on the store's own writes;
 *  - options.partitionHook(nodeId, args, execute): a node's partition delivery;
 *  - options.writeHook(nodeId, args, executeWrite): a node's control-plane write;
 *  - options.readHook(nodeId, args, executeRead): a node's control-plane read
 *    through its engine.
 */

import {mock} from 'node:test';
import Database from 'better-sqlite3';

import {
  INDICES_SCHEMA,
  PARTITIONS_SCHEMA,
  TABLES_SCHEMA,
} from '../../src/bootstrap/system-table-core-schema-definitions.js';
import {
  SCHEMA_MIGRATION_PARTITIONS_SCHEMA,
  SCHEMA_MIGRATIONS_SCHEMA,
} from '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {generateCreateIndexSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {renderTableDefinitionSql} from '../../src/query/sql-table-definition.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {seedPartitionRow, seedTableRow} from
  '../../src/bootstrap/seed-foundation-rows.js';
import {CDCIntegrationService} from '../../src/cdc/cdc-integration-service.js';
import {createControlPlaneRuntimeBundle} from
  '../../src/control-plane/control-plane-runtime-bundle.js';
import {MigrationCoordinator} from '../../src/migration/migration-coordinator.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {createMockSystemCache} from '../query/sql-query-engine-test-support.js';
import {attachOwnStateReads} from './migration-own-state-read-double.js';

const NODE_A = 'node-a';
const NODE_B = 'node-b';
const SEED_MS = 1_000_000;
// The catalog's index rows are read by a migration admission.
const SYSTEM_SCHEMAS = [TABLES_SCHEMA, PARTITIONS_SCHEMA, INDICES_SCHEMA,
  SCHEMA_MIGRATIONS_SCHEMA, SCHEMA_MIGRATION_PARTITIONS_SCHEMA];
const MIGRATIONS_PARTITION =
  INITIAL_PARTITION_IDS[SCHEMA_MIGRATIONS_SCHEMA.tableName];
const MIGRATION_PARTITIONS_PARTITION =
  INITIAL_PARTITION_IDS[SCHEMA_MIGRATION_PARTITIONS_SCHEMA.tableName];
const USER_SCHEMA = Object.freeze({tableName: 'users', columns: [
  {name: 'id', type: 'INTEGER', primaryKey: true},
  {name: 'name', type: 'TEXT'}]});
const USER_PARTITIONS = ['users-p1', 'users-p2'];
const SELECT = /^\s*SELECT\b/iu;
const ALTER = /^\s*ALTER\s+TABLE/iu;
const WRITE_TABLE = /^\s*(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(\w+)/iu;
const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK)\s*$/iu;
const SILENT_LOGGER = Object.freeze({debug() {}, error() {}, info() {}, warn() {}});
const SETTLED_REPLAY = 'applied-outcome-retained';

// A replica's table exactly as a partition creates it (its DDL owner,
// partition-service-table-bootstrap.js createTableAndIndexes): a table-level
// primary key the schema declares without tableConstraints is not rendered.
function createDb(schema) {
  const db = new Database(':memory:');
  db.exec(renderTableDefinitionSql(schema.tableName, schema));
  for (const sql of generateCreateIndexSQL(schema)) db.exec(sql);
  return db;
}

function runOn(db, sql, params = []) {
  const statement = db.prepare(sql);
  if (statement.reader) {
    const rows = statement.all(...params);
    return {count: rows.length, rows, success: true};
  }
  return {changes: statement.run(...params).changes, count: 0, rows: [],
    success: true};
}

/**
 * The control-plane replicas: a (leader) and b (follower) per system table.
 * @return {Object} {replicaOf, replicate, router, services}.
 */
function createControlPlane() {
  const dbs = new Map();
  const services = [];
  for (const schema of SYSTEM_SCHEMAS) {
    const partitionId = INITIAL_PARTITION_IDS[schema.tableName];
    for (const nodeId of [NODE_A, NODE_B]) {
      const address = `${nodeId}/partition/${partitionId}`;
      dbs.set(address, createDb(schema));
      services.push({address, node_id: nodeId, partition_id: partitionId,
        raft_role: nodeId === NODE_A ? 'leader' : 'follower',
        service_id: `${partitionId}-${nodeId}`, service_type: 'partition',
        status: 'active'});
    }
  }
  const replicaOf = (nodeId, partitionId) =>
    dbs.get(`${nodeId}/partition/${partitionId}`);
  const replicate = (partitionId, sql, params) => {
    const leader = runOn(replicaOf(NODE_A, partitionId), sql, params);
    runOn(replicaOf(NODE_B, partitionId), sql, params);
    return leader;
  };
  const router = {
    async deliver(address, message) {
      const [nodeId, , partitionId] = address.split('/');
      return buildDeliveryEnvelope({acknowledged: true},
        runOn(replicaOf(nodeId, partitionId), message.sql, message.params));
    },
  };
  return {replicaOf, replicate, router, services};
}

/**
 * The committed write path double: autocommit writes apply at once, a
 * session's writes at COMMIT. `beforeWrite` is the schedule's seam: it runs
 * before a statement applies and may change durable state (another advancer's
 * write landing first). `afterWrite` runs once a write or a COMMIT applied.
 * @param {Object} plane The control plane.
 * @param {Object} schedule {beforeWrite, afterWrite: function(string, Array)}.
 * @return {function(string, Array, Object): Promise<Object>} executeWrite.
 */
function createWritePath(plane, schedule) {
  const sessions = new Map();

  function apply(sql, params) {
    return plane.replicate(INITIAL_PARTITION_IDS[WRITE_TABLE.exec(sql)[1]], sql, params);
  }

  function transactionControl(verb, sessionId) {
    if (verb === 'BEGIN') sessions.set(sessionId, []);
    if (verb === 'COMMIT') {
      for (const entry of sessions.get(sessionId) || []) apply(entry.sql, entry.params);
      schedule.afterWrite?.(verb, []);
    }
    if (verb !== 'BEGIN') sessions.delete(sessionId);
    return {success: true, transactionId: sessionId};
  }

  return async function executeWrite(sql, params = [], options = {}) {
    const control = TRANSACTION_CONTROL.exec(sql);
    if (control) return transactionControl(control[1].toUpperCase(), options.sessionId);
    if (sessions.has(options.sessionId)) {
      sessions.get(options.sessionId).push({params, sql});
      return {changes: 1, rows: [], success: true};
    }
    schedule.beforeWrite?.(sql, params);
    const applied = apply(sql, params);
    schedule.afterWrite?.(sql, params);
    return {affectedRows: applied.changes, rows: [], success: true};
  };
}

/**
 * The user-table partitions. A write is delivered under the caller's entryId
 * or under one id minted per delivery (query-executor-unknown-outcome.js
 * withWriteEntryIdentity); a delivery whose entryId has a recorded outcome is
 * answered that outcome and not executed again.
 * @param {Object} schedule {alterBarrier: ?function, slowSecondPartitionMs}.
 * @return {Object} {dbs, executeOnPartition, executed}.
 */
function createUserPartitions(schedule) {
  const dbs = new Map(USER_PARTITIONS.map((partitionId, index) => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO users (id, name) VALUES (?, ?), (?, ?)')
      .run(index * 10 + 1, 'ada', index * 10 + 2, 'bob');
    return [partitionId, db];
  }));
  const outcomes = new Map();
  const executed = [];
  let minted = 0;

  async function holdAlter(partitionId) {
    if (partitionId === USER_PARTITIONS[0] && schedule.alterBarrier) {
      await schedule.alterBarrier();
    }
    if (partitionId === USER_PARTITIONS[1] && schedule.slowSecondPartitionMs) {
      await new Promise((resolve) => setTimeout(resolve, schedule.slowSecondPartitionMs));
    }
  }

  function apply(partitionId, sql, params) {
    try {
      const answer = runOn(dbs.get(partitionId), sql, params);
      if (ALTER.test(sql)) executed.push({partitionId, sql});
      return answer;
    } catch (error) {
      return {error: error.message, rows: [], success: false};
    }
  }

  async function executeOnPartition(
    partitionId, sql, params, forRead, _preferLeader, _preferSameLatencyGroup,
    executionOptions,
  ) {
    if (ALTER.test(sql)) await holdAlter(partitionId);
    minted += 1;
    const key = `${partitionId}|${executionOptions?.entryId || `executor-minted-${minted}`}`;
    const isWrite = !forRead && !SELECT.test(sql);
    if (isWrite && outcomes.has(key)) {
      return {...outcomes.get(key), changes: 0, settledReplay: SETTLED_REPLAY};
    }
    const answer = apply(partitionId, sql, params);
    if (isWrite) outcomes.set(key, answer);
    return answer;
  }
  return {dbs, executeOnPartition, executed};
}

function userPartitionRow(partitionId) {
  return {...seedPartitionRow(USER_SCHEMA, NODE_A, SEED_MS),
    partition_id: partitionId};
}

/**
 * Two nodes, each with a real engine for reads and a coordinator and pipeline
 * over it; the user table is registered in the catalog.
 * @param {Object} options {alterBarrier, slowSecondPartitionMs, partitionHook,
 *   writeHook}.
 * @return {Object} The harness.
 */
function composeCluster(options = {}) {
  const plane = createControlPlane();
  const routingServices = [];
  const systemCache = createMockSystemCache(
    SYSTEM_SCHEMAS.map((schema) => seedTableRow(schema, SEED_MS)),
    [...SYSTEM_SCHEMAS.map((schema) => seedPartitionRow(schema, NODE_A, SEED_MS)),
      ...USER_PARTITIONS.map(userPartitionRow)],
    routingServices);
  routingServices.push(...plane.services);
  const writeSchedule = {afterWrite: null, beforeWrite: null};
  const executeWrite = createWritePath(plane, writeSchedule);
  const user = createUserPartitions(options);
  executeWrite('INSERT INTO tables (table_id, table_name, schema_definition, ' +
    'partition_key, partition_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ['users', 'users', JSON.stringify(USER_SCHEMA), 'id', USER_PARTITIONS.length, SEED_MS, SEED_MS]);
  for (const partitionId of USER_PARTITIONS) {
    executeWrite('INSERT INTO partitions (partition_id, table_id, table_name, ' +
      'partition_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [partitionId, 'users', 'users', 1, SEED_MS, SEED_MS]);
  }
  const nodeOf = (nodeId) => {
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: plane.router, nodeId, systemCache});
    const write = (...args) => (options.writeHook ?
      options.writeHook(nodeId, args, executeWrite) :
      executeWrite(...args));
    const executeRead = (...args) => engine.executeQuery(...args);
    const read = (...args) => (options.readHook ?
      options.readHook(nodeId, args, executeRead) :
      executeRead(...args));
    const executeQuery = (sql, params, queryOptions) => (SELECT.test(sql) ?
      read(sql, params, queryOptions) :
      write(sql, params, queryOptions));
    // The production control-plane gateway over a production CDC service
    // whose SQL runs through this node's control-plane reads and writes.
    const cdc = new CDCIntegrationService({nodeId, sqlQueryEngine: {executeQuery}});
    cdc.initialize();
    cdc.logger = SILENT_LOGGER;
    const gateway = createControlPlaneRuntimeBundle({nodeId,
      getCdcIntegrationService: () => cdc, getMessageRouter: () => null})
      .controlPlaneSystemTableGateway;
    const sqlCore = {
      executeQuery,
      getControlPlaneSystemTableGateway: () => gateway,
      queryExecutor: {executeOnPartition: (...args) => (options.partitionHook ?
        options.partitionHook(nodeId, args, user.executeOnPartition) :
        user.executeOnPartition(...args))},
    };
    attachOwnStateReads(sqlCore, {nodeId});
    const coordinator = new MigrationCoordinator({logger: SILENT_LOGGER,
      sqlCore, systemTableCache: systemCache});
    // The authoritative read of a table's record: the tables leader replica.
    // (No record owner at HEAD 2ca21c0c5, where the witnesses are measured red
    // on their properties, not on this setup.)
    if (coordinator.migrationRecordOwner) {
      coordinator.migrationRecordOwner().readAuthoritativeWorkflowRecord =
        async (tableId) => plane.replicaOf(NODE_A, INITIAL_PARTITION_IDS.tables)
          .prepare('SELECT * FROM tables WHERE table_id = ?').get(tableId) ?? null;
    }
    const pipeline = new MigrationPipeline({logger: SILENT_LOGGER,
      migrationCoordinator: coordinator});
    return {coordinator, pipeline};
  };
  return {a: nodeOf(NODE_A), b: nodeOf(NODE_B), plane, user, writeSchedule};
}

async function admit(node, sql) {
  return node.pipeline.handleAlterTable(new SQLParser(sql).parse());
}

function durableState(cluster) {
  const migrations = cluster.plane.replicaOf(NODE_A, MIGRATIONS_PARTITION);
  const tables = cluster.plane.replicaOf(NODE_A,
    INITIAL_PARTITION_IDS[TABLES_SCHEMA.tableName]);
  return {
    catalog: JSON.parse(tables.prepare('SELECT schema_definition FROM tables ' +
      'WHERE table_id = ?').get('users').schema_definition)
      .columns.map((column) => column.name),
    migrations: migrations.prepare('SELECT status, error_message FROM ' +
      'schema_migrations ORDER BY created_at, migration_id').all(),
    physical: USER_PARTITIONS.map((partitionId) => cluster.user.dbs
      .get(partitionId).prepare('PRAGMA table_info(users)').all()
      .map((column) => column.name)),
  };
}

// The durable status of the one migration (on the leader replica), or null.
function durableMigrationStatus(cluster) {
  return cluster.plane.replicaOf(NODE_A, MIGRATIONS_PARTITION)
    .prepare('SELECT status FROM schema_migrations').get()?.status ?? null;
}

// The durable per-partition migration statuses, in partition order.
function durablePartitionStatuses(cluster) {
  return cluster.plane.replicaOf(NODE_A, MIGRATION_PARTITIONS_PARTITION)
    .prepare('SELECT partition_id, status FROM schema_migration_partitions ' +
      'ORDER BY partition_id').all();
}

// The durable per-partition migration records (status, attempt count, error),
// in partition order.
function durablePartitionRecords(cluster) {
  return cluster.plane.replicaOf(NODE_A, MIGRATION_PARTITIONS_PARTITION)
    .prepare('SELECT partition_id, status, retry_count, error_message ' +
      'FROM schema_migration_partitions ORDER BY partition_id').all();
}

function advanceOnBothNodes(cluster) {
  return Promise.all([cluster.a.coordinator.recoverMigrations(),
    cluster.b.coordinator.recoverMigrations()]);
}

// Advance the mocked clock only when the system is idle on a timer: each
// round lets every pending promise settle, then fires the next timer.
async function pumpVirtualClock(promise) {
  let settled = false;
  const markSettled = () => {
    settled = true;
  };
  promise.then(markSettled, markSettled);
  for (let round = 0; round < 400 && !settled; round += 1) {
    for (let flush = 0; flush < 20; flush += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    mock.timers.tick(100);
  }
  await promise;
}

// Both advancers issue the first partition's ALTER before either records it:
// the first ALTER is held until the second arrives, which then runs first.
function twoArrivalBarrier() {
  const held = [];
  let arrivals = 0;
  return async () => {
    arrivals += 1;
    if (arrivals === 2) {
      for (const release of held.splice(0)) release();
      return;
    }
    if (arrivals === 1) await new Promise((resolve) => held.push(resolve));
  };
}

function gate() {
  let open = null;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return {open, opened};
}

// The other advancer's transition lands between this advancer's read of the
// migration and its transition's write.
function otherAdvancerMovesBeforeWrite(cluster, migrationId, status) {
  const database = cluster.plane.replicaOf(NODE_A, MIGRATIONS_PARTITION);
  cluster.writeSchedule.beforeWrite = (sql) => {
    if (/^\s*UPDATE\s+schema_migrations\b/iu.test(sql)) {
      cluster.writeSchedule.beforeWrite = null;
      database.prepare('UPDATE schema_migrations SET status = ?, current_stage = ? ' +
        'WHERE migration_id = ?').run(status, status, migrationId);
    }
  };
}

async function admittedMigrationId(cluster, sql = 'ALTER TABLE users ADD COLUMN x TEXT') {
  await admit(cluster.a, sql);
  return cluster.plane.replicaOf(NODE_A, MIGRATIONS_PARTITION)
    .prepare('SELECT migration_id FROM schema_migrations').get().migration_id;
}

export {
  ALTER,
  MIGRATIONS_PARTITION,
  NODE_A,
  NODE_B,
  USER_PARTITIONS,
  admit,
  admittedMigrationId,
  advanceOnBothNodes,
  composeCluster,
  durableMigrationStatus,
  durablePartitionRecords,
  durablePartitionStatuses,
  durableState,
  gate,
  otherAdvancerMovesBeforeWrite,
  pumpVirtualClock,
  twoArrivalBarrier,
};
