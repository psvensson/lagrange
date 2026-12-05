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

import {test} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {MIGRATION_STATUS} from '../../src/migration/migration-constants.js';
import {
  ALTER,
  NODE_A,
  NODE_B,
  USER_PARTITIONS,
  admit,
  admittedMigrationId,
  advanceOnBothNodes,
  composeCluster,
  durableState,
  gate,
  otherAdvancerMovesBeforeWrite,
  pumpVirtualClock,
  twoArrivalBarrier,
} from './migration-two-advancers-harness.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) config.initialize();

const SLOW_PARTITION_MS = 3000;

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

test('a slow loser that finishes its dual-write loop after the winner moved the ' +
  'migration to BACKFILL does not fail it: its DUAL_WRITE_COMPLETE was decided ' +
  'from DUAL_WRITE, applies no row, and the migration completes as the winner ' +
  'alone would', async (t) => {
  // Node b's first ALTER waits until node a is in its backfill; node a's backfill
  // (its BACKFILL_COMPLETE transition, the backfill stage writing no row) waits
  // until node b has finished its dual-write loop and answered.
  const winnerInBackfill = gate();
  const loserDone = gate();
  const cluster = composeCluster({
    partitionHook: async (nodeId, args, execute) => {
      const [partitionId, sql] = args;
      if (nodeId === NODE_B && ALTER.test(sql) && partitionId === USER_PARTITIONS[0]) {
        await winnerInBackfill.opened;
      }
      return execute(...args);
    },
    writeHook: async (nodeId, args, executeWrite) => {
      const [sql, params] = args;
      if (nodeId === NODE_A && /^\s*UPDATE\s+schema_migrations\b/iu.test(sql) &&
          params[0] === MIGRATION_STATUS.BACKFILL_COMPLETE) {
        winnerInBackfill.open();
        await loserDone.opened;
      }
      return executeWrite(...args);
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
