/**
 * M18: Stale-schema routing generation fence & removal of silent column-0 fallback.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {SQLParser} from '../../src/query/sql-parser.js';
import {PartitionResolver} from '../../src/query/partition-resolver.js';
import {DistributedWriteCoordinator} from '../../src/query/distributed/distributed-write-coordinator.js';
import {executeAutocommitWriteWithEpochReplan} from '../../src/query/sql-query-engine-write-epoch-replan.js';
import {
  EXPECTED_ROUTING_KEY_COLUMNS_FIELD,
  EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD,
  EXPECTED_ROUTING_KEY_UNAVAILABLE_FIELD,
  ROUTING_KEY_FENCE_REASON,
  resolveRoutingKeyFenceExpectation,
  validateRoutingKeyFenceOnPartition,
} from '../../src/partition/partition-routing-key-fence.js';
import {QUERY_ERROR_CODE, QUERY_ERROR_MSG} from '../../src/query/query-constants.js';
import {METADATA_AUTHORITY_REFRESH_OUTCOME} from '../../src/query/sql-query-engine-metadata-authority-refresh.js';

const PARTITIONS = Object.freeze([
  {partition_id: 'users-p1', table_id: 'users', partition_key_start: null,
    partition_key_end: 10, partition_key_type: 'INTEGER', partition_version: 1},
  {partition_id: 'users-p2', table_id: 'users', partition_key_start: 10,
    partition_key_end: null, partition_key_type: 'INTEGER', partition_version: 1},
]);

const PRE_CUTOVER_TABLE_INFO = Object.freeze({
  table_id: 'users',
  table_name: 'users',
  partition_key: 'id',
  active_partition_version: 1,
  schema_definition: JSON.stringify({
    columns: [{name: 'id', type: 'INTEGER', primaryKey: true}, {name: 'name', type: 'TEXT'}],
    primaryKey: ['id'],
  }),
});

const POST_CUTOVER_TABLE_INFO = Object.freeze({
  table_id: 'users',
  table_name: 'users',
  partition_key: 'uid',
  active_partition_version: 1,
  schema_definition: JSON.stringify({
    columns: [{name: 'uid', type: 'INTEGER', primaryKey: true}, {name: 'name', type: 'TEXT'}],
    primaryKey: ['uid'],
  }),
});

test('M18: findPrimaryKeyIndex never silently falls back to column 0 when explicit INSERT columns lack the cached PK', () => {
  const resolver = new PartitionResolver({});
  const writes = new DistributedWriteCoordinator({
    partitionResolver: resolver,
    getTablePartitions: () => PARTITIONS.map((p) => ({...p})),
    getTableInfo: () => PRE_CUTOVER_TABLE_INFO,
  });
  const ast = new SQLParser('INSERT INTO users (name, uid) VALUES (5, 15)').parse();
  assert.equal(writes.findPrimaryKeyIndex(ast, 'id'), -1);
  assert.throws(
    () => writes.createWritePlan(ast, []),
    (err) => err.message === QUERY_ERROR_MSG.PRIMARY_KEY_REQUIRED &&
      err.staleRoutingKeyCandidate === true,
  );
});

test('M18: positional INSERT without column list uses schema ordinal position of the PK column', () => {
  const tableInfo = {
    table_id: 'orders',
    table_name: 'orders',
    partition_key: 'order_id',
    schema_definition: JSON.stringify({
      columns: [{name: 'note', type: 'TEXT'}, {name: 'order_id', type: 'INTEGER', primaryKey: true}],
      primaryKey: ['order_id'],
    }),
  };
  const orderPartitions = [
    {partition_id: 'orders-p1', table_id: 'orders', partition_key_start: null,
      partition_key_end: 10, partition_key_type: 'INTEGER', partition_version: 1},
    {partition_id: 'orders-p2', table_id: 'orders', partition_key_start: 10,
      partition_key_end: null, partition_key_type: 'INTEGER', partition_version: 1},
  ];
  const resolver = new PartitionResolver({});
  const writes = new DistributedWriteCoordinator({
    partitionResolver: resolver,
    getTablePartitions: () => orderPartitions.map((p) => ({...p})),
    getTableInfo: () => tableInfo,
  });
  const ast = new SQLParser('INSERT INTO orders VALUES (\'x\', 15)').parse();
  const plan = writes.createWritePlan(ast, []);
  assert.deepEqual([...plan.partitionStatements.keys()], ['orders-p2']);
});

test('M18: autocommit write replan refreshes stale catalog once on staleRoutingKeyCandidate and re-routes to the true partition', async () => {
  let currentTableInfo = PRE_CUTOVER_TABLE_INFO;
  let refreshCount = 0;
  const resolver = new PartitionResolver({});
  const engine = {
    nowFn: () => 1000,
    getTableInfo: () => currentTableInfo,
    getTablePartitions: () => PARTITIONS.map((p) => ({...p})),
    resolveWriteFencePartitionVersion: (info) => info.active_partition_version,
    refreshTableRoutingMetadataFromAuthority: async () => {
      refreshCount += 1;
      currentTableInfo = POST_CUTOVER_TABLE_INFO;
      return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.REFRESHED};
    },
  };
  const ast = new SQLParser('INSERT INTO users (name, uid) VALUES (5, 15)').parse();
  const routedPartitions = [];
  const res = await executeAutocommitWriteWithEpochReplan(engine, {
    tableName: 'users',
    sessionId: 's1',
    queryOptions: {},
    runOnce: async () => {
      const writes = new DistributedWriteCoordinator({
        partitionResolver: resolver,
        getTablePartitions: () => engine.getTablePartitions('users'),
        getTableInfo: () => engine.getTableInfo('users'),
      });
      const plan = writes.createWritePlan(ast, []);
      routedPartitions.push([...plan.partitionStatements.keys()]);
      return {success: true, partitions: [...plan.partitionStatements.keys()]};
    },
  });
  assert.equal(refreshCount, 1);
  assert.deepEqual(routedPartitions, [['users-p2']]);
  assert.equal(res.success, true);
});

test('M18: genuine missing PK column with unchanged catalog throws immediately after one authoritative check', async () => {
  let refreshCount = 0;
  const resolver = new PartitionResolver({});
  const engine = {
    nowFn: () => 1000,
    getTableInfo: () => POST_CUTOVER_TABLE_INFO,
    getTablePartitions: () => PARTITIONS.map((p) => ({...p})),
    resolveWriteFencePartitionVersion: (info) => info.active_partition_version,
    refreshTableRoutingMetadataFromAuthority: async () => {
      refreshCount += 1;
      return {outcome: METADATA_AUTHORITY_REFRESH_OUTCOME.REFRESHED};
    },
  };
  const ast = new SQLParser('INSERT INTO users (name) VALUES (\'only-name\')').parse();
  await assert.rejects(
    () => executeAutocommitWriteWithEpochReplan(engine, {
      tableName: 'users',
      sessionId: 's1',
      queryOptions: {},
      runOnce: async () => {
        const writes = new DistributedWriteCoordinator({
          partitionResolver: resolver,
          getTablePartitions: () => engine.getTablePartitions('users'),
          getTableInfo: () => engine.getTableInfo('users'),
        });
        writes.createWritePlan(ast, []);
        return {success: true};
      },
    }),
    (err) => err.message === QUERY_ERROR_MSG.PRIMARY_KEY_REQUIRED,
  );
  assert.equal(refreshCount, 1);
});

test('M18: partition authority fence refuses pre-cutover expectedRoutingKeyColumns against post-cutover SQLite schema (including column-name swap) and allows custom partition_key', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
    const service = {db, tableId: 'users', tableName: 'users', partitionId: 'users-p1'};
    const preFence = resolveRoutingKeyFenceExpectation(PRE_CUTOVER_TABLE_INFO);
    assert.deepEqual(preFence[EXPECTED_ROUTING_KEY_COLUMNS_FIELD], ['id']);
    assert.equal(preFence[EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD], true);

    // Pre-cutover matches pre-cutover physical SQLite schema.
    assert.equal(validateRoutingKeyFenceOnPartition(service, preFence, 'tables'), null);

    // Rename PK column physically (simulating post-cutover partition even before CDC updates cache).
    db.exec('ALTER TABLE users RENAME COLUMN id TO uid');
    const refusalAfterRename = validateRoutingKeyFenceOnPartition(service, preFence, 'tables');
    assert.equal(refusalAfterRename?.success, false);
    assert.equal(refusalAfterRename?.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
    assert.equal(refusalAfterRename?.staleRoutingKeyColumns, true);

    // Swap column names so 'id' physically exists again, but is NOT the PK!
    db.exec('ALTER TABLE users RENAME COLUMN name TO id');
    const refusalAfterSwap = validateRoutingKeyFenceOnPartition(service, preFence, 'tables');
    assert.equal(refusalAfterSwap?.success, false);
    assert.equal(refusalAfterSwap?.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
    assert.deepEqual(refusalAfterSwap?.localRoutingKeyColumns, ['uid']);

    // Post-cutover fence passes against the post-cutover SQLite table.
    const postFence = resolveRoutingKeyFenceExpectation(POST_CUTOVER_TABLE_INFO);
    assert.equal(validateRoutingKeyFenceOnPartition(service, postFence, 'tables'), null);

    // Custom non-PK partition_key does not falsely trip against SQLite pkCols,
    // yet trips if the custom partition_key column itself is renamed.
    db.exec('CREATE TABLE events (event_id INTEGER PRIMARY KEY, tenant_id INTEGER)');
    const customInfo = {
      table_id: 'events',
      table_name: 'events',
      partition_key: 'tenant_id',
      schema_definition: JSON.stringify({
        columns: [
          {name: 'event_id', type: 'INTEGER', primaryKey: true},
          {name: 'tenant_id', type: 'INTEGER'},
        ],
        primaryKey: ['event_id'],
      }),
    };
    const customService = {db, tableId: 'events', tableName: 'events', partitionId: 'events-p1'};
    const customFence = resolveRoutingKeyFenceExpectation(customInfo);
    assert.equal(customFence[EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD], false);
    assert.equal(validateRoutingKeyFenceOnPartition(customService, customFence, 'tables'), null);

    db.exec('ALTER TABLE events RENAME COLUMN tenant_id TO org_id');
    const customRefusal = validateRoutingKeyFenceOnPartition(customService, customFence, 'tables');
    assert.equal(customRefusal?.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
  } finally {
    db.close();
  }
});

test('M18: routing-key validation uses SQLite ASCII-only identifier equality and surfaces explicit unavailability', () => {
  const db = new Database(':memory:');
  try {
    // SQLite folds ASCII A-Z <-> a-z, but treats non-ASCII 'Ä' and 'ä' as DISTINCT identifiers.
    db.exec('CREATE TABLE i18n ("Ä" INTEGER PRIMARY KEY, name TEXT)');
    const service = {db, tableId: 'i18n', tableName: 'i18n', partitionId: 'i18n-p1'};
    const upperExpectation = {
      [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: ['Ä'],
      [EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD]: true,
    };
    const lowerExpectation = {
      [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: ['ä'],
      [EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD]: true,
    };
    assert.equal(validateRoutingKeyFenceOnPartition(service, upperExpectation, 'tables'), null);
    const unicodeMismatch = validateRoutingKeyFenceOnPartition(service, lowerExpectation, 'tables');
    assert.equal(unicodeMismatch?.success, false);
    assert.equal(unicodeMismatch?.errorCode, QUERY_ERROR_CODE.STALE_PARTITION_EPOCH);
    assert.equal(unicodeMismatch?.reason, ROUTING_KEY_FENCE_REASON.PHYSICAL_COLUMN_ABSENT);

    // ASCII case folding still matches ('ID' === 'id').
    db.exec('CREATE TABLE ascii_tbl (id INTEGER PRIMARY KEY, val TEXT)');
    const asciiSvc = {db, tableId: 'ascii_tbl', tableName: 'ascii_tbl', partitionId: 'ascii_tbl-p1'};
    assert.equal(validateRoutingKeyFenceOnPartition(asciiSvc, {
      [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: ['ID'],
      [EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD]: true,
    }, 'tables'), null);
  } finally {
    db.close();
  }
});

test('M18: routing-key validation surfaces explicit unavailability for missing/invalid expectations and missing physical metadata', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE ascii_tbl (id INTEGER PRIMARY KEY, val TEXT)');
    const asciiSvc = {db, tableId: 'ascii_tbl', tableName: 'ascii_tbl', partitionId: 'ascii_tbl-p1'};

    // Missing routing expectation from tableInfo marks explicit unavailability (never silently skipped).
    const unextractable = resolveRoutingKeyFenceExpectation({table_id: 'broken', table_name: 'broken'});
    assert.equal(unextractable[EXPECTED_ROUTING_KEY_COLUMNS_FIELD], null);
    assert.equal(
      unextractable[EXPECTED_ROUTING_KEY_UNAVAILABLE_FIELD],
      ROUTING_KEY_FENCE_REASON.EXPECTATION_UNAVAILABLE,
    );
    const unavailableExpRefusal = validateRoutingKeyFenceOnPartition(asciiSvc, unextractable, 'tables');
    assert.equal(unavailableExpRefusal.success, false);
    assert.equal(unavailableExpRefusal.routingKeyFenceUnavailable, true);
    assert.equal(unavailableExpRefusal.reason, ROUTING_KEY_FENCE_REASON.EXPECTATION_UNAVAILABLE);

    // Malformed explicit routing expectation fails closed.
    const invalidExpRefusal = validateRoutingKeyFenceOnPartition(asciiSvc, {
      [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: [],
    }, 'tables');
    assert.equal(invalidExpRefusal.success, false);
    assert.equal(invalidExpRefusal.routingKeyFenceUnavailable, true);
    assert.equal(invalidExpRefusal.reason, ROUTING_KEY_FENCE_REASON.EXPECTATION_INVALID);

    // Missing physical table metadata surfaces explicit unavailability (never silently returns null).
    const missingPhysicalSvc = {db, tableId: 'nonexistent', tableName: 'nonexistent', partitionId: 'nonexistent-p1'};
    const missingMetaRefusal = validateRoutingKeyFenceOnPartition(missingPhysicalSvc, {
      [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: ['id'],
      [EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD]: true,
    }, 'tables');
    assert.equal(missingMetaRefusal.success, false);
    assert.equal(missingMetaRefusal.routingKeyFenceUnavailable, true);
    assert.equal(
      missingMetaRefusal.reason,
      ROUTING_KEY_FENCE_REASON.PHYSICAL_METADATA_UNAVAILABLE,
    );
  } finally {
    db.close();
  }
});

test('M18: reserved, hyphenated, and dotted SQLite table names are double-quoted cleanly in PRAGMA metadata reads', () => {
  const db = new Database(':memory:');
  try {
    for (const specialTable of ['order', 'my-table', 'global.audit']) {
      const quoted = `"${specialTable.replaceAll('"', '""')}"`;
      db.exec(`CREATE TABLE ${quoted} (id INTEGER PRIMARY KEY, val TEXT UNIQUE)`);
      const svc = {
        db,
        tableId: specialTable,
        tableName: specialTable,
        partitionId: `${specialTable}-p1`,
      };
      const pass = validateRoutingKeyFenceOnPartition(svc, {
        [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: ['ID'],
        [EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD]: true,
      }, specialTable);
      assert.equal(pass, null, `valid routing key on quoted table ${specialTable} must pass`);
      const mismatch = validateRoutingKeyFenceOnPartition(svc, {
        [EXPECTED_ROUTING_KEY_COLUMNS_FIELD]: ['val'],
        [EXPECTED_ROUTING_KEY_MATCHES_PK_FIELD]: true,
      }, specialTable);
      assert.equal(mismatch?.success, false, `mismatch on quoted table ${specialTable} refuses`);
      assert.equal(mismatch?.reason, ROUTING_KEY_FENCE_REASON.PHYSICAL_PK_CHANGED);
    }
  } finally {
    db.close();
  }
});
