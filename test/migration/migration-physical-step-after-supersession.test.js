/**
 * Red witnesses (brief A9): no physical migration step after durable
 * supersession. The owner's requirement: "Migration must resolve the actual
 * competing-advancer defect, including the stale transition predicate and any
 * in-memory progression that could authorize a physical step after durable
 * supersession."
 *
 * Each group states a durable schedule and asserts the property, not a
 * mechanism. The schedules are deterministic: every hold is a gate opened by
 * the durable store's own write (writeSchedule.afterWrite reads the leader
 * replica) or by a delivery arriving; there is no sleep used as
 * synchronization (the retry backoff is set to zero, so its setTimeout(0)
 * only yields).
 *
 * REAL and SUBSTITUTED: the two-advancer composition of
 * test/migration/migration-two-advancers-one-migration.test.js, imported from
 * migration-two-advancers-harness.js unmodified in what it decides. Added
 * here: a node's refusal of its own partition delivery or control-plane write
 * (a partition or the control plane unavailable to that node), and the retry
 * backoff delay set to zero.
 */

import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {MIGRATION_STATUS} from '../../src/migration/migration-constants.js';
import {
  ALTER,
  NODE_A,
  NODE_B,
  USER_PARTITIONS,
  admittedMigrationId,
  composeCluster,
  durableMigrationStatus,
  durablePartitionRecords,
  durablePartitionStatuses,
  durableState,
  gate,
} from './migration-two-advancers-harness.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) config.initialize();

const BACKFILL_UPDATE = /^\s*UPDATE\s+"users"/iu;
const BACKFILL_SCAN = /SELECT rowid AS row_id/iu;
const CUTOVER_BEGIN = /^\s*BEGIN\s*$/iu;
const CATALOG_UPDATE = /^\s*UPDATE\s+tables\b/iu;
const MIGRATION_UPDATE = /^\s*UPDATE\s+schema_migrations\b/iu;
const REFUSED = Object.freeze({success: false, error: 'unavailable to this node', rows: []});

// The retry backoff of a coordinator yields instead of waiting.
function withoutBackoff(...nodes) {
  for (const node of nodes) node.coordinator.buildExponentialBackoffDelay = () => 0;
}

async function outcomeOf(promise) {
  try {
    return {answer: await promise, thrown: null};
  } catch (error) {
    return {answer: null, thrown: error};
  }
}

// ---------------------------------------------------------------------------
// W-ALTER: after the migration row is durably FAILED, no advancer performs a
// physical ALTER that was not already committed.
//
// Durable schedule:
//  1. b advances: PENDING -> DUAL_WRITE, reads the partition list
//     [p1 PENDING, p2 PENDING], delivers its ALTER of p1; the delivery is held.
//  2. a advances: reads DUAL_WRITE; every ALTER a delivers is refused (p1 is
//     unavailable to a) and its retry bound is spent. On the HEAD tree a's
//     advance then writes FAILED decided from DUAL_WRITE. No partition holds
//     the column when a's advance ends.
//  3. The end of a's advance opens b's held delivery.
// ---------------------------------------------------------------------------

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// the receipt w-alter-no-step-after-terminal was first measured with FAILED
// decided from DUAL_WRITE. FAILED is no longer reachable after DUAL_WRITE; the
// test keeps the no-ALTER-after-FAILED check and adds the positive end state:
// the migration is recovered forward to COMPLETED.
// supersedes-sealed-properties (owner direction 2026-12-05 set 6, instruction
// 4; Quest migration-refused-step-settlement): Old property (this Quest's
// statement): 'a migration that has entered DUAL_WRITE is never FAILED'. New
// anchor: FAILED from DUAL_WRITE only on the settlement predicate (every
// partition of the committed set answered the committed refusal under its step
// key, in one advance; reason migration_step_refused_settled); any other
// failure after DUAL_WRITE stays a recorded attempt. Here the refusals are
// uncommitted (p1 unavailable), which is not the predicate, so the end state
// stays COMPLETED.
test('W-ALTER: after the migration is durably FAILED no advancer performs an ' +
  'ALTER that was not already committed, and no partition holds a column of a ' +
  'FAILED migration', async (t) => {
  const bAlterArrived = gate();
  const aEnded = gate();
  let executedWhenFailed = null;
  const cluster = composeCluster({
    partitionHook: async (nodeId, args, execute) => {
      const [, sql] = args;
      if (nodeId === NODE_A && ALTER.test(sql)) return REFUSED;
      if (nodeId === NODE_B && ALTER.test(sql)) {
        bAlterArrived.open();
        await aEnded.opened;
      }
      return execute(...args);
    },
  });
  withoutBackoff(cluster.a, cluster.b);
  const migrationId = await admittedMigrationId(cluster);
  cluster.writeSchedule.afterWrite = () => {
    if (executedWhenFailed === null &&
        durableMigrationStatus(cluster) === MIGRATION_STATUS.FAILED) {
      executedWhenFailed = cluster.user.executed.length;
    }
  };
  const loser = outcomeOf(cluster.b.coordinator.advanceMigration(migrationId));
  await bAlterArrived.opened;
  const failer = await outcomeOf(cluster.a.coordinator.advanceMigration(migrationId));
  t.same(cluster.user.executed, [],
    'schedule: no ALTER has executed when a\'s advance ends');
  t.comment(`when a's advance ended: ${JSON.stringify({executedWhenFailed, failer,
    status: durableMigrationStatus(cluster)})}`);
  aEnded.open();
  await loser;
  const state = durableState(cluster);
  const afterFailed = executedWhenFailed === null ? [] :
    cluster.user.executed.slice(executedWhenFailed);
  t.same(afterFailed, [],
    `no ALTER executes after the migration is durably FAILED: ${JSON.stringify(
      {afterFailed, state})}`);
  const altered = state.physical.filter((columns) => columns.includes('x')).length;
  t.notOk(state.migrations[0].status === MIGRATION_STATUS.FAILED && altered > 0,
    `no partition holds the column of a FAILED migration: ${JSON.stringify(state)}`);
  t.equal(state.migrations[0].status, MIGRATION_STATUS.COMPLETED,
    'never FAILED after DUAL_WRITE: the remaining advancer completes the migration');
  t.same(state.catalog, ['id', 'name', 'x'], 'the catalog holds the column');
  t.same(state.physical, [['id', 'name', 'x'], ['id', 'name', 'x']],
    'every partition holds the column');
  t.end();
});

