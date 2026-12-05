/**
 * Quest migration-physical-step-after-supersession, slice S2: the cutover's
 * one decision is an autocommit compare-and-set of the catalog on the
 * migration's source bytes, exactly as admission read them; the target bytes
 * carry the migration's stamp; COMPLETED is only the record of a decision an
 * advancer observed (an applied count of one, or the stamp on a re-read); a
 * catalog holding neither the source bytes nor the stamp is the typed exposed
 * MIGRATION_CUTOVER_SOURCE_MISMATCH, never FAILED.
 *
 * REAL (the two-advancer composition, migration-two-advancers-harness.js):
 * MigrationPipeline admission over SQLParser ASTs; two MigrationCoordinators;
 * every coordinator read through a real SQLQueryEngine; the production schema
 * of tables; SQLite's own `UPDATE tables ... WHERE table_id = ? AND
 * schema_definition = ?` and its applied count; the user partitions' ALTERs.
 * SUBSTITUTED: the replicated write path (applied in arrival order on both
 * control-plane replicas) and the schedule hooks; the stale-read test uses the
 * in-memory double of migration-coordinator-core-harness.js, whose catalog
 * read the test answers from an older version.
 */

import {test} from '../../src/test-helpers/tap.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_DEFAULT,
  MIGRATION_ERROR_CODE,
  MIGRATION_STATUS,
  MIGRATION_TYPE,
} from '../../src/migration/migration-constants.js';
import {MIGRATION_SQL} from '../../src/migration/migration-coordinator.js';
import {
  MIGRATIONS_PARTITION,
  NODE_A,
  NODE_B,
  admit,
  admittedMigrationId,
  composeCluster,
  durableState,
  gate,
} from './migration-two-advancers-harness.js';
import {
  createAlterSpec,
  createCoordinatorHarness,
} from './migration-coordinator-core-harness.js';

// The cutover's catalog compare-and-set (the bind's certification and the
// transition-record writes also update `tables`, never schema_definition).
const CATALOG_UPDATE = /^\s*UPDATE\s+tables\s+SET\s+schema_definition\b/iu;
const TABLES_PARTITION = INITIAL_PARTITION_IDS.tables;

function catalogBytes(cluster) {
  return cluster.plane.replicaOf(NODE_A, TABLES_PARTITION)
    .prepare('SELECT schema_definition FROM tables WHERE table_id = ?')
    .get('users').schema_definition;
}

function migrationRows(cluster) {
  return cluster.plane.replicaOf(NODE_A, MIGRATIONS_PARTITION)
    .prepare('SELECT migration_id, status, error_message, source_schema FROM ' +
      'schema_migrations ORDER BY created_at, migration_id').all();
}

const stampOf = (bytes) => JSON.parse(bytes)[MIGRATION_CATALOG_STAMP_KEY];

function withoutStamp(bytes) {
  const schema = JSON.parse(bytes);
  delete schema[MIGRATION_CATALOG_STAMP_KEY];
  return JSON.stringify(schema);
}

// The answers a node's catalog compare-and-sets received.
function recordCatalogAnswers(answers) {
  return async (nodeId, args, executeWrite) => {
    const answer = await executeWrite(...args);
    if (CATALOG_UPDATE.test(args[0])) answers.push({nodeId, affectedRows: answer.affectedRows});
    return answer;
  };
}

// The admitted migration is the one PENDING row (every earlier one is terminal).
async function admitAndComplete(cluster, sql) {
  await admit(cluster.a, sql);
  const {migration_id: migrationId} = migrationRows(cluster)
    .find((row) => row.status === MIGRATION_STATUS.PENDING);
  const answer = await cluster.a.coordinator.advanceMigration(migrationId);
  return {answer, migrationId};
}

test('two migrations in sequence through the real admission: the second\'s ' +
  'source bytes are exactly the catalog bytes the first wrote, and its ' +
  'compare-and-set applies', async (t) => {
  const answers = [];
  const cluster = composeCluster({writeHook: recordCatalogAnswers(answers)});
  const first = await admitAndComplete(cluster, 'ALTER TABLE users ADD COLUMN x TEXT');
  t.equal(first.answer.status, MIGRATION_STATUS.COMPLETED, 'the first completes');
  const afterFirst = catalogBytes(cluster);
  t.equal(stampOf(afterFirst), first.migrationId, 'the catalog carries the first stamp');
  const second = await admitAndComplete(cluster, 'ALTER TABLE users ADD COLUMN y TEXT');
  t.equal(second.answer.status, MIGRATION_STATUS.COMPLETED, 'the second completes');
  const secondRow = migrationRows(cluster)
    .find((row) => row.migration_id === second.migrationId);
  t.equal(secondRow.source_schema, afterFirst,
    'the second\'s source is the exact bytes the first wrote');
  t.equal(stampOf(catalogBytes(cluster)), second.migrationId,
    'the catalog carries the second stamp');
  t.same(durableState(cluster).catalog, ['id', 'name', 'x', 'y'], 'both columns');
  t.same(answers, [{nodeId: NODE_A, affectedRows: 1}, {nodeId: NODE_A, affectedRows: 1}],
    'each cutover applied its compare-and-set at the first attempt');
  t.end();
});

