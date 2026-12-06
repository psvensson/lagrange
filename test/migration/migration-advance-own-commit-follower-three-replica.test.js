/**
 * Receipts advance-continues-from-its-own-committed-state and the in-process
 * part of admitted-alter-completes-without-external-event (Quest
 * migration-reaches-terminal-without-external-event): the driver of an
 * admitted migration is the node hosting the leader of schema_migrations-p1,
 * reading its own state as the owner fact that leader serves, and woken by
 * that replica's own progress.
 * - A follower whose apply is held (it receives the stage entries but not
 *   their commit) is where the measured red read its stale row: a pass there
 *   now ends UNAVAILABLE with no write, and the pass on the leader's node
 *   continues from the stage it committed to COMPLETED.
 * - A fresh leader that has not applied its election log answers the pass
 *   its LEADER_ELECTED wake ran ELECTION_LOG_NOT_APPLIED, and its own
 *   progress wakes the pass that completes the migration: no external call.
 * - A burst of record writes and a burst of `partitions` row changes are
 *   hints only: the passes they run are coalesced and measured.
 * REAL: MigrationCoordinator (pass, advance, stage compare-and-set, the
 * owner-fact read and its floors), the recovery trigger and its wakes, the
 * partition group (PartitionService + raft-rs, formed by formAdmittedGroup),
 * its leader's commit and every read's receiver (handleRemoteQuery, the
 * production owner-fact request).
 * SUBSTITUTED: the control plane but the record
 * (migration-coordinator-core-harness.js: the table's catalog, record and
 * partition rows), the SQL engine's routing (a schema_migrations read reaches
 * the replica a test names as the published leader; a write reaches the
 * leader's executeQuery, its `changes` and commit witness projected as the
 * engine's one-participant mutation result does), the write-path opening of
 * the new leader (the participant release owner's write, done by the test as
 * openGroupWriteAdmission does), the `partitions` cache change (a listener
 * the test fires) and the pressure governor (allows).
 */
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {INITIAL_PARTITION_IDS} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {SCHEMA_MIGRATIONS_SCHEMA} from
  '../../src/bootstrap/system-table-workflow-schema-definitions.js';
import {PRESSURE_GOVERNOR_ACTION} from '../../src/control-plane/pressure-governor.js';
import {OWNER_FACT_UNAVAILABLE_REASON} from
  '../../src/control-plane/control-plane-owner-fact-read-contract.js';
import {TABLES} from '../../src/constants/tables.js';
import {MIGRATION_SQL} from '../../src/migration/migration-coordinator.js';
import {
  MIGRATION_ERROR_CODE,
  MIGRATION_LOG_CODE,
  MIGRATION_STATUS,
  MIGRATION_TYPE,
} from '../../src/migration/migration-constants.js';
import {WAIT_BOUND_SPENT_EVENT} from '../../src/logging/wait-bound-spent.js';
import {TrackedServiceRegistry} from '../../src/node/replica-handler-membership-relay.js';
import {wireMigrationRecoveryOnLeaderElection} from
  '../../src/migration/migration-recovery-trigger.js';
import {formAdmittedGroup} from '../partition/partition-admitted-group-fixture.js';
import {
  COMMIT_CARRYING,
  createHeldRaftNetwork,
  freshLeaderBehindCommit,
  openGroupWriteAdmission,
  peerOf,
  settleGroupLeader,
} from '../partition/partition-group-raft-controls.js';
import {createCoordinatorHarness, createInitialSchema} from
  './migration-coordinator-core-harness.js';
import {leaderReceiverGateway} from './migration-own-state-read-double.js';

const PARTITION_ID = INITIAL_PARTITION_IDS.schema_migrations;
const TABLE_ID = 'table-1';
const MIGRATION_ID = 'm-own-commit';
const STATUS_SQL = 'SELECT status FROM schema_migrations WHERE migration_id = ?';
const ALLOW = Object.freeze({evaluate: () => ({action: PRESSURE_GOVERNOR_ACTION.ALLOW})});
const TRIGGER_STARTED = 'Starting schema migration recovery';

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'migration-own-commit-group'},
    raft: {heartbeatIntervalMs: 20, electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300},
  });
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

