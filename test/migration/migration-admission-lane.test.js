/**
 * Red witnesses (brief A11, owner ruling 2 and set 4): the migration admission
 * lane. At most one migration of a table is active; the lane is acquired by
 * the admission's own committed write before any physical step is authorized;
 * a refused admission performs no physical step; the admitted migration is
 * bound to the exact catalog version (source bytes, which carry the previous
 * migration's stamp: its generation) it was planned from; the same request
 * repeated, or re-delivered after a lost answer, reads back as its own claim;
 * the lane is released only by safe terminal settlement, in the same
 * statement as the terminal status; recovery resumes the same identity; an
 * incompatible existing schema_migrations table is refused at startup.
 *
 * Each test states a durable schedule and asserts the property, not a
 * mechanism. Holds are gates opened by a node's own write or read arriving,
 * never a sleep (retry backoff is zero, so its setTimeout(0) only yields).
 * Every hold point is one the repaired admission still passes through: the
 * claim (the INSERT into schema_migrations) or, at HEAD only, the source read
 * that follows the lane pre-read.
 *
 * REAL: MigrationPipeline.handleAlterTable and MigrationCoordinator (admission,
 * advance, recovery) on two nodes; SQLQueryEngine for every control-plane read;
 * production DDL of the system tables (the partition's own table DDL,
 * renderTableDefinitionSql, and generateCreateIndexSQL of the declared
 * schemas, so a lane column and UNIQUE index added to the schema are what
 * these tables enforce, and no key the partition does not render); SQLite's
 * own constraint check at apply on each replica; createPartitionServiceTable
 * (the partition's startup DDL owner) for the schema refusal.
 * SUBSTITUTED (migration-two-advancers-harness.js): the replicated write path
 * (a write applies to the leader replica, then the follower, in-process, in
 * arrival order: the order a Raft log gives); user-table partitions (SQLite,
 * with an entry-id outcome map standing for the committed-statement outcome
 * owner); a failed SQLite write is answered in the engine's shape for a
 * committed deterministic statement failure (success false,
 * DISTRIBUTED_PARTICIPANT_FAILURE, cause in partitionErrors[0]; measured by
 * A7 on the real engine).
 */

import Database from 'better-sqlite3';
import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SCHEMA_MIGRATIONS_SCHEMA, SCHEMA_MIGRATION_PARTITIONS_SCHEMA} from
  '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {classifySystemPartition} from
  '../../src/bootstrap/system-partition-classification.js';
import {createPartitionServiceTable} from
  '../../src/partition/partition-service-table-bootstrap.js';
import {
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_ERROR_CODE,
  MIGRATION_STATUS,
  MIGRATION_TERMINAL_STATUSES,
} from '../../src/migration/migration-constants.js';
import {generateCreateIndexSQL} from '../../src/bootstrap/system-table-schema-sql.js';
import {renderTableDefinitionSql} from '../../src/query/sql-table-definition.js';
import {createControlPlaneRuntimeBundle} from
  '../../src/control-plane/control-plane-runtime-bundle.js';
import {MigrationCoordinator} from '../../src/migration/migration-coordinator.js';
import {MigrationPipeline} from '../../src/migration/migration-pipeline.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {PartitionSplitMergeManager} from '../../src/partition/partition-split-merge-manager.js';
import {buildWorkflow} from '../partition/managed-split-workflow-test-helpers.js';
import {
  openRecordStore,
  openView,
  parsePartitionTransition,
  readAuthoritativelyFrom,
  recordingLogger,
  turns,
} from '../partition/workflow-record-sqlite-world.js';
import {
  ALTER,
  MIGRATIONS_PARTITION,
  NODE_A,
  NODE_B,
  USER_PARTITIONS,
  admit,
  composeCluster,
  durablePartitionStatuses,
  durableState,
  gate,
} from './migration-two-advancers-harness.js';
import {attachOwnStateReads} from './migration-own-state-read-double.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) config.initialize();

const MIGRATION_INSERT = /^\s*INSERT\s+(?:OR\s+\w+\s+)?INTO\s+schema_migrations\b/iu;
const MIGRATION_UPDATE = /^\s*UPDATE\s+schema_migrations\b/iu;
const MIGRATION_WRITE = /\bschema_migrations\b/iu;
const CATALOG_UPDATE = /^\s*UPDATE\s+tables\b/iu;
const TABLES_READ = /\bFROM\s+tables\b/iu;
const MIGRATIONS_READ = /\bFROM\s+schema_migrations\b/iu;
const TABLES_PARTITION = INITIAL_PARTITION_IDS.tables;
const LOST = Object.freeze({success: false, error: 'answer lost', rows: []});
const REFUSED = Object.freeze({success: false, error: 'unavailable to this node', rows: []});
const NEVER = new Promise(() => {});
// The schema_migrations shape every data directory written before the lane
// holds (HEAD 2ca21c0c5): no lane column, no unique index over one.
const PRE_LANE_SCHEMA_MIGRATIONS_DDL = [
  'CREATE TABLE schema_migrations (migration_id TEXT PRIMARY KEY, ' +
    'table_id TEXT NOT NULL, table_name TEXT NOT NULL, migration_type TEXT NOT NULL, ' +
    'source_schema TEXT NOT NULL, target_schema TEXT NOT NULL, status TEXT NOT NULL, ' +
    'current_stage TEXT NOT NULL, error_message TEXT, created_at INTEGER NOT NULL, ' +
    'updated_at INTEGER NOT NULL, completed_at INTEGER)',
  'CREATE INDEX idx_schema_migrations_table ON schema_migrations(table_id)',
  'CREATE INDEX idx_schema_migrations_status ON schema_migrations(status)',
];
const SILENT_LOGGER = Object.freeze({debug() {}, error() {}, info() {}, warn() {}});

// The declared lane: a nullable column of schema_migrations covered by a
// single-column UNIQUE index (or declared unique), or null.
function declaredLaneColumn() {
  const columns = SCHEMA_MIGRATIONS_SCHEMA.columns;
  const indexed = (SCHEMA_MIGRATIONS_SCHEMA.indices || [])
    .filter((index) => index.unique === true && index.columns.length === 1)
    .map((index) => index.columns[0]);
  const lane = columns.find((column) => !column.notNull && !column.primaryKey &&
    (column.unique === true || indexed.includes(column.name)));
  return lane ? lane.name : null;
}

const LANE_COLUMN = declaredLaneColumn();

async function outcomeOf(promise) {
  try {
    return {answer: await promise, thrown: null};
  } catch (error) {
    return {answer: null, thrown: error};
  }
}

const admitted = (outcome) => outcome.answer?.success === true;

function describe(outcome) {
  return outcome.thrown ?
    {code: outcome.thrown.code ?? null, message: outcome.thrown.message} :
    {migrationId: outcome.answer?.migrationId, status: outcome.answer?.status};
}

function noBackoff(cluster) {
  for (const node of [cluster.a, cluster.b]) {
    node.coordinator.buildExponentialBackoffDelay = () => 0;
  }
}

// The control-plane write as the engine answers it: a SQLite failure of a
// committed statement is a failed result, not a thrown error.
async function engineShaped(executeWrite, args) {
  try {
    return await executeWrite(...args);
  } catch (error) {
    return {error: error.message, errorCode: 'DISTRIBUTED_PARTICIPANT_FAILURE',
      partitionErrors: [{error: error.message, failureCode: error.code}],
      rows: [], success: false};
  }
}

function leader(cluster, partitionId) {
  return cluster.plane.replicaOf(NODE_A, partitionId);
}

function migrationRows(cluster) {
  return leader(cluster, MIGRATIONS_PARTITION).prepare(
    'SELECT migration_id, table_id, status, error_message, source_schema FROM ' +
    'schema_migrations ORDER BY created_at, rowid').all();
}

function activeRows(cluster, tableId = 'users') {
  return migrationRows(cluster).filter((row) => row.table_id === tableId &&
    !MIGRATION_TERMINAL_STATUSES.has(row.status));
}

function catalogBytes(cluster, tableId = 'users') {
  return leader(cluster, TABLES_PARTITION)
    .prepare('SELECT schema_definition FROM tables WHERE table_id = ?')
    .get(tableId).schema_definition;
}

const stampOf = (bytes) => JSON.parse(bytes)[MIGRATION_CATALOG_STAMP_KEY] ?? null;

