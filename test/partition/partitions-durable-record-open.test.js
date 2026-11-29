// The plain open of the PARTITIONS table (no bootstrapMembership option) refuses a
// store that holds a durable consensus record for the partition but lacks the table:
// the table would be created over a replica whose history already exists. The twin
// opens the same store when the table is present.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {PARTITIONS_SCHEMA, getInitialPartitionId} from
  '../../src/bootstrap/system-table-schemas-constants.js';
import {generateCreateIndexSQL, generateCreateTableSQL} from
  '../../src/bootstrap/system-table-schema-sql.js';
import {PARTITIONS_SCHEMA_UNSUPPORTED} from
  '../../src/bootstrap/system-table-schema-shared-constants.js';
import {createPartitionServiceTable} from
  '../../src/partition/partition-service-table-bootstrap.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';

const tableName = PARTITIONS_SCHEMA.tableName;
const partitionId = getInitialPartitionId(tableName);
const PEER_ID = '1';
const TERM = '1';

function storeWithDurableRecord(t, {withTable}) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  if (withTable) {
    db.exec(generateCreateTableSQL(PARTITIONS_SCHEMA));
    for (const sql of generateCreateIndexSQL(PARTITIONS_SCHEMA)) db.exec(sql);
  }
  const store = new RaftRsDurableStore(db);
  store.putBootstrapAppliedState(partitionId, {voters: [PEER_ID]},
    {bootstrapIndex: '0', admissionIndex: '0'});
  store.putHardState(partitionId, {term: TERM, vote: PEER_ID, commit: '0'});
  assert.equal(RaftRsDurableStore.hasDurableRecordIn(db, partitionId), true,
    'the fixture holds a real durable consensus record');
  return db;
}

// No bootstrapMembership: only the durable record in the store can refuse.
function plainService(db) {
  return {db, tableName, partitionId, schema: PARTITIONS_SCHEMA, logger: {debug() {}}};
}

test('the plain open of PARTITIONS refuses a durable record without its table', (t) => {
  const db = storeWithDurableRecord(t, {withTable: false});
  assert.throws(() => createPartitionServiceTable(plainService(db)),
    {code: PARTITIONS_SCHEMA_UNSUPPORTED, source: 'sqlite'});
  assert.equal(db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(tableName),
    undefined, 'the refused open created nothing');
});

test('the plain open of PARTITIONS accepts a durable record with its table', (t) => {
  const db = storeWithDurableRecord(t, {withTable: true});
  assert.doesNotThrow(() => createPartitionServiceTable(plainService(db)));
});

test('the plain open of PARTITIONS creates the table in a store without a durable record', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  assert.doesNotThrow(() => createPartitionServiceTable(plainService(db)));
  assert.ok(db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(tableName));
});
