/**
 * TX1 M1 (quest replicated-transaction-decision-and-apply, receipt
 * immutable-coordinator-decision-before-fanout): on the production
 * seed-hydration SQL engine, a real two-participant transaction persists its
 * decision on the real system-table replicas, and a schema migration's catalog
 * decision is durable with its COMPLETED record after it.
 *
 * supersedes-sealed-properties (Quest migration-physical-step-after-supersession;
 * owner rulings 3 and 4 of OWNER-RULINGS-2026-12-05-set3): this witness used the
 * migration cutover's BEGIN/COMMIT session as its two-participant transaction.
 * Ruling 3 replaced that session by one autocommit compare-and-set of the
 * catalog row, so the cutover is no transaction any more. The transaction half
 * is now an explicit BEGIN, two INSERTs into two user tables (two partitions)
 * and COMMIT through the same seed engine. No production caller opens an
 * explicit transaction on the seed engine before the startup hand-off (the
 * ALTER of this witness is test-driven too); the half witnesses that the
 * production composition gives that engine persistence (owner decision S4c
 * option 1). The migration half is the owner's positive migration witness: the
 * catalog carries the migration's stamp and columns, and COMPLETED follows.
 *
 * supersedes-sealed-properties (Quest migration-admission-lane): "COMPLETED
 * after the catalog decision" was read as completed_at >= tables.updated_at.
 * That proxy stopped being one: the migration's transition-record release
 * modifies the same `tables` row after COMPLETED and legitimately advances
 * its updated_at. The anchor is now the observed statement order at the
 * engine seam (the stamped catalog compare-and-set answers one applied row
 * before the UPDATE that records COMPLETED is issued) plus the unchanged
 * durable survival of the stamped catalog and the COMPLETED row.
 *
 * One seed node is booted through production construction (BootstrapService,
 * its SeedCacheHydrationPhase and the real CDC integration service). The witness
 * engine is the one the phase published to the partitions. Every fact is read
 * back from the partitions' local committed state, never from the cache.
 * Nothing is mocked. The six groups read then close cleanly and retain the
 * same rows in a separate read-only process. This is orderly-close
 * persistence, not coordinator crash recovery; the two child-process siblings
 * kill this same execution at a held COMMIT fanout and at a held COMPLETED.
 */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resolveAutoRejoinStartupDecision} from '../../src/bootstrap/rejoin-hints.js';
import {BOOTSTRAP_DEFAULT} from '../../src/bootstrap/bootstrap-constants.js';
import {test} from 'node:test';
import {
  INITIAL_PARTITION_IDS,
  SYSTEM_TABLE_NAME,
} from '../../src/bootstrap/system-table-schemas-constants.js';
import {
  SERVICE_STATUS,
  SERVICE_TYPE,
  TABLES,
} from '../../src/constants/index.js';
import {COMMIT_MODE} from '../../src/constants/transactions.js';
import {
  MIGRATION_CATALOG_STAMP_KEY,
  MIGRATION_STATUS,
} from '../../src/migration/migration-constants.js';
import {MIGRATION_SQL} from '../../src/migration/migration-coordinator.js';
import {readAffectedRowCount} from '../../src/query/application-database-result.js';
import {TRANSACTION_STATUS} from
  '../../src/query/distributed/distributed-transaction-coordinator.js';
import {
  TEST_CONFIG,
  cleanupTestEnvironment,
  createVirginSeedBootstrapService,
  getPartitionId,
  getPartitionServices,
  getUniquePort,
  gracefulShutdown,
  initializeTestEnvironment,
  waitFor,
} from './helpers/cluster-test-helpers.js';
import {createSeedQuerySurface} from './helpers/seed-query-surface.js';

