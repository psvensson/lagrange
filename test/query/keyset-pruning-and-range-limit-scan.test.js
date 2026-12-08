import assert from 'node:assert/strict';
import {test} from 'node:test';
import Database from 'better-sqlite3';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {TABLES} from '../../src/constants/index.js';
import {buildDeliveryEnvelope} from
  '../../src/transport/transport-semantic-outcome.js';
import {PartitionResolver} from '../../src/query/partition-resolver.js';
import {QueryExecutor} from '../../src/query/query-executor.js';
import {SQLParser} from '../../src/query/sql-parser.js';
import {QUERY_DEFAULTS} from '../../src/query/query-constants.js';
import {
  QueryExecutionMetrics,
  PartitionQueryMetrics,
} from '../../src/query/distributed/parallel-query-execution-metrics.js';
import {
  resolveMaxHedgesForChunk,
  resolveMinCompletedForHedge,
  shouldSuppressBulkHedge,
} from '../../src/query/distributed/parallel-query-hedging.js';
import {
  createCommittedServeEligibilityOwner,
} from '../control-plane/serve-eligibility-test-support.js';

const config = ConfigurationManager.getInstance();
if (!config.isInitialized()) {
  config.initialize();
}

const COMPOSITE_SCHEMA = {
  columns: [
    {name: 'device_id', type: 'TEXT', notNull: true},
    {name: 'event_id', type: 'TEXT', notNull: true},
    {name: 'payload', type: 'TEXT', notNull: true},
  ],
  primaryKey: ['device_id', 'event_id'],
};

const COMPOSITE_TABLE_INFO = {
  table_name: 'device_events',
  partition_key: 'device_id,event_id',
  schema: COMPOSITE_SCHEMA,
};

const COMPOSITE_PARTITIONS = [
  {
    partition_id: 'device_events-p1',
    table_name: 'device_events',
    partition_key_start: null,
    partition_key_end: JSON.stringify(['dev_02', 'evt_05']),
  },
  {
    partition_id: 'device_events-p2',
    table_name: 'device_events',
    partition_key_start: JSON.stringify(['dev_02', 'evt_05']),
    partition_key_end: JSON.stringify(['dev_05', 'evt_01']),
  },
  {
    partition_id: 'device_events-p3',
    table_name: 'device_events',
    partition_key_start: JSON.stringify(['dev_05', 'evt_01']),
    partition_key_end: null,
  },
];

test('composite keyset disjunction prunes partitions before cursor for > and >= and <', () => {
  const resolver = new PartitionResolver();

  const parseAndResolve = (sql, params = []) => {
    const ast = new SQLParser(sql).parse();
    return resolver.resolvePartitions(
      'device_events',
      ast.where,
      COMPOSITE_PARTITIONS,
      {tableInfo: COMPOSITE_TABLE_INFO, params},
    );
  };

  // Cursor at exact boundary ['dev_02', 'evt_05']: p1 has keys < boundary so p1 is pruned.
  assert.deepEqual(
    parseAndResolve(
      'SELECT * FROM device_events ' +
        'WHERE (device_id > ?) OR (device_id = ? AND event_id > ?) ' +
        'ORDER BY device_id ASC, event_id ASC LIMIT 1000',
      ['dev_02', 'dev_02', 'evt_05'],
    ),
    ['device_events-p2', 'device_events-p3'],
  );

  // Reversed branch order and past p2 boundary: only p3 remains.
  assert.deepEqual(
    parseAndResolve(
      'SELECT * FROM device_events ' +
        'WHERE (device_id = ? AND event_id > ?) OR (device_id > ?)',
      ['dev_05', 'evt_02', 'dev_05'],
    ),
    ['device_events-p3'],
  );

  // Cursor inside p1: all 3 partitions remain.
  assert.deepEqual(
    parseAndResolve(
      'SELECT * FROM device_events ' +
        'WHERE (device_id > ?) OR (device_id = ? AND event_id > ?)',
      ['dev_02', 'dev_02', 'evt_04'],
    ),
    ['device_events-p1', 'device_events-p2', 'device_events-p3'],
  );

  // Descending keyset (<): cursor at ['dev_02', 'evt_05'] prunes p2 and p3.
  assert.deepEqual(
    parseAndResolve(
      'SELECT * FROM device_events ' +
        'WHERE (device_id < ?) OR (device_id = ? AND event_id < ?)',
      ['dev_02', 'dev_02', 'evt_05'],
    ),
    ['device_events-p1'],
  );

  // Descending inclusive (<=) at startTuple of p2 keeps p2 too.
  assert.deepEqual(
    parseAndResolve(
      'SELECT * FROM device_events ' +
        'WHERE (device_id < ?) OR (device_id = ? AND event_id <= ?)',
      ['dev_02', 'dev_02', 'evt_05'],
    ),
    ['device_events-p1', 'device_events-p2'],
  );

  // Unconstrained OR branch fails closed to full scatter.
  assert.deepEqual(
    parseAndResolve(
      'SELECT * FROM device_events ' +
        'WHERE (device_id > ?) OR (device_id = ? AND event_id > ?) OR (payload = ?)',
      ['dev_05', 'dev_05', 'evt_02', 'x'],
    ),
    ['device_events-p1', 'device_events-p2', 'device_events-p3'],
  );

  // Explicit COLLATE fails closed to full scatter.
  assert.deepEqual(
    parseAndResolve(
      'SELECT * FROM device_events ' +
        'WHERE (device_id COLLATE NOCASE > ?) OR (device_id = ? AND event_id > ?)',
      ['dev_05', 'dev_05', 'evt_02'],
    ),
    ['device_events-p1', 'device_events-p2', 'device_events-p3'],
  );

  // Contradictory keyset intersection propagates prunedEmpty=true.
  const emptyIds = parseAndResolve(
    'SELECT * FROM device_events ' +
      'WHERE ((device_id > ?) OR (device_id = ? AND event_id > ?)) ' +
      'AND ((device_id < ?) OR (device_id = ? AND event_id < ?))',
    ['dev_05', 'dev_05', 'evt_10', 'dev_01', 'dev_01', 'evt_01'],
  );
  assert.deepEqual(emptyIds, []);
  assert.equal(resolver.lastResolutionInfo?.prunedEmpty, true);
});

