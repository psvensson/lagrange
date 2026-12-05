/**
 * Quest migration-advance-cas-and-exactly-once-steps: the coordinator's side.
 *
 * - Every stage transition is a compare-and-set on the status it was decided
 *   from, decided by the answer's applied count; a transition that applied no
 *   row re-reads the migration: the same transition already made counts as
 *   done, anything else is the typed MIGRATION_STAGE_TRANSITION_SUPERSEDED,
 *   which the advance loop never converts into FAILED. An answer without a
 *   count is not an observation (the re-read decides).
 * - Every partition ALTER of a migration is delivered
 *   under the deterministic entry id
 *   `schema-migration:<migrationId>:<partitionId>:<operation>`.
 * - A DDL step is successful when its answer says so: a settled ALTER answers
 *   a present count of zero.
 *
 * REAL: MigrationCoordinator (transitions, advance loop, dual-write stage,
 * cutover stage). SUBSTITUTED: the control-plane write path and the
 * partition executor (migration-coordinator-core-harness.js), whose
 * schema_migrations UPDATE answers the engine's affectedRows for
 * `... AND status = ?`; the other advancer is a harness hook that moves the
 * migration's row before the UPDATE applies.
 */

import {test} from '../../src/test-helpers/tap.js';
import {
  MIGRATION_DEFAULT,
  MIGRATION_ERROR_CODE,
  MIGRATION_STATUS,
  MIGRATION_TYPE,
} from '../../src/migration/migration-constants.js';
import {MIGRATION_SQL} from '../../src/migration/migration-coordinator.js';
import {
  createAlterSpec,
  createCoordinatorHarness,
} from './migration-coordinator-core-harness.js';

// The wire value, not the constant: an absent constant must not equal an absent code.
const SUPERSEDED_CODE = 'MIGRATION_STAGE_TRANSITION_SUPERSEDED';
const PARTITIONS = [
  {partition_id: 'table-1-p1', table_id: 'table-1'},
  {partition_id: 'table-1-p2', table_id: 'table-1'},
];
const DECIDED_FROM_PENDING = Object.freeze({decidedFromStatus: MIGRATION_STATUS.PENDING});
// The advance loop's stage record: its name and the statuses a migration is in while it runs.
const DUAL_WRITE_STAGE = Object.freeze({name: 'dual_write',
  statuses: Object.freeze([MIGRATION_STATUS.PENDING, MIGRATION_STATUS.DUAL_WRITE])});
const NOT_RECORDED_CODE = 'MIGRATION_ADVANCE_FAILURE_NOT_RECORDED';
const UNRECORDED_CODE = 'MIGRATION_ADVANCE_FAILURE_UNRECORDED';
const SETTLED_ALTER_ANSWER = Object.freeze({success: true, rows: [], changes: 0,
  settledReplay: 'applied-outcome-retained'});

async function pendingMigration(options = {}) {
  const harness = createCoordinatorHarness({partitions: PARTITIONS, ...options});
  harness.coordinator.buildExponentialBackoffDelay = () => 0;
  const migrationId = await harness.coordinator.initiateMigration(
    harness.tableId, createAlterSpec(MIGRATION_TYPE.ADD_COLUMN, 1));
  return {...harness, migrationId};
}

const statusOf = (harness) => harness.state.migrations
  .find((row) => row.migration_id === harness.migrationId).status;

// The other advancer's transition lands before this advancer's UPDATE applies.
function otherAdvancerMoves(harness, toStatus, whenNextIs = null) {
  let moved = false;
  harness.hook.beforeMigrationUpdate = (state, params) => {
    if (moved || (whenNextIs !== null && params[0] !== whenNextIs)) return;
    moved = true;
    const row = state.migrations.find((entry) => entry.migration_id === params[6]);
    row.status = toStatus;
    row.current_stage = toStatus;
  };
}

async function pendingMigrationWithHook(options = {}) {
  const hook = {beforeMigrationUpdate: null};
  const harness = await pendingMigration({
    ...options, beforeMigrationUpdate: (...args) => hook.beforeMigrationUpdate?.(...args)});
  return {...harness, hook};
}

