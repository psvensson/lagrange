/**
 * Receipt w-settle-three-real-replicas (Quest
 * migration-refused-step-settlement) and
 * w-settlement-witness-keeps-a-reachable-apply-refusal (Quest
 * column-identifier-equality-is-sqlites): a migration whose partition ALTER the
 * real partition refuses at apply is settled FAILED, with its lane released.
 *
 * supersedes-sealed-properties (Quest column-identifier-equality-is-sqlites,
 * constraint sealed-witness-conflict): the sealed witness at 7c676a258 stated
 * "The ALTER is the case-variant ADD COLUMN `ID` over `id`, which the
 * column-existence spec check admits and SQLite rejects at prepare." Under
 * SQLite's ASCII-folding column equality, ADD COLUMN ID over id is refused at
 * admission (MIGRATION_SPEC_INVALID_FOR_SOURCE) before any partition step.
 * New anchor: ADD COLUMN `u TEXT UNIQUE` is admitted from a consistent catalog
 * and refused by SQLite at apply ('Cannot add a UNIQUE column', SQLITE_ERROR);
 * the settlement property and every assertion below are unchanged.
 *
 * The coordinator's step is delivered to the leader of a real 3-replica
 * user-table partition (PartitionService and its raft-rs runtime, formed by
 * formAdmittedGroup) through handleRemoteQuery, the production entry of a
 * routed migration ALTER, under the coordinator's own step key. Every replica
 * records the same committed refusal at the same log index, and no replica's
 * columns change.
 * REAL: MigrationCoordinator (admission, bind, dual-write stage, settlement),
 * the partition's ingress, apply admission and committed-statement outcome
 * owner. SUBSTITUTED: the control plane (migration-coordinator-core-harness.js)
 * and the SQL engine's routing to the partition leader (executeOnPartition
 * hands the coordinator's request payload to the leader's handleRemoteQuery).
 */
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {readCommittedStatementOutcome} from
  '../../src/partition/partition-committed-statement-outcome.js';
import {MIGRATION_STATUS} from '../../src/migration/migration-constants.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {
  openGroupWriteAdmission,
  settleGroupLeader,
} from '../partition/partition-group-raft-controls.js';
import {alterSpecOf, createCoordinatorHarness} from './migration-coordinator-core-harness.js';

const TABLE_ID = 'table-1';
const PARTITION_ID = `${TABLE_ID}-p1`;
const COLUMNS = Object.freeze(['id', 'name']);
const APPLY_REFUSED_SPEC = Object.freeze(alterSpecOf('ALTER TABLE users ADD COLUMN u TEXT UNIQUE'));

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'migration-settle-group'},
    raft: {heartbeatIntervalMs: 20, electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300},
  });
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

test('w-settle-three-real-replicas: an ALTER a real 3-replica partition refuses at ' +
  'apply settles the migration FAILED with its lane released; r1, r2 and r3 hold the ' +
  'same committed refusal and no column changed', {timeout: 120000}, async () => {
  const members = [1, 2, 3].map((n) => [`${PARTITION_ID}-r${n}`, `settle-node-${n}`]);
  const group = await formAdmittedGroup({partitionId: PARTITION_ID, members,
    tempPrefix: 'migration-settle-3r-', budgetMs: 10000,
    serviceOptions: {tableId: TABLE_ID, tableName: 'users', schema: {columns: [
      {name: 'id', type: 'TEXT', primaryKey: true}, {name: 'name', type: 'TEXT'}]}}});
  try {
    const leader = group.services[0];
    await settleGroupLeader(group, leader);
    await openGroupWriteAdmission(group, leader);
    const row = await leader.executeQuery('INSERT INTO users (id, name) VALUES (?, ?)',
      ['a', 'n'], {entryId: 'settle-3r-row'});
    assert.equal(row.success, true, 'setup: one row');
    const delivered = [];
    const harness = createCoordinatorHarness({tableId: TABLE_ID,
      partitions: [{partition_id: PARTITION_ID, table_id: TABLE_ID}],
      executeOnPartition: (partitionId, sql, params, _forRead, _leader, _group,
        executionOptions = {}) => {
        delivered.push({partitionId, entryId: executionOptions.entryId});
        return leader.handleRemoteQuery({sql, params, entryId: executionOptions.entryId,
          migrationId: executionOptions.migrationId,
          migrationOperation: executionOptions.migrationOperation});
      }});
    harness.coordinator.buildExponentialBackoffDelay = () => 0;
    const migrationId = await harness.coordinator.initiateMigration(TABLE_ID,
      APPLY_REFUSED_SPEC);
    const answer = await harness.coordinator.advanceMigration(migrationId);
    const migration = harness.state.migrations.find((entry) =>
      entry.migration_id === migrationId);
    const entryId = `schema-migration:${migrationId}:${PARTITION_ID}:alter`;
    const target = leader.raft.readStatus().commitIndex;
    assert.equal(await group.waitFor(() => group.services.every((service) =>
      service.raft.readStatus().appliedIndex >= target)), true,
    'all three replicas reach the leader\'s commit index');
    const records = group.services.map((service) => {
      const recorded = readCommittedStatementOutcome(service, `entry:${entryId}`);
      return {state: recorded.state, outcome: recorded.outcome ?? null,
        logIndex: recorded.logIndex ?? null, failureCode: recorded.failureCode ?? null};
    });
    const columns = group.services.map((service) =>
      service.db.prepare('PRAGMA table_info(users)').all().map((column) => column.name));
    console.log(`# MEASURED advance ${JSON.stringify(answer)} row ` +
      `${JSON.stringify({status: migration.status, lane: migration.active_lane_key,
        error: migration.error_message})}`);
    console.log(`# MEASURED records r1-r3 ${JSON.stringify(records)} columns ` +
      `${JSON.stringify(columns)} deliveries ${delivered.length}`);
    assert.equal(migration.status, MIGRATION_STATUS.FAILED, 'the migration is FAILED');
    assert.equal(migration.active_lane_key, null, 'its lane is released');
    assert.equal(harness.state.tables[0].partition_transition_state ?? null, null,
      'the table\'s record is released');
    assert.match(String(migration.error_message),
      new RegExp(`^MIGRATION_STEP_REFUSED: ${PARTITION_ID}@${records[0].logIndex} `, 'u'),
      'the typed cause names the partition at its recorded log index');
    assert.deepEqual(records, [records[0], records[0], records[0]],
      'r1, r2 and r3 hold the same record');
    assert.deepEqual({state: records[0].state, outcome: records[0].outcome},
      {state: 'settled', outcome: 'statement_failed'}, 'a committed statement_failed');
    assert.deepEqual(columns, [COLUMNS, COLUMNS, COLUMNS], 'no replica\'s column changed');
    assert.ok(delivered.every((delivery) => delivery.entryId === entryId),
      'every delivery carried the step key');
  } finally {
    await group.dispose();
  }
});
