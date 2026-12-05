/**
 * Quest migration-refused-step-settlement (owner direction 2026-12-05 set 6,
 * instruction 4): a migration whose partition ALTER every partition of its
 * committed partition set refused at apply is settled FAILED from DUAL_WRITE
 * and releases its lane in the same guarded UPDATE; anything less keeps
 * recovery custody.
 *
 * REAL: MigrationCoordinator (admission, bind, dual-write stage, the
 * settlement predicate and decision, failure records, recovery), the record
 * store's record change. SUBSTITUTED: the control plane
 * (migration-coordinator-core-harness.js) and the user partitions. Each
 * partition is a real SQLite table settled like the partition's
 * committed-statement outcome owner: the first delivery under an entry key
 * runs the ALTER and records its outcome at the next log index (APPLIED, or a
 * committed statement_failed); every later delivery under that key answers the
 * recorded outcome without running it. The answer shapes are the ones measured
 * on a real 3-replica partition (reports/a12-migration-settlement-design.md,
 * Findings 2): {success: false, error, failureCode, committed: true,
 * outcome: 'statement_failed', entryId, logIndex}, and replayOfLogIndex on a
 * replay.
 */

import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {MigrationCoordinator} from '../../src/migration/migration-coordinator.js';
import {MIGRATION_STATUS, MIGRATION_TYPE} from '../../src/migration/migration-constants.js';
import {
  createAlterSpec,
  createCoordinatorHarness,
  readRecordsFrom,
} from './migration-coordinator-core-harness.js';

// The wire values, not the constants: an absent constant must not equal an absent code.
const STEP_REFUSED_CODE = 'MIGRATION_STEP_REFUSED';
const STAGE_ATTEMPT_FAILED_CODE = 'MIGRATION_STAGE_ATTEMPT_FAILED';
const SETTLEMENT_REASON = 'migration_step_refused_settled';
const STATEMENT_FAILED = 'statement_failed';
const RECORD_STATE = 'schema_migration';
const TABLE_ID = 'table-1';
const P1 = `${TABLE_ID}-p1`;
const P2 = `${TABLE_ID}-p2`;
const PARTITIONS = [{partition_id: P1, table_id: TABLE_ID}, {partition_id: P2, table_id: TABLE_ID}];
// Refused at apply on a partition that holds a row; applied on an empty one.
const NOT_NULL_SPEC = Object.freeze({migrationType: MIGRATION_TYPE.ADD_COLUMN, columnName: 'z',
  dataType: 'TEXT', defaultValue: null, sql: 'ALTER TABLE users ADD COLUMN z TEXT NOT NULL'});
const ALL_ROWS = Object.freeze({[P1]: 1, [P2]: 1});
const stepKey = (migrationId, partitionId) => `schema-migration:${migrationId}:${partitionId}:alter`;

// The user partitions (see the header). `rowsOf` gives each partition's row
// count; `transform({partitionId, entryId, answer, delivery})` may replace the
// answer the delivery receives (a lost, unknown or uncommitted answer) after
// the partition recorded its outcome.
function settlingPartitions(rowsOf = ALL_ROWS, transform = null) {
  const dbs = new Map();
  const outcomes = new Map();
  const deliveries = [];
  let logIndex = 100;
  const dbOf = (partitionId) => {
    if (!dbs.has(partitionId)) {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)');
      for (let row = 0; row < (rowsOf[partitionId] ?? 0); row += 1) {
        db.prepare('INSERT INTO users (id, name) VALUES (?, ?)').run(`r${row}`, 'n');
      }
      dbs.set(partitionId, db);
    }
    return dbs.get(partitionId);
  };
  const settle = (partitionId, sql, entryId) => {
    const recorded = outcomes.get(entryId);
    if (recorded) {
      return {...recorded.answer, replayOfLogIndex: recorded.answer.logIndex};
    }
    logIndex += 1;
    let answer;
    try {
      dbOf(partitionId).prepare(sql).run();
      answer = {success: true, rows: [], changes: 0, entryId, logIndex};
    } catch (error) {
      answer = {success: false, error: error.message, failureCode: error.code, committed: true,
        outcome: STATEMENT_FAILED, entryId, logIndex};
    }
    outcomes.set(entryId, {partitionId, answer});
    return answer;
  };
  const executeOnPartition = async (partitionId, sql, _params, _forRead, _leader, _group,
    executionOptions = {}) => {
    const entryId = executionOptions.entryId;
    deliveries.push({partitionId, entryId});
    const answer = settle(partitionId, sql, entryId);
    const delivery = deliveries.filter((entry) => entry.partitionId === partitionId).length;
    return transform ? transform({partitionId, entryId, answer, delivery}) : answer;
  };
  const columns = (partitionId) => dbOf(partitionId).prepare('PRAGMA table_info(users)').all()
    .map((column) => column.name);
  return {columns, deliveries, executeOnPartition, outcomes};
}

