/**
 * Forward-only after DUAL_WRITE (brief A9 slice S4, owner ruling 4): once a
 * migration is durably DUAL_WRITE its only terminal state is COMPLETED. A
 * stage failure from then on is an attempt record on the migration (the same
 * status, the failure as its error) exposed with a stable log code; the
 * migration keeps its identity and its table's migration lane, and the next
 * recovery advances it forward. FAILED is written only from PENDING, where no
 * partition can have been changed.
 *
 * REAL: MigrationCoordinator (advance loop, dual-write stage, failure record,
 * recovery). SUBSTITUTED: the control-plane write path and the partition
 * executor (migration-coordinator-core-harness.js), whose UPDATEs answer the
 * engine's affectedRows for their compare-and-sets; a partition is
 * unavailable while the test says so.
 */

import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {
  MIGRATION_DEFAULT,
  MIGRATION_ERROR_CODE,
  MIGRATION_ERROR_MSG,
  MIGRATION_STATUS,
  MIGRATION_TYPE,
} from '../../src/migration/migration-constants.js';
import {
  createAlterSpec,
  createCoordinatorHarness,
  createInitialSchema,
} from './migration-coordinator-core-harness.js';

// The wire values, not the constants: an absent constant must not equal an absent code.
const STAGE_ATTEMPT_FAILED_CODE = 'MIGRATION_STAGE_ATTEMPT_FAILED';
const ROW_STATUS_UNSUPPORTED_CODE = 'MIGRATION_ROW_STATUS_UNSUPPORTED';
const PARTITIONS = [
  {partition_id: 'table-1-p1', table_id: 'table-1'},
  {partition_id: 'table-1-p2', table_id: 'table-1'},
];
const UNAVAILABLE = Object.freeze({success: false, error: 'partition unavailable'});

// One coordinator over two partitions, every partition unavailable while
// `availability.up` is false; the log's errors are captured.
async function migrationWithUnavailablePartitions() {
  const availability = {up: false};
  const errors = [];
  const logger = {debug() {}, info() {}, warn() {},
    error: (message, payload) => errors.push({message, payload})};
  const harness = createCoordinatorHarness({
    logger,
    partitions: PARTITIONS,
    executeOnPartition: async () => (availability.up ?
      {success: true, rows: []} : UNAVAILABLE),
  });
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  const migrationId = await harness.coordinator.initiateMigration(
    harness.tableId, createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1));
  const migrationRow = () => harness.state.migrations
    .find((row) => row.migration_id === migrationId);
  const exposed = () => errors.filter((entry) =>
    entry.payload?.code === STAGE_ATTEMPT_FAILED_CODE);
  return {availability, exposed, harness, migrationId, migrationRow};
}

test('a failure after DUAL_WRITE keeps the migration, its status and its ' +
  'table\'s lane, is exposed with its stable code, and the next recovery ' +
  'completes it', async (t) => {
  const run = await migrationWithUnavailablePartitions();
  const answer = await run.harness.coordinator.advanceMigration(run.migrationId);
  t.equal(answer.status, MIGRATION_STATUS.DUAL_WRITE, 'the advance answers DUAL_WRITE');
  t.equal(run.migrationRow().status, MIGRATION_STATUS.DUAL_WRITE, 'not FAILED');
  t.equal(run.migrationRow().error_message, 'partition unavailable',
    'the failure is the migration\'s attempt record');
  t.same(run.exposed().map((entry) => entry.payload), [{
    code: STAGE_ATTEMPT_FAILED_CODE, migration_id: run.migrationId, stage: 'dual_write',
    status: MIGRATION_STATUS.DUAL_WRITE, failure: 'partition unavailable'}],
  'exposed once, with its code, the stage, the status and the failure');
  t.same(run.harness.state.partitionMigrations.map((row) => row.status),
    [MIGRATION_STATUS.PENDING, MIGRATION_STATUS.PENDING],
    'no partition records a step that did not take effect');
  let conflict = null;
  try {
    await run.harness.coordinator.initiateMigration(run.harness.tableId,
      createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 2));
  } catch (error) {
    conflict = error;
  }
  t.same({code: conflict?.code, holder: conflict?.activeMigrationId,
    message: conflict?.message}, {code: MIGRATION_ERROR_CODE.ACTIVE_CONFLICT,
    holder: run.migrationId, message: `${MIGRATION_ERROR_MSG.ACTIVE_MIGRATION_CONFLICT_PREFIX}` +
      `${run.harness.tableId} (${run.migrationId})`},
  'the table\'s migration lane is held: the next migration is refused typed, naming it');
  run.availability.up = true;
  await run.harness.coordinator.recoverMigrations();
  t.equal(run.migrationRow().status, MIGRATION_STATUS.COMPLETED,
    'the next recovery advances it forward to COMPLETED');
  t.end();
});

