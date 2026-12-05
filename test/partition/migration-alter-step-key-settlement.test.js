/**
 * Quest migration-refused-step-settlement: receipts
 * w-settle-prepare-rejections-recorded,
 * control-non-migration-prepare-rejection-refused-at-ingress and
 * control-unkeyed-migration-alter-refused-at-prepare, and the partition side of
 * w-settle-redelivery-applies-nothing.
 *
 * A migration ALTER delivered under its exact migration step key
 * (schema-migration:<migrationId>:<partitionId>:alter) is proposed without the
 * ingress prepare admission. The apply's PATH.MIGRATION admission is then its
 * only judge, and its refusal is recorded under the key as a committed
 * statement_failed with a log index, the same on every replica. Every other
 * statement keeps its prepare admission exactly as before: an ordinary
 * statement, a migration ALTER without a key, and a migration ALTER under any
 * other key.
 *
 * REAL: three PartitionServices on raft-rs formed by formAdmittedGroup, the
 * committed-statement outcome owner, executeMigrationAlterQuery and
 * handleRemoteQuery (the production entries of the migration ALTER), and the
 * statement admission. SUBSTITUTED: the loopback transport; the migration
 * coordinator (the proposer is the test, which supplies the entry id the
 * coordinator would).
 */

import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';

import {formAdmittedGroup} from './partition-admitted-group-fixture.js';
import {
  openGroupWriteAdmission,
  settleGroupLeader,
} from './partition-group-raft-controls.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {readCommittedStatementOutcome} from
  '../../src/partition/partition-committed-statement-outcome.js';
import {PARTITION_SERVICE_MIGRATION_OPERATION} from
  '../../src/partition/partition-service-constants.js';

const TABLE = 'mig_rows';
const PARTITION_ID = 'mig-step-key-p1';
const GROUP_TIMING = Object.freeze({heartbeatIntervalMs: 20,
  electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300});
const COLUMNS = Object.freeze(['id', 'name']);
const STATEMENT_FAILED = 'statement_failed';
// The four ALTERs SQLite rejects at prepare (measured at 7c676a258: refused at
// the ingress, nothing recorded under the step key).
const PREPARE_REJECTED = Object.freeze({
  'duplicate-add': `ALTER TABLE ${TABLE} ADD COLUMN name TEXT`,
  'case-variant-add': `ALTER TABLE ${TABLE} ADD COLUMN ID TEXT`,
  'drop-missing': `ALTER TABLE ${TABLE} DROP COLUMN nope`,
  'drop-primary-key': `ALTER TABLE ${TABLE} DROP COLUMN id`,
});
const stepKey = (migrationId) => `schema-migration:${migrationId}:${PARTITION_ID}:alter`;

let group = null;

before(async () => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'mig-step-key-node'}, raft: GROUP_TIMING});
  LoggingService.getInstance().initialize({level: 'fatal'});
  const members = [1, 2, 3].map((ordinal) =>
    [`${PARTITION_ID}-r${ordinal}`, `mig-step-key-node-${ordinal}`]);
  group = await formAdmittedGroup({partitionId: PARTITION_ID, members,
    tempPrefix: 'mig-step-key-', budgetMs: 10000,
    serviceOptions: {tableId: TABLE, tableName: TABLE, schema: {columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'name', type: 'TEXT'}]}}});
  await settleGroupLeader(group, group.services[0]);
  await openGroupWriteAdmission(group, group.services[0]);
  const row = await group.services[0].executeQuery(
    `INSERT INTO ${TABLE} (id, name) VALUES ('a', 'n')`, [], {entryId: 'mig-step-key-row'});
  assert.equal(row.success, true, 'setup: one row');
});

