/**
 * Quest migration-physical-step-after-supersession, slice S1: no backfill
 * write exists, and none is needed. A migration's ADD COLUMN runs on the
 * partition as the user's own statement, DEFAULT included, so every row that
 * existed before it reads the DEFAULT afterwards (NULL without one) on every
 * replica, while the coordinator issues no partition statement but the ALTER.
 *
 * REAL: three PartitionServices on raft-rs formed by formAdmittedGroup, the
 * partition's migration ALTER entry (executeMigrationAlterQuery) and its
 * committed apply on every replica; MigrationPipeline.buildAlterSpec over a
 * SQLParser AST; the MigrationCoordinator's admission and its whole advance
 * (dual write, backfill, cutover) to COMPLETED.
 * SUBSTITUTED: the loopback transport; the coordinator's control-plane rows
 * (the in-memory double of migration-coordinator-core-harness.js), which take
 * no decision under test; the partition delivery is the test's: it hands the
 * coordinator's ALTER to the group leader with the coordinator's own
 * migration id and entry id, and records every partition statement issued.
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {
  openGroupWriteAdmission,
  settleGroupLeader,
} from '../partition/partition-group-raft-controls.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {
  MIGRATION_PARTITION_OPERATION,
  MIGRATION_STATUS,
} from '../../src/migration/migration-constants.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {createCoordinatorHarness} from './migration-coordinator-core-harness.js';

const TABLE = 'mig_default_rows';
const GROUP_TIMING = Object.freeze({heartbeatIntervalMs: 20,
  electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300});
const INSERT_ROW = `INSERT INTO ${TABLE} (id, name) VALUES (?, ?)`;
const PRE_EXISTING = Object.freeze([['1', 'ada'], ['2', 'bob']]);

async function formGroup(partitionId) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'migration-default-node'}, raft: GROUP_TIMING});
  LoggingService.getInstance().initialize({level: 'fatal'});
  const members = [1, 2, 3].map((ordinal) =>
    [`${partitionId}-r${ordinal}`, `migration-default-node-${ordinal}`]);
  const group = await formAdmittedGroup({partitionId, members,
    tempPrefix: 'migration-add-default-', budgetMs: 10000,
    serviceOptions: {tableId: TABLE, tableName: TABLE, schema: {columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'name', type: 'TEXT'}]}}});
  await settleGroupLeader(group, group.services[0]);
  await openGroupWriteAdmission(group, group.services[0]);
  return group;
}

async function settledEverywhere(group) {
  const leader = group.services.find((service) => service.raft.readStatus().role ===
    RAFT_ROLE.LEADER);
  const target = leader.raft.readStatus().commitIndex;
  assert.equal(await group.waitFor(() => group.services.every((service) =>
    service.raft.readStatus().appliedIndex >= target)), true,
  'every replica applied the committed entries');
}

// The coordinator's partition delivery: its migration ALTER goes to the
// group leader under the coordinator's migration id and entry id; any other
// statement is recorded and refused, so a backfill scan or write would show.
function deliverTo(leader, issued) {
  return async (partitionId, sql, params, forRead, _preferLeader,
    _preferSameLatencyGroup, executionOptions = {}) => {
    issued.push({forRead, partitionId, sql});
    if (executionOptions.migrationOperation !== MIGRATION_PARTITION_OPERATION.ALTER_TABLE) {
      return {error: 'not a migration ALTER', rows: [], success: false};
    }
    return leader.executeMigrationAlterQuery(sql, params,
      {entryId: executionOptions.entryId, migrationId: executionOptions.migrationId});
  };
}

async function migrateAddColumn(partitionId, alterSql) {
  const group = await formGroup(partitionId);
  try {
    const [leader] = group.services;
    for (const [id, name] of PRE_EXISTING) {
      const inserted = await leader.executeQuery(INSERT_ROW, [id, name],
        {entryId: `${partitionId}-insert-${id}`});
      assert.equal(inserted.success, true, `row ${id} inserted before the migration`);
    }
    const issued = [];
    const harness = createCoordinatorHarness({tableId: TABLE, tableName: TABLE,
      partitions: [{partition_id: partitionId, table_id: TABLE}],
      executeOnPartition: deliverTo(leader, issued)});
    harness.coordinator.buildExponentialBackoffDelay = () => 0;
    const alterSpec = new MigrationPipeline({migrationCoordinator: harness.coordinator})
      .buildAlterSpec(new SQLParser(alterSql).parse());
    const migrationId = await harness.coordinator.initiateMigration(TABLE, alterSpec);
    const advanced = await harness.coordinator.advanceMigration(migrationId);
    await settledEverywhere(group);
    return {
      advanced,
      issued,
      rows: group.services.map((service) => service.db.prepare(
        `SELECT id, name, x FROM ${TABLE} ORDER BY id`).all()),
    };
  } finally {
    await group.dispose();
  }
}

function assertOnlyTheAlter(issued, alterSql, partitionId) {
  assert.deepEqual(issued, [{forRead: false, partitionId, sql: alterSql}],
    'the coordinator issued the ALTER and no backfill scan or write');
}

test('S1: ADD COLUMN with a DEFAULT through the real partition ALTER: every ' +
  'pre-existing row reads the DEFAULT on every replica, and no backfill ' +
  'statement is issued', async () => {
  const partitionId = 'mig-default-with';
  const alterSql = `ALTER TABLE ${TABLE} ADD COLUMN x TEXT DEFAULT 'd'`;
  const {advanced, issued, rows} = await migrateAddColumn(partitionId, alterSql);
  assertOnlyTheAlter(issued, alterSql, partitionId);
  assert.equal(advanced.status, MIGRATION_STATUS.COMPLETED, 'the migration completes');
  const expected = PRE_EXISTING.map(([id, name]) => ({id, name, x: 'd'}));
  assert.deepEqual(rows, [expected, expected, expected],
    'every pre-existing row reads the DEFAULT on every replica');
});

test('S1: ADD COLUMN without a DEFAULT through the real partition ALTER: every ' +
  'pre-existing row reads NULL on every replica, and no backfill statement is ' +
  'issued', async () => {
  const partitionId = 'mig-default-without';
  const alterSql = `ALTER TABLE ${TABLE} ADD COLUMN x TEXT`;
  const {advanced, issued, rows} = await migrateAddColumn(partitionId, alterSql);
  assertOnlyTheAlter(issued, alterSql, partitionId);
  assert.equal(advanced.status, MIGRATION_STATUS.COMPLETED, 'the migration completes');
  const expected = PRE_EXISTING.map(([id, name]) => ({id, name, x: null}));
  assert.deepEqual(rows, [expected, expected, expected],
    'every pre-existing row reads NULL on every replica');
});