const SEED_NODE_ID = 'tx1-m1-seed';
const MIGRATED_TABLE = 'tx1_m1_migrated_rows';
const SECOND_TABLE = 'tx1_m1_second_rows';
const ADDED_COLUMN = 'note';
const TRANSACTION_SESSION = 'tx1-m1-explicit-transaction';
const M1_SQL = Object.freeze({
  createTable: (table) => `CREATE TABLE ${table} (id TEXT PRIMARY KEY, payload TEXT)`,
  insertRow: (table) => `INSERT INTO ${table} (id, payload) VALUES (?, ?)`,
  selectRow: (table) => `SELECT id, payload FROM ${table} WHERE id = ?`,
  ALTER_ADD_COLUMN: `ALTER TABLE ${MIGRATED_TABLE} ADD COLUMN ${ADDED_COLUMN} TEXT`,
  SELECT_TABLE: `SELECT schema_definition, updated_at FROM ${TABLES.TABLES} ` +
    'WHERE table_id = ?',
  SELECT_MIGRATION: `SELECT * FROM ${TABLES.SCHEMA_MIGRATIONS} WHERE migration_id = ?`,
  SELECT_TRANSACTIONS: `SELECT * FROM ${TABLES.SQL_TRANSACTIONS} WHERE session_id = ?`,
  SELECT_PARTICIPANTS: 'SELECT partition_id FROM ' +
    `${TABLES.SQL_TRANSACTION_PARTICIPANTS} WHERE transaction_id = ?`,
});
const SEED_ROW = Object.freeze(['m1-row-1', 'm1-payload-1']);
const TRANSACTION_ROWS = Object.freeze({
  [MIGRATED_TABLE]: Object.freeze(['m1-tx-a', 'm1-tx-payload-a']),
  [SECOND_TABLE]: Object.freeze(['m1-tx-b', 'm1-tx-payload-b']),
});
const PARTITION_OF = Object.freeze({
  tables: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.TABLES],
  migrations: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.SCHEMA_MIGRATIONS],
  transactions: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.SQL_TRANSACTIONS],
  participants: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.SQL_TRANSACTION_PARTICIPANTS],
  writeOperations: INITIAL_PARTITION_IDS[SYSTEM_TABLE_NAME.SQL_WRITE_OPERATIONS],
});
// The migration's two decisive statements, in the order the engine saw them.
const DECISION_STEP = Object.freeze({
  CATALOG_DECIDED: 'stamped catalog compare-and-set applied',
  COMPLETED_ISSUED: 'COMPLETED record issued',
});
const ROUTABLE_WAIT_MS = 15000;
const POLL_INTERVAL_MS = 50;
const HOLD_WAIT_MS = 60000;
const TEST_TIMEOUT_MS = 120000;

// The partition of `table`, if it has an active, addressed replica.
function routablePartitionOf(systemTableCache, table) {
  const partition = systemTableCache.filter(TABLES.PARTITIONS,
    (row) => row.table_name === table)[0] || null;
  const routable = Boolean(partition) && systemTableCache.filter(TABLES.SERVICES,
    (service) => service.partition_id === partition.partition_id &&
      service.service_type === SERVICE_TYPE.PARTITION &&
      service.status === SERVICE_STATUS.ACTIVE &&
      typeof service.address === 'string' && service.address.length > 0).length > 0;
  return routable ? partition.partition_id : null;
}

// Every replica of `group` answers `sql` with exactly `expected`.
async function assertGroupConverges(group, sql, params, expected, message) {
  assert.equal(await waitFor(async () => {
    const current = await Promise.all(group.map(async (replica) =>
      (await replica.executeLocalQuery(sql, params)).rows));
    return current.every((rows) => JSON.stringify(rows) === JSON.stringify(expected));
  }, ROUTABLE_WAIT_MS, POLL_INTERVAL_MS), true, message);
}

