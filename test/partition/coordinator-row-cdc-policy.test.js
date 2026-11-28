/**
 * The CDC policy of the coordinator's two tables, `sql_transactions` and
 * `sql_transaction_participants` (lever 1 of the 2026-11-28 OLTP programme):
 * like `sql_write_operations`, a committed write of either records no durable
 * CDC obligation, applies nothing to the node's system-table cache and has no
 * propagation subscriber; obligations an earlier build left owed on such a
 * partition are not driven, never refuse a write, and are reported.
 */
import assert from 'node:assert/strict';
import {afterEach, beforeEach, test} from 'node:test';
import {HLCTimestamp} from '../../src/hlc/hlc-timestamp.js';
import {TABLES} from '../../src/constants/index.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CACHE_HYDRATION_TABLES} from '../../src/cache/cache-constants.js';
import {isTableCdcObligationRecorded} from '../../src/cache/cdc-table-policy.js';
import {shouldAttachPartitionCdcPropagation} from
  '../../src/bootstrap/shared/cdc-propagation-filter.js';
import {getSchemaByTableName} from '../../src/bootstrap/system-table-schemas-constants.js';
import {countCdcObligations, ensureCdcObligationLedger, insertCdcObligation} from
  '../../src/partition/partition-cdc-obligation-ledger.js';
import {PARTITION_CDC_ADMISSION_STATE, admitCdcOwedWork} from
  '../../src/partition/partition-cdc-owed-admission.js';
import {
  PARTITION_CDC_OBLIGATION_BOUND as BOUND,
  PARTITION_CDC_OBLIGATION_DRIVE_STATE as DRIVE_STATE,
} from '../../src/partition/partition-cdc-obligation-constants.js';
import {
  applyCommitted, clearFixtureSingletons, committedQueryOf, resetFixtureSingletons,
  settleTicks, shutdownAll, startLeader, startReplica, REPLICAS,
} from '../test-helpers/participant-transaction-fixture.js';
import {acknowledgingCdcSubscriber} from '../test-helpers/acknowledging-cdc-subscriber.js';

beforeEach(resetFixtureSingletons);
afterEach(clearFixtureSingletons);

const COORDINATOR_TABLES = Object.freeze([TABLES.SQL_TRANSACTIONS,
  TABLES.SQL_TRANSACTION_PARTICIPANTS]);
const stamp = (index) => new HLCTimestamp(1, index, 'coordinator-policy').toString();

// The coordinator's 128-bit transaction identity, as the schema enforcer
// requires it (32 lowercase hex).
const txIdOf = (index) => index.toString(16).padStart(32, '0');

function committedWrite(entryId, sql, params, index) {
  return {...committedQueryOf(entryId, sql), params, timestamp: stamp(index)};
}

// The coordinator's own write shapes: the insert-once row, then progress.
const WRITES = Object.freeze({
  [TABLES.SQL_TRANSACTIONS]: (index) => [
    committedWrite(`ct-${index}-i`, 'INSERT INTO sql_transactions (transaction_id, ' +
      'session_id, status, transaction_epoch, timeout_deadline, transaction_mode, ' +
      'participant_set_state, participant_set_text, commit_mode, ' +
      'frozen_participant_count, created_at, updated_at) VALUES ' +
      '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [txIdOf(index), 's', 'ACTIVE', 7, 1,
      'EXPLICIT', 'OPEN', '[]', 'NOT_SELECTED', 0, index, index], 2 * index),
    committedWrite(`ct-${index}-u`, 'UPDATE sql_transactions SET status = ?, ' +
      'updated_at = ? WHERE transaction_id = ?', ['COMMITTED', index + 1, txIdOf(index)],
    2 * index + 1),
  ],
  [TABLES.SQL_TRANSACTION_PARTICIPANTS]: (index) => [
    committedWrite(`cp-${index}-i`, 'INSERT OR REPLACE INTO sql_transaction_participants ' +
      '(participant_id, transaction_id, partition_id, status, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?)', [`${txIdOf(index)}:p1`, txIdOf(index), 'p1', 'ACTIVE',
      index, index], 2 * index),
    committedWrite(`cp-${index}-u`, 'INSERT OR REPLACE INTO sql_transaction_participants ' +
      '(participant_id, transaction_id, partition_id, status, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?)', [`${txIdOf(index)}:p1`, txIdOf(index), 'p1', 'COMMITTED',
      index, index + 1], 2 * index + 1),
  ],
});
const TRANSACTIONS = 20;

function replicaExtra(tableName, cache) {
  return {tableName, schema: getSchemaByTableName(tableName), systemTableCache: cache};
}

// An owed obligation as an earlier build recorded it on this partition.
function plantOwedObligations(db, tableName, count) {
  ensureCdcObligationLedger(db);
  for (let index = 0; index < count; index += 1) {
    insertCdcObligation(db, {eventKey: `old:${index}`, logIndex: 10 + index, term: 1,
      ordinal: 0, entryId: `old-${index}`, eventJson: JSON.stringify({tableName,
        operation: 'UPSERT', data: {transaction_id: `old-${index}`},
        timestamp: stamp(index)})});
  }
}