test('ABA: a stale advancer\'s cutover of a first migration, released after a ' +
  'second migration restored byte-identical columns, is refused', async (t) => {
  // Node b runs the first migration alone up to its catalog compare-and-set
  // and is held there; node a completes it, then admits and completes a
  // second migration that drops the column again; then b is released.
  const bHeld = gate();
  const release = gate();
  const answers = [];
  const record = recordCatalogAnswers(answers);
  const cluster = composeCluster({
    writeHook: async (nodeId, args, executeWrite) => {
      if (nodeId === NODE_B && CATALOG_UPDATE.test(args[0])) {
        bHeld.open();
        await release.opened;
      }
      return record(nodeId, args, executeWrite);
    },
  });
  const firstId = await admittedMigrationId(cluster);
  const sourceOfFirst = migrationRows(cluster)[0].source_schema;
  const stale = cluster.b.coordinator.advanceMigration(firstId);
  await bHeld.opened;
  const byA = await cluster.a.coordinator.advanceMigration(firstId);
  t.equal(byA.status, MIGRATION_STATUS.COMPLETED, 'node a completes the first');
  const second = await admitAndComplete(cluster, 'ALTER TABLE users DROP COLUMN x');
  t.equal(second.answer.status, MIGRATION_STATUS.COMPLETED, 'the second completes');
  const restored = catalogBytes(cluster);
  t.equal(withoutStamp(restored), sourceOfFirst,
    'schedule: without its stamp the catalog is byte-identical to the first\'s source');
  release.open();
  const staleAnswer = await stale;
  const state = durableState(cluster);
  t.equal(catalogBytes(cluster), restored, 'the stale cutover changed nothing');
  t.same(state.catalog, ['id', 'name'], 'the catalog does not hold the dropped column');
  t.same(state.physical, [['id', 'name'], ['id', 'name']], 'no partition holds it');
  t.same(state.migrations.map((row) => row.status),
    [MIGRATION_STATUS.COMPLETED, MIGRATION_STATUS.COMPLETED], 'both stay COMPLETED');
  t.equal(staleAnswer.status, MIGRATION_STATUS.COMPLETED, 'the stale advancer answers the record');
  t.same(answers.find((answer) => answer.nodeId === NODE_B), {nodeId: NODE_B, affectedRows: 0},
    'the stale compare-and-set applied no row');
  t.end();
});

test('ABA from a stamped source: a stale advancer of a migration whose source ' +
  'carries an earlier migration\'s stamp, released after a later migration ' +
  'restored the same columns, is refused', async (t) => {
  // M0 completes, so M1's source is a stamped catalog. Node b runs M1 up to
  // its compare-and-set and is held there; node a completes M1, then M2
  // drops M1's column again: the columns equal M1's source and only the
  // stamp tells the two versions apart. Then b is released.
  const bHeld = gate();
  const release = gate();
  let holdB = false;
  const answers = [];
  const record = recordCatalogAnswers(answers);
  const cluster = composeCluster({
    writeHook: async (nodeId, args, executeWrite) => {
      if (holdB && nodeId === NODE_B && CATALOG_UPDATE.test(args[0])) {
        holdB = false;
        bHeld.open();
        await release.opened;
      }
      return record(nodeId, args, executeWrite);
    },
  });
  const first = await admitAndComplete(cluster, 'ALTER TABLE users ADD COLUMN w TEXT');
  t.equal(first.answer.status, MIGRATION_STATUS.COMPLETED, 'M0 completes');
  const sourceOfM1 = catalogBytes(cluster);
  t.equal(stampOf(sourceOfM1), first.migrationId, 'schedule: M1\'s source carries M0\'s stamp');
  await admit(cluster.a, 'ALTER TABLE users ADD COLUMN x TEXT');
  const {migration_id: m1} = migrationRows(cluster)
    .find((row) => row.status === MIGRATION_STATUS.PENDING);
  holdB = true;
  const stale = cluster.b.coordinator.advanceMigration(m1);
  await bHeld.opened;
  const byA = await cluster.a.coordinator.advanceMigration(m1);
  t.equal(byA.status, MIGRATION_STATUS.COMPLETED, 'node a completes M1');
  const third = await admitAndComplete(cluster, 'ALTER TABLE users DROP COLUMN x');
  t.equal(third.answer.status, MIGRATION_STATUS.COMPLETED, 'M2 completes');
  const restored = catalogBytes(cluster);
  t.equal(withoutStamp(restored), withoutStamp(sourceOfM1),
    'schedule: without the stamps the catalog is byte-identical to M1\'s source');
  release.open();
  const staleAnswer = await stale;
  t.equal(catalogBytes(cluster), restored, 'the stale cutover changed nothing');
  t.same(durableState(cluster).catalog, ['id', 'name', 'w'],
    'the catalog does not hold the dropped column again');
  t.equal(staleAnswer.status, MIGRATION_STATUS.COMPLETED, 'the stale advancer answers the record');
  t.same(answers.filter((answer) => answer.nodeId === NODE_B), [{nodeId: NODE_B, affectedRows: 0}],
    'the stale compare-and-set applied no row');
  t.end();
});