// Marker existence is a complete, fsynced signal. Do not let the parent
// observe partially written bytes and kill too early.
function publishMarker(markerPath, marker) {
  const writingPath = markerPath + '.writing';
  const markerFd = fs.openSync(writingPath, 'wx', 0o600);
  try {
    fs.writeFileSync(markerFd, JSON.stringify(marker) + '\n');
    fs.fsyncSync(markerFd);
  } finally {
    fs.closeSync(markerFd);
  }
  fs.renameSync(writingPath, markerPath);
}

// Resolves when `gate` fires, false after the hold wait.
function enteredWithin(gate) {
  return Promise.race([gate.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), HOLD_WAIT_MS))]);
}

// Boots the virgin seed through production construction and starts its query
// surface. `run` holds every owner the test's teardown must release.
async function bootSeed(run, {dataDir, nodeAddress, wsPort}) {
  const startupDecision = await resolveAutoRejoinStartupDecision({
    dataDir, nodeId: SEED_NODE_ID, nodeAddress,
  });
  assert.equal(startupDecision.mode, 'seed');
  assert.equal(startupDecision.durableStateDetected, false);
  run.bootstrapService = await createVirginSeedBootstrapService({nodeId: SEED_NODE_ID,
    dataDir, nodeAddress, wsPort, config: {...TEST_CONFIG.bootstrap,
      leadershipWaitTimeoutMs: BOOTSTRAP_DEFAULT.leadershipWaitTimeoutMs},
    membershipOwnerOutcome: startupDecision.membershipOwnerOutcome});
  const {bootstrapService} = run;
  run.bootstrapResult = await bootstrapService.bootstrap();
  const {bootstrapResult} = run;
  assert.equal(bootstrapResult.success, true,
    `the seed must bootstrap: ${bootstrapResult.error ?? 'no error detail'}`);
  // User-table partitions are created after boot: resolve replicas on use.
  const replicasOf = (partitionId) => getPartitionServices(bootstrapResult, bootstrapService)
    .filter((service) => getPartitionId(service) === partitionId);
  const readLocal = async (partitionId, sql, params) =>
    (await replicasOf(partitionId)[0].executeLocalQuery(sql, params)).rows;
  // The engine the seed phase built, handed to the CDC service and published.
  const seedEngine = bootstrapService.cdcIntegrationService.sqlQueryEngine;
  const seedSurface = createSeedQuerySurface(bootstrapService, bootstrapResult,
    {seedNodeId: SEED_NODE_ID, seedWsPort: wsPort});
  run.seedApi = seedSurface.seedApi;
  await seedSurface.start();
  run.setupEngine = seedSurface.sqlQueryEngine;
  return {bootstrapService, replicasOf, readLocal, seedEngine,
    systemTableCache: seedSurface.systemTableCache, setupEngine: run.setupEngine};
}

// Setup creates both user tables (one partition each) and fills the migrated one.
async function createUserTables(seed) {
  const partitions = {};
  for (const table of [MIGRATED_TABLE, SECOND_TABLE]) {
    const created = await seed.setupEngine.executeQuery(M1_SQL.createTable(table));
    assert.equal(created.success, true, `setup CREATE TABLE ${table}: ${created.error}`);
    assert.equal(await waitFor(() => routablePartitionOf(seed.systemTableCache, table) !== null,
      ROUTABLE_WAIT_MS, POLL_INTERVAL_MS), true, `setup: ${table} becomes routable`);
    partitions[table] = routablePartitionOf(seed.systemTableCache, table);
  }
  const inserted = await seed.setupEngine.executeQuery(
    M1_SQL.insertRow(MIGRATED_TABLE), [...SEED_ROW]);
  assert.equal(inserted.success, true, `setup INSERT: ${inserted.error}`);
  assert.notEqual(partitions[MIGRATED_TABLE], partitions[SECOND_TABLE]);
  return partitions;
}