// ---------------------------------------------------------------------------
// W-BACKFILL: one durable schedule:
//  1. b advances an ADD COLUMN with a DEFAULT: dual write on both partitions,
//     DUAL_WRITE_COMPLETE -> BACKFILL; its next step in the backfill stage
//     (on the HEAD tree the scan of p1 that its backfill UPDATE of p1
//     follows; a control-plane write while the migration is BACKFILL if the
//     stage sends nothing to a partition) is held.
//  2. a advances: reads BACKFILL, backfills p1 and p2, BACKFILL_COMPLETE,
//     CUTOVER_PENDING, the cutover, COMPLETED.
//  3. A user writes NULL into the new column of row 1 (the partition write a
//     routed UPDATE ... SET x = NULL becomes once the catalog holds x).
//  4. The user's write opens b's held step.
// ---------------------------------------------------------------------------

async function runBackfillAfterCompletedSchedule() {
  const bBackfillArrived = gate();
  const userWrote = gate();
  const backfillWrites = [];
  let cluster = null;
  const holdB = async () => {
    bBackfillArrived.open();
    await userWrote.opened;
  };
  cluster = composeCluster({
    writeHook: async (nodeId, args, executeWrite) => {
      if (nodeId === NODE_B &&
          durableMigrationStatus(cluster) === MIGRATION_STATUS.BACKFILL) {
        await holdB();
      }
      return executeWrite(...args);
    },
    partitionHook: async (nodeId, args, execute) => {
      const [partitionId, sql, , forRead] = args;
      const isBackfillWrite = !forRead && BACKFILL_UPDATE.test(sql);
      if (nodeId === NODE_B && (isBackfillWrite || BACKFILL_SCAN.test(sql))) {
        await holdB();
      }
      const valuesOf = () => cluster.user.dbs.get(partitionId)
        .prepare('SELECT id, x FROM users ORDER BY id').all();
      const before = isBackfillWrite ? valuesOf() : null;
      const answer = await execute(...args);
      if (isBackfillWrite) {
        backfillWrites.push({after: valuesOf(), before, migrationStatus:
          durableMigrationStatus(cluster), nodeId, partitionId});
      }
      return answer;
    },
  });
  withoutBackoff(cluster.a, cluster.b);
  const migrationId = await admittedMigrationId(cluster,
    'ALTER TABLE users ADD COLUMN x TEXT DEFAULT \'d\'');
  const stale = outcomeOf(cluster.b.coordinator.advanceMigration(migrationId));
  await bBackfillArrived.opened;
  const winner = await outcomeOf(cluster.a.coordinator.advanceMigration(migrationId));
  const completed = {migration: durableMigrationStatus(cluster),
    partitions: durablePartitionStatuses(cluster)};
  const userWrite = await cluster.user.executeOnPartition(USER_PARTITIONS[0],
    'UPDATE users SET x = NULL WHERE id = ?', [1], false, true, false, {});
  userWrote.open();
  const staleOutcome = await stale;
  const rowOne = cluster.user.dbs.get(USER_PARTITIONS[0])
    .prepare('SELECT x FROM users WHERE id = ?').get(1);
  return {backfillWrites, cluster, completed, rowOne, staleOutcome, userWrite, winner};
}