test('a lost answer to the applied compare-and-set is recovered from the ' +
  'catalog: the stamp is found and COMPLETED is recorded', async (t) => {
  let catalogWrites = 0;
  const cluster = composeCluster({
    writeHook: async (nodeId, args, executeWrite) => {
      const answer = await executeWrite(...args);
      if (!CATALOG_UPDATE.test(args[0])) return answer;
      catalogWrites += 1;
      return {error: 'answer lost', rows: [], success: false};
    },
  });
  const migrationId = await admittedMigrationId(cluster);
  const answer = await cluster.a.coordinator.advanceMigration(migrationId);
  t.equal(answer.status, MIGRATION_STATUS.COMPLETED, 'completed from the observed stamp');
  t.equal(catalogWrites, 1, 'one compare-and-set, no retry');
  t.equal(stampOf(catalogBytes(cluster)), migrationId, 'the catalog carries the stamp');
  t.same(durableState(cluster).catalog, ['id', 'name', 'x'], 'and the column');
  t.end();
});

function captureErrors() {
  const errors = [];
  return {errors, logger: {debug() {}, info() {}, warn() {},
    error: (message, payload) => errors.push({message, payload})}};
}

test('a catalog holding neither the source bytes nor the stamp is the typed ' +
  'MIGRATION_CUTOVER_SOURCE_MISMATCH, exposed and never FAILED; the attempt ' +
  'record is one bounded field, overwritten by every advance', async (t) => {
  const cluster = composeCluster();
  const migrationId = await admittedMigrationId(cluster);
  const moved = JSON.stringify({...JSON.parse(catalogBytes(cluster)), moved: true});
  cluster.plane.replicate(TABLES_PARTITION,
    'UPDATE tables SET schema_definition = ? WHERE table_id = ?', [moved, 'users']);
  const {errors, logger} = captureErrors();
  cluster.a.coordinator.logger = logger;
  const advances = [1, 2, 3];
  for (const advance of advances) {
    const answer = await cluster.a.coordinator.advanceMigration(migrationId);
    t.equal(answer.status, MIGRATION_STATUS.CUTOVER_PENDING,
      `advance ${advance}: not FAILED, not COMPLETED`);
    t.equal(migrationRows(cluster)[0].error_message,
      'MIGRATION_CUTOVER_SOURCE_MISMATCH: Migration cutover source bytes are not in ' +
      `the catalog: ${migrationId}`,
      `advance ${advance}: exactly the typed attempt record, not a history`);
  }
  t.equal(migrationRows(cluster).length, 1, 'no row is added per attempt');
  t.equal(catalogBytes(cluster), moved, 'the catalog is unchanged');
  t.same(errors.map((entry) => entry.payload.code),
    advances.map(() => MIGRATION_ERROR_CODE.CUTOVER_SOURCE_MISMATCH),
    'exposed with its code on every advance');
  t.end();
});

test('a stale catalog read after a lost answer delays the record and never ' +
  'decides wrongly: no COMPLETED until the stamp is read, never FAILED', async (t) => {
  const alterSpec = createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 7);
  const harness = createCoordinatorHarness({lostCatalogAnswers: 1});
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  const migrationId = await harness.coordinator.initiateMigration(harness.tableId, alterSpec);
  const sourceBytes = harness.state.tables[0].schema_definition;
  // A lagging replica answers the catalog read with the source version.
  const {sqlCore} = harness.coordinator;
  const executeQuery = sqlCore.executeQuery.bind(sqlCore);
  let stale = true;
  sqlCore.executeQuery = async (sql, params, options) => (
    stale && sql === MIGRATION_SQL.SELECT_TABLE_BY_ID ?
      {success: true, rows: [{...harness.state.tables[0], schema_definition: sourceBytes}]} :
      executeQuery(sql, params, options));
  await harness.coordinator.advanceMigration(migrationId);
  const row = harness.state.migrations[0];
  t.equal(row.status, MIGRATION_STATUS.CUTOVER_PENDING, 'no COMPLETED, no FAILED while stale');
  t.equal(stampOf(harness.state.tables[0].schema_definition), migrationId,
    'the catalog was decided by the first compare-and-set');
  t.equal(harness.state.catalogUpdateCount, MIGRATION_DEFAULT.MAX_RETRY_COUNT + 1,
    'every retry compared again and applied nothing');
  stale = false;
  await harness.coordinator.advanceMigration(migrationId);
  t.equal(harness.state.migrations[0].status, MIGRATION_STATUS.COMPLETED,
    'the next advance reads the stamp and records COMPLETED');
  t.end();
});