test('BOUNDS: under a permanent failure repeated advances keep one migration ' +
  'row, one record per partition with an attempt count within the retry ' +
  'bound, one error, and an in-memory transition history that does not grow',
async (t) => {
  const run = await migrationWithUnavailablePartitions();
  const {coordinator, state} = run.harness;
  await coordinator.advanceMigration(run.migrationId);
  const historyLength = () => coordinator.workflowCoordinator
    .getWorkflowById(run.migrationId).transitionHistory.length;
  const afterFirst = historyLength();
  const advances = 20;
  for (let advance = 0; advance < advances; advance += 1) {
    await coordinator.advanceMigration(run.migrationId);
  }
  t.equal(state.migrations.length, 1, 'one migration row');
  t.equal(run.migrationRow().status, MIGRATION_STATUS.DUAL_WRITE, 'still DUAL_WRITE');
  t.equal(run.migrationRow().error_message, 'partition unavailable',
    'one error: each attempt overwrites the last');
  t.equal(state.partitionMigrations.length, PARTITIONS.length, 'one record per partition');
  t.ok(state.partitionMigrations.every((row) =>
    row.retry_count <= MIGRATION_DEFAULT.MAX_RETRY_COUNT + 1),
  `attempt counts within the retry bound: ${JSON.stringify(state.partitionMigrations)}`);
  t.equal(historyLength(), afterFirst,
    `the transition history does not grow past the first advance (${afterFirst})`);
  t.equal(run.exposed().length, advances + 1, 'every advance is exposed with the code');
  t.end();
});

// supersedes-sealed-properties (owner direction 2026-12-05 set 6, instruction
// 4; Quest migration-refused-step-settlement): Old property: 'FAILED is a
// transition only from PENDING'. New anchor: FAILED from DUAL_WRITE only on the
// settlement predicate (every partition of the committed set answered the
// committed refusal under its step key, in one advance; reason
// migration_step_refused_settled); any other failure after DUAL_WRITE stays a
// recorded attempt. This test keeps the old property for every transition
// without that reason; the new anchor is
// test/migration/migration-refused-step-settlement.test.js.
test('FAILED is a transition only from PENDING', async (t) => {
  const {coordinator} = createCoordinatorHarness();
  const failable = Object.values(MIGRATION_STATUS).filter((status) =>
    status !== MIGRATION_STATUS.FAILED &&
    coordinator.isMonotonicStepAllowed(status, MIGRATION_STATUS.FAILED));
  t.same(failable, [MIGRATION_STATUS.PENDING], 'only PENDING may become FAILED');
  t.end();
});