// One coordinator over the partitions; the log's errors and every applied
// UPDATE of schema_migrations to FAILED are captured.
async function settlementRun(options = {}) {
  const partitions = options.partitions ??
    settlingPartitions(options.rowsOf ?? ALL_ROWS, options.transform ?? null);
  const errors = [];
  const failedUpdates = [];
  const logger = {debug() {}, info() {}, warn() {},
    error: (message, payload) => errors.push({message, payload})};
  const harness = createCoordinatorHarness({logger, tableId: TABLE_ID,
    partitions: options.partitionRows ?? PARTITIONS,
    executeOnPartition: (...args) => partitions.executeOnPartition(...args),
    beforeMigrationUpdate: (state, params) => {
      options.beforeMigrationUpdate?.(state, params);
      if (params[0] === MIGRATION_STATUS.FAILED) {
        const row = state.migrations.find((entry) => entry.migration_id === params[6] &&
          entry.status === params[7]);
        if (row) failedUpdates.push({from: params[7], lane: params[5], error: params[2]});
      }
    }});
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  const migrationId = await harness.coordinator.initiateMigration(harness.tableId,
    options.spec ?? NOT_NULL_SPEC);
  const row = () => harness.state.migrations.find((entry) => entry.migration_id === migrationId);
  const record = () => harness.state.tables[0].partition_transition_state ?? null;
  const exposed = () => errors.filter((entry) => entry.payload?.code === STAGE_ATTEMPT_FAILED_CODE);
  return {errors, exposed, failedUpdates, harness, migrationId, partitions, record, row};
}

// The exact settled cause: the code, then each partition at its log index.
function assertSettledCause(t, run, expectedPartitions) {
  const message = String(run.row().error_message);
  t.ok(message.startsWith(`${STEP_REFUSED_CODE}: `), `the cause is typed: ${message}`);
  for (const partitionId of expectedPartitions) {
    const recorded = run.partitions.outcomes.get(stepKey(run.migrationId, partitionId));
    t.ok(message.includes(`${partitionId}@${recorded.answer.logIndex}`),
      `the cause names ${partitionId} at its recorded log index ${recorded.answer.logIndex}`);
  }
}

function assertCustody(t, run, label) {
  t.equal(run.row().status, MIGRATION_STATUS.DUAL_WRITE, `${label}: still DUAL_WRITE`);
  t.equal(run.row().active_lane_key, TABLE_ID, `${label}: the lane is held`);
  t.equal(run.record(), RECORD_STATE, `${label}: the table's record is still held`);
  t.same(run.failedUpdates, [], `${label}: no FAILED was written`);
}

test('W-SETTLE-ALL-REFUSED-RELEASES: an ALTER every partition refused at apply is ' +
  'settled FAILED in one advance, with the lane released in the same UPDATE and the ' +
  'record released after it', async (t) => {
  const run = await settlementRun();
  const answer = await run.harness.coordinator.advanceMigration(run.migrationId);
  t.comment(`MEASURED row ${JSON.stringify(run.row())}; FAILED updates ` +
    `${JSON.stringify(run.failedUpdates)}`);
  t.equal(answer.status, MIGRATION_STATUS.FAILED, 'the advance answers FAILED');
  t.equal(run.row().status, MIGRATION_STATUS.FAILED, 'the migration is FAILED');
  t.equal(run.row().current_stage, MIGRATION_STATUS.FAILED, 'its stage is FAILED');
  t.equal(run.row().active_lane_key, null, 'the lane is released');
  t.same(run.failedUpdates.map(({from, lane}) => ({from, lane})),
    [{from: MIGRATION_STATUS.DUAL_WRITE, lane: null}],
    'one UPDATE from DUAL_WRITE wrote FAILED and released the lane in the same statement');
  assertSettledCause(t, run, [P1, P2]);
  t.equal(run.record(), null, 'the table\'s transition record is released');
  for (const partitionId of [P1, P2]) {
    t.same(run.partitions.columns(partitionId), ['id', 'name'], `${partitionId}: no effect`);
  }
  t.same(run.harness.state.partitionMigrations.map((entry) => entry.status),
    [MIGRATION_STATUS.PENDING, MIGRATION_STATUS.PENDING], 'no partition records progress');
  t.end();
});