after(async () => {
  await group?.dispose();
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

const leader = () => group.services[0];
const columnsOf = (service) => service.db.prepare(`PRAGMA table_info(${TABLE})`)
  .all().map((column) => column.name);
const outcomeRowCount = (service) => service.db.prepare(
  'SELECT COUNT(*) AS n FROM _partition_statement_outcomes').get().n;
const appliedIndexOf = (service) => service.raft.readStatus().appliedIndex;

async function settledEverywhere() {
  const target = leader().raft.readStatus().commitIndex;
  assert.equal(await group.waitFor(() => group.services.every((service) =>
    appliedIndexOf(service) >= target)), true, 'every replica applied the committed entries');
}

async function attempt(promiseOf) {
  try {
    return await promiseOf();
  } catch (error) {
    return {thrown: `${error.code ?? ''} ${error.message}`};
  }
}

const pick = (answer) => Object.fromEntries(Object.entries(answer ?? {}).filter(([key]) =>
  ['success', 'error', 'failureCode', 'committed', 'outcome', 'entryId', 'logIndex',
    'replayOfLogIndex', 'thrown'].includes(key)));

// The record under `entryId` on r1, r2 and r3.
function recordsOf(entryId) {
  return group.services.map((service) => {
    const recorded = readCommittedStatementOutcome(service, `entry:${entryId}`);
    return {state: recorded.state, outcome: recorded.outcome ?? null,
      logIndex: recorded.logIndex ?? null};
  });
}

test('w-settle-prepare-rejections-recorded: an ALTER SQLite rejects at prepare, ' +
  'delivered under its exact step key, is recorded as a committed statement_failed with ' +
  'a log index on r1, r2 and r3, and changes no column', async () => {
  const measured = {};
  for (const [label, sql] of Object.entries(PREPARE_REJECTED)) {
    const migrationId = `m-${label}`;
    const entryId = stepKey(migrationId);
    const viaRemote = label === 'case-variant-add';
    const answer = await attempt(() => (viaRemote ?
      leader().handleRemoteQuery({sql, params: [], migrationId, entryId,
        migrationOperation: PARTITION_SERVICE_MIGRATION_OPERATION.ALTER_TABLE}) :
      leader().executeMigrationAlterQuery(sql, [], {migrationId, entryId})));
    await settledEverywhere();
    measured[label] = {answer: pick(answer), records: recordsOf(entryId),
      columns: group.services.map(columnsOf)};
  }
  console.log(`# MEASURED ${JSON.stringify(measured)}`);
  for (const [label, {answer, records, columns}] of Object.entries(measured)) {
    assert.equal(answer.thrown, undefined, `${label}: proposed, not refused at the ingress`);
    assert.deepEqual({success: answer.success, committed: answer.committed,
      outcome: answer.outcome, entryId: answer.entryId},
    {success: false, committed: true, outcome: STATEMENT_FAILED,
      entryId: stepKey(`m-${label}`)}, `${label}: the committed refusal under its key`);
    assert.ok(Number.isSafeInteger(answer.logIndex), `${label}: it carries its log index`);
    assert.deepEqual(records, [records[0], records[0], records[0]],
      `${label}: r1, r2 and r3 hold the same record`);
    assert.deepEqual({state: records[0].state, outcome: records[0].outcome},
      {state: 'settled', outcome: STATEMENT_FAILED}, `${label}: recorded as statement_failed`);
    assert.ok(Number.isSafeInteger(records[0].logIndex), `${label}: at a log index`);
    assert.deepEqual(columns, [COLUMNS, COLUMNS, COLUMNS], `${label}: no column changed`);
  }
});

test('w-settle-redelivery-applies-nothing (partition): a re-delivery under a burnt ' +
  'step key is answered from its record before admission, proposing nothing', async () => {
  const entryId = stepKey('m-duplicate-add');
  const recorded = recordsOf(entryId)[0];
  const appliedBefore = appliedIndexOf(leader());
  const rowsBefore = outcomeRowCount(leader());
  const replay = await attempt(() => leader().executeMigrationAlterQuery(
    PREPARE_REJECTED['duplicate-add'], [], {migrationId: 'm-duplicate-add', entryId}));
  const remoteReplay = await attempt(() => leader().handleRemoteQuery({
    sql: PREPARE_REJECTED['duplicate-add'], params: [], migrationId: 'm-duplicate-add',
    entryId, migrationOperation: PARTITION_SERVICE_MIGRATION_OPERATION.ALTER_TABLE}));
  console.log(`# MEASURED replay ${JSON.stringify(pick(replay))} remote ` +
    `${JSON.stringify(pick(remoteReplay))}`);
  assert.deepEqual({committed: replay.committed, outcome: replay.outcome,
    replayOfLogIndex: replay.replayOfLogIndex},
  {committed: true, outcome: STATEMENT_FAILED, replayOfLogIndex: recorded.logIndex},
  'the replay is the recorded refusal');
  assert.deepEqual({committed: remoteReplay.committed, outcome: remoteReplay.outcome},
    {committed: true, outcome: STATEMENT_FAILED}, 'the remote replay is the recorded refusal');
  assert.equal(appliedIndexOf(leader()), appliedBefore, 'nothing was proposed');
  assert.equal(outcomeRowCount(leader()), rowsBefore, 'no outcome row was added');
  assert.deepEqual(columnsOf(leader()), [...COLUMNS], 'no column changed');
});

test('control-non-migration-prepare-rejection-refused-at-ingress: an ordinary ' +
  'statement SQLite rejects at prepare is refused at the ingress with nothing proposed',
async () => {
  const appliedBefore = appliedIndexOf(leader());
  const rowsBefore = outcomeRowCount(leader());
  const entryId = 'control-ordinary-1';
  const answer = await attempt(() => leader().handleRemoteQuery({
    sql: `INSERT INTO ${TABLE} (nope) VALUES (1)`, params: [], entryId}));
  console.log(`# MEASURED ordinary ${JSON.stringify(pick(answer))}`);
  assert.notEqual(answer.success, true, 'refused');
  assert.notEqual(answer.committed, true, 'not a committed outcome');
  assert.equal(recordsOf(entryId)[0].state, 'unsettled', 'nothing recorded under its key');
  assert.equal(appliedIndexOf(leader()), appliedBefore, 'nothing was proposed');
  assert.equal(outcomeRowCount(leader()), rowsBefore, 'no outcome row was added');
});

test('control-unkeyed-migration-alter-refused-at-prepare: a migration ALTER without ' +
  'its exact step key keeps its prepare admission: refused, nothing proposed', async () => {
  const sql = PREPARE_REJECTED['duplicate-add'];
  const deliveries = {
    'no entry id': {migrationId: 'm-unkeyed'},
    'another operation': {migrationId: 'm-unkeyed',
      entryId: `schema-migration:m-unkeyed:${PARTITION_ID}:other`},
    'another partition': {migrationId: 'm-unkeyed',
      entryId: 'schema-migration:m-unkeyed:another-partition:alter'},
    'another migration': {migrationId: 'm-unkeyed', entryId: stepKey('m-other')},
  };
  const appliedBefore = appliedIndexOf(leader());
  const rowsBefore = outcomeRowCount(leader());
  const measured = {};
  for (const [label, options] of Object.entries(deliveries)) {
    measured[label] = pick(await attempt(() =>
      leader().executeMigrationAlterQuery(sql, [], options)));
  }
  console.log(`# MEASURED unkeyed ${JSON.stringify(measured)}`);
  for (const [label, answer] of Object.entries(measured)) {
    assert.match(answer.thrown ?? answer.error ?? '', /duplicate column name: name/u,
      `${label}: refused at the prepare admission`);
    assert.notEqual(answer.committed, true, `${label}: not a committed outcome`);
  }
  assert.equal(appliedIndexOf(leader()), appliedBefore, 'nothing was proposed');
  assert.equal(outcomeRowCount(leader()), rowsBefore, 'no outcome row was added');
});
