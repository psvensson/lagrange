/**
 * Quest migration-advance-cas-and-exactly-once-steps, receipts
 * two-advancers-slow-winner-keeps-column and terminal-status-never-overwritten.
 *
 * Any number of nodes may advance one schema migration at once, and the
 * outcome equals one advancer's. On e2fd8f8bf the schedule below ends with the
 * live migration FAILED: one ALTER TABLE ADD COLUMN, two nodes recover the
 * same migration, both ALTER the first partition, the one that arrives second
 * wins, the other repeats an ALTER the partition already applied
 * ("duplicate column name: x", SQLITE_ERROR), exhausts its ~700 ms retry
 * budget (migration-coordinator-stage-methods.js runPartitionOperationWithRetry,
 * MIGRATION_DEFAULT) while the winner is still slow on the second partition,
 * and marks the live migration FAILED (migration-coordinator-lifecycle-methods.js,
 * the advance catch). The catalog keeps [id, name] while every partition holds
 * x. The properties asserted here are the repaired ones: the migration
 * completes, the catalog and every partition hold the column, and the
 * migration is never FAILED.
 *
 * REAL: MigrationPipeline.handleAlterTable over SQLParser ASTs; two
 * MigrationCoordinators (one per node: admission, recovery, dual write,
 * backfill, cutover, failure path, stage transitions); every coordinator READ
 * through a real SQLQueryEngine on the coordinator's node (planning, the
 * routed leader-first read of a system table); the production schemas of
 * tables, partitions, schema_migrations and schema_migration_partitions;
 * SQLite's own UPDATE ... WHERE status = ? and ALTER TABLE.
 * SUBSTITUTED, none of which takes the decision under test:
 *  - control-plane replicas: one SQLite database per (node, system partition)
 *    behind a message-router double that answers a read from the local
 *    database; every coordinator write (BEGIN/COMMIT included) is applied by a
 *    double in arrival order on the leader a and replicated to b, answering
 *    the leader's applied count as affectedRows (the engine's answer shape);
 *  - the user-table partitions: one SQLite database per partition answering
 *    sqlCore.queryExecutor.executeOnPartition, with the committed-statement
 *    outcome owner's entry-key settlement modelled in the double: a write is
 *    delivered under the caller's entryId or, as the executor does, under one
 *    id minted per delivery; a second delivery of an entryId whose first
 *    outcome is recorded is answered that outcome and not executed again. The
 *    owner itself is measured on real PartitionServices in
 *    test/partition/migration-alter-entry-settlement.test.js;
 *  - the schedule: a barrier holds the first partition ALTER until the second
 *    advancer arrives, and each ALTER of the second partition takes 3000 ms of
 *    virtual time; the retry backoff runs on node:test mock timers.
 */

import {mock} from 'node:test';
import Database from 'better-sqlite3';

import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {
  PARTITIONS_SCHEMA,
  TABLES_SCHEMA,
} from '../../src/bootstrap/system-table-core-schema-definitions.js';
import {
  SCHEMA_MIGRATION_PARTITIONS_SCHEMA,
  SCHEMA_MIGRATIONS_SCHEMA,
} from '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {
  generateCreateIndexSQL,
  generateCreateTableSQL,
} from '../../src/bootstrap/system-table-schema-sql.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {seedPartitionRow, seedTableRow} from
  '../../src/bootstrap/seed-foundation-rows.js';
import {MigrationCoordinator} from '../../src/migration/migration-coordinator.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {MIGRATION_STATUS} from '../../src/migration/migration-constants.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';
import {createMockSystemCache} from '../query/sql-query-engine-test-support.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) config.initialize();

const NODE_A = 'node-a';
const NODE_B = 'node-b';
const SEED_MS = 1_000_000;
const SYSTEM_SCHEMAS = [TABLES_SCHEMA, PARTITIONS_SCHEMA,
  SCHEMA_MIGRATIONS_SCHEMA, SCHEMA_MIGRATION_PARTITIONS_SCHEMA];
const MIGRATIONS_PARTITION =
  INITIAL_PARTITION_IDS[SCHEMA_MIGRATIONS_SCHEMA.tableName];