// The migration holding the table's lane on the durable row, or null; the
// string 'no lane column' when schema_migrations declares none.
function laneHolder(cluster, tableId = 'users') {
  if (!LANE_COLUMN) return 'no lane column';
  return leader(cluster, MIGRATIONS_PARTITION)
    .prepare(`SELECT migration_id FROM schema_migrations WHERE ${LANE_COLUMN} = ?`)
    .get(tableId)?.migration_id ?? null;
}

// Every durable migration row either holds its table's lane and is not
// terminal, or is terminal and holds none.
function laneInvariantViolations(cluster) {
  if (!LANE_COLUMN) return ['schema_migrations declares no lane column'];
  return leader(cluster, MIGRATIONS_PARTITION)
    .prepare(`SELECT migration_id, table_id, status, ${LANE_COLUMN} AS lane ` +
      'FROM schema_migrations').all()
    .filter((row) => (MIGRATION_TERMINAL_STATUSES.has(row.status) ?
      row.lane !== null : row.lane !== row.table_id))
    .map((row) => `${row.migration_id} ${row.status} lane=${row.lane}`);
}

// A typed refusal naming the migration that holds the lane: a named
// migration code (not the storage-unavailable code) and the holder's id.
function isTypedRefusalNaming(thrown, holderId) {
  return Boolean(thrown) && typeof thrown.code === 'string' &&
    Object.values(MIGRATION_ERROR_CODE).includes(thrown.code) &&
    thrown.code !== MIGRATION_ERROR_CODE.STORAGE_UNAVAILABLE &&
    String(thrown.message).includes(String(holderId));
}

// Node b's admission is held at its claim (the INSERT into schema_migrations)
// until `release`; `arrived` opens when it gets there. An admission refused
// before it reaches a claim never arrives.
function holdClaimOf(nodeId) {
  const hold = {armed: false, arrived: gate(), release: gate()};
  hold.hook = async (writerId, args) => {
    if (hold.armed && writerId === nodeId && MIGRATION_INSERT.test(args[0])) {
      hold.armed = false;
      hold.arrived.open();
      await hold.release.opened;
    }
  };
  return hold;
}

// Two admissions of one table interleaved at the lane: b's admission runs up
// to its claim and is held there; a's admission runs to its answer; b's claim
// is then released.
async function interleavedAdmissions(cluster, hold, sqlA, sqlB) {
  hold.arrived = gate();
  hold.release = gate();
  hold.armed = true;
  const bOutcome = outcomeOf(admit(cluster.b, sqlB));
  await Promise.race([hold.arrived.opened, bOutcome]);
  const aOutcome = await outcomeOf(admit(cluster.a, sqlA));
  hold.armed = false;
  hold.release.open();
  return {a: aOutcome, b: await bOutcome};
}

// ---------------------------------------------------------------------------
// W-LANE-TWO: two different migrations of one table admitted concurrently
// (two coordinators; b's admission is held at its claim after everything it
// reads, a's runs meanwhile). At most one is admitted; the other is refused
// with a typed refusal naming the admitted migration, before any physical
// step; after both nodes advance, no partition holds the refused migration's
// column and its ALTER was never delivered.
// HEAD: both admitted (the lane is a read made before the INSERT); the
// loser's ALTER reaches both partitions (catalog [id,name,x], partitions
// [id,name,x,y]).
// ---------------------------------------------------------------------------