test('W-BACKFILL: once the migration has left the backfill stage no advancer ' +
  'issues a further backfill write, and a NULL a user wrote after COMPLETED ' +
  'stays NULL', async (t) => {
  const run = await runBackfillAfterCompletedSchedule();
  t.equal(run.completed.migration, MIGRATION_STATUS.COMPLETED,
    `precondition: a completed the migration: ${JSON.stringify(run.winner)}`);
  t.equal(run.userWrite.changes, 1, 'precondition: the user wrote NULL into row 1');
  const afterBackfill = run.backfillWrites.filter((write) =>
    write.migrationStatus !== MIGRATION_STATUS.BACKFILL);
  t.same(afterBackfill, [],
    `no backfill write executes outside BACKFILL: ${JSON.stringify(run.backfillWrites)}`);
  t.same(run.rowOne, {x: null},
    `the user's NULL written after COMPLETED is kept: ${JSON.stringify(run.rowOne)}`);
  t.comment('measured backfill writes (column values before and after each ' +
    `delivery): ${JSON.stringify(run.backfillWrites)}`);
  t.end();
});

// ---------------------------------------------------------------------------
// W-PARTITION-ROW (regression): a superseded advancer's write does not move a
// partition's migration record back from the step another advancer recorded.
//
// Durable schedule (ADD COLUMN; through the partition-row writers that remain
// after S2: the dual-write step's record and the failed attempt's record):
//  1. b advances: PENDING -> DUAL_WRITE, reads the partition list
//     [p1 PENDING, p2 PENDING], delivers its ALTER of p1; the delivery is held.
//  2. a advances: reads DUAL_WRITE, alters p1 and p2 and records each step,
//     and completes the migration.
//  3. The end of a's advance answers b's held delivery refused (p1
//     unavailable to b), and every later delivery of b's likewise: b's
//     failed attempt is recorded from its snapshot of p1.
// ---------------------------------------------------------------------------

test('W-PARTITION-ROW (regression): a superseded advancer cannot regress a ' +
  'partition\'s migration record', async (t) => {
  const bAlterArrived = gate();
  const aEnded = gate();
  const cluster = composeCluster({
    partitionHook: async (nodeId, args, execute) => {
      const [, sql] = args;
      if (nodeId === NODE_B && ALTER.test(sql)) {
        bAlterArrived.open();
        await aEnded.opened;
        return REFUSED;
      }
      return execute(...args);
    },
  });
  withoutBackoff(cluster.a, cluster.b);
  const migrationId = await admittedMigrationId(cluster);
  const stale = outcomeOf(cluster.b.coordinator.advanceMigration(migrationId));
  await bAlterArrived.opened;
  const winner = await outcomeOf(cluster.a.coordinator.advanceMigration(migrationId));
  const atCompleted = {migration: durableMigrationStatus(cluster),
    partitions: durablePartitionRecords(cluster)};
  t.equal(atCompleted.migration, MIGRATION_STATUS.COMPLETED,
    `schedule: a completed the migration: ${JSON.stringify({atCompleted, winner})}`);
  aEnded.open();
  const staleOutcome = await stale;
  const final = durablePartitionRecords(cluster);
  t.same(final, atCompleted.partitions,
    `no partition record moves back after the migration is COMPLETED: ${
      JSON.stringify({atCompleted: atCompleted.partitions, final,
        stale: staleOutcome.thrown?.code ?? staleOutcome.answer})}`);
  t.end();
});

// ---------------------------------------------------------------------------
// W-PARTITION-ROW (failed step): a partition's migration status records only
// a step that took effect there.
//
// Durable schedule (one advancer, then recovery; RENAME COLUMN):
//  1. a advances: PENDING -> DUAL_WRITE; its ALTER of p1 is refused on every
//     attempt (p1 unavailable); the retry bound is spent. On the HEAD tree its
//     FAILED write is refused once (the control plane unavailable), so the
//     advance rejects with the typed unrecorded outcome; from S4 the failure
//     is an attempt record. Either way the migration stays DUAL_WRITE.
//  2. p1 and the control plane are available again; b's recovery advances the
//     same migration.
// ---------------------------------------------------------------------------