test('composite keyset resolver declines cross-type OR operands to SCATTER without crashing', () => {
  const resolver = new PartitionResolver();
  const mixedSchema = {
    columns: [
      {name: 'a', type: 'TEXT', notNull: true},
      {name: 'b', type: 'INTEGER', notNull: true},
      {name: 'payload', type: 'TEXT'},
    ],
    primaryKey: ['a', 'b'],
  };
  const tableInfo = {table_name: 'mixed_pk', partition_key: 'a,b', schema: mixedSchema};
  const partitions = [
    {partition_id: 'mixed_pk-p1', partition_key_start: null, partition_key_end: JSON.stringify(['m', 50])},
    {partition_id: 'mixed_pk-p2', partition_key_start: JSON.stringify(['m', 50]), partition_key_end: null},
  ];

  // Float against INTEGER column in OR declines keyset pruning cleanly.
  const floatAst = new SQLParser(
    'SELECT * FROM mixed_pk WHERE (a > \'m\') OR (a = \'m\' AND b > 50.5)',
  ).parse();
  assert.deepEqual(
    resolver.resolvePartitions('mixed_pk', floatAst.where, partitions, {tableInfo}),
    ['mixed_pk-p1', 'mixed_pk-p2'],
  );

  // Non-keyset OR with numeric literal on TEXT column declines cleanly.
  const nonKeysetAst = new SQLParser(
    'SELECT * FROM mixed_pk WHERE a = 123 OR payload = \'x\'',
  ).parse();
  assert.deepEqual(
    resolver.resolvePartitions('mixed_pk', nonKeysetAst.where, partitions, {tableInfo}),
    ['mixed_pk-p1', 'mixed_pk-p2'],
  );
});

function buildPartitionedTestExecutor({tableInfo, partitions, ddl, seedPartition}) {
  const partitionDbs = new Map();
  const touchedPartitions = [];
  for (const partition of partitions) {
    const db = new Database(':memory:');
    db.exec(ddl);
    seedPartition(partition.partition_id, db);
    partitionDbs.set(partition.partition_id, db);
  }
  const services = partitions.map((p, idx) => ({
    service_id: `${p.partition_id}-n${idx}`,
    service_type: 'partition',
    partition_id: p.partition_id,
    node_id: `node-${idx}`,
    raft_role: 'leader',
    address: `node-${idx}/partition/${p.partition_id}`,
    status: 'active',
  }));
  const systemCache = {
    get(table, id) {
      if (table === TABLES.TABLES && id === tableInfo.table_name) return tableInfo;
      if (table === TABLES.PARTITIONS) {
        return partitions.find((p) => p.partition_id === id) || null;
      }
      return null;
    },
    getAll(table) {
      if (table === TABLES.PARTITIONS) return partitions;
      if (table === TABLES.SERVICES) return services;
      if (table === TABLES.TABLES) return [tableInfo];
      return [];
    },
    filter(table, predicate) {
      return this.getAll(table).filter(predicate);
    },
  };
  const executor = new QueryExecutor({
    controlPlaneReadinessService: createCommittedServeEligibilityOwner(),
    systemCache,
    messageRouter: {
      async deliver(address, message) {
        const partitionId = address.split('/')[2];
        touchedPartitions.push(partitionId);
        const rows = partitionDbs.get(partitionId)
          .prepare(message.sql)
          .all(...(message.params || []));
        return buildDeliveryEnvelope({acknowledged: true}, {
          success: true,
          rows,
          count: rows.length,
          partitionId,
          rowSetComplete: true,
        });
      },
    },
  });
  return {executor, touchedPartitions};
}