async function outcomeOf(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

test('the stage transition is a compare-and-set on the status it was decided from', async (t) => {
  t.match(MIGRATION_SQL.UPDATE_MIGRATION_BY_ID, /WHERE migration_id = \? AND status = \?$/u,
    'the UPDATE names the status');
  const harness = await pendingMigrationWithHook();
  let updateParams = null;
  harness.hook.beforeMigrationUpdate = (_state, params) => {
    updateParams = params;
  };
  await harness.coordinator.transitionMigrationStage(harness.migrationId,
    MIGRATION_STATUS.DUAL_WRITE, 'witness', {decidedFromStatus: MIGRATION_STATUS.PENDING});
  t.equal(updateParams[5], harness.tableId, 'the lane is written with the status (held)');
  t.equal(updateParams[6], harness.migrationId, 'for this migration');
  t.equal(updateParams[7], MIGRATION_STATUS.PENDING, 'from the status it was decided from');
  t.equal(statusOf(harness), MIGRATION_STATUS.DUAL_WRITE, 'applied');
  t.end();
});

test('a transition that applied no row because another advancer made the ' +
  'same transition counts as done', async (t) => {
  const harness = await pendingMigrationWithHook();
  otherAdvancerMoves(harness, MIGRATION_STATUS.DUAL_WRITE);
  const error = await outcomeOf(harness.coordinator.transitionMigrationStage(
    harness.migrationId, MIGRATION_STATUS.DUAL_WRITE, 'witness', DECIDED_FROM_PENDING));
  t.equal(error, null, `no error: ${error?.message}`);
  t.equal(statusOf(harness), MIGRATION_STATUS.DUAL_WRITE, 'DUAL_WRITE');
  t.end();
});

test('a transition that applied no row because the migration moved on is the ' +
  'typed superseded outcome and the row is not overwritten', async (t) => {
  for (const moved of [MIGRATION_STATUS.COMPLETED, MIGRATION_STATUS.FAILED,
    MIGRATION_STATUS.BACKFILL]) {
    const harness = await pendingMigrationWithHook();
    otherAdvancerMoves(harness, moved);
    const error = await outcomeOf(harness.coordinator.transitionMigrationStage(
      harness.migrationId, MIGRATION_STATUS.DUAL_WRITE, 'witness', DECIDED_FROM_PENDING));
    t.equal(error?.code, SUPERSEDED_CODE,
      `${moved}: typed superseded: ${error?.message}`);
    t.equal(statusOf(harness), moved, `${moved}: the row is not overwritten`);
  }
  t.equal(MIGRATION_ERROR_CODE.STAGE_TRANSITION_SUPERSEDED, SUPERSEDED_CODE,
    'the named code is the migration error owner\'s');
  t.end();
});

test('an answer without a count is not an observation: the re-read decides', async (t) => {
  const withoutCount = async (applies) => {
    const harness = await pendingMigrationWithHook();
    const {sqlCore} = harness.coordinator;
    const executeQuery = sqlCore.executeQuery.bind(sqlCore);
    sqlCore.executeQuery = async (sql, params, options) => {
      if (sql !== MIGRATION_SQL.UPDATE_MIGRATION_BY_ID) {
        return executeQuery(sql, params, options);
      }
      if (applies) await executeQuery(sql, params, options);
      return {success: true};
    };
    const error = await outcomeOf(harness.coordinator.transitionMigrationStage(
      harness.migrationId, MIGRATION_STATUS.DUAL_WRITE, 'witness', DECIDED_FROM_PENDING));
    return {error, status: statusOf(harness)};
  };
  const applied = await withoutCount(true);
  t.equal(applied.error, null, `row at the next stage: done: ${applied.error?.message}`);
  t.equal(applied.status, MIGRATION_STATUS.DUAL_WRITE, 'applied');
  const unapplied = await withoutCount(false);
  t.equal(unapplied.error?.code, SUPERSEDED_CODE,
    'row not at the next stage: superseded');
  t.end();
});

test('the advance loop stops on a superseded transition without marking the ' +
  'migration FAILED, and does no further work', async (t) => {
  // A terminal status and a live one: the migration is not FAILED over either.
  for (const moved of [MIGRATION_STATUS.COMPLETED, MIGRATION_STATUS.DUAL_WRITE_COMPLETE]) {
    const partitionCalls = [];
    const harness = await pendingMigrationWithHook({
      executeOnPartition: async (...args) => {
        partitionCalls.push(args[1]);
        return SETTLED_ALTER_ANSWER;
      }});
    otherAdvancerMoves(harness, moved);
    const answer = await harness.coordinator.advanceMigration(harness.migrationId);
    t.equal(statusOf(harness), moved, `${moved}: not FAILED, not overwritten`);
    t.equal(answer.status, moved, `${moved}: the advancer answers the live status`);
    t.same(partitionCalls, [], `${moved}: no partition work after the superseded transition`);
  }
  t.end();
});

// The other advancer's transition lands before this advancer's attempt record
// (the same-status UPDATE) applies.
function otherAdvancerMovesBeforeAttempt(harness, toStatus) {
  let moved = false;
  harness.hook.beforeMigrationUpdate = (state, params) => {
    if (moved || params[0] !== params[7]) return;
    moved = true;
    setRow(harness, toStatus);
  };
}

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned a FAILED record decided from a post-DUAL_WRITE status. A
// migration that has entered DUAL_WRITE is never FAILED; the superseded record
// is now its attempt record.
test('a failure record that is itself superseded does not throw out of the ' +
  'advance loop and leaves the migration as the other advancer moved it', async (t) => {
  const harness = await pendingMigrationWithHook({
    executeOnPartition: async () => ({success: false, error: 'partition apply failed'})});
  otherAdvancerMovesBeforeAttempt(harness, MIGRATION_STATUS.BACKFILL);
  const error = await outcomeOf(harness.coordinator.advanceMigration(harness.migrationId));
  t.equal(error, null, `the advancer stops quietly: ${error?.message}`);
  t.equal(statusOf(harness), MIGRATION_STATUS.BACKFILL, 'the row is not overwritten');
  t.end();
});

// supersedes-sealed-properties: this test pinned the BEGIN/COMMIT cutover
// committing before a superseded COMPLETED ('a cutover whose COMPLETED
// transition is superseded is not retried', beginCount 1). The cutover's
// decision is now the catalog compare-and-set and COMPLETED is only its
// record, written after this advancer observed the decision.
test('COMPLETED is recorded only from an observed catalog decision; a ' +
  'superseded record is not retried', async (t) => {
  const refused = await pendingMigrationWithHook({
    catalogRefusals: MIGRATION_DEFAULT.MAX_RETRY_COUNT + 1});
  await refused.coordinator.transitionMigrationStage(refused.migrationId,
    MIGRATION_STATUS.CUTOVER_PENDING, 'witness', DECIDED_FROM_PENDING);
  const sourceBytes = refused.state.tables[0].schema_definition;
  await refused.coordinator.executeCutoverStage({...refused.state.migrations[0]}, null);
  t.equal(statusOf(refused), MIGRATION_STATUS.CUTOVER_PENDING,
    'no decision observed: no COMPLETED, and never FAILED');
  t.equal(refused.state.migrations[0].error_message, 'catalog write refused',
    'the spent attempt is recorded with its error');
  t.equal(refused.state.tables[0].schema_definition, sourceBytes, 'the catalog is unchanged');

  const harness = await pendingMigrationWithHook();
  await harness.coordinator.transitionMigrationStage(harness.migrationId,
    MIGRATION_STATUS.CUTOVER_PENDING, 'witness', DECIDED_FROM_PENDING);
  otherAdvancerMoves(harness, MIGRATION_STATUS.FAILED, MIGRATION_STATUS.COMPLETED);
  const row = harness.state.migrations[0];
  const error = await outcomeOf(
    harness.coordinator.executeCutoverStage({...row}, null));
  t.equal(error?.code, SUPERSEDED_CODE,
    `the typed outcome leaves the cutover: ${error?.message}`);
  t.equal(harness.state.catalogUpdateCount, 1, 'the catalog compare-and-set ran once');
  t.equal(statusOf(harness), MIGRATION_STATUS.FAILED, 'the row is not overwritten');
  t.end();
});

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned distinct entry ids for the forward ALTER and the rollback
// ALTER. Cancellation and rollback are deleted; only the forward step's entry
// id remains.
test('every partition ALTER is delivered under the migration step\'s ' +
  'deterministic entry id', async (t) => {
  const deliveries = [];
  const harness = await pendingMigrationWithHook({
    executeOnPartition: async (partitionId, sql, _params, _forRead, _leader, _group,
      executionOptions) => {
      deliveries.push({entryId: executionOptions?.entryId, partitionId, sql});
      return SETTLED_ALTER_ANSWER;
    }});
  await harness.coordinator.executeDualWriteStage(
    harness.state.migrations[0], null);
  const id = harness.migrationId;
  t.same(deliveries.map((delivery) => delivery.entryId), [
    `schema-migration:${id}:table-1-p1:alter`,
    `schema-migration:${id}:table-1-p2:alter`,
  ], 'the ALTERs of both partitions');
  t.end();
});

test('a partition row\'s step is a compare-and-set on the status it was decided ' +
  'from: the same step already recorded is done, anything else is the typed ' +
  'superseded outcome, and a backward step is refused unwritten', async (t) => {
  t.match(MIGRATION_SQL.UPDATE_PARTITION_MIGRATION_BY_PK,
    /WHERE migration_id = \? AND partition_id = \? AND status = \?$/u,
    'the UPDATE names the status');
  const harness = await pendingMigrationWithHook();
  const [p1, p2] = harness.state.partitionMigrations;
  const snapshot = {...p1};
  p1.status = MIGRATION_STATUS.DUAL_WRITE;
  const done = await outcomeOf(harness.coordinator.recordPartitionMigrationStep(
    snapshot, MIGRATION_STATUS.DUAL_WRITE, {errorMessage: null, retryCount: 0}));
  t.equal(done, null, `recorded by another advancer: done: ${done?.message}`);
  const before = JSON.stringify(harness.state.partitionMigrations);
  const superseded = await outcomeOf(harness.coordinator.recordPartitionMigrationStep(
    snapshot, MIGRATION_STATUS.PENDING, {errorMessage: 'stale failure', retryCount: 1}));
  t.equal(superseded?.code, SUPERSEDED_CODE,
    `a stale attempt record is superseded: ${superseded?.message}`);
  const backward = await outcomeOf(harness.coordinator.recordPartitionMigrationStep(
    {...p1}, MIGRATION_STATUS.PENDING, {errorMessage: null, retryCount: 0}));
  t.match(backward?.message, /^Invalid migration stage transition: /u,
    `a backward step is refused: ${backward?.message}`);
  t.equal(JSON.stringify(harness.state.partitionMigrations), before, 'nothing written');
  let calls = 0;
  const failing = await outcomeOf(harness.coordinator.runPartitionOperationWithRetry({
    partitionRow: {...p2},
    timeoutBudget: null,
    operation: async () => {
      calls += 1;
      throw Object.assign(new Error('moved by another advancer'), {code: SUPERSEDED_CODE});
    },
  }));
  t.equal(failing?.code, SUPERSEDED_CODE, 'a superseded step leaves the retry loop');
  t.same({calls, retryCount: harness.state.partitionMigrations[1].retry_count},
    {calls: 1, retryCount: 0}, 'it is neither retried nor recorded as an attempt');
  t.end();
});

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned FAILED after a refused ALTER at DUAL_WRITE. The refusal is
// now the migration's attempt record, and no partition records the step.
test('a DDL step is successful when its answer says so: a settled ALTER ' +
  'answers a present count of zero and is not a failure', async (t) => {
  const harness = await pendingMigrationWithHook({
    executeOnPartition: async () => SETTLED_ALTER_ANSWER});
  await harness.coordinator.executeDualWriteStage(harness.state.migrations[0], null);
  t.equal(statusOf(harness), MIGRATION_STATUS.DUAL_WRITE_COMPLETE,
    'the dual-write stage completed on a changes:0 answer');
  t.same(harness.state.partitionMigrations.map((row) => row.status),
    [MIGRATION_STATUS.DUAL_WRITE, MIGRATION_STATUS.DUAL_WRITE],
    'every partition step is recorded');
  const failing = await pendingMigrationWithHook({
    executeOnPartition: async () => ({success: false, error: 'refused', changes: 1})});
  await failing.coordinator.advanceMigration(failing.migrationId);
  t.equal(failing.state.migrations[0].error_message, 'refused',
    'an answer that does not say success is a failure whatever its count');
  t.same(failing.state.partitionMigrations.map((row) => row.status),
    [MIGRATION_STATUS.PENDING, MIGRATION_STATUS.PENDING],
    'and is recorded as no partition\'s step');
  t.end();
});

function setRow(harness, status) {
  const row = harness.state.migrations.find(
    (entry) => entry.migration_id === harness.migrationId);
  row.status = status;
  row.current_stage = status;
}

test('a transition decided from a status the migration has left is the typed ' +
  'superseded outcome, not an invalid-transition failure', async (t) => {
  // A slow advancer in DUAL_WRITE reaches DUAL_WRITE_COMPLETE after another
  // advancer moved the migration to BACKFILL: backfill -> dual_write_complete
  // is not a transition anyone decided.
  const harness = await pendingMigrationWithHook();
  setRow(harness, MIGRATION_STATUS.BACKFILL);
  const error = await outcomeOf(harness.coordinator.transitionMigrationStage(
    harness.migrationId, MIGRATION_STATUS.DUAL_WRITE_COMPLETE, 'witness',
    {decidedFromStatus: MIGRATION_STATUS.DUAL_WRITE}));
  t.equal(error?.code, SUPERSEDED_CODE, `typed superseded: ${error?.message}`);
  t.equal(statusOf(harness), MIGRATION_STATUS.BACKFILL, 'the row is not overwritten');
  t.end();
});

test('the monotonic check runs against the status the transition was decided ' +
  'from; a pair that is not a transition stays an untyped invariant error', async (t) => {
  const harness = await pendingMigrationWithHook();
  const error = await outcomeOf(harness.coordinator.transitionMigrationStage(
    harness.migrationId, MIGRATION_STATUS.DUAL_WRITE, 'witness',
    {decidedFromStatus: MIGRATION_STATUS.COMPLETED}));
  t.match(error?.message, /^Invalid migration stage transition: completed -> dual_write$/u,
    `refused: ${error?.message}`);
  t.not(error?.code, SUPERSEDED_CODE, 'not the superseded outcome');
  t.equal(statusOf(harness), MIGRATION_STATUS.PENDING, 'nothing written');
  t.end();
});

test('a failure in this advancer\'s stage does not fail a migration another ' +
  'advancer has moved to a later stage', async (t) => {
  const moved = [];
  const harness = await pendingMigrationWithHook({
    executeOnPartition: async () => {
      if (moved.length === 0) {
        moved.push(true);
        setRow(harness, MIGRATION_STATUS.BACKFILL);
      }
      return {success: false, error: 'partition apply failed'};
    }});
  const answer = await harness.coordinator.advanceMigration(harness.migrationId);
  t.equal(statusOf(harness), MIGRATION_STATUS.BACKFILL,
    'the migration stays where the other advancer moved it');
  t.equal(answer.status, MIGRATION_STATUS.BACKFILL, 'the advancer answers the live status');
  t.end();
});

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned an unpersisted FAILED transition after DUAL_WRITE. The
// record that fails to persist is now the attempt record; the typed unrecorded
// outcome is unchanged.
test('a failure persisting the failure\'s record is not swallowed: the advance ' +
  'rejects typed, with the stage\'s failure as the cause and the write error named', async (t) => {
  const harness = await pendingMigrationWithHook({
    executeOnPartition: async () => ({success: false, error: 'partition apply failed'})});
  harness.hook.beforeMigrationUpdate = (_state, params) => {
    // The attempt record: the same-status UPDATE.
    if (params[0] === params[7]) throw new Error('control plane unavailable');
  };
  const error = await outcomeOf(harness.coordinator.advanceMigration(harness.migrationId));
  t.equal(error?.code, UNRECORDED_CODE, `typed: ${error?.message}`);
  t.match(error?.message, /control plane unavailable/u, 'the write error is named');
  t.match(error?.cause?.message, /partition apply failed/u, 'the stage\'s failure is the cause');
  t.end();
});

test('a superseded outcome is never turned into FAILED, even while the migration ' +
  'is still in the failing stage\'s statuses', async (t) => {
  const harness = await pendingMigrationWithHook();
  const superseded = Object.assign(new Error('moved by another advancer'),
    {code: SUPERSEDED_CODE});
  await harness.coordinator.markAdvanceFailed(harness.migrationId, superseded,
    DUAL_WRITE_STAGE);
  t.equal(statusOf(harness), MIGRATION_STATUS.PENDING, 'the migration is left as it is');
  const own = new Error('partition apply failed');
  await harness.coordinator.markAdvanceFailed(harness.migrationId, own,
    DUAL_WRITE_STAGE);
  t.equal(statusOf(harness), MIGRATION_STATUS.FAILED,
    'control: an own failure in the stage fails it');
  t.equal(harness.state.migrations[0].error_message, 'partition apply failed',
    'with the failure\'s own message');
  t.end();
});

// The nth read of the migration that finds the row at `atStatus` fails.
function failReadOnce(harness, atStatus, moveOnTo, nth = 1) {
  const {sqlCore} = harness.coordinator;
  const executeQuery = sqlCore.executeQuery.bind(sqlCore);
  let failed = false;
  let matching = 0;
  sqlCore.executeQuery = async (sql, params, options) => {
    if (!failed && sql === MIGRATION_SQL.SELECT_MIGRATION_BY_ID &&
        statusOf(harness) === atStatus && ++matching === nth) {
      failed = true;
      if (moveOnTo !== null) setRow(harness, moveOnTo);
      throw new Error(`injected read failure at ${atStatus}`);
    }
    return executeQuery(sql, params, options);
  };
}

function skipPartitionUpdates(harness, status) {
  const {sqlCore} = harness.coordinator;
  const executeQuery = sqlCore.executeQuery.bind(sqlCore);
  sqlCore.executeQuery = async (sql, params, options) => (
    sql === MIGRATION_SQL.UPDATE_PARTITION_MIGRATION_BY_PK && params[0] === status ?
      {success: true, affectedRows: 1} : executeQuery(sql, params, options));
}

// One advancer alone, every partition step answering settled, reads answering
// no rows.
// `failReadAtStatus`: the `failReadNth` read of the migration that finds the row
// at that status fails; `moveOnAtFailedRead` is the status another advancer has
// moved the row to by then. `skipPartitionStatus`: the partition rows never take
// that status, so the stage that sets it returns without its last transition.
async function advanceAlone({failUpdateTo = null,
  failReadAtStatus = null, failReadNth = 1, moveOnAtFailedRead = null,
  skipPartitionStatus = null, logger = undefined} = {}) {
  const harness = await pendingMigrationWithHook({
    ...(logger ? {logger} : {}),
    executeOnPartition: async (_partitionId, _sql, _params, forRead) => (
      forRead ? {success: true, rows: []} : SETTLED_ALTER_ANSWER)});
  harness.hook.beforeMigrationUpdate = (_state, params) => {
    if (failUpdateTo !== null && params[0] === failUpdateTo) {
      throw new Error(`injected persistence failure writing ${failUpdateTo}`);
    }
  };
  if (skipPartitionStatus !== null) skipPartitionUpdates(harness, skipPartitionStatus);
  if (failReadAtStatus !== null) {
    failReadOnce(harness, failReadAtStatus, moveOnAtFailedRead, failReadNth);
  }
  const error = await outcomeOf(harness.coordinator.advanceMigration(harness.migrationId));
  return {error, harness, row: harness.state.migrations[0]};
}

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned FAILED in every stage. FAILED is now written only from
// PENDING; from DUAL_WRITE on the failure is the attempt record and the status
// is kept.
test('one advancer alone whose first transition of a stage fails to persist ' +
  'ends FAILED from PENDING and, from DUAL_WRITE on, keeps its status with the ' +
  'failure\'s own message as its attempt record', async (t) => {
  for (const [firstTransition, recorded] of [
    [MIGRATION_STATUS.DUAL_WRITE, MIGRATION_STATUS.FAILED],
    [MIGRATION_STATUS.BACKFILL, MIGRATION_STATUS.DUAL_WRITE_COMPLETE],
    [MIGRATION_STATUS.CUTOVER_PENDING, MIGRATION_STATUS.BACKFILL_COMPLETE]]) {
    const {error, row} = await advanceAlone({failUpdateTo: firstTransition});
    t.equal(error, null, `${firstTransition}: the advance answers: ${error?.message}`);
    t.equal(row.status, recorded, `${firstTransition}: ${recorded}`);
    t.equal(row.error_message, `injected persistence failure writing ${firstTransition}`,
      `${firstTransition}: the failure's own message`);
  }
  t.end();
});

function captureWarnings() {
  const warnings = [];
  const logger = {debug() {}, error() {}, info() {},
    warn: (message, payload) => warnings.push({message, payload})};
  return {logger, warnings};
}

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned FAILED at every stage boundary. From DUAL_WRITE on the read
// failure is now the attempt record and the status is kept.
test('one advancer alone whose read of the migration fails between two stages ' +
  'keeps the status with the read failure\'s own message as its attempt record, ' +
  'at every stage boundary', async (t) => {
  for (const boundary of [MIGRATION_STATUS.DUAL_WRITE_COMPLETE,
    MIGRATION_STATUS.BACKFILL_COMPLETE]) {
    const {error, row} = await advanceAlone({failReadAtStatus: boundary});
    t.equal(error, null, `${boundary}: the advance answers: ${error?.message}`);
    t.equal(row.status, boundary, `${boundary}: not FAILED`);
    t.equal(row.error_message, `injected read failure at ${boundary}`,
      `${boundary}: the failure's own message`);
  }
  t.end();
});

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned FAILED after a read failure inside a stage. From DUAL_WRITE
// on it is now the attempt record and the status is kept.
test('one advancer alone whose read of the migration fails inside a stage, after ' +
  'its entry transition, keeps the status with the read failure\'s own message ' +
  'as its attempt record', async (t) => {
  for (const working of [MIGRATION_STATUS.DUAL_WRITE, MIGRATION_STATUS.BACKFILL]) {
    const {error, row} = await advanceAlone({failReadAtStatus: working});
    t.equal(error, null, `${working}: the advance answers: ${error?.message}`);
    t.equal(row.status, working, `${working}: not FAILED`);
    t.equal(row.error_message, `injected read failure at ${working}`,
      `${working}: the failure's own message`);
  }
  t.end();
});

// supersedes-sealed-properties: CUTOVER_PENDING was a working status of the
// test above, ending FAILED. Under owner ruling 4 a failure at CUTOVER_PENDING
// is a retried, recorded attempt and the migration is recovered forward.
test('one advancer alone whose read of the migration fails inside the cutover ' +
  'stage retries it and completes, never FAILED', async (t) => {
  const {error, row} = await advanceAlone({
    failReadAtStatus: MIGRATION_STATUS.CUTOVER_PENDING});
  t.equal(error, null, `the advance answers: ${error?.message}`);
  t.equal(row.status, MIGRATION_STATUS.COMPLETED, 'retried and completed');
  t.end();
});

test('a read failure between stages while another advancer has moved the migration ' +
  'on is a proven supersession: logged once, the winner\'s status kept', async (t) => {
  const {logger, warnings} = captureWarnings();
  const {error, harness, row} = await advanceAlone({logger,
    failReadAtStatus: MIGRATION_STATUS.DUAL_WRITE_COMPLETE,
    moveOnAtFailedRead: MIGRATION_STATUS.BACKFILL});
  t.equal(error, null, `the advance answers: ${error?.message}`);
  t.equal(row.status, MIGRATION_STATUS.BACKFILL, 'the winner\'s status is kept');
  t.equal(warnings.length, 1, 'one warning');
  t.equal(warnings[0]?.message, 'Schema migration advance failure not recorded', 'the message');
  t.same(warnings[0]?.payload, {code: NOT_RECORDED_CODE, migration_id: harness.migrationId,
    stage: 'dual_write_to_backfill', live_status: MIGRATION_STATUS.BACKFILL,
    failure: 'injected read failure at dual_write_complete'},
  'code, id, stage, live status, failure text');
  t.end();
});

test('a failure of a stage another advancer has moved on from is logged once ' +
  'and the winner\'s status is kept', async (t) => {
  const {logger, warnings} = captureWarnings();
  const harness = await pendingMigrationWithHook({logger});
  await harness.coordinator.markAdvanceFailed(harness.migrationId,
    new Error('partition apply failed'),
    {name: 'dual_write', statuses: [MIGRATION_STATUS.PENDING, MIGRATION_STATUS.DUAL_WRITE]});
  t.equal(statusOf(harness), MIGRATION_STATUS.FAILED, 'control: in the stage, it fails');
  const moved = await pendingMigrationWithHook({logger});
  setRow(moved, MIGRATION_STATUS.CUTOVER_PENDING);
  await moved.coordinator.markAdvanceFailed(moved.migrationId,
    new Error('partition apply failed'), DUAL_WRITE_STAGE);
  t.equal(statusOf(moved), MIGRATION_STATUS.CUTOVER_PENDING, 'the winner\'s status is kept');
  t.equal(warnings.length, 1, 'one warning, for the decline only');
  t.same(warnings[0]?.payload, {code: NOT_RECORDED_CODE, migration_id: moved.migrationId,
    stage: 'dual_write', live_status: MIGRATION_STATUS.CUTOVER_PENDING,
    failure: 'partition apply failed'}, 'code, id, stage, live status, failure text');
  t.end();
});

test('a failure the advance cannot record because its own read of the migration ' +
  'fails rejects typed, with the failure as the cause, and writes nothing', async (t) => {
  const harness = await pendingMigrationWithHook();
  const {sqlCore} = harness.coordinator;
  const executeQuery = sqlCore.executeQuery.bind(sqlCore);
  sqlCore.executeQuery = async (sql, params, options) => {
    if (sql === MIGRATION_SQL.SELECT_MIGRATION_BY_ID) throw new Error('injected read failure');
    return executeQuery(sql, params, options);
  };
  const failure = new Error('partition apply failed');
  const error = await outcomeOf(harness.coordinator.markAdvanceFailed(
    harness.migrationId, failure, DUAL_WRITE_STAGE));
  t.equal(error?.code, UNRECORDED_CODE, `typed: ${error?.message}`);
  t.equal(error?.cause, failure, 'the failure it could not record is the cause');
  t.match(error?.message, /injected read failure/u, 'the read failure is named');
  t.equal(statusOf(harness), MIGRATION_STATUS.PENDING, 'nothing written');
  t.end();
});

test('a read failure at the backfill-to-cutover window while another advancer holds ' +
  'the migration at cutover_pending is declined and logged, never FAILED, and ' +
  'the other advancer completes', async (t) => {
  const {logger, warnings} = captureWarnings();
  const {error, harness, row} = await advanceAlone({logger,
    failReadAtStatus: MIGRATION_STATUS.BACKFILL_COMPLETE,
    moveOnAtFailedRead: MIGRATION_STATUS.CUTOVER_PENDING});
  t.equal(error, null, `the advance answers: ${error?.message}`);
  t.equal(row.status, MIGRATION_STATUS.CUTOVER_PENDING, 'not FAILED: the other\'s status is kept');
  t.equal(warnings.length, 1, 'one warning');
  t.same(warnings[0]?.payload, {code: NOT_RECORDED_CODE, migration_id: harness.migrationId,
    stage: 'backfill_to_cutover', live_status: MIGRATION_STATUS.CUTOVER_PENDING,
    failure: 'injected read failure at backfill_complete'},
  'code, id, stage, live status, failure text');
  await harness.coordinator.executeCutoverStage({...row}, null);
  t.equal(row.status, MIGRATION_STATUS.COMPLETED, 'the other advancer completes');
  t.end();
});

// supersedes-sealed-properties (owner ruling 4; Quest
// migration-physical-step-after-supersession, slice S4):
// this test pinned FAILED in the window after a stage. The window's failure is
// now recorded as the attempt record on the status kept.
test('a stage that returns without its last transition, followed by a failed read ' +
  'in the window, is recorded: the stage just run is in the window\'s statuses', async (t) => {
  // The dual-write stage's partition rows never reach dual_write, so it returns
  // at dual_write. The stage's own read is the first at that status, the
  // window's the second. (The backfill stage writes no partition row and
  // always ends with its last transition.)
  for (const returnedAt of [
    {status: MIGRATION_STATUS.DUAL_WRITE, skip: MIGRATION_STATUS.DUAL_WRITE}]) {
    const {error, row} = await advanceAlone({failReadAtStatus: returnedAt.status,
      failReadNth: 2, skipPartitionStatus: returnedAt.skip});
    t.equal(error, null, `${returnedAt.status}: the advance answers: ${error?.message}`);
    t.equal(row.status, returnedAt.status, `${returnedAt.status}: an attempt record`);
    t.equal(row.error_message, `injected read failure at ${returnedAt.status}`,
      `${returnedAt.status}: the failure's own message`);
  }
  t.end();
});

test('a FAILED write that misses its compare-and-set because the row moved between ' +
  'the read and the write declines with the logged code', async (t) => {
  const {logger, warnings} = captureWarnings();
  const harness = await pendingMigrationWithHook({logger});
  otherAdvancerMoves(harness, MIGRATION_STATUS.DUAL_WRITE_COMPLETE, MIGRATION_STATUS.FAILED);
  await harness.coordinator.markAdvanceFailed(harness.migrationId,
    new Error('partition apply failed'), DUAL_WRITE_STAGE);
  t.equal(statusOf(harness), MIGRATION_STATUS.DUAL_WRITE_COMPLETE, 'the other\'s status is kept');
  t.equal(warnings.length, 1, 'one warning');
  t.same(warnings[0]?.payload, {code: NOT_RECORDED_CODE, migration_id: harness.migrationId,
    stage: 'dual_write', live_status: MIGRATION_STATUS.PENDING,
    failure: 'partition apply failed'}, 'code, id, stage, the status it read, failure text');
  t.end();
});

test('a stage failure that is itself the typed superseded outcome is declined with the ' +
  'logged code, live status null, and the migration is left as it is', async (t) => {
  const {logger, warnings} = captureWarnings();
  const harness = await pendingMigrationWithHook({logger});
  const superseded = Object.assign(new Error('moved by another advancer'),
    {code: SUPERSEDED_CODE});
  await harness.coordinator.markAdvanceFailed(harness.migrationId, superseded,
    DUAL_WRITE_STAGE);
  t.equal(statusOf(harness), MIGRATION_STATUS.PENDING, 'the migration is left as it is');
  t.equal(warnings.length, 1, 'one warning');
  t.same(warnings[0]?.payload, {code: NOT_RECORDED_CODE, migration_id: harness.migrationId,
    stage: 'dual_write', live_status: null, failure: 'moved by another advancer'},
  'code, id, stage, null live status, failure text');
  t.end();
});
