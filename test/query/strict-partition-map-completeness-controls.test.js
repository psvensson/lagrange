/**
 * Comprehensive positive and negative controls for strict partition-map
 * completeness across boundary presence (null vs undefined), descriptor shape,
 * table identity, active/mixed partition versions, all 5 key types, bootstrap
 * recovery overlays, GSI discovery/routing, SELECT pruning, INSERT/UPDATE/DELETE,
 * SELECT ... FOR UPDATE (including single-candidate), and cross-partition UNIQUE.
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import Database from 'better-sqlite3';

import {SQLQueryEngine} from '../../src/query/sql-query-engine.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {PartitionResolver} from '../../src/query/partition-resolver.js';
import {DistributedWriteCoordinator} from
  '../../src/query/distributed/distributed-write-coordinator.js';
import {
  executeLockingReadReservations,
} from '../../src/query/sql-locking-read-execution.js';
import {
  clearMemoryReservations,
} from '../../src/partition/partition-locking-read-reservation.js';
import {
  ensureLockingReadTableInitialized,
} from '../../src/partition/partition-locking-read-store.js';
import {
  PARTITION_MAP_INCOMPLETE_REASON,
  assertCompleteTablePartitionMap,
  evaluateTablePartitionMapCompleteness,
} from '../../src/partition/partition-routing-completeness.js';
import {
  discoverPartitionsForTargets,
} from '../../src/index-management/global-index-partition-discovery.js';
import {
  GLOBAL_INDEX_ACCESS_PATH,
  GlobalIndexReadRouter,
} from '../../src/index-management/global-index-read-router.js';
import {GLOBAL_INDEX_STATE} from '../../src/index-management/index-constants.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {PG_ERROR_CODE} from '../../src/runtime/pgwire-protocol-constants.js';
import {resolveFailureSqlState} from '../../src/runtime/pgwire-result-mapper.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CACHE_CDC_OPERATIONS as CDC_OP} from '../../src/cache/cache-constants.js';
import {TABLES, SERVICE_TYPE, SERVICE_STATUS} from '../../src/constants/index.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {createCommittedServeEligibilityOwner} from
  '../control-plane/serve-eligibility-test-support.js';

ConfigurationManager.getInstance().initialize();

const NODE_ID = 'node-strict-1';
const ITEMS_DDL =
  'CREATE TABLE items (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT)';
const ITEMS_SCHEMA = {
  tableName: 'items',
  columns: [
    {name: 'id', type: 'INTEGER', primaryKey: true, notNull: true},
    {name: 'email', type: 'TEXT', unique: true},
    {name: 'name', type: 'TEXT'},
  ],
  primaryKey: ['id'],
  tableConstraints: [],
};

function assertUnavailableError(err, expectedReason = null) {
  assert.equal(err.errorCode, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
  assert.equal(err.code, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
  assert.equal(err.deferRetry, true);
  assert.equal(resolveFailureSqlState(err), PG_ERROR_CODE.CANNOT_CONNECT_NOW);
  if (expectedReason) {
    assert.equal(err.completeness?.reason, expectedReason);
  }
  return true;
}

function makeServiceRow(partitionId) {
  return {
    service_id: `${partitionId}-r1`,
    partition_id: partitionId,
    service_type: SERVICE_TYPE.PARTITION,
    node_id: NODE_ID,
    address: `${NODE_ID}/partition/${partitionId}`,
    status: SERVICE_STATUS.ACTIVE,
    raft_role: 'leader',
    updated_at: 2000,
  };
}

function createSqliteEngineHarness({tableRow, partitionRows, seedRowsByPartition = {}}) {
  const cache = new SystemTableCache();
  cache.applySystemTableChange(TABLES.TABLES, CDC_OP.UPSERT, tableRow, {
    sourcePartition: 'tables-p1',
    sourceLogIndex: 1,
  });
  const dbs = new Map();
  for (const part of partitionRows) {
    cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.UPSERT, part, {
      sourcePartition: 'partitions-p1',
      sourceLogIndex: 1,
    });
    cache.applySystemTableChange(
      TABLES.SERVICES,
      CDC_OP.UPSERT,
      makeServiceRow(part.partition_id),
      {sourcePartition: 'services-p1', sourceLogIndex: 1},
    );
    const db = new Database(':memory:');
    db.exec(ITEMS_DDL);
    ensureLockingReadTableInitialized(db, {readOnly: false});
    for (const {sql, params} of seedRowsByPartition[part.partition_id] || []) {
      db.prepare(sql).run(...params);
    }
    dbs.set(part.partition_id, db);
  }

  const delivered = [];
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: cache,
    messageRouter: {
      async deliver(address, payload) {
        const pid = address.split('/').at(-1);
        delivered.push({pid, sql: payload.sql});
        const db = dbs.get(pid);
        const stmt = db.prepare(payload.sql);
        if (stmt.reader) {
          return buildDeliveryEnvelope(
            {acknowledged: true},
            {success: true, rows: stmt.all(...(payload.params || [])), rowSetComplete: true},
          );
        }
        const info = stmt.run(...(payload.params || []));
        return buildDeliveryEnvelope(
          {acknowledged: true},
          {success: true, rows: [], affectedRows: info.changes, changes: info.changes},
        );
      },
    },
  });

  return {
    engine,
    cache,
    dbs,
    delivered,
    close() {
      for (const db of dbs.values()) db.close();
    },
  };
}

test('negative controls: missing, partial, and undefined boundary fields strictly fail closed', () => {
  const missingBoundCases = [
    ['single partition missing both bounds', [{partition_id: 'p1'}]],
    ['multi-partition bound-less bypass removed', [{partition_id: 'p1'}, {partition_id: 'p2'}]],
    ['missing start bound', [{partition_id: 'p1', partition_key_end: null}]],
    ['missing end bound', [{partition_id: 'p1', partition_key_start: null}]],
    ['explicit undefined start vs null', [{partition_id: 'p1', partition_key_start: undefined, partition_key_end: null}]],
    ['explicit undefined end vs null', [{partition_id: 'p1', partition_key_start: null, partition_key_end: undefined}]],
    ['camelCase missing end', [{partition_id: 'p1', partitionKeyStart: null}]],
    ['camelCase explicit undefined start', [{partition_id: 'p1', partitionKeyStart: undefined, partitionKeyEnd: null}]],
    ['keyRange missing end', [{partition_id: 'p1', keyRange: {start: null}}]],
    ['keyRange explicit undefined start', [{partition_id: 'p1', keyRange: {start: undefined, end: null}}]],
    [
      'multi-partition with one missing bounds',
      [
        {partition_id: 'p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
        {partition_id: 'p2', partition_key_type: 'INTEGER'},
      ],
    ],
  ];

  for (const [label, partitions] of missingBoundCases) {
    const res = evaluateTablePartitionMapCompleteness(null, partitions);
    assert.equal(res.complete, false, label);
    assert.equal(res.reason, PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS, label);
  }
});

test('negative controls: malformed descriptors, duplicate IDs, gaps, overlaps, and unbounded anomalies', () => {
  for (const badEntry of [null, undefined, 'p1', 42, [], {partition_key_start: null, partition_key_end: null}, {partition_id: '   ', partition_key_start: null, partition_key_end: null}]) {
    const res = evaluateTablePartitionMapCompleteness(null, [badEntry]);
    assert.equal(res.complete, false);
    assert.equal(res.reason, PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_DESCRIPTOR);
  }

  const dupId = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 50, partition_key_type: 'INTEGER'},
    {partition_id: 'p1', partition_key_start: 50, partition_key_end: null, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(dupId.complete, false);
  assert.equal(dupId.reason, PARTITION_MAP_INCOMPLETE_REASON.DUPLICATE_PARTITION_ID);

  const gap = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 50, partition_key_type: 'INTEGER'},
    {partition_id: 'p2', partition_key_start: 75, partition_key_end: null, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(gap.reason, PARTITION_MAP_INCOMPLETE_REASON.RANGE_GAP);

  const overlap = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
    {partition_id: 'p2', partition_key_start: 99, partition_key_end: null, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(overlap.reason, PARTITION_MAP_INCOMPLETE_REASON.RANGE_OVERLAP);

  const zeroWidthSpan = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
    {partition_id: 'p2', partition_key_start: 100, partition_key_end: 100, partition_key_type: 'INTEGER'},
    {partition_id: 'p3', partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(zeroWidthSpan.reason, PARTITION_MAP_INCOMPLETE_REASON.RANGE_OVERLAP);

  const missingLower = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: 0, partition_key_end: 100, partition_key_type: 'INTEGER'},
    {partition_id: 'p2', partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(missingLower.reason, PARTITION_MAP_INCOMPLETE_REASON.MISSING_LOWER_UNBOUNDED);

  const missingUpper = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
    {partition_id: 'p2', partition_key_start: 100, partition_key_end: 200, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(missingUpper.reason, PARTITION_MAP_INCOMPLETE_REASON.MISSING_UPPER_UNBOUNDED);

  const unboundedInterior = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: null, partition_key_type: 'INTEGER'},
    {partition_id: 'p2', partition_key_start: 100, partition_key_end: 200, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(
    unboundedInterior.reason,
    PARTITION_MAP_INCOMPLETE_REASON.UNBOUNDED_INTERIOR_PARTITION,
  );
});

test('negative controls: malformed boundary types, missing keyType on finite bounds, and invalid partition_count', () => {
  const validSingle = [{partition_id: 'p1', partition_key_start: null, partition_key_end: null}];
  for (const badCount of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, '1', false]) {
    const res = evaluateTablePartitionMapCompleteness({partition_count: badCount}, validSingle);
    assert.equal(res.complete, false, `partition_count=${String(badCount)}`);
    assert.equal(res.reason, PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_COUNT);
  }

  // Missing keyType on finite boundaries must fail closed (never skip decoding).
  const missingKeyType = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 100},
    {partition_id: 'p2', partition_key_start: 100, partition_key_end: null},
  ]);
  assert.equal(missingKeyType.complete, false);
  assert.equal(missingKeyType.reason, PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_KEY_TYPE);

  // Infinity, -Infinity, NaN, wrong scalar types, malformed composite JSON, unknown key type.
  const badEncodingCases = [
    ['REAL Infinity', 'REAL', Number.POSITIVE_INFINITY],
    ['REAL -Infinity', 'REAL', Number.NEGATIVE_INFINITY],
    ['REAL NaN', 'REAL', Number.NaN],
    ['INTEGER Infinity', 'INTEGER', Number.POSITIVE_INFINITY],
    ['INTEGER non-integer float', 'INTEGER', 12.5],
    ['INTEGER non-numeric string', 'INTEGER', 'not-a-number'],
    ['TEXT numeric boundary', 'TEXT', 123],
    ['BLOB numeric boundary', 'BLOB', 123],
    ['COMPOSITE invalid JSON', 'COMPOSITE', '{broken'],
    ['COMPOSITE empty tuple', 'COMPOSITE', '[]'],
    ['COMPOSITE null element', 'COMPOSITE', '[null, "x"]'],
    ['unknown key type', 'UNKNOWN_TYPE', 'abc'],
  ];

  for (const [label, keyType, badBound] of badEncodingCases) {
    const res = evaluateTablePartitionMapCompleteness(null, [
      {partition_id: 'p1', partition_key_start: null, partition_key_end: badBound, partition_key_type: keyType},
      {partition_id: 'p2', partition_key_start: badBound, partition_key_end: null, partition_key_type: keyType},
    ]);
    assert.equal(res.complete, false, label);
    assert.equal(res.reason, PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING, label);
  }

  // Mismatched tableInfo vs partition partition_key_type fails closed.
  const conflictingTypes = evaluateTablePartitionMapCompleteness(
    {table_name: 'items', partition_key_type: 'INTEGER'},
    [{partition_id: 'p1', table_name: 'items', partition_key_start: null, partition_key_end: null, partition_key_type: 'TEXT'}],
  );
  assert.equal(conflictingTypes.complete, false);
  assert.equal(conflictingTypes.reason, PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING);
});

test('negative controls: stale partition versions, mixed generations, and table identity mismatches', () => {
  // Stale partition_version vs tableInfo.active_partition_version.
  const stale = evaluateTablePartitionMapCompleteness(
    {table_name: 'items', active_partition_version: 3, partition_count: 1},
    [{partition_id: 'items-p1', table_name: 'items', partition_key_start: null, partition_key_end: null, partition_version: 2}],
    {tableName: 'items'},
  );
  assert.equal(stale.complete, false);
  assert.equal(stale.reason, PARTITION_MAP_INCOMPLETE_REASON.STALE_PARTITION_VERSION);

  // Missing partition_version when active_partition_version is declared.
  const missingVer = evaluateTablePartitionMapCompleteness(
    {table_name: 'items', active_partition_version: 2, partition_count: 1},
    [{partition_id: 'items-p1', table_name: 'items', partition_key_start: null, partition_key_end: null}],
    {tableName: 'items'},
  );
  assert.equal(missingVer.complete, false);
  assert.equal(missingVer.reason, PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION);

  // Invalid active_partition_version and invalid partition_version.
  for (const badVer of [0, -1, 1.5, '2', Number.NaN]) {
    const badActive = evaluateTablePartitionMapCompleteness(
      {table_name: 'items', active_partition_version: badVer},
      [{partition_id: 'items-p1', partition_key_start: null, partition_key_end: null, partition_version: 1}],
    );
    assert.equal(badActive.reason, PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION);

    const badPartVer = evaluateTablePartitionMapCompleteness(
      null,
      [{partition_id: 'items-p1', partition_key_start: null, partition_key_end: null, partition_version: badVer}],
    );
    assert.equal(badPartVer.reason, PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION);
  }

  // Mixed generations without tableInfo.
  const mixedGen = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER', partition_version: 1},
    {partition_id: 'p2', partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER', partition_version: 2},
  ]);
  assert.equal(mixedGen.complete, false);
  assert.equal(mixedGen.reason, PARTITION_MAP_INCOMPLETE_REASON.MIXED_PARTITION_VERSIONS);

  // Mixed versioned + unversioned without tableInfo.
  const mixedPresence = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER', partition_version: 2},
    {partition_id: 'p2', partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(mixedPresence.complete, false);
  assert.equal(mixedPresence.reason, PARTITION_MAP_INCOMPLETE_REASON.MIXED_PARTITION_VERSIONS);

  // Table identity mismatches: tableInfo mismatch, partition mismatch, mixed sibling tables.
  assert.throws(
    () => assertCompleteTablePartitionMap(
      'users',
      {table_name: 'orders'},
      [{partition_id: 'p1', partition_key_start: null, partition_key_end: null}],
    ),
    (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH),
  );
  assert.throws(
    () => assertCompleteTablePartitionMap(
      'users',
      null,
      [{partition_id: 'p1', table_name: 'orders', partition_key_start: null, partition_key_end: null}],
    ),
    (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH),
  );
  const mixedSiblingTables = evaluateTablePartitionMapCompleteness(null, [
    {partition_id: 'p1', table_name: 'users', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
    {partition_id: 'p2', table_name: 'orders', partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER'},
  ]);
  assert.equal(mixedSiblingTables.complete, false);
  assert.equal(mixedSiblingTables.reason, PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH);
});

test('positive controls: valid single-partition shapes and all 5 multi-partition key types pass completeness', () => {
  // Single-partition (-inf, +inf) via snake_case, camelCase, and keyRange.
  const singlePartitionVariants = [
    [{partition_id: 'p1', partition_key_start: null, partition_key_end: null}],
    [{partitionId: 'p1', partitionKeyStart: null, partitionKeyEnd: null}],
    [{partition_id: 'p1', keyRange: {start: null, end: null}}],
  ];
  for (const single of singlePartitionVariants) {
    assert.equal(
      evaluateTablePartitionMapCompleteness({partition_count: 1}, single).complete,
      true,
    );
  }

  // INTEGER (including 64-bit BigInt and integer strings).
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_name: 't_int', partition_count: 3, active_partition_version: 2, partition_key_type: 'INTEGER'},
      [
        {partition_id: 'p1', table_name: 't_int', partition_key_start: null, partition_key_end: -10, partition_version: 2},
        {partition_id: 'p2', table_name: 't_int', partition_key_start: '-10', partition_key_end: 9007199254740993n, partition_version: 2},
        {partition_id: 'p3', table_name: 't_int', partition_key_start: '9007199254740993', partition_key_end: null, partition_version: 2},
      ],
      {tableName: 't_int'},
    ).complete,
    true,
  );

  // REAL
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_name: 't_real', partition_count: 2, partition_key_type: 'REAL'},
      [
        {partition_id: 'p1', table_name: 't_real', partition_key_start: null, partition_key_end: 12.5},
        {partition_id: 'p2', table_name: 't_real', partition_key_start: '12.5', partition_key_end: null},
      ],
      {tableName: 't_real'},
    ).complete,
    true,
  );

  // TEXT
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_name: 't_text', partition_count: 2, partition_key_type: 'TEXT'},
      [
        {partition_id: 'p1', table_name: 't_text', partition_key_start: null, partition_key_end: 'mango'},
        {partition_id: 'p2', table_name: 't_text', partition_key_start: 'mango', partition_key_end: null},
      ],
      {tableName: 't_text'},
    ).complete,
    true,
  );

  // BLOB (Buffer and base64 string)
  const midBuf = Buffer.from([0x01, 0x20, 0x30]);
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_name: 't_blob', partition_count: 2, partition_key_type: 'BLOB'},
      [
        {partition_id: 'p1', table_name: 't_blob', partition_key_start: null, partition_key_end: midBuf},
        {partition_id: 'p2', table_name: 't_blob', partition_key_start: midBuf.toString('base64'), partition_key_end: null},
      ],
      {tableName: 't_blob'},
    ).complete,
    true,
  );

  // COMPOSITE (JSON tuple string and tuple array)
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_name: 't_comp', partition_count: 2, partition_key_type: 'COMPOSITE'},
      [
        {partition_id: 'p1', table_name: 't_comp', partition_key_start: null, partition_key_end: JSON.stringify(['acct-1', 50])},
        {partition_id: 'p2', table_name: 't_comp', partition_key_start: ['acct-1', 50], partition_key_end: null},
      ],
      {tableName: 't_comp'},
    ).complete,
    true,
  );
});

test('bootstrap recovery overlay emits authoritative (-inf, +inf) bounds for system tables and never fabricates user bounds', () => {
  const cache = new SystemTableCache();
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: cache,
    messageRouter: {
      deliver: async () => buildDeliveryEnvelope({acknowledged: true}, {success: true, rows: []}),
    },
  });

  const installed = engine.installRecoveryRoutingOverlayEntry(
    'tables-p1',
    TABLES.TABLES,
    [makeServiceRow('tables-p1')],
  );
  assert.equal(installed, true);
  const overlayParts = engine.getTablePartitions(TABLES.TABLES);
  assert.equal(overlayParts.length, 1);
  assert.equal(overlayParts[0].partition_key_start, null);
  assert.equal(overlayParts[0].partition_key_end, null);
  assert.equal(overlayParts[0].partition_version, 1);
  assert.equal(overlayParts[0].state, 'NORMAL');
  assert.equal(overlayParts[0].table_name, TABLES.TABLES);
  assert.equal(overlayParts[0].partition_key_type, 'TEXT');
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_name: TABLES.TABLES, partition_count: 1, active_partition_version: 1},
      overlayParts,
      {tableName: TABLES.TABLES},
    ).complete,
    true,
  );

  // User-table overlay without bounds must NOT have null bounds fabricated.
  const userOverlayOk = engine.maybeInstallBootstrapLeaderOverlay('user_tbl-p1', {
    partitionMetadata: {
      partition_id: 'user_tbl-p1',
      table_name: 'user_tbl',
      partition_version: 1,
      state: 'NORMAL',
    },
    serviceRows: [makeServiceRow('user_tbl-p1')],
  });
  assert.equal(userOverlayOk, true);
  const userOverlayPartition = engine.getBootstrapRoutingOverlayPartition('user_tbl-p1');
  assert.equal(Object.hasOwn(userOverlayPartition, 'partition_key_start'), false);
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_name: 'user_tbl', partition_count: 1, active_partition_version: 1},
      [userOverlayPartition],
      {tableName: 'user_tbl'},
    ).reason,
    PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS,
  );
});

test('GSI discovery and GlobalIndexReadRouter preserve absent bounds and fail closed on missing/empty/stale maps', async () => {
  // Missing boundary fields MUST NOT be coerced to null by discoverPartitionsForTargets.
  assert.throws(
    () => discoverPartitionsForTargets(
      {
        sqlQueryEngine: {
          getTableInfo: () => ({table_name: 'users', partition_count: 1, active_partition_version: 1}),
          getTablePartitions: () => [{partition_id: 'users-p1', table_name: 'users', partition_version: 1}],
        },
      },
      {partitionRows: []},
      ['users'],
    ),
    (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS),
  );

  // Merging an authoritative cache entry with explicit bounds + bound-less service directory entry preserves explicit bounds.
  const merged = discoverPartitionsForTargets(
    {
      systemTableCache: {
        getAll: () => [
          {partition_id: 'users-p1', table_name: 'users', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
          {partition_id: 'users-p2', table_name: 'users', partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER'},
        ],
      },
      partitionServices: [
        {partitionId: 'users-p1', tableName: 'users'},
        {partitionId: 'users-p2', tableName: 'users'},
      ],
    },
    {partitionRows: []},
    ['users'],
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].partition_key_start, null);
  assert.equal(merged[0].partition_key_end, 100);
  assert.equal(merged[1].partition_key_start, 100);
  assert.equal(merged[1].partition_key_end, null);

  // Positive control: GlobalIndexReadRouter succeeds on complete base + index partition maps.
  const validRouter = new GlobalIndexReadRouter({
    getIndexCatalog: () => [{
      index_name: 'idx_users_email',
      column_names: ['email'],
      is_global: 1,
      state: GLOBAL_INDEX_STATE.READ_WRITE,
    }],
    getTableInfo: (name) => (name === 'users' ?
      {table_name: 'users', partition_count: 2, active_partition_version: 2, partition_key_type: 'INTEGER'} :
      {table_name: '__idx_users_idx_users_email', partition_count: 2, active_partition_version: 1, partition_key_type: 'TEXT'}),
    getBaseTablePartitions: () => [
      {partition_id: 'users-p1', table_name: 'users', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER', partition_version: 2},
      {partition_id: 'users-p2', table_name: 'users', partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER', partition_version: 2},
    ],
    getIndexPartitions: () => [
      {partition_id: 'idx-p1', table_name: '__idx_users_idx_users_email', partition_key_start: null, partition_key_end: 'm', partition_key_type: 'TEXT', partition_version: 1},
      {partition_id: 'idx-p2', table_name: '__idx_users_idx_users_email', partition_key_start: 'm', partition_key_end: null, partition_key_type: 'TEXT', partition_version: 1},
    ],
  });
  const plan = validRouter.planAccessPath({
    tableName: 'users',
    whereClause: {email: 'z@example.com'},
    projectedColumns: ['*'],
    basePartitionKey: 'id',
  });
  assert.equal(plan.accessPath, GLOBAL_INDEX_ACCESS_PATH.GLOBAL_SECONDARY_INDEX);
  assert.deepEqual(plan.indexPartitions, ['idx-p2']);

  // Negative controls: empty base partitions, missing bounds, and stale version fail closed.
  const emptyBaseRouter = new GlobalIndexReadRouter({
    getIndexCatalog: () => [],
    getBaseTablePartitions: () => [],
  });
  assert.throws(
    () => emptyBaseRouter.planAccessPath({tableName: 'users', whereClause: {id: 1}, basePartitionKey: 'id'}),
    (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.EMPTY_PARTITION_MAP),
  );
  await assert.rejects(
    () => emptyBaseRouter.executeStage2BaseLookup({
      tableName: 'users',
      candidateEntries: [{__base_pk_id: 1, __base_partition_id: 'users-p1'}],
    }),
    (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.EMPTY_PARTITION_MAP),
  );

  const staleBaseRouter = new GlobalIndexReadRouter({
    getIndexCatalog: () => [],
    getTableInfo: () => ({table_name: 'users', partition_count: 1, active_partition_version: 2}),
    getBaseTablePartitions: () => [
      {partition_id: 'users-p1', table_name: 'users', partition_key_start: null, partition_key_end: null, partition_version: 1},
    ],
  });
  assert.throws(
    () => staleBaseRouter.planAccessPath({tableName: 'users', whereClause: {id: 1}, basePartitionKey: 'id'}),
    (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.STALE_PARTITION_VERSION),
  );
});

test('end-to-end SELECT pruning, INSERT/UPDATE/DELETE, SELECT ... FOR UPDATE, and UNIQUE: complete passes, missing-bound/stale fail closed', async () => {
  const validTable = {
    table_id: 'items',
    table_name: 'items',
    partition_key: 'id',
    primary_key: 'id',
    partition_key_type: 'INTEGER',
    schema_definition: JSON.stringify(ITEMS_SCHEMA),
    partition_count: 2,
    active_partition_version: 2,
    created_at: 1000,
    updated_at: 2000,
  };
  const validParts = [
    {
      partition_id: 'items-p1', table_id: 'items', table_name: 'items',
      partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER',
      partition_version: 2, state: 'NORMAL', leader_node_id: NODE_ID, updated_at: 2000,
    },
    {
      partition_id: 'items-p2', table_id: 'items', table_name: 'items',
      partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER',
      partition_version: 2, state: 'NORMAL', leader_node_id: NODE_ID, updated_at: 2000,
    },
  ];

  // Positive control: complete map succeeds across SELECT pruning, INSERT, UPDATE, DELETE, UNIQUE, and FOR UPDATE.
  const hValid = createSqliteEngineHarness({
    tableRow: validTable,
    partitionRows: validParts,
    seedRowsByPartition: {
      'items-p1': [{sql: 'INSERT INTO items (id, email, name) VALUES (?, ?, ?)', params: [10, 'a@x', 'alpha']}],
      'items-p2': [{sql: 'INSERT INTO items (id, email, name) VALUES (?, ?, ?)', params: [150, 'b@x', 'beta']}],
    },
  });
  try {
    hValid.delivered.length = 0;
    const prunedSelect = await hValid.engine.executeQuery('SELECT id, name FROM items WHERE id = ?', [150]);
    assert.equal(prunedSelect.success, true, prunedSelect.error);
    assert.deepEqual(prunedSelect.rows, [{id: 150, name: 'beta'}]);
    assert.deepEqual(hValid.delivered.map((d) => d.pid), ['items-p2'], 'SELECT pruned strictly to items-p2');

    const ins = await hValid.engine.executeQuery(
      'INSERT INTO items (id, email, name) VALUES (?, ?, ?)', [200, 'c@x', 'gamma'],
    );
    assert.equal(ins.success, true, ins.error);
    assert.equal(ins.affectedRows, 1);

    const dupUnique = await hValid.engine.executeQuery(
      'INSERT INTO items (id, email, name) VALUES (?, ?, ?)', [201, 'a@x', 'dup'],
    );
    assert.equal(dupUnique.success, false, 'cross-partition UNIQUE rejects duplicate across partitions');

    const upd = await hValid.engine.executeQuery('UPDATE items SET name = ? WHERE id = ?', ['gamma2', 200]);
    assert.equal(upd.success, true, upd.error);
    assert.equal(upd.affectedRows, 1);

    const del = await hValid.engine.executeQuery('DELETE FROM items WHERE id = ?', [200]);
    assert.equal(del.success, true, del.error);
    assert.equal(del.affectedRows, 1);

    // Locking read on valid complete map succeeds.
    clearMemoryReservations();
    const lockAst = new SQLParser('SELECT id, name FROM items WHERE id = 150 FOR UPDATE', {dialect: 'sqlite'}).parse();
    const lockEngine = {
      getTableInfo: () => validTable,
      getTablePartitions: () => validParts,
      partitionResolver: new PartitionResolver(),
      partitionServicesProvider: () => new Map([
        ['items-p1', {db: hValid.dbs.get('items-p1'), partitionId: 'items-p1'}],
        ['items-p2', {db: hValid.dbs.get('items-p2'), partitionId: 'items-p2'}],
      ]),
    };
    const lockOk = await executeLockingReadReservations({
      engine: lockEngine,
      ast: lockAst,
      sessionId: 's-lock-ok',
      transactionRead: {identity: {transactionId: 'tx-lock-ok'}},
      candidatePartitions: ['items-p2'],
      selectResult: {success: true, rows: [{id: 150, name: 'beta'}], partitions: ['items-p2']},
    });
    assert.equal(lockOk.success, true);

    // Negative control: single-candidate SELECT ... FOR UPDATE MUST NOT bypass completeness when bounds are missing or version is stale.
    const missingBoundLockEngine = {
      ...lockEngine,
      getTableInfo: () => ({...validTable, partition_count: 1}),
      getTablePartitions: () => [{partition_id: 'items-p2', table_name: 'items', partition_version: 2}],
    };
    await assert.rejects(
      () => executeLockingReadReservations({
        engine: missingBoundLockEngine,
        ast: lockAst,
        sessionId: 's-lock-bad-bounds',
        transactionRead: {identity: {transactionId: 'tx-lock-bad-bounds'}},
        candidatePartitions: ['items-p2'],
        selectResult: {success: true, rows: [{id: 150, name: 'beta'}], partitions: ['items-p2']},
      }),
      (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS),
    );

    const staleLockEngine = {
      ...lockEngine,
      getTablePartitions: () => validParts.map((p) => ({...p, partition_version: 1})),
    };
    await assert.rejects(
      () => executeLockingReadReservations({
        engine: staleLockEngine,
        ast: lockAst,
        sessionId: 's-lock-stale',
        transactionRead: {identity: {transactionId: 'tx-lock-stale'}},
        candidatePartitions: ['items-p2'],
        selectResult: {success: true, rows: [{id: 150, name: 'beta'}], partitions: ['items-p2']},
      }),
      (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.STALE_PARTITION_VERSION),
    );
  } finally {
    clearMemoryReservations();
    hValid.close();
  }

  // Negative control: missing boundary fields fail closed across SELECT pruning, INSERT, UPDATE, DELETE.
  const missingBoundParts = [
    {partition_id: 'items-p1', table_id: 'items', table_name: 'items', partition_version: 2, state: 'NORMAL', leader_node_id: NODE_ID, updated_at: 2000},
    {partition_id: 'items-p2', table_id: 'items', table_name: 'items', partition_version: 2, state: 'NORMAL', leader_node_id: NODE_ID, updated_at: 2000},
  ];
  const hMissing = createSqliteEngineHarness({
    tableRow: validTable,
    partitionRows: missingBoundParts,
  });
  try {
    for (const [sql, params] of [
      ['SELECT id, name FROM items WHERE id = ?', [150]],
      ['INSERT INTO items (id, email, name) VALUES (?, ?, ?)', [150, 'x@y', 'x']],
      ['UPDATE items SET name = ? WHERE id = ?', ['z', 150]],
      ['DELETE FROM items WHERE id = ?', [150]],
    ]) {
      const res = await hMissing.engine.executeQuery(sql, params);
      assert.equal(res.success, false, sql);
      assert.equal(res.errorCode, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE, sql);
      assert.equal(res.deferRetry, true, sql);
      assert.equal(resolveFailureSqlState(res), PG_ERROR_CODE.CANNOT_CONNECT_NOW, sql);
    }
  } finally {
    hMissing.close();
  }

  // Negative control: stale partition versions fail closed across SELECT pruning, INSERT, UPDATE, DELETE.
  const staleVersionParts = validParts.map((p) => ({...p, partition_version: 1}));
  const hStale = createSqliteEngineHarness({
    tableRow: validTable,
    partitionRows: staleVersionParts,
  });
  try {
    for (const [sql, params] of [
      ['SELECT id, name FROM items WHERE id = ?', [150]],
      ['INSERT INTO items (id, email, name) VALUES (?, ?, ?)', [150, 'x@y', 'x']],
      ['UPDATE items SET name = ? WHERE id = ?', ['z', 150]],
      ['DELETE FROM items WHERE id = ?', [150]],
    ]) {
      const res = await hStale.engine.executeQuery(sql, params);
      assert.equal(res.success, false, sql);
      assert.equal(res.errorCode, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE, sql);
      assert.equal(res.deferRetry, true, sql);
      assert.equal(resolveFailureSqlState(res), PG_ERROR_CODE.CANNOT_CONNECT_NOW, sql);
    }
  } finally {
    hStale.close();
  }

  // Negative control: cross-partition UNIQUE check fails closed on missing bounds and stale versions.
  const insAst = new SQLParser('INSERT INTO items (id, email, name) VALUES (10, \'dup@x\', \'n\')', {dialect: 'sqlite'}).parse();
  for (const [label, parts, expectedReason] of [
    ['missing bounds', missingBoundParts, PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS],
    ['stale version', validParts.map((p) => ({...p, partition_version: 1})), PARTITION_MAP_INCOMPLETE_REASON.STALE_PARTITION_VERSION],
  ]) {
    const coord = new DistributedWriteCoordinator({
      getTableInfo: () => validTable,
      getTablePartitions: () => parts,
      queryExecutor: {
        async executeOnPartitions() {
          return [{success: true, rows: []}];
        },
      },
    });
    await assert.rejects(
      () => coord.enforceCrossPartitionUniqueConstraints(insAst, []),
      (err) => assertUnavailableError(err, expectedReason),
      label,
    );
  }
});

test('negative controls (B1-B5): prototype keyRange, alias conflicts, symmetric table identity, composite/key-type uniformity, and recovery overlay guard', () => {
  // B1: Prototype-inherited keyRange must be ignored (missing_boundary_fields).
  const protoKeyRangePartition = Object.assign(
    Object.create({keyRange: {start: null, end: null}}),
    {partition_id: 'p1'},
  );
  assert.equal(
    evaluateTablePartitionMapCompleteness(null, [protoKeyRangePartition]).reason,
    PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS,
  );

  // B1: Conflicting boundary representations across snake_case, camelCase, and keyRange fail closed.
  const conflictingBoundCases = [
    [
      'snake null vs keyRange finite',
      {
        partition_id: 'p1',
        partition_key_start: null,
        partition_key_end: null,
        keyRange: {start: 10, end: 20},
        partition_key_type: 'INTEGER',
      },
    ],
    [
      'snake null vs camelCase finite',
      {
        partition_id: 'p1',
        partition_key_start: null,
        partitionKeyStart: 10,
        partition_key_end: null,
        partition_key_type: 'INTEGER',
      },
    ],
    [
      'own undefined snake does not hide conflicting camelCase vs keyRange',
      {
        partition_id: 'p1',
        partition_key_start: undefined,
        partitionKeyStart: 10,
        keyRange: {start: 20, end: null},
        partition_key_end: null,
        partition_key_type: 'INTEGER',
      },
    ],
  ];
  for (const [label, badPart] of conflictingBoundCases) {
    const res = evaluateTablePartitionMapCompleteness(null, [badPart]);
    assert.equal(res.complete, false, label);
    assert.equal(res.reason, PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING, label);
  }

  // B1 positive: own undefined snake with consistent defined camelCase alias succeeds.
  assert.equal(
    evaluateTablePartitionMapCompleteness(null, [{
      partition_id: 'p1',
      partition_key_start: undefined,
      partitionKeyStart: null,
      partition_key_end: null,
    }]).complete,
    true,
  );

  // B2: Own undefined snake_case does NOT shadow defined camelCase activePartitionVersion.
  const staleViaCamel = evaluateTablePartitionMapCompleteness(
    {table_name: 'orders', active_partition_version: undefined, activePartitionVersion: 2},
    [{
      partition_id: 'orders-p1',
      table_name: 'orders',
      partition_key_start: null,
      partition_key_end: null,
      partition_version: 1,
    }],
    {tableName: 'orders'},
  );
  assert.equal(staleViaCamel.complete, false);
  assert.equal(staleViaCamel.reason, PARTITION_MAP_INCOMPLETE_REASON.STALE_PARTITION_VERSION);

  // B2: Conflicting snake_case vs camelCase aliases fail closed across version, table_name, key_type, count, partition_id.
  assert.equal(
    evaluateTablePartitionMapCompleteness(null, [{
      partition_id: 'p1',
      partition_key_start: null,
      partition_key_end: null,
      partition_version: 2,
      partitionVersion: 1,
    }]).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_VERSION,
  );
  assert.equal(
    evaluateTablePartitionMapCompleteness(null, [{
      partition_id: 'p1',
      partition_key_start: null,
      partition_key_end: null,
      table_name: 'orders',
      tableName: 'evil',
    }]).reason,
    PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH,
  );
  assert.equal(
    evaluateTablePartitionMapCompleteness(null, [{
      partition_id: 'p1',
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: 'INTEGER',
      partitionKeyType: 'TEXT',
    }]).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
  );
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {partition_count: 1, partitionCount: 2},
      [{partition_id: 'p1', partition_key_start: null, partition_key_end: null}],
    ).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_COUNT,
  );
  assert.equal(
    evaluateTablePartitionMapCompleteness(null, [{
      partition_id: 'p1',
      partitionId: 'p2',
      partition_key_start: null,
      partition_key_end: null,
    }]).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_PARTITION_DESCRIPTOR,
  );

  // B3: Symmetric table_id-only tableInfo rejects wrong partition table_name.
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_id: 'orders'},
      [{
        partition_id: 'p1',
        table_name: 'WRONG_TABLE',
        partition_key_start: null,
        partition_key_end: null,
      }],
      {tableName: 'orders'},
    ).reason,
    PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH,
  );
  // B3: Matching table_id must NEVER mask an explicitly wrong table_name when tableInfo is null.
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      null,
      [{
        partition_id: 'p1',
        table_name: 'WRONG',
        table_id: 'orders',
        partition_key_start: null,
        partition_key_end: null,
      }],
      {tableName: 'orders'},
    ).reason,
    PARTITION_MAP_INCOMPLETE_REASON.TABLE_IDENTITY_MISMATCH,
  );

  // B4: Explicit tableInfo partition_key_type conflicting with composite primaryKey fails closed.
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      {table_name: 'comp', primaryKey: ['a', 'b'], partition_key_type: 'INTEGER'},
      [{partition_id: 'p1', table_name: 'comp', partition_key_start: null, partition_key_end: null}],
      {tableName: 'comp'},
    ).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
  );

  // B4: Mixed sibling key types (INTEGER vs REAL) fail closed.
  assert.equal(
    evaluateTablePartitionMapCompleteness(null, [
      {partition_id: 'p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
      {partition_id: 'p2', partition_key_start: 100, partition_key_end: null, partition_key_type: 'REAL'},
    ]).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
  );

  // B4: Leading-column prefix composite boundaries (1 <= len <= pkCols.length, emitted
  // by resolveCompositeMedianKey / resolveLeadingKeyPrefixSplit) are admitted when contiguous
  // and type-valid; oversized tuples (> pkCols.length) and prefix/full gaps fail closed.
  const compositeTableInfo = {
    table_name: 'events',
    primaryKey: ['account_id', 'seq'],
    partition_key_type: 'COMPOSITE',
    schema: {
      columns: [
        {name: 'account_id', type: 'TEXT', primaryKey: true},
        {name: 'seq', type: 'INTEGER', primaryKey: true},
      ],
      primaryKey: ['account_id', 'seq'],
    },
  };
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      compositeTableInfo,
      [
        {partition_id: 'p1', table_name: 'events', partition_key_start: null, partition_key_end: JSON.stringify(['acc-1'])},
        {partition_id: 'p2', table_name: 'events', partition_key_start: JSON.stringify(['acc-1']), partition_key_end: null},
      ],
      {tableName: 'events'},
    ).complete,
    true,
  );
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      compositeTableInfo,
      [
        {partition_id: 'p1', table_name: 'events', partition_key_start: null, partition_key_end: JSON.stringify(['acc-1'])},
        {partition_id: 'p2', table_name: 'events', partition_key_start: JSON.stringify(['acc-1']), partition_key_end: JSON.stringify(['acc-1', 10])},
        {partition_id: 'p3', table_name: 'events', partition_key_start: JSON.stringify(['acc-1', 10]), partition_key_end: null},
      ],
      {tableName: 'events'},
    ).complete,
    true,
  );
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      compositeTableInfo,
      [
        {partition_id: 'p1', table_name: 'events', partition_key_start: null, partition_key_end: JSON.stringify(['acc-1', 10, 'extra'])},
        {partition_id: 'p2', table_name: 'events', partition_key_start: JSON.stringify(['acc-1', 10, 'extra']), partition_key_end: null},
      ],
      {tableName: 'events'},
    ).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
  );
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      compositeTableInfo,
      [
        {partition_id: 'p1', table_name: 'events', partition_key_start: null, partition_key_end: JSON.stringify(['acc-1'])},
        {partition_id: 'p2', table_name: 'events', partition_key_start: JSON.stringify(['acc-1', 10]), partition_key_end: null},
      ],
      {tableName: 'events'},
    ).reason,
    PARTITION_MAP_INCOMPLETE_REASON.RANGE_GAP,
  );

  // B4: Composite element type mismatch vs declared schema column type fails closed.
  assert.equal(
    evaluateTablePartitionMapCompleteness(
      compositeTableInfo,
      [
        {partition_id: 'p1', table_name: 'events', partition_key_start: null, partition_key_end: JSON.stringify(['acc-1', 'not-int'])},
        {partition_id: 'p2', table_name: 'events', partition_key_start: JSON.stringify(['acc-1', 'not-int']), partition_key_end: null},
      ],
      {tableName: 'events'},
    ).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
  );

  // B4: Composite mixed element type at same tuple position across sibling boundaries (no schema) fails closed.
  assert.equal(
    evaluateTablePartitionMapCompleteness(null, [
      {partition_id: 'p1', partition_key_start: null, partition_key_end: ['a', 1], partition_key_type: 'COMPOSITE'},
      {partition_id: 'p2', partition_key_start: ['a', 1], partition_key_end: ['b', 'two'], partition_key_type: 'COMPOSITE'},
      {partition_id: 'p3', partition_key_start: ['b', 'two'], partition_key_end: null, partition_key_type: 'COMPOSITE'},
    ]).reason,
    PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING,
  );

  // B5: installRecoveryRoutingOverlayEntry refuses non-system user tables (never fabricates null/null bounds).
  const overlayCache = new SystemTableCache();
  const overlayEngine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: overlayCache,
    messageRouter: {
      deliver: async () => buildDeliveryEnvelope({acknowledged: true}, {success: true, rows: []}),
    },
  });
  const userRecoveryInstalled = overlayEngine.installRecoveryRoutingOverlayEntry(
    'user_orders-p1',
    'user_orders',
    [makeServiceRow('user_orders-p1')],
  );
  assert.equal(userRecoveryInstalled, false);
  assert.equal(overlayEngine.getBootstrapRoutingOverlayPartition('user_orders-p1'), null);

  // S2: GSI discovery ignores prototype-inherited keyRange and preserves conflicting own bounds so completeness fails closed.
  const protoSvc = Object.assign(
    Object.create({keyRange: {start: null, end: null}}),
    {partition_id: 'users-p1', table_name: 'users'},
  );
  assert.throws(
    () => discoverPartitionsForTargets(
      {
        sqlQueryEngine: {
          getTableInfo: () => ({table_name: 'users', partition_count: 1}),
          getTablePartitions: () => [protoSvc],
        },
      },
      {partitionRows: []},
      ['users'],
    ),
    (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.MISSING_BOUNDARY_FIELDS),
  );
  assert.throws(
    () => discoverPartitionsForTargets(
      {
        sqlQueryEngine: {
          getTableInfo: () => ({table_name: 'users', partition_count: 1, partition_key_type: 'INTEGER'}),
          getTablePartitions: () => [{
            partition_id: 'users-p1',
            table_name: 'users',
            partition_key_start: null,
            partition_key_end: null,
            keyRange: {start: 10, end: 20},
          }],
        },
      },
      {partitionRows: []},
      ['users'],
    ),
    (err) => assertUnavailableError(err, PARTITION_MAP_INCOMPLETE_REASON.INVALID_BOUNDARY_ENCODING),
  );
});