// BEGIN and one INSERT per user table through the seed engine: two participants.
async function beginTwoParticipantTransaction(seed) {
  const options = {sessionId: TRANSACTION_SESSION};
  const begun = await seed.seedEngine.executeQuery('BEGIN', [], options);
  assert.equal(begun.success, true, `BEGIN on the seed engine: ${begun.error}`);
  for (const [table, row] of Object.entries(TRANSACTION_ROWS)) {
    const written = await seed.seedEngine.executeQuery(M1_SQL.insertRow(table), [...row],
      options);
    assert.equal(written.success, true, `INSERT ${table} in the transaction: ${written.error}`);
  }
  return () => seed.seedEngine.executeQuery('COMMIT', [], options);
}

// The transaction's effect rows, one selection per user-table partition.
function effectSelections(partitions) {
  return Object.entries(TRANSACTION_ROWS).map(([table, [id]]) =>
    [partitions[table], M1_SQL.selectRow(table), [id]]);
}

// Each selection's local rows, with the exact replica files that hold them.
async function observeOnDisk(seed, dataDir, selections) {
  const requests = [];
  const expectedRows = [];
  const retainedReplicas = [];
  for (const [partitionId, sql, params] of selections) {
    const group = seed.replicasOf(partitionId);
    assert.equal(group.length, 1, 'each witness group has one real founding SQLite replica');
    const expected = await seed.readLocal(partitionId, sql, params);
    await assertGroupConverges(group, sql, params, expected,
      'the observed rows must reach every replica before the observation is published');
    for (const replica of group) {
      assert.ok(path.isAbsolute(replica.dbPath) &&
        replica.dbPath.startsWith(dataDir + path.sep), 'use the exact real replica file');
      requests.push({replicaId: replica.replicaId, dbPath: replica.dbPath,
        partitionId, sql, params});
      expectedRows.push({replicaId: replica.replicaId, rows: expected});
      retainedReplicas.push(replica);
    }
  }
  assert.equal(new Set(requests.map((request) => request.dbPath)).size, selections.length,
    'every observed group uses its own SQLite file');
  return {requests, expectedRows, retainedReplicas};
}

// The production coordinator reaches its physical COMMIT calls only after its
// immutable decision has been persisted; it sends one per participant
// concurrently, and every one is held forever.
async function holdPhysicalCommits(seed, commit) {
  const participantCount = Object.keys(TRANSACTION_ROWS).length;
  const coordinator = seed.seedEngine.transactionCoordinator;
  const {promise: commitsEntered, resolve: recordCommitsEntered} = Promise.withResolvers();
  const originalCommitParticipant = coordinator.commitParticipant;
  const gate = {physicalCommitCalls: 0};
  coordinator.commitParticipant = async (...args) => {
    gate.physicalCommitCalls += 1;
    if (gate.physicalCommitCalls === participantCount) recordCommitsEntered();
    // The parent kills the process before forwarding any participant COMMIT.
    await new Promise(() => {});
    return originalCommitParticipant(...args);
  };
  commit().catch(() => {});
  assert.equal(await enteredWithin(commitsEntered), true,
    'production coordinator must enter COMMIT delivery for every participant');
  assert.equal(gate.physicalCommitCalls, participantCount, 'every participant COMMIT is held');
  return gate;
}