test('shadowing SELECT alias in unqualified ORDER BY matches SQLite oracle instead of PK short-circuit',
  async () => {
    const intPartitions = [
      {partition_id: 't-p1', table_name: 't', partition_key_start: null, partition_key_end: '3'},
      {partition_id: 't-p2', table_name: 't', partition_key_start: '3', partition_key_end: null},
    ];
    const intTableInfo = {
      table_name: 't',
      partition_key: 'id',
      schema: {
        columns: [
          {name: 'id', type: 'INTEGER', primaryKey: true, notNull: true},
          {name: 'val', type: 'INTEGER', notNull: true},
        ],
        primaryKey: ['id'],
      },
    };
    const rowsByPid = {'t-p1': [[1, 100], [2, 50]], 't-p2': [[3, 10]]};
    const {executor, touchedPartitions: touched} = buildPartitionedTestExecutor({
      tableInfo: intTableInfo,
      partitions: intPartitions,
      ddl: 'CREATE TABLE t (id INTEGER PRIMARY KEY, val INTEGER NOT NULL)',
      seedPartition(pid, db) {
        const ins = db.prepare('INSERT INTO t (id, val) VALUES (?, ?)');
        for (const [id, val] of rowsByPid[pid]) ins.run(id, val);
      },
    });

    // Unqualified ORDER BY id resolves to alias `val AS id` -> 10 from t-p2.
    touched.length = 0;
    const aliasResult = await executor.executeSelect(
      new SQLParser('SELECT val AS id FROM t ORDER BY id ASC LIMIT 1').parse(),
      ['t-p1', 't-p2'],
    );
    assert.equal(aliasResult.success, true);
    assert.deepEqual(aliasResult.rows, [{id: 10}]);

    // Expression alias `(-id) AS id` -> -3 from t-p2.
    touched.length = 0;
    const exprAliasResult = await executor.executeSelect(
      new SQLParser('SELECT (-id) AS id FROM t ORDER BY id ASC LIMIT 1').parse(),
      ['t-p1', 't-p2'],
    );
    assert.equal(exprAliasResult.success, true);
    assert.deepEqual(exprAliasResult.rows, [{id: -3}]);

    // Table-qualified ORDER BY t.id resolves to base PK -> 100 from t-p1 only!
    touched.length = 0;
    const qualifiedResult = await executor.executeSelect(
      new SQLParser('SELECT val AS id FROM t ORDER BY t.id ASC LIMIT 1').parse(),
      ['t-p1', 't-p2'],
    );
    assert.equal(qualifiedResult.success, true);
    assert.deepEqual(qualifiedResult.rows, [{id: 100}]);
    assert.deepEqual(touched, ['t-p1']);
  });

function buildRangeScanExecutor(rowsByPartition) {
  return buildPartitionedTestExecutor({
    tableInfo: COMPOSITE_TABLE_INFO,
    partitions: COMPOSITE_PARTITIONS,
    ddl:
      'CREATE TABLE device_events (' +
        'device_id TEXT NOT NULL, event_id TEXT NOT NULL, payload TEXT NOT NULL, ' +
        'PRIMARY KEY (device_id, event_id))',
    seedPartition(pid, db) {
      const ins = db.prepare(
        'INSERT INTO device_events (device_id, event_id, payload) VALUES (?, ?, ?)',
      );
      for (const row of rowsByPartition[pid]) {
        ins.run(row.device_id, row.event_id, row.payload);
      }
    },
  });
}