test('W-PARTITION-ROW (failed step): a migration that completes has applied ' +
  'its ALTER on every partition; a failed step is not recorded as the ' +
  'step\'s progress', async (t) => {
  let p1Available = false;
  let controlPlaneAvailable = false;
  const cluster = composeCluster({
    partitionHook: async (nodeId, args, execute) => {
      const [partitionId, sql] = args;
      if (!p1Available && ALTER.test(sql) && partitionId === USER_PARTITIONS[0]) {
        return REFUSED;
      }
      return execute(...args);
    },
    writeHook: async (nodeId, args, executeWrite) => {
      const [sql, params] = args;
      if (!controlPlaneAvailable && MIGRATION_UPDATE.test(sql) &&
          params[0] === MIGRATION_STATUS.FAILED) {
        controlPlaneAvailable = true;
        return REFUSED;
      }
      return executeWrite(...args);
    },
  });
  withoutBackoff(cluster.a, cluster.b);
  const migrationId = await admittedMigrationId(cluster,
    'ALTER TABLE users RENAME COLUMN name TO full_name');
  const first = await outcomeOf(cluster.a.coordinator.advanceMigration(migrationId));
  const afterFirst = {migration: durableMigrationStatus(cluster),
    partitions: durablePartitionStatuses(cluster), state: durableState(cluster)};
  t.comment(`the first advance answered: ${first.thrown?.code ?? JSON.stringify(first.answer)}`);
  t.equal(afterFirst.migration, MIGRATION_STATUS.DUAL_WRITE,
    `schedule: the migration is left in DUAL_WRITE: ${JSON.stringify(afterFirst)}`);
  t.notOk(afterFirst.state.physical[0].includes('full_name'),
    'schedule: p1 did not apply the ALTER');
  const p1Recorded = afterFirst.partitions[0].status;
  t.equal(p1Recorded, MIGRATION_STATUS.PENDING,
    `p1's status does not record a step that did not take effect: ${
      JSON.stringify(afterFirst.partitions)}`);
  p1Available = true;
  await outcomeOf(cluster.b.coordinator.recoverMigrations());
  const state = durableState(cluster);
  const completed = state.migrations[0].status === MIGRATION_STATUS.COMPLETED;
  t.notOk(completed && !state.physical.every((columns) => columns.includes('full_name')),
    `a COMPLETED migration's ALTER took effect on every partition: ${
      JSON.stringify(state)}`);
  t.end();
});

// ---------------------------------------------------------------------------
// W-CUTOVER: the catalog change and the migration's terminal status are one
// decision: never the new schema in the catalog while the migration is
// FAILED, never COMPLETED while the catalog does not hold it.
//
// Durable schedule (ADD COLUMN; recorded in renewal-1 section D as reachable):
//  1. b advances through dual write and backfill to CUTOVER_PENDING and
//     sends the first statement of its cutover (on the HEAD tree its BEGIN);
//     the delivery is held.
//  2. a advances: reads CUTOVER_PENDING; every catalog write a sends is
//     refused (the control plane unavailable to a) and its retry bound is
//     spent. On the HEAD tree a then writes FAILED decided from
//     CUTOVER_PENDING.
//  3. The end of a's advance opens b's held delivery.
// ---------------------------------------------------------------------------

test('W-CUTOVER: the catalog change and the migration\'s terminal status are ' +
  'one decision', async (t) => {
  const bAtCutover = gate();
  const aEnded = gate();
  const cluster = composeCluster({
    writeHook: async (nodeId, args, executeWrite) => {
      const [sql] = args;
      if (nodeId === NODE_B && (CUTOVER_BEGIN.test(sql) || CATALOG_UPDATE.test(sql))) {
        bAtCutover.open();
        await aEnded.opened;
      }
      if (nodeId === NODE_A && CATALOG_UPDATE.test(sql)) return REFUSED;
      return executeWrite(...args);
    },
  });
  withoutBackoff(cluster.a, cluster.b);
  const migrationId = await admittedMigrationId(cluster);
  const cutter = outcomeOf(cluster.b.coordinator.advanceMigration(migrationId));
  await bAtCutover.opened;
  const failer = await outcomeOf(cluster.a.coordinator.advanceMigration(migrationId));
  const atEnd = durableState(cluster);
  t.same(atEnd.catalog, ['id', 'name'],
    'schedule: the catalog does not hold the column when a\'s advance ends');
  t.comment(`when a's advance ended: ${JSON.stringify({atEnd, failer})}`);
  aEnded.open();
  const cutterOutcome = await cutter;
  const state = durableState(cluster);
  const status = state.migrations[0].status;
  const catalogHoldsTarget = state.catalog.includes('x');
  t.notOk(status === MIGRATION_STATUS.FAILED && catalogHoldsTarget,
    `the catalog does not hold the new schema of a FAILED migration: ${
      JSON.stringify({cutterOutcome, state})}`);
  t.notOk(status === MIGRATION_STATUS.COMPLETED && !catalogHoldsTarget,
    `a COMPLETED migration's schema is in the catalog: ${JSON.stringify(state)}`);
  t.end();
});