// The parent's decided-undelivered witness: the decision is durable, and
// neither effect row has applied.
async function witnessCommitDecidedUndelivered(seed, {dataDir, partitions, markerPath}) {
  const commit = await beginTwoParticipantTransaction(seed);
  const commitGate = await holdPhysicalCommits(seed, commit);
  const controlRows = await seed.readLocal(PARTITION_OF.transactions,
    M1_SQL.SELECT_TRANSACTIONS, [TRANSACTION_SESSION]);
  assert.equal(controlRows.length, 1, 'one durable coordinator row');
  const tx = controlRows[0];
  assert.equal(tx.decision, 'COMMIT', 'decision is durable before fanout');
  assert.notEqual(tx.status, TRANSACTION_STATUS.COMMITTED);
  assert.equal(tx.frozen_participant_count, 2);
  // Effects first, then the coordinator rows: the parent reads indexes 2 and 3.
  const observed = await observeOnDisk(seed, dataDir, [...effectSelections(partitions),
    [PARTITION_OF.transactions,
      `SELECT * FROM ${TABLES.SQL_TRANSACTIONS} WHERE transaction_id = ?`,
      [tx.transaction_id]],
    [PARTITION_OF.participants,
      `SELECT * FROM ${TABLES.SQL_TRANSACTION_PARTICIPANTS} WHERE transaction_id = ?`,
      [tx.transaction_id]]]);
  const [effectA, effectB, transactions, participants] = observed.expectedRows;
  assert.deepEqual([effectA.rows, effectB.rows], [[], []],
    'no effect row applies before participant COMMIT');
  assert.equal(transactions.rows.length, 1, 'the durable decision is observed');
  assert.equal(participants.rows.length, 0,
    'no participant row is persisted before COMMIT settlement under PO-1/PO-2');
  const decisionParticipants = JSON.parse(tx.decision_text).participants;
  // A decision names each participant as `<transaction id>:<partition id>`.
  assert.deepEqual(decisionParticipants.map(([id]) => id).sort(),
    Object.values(partitions).map((partitionId) => `${tx.transaction_id}:${partitionId}`).sort());
  assert.ok(decisionParticipants.every(([id, digest]) =>
    typeof id === 'string' && typeof digest === 'string' && digest.length > 0),
  'both prepared participants and their digests are carried in the decision record');
  publishMarker(markerPath, {schemaVersion: 1, kind: 'TX1_M1_COMMIT_DECIDED_UNDELIVERED',
    pid: process.pid, transactionId: tx.transaction_id, dataDir,
    requests: observed.requests, expectedRows: observed.expectedRows, persistedDecision: tx,
    neverDeliveredCommitCalls: commitGate.physicalCommitCalls,
    pendingOpenHandles: new Set(observed.requests.map((request) => request.dbPath)).size,
    effectRowsNotApplied: true, coordinatorRestarted: false});
  await new Promise(() => {});
}

// The committed transaction's coordinator rows and effects, read locally.
async function readTransaction(seed, partitions) {
  const transactionRows = await seed.readLocal(PARTITION_OF.transactions,
    M1_SQL.SELECT_TRANSACTIONS, [TRANSACTION_SESSION]);
  const transactions = [];
  for (const row of transactionRows) {
    const participants = await seed.readLocal(PARTITION_OF.participants,
      M1_SQL.SELECT_PARTICIPANTS, [row.transaction_id]);
    transactions.push({status: row.status, commitMode: row.commit_mode,
      frozenParticipantCount: row.frozen_participant_count,
      participants: participants.map((participant) => participant.partition_id).sort()});
  }
  const effects = [];
  for (const [partitionId, sql, params] of effectSelections(partitions)) {
    effects.push(await seed.readLocal(partitionId, sql, params));
  }
  return {transactionRows, transactions, effects};
}

// The migration's durable catalog row and migration row, read locally.
async function readMigration(seed, {migrationId, tableId}) {
  const [tableRow] = await seed.readLocal(PARTITION_OF.tables, M1_SQL.SELECT_TABLE, [tableId]);
  const [migrationRow] = await seed.readLocal(PARTITION_OF.migrations,
    M1_SQL.SELECT_MIGRATION, [migrationId]);
  const catalog = JSON.parse(tableRow?.schema_definition || '{}');
  return {
    catalogColumns: (catalog.columns || []).map((column) => column.name),
    catalogStamp: catalog[MIGRATION_CATALOG_STAMP_KEY] ?? null,
    durableStatus: migrationRow?.status ?? null,
    errorMessage: migrationRow?.error_message ?? null,
  };
}

