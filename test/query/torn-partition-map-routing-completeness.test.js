/**
 * Comprehensive unit & integration witnesses for systematic torn partition-map
 * completeness and fail-closed routing across INSERT, UPDATE, DELETE, TRUNCATE,
 * SELECT, composite-prefix SELECT, JOIN, UNIQUE checks, SELECT ... FOR UPDATE,
 * straddling authoritative refreshes, epoch replanning, and GSI discovery/routing.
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
  classifyEpochReplanFailure,
} from '../../src/query/sql-query-engine-epoch-replan-shared.js';
import {
  METADATA_AUTHORITY_REFRESH_OUTCOME,
} from '../../src/query/sql-query-engine-metadata-authority-refresh.js';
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
  evaluateTablePartitionMapCompleteness,
} from '../../src/partition/partition-routing-completeness.js';
import {
  discoverPartitionsForTargets,
} from '../../src/index-management/global-index-partition-discovery.js';
import {
  GlobalIndexReadRouter,
} from '../../src/index-management/global-index-read-router.js';
import {GLOBAL_INDEX_STATE} from '../../src/index-management/index-constants.js';
import {QUERY_ERROR_CODE} from '../../src/query/query-constants.js';
import {
  PARTITION_WRITE_LEADERSHIP_REFUSAL,
} from '../../src/partition/partition-service-constants.js';
import {PG_ERROR_CODE} from '../../src/runtime/pgwire-protocol-constants.js';
import {resolveFailureSqlState} from '../../src/runtime/pgwire-result-mapper.js';
import {COMMIT_POINT_REACHED_FIELD} from
  '../../src/query/distributed/distributed-transaction-commit-point.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {CACHE_CDC_OPERATIONS as CDC_OP} from '../../src/cache/cache-constants.js';
import {TABLES, SERVICE_TYPE, SERVICE_STATUS} from '../../src/constants/index.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {buildDeliveryEnvelope} from '../../src/transport/transport-semantic-outcome.js';
import {createTransactionPersistenceGateway} from
  '../test-helpers/transaction-persistence-gateway.js';
import {answerParticipantTransactionRequest} from
  '../test-helpers/participant-protocol-double.js';
import {
  createCommittedServeEligibilityOwner,
} from '../control-plane/serve-eligibility-test-support.js';

ConfigurationManager.getInstance().initialize();

const NODE_ID = 'node-3';

const ACCOUNT_EVENTS_SCHEMA = {
  tableName: 'account_events',
  columns: [
    {name: 'account_id', type: 'TEXT', primaryKey: true, notNull: true},
    {name: 'event_id', type: 'TEXT', primaryKey: true, notNull: true},
    {name: 'payload', type: 'TEXT'},
  ],
  primaryKey: ['account_id', 'event_id'],
  tableConstraints: [],
};

const ACCOUNT_EVENTS_DDL =
  'CREATE TABLE account_events (' +
  'account_id TEXT NOT NULL, event_id TEXT NOT NULL, payload TEXT, ' +
  'PRIMARY KEY (account_id, event_id))';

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

const ITEMS_DDL =
  'CREATE TABLE items (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT)';

function makeWitness(systemTable, index) {
  const partitionId = `${systemTable}-p1`;
  return {
    state: 'observed',
    partitionId,
    role: 'leader',
    servingNodeId: NODE_ID,
    servingReplicaId: `${partitionId}-r1`,
    term: 3,
    appliedIndex: index,
    commitIndex: index,
    currentTermApplied: true,
    observedAtMs: Date.now(),
  };
}

function makeAccountEventsV6TableRow() {
  return {
    table_id: 'account_events',
    table_name: 'account_events',
    partition_key: 'account_id,event_id',
    primary_key: 'account_id,event_id',
    partition_key_type: 'COMPOSITE',
    schema_definition: JSON.stringify(ACCOUNT_EVENTS_SCHEMA),
    partition_count: 6,
    active_partition_version: 6,
    pending_partition_version: null,
    partition_transition_state: null,
    created_at: 1000,
    updated_at: 2000,
  };
}

function makeAccountEventsV6Partitions() {
  const bounds = [
    ['ae-p1', null, ['acc-1000', 'ae-1000-01']],
    ['ae-p2', ['acc-1000', 'ae-1000-01'], ['acc-1500', 'ae-1500-01']],
    ['ae-p3', ['acc-1500', 'ae-1500-01'], ['acc-2000', 'ae-2000-01']],
    ['ae-p4', ['acc-2000', 'ae-2000-01'], ['acc-2500', 'ae-2500-01']],
    ['aeed5241_right', ['acc-2500', 'ae-2500-01'], ['acc-3000', 'ae-3000-01']],
    ['ae-p6', ['acc-3000', 'ae-3000-01'], null],
  ];
  return bounds.map(([id, start, end]) => ({
    partition_id: id,
    table_id: 'account_events',
    table_name: 'account_events',
    partition_key_start: start === null ? null : JSON.stringify(start),
    partition_key_end: end === null ? null : JSON.stringify(end),
    partition_key_type: 'COMPOSITE',
    partition_version: 6,
    state: 'NORMAL',
    leader_node_id: NODE_ID,
    created_at: 1000,
    updated_at: 2000,
  }));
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

function createHarness({
  cachedTableRow,
  cachedPartitions,
  authorityTableRows,
  authorityPartitionsProvider,
  ddl,
  allPartitionIds,
  seedRowsByPartition = {},
  authorityAvailable = true,
}) {
  const cache = new SystemTableCache();
  const applyOrder = [];
  const origApply = cache.applySystemTableChange.bind(cache);
  cache.applySystemTableChange = (tableName, op, row, meta) => {
    applyOrder.push({tableName, op, id: row?.partition_id || row?.table_name || row?.service_id});
    return origApply(tableName, op, row, meta);
  };

  if (cachedTableRow) {
    origApply(TABLES.TABLES, CDC_OP.UPSERT, cachedTableRow, {
      sourcePartition: 'tables-p1', sourceLogIndex: 10,
    });
  }
  for (const part of cachedPartitions) {
    origApply(TABLES.PARTITIONS, CDC_OP.UPSERT, part, {
      sourcePartition: 'partitions-p1', sourceLogIndex: 10,
    });
    origApply(TABLES.SERVICES, CDC_OP.UPSERT, makeServiceRow(part.partition_id), {
      sourcePartition: 'services-p1', sourceLogIndex: 10,
    });
  }

  const dbs = new Map();
  for (const pid of allPartitionIds) {
    const db = new Database(':memory:');
    db.exec(ddl);
    for (const {sql, params} of seedRowsByPartition[pid] || []) {
      db.prepare(sql).run(...params);
    }
    dbs.set(pid, db);
  }

  const txGateway = createTransactionPersistenceGateway();
  let readSeq = 100;
  let authorityBatchCount = 0;
  const gateway = {
    ...txGateway,
    async readAuthoritativeRows(tableName) {
      readSeq += 1;
      if (tableName === TABLES.TABLES) authorityBatchCount += 1;
      if (!authorityAvailable) {
        return {
          success: false,
          error: 'control-plane authority unreachable',
          errorCode: QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
        };
      }
      if (tableName === TABLES.TABLES) {
        const rows = typeof authorityTableRows === 'function' ?
          authorityTableRows(authorityBatchCount) :
          authorityTableRows;
        return {
          success: true,
          rows,
          rowSetComplete: true,
          readAuthorityWitness: makeWitness(TABLES.TABLES, readSeq),
        };
      }
      if (tableName === TABLES.PARTITIONS) {
        const rows = authorityPartitionsProvider(authorityBatchCount);
        return {
          success: true,
          rows,
          rowSetComplete: true,
          readAuthorityWitness: makeWitness(TABLES.PARTITIONS, readSeq),
        };
      }
      if (tableName === TABLES.SERVICES) {
        const rows = allPartitionIds.map(makeServiceRow);
        return {
          success: true,
          rows,
          rowSetComplete: true,
          readAuthorityWitness: makeWitness(TABLES.SERVICES, readSeq),
        };
      }
      return {success: true, rows: [], rowSetComplete: true};
    },
    async submitMutation(mutation, options) {
      return txGateway.submitMutation(mutation, options);
    },
  };

  const deliveredPartitions = [];
  const engine = new SQLQueryEngine({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache: cache,
    controlPlaneSystemTableGateway: gateway,
    messageRouter: {
      async deliver(address, payload) {
        const pid = address.split('/').at(-1);
        deliveredPartitions.push({pid, type: payload.type, sql: payload.sql});
        if (payload.type === 'TRANSACTION') {
          return buildDeliveryEnvelope(
            {acknowledged: true},
            answerParticipantTransactionRequest(payload, pid),
          );
        }
        const db = dbs.get(pid);
        const stmt = db.prepare(payload.sql);
        if (stmt.reader) {
          const rows = stmt.all(...(payload.params || []));
          return buildDeliveryEnvelope(
            {acknowledged: true},
            {success: true, rows, rowSetComplete: true},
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
    applyOrder,
    deliveredPartitions,
    getAuthorityBatchCount: () => authorityBatchCount,
    close() {
      for (const db of dbs.values()) db.close();
      txGateway.db.close();
    },
  };
}

test('completeness owner detects gaps, overlaps, count mismatches, and validates full (-inf, +inf) maps', () => {
  const v6Table = makeAccountEventsV6TableRow();
  const fullV6 = makeAccountEventsV6Partitions();
  assert.equal(evaluateTablePartitionMapCompleteness(v6Table, fullV6).complete, true);

  // Missing interior partition (exact GCP bug shape: 5 of 6 partitions, missing aeed5241_right).
  const torn5of6 = fullV6.filter((p) => p.partition_id !== 'aeed5241_right');
  const tornCount = evaluateTablePartitionMapCompleteness(v6Table, torn5of6);
  assert.equal(tornCount.complete, false);
  assert.equal(tornCount.reason, PARTITION_MAP_INCOMPLETE_REASON.PARTITION_COUNT_MISMATCH);

  // Even without partition_count set, the interior range gap is caught.
  const tornNoCount = evaluateTablePartitionMapCompleteness(
    {...v6Table, partition_count: null}, torn5of6,
  );
  assert.equal(tornNoCount.complete, false);
  assert.equal(tornNoCount.reason, PARTITION_MAP_INCOMPLETE_REASON.RANGE_GAP);

  // Single bounded partition (1 of N visible without partition_count).
  const singleBounded = evaluateTablePartitionMapCompleteness(
    {...v6Table, partition_count: null}, [fullV6[0]],
  );
  assert.equal(singleBounded.complete, false);
  assert.equal(singleBounded.reason, PARTITION_MAP_INCOMPLETE_REASON.SINGLE_PARTITION_BOUNDED_GAP);

  // Overlapping ranges caught.
  const overlapping = [
    {partition_id: 'p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
    {partition_id: 'p2', partition_key_start: 90, partition_key_end: null, partition_key_type: 'INTEGER'},
  ];
  assert.equal(
    evaluateTablePartitionMapCompleteness({partition_count: 2}, overlapping).reason,
    PARTITION_MAP_INCOMPLETE_REASON.RANGE_OVERLAP,
  );
});

test('GCP exact repro: torn v6 account_events autocommit & explicit-tx INSERT refresh PARTITIONS before TABLES or fail closed with 57P03', async () => {
  const fullV6 = makeAccountEventsV6Partitions();
  const tornV6 = fullV6.filter((p) => p.partition_id !== 'aeed5241_right');
  const v6Table = makeAccountEventsV6TableRow();

  // 1a. Autocommit INSERT targeting ["acc-2558","ae-2558-17"] in missing partition aeed5241_right.
  const h1 = createHarness({
    cachedTableRow: v6Table,
    cachedPartitions: tornV6,
    authorityTableRows: [v6Table],
    authorityPartitionsProvider: () => fullV6,
    ddl: ACCOUNT_EVENTS_DDL,
    allPartitionIds: fullV6.map((p) => p.partition_id),
  });
  try {
    const res = await h1.engine.executeQuery(
      'INSERT INTO account_events (account_id, event_id, payload) VALUES (?, ?, ?)',
      ['acc-2558', 'ae-2558-17', 'hello'],
    );
    assert.equal(res.success, true, res.error);
    assert.equal(res.affectedRows, 1);
    assert.equal(h1.getAuthorityBatchCount(), 1, 'refreshed from authority before routing');
    assert.deepEqual(
      h1.dbs.get('aeed5241_right').prepare('SELECT * FROM account_events').all(),
      [{account_id: 'acc-2558', event_id: 'ae-2558-17', payload: 'hello'}],
    );
    const firstPartIdx = h1.applyOrder.findIndex((e) => e.tableName === TABLES.PARTITIONS);
    const firstTableIdx = h1.applyOrder.findIndex((e) => e.tableName === TABLES.TABLES);
    if (firstTableIdx >= 0) {
      assert.ok(firstPartIdx >= 0 && firstPartIdx < firstTableIdx,
        'PARTITIONS must be applied to cache before TABLES');
    }
  } finally {
    h1.close();
  }

  // 1b. Explicit-tx INSERT refreshes before submission and succeeds.
  const h2 = createHarness({
    cachedTableRow: v6Table,
    cachedPartitions: tornV6,
    authorityTableRows: [v6Table],
    authorityPartitionsProvider: () => fullV6,
    ddl: ACCOUNT_EVENTS_DDL,
    allPartitionIds: fullV6.map((p) => p.partition_id),
  });
  try {
    await h2.engine.executeQuery('BEGIN', [], {sessionId: 'tx-1'});
    const res = await h2.engine.executeQuery(
      'INSERT INTO account_events (account_id, event_id, payload) VALUES (?, ?, ?)',
      ['acc-2558', 'ae-2558-17', 'tx-payload'],
      {sessionId: 'tx-1'},
    );
    assert.equal(res.success, true, res.error);
    assert.equal(res.affectedRows, 1);
  } finally {
    h2.close();
  }

  // 1c. Explicit-tx INSERT when authority is unavailable fails closed with 57P03 (never XX000).
  const h3 = createHarness({
    cachedTableRow: v6Table,
    cachedPartitions: tornV6,
    authorityTableRows: [v6Table],
    authorityPartitionsProvider: () => fullV6,
    ddl: ACCOUNT_EVENTS_DDL,
    allPartitionIds: fullV6.map((p) => p.partition_id),
    authorityAvailable: false,
  });
  try {
    await h3.engine.executeQuery('BEGIN', [], {sessionId: 'tx-2'});
    const res = await h3.engine.executeQuery(
      'INSERT INTO account_events (account_id, event_id, payload) VALUES (?, ?, ?)',
      ['acc-2558', 'ae-2558-17', 'tx-payload'],
      {sessionId: 'tx-2'},
    );
    assert.equal(res.success, false);
    assert.equal(res.errorCode, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
    assert.equal(res.deferRetry, true);
    assert.equal(resolveFailureSqlState(res), PG_ERROR_CODE.CANNOT_CONNECT_NOW);
  } finally {
    h3.close();
  }
});

test('single-key INSERT, UPDATE, DELETE, TRUNCATE refresh on torn maps and fail closed with 57P03 when unavailable', async () => {
  const itemsTable = {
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
  const fullParts = [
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
  const tornParts = [fullParts[0]]; // missing items-p2 [100, null)

  // Refresh succeeds: INSERT (id=150), UPDATE (scatter), DELETE (id=150), TRUNCATE all cover both partitions.
  const h1 = createHarness({
    cachedTableRow: itemsTable,
    cachedPartitions: tornParts,
    authorityTableRows: [itemsTable],
    authorityPartitionsProvider: () => fullParts,
    ddl: ITEMS_DDL,
    allPartitionIds: ['items-p1', 'items-p2'],
    seedRowsByPartition: {
      'items-p1': [{sql: 'INSERT INTO items (id, email, name) VALUES (?, ?, ?)', params: [10, 'a@x', 'a']}],
      'items-p2': [{sql: 'INSERT INTO items (id, email, name) VALUES (?, ?, ?)', params: [120, 'b@x', 'b']}],
    },
  });
  try {
    const ins = await h1.engine.executeQuery(
      'INSERT INTO items (id, email, name) VALUES (?, ?, ?)', [150, 'c@x', 'c'],
    );
    assert.equal(ins.success, true, ins.error);
    assert.equal(ins.affectedRows, 1);

    // Re-tear cache before UPDATE to verify UPDATE refreshes instead of doing partial write.
    h1.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.DELETE, {partition_id: 'items-p2'});
    const upd = await h1.engine.executeQuery('UPDATE items SET name = ?', ['updated']);
    assert.equal(upd.success, true, upd.error);
    assert.equal(upd.affectedRows, 3);

    // Re-tear cache before DELETE on key 150.
    h1.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.DELETE, {partition_id: 'items-p2'});
    const del = await h1.engine.executeQuery('DELETE FROM items WHERE id = ?', [150]);
    assert.equal(del.success, true, del.error);
    assert.equal(del.affectedRows, 1);

    // Re-tear cache before TRUNCATE.
    h1.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.DELETE, {partition_id: 'items-p2'});
    const tr = await h1.engine.executeQuery('TRUNCATE TABLE items');
    assert.equal(tr.success, true, tr.error);
    assert.equal(h1.dbs.get('items-p1').prepare('SELECT COUNT(*) AS c FROM items').get().c, 0);
    assert.equal(h1.dbs.get('items-p2').prepare('SELECT COUNT(*) AS c FROM items').get().c, 0);
  } finally {
    h1.close();
  }

  // Unavailable authority: every write fails closed with ROUTING_METADATA_UNAVAILABLE / 57P03.
  const h2 = createHarness({
    cachedTableRow: itemsTable,
    cachedPartitions: tornParts,
    authorityTableRows: [itemsTable],
    authorityPartitionsProvider: () => fullParts,
    ddl: ITEMS_DDL,
    allPartitionIds: ['items-p1', 'items-p2'],
    authorityAvailable: false,
  });
  try {
    for (const [sql, params] of [
      ['INSERT INTO items (id, email, name) VALUES (?, ?, ?)', [150, 'c@x', 'c']],
      ['UPDATE items SET name = ?', ['x']],
      ['DELETE FROM items WHERE id = ?', [150]],
      ['TRUNCATE TABLE items', []],
    ]) {
      const res = await h2.engine.executeQuery(sql, params);
      assert.equal(res.success, false, sql);
      assert.equal(res.errorCode, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE, sql);
      assert.equal(res.deferRetry, true, sql);
      assert.equal(resolveFailureSqlState(res), PG_ERROR_CODE.CANNOT_CONNECT_NOW, sql);
    }
  } finally {
    h2.close();
  }

  // Keyless INSERT on a torn 1-of-N map never mis-routes to the lone visible partition.
  const coordinator = new DistributedWriteCoordinator({
    getTableInfo: () => ({table_name: 'items', partition_count: 2}),
    getTablePartitions: () => [
      {partition_id: 'items-p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
    ],
  });
  const keylessInsert = new SQLParser('INSERT INTO items (name) VALUES (\'x\')', {dialect: 'sqlite'}).parse();
  assert.throws(
    () => coordinator.createWritePlan(keylessInsert, []),
    (err) => err.errorCode === QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE &&
      err.deferRetry === true &&
      resolveFailureSqlState(err) === PG_ERROR_CODE.CANNOT_CONNECT_NOW,
  );
});

test('SELECT and composite-prefix SELECT never falsely prune empty on torn map; true contradictions still prune empty', async () => {
  const fullV6 = makeAccountEventsV6Partitions();
  const tornV6 = fullV6.filter((p) => p.partition_id !== 'aeed5241_right');
  const v6Table = makeAccountEventsV6TableRow();

  // Direct PartitionResolver check: composite prefix falling in a torn hole MUST NOT set prunedEmpty=true.
  const resolver = new PartitionResolver();
  const ast = new SQLParser(
    'SELECT * FROM account_events WHERE account_id = ?', {dialect: 'sqlite'},
  ).parse();
  const matched = resolver.resolvePartitions('account_events', ast.where, tornV6, {
    params: ['acc-2558'],
    tableInfo: v6Table,
  });
  assert.deepEqual(matched, []);
  assert.notEqual(resolver.lastResolutionInfo?.prunedEmpty, true,
    'torn partition hole must NEVER masquerade as logical prunedEmpty');

  // Positive control: genuine predicate contradiction still sets prunedEmpty=true.
  const contraAst = new SQLParser(
    'SELECT * FROM account_events WHERE account_id = ? AND account_id = ?',
    {dialect: 'sqlite'},
  ).parse();
  const contraMatched = resolver.resolvePartitions('account_events', contraAst.where, fullV6, {
    params: ['acc-1', 'acc-2'],
    tableInfo: v6Table,
  });
  assert.deepEqual(contraMatched, []);
  assert.equal(resolver.lastResolutionInfo?.prunedEmpty, true,
    'genuine contradiction still sets prunedEmpty=true');

  // End-to-end composite-prefix SELECT and scatter SELECT refresh from authority and return rows.
  const h = createHarness({
    cachedTableRow: v6Table,
    cachedPartitions: tornV6,
    authorityTableRows: [v6Table],
    authorityPartitionsProvider: () => fullV6,
    ddl: ACCOUNT_EVENTS_DDL,
    allPartitionIds: fullV6.map((p) => p.partition_id),
    seedRowsByPartition: {
      aeed5241_right: [{
        sql: 'INSERT INTO account_events (account_id, event_id, payload) VALUES (?, ?, ?)',
        params: ['acc-2558', 'ae-2558-17', 'found-me'],
      }],
    },
  });
  try {
    const prefixRes = await h.engine.executeQuery(
      'SELECT account_id, event_id, payload FROM account_events WHERE account_id = ?',
      ['acc-2558'],
    );
    assert.equal(prefixRes.success, true, prefixRes.error);
    assert.deepEqual(prefixRes.rows, [
      {account_id: 'acc-2558', event_id: 'ae-2558-17', payload: 'found-me'},
    ]);

    // Re-tear cache before scatter SELECT.
    h.cache.applySystemTableChange(TABLES.PARTITIONS, CDC_OP.DELETE, {partition_id: 'aeed5241_right'});
    const scatterRes = await h.engine.executeQuery('SELECT * FROM account_events');
    assert.equal(scatterRes.success, true, scatterRes.error);
    assert.equal(scatterRes.rows.length, 1);
  } finally {
    h.close();
  }
});

test('cross-partition UNIQUE check fails closed on torn partition map instead of admitting duplicates', async () => {
  const coordinator = new DistributedWriteCoordinator({
    getTableInfo: () => ({
      table_name: 'items',
      partition_count: 2,
      schema_definition: JSON.stringify(ITEMS_SCHEMA),
    }),
    getTablePartitions: () => [
      {partition_id: 'items-p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
    ],
    queryExecutor: {
      async executeOnPartitions() {
        return [{success: true, rows: []}];
      },
    },
  });
  const ins = new SQLParser(
    'INSERT INTO items (id, email, name) VALUES (10, \'dup@x\', \'n\')', {dialect: 'sqlite'},
  ).parse();
  await assert.rejects(
    () => coordinator.enforceCrossPartitionUniqueConstraints(ins, []),
    (err) => err.errorCode === QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE &&
      err.deferRetry === true,
  );
});

test('SELECT ... FOR UPDATE fails closed on torn/missing row partition instead of falling back to candidatePartitions[0]', async () => {
  clearMemoryReservations();
  const db1 = new Database(':memory:');
  const db2 = new Database(':memory:');
  ensureLockingReadTableInitialized(db1, {readOnly: false});
  ensureLockingReadTableInitialized(db2, {readOnly: false});
  try {
    const ast = new SQLParser('SELECT id, name FROM items FOR UPDATE', {dialect: 'sqlite'}).parse();
    const fakeEngine = {
      getTableInfo: () => ({
        table_name: 'items',
        primary_key: 'id',
        partition_key: 'id',
        partition_key_type: 'INTEGER',
        partition_count: 3,
      }),
      getTablePartitions: () => [
        {partition_id: 'items-p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
        {partition_id: 'items-p3', partition_key_start: 200, partition_key_end: null, partition_key_type: 'INTEGER'},
      ],
      partitionResolver: new PartitionResolver(),
      partitionServicesProvider: () => new Map([
        ['items-p1', {db: db1, partitionId: 'items-p1'}],
        ['items-p3', {db: db2, partitionId: 'items-p3'}],
      ]),
    };
    await assert.rejects(
      () => executeLockingReadReservations({
        engine: fakeEngine,
        ast,
        sessionId: 's-lock',
        transactionRead: {identity: {transactionId: 'tx-lock'}},
        candidatePartitions: ['items-p1', 'items-p3'],
        selectResult: {success: true, rows: [{id: 150, name: 'in-hole'}], partitions: ['items-p1', 'items-p3']},
      }),
      (err) => err.errorCode === QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE &&
        err.deferRetry === true &&
        resolveFailureSqlState(err) === PG_ERROR_CODE.CANNOT_CONNECT_NOW,
    );
  } finally {
    clearMemoryReservations();
    db1.close();
    db2.close();
  }
});

test('straddling authoritative refresh retries and succeeds when v6 settles, and returns UNAVAILABLE (never FOUND) on persistent straddle', async () => {
  const fullV6 = makeAccountEventsV6Partitions();
  const tornV6 = fullV6.filter((p) => p.partition_id !== 'aeed5241_right');
  const v6Table = makeAccountEventsV6TableRow();

  // Attempt 1 straddles (returns torn v6); attempt 2 returns full v6 -> succeeds!
  const hRecover = createHarness({
    cachedTableRow: v6Table,
    cachedPartitions: tornV6,
    authorityTableRows: [v6Table],
    authorityPartitionsProvider: (batchNum) => (batchNum === 1 ? tornV6 : fullV6),
    ddl: ACCOUNT_EVENTS_DDL,
    allPartitionIds: fullV6.map((p) => p.partition_id),
  });
  try {
    const refresh = await hRecover.engine.refreshTableRoutingMetadataFromAuthority('account_events');
    assert.equal(refresh.outcome, METADATA_AUTHORITY_REFRESH_OUTCOME.FOUND);
    assert.equal(hRecover.getAuthorityBatchCount(), 2);
  } finally {
    hRecover.close();
  }

  // Persistent straddle returns UNAVAILABLE with ROUTING_METADATA_UNAVAILABLE (never FOUND) and does not spin in executeQuery.
  const hPersistent = createHarness({
    cachedTableRow: v6Table,
    cachedPartitions: tornV6,
    authorityTableRows: [v6Table],
    authorityPartitionsProvider: () => tornV6,
    ddl: ACCOUNT_EVENTS_DDL,
    allPartitionIds: fullV6.map((p) => p.partition_id),
  });
  try {
    const refresh = await hPersistent.engine.refreshTableRoutingMetadataFromAuthority('account_events');
    assert.equal(refresh.outcome, METADATA_AUTHORITY_REFRESH_OUTCOME.UNAVAILABLE);
    assert.equal(refresh.errorCode, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
    assert.equal(refresh.failure.deferRetry, true);

    const beforeBatches = hPersistent.getAuthorityBatchCount();
    const res = await hPersistent.engine.executeQuery(
      'INSERT INTO account_events (account_id, event_id, payload) VALUES (?, ?, ?)',
      ['acc-2558', 'ae-2558-17', 'x'],
    );
    assert.equal(res.success, false);
    assert.equal(res.errorCode, QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE);
    assert.equal(res.deferRetry, true);
    assert.equal(resolveFailureSqlState(res), PG_ERROR_CODE.CANNOT_CONNECT_NOW);
    assert.ok(hPersistent.getAuthorityBatchCount() - beforeBatches <= 6,
      'bounded refresh attempts without unbounded replan spin');
  } finally {
    hPersistent.close();
  }
});

test('safety controls: OUTCOME_UNKNOWN / commitPointReached is never replanned, and GSI discovery/routing fails closed on torn maps', () => {
  // Post-submission unknown / commit-point-reached failures MUST NOT be replanned.
  assert.equal(
    classifyEpochReplanFailure({
      errorCode: QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
      failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.OUTCOME_UNKNOWN,
    }).eligible,
    false,
  );
  assert.equal(
    classifyEpochReplanFailure({
      errorCode: QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
      participantFailures: [{failureCode: PARTITION_WRITE_LEADERSHIP_REFUSAL.OUTCOME_UNKNOWN}],
    }).eligible,
    false,
  );
  assert.equal(
    classifyEpochReplanFailure({
      errorCode: QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
      [COMMIT_POINT_REACHED_FIELD]: true,
    }).eligible,
    false,
  );
  assert.equal(
    classifyEpochReplanFailure({
      errorCode: QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE,
    }).eligible,
    true,
  );

  // GSI partition discovery rejects torn base/index partition map.
  const tornBase = [
    {partition_id: 'users-p1', table_name: 'users', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
  ];
  assert.throws(
    () => discoverPartitionsForTargets(
      {
        sqlQueryEngine: {
          getTableInfo: () => ({table_name: 'users', partition_count: 2}),
          getTablePartitions: () => tornBase,
        },
      },
      {partitionRows: []},
      ['users'],
    ),
    (err) => err.errorCode === QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE &&
      err.deferRetry === true,
  );

  // GlobalIndexReadRouter.planAccessPath rejects torn index partition map.
  const router = new GlobalIndexReadRouter({
    getIndexCatalog: () => [{
      index_name: 'idx_users_email',
      column_names: ['email'],
      is_global: 1,
      state: GLOBAL_INDEX_STATE.READ_WRITE,
    }],
    getBaseTablePartitions: () => [
      {partition_id: 'users-p1', partition_key_start: null, partition_key_end: 100, partition_key_type: 'INTEGER'},
      {partition_id: 'users-p2', partition_key_start: 100, partition_key_end: null, partition_key_type: 'INTEGER'},
    ],
    getIndexPartitions: () => [
      {partition_id: 'idx-p1', partition_key_start: null, partition_key_end: 'm', partition_key_type: 'TEXT'},
    ],
  });
  assert.throws(
    () => router.planAccessPath({
      tableName: 'users',
      whereClause: {email: 'z@example.com'},
      projectedColumns: ['*'],
      basePartitionKey: 'id',
    }),
    (err) => err.errorCode === QUERY_ERROR_CODE.ROUTING_METADATA_UNAVAILABLE &&
      err.deferRetry === true,
  );
});
