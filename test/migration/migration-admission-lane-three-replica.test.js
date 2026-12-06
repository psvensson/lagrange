/**
 * Receipt claim-on-three-real-replicas-decided-at-apply (Quest
 * migration-admission-lane): the lane's uniqueness is the replicated
 * partition's, not one SQLite file's. Two MigrationCoordinators claim the
 * lane of one table concurrently; the claims are the coordinator's own
 * INSERT OR IGNORE, proposed through the real leader of a real 3-replica
 * schema_migrations-p1 group (PartitionService + its Raft runtime, formed by
 * formAdmittedGroup, its table opened by createPartitionServiceTable with the
 * declared lane and UNIQUE index). The UNIQUE index decides at apply on each
 * replica: every replica holds the same one row, and the two committed
 * statement outcomes (one row changed, one ignored) are byte-identical on
 * r1, r2 and r3.
 * The second test measures the coordinator's partition-row INSERT OR IGNORE
 * (the real table has no primary key; the unique
 * idx_schema_migration_partitions_identity decides) on a real 3-replica
 * schema_migration_partitions-p1 group.
 * SUBSTITUTED: the SQL engine's routing to the partition leader (the
 * coordinators' statements reach the leader's executeQuery). The leader's
 * answer to the claim reaches the coordinator through the production
 * projection: the SQL engine's QueryExecutor.executeInsert renders the
 * statement and projects the partition's `changes` into the result's
 * affectedRows (the one-participant sum of the distributed write
 * coordinator is not run).
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import {afterEach, beforeEach, test} from 'node:test';
import Database from 'better-sqlite3';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SCHEMA_MIGRATION_PARTITIONS_SCHEMA, SCHEMA_MIGRATIONS_SCHEMA} from
  '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {MIGRATION_SQL, MigrationCoordinator} from '../../src/migration/migration-coordinator.js';
import {
  MIGRATION_ADMISSION_CLAIM,
  MIGRATION_ERROR_CODE,
  MIGRATION_STATUS,
} from '../../src/migration/migration-constants.js';
import {QUERY_AST_TYPE} from '../../src/query/query-constants.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {attachPartitionReleaseOwners} from '../partition/partition-release-fixture.js';
import {leaderReceiverGateway} from './migration-own-state-read-double.js';

const PARTITION_ID = INITIAL_PARTITION_IDS.schema_migrations;
const TABLE_ID = 'tbl-users';
const SILENT_LOGGER = Object.freeze({debug() {}, error() {}, info() {}, warn() {}});
const BUDGET_MS = 8000;

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'migration-lane-group'},
    raft: {heartbeatIntervalMs: 20, electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300},
  });
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

// The coordinator's own claim of the lane for `migrationId`.
function claimOf(migrationId, column) {
  const source = JSON.stringify({columns: [{name: 'id'}]});
  return {
    alterSpec: {column, migrationType: 'add_column'},
    migrationId,
    sourceSchema: source,
    tableId: TABLE_ID,
    params: [migrationId, TABLE_ID, 'users', 'add_column', source, '{}',
      MIGRATION_STATUS.PENDING, MIGRATION_STATUS.PENDING, null, 1, 1, null, TABLE_ID],
  };
}

function readReplica(group, member, partitionId = PARTITION_ID,
  rowsSql = 'SELECT migration_id, active_lane_key, status FROM schema_migrations ' +
    'ORDER BY migration_id') {
  const db = new Database(group.dbFileOf(member), {readonly: true});
  try {
    return {
      appliedIndex: Number(RaftRsDurableStore.readAppliedIndexIn(db, partitionId)),
      outcomes: db.prepare('SELECT * FROM _partition_statement_outcomes ' +
        'ORDER BY log_index ASC').safeIntegers(true).all().map((row) =>
        Object.fromEntries(Object.entries(row).map(([key, value]) =>
          [key, value === null ? null : String(value)]))),
      rows: db.prepare(rowsSql).all(),
    };
  } finally {
    db.close();
  }
}

// The coordinators' SQL engine with its routing to the leader substituted:
// an INSERT is executed by the production QueryExecutor.executeInsert, so the
// coordinator reads the count the engine projects from the leader's answer.
function engineRoutedTo(leader) {
  let entry = 0;
  const executor = Object.assign(Object.create(QueryExecutor.prototype), {
    logger: SILENT_LOGGER,
    executeOnPartition: (partitionId, sql, params) => {
      entry += 1;
      return leader.executeQuery(sql, params, {entryId: `lane-claim-${entry}`});
    },
  });
  // The coordinator's committed read of its own rows: the production
  // owner-fact request answered by the leader's receiver.
  const gateway = leaderReceiverGateway(() => leader);
  return {executeQuery: (sql, params) => {
    const ast = new SQLParser(sql).parse();
    return ast.type === QUERY_AST_TYPE.INSERT ?
      executor.executeInsert(ast, PARTITION_ID, params) :
      executor.executeOnPartition(PARTITION_ID, sql, params);
  }, getControlPlaneSystemTableGateway: () => gateway};
}

async function settle(promise) {
  try {
    return {answer: await promise, error: null};
  } catch (error) {
    return {answer: null, error};
  }
}

test('two concurrent lane claims on a real 3-replica schema_migrations-p1: ' +
  'one admitted, one typed conflict, decided identically at apply on r1, r2, r3',
{timeout: 120000}, async () => {
  const members = [1, 2, 3].map((n) => [`${PARTITION_ID}-r${n}`, `node-${n}`]);
  const group = await formAdmittedGroup({
    partitionId: PARTITION_ID,
    members,
    tempPrefix: 'migration-lane-3r-',
    serviceOptions: {tableId: SCHEMA_MIGRATIONS_SCHEMA.tableName,
      tableName: SCHEMA_MIGRATIONS_SCHEMA.tableName, schema: SCHEMA_MIGRATIONS_SCHEMA},
    budgetMs: BUDGET_MS,
  });
  let owners = null;
  try {
    owners = await attachPartitionReleaseOwners(group.services, {
      directory: path.dirname(group.dbFileOf(members[0])), budgetMs: BUDGET_MS});
    await owners.release(PARTITION_ID);
    const leader = group.services[0];
    const sqlCore = engineRoutedTo(leader);
    const coordinatorOn = () => new MigrationCoordinator({logger: SILENT_LOGGER,
      sqlCore, systemTableCache: {}});
    const [first, second] = await Promise.all([
      settle(coordinatorOn().claimMigrationLane(claimOf('m-1', 'x'))),
      settle(coordinatorOn().claimMigrationLane(claimOf('m-2', 'y'))),
    ]);
    const answers = [first, second].map(({answer, error}) => answer ?
      {disposition: answer.disposition, migrationId: answer.migrationId} :
      {code: error.code, holder: error.activeMigrationId ?? null});
    const admitted = answers.filter((answer) =>
      answer.disposition === MIGRATION_ADMISSION_CLAIM.OWN);
    const refused = answers.filter((answer) =>
      answer.code === MIGRATION_ERROR_CODE.ACTIVE_CONFLICT);
    const targetIndex = readReplica(group, members[0]).appliedIndex;
    assert.equal(await group.waitFor(() => members.every((member) =>
      readReplica(group, member).appliedIndex >= targetIndex)), true,
    'all three replicas reach the leader\'s applied index');
    const [r1, r2, r3] = members.map((member) => readReplica(group, member));
    const claimOutcomes = r1.outcomes.filter((row) =>
      String(row.entry_key).includes('lane-claim-'));
    console.log(`# MEASURED answers ${JSON.stringify(answers)}`);
    console.log(`# MEASURED rows r1 ${JSON.stringify(r1.rows)} r2 ${JSON.stringify(r2.rows)} ` +
      `r3 ${JSON.stringify(r3.rows)}`);
    console.log(`# MEASURED claim outcomes on r1 ${JSON.stringify(claimOutcomes)}`);
    assert.equal(admitted.length, 1, 'exactly one claim is admitted');
    assert.equal(refused.length, 1, 'the other is the typed final conflict');
    assert.equal(refused[0].holder, admitted[0].migrationId, 'the conflict names the holder');
    assert.deepEqual(r1.rows, [{active_lane_key: TABLE_ID,
      migration_id: admitted[0].migrationId, status: MIGRATION_STATUS.PENDING}],
    'one row holds the lane');
    assert.deepEqual(r2, {...r1, appliedIndex: r2.appliedIndex}, 'r2 decided as r1');
    assert.deepEqual(r3, {...r1, appliedIndex: r3.appliedIndex}, 'r3 decided as r1');
  } finally {
    await owners?.dispose();
    await group.dispose();
  }
});

// The partition rows of a bound migration are recorded by the admission and
// again by the PENDING stage (and by two advancers or a recovery). The real
// schema_migration_partitions table renders no primary key, so the unique
// identity index decides at apply: every replica holds one row.
test('the coordinator\'s partition-row insert, repeated concurrently on a real 3-replica ' +
  'schema_migration_partitions-p1, leaves one row on r1, r2 and r3', {timeout: 120000},
async () => {
  const partitionId = INITIAL_PARTITION_IDS.schema_migration_partitions;
  const members = [1, 2, 3].map((n) => [`${partitionId}-r${n}`, `node-${n}`]);
  const group = await formAdmittedGroup({
    partitionId,
    members,
    tempPrefix: 'migration-parts-3r-',
    serviceOptions: {tableId: SCHEMA_MIGRATION_PARTITIONS_SCHEMA.tableName,
      tableName: SCHEMA_MIGRATION_PARTITIONS_SCHEMA.tableName,
      schema: SCHEMA_MIGRATION_PARTITIONS_SCHEMA},
    budgetMs: BUDGET_MS,
  });
  let owners = null;
  try {
    owners = await attachPartitionReleaseOwners(group.services, {
      directory: path.dirname(group.dbFileOf(members[0])), budgetMs: BUDGET_MS});
    await owners.release(partitionId);
    const leader = group.services[0];
    const params = ['m-1', 'users-p1', MIGRATION_STATUS.PENDING, null, 0, null, 1];
    const answers = await Promise.all([1, 2].map((n) => leader.executeQuery(
      MIGRATION_SQL.INSERT_PARTITION_MIGRATION, params, {entryId: `part-row-${n}`})));
    const read = (member) => readReplica(group, member, partitionId,
      'SELECT migration_id, partition_id, status FROM schema_migration_partitions');
    const targetIndex = read(members[0]).appliedIndex;
    assert.equal(await group.waitFor(() => members.every((member) =>
      read(member).appliedIndex >= targetIndex)), true,
    'all three replicas reach the leader\'s applied index');
    const [r1, r2, r3] = members.map(read);
    console.log(`# MEASURED answers ${JSON.stringify(answers.map((answer) =>
      ({affectedRows: answer.affectedRows, error: answer.error ?? null,
        success: answer.success})))}`);
    console.log(`# MEASURED rows r1 ${JSON.stringify(r1.rows)} r2 ${JSON.stringify(r2.rows)} ` +
      `r3 ${JSON.stringify(r3.rows)}`);
    console.log(`# MEASURED outcomes on r1 ${JSON.stringify(r1.outcomes.filter((row) =>
      String(row.entry_key).includes('part-row-')))}`);
    assert.deepEqual(answers.map((answer) => answer.success), [true, true],
      'the partition admits the statement');
    assert.deepEqual(r1.rows, [{migration_id: 'm-1', partition_id: 'users-p1',
      status: MIGRATION_STATUS.PENDING}], 'one row');
    assert.deepEqual(r2, {...r1, appliedIndex: r2.appliedIndex}, 'r2 as r1');
    assert.deepEqual(r3, {...r1, appliedIndex: r3.appliedIndex}, 'r3 as r1');
  } finally {
    await owners?.dispose();
    await group.dispose();
  }
});