// The order in which the migration coordinator's engine (its sqlCore) sees
// the migration's stamped catalog compare-and-set answer one applied row and
// the UPDATE that records COMPLETED issued. A missing step is missing here.
function observeDecisionOrder(coordinator, migrationId) {
  const engine = coordinator.sqlCore;
  const originalExecuteQuery = engine.executeQuery;
  const order = [];
  engine.executeQuery = async function(sql, params = [], ...rest) {
    if (sql === MIGRATION_SQL.UPDATE_MIGRATION_BY_ID &&
        params[0] === MIGRATION_STATUS.COMPLETED && params.includes(migrationId)) {
      order.push(DECISION_STEP.COMPLETED_ISSUED);
    }
    const result = await originalExecuteQuery.call(this, sql, params, ...rest);
    if (sql === MIGRATION_SQL.UPDATE_TABLE_SCHEMA_FROM_SOURCE &&
        JSON.parse(params[0])[MIGRATION_CATALOG_STAMP_KEY] === migrationId &&
        readAffectedRowCount(result) === 1) {
      order.push(DECISION_STEP.CATALOG_DECIDED);
    }
    return result;
  };
  return {order, stop: () => {
    engine.executeQuery = originalExecuteQuery;
  }};
}

function seedRuntimeOwnership(seed) {
  const {seedEngine, systemTableCache, bootstrapService} = seed;
  return {
    bootstrapOwner: bootstrapService.sqlQueryEngine === seedEngine,
    cdcOwner: bootstrapService.cdcIntegrationService.sqlQueryEngine === seedEngine,
    querySurface: seed.setupEngine === seedEngine,
    currentCache: seedEngine.systemCache === systemTableCache &&
      seedEngine.partitionResolver.systemCache === systemTableCache &&
      seedEngine.queryExecutor.systemCache === systemTableCache &&
      seedEngine.tableCreationService.systemCache === systemTableCache,
    finalRebalanceOwner:
      seedEngine.rebalanceCoordinator === bootstrapService.rebalanceCoordinator,
    partitionProvisioner:
      typeof seedEngine.tableCreationService.partitionProvisioner === 'function',
  };
}

// The six durable observations: catalog, migration row, coordinator row,
// participant rows and the two effect rows.
function persistedSelections({migrationId, tableId, transactionId, partitions}) {
  return [
    [PARTITION_OF.tables, M1_SQL.SELECT_TABLE, [tableId]],
    [PARTITION_OF.migrations, M1_SQL.SELECT_MIGRATION, [migrationId]],
    [PARTITION_OF.transactions, M1_SQL.SELECT_TRANSACTIONS, [TRANSACTION_SESSION]],
    [PARTITION_OF.participants, M1_SQL.SELECT_PARTICIPANTS, [transactionId]],
    ...effectSelections(partitions),
  ];
}

// The migration is advanced with its COMPLETED record held: the catalog
// decision is durable and its record is not (the lost-answer state).
async function holdCompletedRecord(seed, migrationId) {
  const coordinator = seed.seedEngine.migrationCoordinator;
  const originalTransition = coordinator.transitionMigrationStage;
  const {promise: completedHeld, resolve: recordCompletedHeld} = Promise.withResolvers();
  coordinator.transitionMigrationStage = async function(id, status, ...rest) {
    if (status === MIGRATION_STATUS.COMPLETED) {
      recordCompletedHeld(id);
      await new Promise(() => {});
    }
    return originalTransition.call(this, id, status, ...rest);
  };
  coordinator.advanceMigration(migrationId).catch(() => {});
  assert.equal(await enteredWithin(completedHeld), true,
    'the cutover must reach its COMPLETED record');
}