test('W-SETTLE-MIXED-KEEPS-CUSTODY: one partition applied and one refused stays ' +
  'DUAL_WRITE with its lane, exposed with its code, in every later advance', async (t) => {
  const run = await settlementRun({rowsOf: {[P1]: 1, [P2]: 0}});
  for (let advance = 0; advance < 3; advance += 1) {
    await run.harness.coordinator.advanceMigration(run.migrationId);
  }
  assertCustody(t, run, 'mixed');
  t.same(run.partitions.columns(P2), ['id', 'name', 'z'], 'the empty partition applied');
  t.same(run.harness.state.partitionMigrations.map((entry) => entry.status),
    [MIGRATION_STATUS.PENDING, MIGRATION_STATUS.DUAL_WRITE], 'the applied step is recorded');
  t.ok(String(run.row().error_message).startsWith(`${STEP_REFUSED_CODE}: `),
    `the attempt record names the refusal: ${run.row().error_message}`);
  t.equal(run.exposed().length, 3, 'every advance is exposed with its stable code');
  t.ok(run.exposed().every((entry) => String(entry.payload.failure).includes(STEP_REFUSED_CODE)),
    'the exposed failure is the typed refusal');
  t.end();
});

test('W-SETTLE-UNKNOWN-KEEPS-CUSTODY: an unknown answer on one partition keeps ' +
  'custody; the next advance reads the recorded outcome under the same key and settles',
async (t) => {
  const answers = {unknown: true};
  const run = await settlementRun({transform: ({partitionId, entryId, answer}) =>
    (answers.unknown && partitionId === P2 ?
      {success: false, error: 'outcome unknown', failureCode: 'partition_write_outcome_unknown',
        entryId} : answer)});
  await run.harness.coordinator.advanceMigration(run.migrationId);
  assertCustody(t, run, 'unknown');
  answers.unknown = false;
  await run.harness.coordinator.advanceMigration(run.migrationId);
  t.equal(run.row().status, MIGRATION_STATUS.FAILED, 'the next advance settles');
  t.equal(run.row().active_lane_key, null, 'and releases the lane');
  t.same([...new Set(run.partitions.deliveries.filter((entry) => entry.partitionId === P2)
    .map((entry) => entry.entryId))], [stepKey(run.migrationId, P2)],
  'every delivery to the unknown partition carried its one step key');
  t.equal(run.partitions.outcomes.size, 2, 'one recorded outcome per partition');
  t.end();
});

test('W-SETTLE-PREPARE-REFUSAL-ALONE-KEEPS-CUSTODY: an answer without the exact ' +
  'committed refusal under its own key never settles', async (t) => {
  const variants = {
    'uncommitted prepare refusal': (answer) => ({success: false, error: answer.error,
      failureCode: 'PARTITION_STATEMENT_REFUSED', refusalLayer: 'prepare'}),
    'refusal fields without the commit': (answer) => ({...answer, committed: false}),
    'committed refusal without logIndex': ({logIndex: _dropped, ...answer}) => answer,
    'committed refusal under a foreign key': (answer) => ({...answer,
      entryId: 'schema-migration:another:table-1-p2:alter'}),
    'environment failure': (answer) => ({success: false, error: answer.error, committed: true,
      outcome: 'statement_environment_failed', entryId: answer.entryId,
      logIndex: answer.logIndex}),
  };
  for (const [label, replace] of Object.entries(variants)) {
    const run = await settlementRun({transform: ({partitionId, answer}) =>
      (partitionId === P2 ? replace(answer) : answer)});
    await run.harness.coordinator.advanceMigration(run.migrationId);
    await run.harness.coordinator.advanceMigration(run.migrationId);
    assertCustody(t, run, label);
  }
  t.end();
});