test('range-ordered ORDER BY PK LIMIT short-circuits in partition order for ASC and DESC',
  async () => {
    const {executor, touchedPartitions} = buildRangeScanExecutor({
      'device_events-p1': [
        {device_id: 'dev_01', event_id: 'evt_01', payload: 'a'},
        {device_id: 'dev_01', event_id: 'evt_02', payload: 'b'},
        {device_id: 'dev_02', event_id: 'evt_01', payload: 'c'},
      ],
      'device_events-p2': [
        {device_id: 'dev_02', event_id: 'evt_05', payload: 'd'},
        {device_id: 'dev_03', event_id: 'evt_01', payload: 'e'},
      ],
      'device_events-p3': [
        {device_id: 'dev_05', event_id: 'evt_01', payload: 'f'},
        {device_id: 'dev_06', event_id: 'evt_01', payload: 'g'},
      ],
    });
    const allIds = ['device_events-p3', 'device_events-p1', 'device_events-p2'];

    // ASC LIMIT 2 satisfied solely by p1 (despite unsorted input partitionIds).
    touchedPartitions.length = 0;
    const ascPage1 = await executor.executeSelect(
      new SQLParser(
        'SELECT device_id, event_id FROM device_events ' +
          'ORDER BY device_id ASC, event_id ASC LIMIT 2',
      ).parse(),
      allIds,
    );
    assert.equal(ascPage1.success, true);
    assert.equal(ascPage1.rowSetComplete, true);
    assert.deepEqual(touchedPartitions, ['device_events-p1']);
    assert.deepEqual(
      ascPage1.rows.map((r) => `${r.device_id}:${r.event_id}`),
      ['dev_01:evt_01', 'dev_01:evt_02'],
    );

    // ASC LIMIT 2 OFFSET 2 spans p1 -> p2, stops before p3.
    touchedPartitions.length = 0;
    const ascOffset = await executor.executeSelect(
      new SQLParser(
        'SELECT device_id, event_id FROM device_events ' +
          'ORDER BY device_id ASC, event_id ASC LIMIT 2 OFFSET 2',
      ).parse(),
      allIds,
    );
    assert.equal(ascOffset.success, true);
    assert.deepEqual(touchedPartitions, ['device_events-p1', 'device_events-p2']);
    assert.deepEqual(
      ascOffset.rows.map((r) => `${r.device_id}:${r.event_id}`),
      ['dev_02:evt_01', 'dev_02:evt_05'],
    );

    // DESC LIMIT 2 starts from p3 and stops without touching p1 or p2.
    touchedPartitions.length = 0;
    const descPage1 = await executor.executeSelect(
      new SQLParser(
        'SELECT device_id, event_id FROM device_events ' +
          'ORDER BY device_id DESC, event_id DESC LIMIT 2',
      ).parse(),
      allIds,
    );
    assert.equal(descPage1.success, true);
    assert.deepEqual(touchedPartitions, ['device_events-p3']);
    assert.deepEqual(
      descPage1.rows.map((r) => `${r.device_id}:${r.event_id}`),
      ['dev_06:evt_01', 'dev_05:evt_01'],
    );
  });

test('bounded fan-out default and tail-only payload-gated hedging rules', () => {
  assert.equal(QUERY_DEFAULTS.COORDINATOR_MAX_PARALLEL_PARTITIONS, 8);
  assert.equal(resolveMinCompletedForHedge(2), 1);
  assert.equal(resolveMinCompletedForHedge(3), 1);
  assert.equal(resolveMinCompletedForHedge(8), 4);
  assert.equal(resolveMaxHedgesForChunk(2), 1);
  assert.equal(resolveMaxHedgesForChunk(8), 2);
  assert.equal(resolveMaxHedgesForChunk(16), 2);

  // Small point queries allow hedging; heavy bulk scans suppress it.
  assert.equal(
    shouldSuppressBulkHedge({completedCount: 4, totalRows: 12, totalBytes: 2048}),
    false,
  );
  assert.equal(
    shouldSuppressBulkHedge({completedCount: 4, totalRows: 4000, totalBytes: 12000}),
    true,
  );
  assert.equal(
    shouldSuppressBulkHedge({completedCount: 4, totalRows: 40, totalBytes: 400000}),
    true,
  );

  const metrics = new QueryExecutionMetrics('q-summary', 4);
  const p1 = new PartitionQueryMetrics('p1');
  p1.start();
  p1.complete(500, 128000);
  metrics.addPartitionMetrics(p1);
  assert.deepEqual(metrics.getCompletedSummary(), {
    completedCount: 1,
    totalRows: 500,
    totalBytes: 128000,
  });
});