// Each partition is a real SQLite table settled like the partition's
// committed-statement outcome owner: the first delivery under an entry key
// runs the statement and records its outcome (APPLIED, or a committed
// statement_failed); every later delivery under that key answers the recorded
// outcome without running it. `loseFirstAnswers` drops the answer of the
// first delivery per partition after it took effect.
function settlingPartitions(options = {}) {
  const tables = new Map();
  const settled = new Map();
  const deliveries = [];
  const lost = new Set();
  const tableOf = (partitionId) => {
    if (!tables.has(partitionId)) {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
      tables.set(partitionId, db);
    }
    return tables.get(partitionId);
  };
  const executeOnPartition = async (partitionId, sql, _params, _forRead, _leader, _group,
    executionOptions = {}) => {
    const entryId = executionOptions.entryId || null;
    deliveries.push({partitionId, entryId});
    if (!(entryId && settled.has(entryId))) {
      let answer;
      try {
        tableOf(partitionId).prepare(sql).run();
        answer = {success: true, rows: [], changes: 0};
      } catch (error) {
        answer = {success: false, error: error.message, committed: true,
          outcome: 'statement_failed'};
      }
      if (entryId) settled.set(entryId, answer);
      if (options.loseFirstAnswers && !lost.has(partitionId)) {
        lost.add(partitionId);
        return {success: false, error: 'answer lost'};
      }
      return answer;
    }
    return settled.get(entryId);
  };
  const columns = (partitionId) => tableOf(partitionId)
    .prepare('PRAGMA table_info(users)').all().map((column) => column.name);
  return {columns, deliveries, executeOnPartition};
}

test('the step entry id: an ALTER that took effect but whose answer was lost ' +
  'is answered by its re-delivery under the same entry id, and the migration ' +
  'completes with the column added once per partition', async (t) => {
  const partitions = settlingPartitions({loseFirstAnswers: true});
  const harness = createCoordinatorHarness({partitions: PARTITIONS,
    executeOnPartition: partitions.executeOnPartition});
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  const migrationId = await harness.coordinator.initiateMigration(
    harness.tableId, createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1));
  const answer = await harness.coordinator.advanceMigration(migrationId);
  t.equal(answer.status, MIGRATION_STATUS.COMPLETED, 'the migration completes');
  for (const {partition_id: partitionId} of PARTITIONS) {
    const keys = new Set(partitions.deliveries
      .filter((delivery) => delivery.partitionId === partitionId)
      .map((delivery) => delivery.entryId));
    t.equal(keys.size, 1, `${partitionId}: every delivery of its step carries one entry id`);
    t.same(partitions.columns(partitionId), ['id', 'name', 'col_1'],
      `${partitionId}: the column, added once`);
  }
  t.end();
});

test('the DUAL_WRITE_COMPLETE gate counts only partitions recorded in ' +
  'DUAL_WRITE: a partition the step loop did not see (an incomplete read of ' +
  'the records) holds the migration in DUAL_WRITE until it is altered', async (t) => {
  const partitions = settlingPartitions();
  const harness = createCoordinatorHarness({partitions: PARTITIONS,
    executeOnPartition: partitions.executeOnPartition});
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  const {coordinator} = harness;
  const migrationId = await coordinator.initiateMigration(
    harness.tableId, createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1));
  const readRecords = coordinator.getPartitionMigrationRows.bind(coordinator);
  let incompleteReads = 1;
  coordinator.getPartitionMigrationRows = async (id) => {
    const rows = await readRecords(id);
    if (incompleteReads === 0) return rows;
    incompleteReads -= 1;
    return rows.slice(0, 1);
  };
  const first = await coordinator.advanceMigration(migrationId);
  t.equal(first.status, MIGRATION_STATUS.DUAL_WRITE, 'held in DUAL_WRITE');
  t.same(harness.state.partitionMigrations.map((row) => row.status),
    [MIGRATION_STATUS.DUAL_WRITE, MIGRATION_STATUS.PENDING], 'the unseen partition is pending');
  t.same(partitions.columns(PARTITIONS[1].partition_id), ['id', 'name'],
    'and not altered');
  const second = await coordinator.advanceMigration(migrationId);
  t.equal(second.status, MIGRATION_STATUS.COMPLETED, 'the next advance alters it and completes');
  t.same(PARTITIONS.map(({partition_id: partitionId}) => partitions.columns(partitionId)),
    [['id', 'name', 'col_1'], ['id', 'name', 'col_1']], 'every partition holds the column');
  t.end();
});