// Optional external kill witness following this SAME real M1 execution: the
// transaction COMMITTED, the migration decided in the catalog, its COMPLETED
// record held, before any orderly SQLite shutdown.
async function witnessPreKill(seed, {dataDir, markerPath, ids, transaction}) {
  await holdCompletedRecord(seed, ids.migrationId);
  const migration = await readMigration(seed, ids);
  assert.deepEqual({columns: migration.catalogColumns, stamp: migration.catalogStamp,
    status: migration.durableStatus},
  {columns: ['id', 'payload', ADDED_COLUMN], stamp: ids.migrationId,
    status: MIGRATION_STATUS.CUTOVER_PENDING},
  'the catalog decision is durable while the COMPLETED record is not');
  const persisted = await observeOnDisk(seed, dataDir, persistedSelections(ids));
  const recoveryTables = [
    [PARTITION_OF.transactions, TABLES.SQL_TRANSACTIONS],
    [PARTITION_OF.participants, TABLES.SQL_TRANSACTION_PARTICIPANTS],
    [PARTITION_OF.writeOperations, TABLES.SQL_WRITE_OPERATIONS],
  ];
  const recovery = await observeOnDisk(seed, dataDir, recoveryTables.map(
    ([partitionId, tableName]) => [partitionId,
      'SELECT * FROM ' + tableName + ' WHERE transaction_id = ?', [ids.transactionId]]));
  publishMarker(markerPath, {schemaVersion: 1, kind: 'TX1_M1_PRE_KILL', pid: process.pid,
    dataDir, transactionId: ids.transactionId, migrationId: ids.migrationId,
    requests: persisted.requests, expectedDiskRows: persisted.expectedRows,
    recoveryRequests: recovery.requests.map((request, index) =>
      ({...request, tableName: recoveryTables[index][1]})),
    expectedRecoveryRows: recovery.expectedRows,
    coordinatorRestarted: false, persistedDecision: transaction,
    pendingOpenHandles: persisted.retainedReplicas.filter((replica) => replica.db?.open).length});
  await new Promise(() => {});
}

// Orderly close, then an independent read-only process reads every file.
async function assertSurvivesOrderlyClose(run, {requests, expectedRows, retainedReplicas}) {
  await run.setupEngine.shutdown();
  await run.seedApi.shutdown();
  await run.bootstrapService.shutdown();
  assert.ok(retainedReplicas.every((replica) => !replica.db || !replica.db.open),
    'a live connection cannot stand in for orderly persisted-state proof');
  const diskRead = spawnSync(process.execPath, [fileURLToPath(new URL(
    './helpers/tx1-migration-disk-reader.js', import.meta.url))], {
    input: JSON.stringify(requests), encoding: 'utf8', timeout: 10000,
  });
  assert.equal(diskRead.error, undefined, 'the independent disk-reader process must run');
  assert.equal(diskRead.signal, null, 'the disk reader must not be killed');
  assert.equal(diskRead.status, 0, diskRead.stderr);
  assert.deepEqual(JSON.parse(diskRead.stdout), expectedRows,
    'the coordinator decision, participant list, both effects and the migration\'s catalog ' +
    'decision and COMPLETED record survive close');
}

