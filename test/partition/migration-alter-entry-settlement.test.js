/**
 * Quest migration-advance-cas-and-exactly-once-steps, receipts
 * second-proposal-settles-to-first-outcome, settled-redelivery-before-admission
 * and remote-migration-entry-id-forwarded.
 *
 * A schema migration's partition ALTER is proposed under the deterministic
 * entry id `schema-migration:<migrationId>:<partitionId>:<operation>`; a
 * second proposal of the same id settles to the first committed outcome on the
 * committed-statement outcome owner (the column is added once on every
 * replica, one outcome row, the first outcome's answer) instead of failing
 * with "duplicate column name".
 *
 * REAL: three PartitionServices on raft-rs formed by formAdmittedGroup, the
 * committed-statement outcome owner, executeMigrationAlterQuery and
 * handleRemoteQuery (the production entry of the migration ALTER, local and
 * remote), forwarded writes, leadership transfer. The group fixture and the
 * raft controls are imported unmodified.
 * SUBSTITUTED: the loopback transport; the migration coordinator (the
 * proposer is the test, which supplies the entry id the coordinator would:
 * the coordinator's side is in test/migration/migration-stage-transition-cas.test.js).
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {formAdmittedGroup} from './partition-admitted-group-fixture.js';
import {
  openGroupWriteAdmission,
  settleGroupLeader,
  transferGroupLeadership,
} from './partition-group-raft-controls.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {PARTITION_COMMITTED_STATEMENT_RECORD_STATE} from
  '../../src/partition/partition-committed-statement-outcome-constants.js';
import {readCommittedStatementOutcome} from
  '../../src/partition/partition-committed-statement-outcome.js';
import {PARTITION_SERVICE_MIGRATION_OPERATION} from
  '../../src/partition/partition-service-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';

const TABLE = 'mig_rows';
const GROUP_TIMING = Object.freeze({heartbeatIntervalMs: 20,
  electionTimeoutMinMs: 150, electionTimeoutMaxMs: 300});
const ALTER_X = `ALTER TABLE ${TABLE} ADD COLUMN x TEXT`;
const COLUMNS_AFTER_ALTER = Object.freeze(['id', 'name', 'x']);
const SETTLED_REPLAY = 'applied-outcome-retained';
const DUPLICATE_COLUMN = /duplicate column name: x/u;

async function formGroup(partitionId) {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({
    node: {id: 'migration-settle-node'}, raft: GROUP_TIMING});
  LoggingService.getInstance().initialize({level: 'fatal'});
  const members = [1, 2, 3].map((ordinal) =>
    [`${partitionId}-r${ordinal}`, `migration-settle-node-${ordinal}`]);
  const group = await formAdmittedGroup({partitionId, members,
    tempPrefix: 'migration-alter-settle-', budgetMs: 10000,
    serviceOptions: {tableId: TABLE, tableName: TABLE, schema: {columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'name', type: 'TEXT'}]}}});
  await settleGroupLeader(group, group.services[0]);
  await openGroupWriteAdmission(group, group.services[0]);
  return group;
}

const entryIdOf = (partitionId, operation = 'alter') =>
  `schema-migration:m1:${partitionId}:${operation}`;
const columnsOf = (service) => service.db.prepare(`PRAGMA table_info(${TABLE})`)
  .all().map((column) => column.name);
const outcomeRowCount = (service) => service.db.prepare(
  'SELECT COUNT(*) AS n FROM _partition_statement_outcomes').get().n;
const recordedOutcomeOf = (service, entryId) =>
  readCommittedStatementOutcome(service, `entry:${entryId}`);

async function settledEverywhere(group) {
  const leader = group.services.find((service) => service.raft.readStatus().role ===
    RAFT_ROLE.LEADER);
  const target = leader.raft.readStatus().commitIndex;
  assert.equal(await group.waitFor(() => group.services.every((service) =>
    service.raft.readStatus().appliedIndex >= target)), true,
  'every replica applied the committed entries');
}

function alterOf(service, entryId) {
  return service.executeMigrationAlterQuery(ALTER_X, [],
    {migrationId: 'm1', ...(entryId ? {entryId} : {})});
}

function remoteAlterPayload(entryId) {
  return {sql: ALTER_X, params: [], migrationId: 'm1', entryId,
    migrationOperation: PARTITION_SERVICE_MIGRATION_OPERATION.ALTER_TABLE};
}

async function attempt(promiseOf) {
  try {
    return await promiseOf();
  } catch (error) {
    return {thrown: error.message};
  }
}

// A remote answer does not carry the replayed entry's log index
// (answersLogIndex false): its outcome row is checked instead.
function assertSettledToFirst(answer, first, label, {answersLogIndex = true} = {}) {
  assert.equal(answer.thrown, undefined, `${label}: not refused: ${answer.thrown}`);
  assert.equal(answer.success, true, `${label}: answers the first outcome`);
  assert.equal(answer.settledReplay, SETTLED_REPLAY, `${label}: settled replay`);
  assert.equal(answer.changes, first.changes, `${label}: the first outcome's count`);
  if (answersLogIndex) {
    assert.equal(answer.replayOfLogIndex, first.logIndex,
      `${label}: replays the first entry`);
  }
}

function assertAddedOnceEverywhere(group, entryId, first) {
  for (const service of group.services) {
    assert.deepEqual(columnsOf(service), [...COLUMNS_AFTER_ALTER],
      `${service.replicaId}: the column was added once`);
    assert.equal(outcomeRowCount(service), 1, `${service.replicaId}: one outcome row`);
    const recorded = recordedOutcomeOf(service, entryId);
    assert.equal(recorded.state, PARTITION_COMMITTED_STATEMENT_RECORD_STATE.SETTLED,
      `${service.replicaId}: the outcome is recorded under the migration step's id`);
    assert.equal(recorded.logIndex, first.logIndex,
      `${service.replicaId}: the first entry's outcome`);
  }
}

test('control: under today\'s random entry ids a second ALTER of the same ' +
  'column fails with duplicate column', async () => {
  const group = await formGroup('mig-settle-ctl');
  try {
    const [leader] = group.services;
    const first = await alterOf(leader);
    assert.equal(first.success, true, 'the first ALTER commits');
    const proposed = await attempt(() => leader.proposeWrite({
      type: 'MIGRATION_ALTER_TABLE', sql: ALTER_X, params: [], migrationId: 'm1'}));
    assert.equal(proposed.success, false, 'a second random-id proposal is a failure');
    assert.match(proposed.error, DUPLICATE_COLUMN);
    assert.equal(proposed.outcome, 'statement_failed', 'committed as a failed statement');
    const viaQuery = await attempt(() => alterOf(leader));
    assert.match(viaQuery.thrown, DUPLICATE_COLUMN,
      'a second executeMigrationAlterQuery without an entry id is refused at admission');
  } finally {
    await group.dispose();
  }
});

test('the same entry id re-proposed by the same leader and by a follower ' +
  'forwarding settles to the first outcome', async () => {
  const group = await formGroup('mig-settle-ab');
  try {
    const [leader, , follower] = group.services;
    const entryId = entryIdOf('mig-settle-ab');
    const first = await alterOf(leader, entryId);
    assert.equal(first.success, true, 'the first ALTER commits');
    await settledEverywhere(group);
    const appliedBefore = leader.raft.readStatus().appliedIndex;
    assertSettledToFirst(await attempt(() => alterOf(leader, entryId)), first,
      'same leader');
    assertSettledToFirst(await attempt(() => alterOf(follower, entryId)), first,
      'follower forwarding');
    assert.equal(leader.raft.readStatus().appliedIndex, appliedBefore,
      'nothing was proposed again');
    await settledEverywhere(group);
    assertAddedOnceEverywhere(group, entryId, first);
  } finally {
    await group.dispose();
  }
});

test('the same entry id re-proposed by a new leader after a leadership ' +
  'change, and by the old leader now forwarding, settles to the first ' +
  'outcome', async () => {
  const group = await formGroup('mig-settle-c');
  try {
    const [oldLeader, newLeader] = group.services;
    const entryId = entryIdOf('mig-settle-c');
    const first = await alterOf(oldLeader, entryId);
    assert.equal(first.success, true, 'the first ALTER commits');
    await settledEverywhere(group);
    await transferGroupLeadership(group, oldLeader, newLeader);
    await settleGroupLeader(group, newLeader);
    assertSettledToFirst(await attempt(() => alterOf(newLeader, entryId)), first,
      'new leader');
    assertSettledToFirst(await attempt(() => alterOf(oldLeader, entryId)), first,
      'old leader forwarding');
    await settledEverywhere(group);
    assertAddedOnceEverywhere(group, entryId, first);
  } finally {
    await group.dispose();
  }
});

test('a fresh entry id for the same ALTER is still admitted against the ' +
  'local schema and refused, with no outcome recorded', async () => {
  const group = await formGroup('mig-settle-fresh');
  try {
    const [leader] = group.services;
    const first = await alterOf(leader, entryIdOf('mig-settle-fresh'));
    assert.equal(first.success, true, 'the first ALTER commits');
    const outcomeRows = outcomeRowCount(leader);
    const fresh = await attempt(() => alterOf(leader, entryIdOf('mig-settle-fresh', 'other')));
    assert.match(fresh.thrown, DUPLICATE_COLUMN, 'admission still decides a first delivery');
    assert.equal(outcomeRowCount(leader), outcomeRows, 'no new outcome row');
  } finally {
    await group.dispose();
  }
});

test('the remote migration ALTER keeps the payload\'s entry id: a second ' +
  'delivery settles to the first outcome keyed by that id', async () => {
  const group = await formGroup('mig-settle-remote');
  try {
    const [leader] = group.services;
    const entryId = entryIdOf('mig-settle-remote');
    const first = await leader.handleRemoteQuery(remoteAlterPayload(entryId));
    assert.equal(first.success, true, 'the first delivery commits');
    const recorded = recordedOutcomeOf(leader, entryId);
    assert.equal(recorded.state, PARTITION_COMMITTED_STATEMENT_RECORD_STATE.SETTLED,
      'the outcome is keyed by the payload\'s entry id, not a drawn one');
    const firstOutcome = {changes: first.changes, logIndex: recorded.logIndex};
    const second = await attempt(() => leader.handleRemoteQuery(remoteAlterPayload(entryId)));
    assertSettledToFirst(second, firstOutcome, 'second remote delivery',
      {answersLogIndex: false});
    await settledEverywhere(group);
    assertAddedOnceEverywhere(group, entryId, firstOutcome);
  } finally {
    await group.dispose();
  }
});