// Owner ruling 2: no in-place upgrade; a persisted row this version cannot
// produce is refused, typed and named, and never advanced.
test('a persisted migration row with a status this version cannot produce is ' +
  'refused by recovery, typed and named, never advanced, and every other ' +
  'migration is still recovered', async (t) => {
  const errors = [];
  const logger = {debug() {}, info() {}, warn() {},
    error: (message, payload) => errors.push({message, payload})};
  const partitions = settlingPartitions();
  const other = {table_id: 'table-2', table_name: 'orders',
    schema_definition: JSON.stringify(createInitialSchema())};
  const harness = createCoordinatorHarness({logger,
    partitions: [...PARTITIONS, {partition_id: 'table-2-p1', table_id: other.table_id}],
    executeOnPartition: partitions.executeOnPartition});
  const {coordinator, state} = harness;
  state.tables.push(other);
  const migrationId = await coordinator.initiateMigration(
    harness.tableId, createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1));
  const otherId = await coordinator.initiateMigration(
    other.table_id, createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1));
  state.migrations.find((row) => row.migration_id === migrationId).status = 'cancelling';
  const recovery = await coordinator.recoverMigrations();
  t.same(recovery.migrationIds, [otherId], 'only the other migration is recovered');
  t.equal(state.migrations.find((row) => row.migration_id === otherId).status,
    MIGRATION_STATUS.COMPLETED, 'and completes');
  t.same(recovery.refused, [{migrationId, status: 'cancelling'}], 'refused, named');
  t.same(errors.map((entry) => entry.payload), [{code: ROW_STATUS_UNSUPPORTED_CODE,
    migration_id: migrationId, status: 'cancelling'}],
  'exposed with its code, the row and the status');
  let refusal = null;
  try {
    await coordinator.advanceMigration(migrationId);
  } catch (error) {
    refusal = error;
  }
  t.equal(refusal?.code, ROW_STATUS_UNSUPPORTED_CODE, 'a direct advance is refused, typed');
  t.equal(state.migrations.find((row) => row.migration_id === migrationId).status,
    'cancelling', 'the row is never advanced');
  t.same(partitions.deliveries.map((delivery) => delivery.partitionId), ['table-2-p1'],
    'no statement is issued for the refused migration');
  t.end();
});

test('a persisted partition row with a status this version cannot produce is ' +
  'refused before any partition statement, typed and named, and the migration ' +
  'is never advanced', async (t) => {
  const run = await migrationWithUnavailablePartitions();
  const {coordinator, state} = run.harness;
  await coordinator.advanceMigration(run.migrationId);
  t.equal(run.migrationRow().status, MIGRATION_STATUS.DUAL_WRITE, 'schedule: in DUAL_WRITE');
  state.partitionMigrations[1].status = 'cancelled';
  run.availability.up = true;
  let issued = 0;
  coordinator.sqlCore.queryExecutor.executeOnPartition = async () => {
    issued += 1;
    return {success: true, rows: []};
  };
  const answer = await coordinator.advanceMigration(run.migrationId);
  t.equal(answer.status, MIGRATION_STATUS.DUAL_WRITE, 'never advanced');
  t.equal(issued, 0, 'no partition statement is issued');
  const refusal = `${ROW_STATUS_UNSUPPORTED_CODE}: ${run.migrationId} ` +
    `${PARTITIONS[1].partition_id} cancelled`;
  t.equal(run.migrationRow().error_message, refusal, 'the typed refusal names the row');
  t.equal(run.exposed().at(-1).payload.failure, refusal, 'and is exposed');
  t.same(state.partitionMigrations.map((row) => row.status),
    [MIGRATION_STATUS.PENDING, 'cancelled'], 'no partition row is written');
  t.end();
});