test('W-LANE-TWO: of two concurrent admissions of one table at most one is ' +
  'admitted, the other is refused typed before any physical step', async (t) => {
  const hold = holdClaimOf(NODE_B);
  const cluster = composeCluster({writeHook: async (nodeId, args, executeWrite) => {
    await hold.hook(nodeId, args);
    return engineShaped(executeWrite, args);
  }});
  noBackoff(cluster);
  const outcomes = await interleavedAdmissions(cluster, hold,
    'ALTER TABLE users ADD COLUMN x TEXT', 'ALTER TABLE users ADD COLUMN y TEXT');
  t.comment(`MEASURED a: ${JSON.stringify(describe(outcomes.a))}`);
  t.comment(`MEASURED b: ${JSON.stringify(describe(outcomes.b))}`);
  const winners = [outcomes.a, outcomes.b].filter(admitted);
  t.equal(winners.length, 1, 'exactly one of the two concurrent admissions is admitted');
  t.ok(activeRows(cluster).length <= 1,
    `at most one active migration of the table: ${activeRows(cluster).length}`);
  const winnerColumn = admitted(outcomes.a) ? 'x' : 'y';
  const loserColumn = winnerColumn === 'x' ? 'y' : 'x';
  const loser = admitted(outcomes.a) ? outcomes.b : outcomes.a;
  const winnerId = (admitted(outcomes.a) ? outcomes.a : outcomes.b).answer?.migrationId;
  t.ok(isTypedRefusalNaming(loser.thrown, winnerId),
    `the other is refused with a typed migration code naming ${winnerId}: ` +
    JSON.stringify(describe(loser)));
  t.equal(laneHolder(cluster), winnerId, 'the durable lane is the admitted migration\'s');

  await Promise.all([cluster.a.coordinator.recoverMigrations(),
    cluster.b.coordinator.recoverMigrations()]);
  await cluster.a.coordinator.recoverMigrations();
  const state = durableState(cluster);
  t.comment(`MEASURED end state: ${JSON.stringify({...state, migrations: migrationRows(cluster)
    .map((row) => [row.status, row.error_message])})}`);
  t.notOk(cluster.user.executed.some((entry) =>
    new RegExp(`ADD COLUMN ${loserColumn}\\b`, 'u').test(entry.sql)),
  `no ALTER of the refused migration (ADD ${loserColumn}) was ever executed`);
  t.same(state.physical, USER_PARTITIONS.map(() => state.catalog),
    'every partition holds exactly the catalog\'s columns');
  t.same(state.catalog, ['id', 'name', winnerColumn], 'the catalog holds the admitted change only');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-RELEASE: the lane is held by the durable row from the claim until
// safe terminal settlement and released in the same statement as the
// terminal status; never by a crash, a leader change or a failed attempt
// after DUAL_WRITE; recovery resumes the same identity; after release the
// next migration is admitted (exactly one of two concurrent ones); FAILED
// from PENDING (what remains of cancellation: before any physical effect)
// releases it too.
// Schedule:
//  1. M1 (ADD x) admitted on a.
//  2. b advances M1 (PENDING -> DUAL_WRITE) and its p1 ALTER never returns
//     (b crashed mid-step).
//  3. a advances M1: p1 refuses every ALTER from a; the failure after
//     DUAL_WRITE is an attempt record.
//  4. Two concurrent admissions (M2 on b held at its claim, M3 on a): both
//     refused naming M1.
//  5. a recovers M1 (the leader change; p1 available again): COMPLETED.
//  6. Two concurrent admissions (b held at its claim, a): exactly one, W.
//  7. W's PENDING -> DUAL_WRITE write is refused once: FAILED from PENDING.
//  8. One more admission: admitted.
// After every write of schema_migrations: the lane invariant holds.
// HEAD: no durable lane exists (the lane is a status read); step 6 admits
// both, so step 8 is refused by the survivor.
// ---------------------------------------------------------------------------

test('W-LANE-RELEASE: the lane is held from claim to safe terminal settlement, ' +
  'released with the terminal status, and the next migration is admitted', async (t) => {
  const hold = holdClaimOf(NODE_B);
  const bStuck = gate();
  const control = {bCrashed: false, refuseP1ForA: true, refuseDualWriteOf: null};
  const cluster = composeCluster({
    partitionHook: (nodeId, args, execute) => {
      if (ALTER.test(args[1]) && nodeId === NODE_B && control.bCrashed) {
        bStuck.open();
        return NEVER;
      }
      if (ALTER.test(args[1]) && nodeId === NODE_A && control.refuseP1ForA &&
          args[0] === USER_PARTITIONS[0]) {
        return Promise.resolve(REFUSED);
      }
      return execute(...args);
    },
    writeHook: async (nodeId, args, executeWrite) => {
      await hold.hook(nodeId, args);
      if (control.refuseDualWriteOf && MIGRATION_UPDATE.test(args[0]) &&
          args[1].includes(control.refuseDualWriteOf) &&
          args[1].includes(MIGRATION_STATUS.DUAL_WRITE)) {
        control.refuseDualWriteOf = null;
        return REFUSED;
      }
      return engineShaped(executeWrite, args);
    },
  });
  noBackoff(cluster);
  const violations = new Set();
  cluster.writeSchedule.afterWrite = (sql) => {
    if (MIGRATION_WRITE.test(sql)) {
      for (const violation of laneInvariantViolations(cluster)) violations.add(violation);
    }
  };

  const m1 = await outcomeOf(admit(cluster.a, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.ok(admitted(m1), 'schedule: M1 admitted');
  const id1 = m1.answer?.migrationId;
  t.equal(laneHolder(cluster), id1, 'M1 holds the durable lane from its claim');

  control.bCrashed = true;
  cluster.b.coordinator.advanceMigration(id1);
  await bStuck.opened;
  const byA = await cluster.a.coordinator.advanceMigration(id1);
  t.equal(byA.status, MIGRATION_STATUS.DUAL_WRITE,
    'schedule: M1 in DUAL_WRITE after a failed attempt (b crashed mid-step)');
  t.ok(migrationRows(cluster)[0].error_message, 'schedule: the attempt is recorded');
  t.equal(laneHolder(cluster), id1, 'a crash and a failed attempt after DUAL_WRITE keep the lane');

  const whileHeld = await interleavedAdmissions(cluster, hold,
    'ALTER TABLE users ADD COLUMN y TEXT', 'ALTER TABLE users ADD COLUMN z TEXT');
  t.ok(isTypedRefusalNaming(whileHeld.a.thrown, id1) &&
    isTypedRefusalNaming(whileHeld.b.thrown, id1),
  'both concurrent admissions are refused typed, naming M1: ' +
    JSON.stringify([describe(whileHeld.a), describe(whileHeld.b)]));
  t.same(activeRows(cluster).map((row) => row.migration_id), [id1],
    'no second active migration while M1 holds the lane');

  control.bCrashed = false;
  control.refuseP1ForA = false;
  await cluster.a.coordinator.recoverMigrations();
  t.equal(migrationRows(cluster)[0].status, MIGRATION_STATUS.COMPLETED,
    'recovery resumed M1 (the same identity) to COMPLETED');
  t.same(migrationRows(cluster).map((row) => row.migration_id), [id1],
    'recovery created no second identity');
  t.same(durableState(cluster).physical, [['id', 'name', 'x'], ['id', 'name', 'x']],
    'schedule: M1 took effect on every partition');
  t.equal(laneHolder(cluster), null, 'COMPLETED released the lane');

  const afterRelease = await interleavedAdmissions(cluster, hold,
    'ALTER TABLE users ADD COLUMN y TEXT', 'ALTER TABLE users ADD COLUMN z TEXT');
  const next = [afterRelease.a, afterRelease.b].filter(admitted);
  t.equal(next.length, 1, 'after release exactly one of two concurrent admissions is admitted: ' +
    JSON.stringify([describe(afterRelease.a), describe(afterRelease.b)]));
  const w = next[0]?.answer?.migrationId;

  control.refuseDualWriteOf = w;
  const failed = await cluster.a.coordinator.advanceMigration(w);
  t.equal(failed.status, MIGRATION_STATUS.FAILED,
    'schedule: W is FAILED from PENDING (its first transition refused)');
  t.notOk(cluster.user.executed.some((entry) => /ADD COLUMN [yz]\b/u.test(entry.sql)),
    'no ALTER of W was executed');
  t.equal(laneHolder(cluster), null, 'FAILED from PENDING released the lane');

  const last = await outcomeOf(admit(cluster.a, 'ALTER TABLE users ADD COLUMN v TEXT'));
  t.ok(admitted(last), `after FAILED from PENDING the next migration is admitted: ${
    JSON.stringify(describe(last))}`);
  t.same([...violations], [],
    'after every write: terminal rows hold no lane, active rows hold their table\'s');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-LOST-ANSWER: M's catalog compare-and-set applies and its answer is
// lost; while M waits, a second migration M2 of the table is attempted at the
// most adversarial point (its admission held after it read the lane, at the
// source read; or at its claim, whichever comes first). M2 is refused, so the
// catalog can only carry M's stamp and M records its own decision.
// HEAD: M2 passes the lane read before M's claim, reads M's target as its
// source, completes; M's re-read sees M2's stamp: CUTOVER_PENDING with
// MIGRATION_CUTOVER_SOURCE_MISMATCH on every advance, never COMPLETED.
// ---------------------------------------------------------------------------

test('W-LANE-LOST-ANSWER: a migration whose catalog answer was lost always ' +
  'records its decision, because no other migration was admitted meanwhile', async (t) => {
  const m2Held = gate();
  const releaseM2 = gate();
  const decided = gate();
  const releaseAnswer = gate();
  const m2 = {armed: false, sawLaneRead: false};
  let loseAnswerOf = null;
  async function holdM2() {
    m2.armed = false;
    m2Held.open();
    await releaseM2.opened;
  }
  const cluster = composeCluster({
    readHook: async (nodeId, args, executeRead) => {
      if (m2.armed && nodeId === NODE_B) {
        if (MIGRATIONS_READ.test(args[0])) m2.sawLaneRead = true;
        else if (m2.sawLaneRead && TABLES_READ.test(args[0])) await holdM2();
      }
      return executeRead(...args);
    },
    writeHook: async (nodeId, args, executeWrite) => {
      if (m2.armed && nodeId === NODE_B && MIGRATION_INSERT.test(args[0])) await holdM2();
      const answer = await engineShaped(executeWrite, args);
      if (loseAnswerOf === nodeId && CATALOG_UPDATE.test(args[0])) {
        loseAnswerOf = null;
        decided.open();
        await releaseAnswer.opened;
        return LOST;
      }
      return answer;
    },
  });
  noBackoff(cluster);

  m2.armed = true;
  const m2Admission = outcomeOf(admit(cluster.b, 'ALTER TABLE users ADD COLUMN y TEXT'));
  await Promise.race([m2Held.opened, m2Admission]);
  const m = await outcomeOf(admit(cluster.a, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.ok(admitted(m), `schedule: M admitted: ${JSON.stringify(describe(m))}`);
  const mId = m.answer?.migrationId;
  loseAnswerOf = NODE_A;
  const mAdvance = cluster.a.coordinator.advanceMigration(mId);
  await decided.opened;
  t.equal(stampOf(catalogBytes(cluster)), mId, 'schedule: M decided (the catalog carries M)');

  releaseM2.open();
  const m2Outcome = await m2Admission;
  t.comment(`MEASURED M2 admission: ${JSON.stringify(describe(m2Outcome))}`);
  t.notOk(admitted(m2Outcome), 'M2 is not admitted while M holds the lane');
  if (admitted(m2Outcome)) {
    await cluster.b.coordinator.advanceMigration(m2Outcome.answer.migrationId);
  }
  releaseAnswer.open();
  const first = await mAdvance;
  const again = await cluster.a.coordinator.advanceMigration(mId);
  const mRow = migrationRows(cluster).find((row) => row.migration_id === mId);
  t.comment(`MEASURED M: ${first.status} then ${again.status}; error ${mRow.error_message}`);
  t.equal(again.status, MIGRATION_STATUS.COMPLETED, 'M records its own decision: COMPLETED');
  t.equal(stampOf(catalogBytes(cluster)), mId, 'the catalog version is M\'s');
  t.same(durableState(cluster).catalog, ['id', 'name', 'x'], 'the catalog holds M\'s change only');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-RETRIED-CLAIM: the admission's claim commits and its answer is lost.
// The admission reads its own claim back (the lane row carries its migration
// id): the caller gets the explicit pending result with that id, and the
// migration goes on to complete on every partition.
// HEAD: the caller gets an error while the migration row exists; the
// partition rows were never written, so the migration later completes in the
// catalog with no partition altered.
// ---------------------------------------------------------------------------

test('W-LANE-RETRIED-CLAIM: a claim whose answer was lost reads back as the ' +
  'admission\'s own: pending with its migration id', async (t) => {
  let loseClaimAnswer = true;
  const cluster = composeCluster({writeHook: async (nodeId, args, executeWrite) => {
    const answer = await engineShaped(executeWrite, args);
    if (loseClaimAnswer && MIGRATION_INSERT.test(args[0])) {
      loseClaimAnswer = false;
      return LOST;
    }
    return answer;
  }});
  noBackoff(cluster);
  const outcome = await outcomeOf(admit(cluster.a, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.comment(`MEASURED admission: ${JSON.stringify(describe(outcome))}`);
  const rows = migrationRows(cluster);
  t.equal(rows.length, 1, 'schedule: the claim committed once');
  t.ok(admitted(outcome) && outcome.answer.status === MIGRATION_STATUS.PENDING &&
    outcome.answer.migrationId === rows[0]?.migration_id,
  'the caller is answered pending with the committed migration\'s id');
  t.equal(laneHolder(cluster), rows[0]?.migration_id, 'the lane is that migration\'s');
  t.equal(durablePartitionStatuses(cluster).length, USER_PARTITIONS.length,
    'the admission went on to record every partition of the table');
  await cluster.a.coordinator.recoverMigrations();
  const state = durableState(cluster);
  t.same(state.physical, [state.catalog, state.catalog],
    `the migration completes on every partition: ${JSON.stringify(state)}`);
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-SAME-REQUEST: the same migration requested again (the same table,
// the same bound source, the same change), sequentially and concurrently,
// reads back as the one active migration: pending with its id; one row.
// HEAD: the repeat is refused as a conflict with itself ("Active migration
// already exists", untyped).
// ---------------------------------------------------------------------------

test('W-LANE-SAME-REQUEST: the same request repeated is idempotent: one ' +
  'migration, every answer pending with its id', async (t) => {
  const hold = holdClaimOf(NODE_B);
  const cluster = composeCluster({writeHook: async (nodeId, args, executeWrite) => {
    await hold.hook(nodeId, args);
    return engineShaped(executeWrite, args);
  }});
  noBackoff(cluster);
  const sql = 'ALTER TABLE users ADD COLUMN x TEXT';
  const concurrent = await interleavedAdmissions(cluster, hold, sql, sql);
  const repeated = await outcomeOf(admit(cluster.a, sql));
  const answers = [concurrent.a, concurrent.b, repeated];
  t.comment(`MEASURED: ${JSON.stringify(answers.map(describe))}`);
  const rows = migrationRows(cluster);
  t.equal(rows.length, 1, 'one migration row');
  t.ok(answers.every((outcome) => admitted(outcome) &&
    outcome.answer.status === MIGRATION_STATUS.PENDING &&
    outcome.answer.migrationId === rows[0]?.migration_id),
  'every request is answered pending with the one migration\'s id');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-SOURCE-BOUND: the admitted migration is bound to the catalog version
// it was planned from. M1's admission plans from the catalog (source S0, no
// stamp) and is held at its claim; meanwhile M0 is admitted and completes
// (the catalog becomes S1, stamped M0; the lane is free again). M1's claim is
// then released. M1 must not reach any physical step: it is refused (or
// settled FAILED from PENDING) and the table holds only M0's change.
// HEAD: M1 is admitted on the stale source, its ALTER applies to every
// partition and its cutover is exposed SOURCE_MISMATCH for ever.
// ---------------------------------------------------------------------------

test('W-LANE-SOURCE-BOUND: a migration planned from a catalog version that is ' +
  'no longer the catalog\'s performs no physical step', async (t) => {
  const hold = holdClaimOf(NODE_B);
  const cluster = composeCluster({writeHook: async (nodeId, args, executeWrite) => {
    await hold.hook(nodeId, args);
    return engineShaped(executeWrite, args);
  }});
  noBackoff(cluster);
  hold.arrived = gate();
  hold.release = gate();
  hold.armed = true;
  const m1Admission = outcomeOf(admit(cluster.b, 'ALTER TABLE users ADD COLUMN y TEXT'));
  await Promise.race([hold.arrived.opened, m1Admission]);
  const m0 = await outcomeOf(admit(cluster.a, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.ok(admitted(m0), 'schedule: M0 admitted');
  const m0Done = await cluster.a.coordinator.advanceMigration(m0.answer?.migrationId);
  t.equal(m0Done.status, MIGRATION_STATUS.COMPLETED, 'schedule: M0 completed');
  hold.release.open();
  const m1 = await m1Admission;
  t.comment(`MEASURED M1 admission: ${JSON.stringify(describe(m1))}`);
  await cluster.a.coordinator.recoverMigrations();
  await cluster.b.coordinator.recoverMigrations();
  const state = durableState(cluster);
  t.comment(`MEASURED end: ${JSON.stringify({...state, migrations: migrationRows(cluster)
    .map((row) => [row.status, row.error_message])})}`);
  t.notOk(cluster.user.executed.some((entry) => /ADD COLUMN y\b/u.test(entry.sql)),
    'no ALTER of the migration planned from the superseded catalog version');
  t.same(activeRows(cluster), [], 'no migration is left active');
  t.same(state.physical, [state.catalog, state.catalog], 'partitions equal the catalog');
  t.same(state.catalog, ['id', 'name', 'x'], 'the catalog holds M0\'s change');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-SPEC-AGAINST-SOURCE: an ALTER that cannot take effect on the bound
// source (ADD of a column the source already has) is refused at admission,
// typed, with no row and no lane; it never becomes a migration that holds
// the lane for ever.
// HEAD: admitted; its ALTER fails on every partition after DUAL_WRITE, so it
// stays active (forward-only) and blocks the table.
// ---------------------------------------------------------------------------

test('W-LANE-SPEC-AGAINST-SOURCE: an ALTER impossible on the bound source is ' +
  'refused before the claim', async (t) => {
  const cluster = composeCluster({writeHook: (nodeId, args, executeWrite) =>
    engineShaped(executeWrite, args)});
  noBackoff(cluster);
  const outcome = await outcomeOf(admit(cluster.a, 'ALTER TABLE users ADD COLUMN name TEXT'));
  t.comment(`MEASURED admission: ${JSON.stringify(describe(outcome))}`);
  if (admitted(outcome)) await cluster.a.coordinator.advanceMigration(outcome.answer.migrationId);
  t.comment(`MEASURED rows: ${JSON.stringify(migrationRows(cluster)
    .map((row) => [row.status, row.error_message]))}`);
  t.ok(outcome.thrown && typeof outcome.thrown.code === 'string' &&
    outcome.thrown.code !== MIGRATION_ERROR_CODE.STORAGE_UNAVAILABLE,
  'refused with a typed code');
  t.same(activeRows(cluster), [], 'no active migration holds the table');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-DISTINCT-TABLES (control; green at HEAD, must stay green): two
// concurrent admissions of different tables are both admitted and both
// complete; one table's lane never blocks another's.
// ---------------------------------------------------------------------------

test('W-LANE-DISTINCT-TABLES: migrations of different tables do not block ' +
  'each other', async (t) => {
  const hold = holdClaimOf(NODE_B);
  const cluster = composeCluster({writeHook: async (nodeId, args, executeWrite) => {
    await hold.hook(nodeId, args);
    return engineShaped(executeWrite, args);
  }});
  noBackoff(cluster);
  cluster.plane.replicate(TABLES_PARTITION, 'INSERT INTO tables (table_id, table_name, ' +
    'schema_definition, partition_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ['orders', 'orders', JSON.stringify({tableName: 'orders', columns: [
    {name: 'id', type: 'INTEGER', primaryKey: true}]}), 'id', 1, 1]);
  const outcomes = await interleavedAdmissions(cluster, hold,
    'ALTER TABLE users ADD COLUMN x TEXT', 'ALTER TABLE orders ADD COLUMN y TEXT');
  t.ok(admitted(outcomes.a) && admitted(outcomes.b),
    `both admitted: ${JSON.stringify([describe(outcomes.a), describe(outcomes.b)])}`);
  await cluster.a.coordinator.recoverMigrations();
  t.same(migrationRows(cluster).map((row) => row.status),
    [MIGRATION_STATUS.COMPLETED, MIGRATION_STATUS.COMPLETED], 'both complete');
  t.same(JSON.parse(catalogBytes(cluster, 'orders')).columns.map((column) => column.name),
    ['id', 'y'], 'the other table\'s change is in its catalog');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-ONE-PARTITION (control; green at HEAD): the lane's uniqueness is
// decided by one Raft group's state machine. schema_migrations has exactly
// one partition and it is classified a system-table partition, which
// automatic split and merge evaluation never selects.
// ---------------------------------------------------------------------------

test('W-LANE-ONE-PARTITION: schema_migrations is one system partition', (t) => {
  t.equal(MIGRATIONS_PARTITION, 'schema_migrations-p1', 'one initial partition');
  t.equal(classifySystemPartition({partitionId: MIGRATIONS_PARTITION}).systemTable, true,
    'classified a system-table partition (never split or merged by evaluation)');
  t.end();
});

// The unique lane is global only while schema_migrations is one partition.
// The production split/merge evaluation owner, offered schema_migrations-p1
// far over every threshold beside a user partition, never selects or
// executes it (its only route to ManagedSplitWorkflow.execute).
test('W-LANE-NO-SPLIT: the split/merge owner never splits schema_migrations-p1', async (t) => {
  const executed = [];
  const partitions = [MIGRATIONS_PARTITION, 'users-p1'].map((partitionId) => ({
    partition_id: partitionId, partition_key_end: null, partition_key_start: null,
    size_bytes: Number.MAX_SAFE_INTEGER, table_id: partitionId.replace(/-p1$/u, '')}));
  const manager = new PartitionSplitMergeManager({
    executeSplitCandidate: async (partitionId) => {
      executed.push(partitionId);
      return {partitionId, success: true};
    },
    getPartitionMetrics: async (_partitionId, partition) => ({sizeBytes: partition.size_bytes}),
    listPartitions: async () => partitions,
    tablePolicyService: {getPolicyForPartition: async () =>
      ({minReplicaCount: 3, splitStorageThreshold: 1, targetReplicaCount: 3})},
  });
  const results = await manager.evaluateAllPartitions();
  manager.shutdown();
  t.comment(`MEASURED candidates ${JSON.stringify(results.splitCandidates)}, ` +
    `executed ${JSON.stringify(executed)}`);
  t.same(executed, ['users-p1'], 'only the user partition is split');
  t.notOk(results.splitCandidates.includes(MIGRATIONS_PARTITION),
    'schema_migrations-p1 is never a split candidate');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-SCHEMA: the declared schema_migrations carries the lane (a nullable
// column under a UNIQUE index), and a node whose existing schema_migrations
// table lacks it is refused at partition startup with a typed refusal naming
// the table; no ALTER, no tolerance. A table of the declared shape opens.
// HEAD: no lane is declared; the pre-lane table opens silently.
// ---------------------------------------------------------------------------

function openSchemaMigrations(db) {
  return outcomeOf(Promise.resolve().then(() => createPartitionServiceTable({
    bootstrapMembership: null,
    db,
    logger: SILENT_LOGGER,
    partitionId: MIGRATIONS_PARTITION,
    schema: SCHEMA_MIGRATIONS_SCHEMA,
    tableName: SCHEMA_MIGRATIONS_SCHEMA.tableName,
  })));
}

test('W-LANE-SCHEMA: the lane is declared, and an existing table without it ' +
  'is refused typed at startup', async (t) => {
  t.ok(LANE_COLUMN, 'schema_migrations declares a nullable lane column under a UNIQUE index');
  const preLane = new Database(':memory:');
  for (const sql of PRE_LANE_SCHEMA_MIGRATIONS_DDL) preLane.exec(sql);
  const opened = await openSchemaMigrations(preLane);
  const laneName = LANE_COLUMN || 'lane';
  t.comment(`MEASURED pre-lane open: ${JSON.stringify(opened.thrown ?
    {code: opened.thrown.code ?? null, message: opened.thrown.message} : 'opened')}`);
  t.ok(opened.thrown && typeof opened.thrown.code === 'string' &&
    !/^SQLITE_/u.test(opened.thrown.code) &&
    opened.thrown.message.includes('schema_migrations') &&
    opened.thrown.message.includes(laneName),
  'refused with a typed code naming schema_migrations and the missing lane');
  const columns = preLane.prepare('PRAGMA table_info(schema_migrations)').all()
    .map((column) => column.name);
  t.equal(columns.length, 12, 'the existing table was not altered');
  const fresh = new Database(':memory:');
  const freshOpen = await openSchemaMigrations(fresh);
  t.equal(freshOpen.thrown, null, 'a table of the declared shape opens');
  t.end();
});

// ---------------------------------------------------------------------------
// W-LANE-TOPOLOGY (owner set 4: split and merge cannot invalidate the
// migration's prepared partition set). One REAL `tables`/`partitions` store
// (workflow-record-sqlite-world.js: every record write is the production CDC
// service's compare-and-swap, evaluated by SQLite at apply); a REAL
// ManagedSplitWorkflow (its production admission, registration and claim)
// and a REAL MigrationCoordinator/MigrationPipeline whose control-plane
// statements run on the same store and whose record writes go through the
// production control-plane gateway over its own CDC service. SUBSTITUTED: the
// user partitions (an ALTER is recorded and answered success) and the
// split's provisioning (it stalls after registration, so the split stays in
// flight).
// HEAD: nothing in src/migration touches the table's transition record, so a
// split registers over an admitted migration and a migration is admitted and
// alters partitions while a split is in flight.
// ---------------------------------------------------------------------------

const SPLIT_SOURCE = 'users-p1';
const TABLE_RECORD_READ = /^\s*SELECT \* FROM tables WHERE table_id = \?/u;

// A migration node over the record store (see the section comment).
// hooks.before(sql, params) may answer instead of applying (an entry still in
// flight, a lost read); hooks.after(sql, params, answer) runs after the apply
// and may replace the answer (a lost answer).
function migrationOnRecordStore(store, hooks = {}) {
  for (const schema of [SCHEMA_MIGRATIONS_SCHEMA, SCHEMA_MIGRATION_PARTITIONS_SCHEMA]) {
    store.db.exec(renderTableDefinitionSql(schema.tableName, schema));
    for (const sql of generateCreateIndexSQL(schema)) store.db.exec(sql);
  }
  const executed = [];
  const run = (sql, params = []) => {
    const statement = store.db.prepare(sql);
    return statement.reader ? {rows: statement.all(...params), success: true} :
      {affectedRows: statement.run(...params).changes, rows: [], success: true};
  };
  const cdc = store.cdcFor('migration');
  const gateway = createControlPlaneRuntimeBundle({getCdcIntegrationService: () => cdc,
    getMessageRouter: () => null, nodeId: 'migration'}).controlPlaneSystemTableGateway;
  const sqlCore = {
    async executeQuery(sql, params = []) {
      const instead = await hooks.before?.(sql, params);
      if (instead) return instead;
      const answer = run(sql, params);
      return (await hooks.after?.(sql, params, answer)) ?? answer;
    },
    getControlPlaneSystemTableGateway: () => gateway,
    queryExecutor: {async executeOnPartition(partitionId, sql) {
      if (ALTER.test(sql)) executed.push({partitionId, sql});
      return {rows: [], success: true};
    }},
  };
  attachOwnStateReads(sqlCore);
  const coordinator = new MigrationCoordinator({logger: SILENT_LOGGER, sqlCore,
    systemTableCache: {}});
  // (Absent at HEAD 2ca21c0c5, where these witnesses are measured red.)
  if (coordinator.migrationRecordOwner) {
    coordinator.migrationRecordOwner().readAuthoritativeWorkflowRecord =
      async () => store.tablesRow();
  }
  return {coordinator, executed,
    pipeline: new MigrationPipeline({logger: SILENT_LOGGER, migrationCoordinator: coordinator}),
    rows: () => store.db.prepare(`SELECT migration_id, status, ${LANE_COLUMN || 'NULL'} ` +
      'AS lane FROM schema_migrations ORDER BY rowid').all(),
    partitionRows: () => store.db.prepare('SELECT migration_id, partition_id, status ' +
      'FROM schema_migration_partitions ORDER BY rowid').all()};
}

// One split owner over the record store: its own CDC service and view.
function splitOnRecordStore(store, view, name) {
  const log = recordingLogger();
  const built = buildWorkflow({
    cdcIntegrationService: store.cdcFor(name),
    getPartitionInfo: (partitionId) => store.partitionRow(partitionId),
    getTableInfo: () => view.row(),
    groupRetirementScheduler: {clearTimeout() {}, setTimeout: () => null},
    listTableInfos: () => view.list(),
    logger: log.logger,
    now: () => 1000,
    parsePartitionTransition,
    waitForTablePartitionMetadata: () => NEVER,
  });
  built.workflow.workflowOwnerId = `owner-${name}`;
  readAuthoritativelyFrom(built.workflow, store);
  return built.workflow;
}

// The split started (its registration landed or was refused) without
// waiting for its stalled provisioning.
async function startSplit(split) {
  const outcome = {thrown: null};
  split.execute(SPLIT_SOURCE).catch((error) => {
    outcome.thrown = error;
  });
  await turns(300);
  return outcome;
}

const recordOf = (store) => {
  const row = store.tablesRow();
  return {generation: row.partition_transition_generation ?? 0,
    metadata: row.partition_transition_metadata, state: row.partition_transition_state};
};
const splitHolds = (store) => Boolean(store.tablesRow().partition_transition_state) &&
  store.tablesRow().partition_transition_state !== 'schema_migration';

test('W-LANE-TOPOLOGY-1: while a migration holds the table, a split of it is ' +
  'refused and the partition set does not change until COMPLETED', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const node = migrationOnRecordStore(store);
  const admission = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.ok(admitted(admission), `schedule: migration admitted: ${JSON.stringify(describe(admission))}`);
  const held = recordOf(store);
  const partitions = store.partitionIds();
  const split = splitOnRecordStore(store, openView(store), 'A');
  const splitStart = await startSplit(split);
  t.comment(`MEASURED split while held: ${splitStart.thrown?.message ?? 'no refusal'}; ` +
    `record ${JSON.stringify(recordOf(store))}`);
  t.notOk(splitHolds(store), 'the split did not register over the migration');
  t.equal(store.tablesWritesBy('A').filter((write) => write.changes > 0).length, 0,
    'no write of the split landed');
  t.same(recordOf(store), held, 'the record is exactly the migration\'s');
  const done = await node.coordinator.advanceMigration(admission.answer?.migrationId);
  t.equal(done.status, MIGRATION_STATUS.COMPLETED, 'the migration completes');
  t.same(store.partitionIds(), partitions, 'no partition-set change until COMPLETED');
  t.same(node.executed.map((entry) => entry.partitionId), [SPLIT_SOURCE],
    'the ALTER reached the one committed partition');
  t.equal(store.tablesRow().partition_transition_state, null,
    'the record is released after COMPLETED');
  await startSplit(splitOnRecordStore(store, openView(store), 'B'));
  t.ok(splitHolds(store), 'after the release a split registers');
  t.end();
});

test('W-LANE-TOPOLOGY-2: a migration admitted while a split is in flight is ' +
  'FAILED from PENDING, typed, with no ALTER and the lane free', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const node = migrationOnRecordStore(store);
  await startSplit(splitOnRecordStore(store, openView(store), 'A'));
  t.ok(splitHolds(store), 'schedule: the split is registered and in flight');
  const splitRecord = recordOf(store);
  const admission = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.comment(`MEASURED admission: ${JSON.stringify(describe(admission))}`);
  await node.coordinator.recoverMigrations();
  t.ok(admission.thrown && admission.thrown.code === 'MIGRATION_TOPOLOGY_IN_FLIGHT' &&
    admission.thrown.code === MIGRATION_ERROR_CODE.TOPOLOGY_IN_FLIGHT,
  'refused with the typed topology code');
  t.same(node.rows().map((row) => [row.status, row.lane]),
    [[MIGRATION_STATUS.FAILED, null]], 'FAILED from PENDING, lane released');
  t.same(node.executed, [], 'no ALTER was executed');
  t.same(recordOf(store), splitRecord, 'the split\'s record is untouched');
  t.end();
});

// Exactly one of the two proceeds: the split holds the record, or the
// migration's ALTER ran; never both, never neither.
function oneProceeded(t, store, node, label) {
  const splitProceeded = splitHolds(store);
  const migrationProceeded = node.executed.length > 0;
  t.comment(`MEASURED ${label}: split ${splitProceeded}, migration ${migrationProceeded}, ` +
    `migrations ${JSON.stringify(node.rows())}`);
  t.ok(splitProceeded !== migrationProceeded, `${label}: exactly one proceeds`);
}

test('W-LANE-TOPOLOGY-3: a split and a migration starting from one empty ' +
  'record, interleaved at the record compare-and-set: exactly one proceeds', async (t) => {
  // (a) the split read the empty record first; the migration occupies it.
  const storeA = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const nodeA = migrationOnRecordStore(storeA);
  const staleView = openView(storeA);
  staleView.freeze(storeA.tablesRow());
  const admissionA = await outcomeOf(admit(nodeA, 'ALTER TABLE users ADD COLUMN x TEXT'));
  await startSplit(splitOnRecordStore(storeA, staleView, 'A'));
  await nodeA.coordinator.recoverMigrations();
  t.ok(admitted(admissionA), 'schedule (a): the migration admitted');
  oneProceeded(t, storeA, nodeA, 'split read first');
  t.equal(nodeA.rows()[0]?.status, MIGRATION_STATUS.COMPLETED,
    '(a) the migration completed');

  // (b) the migration read the record (its compare-and-set base) first; the
  // split registers before the migration's compare-and-set.
  const storeB = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const interleave = {armed: true, fired: false};
  const splitB = splitOnRecordStore(storeB, openView(storeB), 'B');
  const nodeB = migrationOnRecordStore(storeB, {after: async (sql) => {
    if (interleave.armed && TABLE_RECORD_READ.test(sql)) {
      interleave.armed = false;
      interleave.fired = true;
      await startSplit(splitB);
    }
  }});
  const admissionB = await outcomeOf(admit(nodeB, 'ALTER TABLE users ADD COLUMN x TEXT'));
  if (!interleave.fired) await startSplit(splitB);
  await nodeB.coordinator.recoverMigrations();
  t.comment(`MEASURED (b) admission: ${JSON.stringify(describe(admissionB))}`);
  oneProceeded(t, storeB, nodeB, 'migration read first');
  t.end();
});

// ---------------------------------------------------------------------------
// Verification 1 (A11v1) witnesses, on the record-store composition above.
// LOST-CLAIM-IN-FLIGHT and LOST-CLAIM-BEHIND-HOLDER: a claim whose answer is
// lost while its entry is still in flight (it commits after the admission's
// one read) may still take the lane, and recovery then runs its ALTER; such
// an admission is never answered "not admitted" (UNCONFIRMED) or the final
// conflict. The others pin properties the sealed witnesses above did not
// reach (the implementer's surviving mutants O4, O5, O7, O13, O17, O18).
// ---------------------------------------------------------------------------

const HOLDER_READ = /FROM schema_migrations WHERE migration_id = \? OR/u;
const CERTIFY = /^UPDATE tables SET updated_at = updated_at/u;
const IN_FLIGHT = Object.freeze({success: false, error: 'proposal timed out', rows: []});
const recordHolder = (store) => JSON.parse(
  store.tablesRow().partition_transition_metadata || '{}').workflowId ?? null;

// A node whose claims are held in flight while `control.holdClaims` is set:
// each is answered as timed out and kept, to be applied later.
function holdingClaims(store, control, inFlight) {
  return migrationOnRecordStore(store, {before: (sql, params) => {
    if (control.holdClaims && MIGRATION_INSERT.test(sql)) {
      inFlight.push({sql, params});
      return IN_FLIGHT;
    }
    return null;
  }});
}

test('W-LANE-LOST-CLAIM-IN-FLIGHT: a claim that may still commit is never ' +
  'answered not admitted', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const inFlight = [];
  const control = {holdClaims: true};
  const node = holdingClaims(store, control, inFlight);
  const outcome = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.comment(`MEASURED admission: ${JSON.stringify(describe(outcome))}`);
  control.holdClaims = false;
  for (const entry of inFlight) store.db.prepare(entry.sql).run(...entry.params);
  const claimedId = inFlight[0]?.params[0];
  const lane = store.tablesRow().table_id;
  t.ok(node.rows().some((row) => row.migration_id === claimedId && row.lane === lane),
    'schedule: the admission\'s own claim committed late and holds the lane');
  t.notOk(outcome.thrown?.code === MIGRATION_ERROR_CODE.ADMISSION_UNCONFIRMED,
    'not answered "not admitted" (ADMISSION_UNCONFIRMED) while its claim may commit');
  t.ok(admitted(outcome) || (outcome.thrown?.code ===
      MIGRATION_ERROR_CODE.ADMISSION_OUTCOME_UNKNOWN && outcome.thrown.migrationId === claimedId),
  'answered pending, or the typed unknown naming its migration id');
  await node.coordinator.recoverMigrations();
  t.comment(`MEASURED consequence: ${JSON.stringify(node.rows())}; ` +
    `ALTERs ${JSON.stringify(node.executed.map((entry) => entry.sql))}`);
  t.end();
});

test('W-LANE-LOST-CLAIM-BEHIND-HOLDER: an uncertified claim is never answered the ' +
  'final conflict', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const inFlight = [];
  const control = {holdClaims: false};
  const node = holdingClaims(store, control, inFlight);
  const m = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  control.holdClaims = true;
  const r = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN y TEXT'));
  control.holdClaims = false;
  t.comment(`MEASURED R: ${JSON.stringify(describe(r))}`);
  await node.coordinator.transitionMigrationStage(m.answer?.migrationId,
    MIGRATION_STATUS.FAILED, 'migration_failed',
    {decidedFromStatus: MIGRATION_STATUS.PENDING, errorMessage: 'cancelled'});
  for (const entry of inFlight) store.db.prepare(entry.sql).run(...entry.params);
  await node.coordinator.recoverMigrations();
  t.comment(`MEASURED consequence: rows ${JSON.stringify(node.rows())}; ALTERs ` +
    `${JSON.stringify(node.executed.map((entry) => entry.sql))}`);
  const rRan = node.executed.some((entry) => /ADD COLUMN y /u.test(entry.sql));
  t.notOk(rRan && r.thrown?.code === MIGRATION_ERROR_CODE.ACTIVE_CONFLICT,
    'R was not answered the final conflict while its DDL later ran');
  t.end();
});

// O4: R (ADD y) is planned from S0 and held at its claim; M0 (ADD x) is
// admitted and completes (S1); M1 (ADD y) is planned from S1 and holds the
// lane; R's claim then applies: the same change on another source is not
// the same request.
test('W-LANE-SAME-CHANGE-OTHER-SOURCE: the same change planned from another ' +
  'source is a conflict, not the same request', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const hold = {armed: true, arrived: gate(), release: gate()};
  const node = migrationOnRecordStore(store, {before: async (sql) => {
    if (hold.armed && MIGRATION_INSERT.test(sql)) {
      hold.armed = false;
      hold.arrived.open();
      await hold.release.opened;
    }
    return null;
  }});
  const r = outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN y TEXT'));
  await hold.arrived.opened;
  const m0 = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  const m0Done = await node.coordinator.advanceMigration(m0.answer?.migrationId);
  t.equal(m0Done.status, MIGRATION_STATUS.COMPLETED, 'schedule: M0 completed');
  const m1 = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN y TEXT'));
  t.ok(admitted(m1), 'schedule: M1 (same change, current source) holds the lane');
  hold.release.open();
  const rOutcome = await r;
  t.comment(`MEASURED R: ${JSON.stringify(describe(rOutcome))}`);
  t.notOk(admitted(rOutcome) && rOutcome.answer.migrationId === m1.answer?.migrationId,
    'R is not answered as M1 (its source differs)');
  t.equal(rOutcome.thrown?.code, MIGRATION_ERROR_CODE.ACTIVE_CONFLICT,
    'R is refused typed, naming the holder');
  t.end();
});

// O5: the claim applies and its answer is lost; the holder read is
// unanswered: the typed unknown naming the (committed) migration id.
test('W-LANE-HOLDER-READ-UNANSWERED: an unanswered holder read is the typed ' +
  'unknown naming the migration', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const control = {loseClaim: true};
  const node = migrationOnRecordStore(store, {
    before: (sql) => (HOLDER_READ.test(sql) ? REFUSED : null),
    after: (sql) => {
      if (control.loseClaim && MIGRATION_INSERT.test(sql)) {
        control.loseClaim = false;
        return LOST;
      }
      return null;
    },
  });
  const outcome = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.comment(`MEASURED: ${JSON.stringify(describe(outcome))}; rows ${JSON.stringify(node.rows())}`);
  t.equal(outcome.thrown?.code, MIGRATION_ERROR_CODE.ADMISSION_OUTCOME_UNKNOWN, 'typed unknown');
  t.equal(outcome.thrown?.migrationId, node.rows()[0]?.migration_id,
    'naming the committed migration id');
  t.end();
});

// O7: R's claim is ignored at apply (M holds the lane) and M is released
// (FAILED from PENDING) before R's holder read: the lane observed free is
// claimed again under R's id and R is admitted.
test('W-LANE-RECLAIM-AFTER-RELEASE: a lane observed released between the claim ' +
  'and the holder read is claimed again', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const control = {armed: false, node: null, mId: null};
  const node = migrationOnRecordStore(store, {after: async (sql, params, answer) => {
    if (control.armed && MIGRATION_INSERT.test(sql) && answer.affectedRows === 0) {
      control.armed = false;
      await control.node.coordinator.transitionMigrationStage(control.mId,
        MIGRATION_STATUS.FAILED, 'migration_failed',
        {decidedFromStatus: MIGRATION_STATUS.PENDING, errorMessage: 'cancelled'});
    }
    return null;
  }});
  control.node = node;
  const m = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  control.mId = m.answer?.migrationId;
  control.armed = true;
  const r = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN y TEXT'));
  t.comment(`MEASURED R: ${JSON.stringify(describe(r))}; rows ${JSON.stringify(node.rows())}`);
  t.ok(admitted(r), 'R admitted');
  const lane = store.tablesRow().table_id;
  t.equal(node.rows().find((row) => row.lane === lane)?.migration_id,
    r.answer?.migrationId, 'R holds the lane');
  t.end();
});

// O13 and O17: every certification answer is lost (the bind is unknown): no
// physical step runs, the migration stays PENDING, and no partition row is
// recorded for an unbound migration.
test('W-LANE-UNKNOWN-BIND: an unknown bind never reaches the ALTER', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const node = migrationOnRecordStore(store, {after: (sql) => (CERTIFY.test(sql) ? LOST : null)});
  const outcome = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.ok(admitted(outcome), `schedule: admitted pending: ${JSON.stringify(describe(outcome))}`);
  const advanced = await node.coordinator.advanceMigration(outcome.answer?.migrationId);
  t.comment(`MEASURED: ${JSON.stringify(advanced)}; rows ${JSON.stringify(node.rows())}`);
  t.same(node.executed, [], 'no ALTER ran');
  t.equal(advanced.status, MIGRATION_STATUS.PENDING, 'still PENDING');
  t.same(node.partitionRows(), [], 'no partition rows recorded');
  t.end();
});

// O18: a terminal migration's record release fails (its record read is
// unanswered at release): the record stays occupied; the next recovery
// releases it, and a split then registers.
test('W-LANE-DEFERRED-RELEASE: recovery releases a terminal migration\'s ' +
  'leftover occupancy', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const control = {failRelease: true};
  const node = migrationOnRecordStore(store, {before: (sql) => {
    const completed = store.db.prepare('SELECT 1 FROM schema_migrations WHERE status = ?')
      .get(MIGRATION_STATUS.COMPLETED);
    if (control.failRelease && completed && TABLE_RECORD_READ.test(sql)) {
      control.failRelease = false;
      return REFUSED;
    }
    return null;
  }});
  const m = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  const done = await node.coordinator.advanceMigration(m.answer?.migrationId);
  t.equal(done.status, MIGRATION_STATUS.COMPLETED, 'schedule: COMPLETED');
  t.equal(recordHolder(store), m.answer?.migrationId,
    'schedule: the release was deferred (the record still names the migration)');
  await node.coordinator.recoverMigrations();
  t.equal(store.tablesRow().partition_transition_state, null,
    'recovery released the leftover occupancy');
  await startSplit(splitOnRecordStore(store, openView(store), 'B'));
  t.ok(splitHolds(store), 'a split then registers');
  t.end();
});

// Receipt w-lane-applied-claim-no-count-unknown (Quest
// migration-refused-step-settlement, constraint lane-witness): the claim
// INSERT is executed by the production QueryExecutor.prototype.executeInsert
// (its routing substituted), whose partition answer is applied and carries no
// `changes`. The engine projects no count, so the claim is not certified: the
// typed unknown, never the final conflict nor a free lane.
test('W-LANE-APPLIED-CLAIM-NO-COUNT-UNKNOWN: a claim answered applied with no ' +
  'count is the typed unknown, never ACTIVE_CONFLICT or LANE_FREE', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const control = {countless: false};
  const claims = [];
  const executor = Object.assign(Object.create(QueryExecutor.prototype), {
    logger: SILENT_LOGGER,
    executeOnPartition: async (partitionId, sql, params) => {
      claims.push({partitionId, sql, params});
      return {success: true, rows: []};
    },
  });
  const node = migrationOnRecordStore(store, {before: (sql, params) =>
    (control.countless && MIGRATION_INSERT.test(sql) ?
      executor.executeInsert(new SQLParser(sql).parse(), MIGRATIONS_PARTITION, params) :
      null)});
  const m = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.ok(admitted(m), `schedule: M holds the lane: ${JSON.stringify(describe(m))}`);
  control.countless = true;
  const r = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN y TEXT'));
  control.countless = false;
  t.comment(`MEASURED R: ${JSON.stringify(describe(r))}; claims through executeInsert ` +
    `${claims.length}`);
  t.ok(claims.length > 0, 'schedule: R\'s claim went through executeInsert');
  t.equal(r.thrown?.code, MIGRATION_ERROR_CODE.ADMISSION_OUTCOME_UNKNOWN,
    'R is the typed unknown');
  t.notOk(r.thrown?.code === MIGRATION_ERROR_CODE.ACTIVE_CONFLICT, 'not the final conflict');
  t.notOk(admitted(r), 'not admitted on a lane read as free');
  t.same(node.rows().filter((row) => row.lane !== null).map((row) => row.migration_id),
    [m.answer?.migrationId], 'M alone holds the lane');
  t.end();
});

// Receipt w-settle-topology-unblocked (Quest migration-refused-step-settlement):
// the one partition's apply refused the migration's ALTER (its answer is the
// committed refusal under the step key, in the shape measured on a real
// 3-replica partition); the settlement releases the lane and the record, and
// a split of the table then registers.
test('W-SETTLE-TOPOLOGY-UNBLOCKED: after a refused migration settles FAILED a ' +
  'split of its table registers', async (t) => {
  const store = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  const node = migrationOnRecordStore(store);
  node.coordinator.sqlCore.queryExecutor.executeOnPartition = async (_partitionId, _sql,
    _params, _forRead, _leader, _group, options = {}) => ({success: false,
    error: 'Cannot add a NOT NULL column with default value NULL', failureCode: 'SQLITE_ERROR',
    committed: true, outcome: 'statement_failed', entryId: options.entryId, logIndex: 41});
  const admission = await outcomeOf(admit(node, 'ALTER TABLE users ADD COLUMN z TEXT NOT NULL'));
  t.ok(admitted(admission), `schedule: admitted: ${JSON.stringify(describe(admission))}`);
  const settled = await outcomeOf(node.coordinator.advanceMigration(
    admission.answer?.migrationId));
  t.comment(`MEASURED advance: ${JSON.stringify(describe(settled))}; rows ` +
    `${JSON.stringify(node.rows())}; record ${JSON.stringify(recordOf(store))}`);
  t.equal(settled.answer?.status, MIGRATION_STATUS.FAILED, 'the migration settled FAILED');
  t.same(node.rows().map((row) => row.lane), [null], 'the lane is released');
  t.equal(store.tablesRow().partition_transition_state, null, 'the record is released');
  await startSplit(splitOnRecordStore(store, openView(store), 'B'));
  t.ok(splitHolds(store), 'a split then registers');
  t.end();
});

// ---------------------------------------------------------------------------
// Receipt w-engine-direct-split-refused (Quest system-partition-split-refused-
// at-owner; owner direction 2026-12-05 set 7, item 9). The unique lane is
// global only while schema_migrations is one partition, and the split owner
// itself refuses a system-table source: a direct call of the production
// engine method SQLQueryEngine.executeManagedSplit('schema_migrations-p1')
// over the real ManagedSplitWorkflow on the record store (no rebalance
// coordinator) is refused typed and writes nothing, with no lane held and
// while a migration of users holds its lane. At cfc0daf6f the call
// registered split_preparing and added two child partitions (measured).
// ---------------------------------------------------------------------------
import {SQLQueryEnginePartitionRoutingReadiness} from
  '../../src/query/sql-query-engine-partition-routing-readiness.js';
import {QUERY_ERROR_MSG} from '../../src/query/query-constants.js';

const DIRECT_SPLIT_SOURCE = MIGRATIONS_PARTITION;

// The catalog also lists schema_migrations and its one partition.
function addSchemaMigrationsCatalog(store) {
  store.db.prepare('INSERT INTO tables (table_id, table_name, schema_definition, ' +
    'partition_key, partition_count, active_partition_version, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('schema_migrations', 'schema_migrations',
    JSON.stringify(SCHEMA_MIGRATIONS_SCHEMA), 'migration_id', 1, 1, 1, 1);
  const users = store.partitionRow(SPLIT_SOURCE);
  const columns = Object.keys(users);
  const row = {...users, partition_id: DIRECT_SPLIT_SOURCE, table_id: 'schema_migrations',
    table_name: 'schema_migrations'};
  store.db.prepare(`INSERT INTO partitions (${columns.join(', ')}) VALUES ` +
    `(${columns.map(() => '?').join(', ')})`).run(...columns.map((name) => row[name]));
}

const catalogRow = (store, key) => store.db.prepare(
  'SELECT * FROM tables WHERE table_id = ? OR table_name = ?').get(key, key) ?? null;

const schemaMigrationsTopology = (store) => ({
  state: catalogRow(store, 'schema_migrations').partition_transition_state,
  metadata: catalogRow(store, 'schema_migrations').partition_transition_metadata,
  partitions: store.db.prepare('SELECT partition_id FROM partitions WHERE table_id = ? ' +
    'ORDER BY partition_id').all('schema_migrations').map((row) => row.partition_id),
});

// The production engine method holding the real split owner.
async function directSplit(store) {
  const built = buildWorkflow({
    cdcIntegrationService: store.cdcFor('direct'),
    getPartitionInfo: (partitionId) => store.partitionRow(partitionId),
    getTableInfo: (key) => {
      const row = catalogRow(store, key);
      return row ? {partition_key_type: 'TEXT', ...row} : null;
    },
    groupRetirementScheduler: {clearTimeout() {}, setTimeout: () => null},
    listTableInfos: () => store.db.prepare('SELECT * FROM tables').all()
      .map((row) => ({partition_key_type: 'TEXT', ...row})),
    logger: recordingLogger().logger,
    now: () => 1000,
    parsePartitionTransition,
    waitForTablePartitionMetadata: () => NEVER,
  });
  built.workflow.workflowOwnerId = 'owner-direct';
  built.workflow.readAuthoritativeWorkflowRecord = async () =>
    catalogRow(store, 'schema_migrations');
  const engine = Object.create(SQLQueryEnginePartitionRoutingReadiness.prototype);
  engine.managedSplitWorkflow = built.workflow;
  const outcome = {settled: false, thrown: null};
  engine.executeManagedSplit(DIRECT_SPLIT_SOURCE).then(() => {
    outcome.settled = true;
  }, (error) => {
    outcome.settled = true;
    outcome.thrown = error;
  });
  await turns(300);
  return {outcome, writes: store.writes.filter((write) => write.writer === 'direct').length};
}

function assertRefusedUnchanged(t, store, node, split, before, label) {
  t.comment(`MEASURED ${label}: ${JSON.stringify({settled: split.outcome.settled,
    thrown: split.outcome.thrown?.message ?? null, writes: split.writes,
    topology: schemaMigrationsTopology(store), rows: node.rows()})}`);
  t.ok(split.outcome.thrown instanceof Error, `${label}: the direct split is refused`);
  t.equal(split.outcome.thrown?.message, QUERY_ERROR_MSG.TABLE_SPLIT_SYSTEM_PARTITION,
    `${label}: with the typed split refusal`);
  t.equal(split.writes, 0, `${label}: the split owner submitted no write`);
  t.same(schemaMigrationsTopology(store), before.topology,
    `${label}: no transition registered and schema_migrations keeps one partition`);
  t.same(schemaMigrationsTopology(store).partitions, [DIRECT_SPLIT_SOURCE],
    `${label}: the one partition is schema_migrations-p1`);
  t.same(node.rows(), before.rows, `${label}: the migration rows and lanes are unchanged`);
}

test('W-LANE-DIRECT-SPLIT-REFUSED: a direct engine split of schema_migrations-p1 is ' +
  'refused typed at the split owner, with and without a held lane', async (t) => {
  const free = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  addSchemaMigrationsCatalog(free);
  const freeNode = migrationOnRecordStore(free);
  const freeBefore = {topology: schemaMigrationsTopology(free), rows: freeNode.rows()};
  assertRefusedUnchanged(t, free, freeNode, await directSplit(free), freeBefore, 'no lane held');

  const held = openRecordStore({partitions: [{partition_id: SPLIT_SOURCE}]});
  addSchemaMigrationsCatalog(held);
  const heldNode = migrationOnRecordStore(held);
  const holder = await outcomeOf(admit(heldNode, 'ALTER TABLE users ADD COLUMN x TEXT'));
  t.ok(admitted(holder), 'schedule: users migration holds its lane: ' +
    `${JSON.stringify(describe(holder))}`);
  const heldBefore = {topology: schemaMigrationsTopology(held), rows: heldNode.rows()};
  assertRefusedUnchanged(t, held, heldNode, await directSplit(held), heldBefore, 'lane held');
  const second = await outcomeOf(admit(heldNode, 'ALTER TABLE users ADD COLUMN y TEXT'));
  t.equal(second.thrown?.code, MIGRATION_ERROR_CODE.ACTIVE_CONFLICT,
    `the second admission of users is still refused: ${JSON.stringify(describe(second))}`);
  t.end();
});