const USER_SCHEMA = Object.freeze({tableName: 'users', columns: [
  {name: 'id', type: 'INTEGER', primaryKey: true},
  {name: 'name', type: 'TEXT'}]});
const USER_PARTITIONS = ['users-p1', 'users-p2'];
const SELECT = /^\s*SELECT\b/iu;
const ALTER = /^\s*ALTER\s+TABLE/iu;
const WRITE_TABLE = /^\s*(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(\w+)/iu;
const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK)\s*$/iu;
const SILENT_LOGGER = Object.freeze({debug() {}, error() {}, info() {}, warn() {}});
const SLOW_PARTITION_MS = 3000;
const SETTLED_REPLAY = 'applied-outcome-retained';

function createDb(schema) {
  const db = new Database(':memory:');
  db.exec(generateCreateTableSQL(schema));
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
 * write landing first).
 * @param {Object} plane The control plane.
 * @param {Object} schedule {beforeWrite: function(string, Array)}.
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
    return {affectedRows: apply(sql, params).changes, rows: [], success: true};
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
 * @param {Object} options {alterBarrier, slowSecondPartitionMs, partitionHook}.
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
  const writeSchedule = {beforeWrite: null};
  const executeWrite = createWritePath(plane, writeSchedule);
  const user = createUserPartitions(options);
  executeWrite('INSERT INTO tables (table_id, table_name, schema_definition, ' +
    'partition_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ['users', 'users', JSON.stringify(USER_SCHEMA), 'id', SEED_MS, SEED_MS]);
  const nodeOf = (nodeId) => {
    const engine = new SQLQueryEngine({
      controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
      messageRouter: plane.router, nodeId, systemCache});
    const sqlCore = {
      executeQuery: (sql, params, queryOptions) => (SELECT.test(sql) ?
        engine.executeQuery(sql, params, queryOptions) :
        executeWrite(sql, params, queryOptions)),
      queryExecutor: {executeOnPartition: (...args) => (options.partitionHook ?
        options.partitionHook(nodeId, args, user.executeOnPartition) :
        user.executeOnPartition(...args))},
    };
    const coordinator = new MigrationCoordinator({logger: SILENT_LOGGER,
      sqlCore, systemTableCache: systemCache});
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

test('one ALTER advanced by two nodes at once, the winner slower than the ' +
  'loser\'s retry budget: the migration completes, the catalog and every ' +
  'partition hold the column, and it is never FAILED', async (t) => {
  mock.timers.enable({apis: ['setTimeout']});
  t.teardown(() => mock.timers.reset());
  const cluster = composeCluster({alterBarrier: twoArrivalBarrier(),
    slowSecondPartitionMs: SLOW_PARTITION_MS});
  const admitted = await admit(cluster.a, 'ALTER TABLE users ADD COLUMN x TEXT');
  t.ok(admitted, 'precondition: the ALTER is admitted');
  await pumpVirtualClock(advanceOnBothNodes(cluster));
  const state = durableState(cluster);
  t.same(state.migrations.map((row) => row.status), [MIGRATION_STATUS.COMPLETED],
    `the one migration is COMPLETED, never FAILED: ${JSON.stringify(state.migrations)}`);
  t.same(state.catalog, ['id', 'name', 'x'],
    `the catalog holds the column: ${JSON.stringify(state)}`);
  t.same(state.physical, [['id', 'name', 'x'], ['id', 'name', 'x']],
    `every partition holds the column: ${JSON.stringify(state)}`);
  t.same(cluster.user.executed.map((alter) => alter.partitionId).sort(), USER_PARTITIONS,
    `each partition executed the ALTER exactly once: ${JSON.stringify(cluster.user.executed)}`);
  t.end();
});

function gate() {
  let open = null;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return {open, opened};
}

test('a slow loser that finishes its dual-write loop after the winner moved the ' +
  'migration to BACKFILL does not fail it: its DUAL_WRITE_COMPLETE was decided ' +
  'from DUAL_WRITE, applies no row, and the migration completes as the winner ' +
  'alone would', async (t) => {
  // Node b's first ALTER waits until node a is in its backfill; node a's backfill
  // waits until node b has finished its dual-write loop and answered.
  const winnerInBackfill = gate();
  const loserDone = gate();
  const cluster = composeCluster({
    partitionHook: async (nodeId, args, execute) => {
      const [partitionId, sql, , forRead] = args;
      if (nodeId === NODE_B && ALTER.test(sql) && partitionId === USER_PARTITIONS[0]) {
        await winnerInBackfill.opened;
      }
      if (nodeId === NODE_A && forRead && /SELECT rowid AS row_id/iu.test(sql)) {
        winnerInBackfill.open();
        await loserDone.opened;
      }
      return execute(...args);
    },
  });
  const migrationId = await admittedMigrationId(cluster);
  const winner = cluster.a.coordinator.advanceMigration(migrationId);
  const loser = cluster.b.coordinator.advanceMigration(migrationId);
  const loserAnswer = await loser;
  const afterLoser = durableState(cluster);
  loserDone.open();
  await winner;
  const state = durableState(cluster);
  t.not(loserAnswer.status, MIGRATION_STATUS.FAILED,
    `the slow loser does not answer FAILED: ${JSON.stringify(loserAnswer)}`);
  t.same(afterLoser.migrations.map((row) => row.status).includes(MIGRATION_STATUS.FAILED),
    false, `the migration is not FAILED while the winner is in backfill: ${JSON.stringify(afterLoser)}`);
  t.same(state.migrations.map((row) => row.status), [MIGRATION_STATUS.COMPLETED],
    `one advancer alone would complete: ${JSON.stringify(state)}`);
  t.same(state.catalog, ['id', 'name', 'x'], 'the catalog holds the column');
  t.end();
});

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

async function admittedMigrationId(cluster) {
  await admit(cluster.a, 'ALTER TABLE users ADD COLUMN x TEXT');
  return cluster.plane.replicaOf(NODE_A, MIGRATIONS_PARTITION)
    .prepare('SELECT migration_id FROM schema_migrations').get().migration_id;
}

// The transition node b decided from the status it read: PENDING.
async function transitionOutcome(cluster, migrationId, nextStage) {
  try {
    await cluster.b.coordinator.transitionMigrationStage(migrationId, nextStage,
      'witness', {decidedFromStatus: MIGRATION_STATUS.PENDING,
        errorMessage: nextStage === MIGRATION_STATUS.FAILED ? 'late' : null});
    return {thrown: null};
  } catch (error) {
    return {thrown: error};
  }
}

test('a terminal status is never overwritten: a FAILED decided from a ' +
  'status read before another advancer completed the migration applies no ' +
  'row and is a typed superseded outcome', async (t) => {
  const cluster = composeCluster();
  const migrationId = await admittedMigrationId(cluster);
  otherAdvancerMovesBeforeWrite(cluster, migrationId, MIGRATION_STATUS.COMPLETED);
  const {thrown} = await transitionOutcome(cluster, migrationId, MIGRATION_STATUS.FAILED);
  const state = durableState(cluster);
  t.same(state.migrations.map((row) => row.status), [MIGRATION_STATUS.COMPLETED],
    `the terminal COMPLETED is not overwritten: ${JSON.stringify(state.migrations)}`);
  t.equal(thrown?.code, 'MIGRATION_STAGE_TRANSITION_SUPERSEDED',
    `the late FAILED is a typed superseded outcome: ${thrown?.message}`);
  t.end();
});

test('the same transition made by the other advancer first counts as ' +
  'done', async (t) => {
  const cluster = composeCluster();
  const migrationId = await admittedMigrationId(cluster);
  otherAdvancerMovesBeforeWrite(cluster, migrationId, MIGRATION_STATUS.DUAL_WRITE);
  const {thrown} = await transitionOutcome(cluster, migrationId,
    MIGRATION_STATUS.DUAL_WRITE);
  t.equal(thrown, null, `no error: ${thrown?.message}`);
  t.same(durableState(cluster).migrations.map((row) => row.status),
    [MIGRATION_STATUS.DUAL_WRITE], 'the migration is in DUAL_WRITE');
  t.end();
});