test('W-SETTLE-LOST-ANSWER-AFTER-RECORD: a refusal recorded whose answer was lost ' +
  'settles on the replay under the same key, recorded once', async (t) => {
  const run = await settlementRun({transform: ({answer, delivery}) =>
    (delivery === 1 ? {success: false, error: 'answer lost'} : answer)});
  await run.harness.coordinator.advanceMigration(run.migrationId);
  t.equal(run.row().status, MIGRATION_STATUS.FAILED, 'settled on the replayed record');
  t.equal(run.partitions.outcomes.size, 2, 'each partition recorded its outcome once');
  for (const partitionId of [P1, P2]) {
    const keys = new Set(run.partitions.deliveries.filter((entry) =>
      entry.partitionId === partitionId).map((entry) => entry.entryId));
    t.same([...keys], [stepKey(run.migrationId, partitionId)], `${partitionId}: one key`);
  }
  assertSettledCause(t, run, [P1, P2]);
  t.end();
});

// A second advancer of the same migration over the same control plane and
// partitions, whose partition deliveries wait on `gate` before they go out.
function secondAdvancer(run, gate) {
  const sqlCore = {...run.harness.coordinator.sqlCore, queryExecutor: {
    executeOnPartition: async (...args) => {
      gate.reach();
      await gate.promise;
      return run.partitions.executeOnPartition(...args);
    }}};
  const coordinator = new MigrationCoordinator({sqlCore, logger: {debug() {}, info() {},
    warn() {}, error() {}}, now: run.harness.now,
  systemTableCache: run.harness.coordinator.systemTableCache});
  coordinator.buildExponentialBackoffDelay = () => 0;
  readRecordsFrom(coordinator, run.harness.state);
  return coordinator;
}

// A gate the stale advancer's deliveries wait on; `reached` settles when the
// first of them arrives at it.
function openableGate() {
  let open;
  let reach;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  const reached = new Promise((resolve) => {
    reach = resolve;
  });
  return {open, promise, reach, reached};
}

test('W-SETTLE-CONCURRENT-ADVANCERS-DECIDE-ONCE and W-SETTLE-REDELIVERY-APPLIES-NOTHING: ' +
  'a stale advancer whose deliveries go out after the decision is answered the records, ' +
  'changes nothing, and FAILED is written once', async (t) => {
  const run = await settlementRun();
  const gate = openableGate();
  const stale = secondAdvancer(run, gate);
  const staleAdvance = stale.advanceMigration(run.migrationId);
  await gate.reached;
  t.equal(run.row().status, MIGRATION_STATUS.DUAL_WRITE,
    'schedule: the stale advancer read DUAL_WRITE and holds its first delivery');
  await run.harness.coordinator.advanceMigration(run.migrationId);
  t.equal(run.row().status, MIGRATION_STATUS.FAILED, 'the first advancer settled');
  const outcomesAtDecision = run.partitions.outcomes.size;
  const deliveriesAtDecision = run.partitions.deliveries.length;
  gate.open();
  const staleAnswer = await staleAdvance;
  t.comment(`MEASURED stale advance ${JSON.stringify(staleAnswer)}; deliveries after the ` +
    `decision ${run.partitions.deliveries.length - deliveriesAtDecision}`);
  t.ok(run.partitions.deliveries.length > deliveriesAtDecision,
    'the stale advancer\'s deliveries went out after the decision');
  t.equal(run.partitions.outcomes.size, outcomesAtDecision, 'no new outcome was recorded');
  for (const partitionId of [P1, P2]) {
    t.same(run.partitions.columns(partitionId), ['id', 'name'], `${partitionId}: unchanged`);
  }
  t.equal(run.failedUpdates.length, 1, 'FAILED was written once');
  t.equal(run.row().status, MIGRATION_STATUS.FAILED, 'and stays FAILED');
  const deliveriesBefore = run.partitions.deliveries.length;
  const again = await run.harness.coordinator.advanceMigration(run.migrationId);
  t.equal(again.status, MIGRATION_STATUS.FAILED, 'a later advance answers FAILED');
  t.equal(run.partitions.deliveries.length, deliveriesBefore, 'and delivers nothing');
  t.end();
});