function statusOn(service) {
  return service.db.prepare(STATUS_SQL).get(MIGRATION_ID)?.status ?? null;
}

async function formRecordGroup(raft, prefix) {
  const members = [1, 2, 3].map((n) => [`${PARTITION_ID}-r${n}`, `${prefix}-node-${n}`]);
  return formAdmittedGroup({partitionId: PARTITION_ID, members,
    tempPrefix: `migration-${prefix}-3r-`, budgetMs: 20000, transport: raft.network,
    serviceOptions: {tableId: SCHEMA_MIGRATIONS_SCHEMA.tableName,
      tableName: SCHEMA_MIGRATIONS_SCHEMA.tableName, schema: SCHEMA_MIGRATIONS_SCHEMA}});
}

function seedParams(migrationId, status) {
  const source = JSON.stringify(createInitialSchema());
  const target = JSON.stringify({schema: {columns: [...createInitialSchema().columns,
    {name: 'col_1', type: 'TEXT'}]}});
  const terminal = status === MIGRATION_STATUS.COMPLETED;
  return [migrationId, TABLE_ID, 'users', MIGRATION_TYPE.ADD_COLUMN, source, target, status,
    status, null, 1, 1, terminal ? 1 : null, terminal ? null : TABLE_ID];
}

async function seedThrough(leader, migrationId, status, entryId) {
  const seeded = await leader.executeQuery(MIGRATION_SQL.INSERT_MIGRATION,
    seedParams(migrationId, status), {entryId});
  assert.equal(seeded.success, true, `setup: the migration row (${JSON.stringify(seeded)})`);
  return leader.raft.readStatus().appliedIndex;
}

// The coordinator of the node hosting `node`: its record replica is `node`,
// its own-state reads of schema_migrations reach the receiver of
// `publishedLeader()`, its schema_migrations writes reach that leader. Every
// read answer and write is traced.
function coordinatorOn(node, publishedLeader, trace) {
  const harness = createCoordinatorHarness({tableId: TABLE_ID});
  const {sqlCore} = harness.coordinator;
  const base = sqlCore.getControlPlaneSystemTableGateway();
  const receiver = leaderReceiverGateway(() => publishedLeader());
  sqlCore.getControlPlaneSystemTableGateway = () => Object.assign(Object.create(base), {
    async readAuthoritativeRows(tableName, sql, params, options = {}) {
      if (tableName !== TABLES.SCHEMA_MIGRATIONS) {
        return base.readAuthoritativeRows(tableName, sql, params, options);
      }
      const answer = await receiver.readAuthoritativeRows(tableName, sql, params, options);
      trace.push({read: sql === MIGRATION_SQL.SELECT_NON_TERMINAL_MIGRATIONS ? 'scan' : 'row',
        floor: options.ownerFactFloor?.index ?? null, success: answer.success === true,
        failureCode: answer.failureCode ?? null,
        servedBy: answer.readAuthorityWitness?.servingReplicaId ?? null,
        status: answer.rows?.[0]?.status ?? null});
      return answer;
    },
  });
  sqlCore.partitionServicesProvider = () => new Map([[node.replicaId, node]]);
  const answerControlPlane = sqlCore.executeQuery;
  let entry = 0;
  sqlCore.executeQuery = async (sql, params = [], options) => {
    if (sql !== MIGRATION_SQL.UPDATE_MIGRATION_BY_ID) {
      return answerControlPlane(sql, params, options);
    }
    entry += 1;
    const committed = await publishedLeader().executeQuery(sql, params,
      {entryId: `${node.replicaId}-stage-${entry}`});
    // The engine's one-participant projection: the partition's `changes` as
    // the result's affectedRows, and its commit witness.
    const answer = {success: committed.success === true, affectedRows: committed.changes,
      error: committed.error, durableCommitWitness: committed.durableCommitWitness};
    trace.push({write: `${params[7]}->${params[0]}`, affectedRows: answer.affectedRows ?? null,
      witnessIndex: committed.durableCommitWitness?.logIndex ?? null});
    return answer;
  };
  return harness;
}