test('W2: the coordinator tables are neither hydrated into every cache nor given ' +
  'a propagation subscriber, and record no obligation', () => {
  const facts = Object.fromEntries(COORDINATOR_TABLES.map((tableName) => [tableName, {
    hydrated: CACHE_HYDRATION_TABLES.includes(tableName),
    propagationSubscriber: shouldAttachPartitionCdcPropagation(tableName),
    obligationRecorded: isTableCdcObligationRecorded(tableName)}]));
  const none = {hydrated: false, propagationSubscriber: false, obligationRecorded: false};
  assert.deepEqual(facts, {[TABLES.SQL_TRANSACTIONS]: none,
    [TABLES.SQL_TRANSACTION_PARTICIPANTS]: none});
});

test('W1: committed coordinator writes record no CDC obligation and apply nothing ' +
  'to the node\'s cache', async () => {
  const facts = {};
  for (const tableName of COORDINATOR_TABLES) {
    const cache = new SystemTableCache();
    const replica = await startReplica(REPLICAS[1], replicaExtra(tableName, cache));
    try {
      const failures = [];
      for (let index = 0; index < TRANSACTIONS; index += 1) {
        for (const command of WRITES[tableName](index)) {
          const failure = applyCommitted(replica, command);
          if (failure !== null) failures.push(failure);
        }
      }
      await settleTicks();
      facts[tableName] = {failures, ledger: countCdcObligations(replica.db),
        cached: cache.count(tableName),
        rows: replica.db.prepare(`SELECT COUNT(*) AS count FROM ${tableName}`).get().count};
    } finally {
      await shutdownAll(replica);
    }
  }
  const expected = {failures: [], ledger: {owed: 0, delivered: 0}, cached: 0,
    rows: TRANSACTIONS};
  assert.deepEqual(facts, {[TABLES.SQL_TRANSACTIONS]: expected,
    [TABLES.SQL_TRANSACTION_PARTICIPANTS]: expected},
  'the durable rows are written; no obligation, no cache row');
});

test('Q2: owed obligations an earlier build left on a coordinator partition are not ' +
  'driven even to a present subscriber, never refuse a write, and are reported',
async () => {
  const facts = {};
  for (const tableName of COORDINATOR_TABLES) {
    const {leader} = await startLeader(replicaExtra(tableName, new SystemTableCache()));
    const subscriber = acknowledgingCdcSubscriber();
    try {
      plantOwedObligations(leader.db, tableName, BOUND.OWED_MAX_EVENTS);
      await leader.subscribeToCDCWithHandshake(subscriber, {subscriberId: 'q2'});
      await settleTicks();
      const drive = await leader.cdcDelivery.driveCdcObligations('leader_elected');
      await settleTicks();
      const admission = admitCdcOwedWork(leader, WRITES[tableName](0)[0]);
      const lane = leader.cdcDelivery.getCdcObligationDiagnostics();
      const reported = leader.getCDCSubscriptionDiagnostics();
      facts[tableName] = {delivered: subscriber.events.length,
        driveState: drive.state,
        driveDelivered: drive.delivered ?? 0, retryArmed: lane.retryArmed,
        owedAfter: countCdcObligations(leader.db).owed,
        admitted: admission.state === PARTITION_CDC_ADMISSION_STATE.ADMITTED,
        reportedNotDriven: reported.undrivenOwedObligations};
    } finally {
      await shutdownAll(leader);
    }
  }
  const expected = {delivered: 0, driveState: DRIVE_STATE.NOT_RECORDED,
    driveDelivered: 0, retryArmed: false,
    owedAfter: BOUND.OWED_MAX_EVENTS, admitted: true,
    reportedNotDriven: BOUND.OWED_MAX_EVENTS};
  assert.deepEqual(facts, {[TABLES.SQL_TRANSACTIONS]: expected,
    [TABLES.SQL_TRANSACTION_PARTICIPANTS]: expected});
});

test('control: a propagated system table still records one obligation per write', async () => {
  const replica = await startReplica(REPLICAS[1], replicaExtra(TABLES.MESSAGE_GROUPS,
    new SystemTableCache()));
  try {
    const failure = applyCommitted(replica, committedWrite('mg-1', 'INSERT INTO ' +
      'message_groups (group_id, group_name, replica_count, policy, created_at, ' +
      'updated_at) VALUES (?, ?, ?, ?, ?, ?)', ['group-1', 'g', 3, '{}', 1, 1], 1));
    await settleTicks();
    assert.deepEqual({failure, ledger: countCdcObligations(replica.db)},
      {failure: null, ledger: {owed: 1, delivered: 0}});
  } finally {
    await shutdownAll(replica);
  }
});