test('W-SETTLE-CRASH-BETWEEN-COLLECTION-AND-DECISION: a decision lost after the ' +
  'collection is reached again by recovery, through the same path and keys, once',
async (t) => {
  const crash = {pending: true};
  const run = await settlementRun({beforeMigrationUpdate: (_state, params) => {
    if (crash.pending && params[0] === MIGRATION_STATUS.FAILED) {
      crash.pending = false;
      throw new Error('process lost before the decision applied');
    }
  }});
  await run.harness.coordinator.advanceMigration(run.migrationId);
  assertCustody(t, run, 'after the crash');
  const outcomesBefore = run.partitions.outcomes.size;
  const deliveriesBefore = run.partitions.deliveries.length;
  const recovered = await run.harness.coordinator.recoverMigrations();
  t.same(recovered.migrationIds, [run.migrationId], 'recovery advanced the migration');
  t.equal(run.row().status, MIGRATION_STATUS.FAILED, 'recovery reached FAILED');
  t.equal(run.row().active_lane_key, null, 'the lane is released');
  t.equal(run.failedUpdates.length, 1, 'FAILED applied once');
  t.ok(run.partitions.deliveries.length > deliveriesBefore, 'recovery collected again');
  t.equal(run.partitions.outcomes.size, outcomesBefore, 'under the same keys: no new outcome');
  t.end();
});

test('W-SETTLE-SECOND-ADMISSION-PROCEEDS: after settlement the next migration of ' +
  'the table is admitted, binds and completes', async (t) => {
  const run = await settlementRun();
  await run.harness.coordinator.advanceMigration(run.migrationId);
  t.equal(run.row().status, MIGRATION_STATUS.FAILED, 'the first migration is settled');
  const next = await run.harness.coordinator.initiateMigration(run.harness.tableId,
    createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1));
  const done = await run.harness.coordinator.advanceMigration(next);
  t.equal(done.status, MIGRATION_STATUS.COMPLETED, 'the next migration completes');
  for (const partitionId of [P1, P2]) {
    t.same(run.partitions.columns(partitionId), ['id', 'name', 'col_1'],
      `${partitionId}: the next migration's column`);
  }
  t.end();
});

test('W-SETTLE-ATTEMPT-PATH-NEVER-FAILS-DUAL-WRITE: FAILED from DUAL_WRITE is ' +
  'allowed only for the settlement reason; a stage failure there is an attempt record',
async (t) => {
  const {coordinator} = createCoordinatorHarness();
  t.equal(coordinator.isMonotonicStepAllowed(MIGRATION_STATUS.DUAL_WRITE,
    MIGRATION_STATUS.FAILED), false, 'not without the reason');
  t.equal(coordinator.isMonotonicStepAllowed(MIGRATION_STATUS.DUAL_WRITE,
    MIGRATION_STATUS.FAILED, SETTLEMENT_REASON), true, 'with the settlement reason');
  const failable = Object.values(MIGRATION_STATUS).filter((status) =>
    status !== MIGRATION_STATUS.FAILED &&
    coordinator.isMonotonicStepAllowed(status, MIGRATION_STATUS.FAILED, SETTLEMENT_REASON));
  t.same(failable, [MIGRATION_STATUS.PENDING, MIGRATION_STATUS.DUAL_WRITE],
    'the settlement reason opens DUAL_WRITE and nothing later');
  const run = await settlementRun({spec: createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1),
    transform: () => ({success: false, error: 'partition unavailable'})});
  await run.harness.coordinator.advanceMigration(run.migrationId);
  await run.harness.coordinator.recordAdvanceFailure({migrationId: run.migrationId,
    liveStatus: MIGRATION_STATUS.DUAL_WRITE, stage: 'dual_write',
    error: new Error('a stage failure after DUAL_WRITE')});
  assertCustody(t, run, 'a stage failure');
  t.end();
});

test('W-SETTLE-EMPTY-SET: a migration with no partition rows is never settled FAILED',
  async (t) => {
    const run = await settlementRun({partitionRows: []});
    const answer = await run.harness.coordinator.advanceMigration(run.migrationId);
    t.ok(answer.status !== MIGRATION_STATUS.FAILED, `not FAILED: ${answer.status}`);
    t.same(run.failedUpdates, [], 'no FAILED was written');
    t.end();
  });