test('advance-continues-from-its-own-committed-state: on a real 3-replica ' +
  'schema_migrations-p1 whose follower\'s apply is held, a pass on the follower\'s node ' +
  'ends UNAVAILABLE with no write and the pass on the leader\'s node continues from the ' +
  'stage it committed to COMPLETED', {timeout: 120000}, async () => {
  const raft = createHeldRaftNetwork();
  const group = await formRecordGroup(raft, 'own-commit');
  try {
    const [leader, , local] = group.services;
    await settleGroupLeader(group, leader);
    await openGroupWriteAdmission(group, leader);
    const seedIndex = await seedThrough(leader, MIGRATION_ID, MIGRATION_STATUS.BACKFILL,
      'own-commit-seed');
    assert.equal(await group.waitFor(() =>
      local.raft.readStatus().appliedIndex >= seedIndex), true,
    'setup: the follower applied the seeded row');
    // From the next entry on, the follower receives entries but no message
    // telling it they committed.
    const heldFrom = leader.raft.readStatus().lastIndex + 1;
    const leaderPeer = peerOf(leader);
    const localPeer = peerOf(local);
    raft.hold((_address, packet) => String(packet?.from) === leaderPeer &&
      String(packet?.to) === localPeer && COMMIT_CARRYING.has(packet?.message?.msgType) &&
      Number(packet.message.commit) >= heldFrom);
    const onFollower = [];
    const follower = coordinatorOn(local, () => leader, onFollower);
    const followerPass = await follower.coordinator.recoverMigrations();
    console.log(`# MEASURED follower pass ${JSON.stringify(followerPass)}; ` +
      `trace ${JSON.stringify(onFollower)}`);
    assert.equal(followerPass.unavailable,
      OWNER_FACT_UNAVAILABLE_REASON.UNEXPECTED_SERVING_REPLICA,
      'the follower\'s pass ends UNAVAILABLE: the leader, not its own replica, served');
    assert.equal(onFollower.some((step) => step.write), false, 'it wrote nothing');
    assert.equal(statusOn(leader), MIGRATION_STATUS.BACKFILL, 'the committed row is unchanged');

    const onLeader = [];
    const driver = coordinatorOn(leader, () => leader, onLeader);
    const leaderPass = await driver.coordinator.recoverMigrations();
    const localStatus = local.raft.readStatus();
    console.log(`# MEASURED leader pass ${JSON.stringify(leaderPass)}; ` +
      `trace ${JSON.stringify(onLeader)}; follower ${JSON.stringify({heldFrom,
        commitIndex: localStatus.commitIndex, appliedIndex: localStatus.appliedIndex,
        lastIndex: localStatus.lastIndex, row: statusOn(local)})}`);
    assert.deepEqual(leaderPass.migrationIds, [MIGRATION_ID], 'the leader\'s pass drove it');
    assert.equal(statusOn(leader), MIGRATION_STATUS.COMPLETED,
      'the pass continued from the stage it committed to COMPLETED');
    assert.equal(onLeader.filter((step) => step.read).every((step) => step.success), true,
      'every read of the driver was served by its own leading replica');
  } finally {
    raft.release();
    await group.dispose();
  }
});

// The real trigger on the node of `node`, every pass traced with its start
// reason and its answer.
function wireTrigger(node, coordinator, passes, cache) {
  const startedAt = Date.now();
  coordinator.systemTableCache = cache;
  const recover = coordinator.recoverMigrations.bind(coordinator);
  let reason = null;
  coordinator.recoverMigrations = async () => {
    const pass = {atMs: Date.now() - startedAt, reason};
    passes.push(pass);
    pass.answer = await recover().catch((error) => ({thrown: error.code ?? error.message}));
    return pass.answer;
  };
  const logger = {debug: (message, payload) => {
    if (message === TRIGGER_STARTED) reason = payload?.reason ?? null;
  }, error() {}, info() {}, warn() {}};
  const hosted = new TrackedServiceRegistry();
  hosted.set(node.replicaId, node);
  return wireMigrationRecoveryOnLeaderElection({logger, pressureGovernor: ALLOW,
    replicaConsensusEvents: {subscribe: (listener, kinds) =>
      hosted.subscribeConsensusObservations(listener, kinds)},
    sqlQueryEngine: {nodeId: node.nodeId, messageRouter: null, migrationCoordinator: coordinator,
      partitionServicesProvider: () => new Map([[node.replicaId, node]])}});
}