test('TX1 M1: on the production seed-hydration engine a real two-participant transaction ' +
  'persists its COMMITTED decision and participants on the system-table replicas, a schema ' +
  'migration\'s stamped catalog decision is durable with COMPLETED recorded after it, and ' +
  'both survive orderly close', {timeout: TEST_TIMEOUT_MS},
async (t) => {
  initializeTestEnvironment({
    nodeId: SEED_NODE_ID,
    partition: {defaultReplicaCount: 1},
  });
  const wsPort = getUniquePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tx1-m1-authorized-'));
  const nodeAddress = `ws://localhost:${wsPort}`;
  const run = {bootstrapService: null, bootstrapResult: null, setupEngine: null, seedApi: null};
  try {
    const seed = await bootSeed(run, {dataDir, nodeAddress, wsPort});
    const partitions = await createUserTables(seed);
    const decisionKillMarker = process.env.LAGRANGE_TX1_M1_DECISION_KILL_MARKER_PATH;
    if (decisionKillMarker) {
      await witnessCommitDecidedUndelivered(seed,
        {dataDir, partitions, markerPath: decisionKillMarker});
    }
    const committed = await (await beginTwoParticipantTransaction(seed))();
    assert.equal(committed.success, true, `COMMIT on the seed engine: ${committed.error}`);
    const transaction = await readTransaction(seed, partitions);
    const altered = await seed.seedEngine.executeQuery(M1_SQL.ALTER_ADD_COLUMN);
    assert.equal(altered.success, true, `ALTER TABLE through the seed engine: ${altered.error}`);
    const ids = {migrationId: altered.migrationId, tableId: altered.tableId,
      transactionId: transaction.transactionRows[0]?.transaction_id, partitions};
    const killMarkerPath = process.env.LAGRANGE_TX1_M1_KILL_MARKER_PATH;
    if (killMarkerPath) {
      await witnessPreKill(seed, {dataDir, markerPath: killMarkerPath, ids,
        transaction: transaction.transactions[0]});
    }
    const decisionOrder = observeDecisionOrder(seed.seedEngine.migrationCoordinator,
      ids.migrationId);
    const advanced = await seed.seedEngine.migrationCoordinator.advanceMigration(ids.migrationId);
    decisionOrder.stop();
    assert.deepEqual({
      seedEngineIsPublished: seed.replicasOf(PARTITION_OF.tables)[0]?.sqlQueryEngine ===
        seed.seedEngine && seed.replicasOf(PARTITION_OF.migrations)[0]?.sqlQueryEngine ===
        seed.seedEngine,
      seedRuntimeOwnership: seedRuntimeOwnership(seed),
      transactions: transaction.transactions,
      effects: transaction.effects,
      migration: {advancedStatus: advanced?.status ?? null, ...await readMigration(seed, ids),
        decisionOrder: decisionOrder.order},
    }, {
      seedEngineIsPublished: true,
      seedRuntimeOwnership: {bootstrapOwner: true, cdcOwner: true, querySurface: true,
        currentCache: true, finalRebalanceOwner: true, partitionProvisioner: true},
      transactions: [{status: TRANSACTION_STATUS.COMMITTED,
        commitMode: COMMIT_MODE.TWO_PHASE_COMMIT, frozenParticipantCount: 2,
        participants: Object.values(partitions).sort()}],
      effects: Object.values(TRANSACTION_ROWS).map(([id, payload]) => [{id, payload}]),
      migration: {advancedStatus: MIGRATION_STATUS.COMPLETED,
        catalogColumns: ['id', 'payload', ADDED_COLUMN], catalogStamp: ids.migrationId,
        durableStatus: MIGRATION_STATUS.COMPLETED, errorMessage: null,
        decisionOrder: [DECISION_STEP.CATALOG_DECIDED, DECISION_STEP.COMPLETED_ISSUED]},
    }, 'the explicit transaction\'s sql_transactions row must be persisted with its decision, ' +
      'never skipped; the migration\'s COMPLETED record follows its stamped catalog decision');

    const persisted = await observeOnDisk(seed, dataDir, persistedSelections(ids));
    await assertSurvivesOrderlyClose(run, persisted);
    t.diagnostic(JSON.stringify({kind: 'TX1_M1_PERSISTENCE',
      replicaFiles: persisted.requests.length,
      distinctFiles: new Set(persisted.requests.map((r) => r.dbPath)).size,
      transactionId: ids.transactionId, transactions: transaction.transactions,
      migrationId: ids.migrationId, independentlyReadAfterShutdown: true,
      coordinatorRestarted: false}));
  } finally {
    await run.setupEngine?.shutdown();
    await gracefulShutdown(run.bootstrapService, run.bootstrapResult, run.seedApi);
    await cleanupTestEnvironment();
    fs.rmSync(dataDir, {recursive: true, force: true});
  }
});