function partitionsCache() {
  const listeners = new Set();
  return {onCacheChange: (listener) => listeners.add(listener),
    offCacheChange: (listener) => listeners.delete(listener),
    change: (tableName) => listeners.forEach((listener) => listener(tableName, 'update', {}))};
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('admitted-alter-completes-without-external-event (in process): a fresh leader ' +
  'whose election log is not applied answers its LEADER_ELECTED pass ' +
  'ELECTION_LOG_NOT_APPLIED; its own progress wakes the pass that completes the ' +
  'migration; bursts of record writes and of partitions-row changes are coalesced',
{timeout: 150000}, async () => {
  const raft = createHeldRaftNetwork();
  const group = await formRecordGroup(raft, 'own-wake');
  const detachers = [];
  try {
    const [from, , to] = group.services;
    await settleGroupLeader(group, from);
    const trace = [];
    const passes = [];
    const cache = partitionsCache();
    const driver = coordinatorOn(to, () => to, trace);
    detachers.push(wireTrigger(to, driver.coordinator, passes, cache));
    await settle(200);
    const {committedIndex} = await freshLeaderBehindCommit(group, raft, {from, to,
      write: () => seedThrough(from, MIGRATION_ID, MIGRATION_STATUS.BACKFILL, 'own-wake-seed')});
    const electionPass = () => passes.find((pass) => pass.reason === 'leader_elected' &&
      pass.answer?.unavailable !== undefined);
    assert.equal(await group.waitFor(() => electionPass() !== undefined), true,
      'the LEADER_ELECTED pass ran on the fresh leader');
    const releasedAtMs = Date.now();
    raft.release();
    await openGroupWriteAdmission(group, to);
    assert.equal(await group.waitFor(() => statusOn(to) === MIGRATION_STATUS.COMPLETED), true,
      'the migration completes with no call from outside');
    const completedInMs = Date.now() - releasedAtMs;
    console.log(`# MEASURED passes ${JSON.stringify(passes)}; committedIndex ` +
      `${committedIndex}; completed ${completedInMs} ms after the release; trace ` +
      `${JSON.stringify(trace)}`);
    assert.equal(electionPass().answer.unavailable,
      OWNER_FACT_UNAVAILABLE_REASON.ELECTION_LOG_NOT_APPLIED,
      'the bare LEADER_ELECTED pass was answered ELECTION_LOG_NOT_APPLIED');
    const completing = passes.find((pass) =>
      pass.answer?.migrationIds?.includes(MIGRATION_ID));
    assert.notEqual(completing?.reason, 'leader_elected', 'a wake of its own progress drove it');

    await settle(1500);
    const beforeWrites = passes.length;
    const burstStartedAt = Date.now();
    for (let n = 0; n < 20; n += 1) {
      await seedThrough(to, `m-burst-${n}`, MIGRATION_STATUS.COMPLETED, `own-wake-burst-${n}`);
    }
    await settle(3000);
    const writePasses = passes.slice(beforeWrites);
    const writeSpanMs = Date.now() - burstStartedAt;
    const beforeRows = passes.length;
    const rowsStartedAt = Date.now();
    for (let n = 0; n < 50; n += 1) cache.change(TABLES.PARTITIONS);
    await settle(3000);
    const rowPasses = passes.slice(beforeRows);
    console.log(`# MEASURED 20 record writes: ${writePasses.length} passes in ${writeSpanMs} ms ` +
      `${JSON.stringify(writePasses.map(({atMs, reason}) => ({atMs, reason})))}; 50 ` +
      `partitions-row changes: ${rowPasses.length} passes in ${Date.now() - rowsStartedAt} ms ` +
      `${JSON.stringify(rowPasses.map(({atMs, reason}) => ({atMs, reason})))}`);
    const writesCoalesced = writePasses.length >= 1 &&
      writePasses.length <= Math.ceil(writeSpanMs / 1000) + 1;
    assert.equal(writesCoalesced, true,
      'record writes wake the driver, coalesced: about one pass per second');
    assert.equal(rowPasses.length >= 1 && rowPasses.length <= 2, true,
      'partitions-row changes coalesce into one pass');
  } finally {
    for (const detach of detachers) detach();
    raft.release();
    await group.dispose();
  }
});

// C5 at the stage's own consumer: a read answered UNAVAILABLE in the middle of
// an advance (the record's leadership moved after the stage's write) ends the
// pass; it is neither a failure nor an attempt record.
test('a read of its own state answered UNAVAILABLE after a stage write ends the pass ' +
  'with no FAILED and no attempt record', async () => {
  const harness = createCoordinatorHarness({tableId: TABLE_ID, migrations: [{
    migration_id: MIGRATION_ID, table_id: TABLE_ID, status: MIGRATION_STATUS.BACKFILL,
    current_stage: MIGRATION_STATUS.BACKFILL, migration_type: MIGRATION_TYPE.ADD_COLUMN,
    source_schema: seedParams(MIGRATION_ID, MIGRATION_STATUS.BACKFILL)[4],
    target_schema: seedParams(MIGRATION_ID, MIGRATION_STATUS.BACKFILL)[5]}]});
  const {sqlCore} = harness.coordinator;
  const replica = harness.ownStateReplica;
  const gateway = sqlCore.getControlPlaneSystemTableGateway();
  const read = gateway.readAuthoritativeRows.bind(gateway);
  let refuseNext = false;
  // The first read after the stage's write meets a replica that no longer leads.
  gateway.readAuthoritativeRows = async (...args) => {
    if (!refuseNext) return read(...args);
    refuseNext = false;
    replica.leads = false;
    try {
      return await read(...args);
    } finally {
      replica.leads = true;
    }
  };
  const execute = sqlCore.executeQuery.bind(sqlCore);
  sqlCore.executeQuery = async (sql, params, options) => {
    const answer = await execute(sql, params, options);
    if (sql === MIGRATION_SQL.UPDATE_MIGRATION_BY_ID) refuseNext = true;
    return answer;
  };
  const pass = await harness.coordinator.recoverMigrations();
  const row = harness.state.migrations[0];
  console.log(`# MEASURED pass ${JSON.stringify(pass)}; row ${JSON.stringify({
    status: row.status, error_message: row.error_message})}`);
  assert.equal(pass.unavailable, OWNER_FACT_UNAVAILABLE_REASON.NOT_LEADER,
    'the pass ends UNAVAILABLE');
  assert.equal(row.status, MIGRATION_STATUS.BACKFILL_COMPLETE, 'the stage\'s write is kept');
  assert.equal(row.error_message ?? null, null, 'no attempt record, no failure');
});

// Mutant m11 witness: OWN_STATE_UNAVAILABLE inside step retry loops
// (runPartitionOperationWithRetry and executeCutoverStage) aborts immediately
// on attempt 1 without retrying, without writing attempt records, and without
// logging wait_bound_spent.
test('OWN_STATE_UNAVAILABLE is never retried in partition or cutover step loops', async () => {
  const unavailableError = () => Object.assign(
    new Error('Migration own state unavailable: owner_fact_not_leader'),
    {code: MIGRATION_ERROR_CODE.OWN_STATE_UNAVAILABLE, reason: 'owner_fact_not_leader'},
  );
  const errors = [];
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message, context) => errors.push({message, context}),
  };
  const harness = createCoordinatorHarness({
    tableId: TABLE_ID,
    logger,
    migrations: [{
      migration_id: 'm-unavail-loop',
      table_id: TABLE_ID,
      status: MIGRATION_STATUS.CUTOVER_PENDING,
      current_stage: MIGRATION_STATUS.CUTOVER_PENDING,
      migration_type: MIGRATION_TYPE.ADD_COLUMN,
      source_schema: seedParams('m-unavail-loop', MIGRATION_STATUS.CUTOVER_PENDING)[4],
      target_schema: seedParams('m-unavail-loop', MIGRATION_STATUS.CUTOVER_PENDING)[5],
    }],
    partitionMigrations: [{
      migration_id: 'm-unavail-loop',
      partition_id: `${TABLE_ID}-p1`,
      status: MIGRATION_STATUS.PENDING,
      retry_count: 0,
      error_message: null,
      updated_at: 1,
    }],
  });
  harness.coordinator.buildExponentialBackoffDelay = () => 0;

  // 1. Partition step retry loop
  let partitionCalls = 0;
  await assert.rejects(
    () => harness.coordinator.runPartitionOperationWithRetry({
      partitionRow: {...harness.state.partitionMigrations[0]},
      timeoutBudget: null,
      operation: async () => {
        partitionCalls += 1;
        throw unavailableError();
      },
    }),
    (error) => error?.code === MIGRATION_ERROR_CODE.OWN_STATE_UNAVAILABLE,
  );
  assert.equal(partitionCalls, 1, 'partition retry loop stops on first OWN_STATE_UNAVAILABLE');
  assert.equal(harness.state.partitionMigrations[0].retry_count, 0,
    'no partition attempt recorded on OWN_STATE_UNAVAILABLE');
  assert.equal(harness.state.partitionMigrations[0].error_message, null,
    'no partition error recorded on OWN_STATE_UNAVAILABLE');

  // 2. Cutover retry loop
  let cutoverCalls = 0;
  harness.coordinator.cutoverCatalog = async () => {
    cutoverCalls += 1;
    throw unavailableError();
  };
  await assert.rejects(
    () => harness.coordinator.executeCutoverStage(harness.state.migrations[0], null),
    (error) => error?.code === MIGRATION_ERROR_CODE.OWN_STATE_UNAVAILABLE,
  );
  assert.equal(cutoverCalls, 1, 'cutover retry loop stops on first OWN_STATE_UNAVAILABLE');
  assert.equal(harness.state.migrations[0].error_message ?? null, null,
    'no migration attempt recorded on OWN_STATE_UNAVAILABLE');
  assert.equal(errors.filter((e) => e.context?.event === WAIT_BOUND_SPENT_EVENT).length, 0,
    'no wait_bound_spent ERROR logged for OWN_STATE_UNAVAILABLE');
});

// Outage storm elimination witness: repeated recovery passes against an
// unchanged unreachable partition perform zero redundant replicated writes and
// emit zero repeated ERROR logs, then record once if the failure reason changes
// and complete immediately when availability returns.
test('repeated recovery passes during an unchanged partition outage skip redundant writes ' +
  'and repeated ERROR logs, update on changed error, and complete when reachable', async () => {
  let partitionError = 'journey: partition unreachable';
  let reachable = false;
  const errors = [];
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error: (message, context) => errors.push({message, context}),
  };
  const migrationId = `m-outage-dedup-${Date.now()}`;
  const harness = createCoordinatorHarness({
    tableId: TABLE_ID,
    logger,
    executeOnPartition: async () => (reachable ?
      {success: true, rows: [], changes: 0} :
      {success: false, error: partitionError}),
    migrations: [{
      migration_id: migrationId,
      table_id: TABLE_ID,
      status: MIGRATION_STATUS.DUAL_WRITE,
      current_stage: MIGRATION_STATUS.DUAL_WRITE,
      migration_type: MIGRATION_TYPE.ADD_COLUMN,
      source_schema: seedParams(migrationId, MIGRATION_STATUS.DUAL_WRITE)[4],
      target_schema: JSON.stringify({
        schema: {columns: [...createInitialSchema().columns, {name: 'col_1', type: 'TEXT'}]},
        alterSpec: {
          migrationType: MIGRATION_TYPE.ADD_COLUMN,
          columnName: 'col_1',
          sql: 'ALTER TABLE users ADD COLUMN col_1 TEXT',
        },
      }),
      error_message: null,
      active_lane_key: TABLE_ID,
    }],
    partitionMigrations: [{
      migration_id: migrationId,
      partition_id: `${TABLE_ID}-p1`,
      status: MIGRATION_STATUS.PENDING,
      retry_count: 0,
      error_message: null,
      updated_at: 1,
    }],
  });
  harness.coordinator.buildExponentialBackoffDelay = () => 0;

  let migrationUpdates = 0;
  let partitionUpdates = 0;
  const baseExec = harness.coordinator.sqlCore.executeQuery;
  harness.coordinator.sqlCore.executeQuery = async (sql, params, options) => {
    if (sql === MIGRATION_SQL.UPDATE_MIGRATION_BY_ID) migrationUpdates += 1;
    if (sql === MIGRATION_SQL.UPDATE_PARTITION_MIGRATION_BY_PK) partitionUpdates += 1;
    return baseExec(sql, params, options);
  };

  // Pass 1: initial failure writes durable attempt state and logs ERROR once.
  const pass1 = await harness.coordinator.recoverMigrations();
  assert.equal(pass1.remainingNonTerminal, 1);
  assert.equal(pass1.progressed, false);
  const writesAfterPass1 = {migrationUpdates, partitionUpdates};
  const errorsAfterPass1 = errors.length;
  assert.equal(writesAfterPass1.migrationUpdates, 1, 'pass 1 records attempt once');
  assert.equal(
    errors.filter((e) => e.context?.code === MIGRATION_LOG_CODE.STAGE_ATTEMPT_FAILED).length,
    1,
    'pass 1 logs STAGE_ATTEMPT_FAILED once at error',
  );
  assert.equal(
    errors.filter((e) => e.context?.event === WAIT_BOUND_SPENT_EVENT).length,
    1,
    'pass 1 logs wait_bound_spent once at error',
  );

  // Passes 2..5: unchanged failure -> ZERO writes, ZERO ERROR logs.
  for (let pass = 2; pass <= 5; pass += 1) {
    const res = await harness.coordinator.recoverMigrations();
    assert.equal(res.remainingNonTerminal, 1);
    assert.equal(res.progressed, false);
  }
  assert.equal(migrationUpdates, writesAfterPass1.migrationUpdates,
    'zero redundant schema_migrations writes during unchanged outage');
  assert.equal(partitionUpdates, writesAfterPass1.partitionUpdates,
    'zero redundant schema_migration_partitions writes during unchanged outage');
  assert.equal(errors.length, errorsAfterPass1,
    'zero repeated ERROR logs during unchanged outage');

  // Changed error reason -> writes once and logs once, then quiet again.
  partitionError = 'journey: disk full';
  await harness.coordinator.recoverMigrations();
  assert.equal(migrationUpdates, writesAfterPass1.migrationUpdates + 1,
    'changed failure error updates schema_migrations once');
  assert.equal(partitionUpdates, writesAfterPass1.partitionUpdates + 1,
    'changed failure error updates schema_migration_partitions once');
  assert.equal(harness.state.migrations[0].error_message, 'journey: disk full');
  const errorsAfterChange = errors.length;
  assert.ok(errorsAfterChange > errorsAfterPass1, 'changed failure emits new ERROR');

  await harness.coordinator.recoverMigrations();
  assert.equal(errors.length, errorsAfterChange, 'repeat of new error emits zero extra ERRORs');

  // Availability returns -> completes in one pass with remainingNonTerminal === 0.
  reachable = true;
  const recovered = await harness.coordinator.recoverMigrations();
  assert.equal(recovered.remainingNonTerminal, 0);
  assert.equal(recovered.progressed, true);
  assert.equal(harness.state.migrations[0].status, MIGRATION_STATUS.COMPLETED);
});
