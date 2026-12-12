import Database from 'better-sqlite3';
import {test, beforeEach, afterEach} from '../../src/test-helpers/tap.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {TABLES} from '../../src/constants/index.js';
import {
  PARTITION_BOUNDARY_KEY_TYPE,
  decodePartitionBoundaryValue,
  encodePartitionBoundaryForStorage,
} from '../../src/partition/partition-boundary-representation.js';
import {KeyRange, KeyRangeManager} from '../../src/partition/key-range-manager.js';
import {
  PartitionSplitMergeManager,
} from '../../src/partition/partition-split-merge-manager.js';
import {
  PARTITION_DESCRIPTOR_EPOCH_ERROR_MSG,
  PARTITION_TRANSITION_METADATA_FIELD,
  PARTITION_TRANSITION_STATE,
} from '../../src/partition/partition-constants.js';
import {
  PARTITION_SERVICE_ERROR_MSG,
} from '../../src/partition/partition-service-constants.js';
import {
  cloneSplitEntry,
  extractSplitRoutingKey,
  replaySplitEntry,
  routeSplitSnapshotBatch,
} from '../../src/partition/partition-split-routing.js';
import {
  splitStartAuthorization,
} from '../../src/partition/managed-source-replication-start-authorization.js';
import {
  findPersistedTransitionOverlap,
  resolvePartitionRowKeyRange,
} from '../../src/partition/partition-transition-overlap-guard.js';
import {
  openInMemorySplitSnapshotDatabase,
} from '../../src/partition/partition-split-snapshot-reader.js';
import {
  RANGE_ORDER_OUTCOME,
  orderResolvedPartitionsByKeyRange,
} from '../../src/query/distributed/range-ordered-limit-scan.js';
import {PartitionResolver} from '../../src/query/partition-resolver.js';
import {QUERY_ERROR_MSG} from '../../src/query/query-constants.js';
import {buildWorkflow} from './managed-split-workflow-test-helpers.js';

const TABLE_NAME = 'account_events';
const TABLE_ID = 'tbl-account-events';
const COMPOSITE_PK = 'account_id,event_id';
const ACTIVE_VERSION = 3;
const PENDING_VERSION = 4;
const STALE_VERSION = 2;
const LEFT_CHILD_ID = 'account_events-left';
const RIGHT_CHILD_ID = 'account_events-right';

const CREATE_EVENTS_TABLE_SQL =
  'CREATE TABLE account_events (' +
  'account_id TEXT NOT NULL, ' +
  'event_id TEXT NOT NULL, ' +
  'amount_cents INTEGER NOT NULL, ' +
  'flagged INTEGER NOT NULL, ' +
  'PRIMARY KEY (account_id, event_id))';

function createSqlitePartitionService(db, keyRange) {
  return {
    executeQuery: async (sql, params = [], options = {}) => {
      const stmt = db.prepare(sql);
      if (options?.safeIntegers === true) {
        stmt.safeIntegers(true);
      }
      return {rows: stmt.all(...params)};
    },
    getKeyRange: () => ({...keyRange}),
  };
}

function createEventsDb(rows) {
  const db = new Database(':memory:');
  db.exec(CREATE_EVENTS_TABLE_SQL);
  const insert = db.prepare(
    'INSERT INTO account_events (account_id, event_id, amount_cents, flagged) ' +
    'VALUES (?, ?, ?, ?)',
  );
  for (const row of rows) {
    insert.run(row.account_id, row.event_id, row.amount_cents, row.flagged);
  }
  return db;
}

function createDescriptorEvidence(tableDescriptor, partitionVersion) {
  return {
    tableDescriptor,
    targetPartitionDescriptors: [
      {partition_id: LEFT_CHILD_ID, partition_version: partitionVersion},
      {partition_id: RIGHT_CHILD_ID, partition_version: partitionVersion},
    ],
    requireTargetDescriptors: true,
  };
}

function buildEqAst(column, value) {
  return {
    type: 'binary',
    operator: '=',
    left: {type: 'column_ref', column},
    right: {type: 'literal', value},
  };
}

function buildCompositeTableInfo() {
  return {
    table_id: TABLE_ID,
    table_name: TABLE_NAME,
    partition_key: COMPOSITE_PK,
    partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
    schema: {
      primaryKey: ['account_id', 'event_id'],
      columns: [
        {name: 'account_id', type: 'TEXT', primaryKey: true},
        {name: 'event_id', type: 'TEXT', primaryKey: true},
        {name: 'amount_cents', type: 'INTEGER'},
        {name: 'flagged', type: 'INTEGER'},
      ],
    },
  };
}

beforeEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: 'test-node'}});
  LoggingService.getInstance().initialize({level: 'error'});
});

afterEach(() => {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
});

test('encodePartitionBoundaryForStorage round-trips composite tuples and fails closed on invalid elements', (t) => {
  const tuple = ['acc-512', 'ev-0001'];
  const encoded = encodePartitionBoundaryForStorage(tuple);
  t.equal(encoded, '["acc-512","ev-0001"]');
  t.same(
    decodePartitionBoundaryValue(encoded, PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE),
    tuple,
  );

  // Safe BigInt elements encode as canonical JSON numbers and round-trip cleanly
  const safeBigIntEncoded = encodePartitionBoundaryForStorage([100n, 'ev-1']);
  t.equal(safeBigIntEncoded, '[100,"ev-1"]');
  t.same(
    decodePartitionBoundaryValue(safeBigIntEncoded, PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE),
    [100, 'ev-1'],
  );

  // Scalars and unbounded edges pass through unchanged
  t.equal(encodePartitionBoundaryForStorage(null), null);
  t.equal(encodePartitionBoundaryForStorage(undefined), undefined);
  t.equal(encodePartitionBoundaryForStorage(500), 500);
  t.equal(encodePartitionBoundaryForStorage('acc-1'), 'acc-1');

  // Invalid composite boundaries fail closed
  t.throws(
    () => encodePartitionBoundaryForStorage([]),
    /Invalid COMPOSITE partition boundary representation/u,
  );
  t.throws(
    () => encodePartitionBoundaryForStorage([null, 'ev-1']),
    /Invalid COMPOSITE partition boundary representation/u,
  );
  t.throws(
    () => encodePartitionBoundaryForStorage([9007199254740993n, 'ev-1']),
    /Invalid COMPOSITE partition boundary representation/u,
  );
  t.throws(
    () => encodePartitionBoundaryForStorage([Buffer.from('bin'), 'ev-1']),
    /Invalid COMPOSITE partition boundary representation/u,
  );
  t.end();
});

test('calculateMedianKey aligns multi-prefix composite splits on a leading-key prefix boundary and preserves full-arity splits for single-prefix hot partitions', async (t) => {
  const manager = new PartitionSplitMergeManager();
  // 12 rows across 3 distinct leading keys (4 rows each): medianOffset = 6 -> ['acc-002']
  const multiEntityRows = [
    ...['ev-001', 'ev-002', 'ev-003', 'ev-004'].map((ev) => ({
      account_id: 'acc-001', event_id: ev, amount_cents: 100, flagged: 0,
    })),
    ...['ev-001', 'ev-002', 'ev-003', 'ev-004'].map((ev) => ({
      account_id: 'acc-002', event_id: ev, amount_cents: 200, flagged: 0,
    })),
    ...['ev-001', 'ev-002', 'ev-003', 'ev-004'].map((ev) => ({
      account_id: 'acc-003', event_id: ev, amount_cents: 300, flagged: 0,
    })),
  ];
  const multiDb = createEventsDb(multiEntityRows);
  // Skewed partition where the minimum leading key holds > 50% of rows -> splits at next distinct leading key
  const skewedRows = [
    ...['ev-001', 'ev-002', 'ev-003', 'ev-004', 'ev-005', 'ev-006'].map((ev) => ({
      account_id: 'acc-001', event_id: ev, amount_cents: 100, flagged: 0,
    })),
    ...['ev-001', 'ev-002'].map((ev) => ({
      account_id: 'acc-002', event_id: ev, amount_cents: 200, flagged: 0,
    })),
  ];
  const skewedDb = createEventsDb(skewedRows);
  const hotRows = Array.from({length: 10}, (_, index) => ({
    account_id: 'acc-hot',
    event_id: `ev-${String(index + 1).padStart(3, '0')}`,
    amount_cents: 50,
    flagged: 0,
  }));
  const hotDb = createEventsDb(hotRows);

  try {
    const multiMedian = await manager.calculateMedianKey(
      'account_events-p1',
      createSqlitePartitionService(multiDb, {start: null, end: null}),
      TABLE_NAME,
      COMPOSITE_PK,
    );
    t.same(
      multiMedian,
      ['acc-002'],
      'multi-prefix composite split aligns on leading-key prefix tuple instead of splitting mid-group',
    );

    const skewedMedian = await manager.calculateMedianKey(
      'account_events-skewed',
      createSqlitePartitionService(skewedDb, {start: null, end: null}),
      TABLE_NAME,
      COMPOSITE_PK,
    );
    t.same(
      skewedMedian,
      ['acc-002'],
      'skewed leading-key partition advances to the next distinct leading key so both halves stay non-empty',
    );

    const hotMedian = await manager.calculateMedianKey(
      'account_events-hot',
      createSqlitePartitionService(hotDb, {start: null, end: null}),
      TABLE_NAME,
      'account_id, event_id',
    );
    t.same(
      hotMedian,
      ['acc-hot', 'ev-006'],
      'single-prefix hot partition splits cleanly at the full compound median tuple',
    );
  } finally {
    multiDb.close();
    skewedDb.close();
    hotDb.close();
    manager.shutdown();
  }
});

test('recursive 1 -> 2 -> 4 composite splits preserve exact contiguous range coverage and strict single-partition prefix pruning at split boundaries', async (t) => {
  const manager = new PartitionSplitMergeManager();
  const allRows = [];
  for (let accountIdx = 1; accountIdx <= 4; accountIdx += 1) {
    const accountId = `acc-${String(accountIdx).padStart(3, '0')}`;
    for (let eventIdx = 1; eventIdx <= 4; eventIdx += 1) {
      allRows.push({
        account_id: accountId,
        event_id: `ev-${String(eventIdx).padStart(3, '0')}`,
        amount_cents: accountIdx * 100 + eventIdx,
        flagged: 0,
      });
    }
  }
  const rootDb = createEventsDb(allRows);
  let leftDb = null;
  let rightDb = null;

  try {
    // 1 -> 2 split on unbounded [null, null)
    const split1 = await manager.splitPartition({
      partitionId: 'account_events-p1',
      partitionService: createSqlitePartitionService(rootDb, {start: null, end: null}),
      tableName: TABLE_NAME,
      tableId: TABLE_ID,
      primaryKeyColumn: COMPOSITE_PK,
    });
    t.same(split1.medianKey, ['acc-003']);

    // Snapshot range iterators partition rows disjointly and exhaustively for prefix split keys
    const snapDb = openInMemorySplitSnapshotDatabase(rootDb, TABLE_NAME);
    const snapIterators = snapDb.openSplitRangeIterators({
      primaryKeyColumn: COMPOSITE_PK,
      splitKey: encodePartitionBoundaryForStorage(split1.medianKey),
    });
    t.ok(snapIterators, 'snapshot range iterators accept leading-key prefix composite split keys');
    const leftSnapRows = [...snapIterators.left];
    const rightSnapRows = [...snapIterators.right];
    t.equal(leftSnapRows.length, 8);
    t.equal(rightSnapRows.length, 8);
    t.ok(leftSnapRows.every((r) => r.account_id < 'acc-003'));
    t.ok(rightSnapRows.every((r) => r.account_id >= 'acc-003'));

    // Persist bounds via canonical storage encoder (JSON strings) as ManagedSplitWorkflow does
    const persistedLeft1 = {
      partition_id: split1.leftPartition.partitionId,
      partition_key_start: encodePartitionBoundaryForStorage(split1.leftPartition.keyRange.start),
      partition_key_end: encodePartitionBoundaryForStorage(split1.leftPartition.keyRange.end),
      partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
    };
    const persistedRight1 = {
      partition_id: split1.rightPartition.partitionId,
      partition_key_start: encodePartitionBoundaryForStorage(split1.rightPartition.keyRange.start),
      partition_key_end: encodePartitionBoundaryForStorage(split1.rightPartition.keyRange.end),
      partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
    };

    const leftRange1 = new KeyRange(
      split1.leftPartition.keyRange.start,
      split1.leftPartition.keyRange.end,
    );
    const rightRange1 = new KeyRange(
      split1.rightPartition.keyRange.start,
      split1.rightPartition.keyRange.end,
    );
    leftDb = createEventsDb(
      allRows.filter((row) => leftRange1.contains([row.account_id, row.event_id])),
    );
    rightDb = createEventsDb(
      allRows.filter((row) => rightRange1.contains([row.account_id, row.event_id])),
    );

    // 2 -> 4 recursive splits reading persisted JSON-string bounds from getKeyRange()
    const split2Left = await manager.splitPartition({
      partitionId: persistedLeft1.partition_id,
      partitionService: createSqlitePartitionService(leftDb, {
        start: persistedLeft1.partition_key_start,
        end: persistedLeft1.partition_key_end,
      }),
      tableName: TABLE_NAME,
      tableId: TABLE_ID,
      primaryKeyColumn: COMPOSITE_PK,
    });
    const split2Right = await manager.splitPartition({
      partitionId: persistedRight1.partition_id,
      partitionService: createSqlitePartitionService(rightDb, {
        start: persistedRight1.partition_key_start,
        end: persistedRight1.partition_key_end,
      }),
      tableName: TABLE_NAME,
      tableId: TABLE_ID,
      primaryKeyColumn: COMPOSITE_PK,
    });

    const leafSpecs = [
      split2Left.leftPartition,
      split2Left.rightPartition,
      split2Right.leftPartition,
      split2Right.rightPartition,
    ];
    const rangeManager = new KeyRangeManager(TABLE_ID);
    const persistedLeafPartitions = leafSpecs.map((leaf) => {
      rangeManager.addPartition(leaf.partitionId, leaf.keyRange);
      return {
        partition_id: leaf.partitionId,
        table_id: TABLE_ID,
        partition_key_start: encodePartitionBoundaryForStorage(leaf.keyRange.start),
        partition_key_end: encodePartitionBoundaryForStorage(leaf.keyRange.end),
        partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
      };
    });

    const validation = rangeManager.validateRanges();
    t.equal(validation.valid, true, 'all 4 leaf ranges are contiguous and non-overlapping');
    t.same(validation.errors, []);

    const tableInfo = buildCompositeTableInfo();
    const resolver = new PartitionResolver();

    // Every row maps to exactly one leaf via both KeyRange and PartitionResolver point routing
    const seenCounts = new Map(persistedLeafPartitions.map((p) => [p.partition_id, 0]));
    for (const row of allRows) {
      const tuple = [row.account_id, row.event_id];
      const byRange = rangeManager.findPartitionForKey(tuple);
      const byResolver = resolver.resolvePartitionForKey(
        TABLE_NAME,
        tuple,
        persistedLeafPartitions,
        {tableInfo},
      );
      t.ok(byRange, `key ${JSON.stringify(tuple)} matches a leaf range`);
      t.equal(byResolver, byRange, 'PartitionResolver matches KeyRangeManager exactly');
      seenCounts.set(byResolver, seenCounts.get(byResolver) + 1);
    }
    t.equal(
      [...seenCounts.values()].reduce((sum, count) => sum + count, 0),
      allRows.length,
      'zero dropped or duplicated rows across 4 partitions',
    );
    t.same([...seenCounts.values()], [4, 4, 4, 4]);

    // Prefix pruning: EVERY leading key — including exact split boundaries acc-002/003/004 — prunes to strictly 1 partition
    for (let idx = 0; idx < 4; idx += 1) {
      const accountId = `acc-${String(idx + 1).padStart(3, '0')}`;
      const matched = resolver.resolvePartitions(
        TABLE_NAME,
        buildEqAst('account_id', accountId),
        persistedLeafPartitions,
        {tableInfo},
      );
      t.same(
        matched,
        [persistedLeafPartitions[idx].partition_id],
        `leading-prefix predicate for ${accountId} prunes strictly to 1 partition`,
      );
    }

    // Keyset pagination disjunction over prefix-bounded partitions prunes strictly
    const keysetAst = {
      type: 'binary',
      operator: 'OR',
      left: {
        type: 'binary',
        operator: '>',
        left: {type: 'column_ref', column: 'account_id'},
        right: {type: 'literal', value: 'acc-003'},
      },
      right: {
        type: 'binary',
        operator: 'AND',
        left: buildEqAst('account_id', 'acc-003'),
        right: {
          type: 'binary',
          operator: '>',
          left: {type: 'column_ref', column: 'event_id'},
          right: {type: 'literal', value: 'ev-002'},
        },
      },
    };
    const keysetMatched = resolver.resolvePartitions(
      TABLE_NAME,
      keysetAst,
      persistedLeafPartitions,
      {tableInfo},
    );
    t.same(
      keysetMatched,
      [persistedLeafPartitions[2].partition_id, persistedLeafPartitions[3].partition_id],
      'composite keyset pagination prunes prefix-bounded partitions strictly before the cursor',
    );

    // Range-ordered LIMIT scan recognizes prefix-bounded partitions as strictly ordered
    const scanOrder = orderResolvedPartitionsByKeyRange(
      persistedLeafPartitions.map((p) => ({partitionId: p.partition_id, meta: p})),
      tableInfo,
      tableInfo.schema,
      'ASC',
    );
    t.equal(
      scanOrder.outcome,
      RANGE_ORDER_OUTCOME.ORDERED,
      'range-ordered LIMIT scan accepts prefix-bounded composite partitions',
    );
    t.same(
      scanOrder.partitionIds,
      persistedLeafPartitions.map((p) => p.partition_id),
    );

    // Full composite point query prunes strictly to 1 partition even at split boundaries
    const boundaryPointPartitions = resolver.resolvePartitions(
      TABLE_NAME,
      {
        type: 'binary',
        operator: 'AND',
        left: buildEqAst('account_id', 'acc-003'),
        right: buildEqAst('event_id', 'ev-001'),
      },
      persistedLeafPartitions,
      {tableInfo},
    );
    t.same(
      boundaryPointPartitions,
      [persistedLeafPartitions[2].partition_id],
      'full composite equality routes exact split boundary to right child only',
    );
  } finally {
    rootDb.close();
    leftDb?.close();
    rightDb?.close();
    manager.shutdown();
  }
});

test('composite split routing enforces descriptor-epoch fencing for snapshot backfill and live mirror replay', async (t) => {
  const metadata = {
    primaryKeyColumn: COMPOSITE_PK,
    splitKey: encodePartitionBoundaryForStorage(['acc-002', 'ev-003']),
    targetPartitionIds: [LEFT_CHILD_ID, RIGHT_CHILD_ID],
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: STALE_VERSION,
  };
  const failingExecutor = {
    async executeOnPartition() {
      t.fail('stale epoch must reject before dispatching mirrored writes');
    },
  };

  await t.rejects(
    replaySplitEntry(
      {
        type: 'INSERT',
        sql: 'INSERT INTO account_events (account_id, event_id, amount_cents, flagged) VALUES (?, ?, ?, ?)',
        params: ['acc-002', 'ev-004', 500, 0],
        data: {account_id: 'acc-002', event_id: 'ev-004'},
      },
      metadata,
      {
        tableName: TABLE_NAME,
        queryExecutor: failingExecutor,
        descriptorEpochEvidence: createDescriptorEvidence(
          {active_partition_version: ACTIVE_VERSION},
          STALE_VERSION,
        ),
      },
    ),
    {message: PARTITION_DESCRIPTOR_EPOCH_ERROR_MSG.STALE_ROUTE},
  );

  // Mid-backfill epoch bump rejects second child batch before dispatch
  let pendingVersion = PENDING_VERSION;
  const routedPartitions = [];
  const advancingExecutor = {
    async executeOnPartition(partitionId) {
      routedPartitions.push(partitionId);
      pendingVersion += 1;
      return {success: true};
    },
  };
  const pendingMetadata = {
    ...metadata,
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: PENDING_VERSION,
  };
  await t.rejects(
    routeSplitSnapshotBatch(
      [
        {account_id: 'acc-001', event_id: 'ev-001', amount_cents: 10, flagged: 0},
        {account_id: 'acc-003', event_id: 'ev-001', amount_cents: 20, flagged: 0},
      ],
      ['account_id', 'event_id', 'amount_cents', 'flagged'],
      pendingMetadata,
      {
        tableName: TABLE_NAME,
        queryExecutor: advancingExecutor,
        resolveDescriptorEpochEvidence: () => createDescriptorEvidence(
          {
            active_partition_version: ACTIVE_VERSION,
            pending_partition_version: pendingVersion,
          },
          pendingVersion,
        ),
      },
    ),
    {message: PARTITION_DESCRIPTOR_EPOCH_ERROR_MSG.STALE_ROUTE},
  );
  t.same(routedPartitions, [LEFT_CHILD_ID]);
});

test('composite snapshot backfill and live mirrored INSERT/UPDATE/DELETE affect only exact (account_id, event_id) rows', async (t) => {
  const leftDb = createEventsDb([]);
  const rightDb = createEventsDb([]);
  const routed = [];
  let failRightOnce = false;

  const queryExecutor = {
    async executeOnPartition(
      partitionId,
      sql,
      params,
      _isRead,
      _waitForCommit,
      _isTransaction,
      deliveryOptions,
    ) {
      if (partitionId === RIGHT_CHILD_ID && failRightOnce) {
        failRightOnce = false;
        return {success: false, error: 'transient right child failure'};
      }
      routed.push({partitionId, sql, params, deliveryOptions});
      const db = partitionId === LEFT_CHILD_ID ? leftDb : rightDb;
      db.prepare(sql).run(...params);
      return {success: true};
    },
  };

  // Split right in the middle of acc-002 to prove sibling isolation across AND within partitions
  const splitKeyTuple = ['acc-002', 'ev-003'];
  const metadata = {
    primaryKeyColumn: COMPOSITE_PK,
    splitKey: encodePartitionBoundaryForStorage(splitKeyTuple),
    targetPartitionIds: [LEFT_CHILD_ID, RIGHT_CHILD_ID],
    [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_VERSION]: PENDING_VERSION,
  };
  const options = {
    tableName: TABLE_NAME,
    queryExecutor,
    descriptorEpochEvidence: createDescriptorEvidence(
      {active_partition_version: ACTIVE_VERSION, pending_partition_version: PENDING_VERSION},
      PENDING_VERSION,
    ),
  };

  try {
    // 1. Snapshot backfill across both children using encoded composite splitKey
    const initialRows = [
      {account_id: 'acc-001', event_id: 'ev-001', amount_cents: 100, flagged: 0},
      {account_id: 'acc-002', event_id: 'ev-001', amount_cents: 201, flagged: 0},
      {account_id: 'acc-002', event_id: 'ev-002', amount_cents: 202, flagged: 0},
      {account_id: 'acc-002', event_id: 'ev-003', amount_cents: 203, flagged: 0},
      {account_id: 'acc-002', event_id: 'ev-004', amount_cents: 204, flagged: 0},
      {account_id: 'acc-003', event_id: 'ev-001', amount_cents: 301, flagged: 0},
    ];
    await routeSplitSnapshotBatch(
      initialRows,
      ['account_id', 'event_id', 'amount_cents', 'flagged'],
      metadata,
      options,
    );

    t.same(
      leftDb.prepare(
        'SELECT account_id, event_id FROM account_events ORDER BY account_id, event_id',
      ).all(),
      [
        {account_id: 'acc-001', event_id: 'ev-001'},
        {account_id: 'acc-002', event_id: 'ev-001'},
        {account_id: 'acc-002', event_id: 'ev-002'},
      ],
    );
    t.same(
      rightDb.prepare(
        'SELECT account_id, event_id FROM account_events ORDER BY account_id, event_id',
      ).all(),
      [
        {account_id: 'acc-002', event_id: 'ev-003'},
        {account_id: 'acc-002', event_id: 'ev-004'},
        {account_id: 'acc-003', event_id: 'ev-001'},
      ],
    );

    // 2. Live INSERT routed solely from parameterized SQL (no affectedRows/data/whereClause)
    const insertEntry = cloneSplitEntry({
      type: 'INSERT',
      sql: 'INSERT INTO account_events (account_id, event_id, amount_cents, flagged) ' +
        'VALUES (?, ?, ?, ?)',
      params: ['acc-002', 'ev-005', 205, 0],
      entryId: 'live-insert-1',
    });
    t.same(
      extractSplitRoutingKey(insertEntry, COMPOSITE_PK, {tableName: TABLE_NAME}),
      ['acc-002', 'ev-005'],
    );
    await replaySplitEntry(insertEntry, metadata, options);
    t.equal(
      rightDb.prepare(
        'SELECT amount_cents FROM account_events WHERE account_id = ? AND event_id = ?',
      ).get('acc-002', 'ev-005')?.amount_cents,
      205,
    );

    // 3. Projected UPDATE affecting 1 row on left and 1 row on right of SAME account_id,
    //    with partial-retry idempotency when right child transiently fails once
    const crossUpdateEntry = cloneSplitEntry({
      type: 'UPDATE',
      sql: 'UPDATE account_events SET amount_cents = amount_cents + 1000, flagged = 1 ' +
        'WHERE account_id = ? AND event_id IN (SELECT event_id FROM targets)',
      params: ['acc-002'],
      entryId: 'live-update-cross',
      affectedRows: [
        {account_id: 'acc-002', event_id: 'ev-002', amount_cents: 1202, flagged: 1},
        {account_id: 'acc-002', event_id: 'ev-003', amount_cents: 1203, flagged: 1},
      ],
    });
    failRightOnce = true;
    await t.rejects(
      replaySplitEntry(crossUpdateEntry, metadata, options),
      {message: 'transient right child failure'},
    );
    await replaySplitEntry(cloneSplitEntry(crossUpdateEntry), metadata, options);

    // Verify sibling events of acc-002 (ev-001 on left, ev-004 and ev-005 on right) are UNTOUCHED!
    t.same(
      leftDb.prepare(
        'SELECT account_id, event_id, amount_cents, flagged FROM account_events ' +
        'WHERE account_id = ? ORDER BY event_id',
      ).all('acc-002'),
      [
        {account_id: 'acc-002', event_id: 'ev-001', amount_cents: 201, flagged: 0},
        {account_id: 'acc-002', event_id: 'ev-002', amount_cents: 1202, flagged: 1},
      ],
      'projected composite UPDATE modifies only matching (account_id, event_id) on left child',
    );
    t.same(
      rightDb.prepare(
        'SELECT account_id, event_id, amount_cents, flagged FROM account_events ' +
        'WHERE account_id = ? ORDER BY event_id',
      ).all('acc-002'),
      [
        {account_id: 'acc-002', event_id: 'ev-003', amount_cents: 1203, flagged: 1},
        {account_id: 'acc-002', event_id: 'ev-004', amount_cents: 204, flagged: 0},
        {account_id: 'acc-002', event_id: 'ev-005', amount_cents: 205, flagged: 0},
      ],
      'projected composite UPDATE modifies only matching (account_id, event_id) on right child',
    );

    // 4. Projected DELETE targeting specific (account_id, event_id) rows across children
    //    using decoded tuple splitKey as well
    const tupleMetadata = {...metadata, splitKey: splitKeyTuple};
    await replaySplitEntry(
      cloneSplitEntry({
        type: 'DELETE',
        sql: 'DELETE FROM account_events WHERE flagged = ?',
        params: [1],
        entryId: 'live-delete-cross',
        affectedRows: [
          {account_id: 'acc-002', event_id: 'ev-002'},
          {account_id: 'acc-002', event_id: 'ev-003'},
        ],
      }),
      tupleMetadata,
      options,
    );

    t.same(
      leftDb.prepare(
        'SELECT event_id FROM account_events WHERE account_id = ? ORDER BY event_id',
      ).all('acc-002').map((r) => r.event_id),
      ['ev-001'],
      'projected composite DELETE removes only ev-002, preserving sibling ev-001',
    );
    t.same(
      rightDb.prepare(
        'SELECT event_id FROM account_events WHERE account_id = ? ORDER BY event_id',
      ).all('acc-002').map((r) => r.event_id),
      ['ev-004', 'ev-005'],
      'projected composite DELETE removes only ev-003, preserving siblings ev-004 and ev-005',
    );

    // 5. Missing or null composite PK column fails closed
    await t.rejects(
      routeSplitSnapshotBatch(
        [{account_id: 'acc-001', event_id: null, amount_cents: 1, flagged: 0}],
        ['account_id', 'event_id', 'amount_cents', 'flagged'],
        metadata,
        options,
      ),
      {message: PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED},
    );
    t.throws(
      () => extractSplitRoutingKey(
        {affectedRows: [{account_id: 'acc-001'}]},
        COMPOSITE_PK,
        {tableName: TABLE_NAME},
      ),
      {message: PARTITION_SERVICE_ERROR_MSG.SPLIT_REPLICATION_ROUTING_FAILED},
    );
  } finally {
    leftDb.close();
    rightDb.close();
  }
});

test('ManagedSplitWorkflow admits composite PK tables, encodes storage bounds, satisfies start authorization, and resumes interrupted splits cleanly', async (t) => {
  const splitTuple = ['acc-512', 'ev-0001'];
  const encodedSplitTuple = encodePartitionBoundaryForStorage(splitTuple);
  const compositeTableRow = {
    table_id: TABLE_ID,
    table_name: TABLE_NAME,
    partition_key: 'account_id, event_id',
    active_partition_version: 1,
    partition_transition_state: null,
    partition_transition_metadata: null,
  };
  const persistedPartitions = new Map([
    ['account_events-p1', {
      partition_id: 'account_events-p1',
      table_id: TABLE_ID,
      table_name: TABLE_NAME,
      partition_key_start: null,
      partition_key_end: null,
      partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
      partition_version: 1,
      replica_count: 3,
      leader_node_id: 'node-a',
      size_bytes: 5_000_000,
    }],
  ]);

  let planCalls = 0;
  let failProvisionOnce = true;
  let partitionInserts = 0;
  let partitionUpdates = 0;
  const startedPayloads = [];
  const matchesWhere = (row, whereClause) => Object.entries(whereClause || {})
    .every(([column, expected]) => {
      const actual = row[column];
      if (expected === null || expected === undefined) {
        return actual === null || actual === undefined;
      }
      return String(actual ?? '') === String(expected);
    });
  const {workflow} = buildWorkflow({
    durableTableRows: [compositeTableRow],
    getPartitionInfo: (partitionId) => persistedPartitions.get(partitionId) || null,
    parsePartitionTransition: (tableRow) => {
      if (!tableRow?.partition_transition_state) return null;
      return {
        state: tableRow.partition_transition_state,
        metadata: JSON.parse(tableRow.partition_transition_metadata || '{}'),
      };
    },
    cdcIntegrationService: {
      async insertSystemTableRow(tableName, row) {
        if (tableName === TABLES.PARTITIONS) {
          partitionInserts += 1;
          persistedPartitions.set(row.partition_id, {...row});
        }
        return {success: true, affectedRows: 1};
      },
      async updateSystemTableRow(tableName, whereClause, data) {
        if (tableName === TABLES.TABLES) {
          const tableMatches = Object.entries(whereClause || {}).every(([column, expected]) => {
            const actual = compositeTableRow[column] ?? (
              column === 'partition_transition_generation' ? 0 : null
            );
            if (expected === null || expected === undefined) {
              return actual === null || actual === undefined;
            }
            return String(actual ?? '') === String(expected);
          });
          if (!tableMatches) return {success: true, affectedRows: 0};
          Object.assign(compositeTableRow, data);
          return {success: true, affectedRows: 1};
        }
        if (tableName === TABLES.PARTITIONS) {
          const existing = persistedPartitions.get(whereClause?.partition_id);
          if (!existing || !matchesWhere(existing, whereClause)) {
            return {success: true, affectedRows: 0};
          }
          partitionUpdates += 1;
          Object.assign(existing, data);
          return {success: true, affectedRows: 1};
        }
        return {success: true, affectedRows: 1};
      },
    },
    buildManagedSplitPlan: async (partitionInfo, tableName, tableId, primaryKeyColumn) => {
      planCalls += 1;
      t.equal(primaryKeyColumn, COMPOSITE_PK);
      return {
        medianKey: splitTuple,
        leftPartition: {
          partitionId: 'account_events-p2-left',
          keyRange: {start: null, end: splitTuple},
        },
        rightPartition: {
          partitionId: 'account_events-p2-right',
          keyRange: {start: splitTuple, end: null},
        },
      };
    },
    provisionInitialTablePartition: async () => {
      if (failProvisionOnce) {
        failProvisionOnce = false;
        throw new Error(
          `${QUERY_ERROR_MSG.TABLE_PARTITION_ROUTING_TIMEOUT_PREFIX}account_events-p2-left`,
        );
      }
    },
    startSplitReplicationOnSourcePartition: async (
      partitionId,
      tableId,
      tableName,
      transitionMetadata,
    ) => {
      startedPayloads.push({
        partitionId,
        tableId,
        tableName,
        transitionMetadata: JSON.parse(JSON.stringify(transitionMetadata)),
      });
    },
  });

  // Attempt 1: inserts child metadata rows with encoded JSON bounds, then defers during provisioning
  const firstAttempt = await workflow.execute('account_events-p1');
  t.equal(firstAttempt.success, false);
  t.equal(firstAttempt.state, PARTITION_TRANSITION_STATE.DEFERRED);
  t.equal(planCalls, 1);
  t.equal(partitionInserts, 2);

  const persistedLeft = persistedPartitions.get('account_events-p2-left');
  const persistedRight = persistedPartitions.get('account_events-p2-right');
  t.equal(persistedLeft.partition_key_start, null);
  t.equal(persistedLeft.partition_key_end, encodedSplitTuple);
  t.equal(persistedLeft.partition_key_type, PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE);
  t.equal(persistedRight.partition_key_start, encodedSplitTuple);
  t.equal(persistedRight.partition_key_end, null);
  t.equal(persistedRight.partition_key_type, PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE);

  // Advance clock past backoff and resume the interrupted split
  workflow.now = () => Date.parse(firstAttempt.retry.nextAttemptAt) + 1_000;
  const resumed = await workflow.execute('account_events-p1');
  t.equal(resumed.success, true);
  t.equal(planCalls, 1, 'interrupted split resumes persisted composite plan without re-planning');
  t.equal(resumed.splitKey, encodedSplitTuple);
  t.equal(partitionInserts, 2, 'resumed split reuses existing child rows without reinserting');
  t.equal(partitionUpdates, 2, 'resumed split re-owns both existing child rows via exact-match WHERE');
  t.equal(startedPayloads.length, 1);

  // Wire-deserialized START_SPLIT_REPLICATION metadata must match splitStartAuthorization strictly
  const wireStart = startedPayloads[0];
  const recoveredWorkflow = workflow.decodeWorkflowRecord(
    resumed.workflowId,
    compositeTableRow,
  );
  const auth = splitStartAuthorization({
    ...wireStart.transitionMetadata,
    tableId: wireStart.tableId,
    tableName: wireStart.tableName,
  });
  t.equal(
    auth.matches(recoveredWorkflow),
    true,
    'persisted JSON-encoded composite splitKey satisfies strict splitStartAuthorization across JSON RPC',
  );

  // Tables without any declared primary key still fail closed
  const noPkWorkflow = buildWorkflow({
    durableTableRows: [{
      table_id: 'tbl-nopk',
      table_name: 'nopk',
      partition_key: '',
      active_partition_version: 1,
      partition_transition_state: null,
      partition_transition_metadata: null,
    }],
    getPartitionInfo: () => ({
      partition_id: 'nopk-p1',
      table_id: 'tbl-nopk',
      table_name: 'nopk',
      replica_count: 3,
      leader_node_id: 'node-a',
    }),
  }).workflow;
  await t.rejects(
    noPkWorkflow.execute('nopk-p1'),
    {message: QUERY_ERROR_MSG.TABLE_SPLIT_PRIMARY_KEY_REQUIRED},
  );
});

test('split/merge evaluation decodes composite bounds for sorting and adjacency checks without crashing', async (t) => {
  // Numeric leading keys [2, 'ev-1'] vs [10, 'ev-1']: naive JSON string comparison inverts order!
  const partitions = [
    {
      partition_id: 'events-p3',
      table_id: TABLE_ID,
      partition_key_start: encodePartitionBoundaryForStorage([10, 'ev-1']),
      partition_key_end: null,
      partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
      size_bytes: 100,
      created_at: 1000,
    },
    {
      partition_id: 'events-p1',
      table_id: TABLE_ID,
      partition_key_start: null,
      partition_key_end: encodePartitionBoundaryForStorage([2, 'ev-1']),
      partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
      size_bytes: 100,
      created_at: 1000,
    },
    {
      partition_id: 'events-p2',
      table_id: TABLE_ID,
      partition_key_start: encodePartitionBoundaryForStorage([2, 'ev-1']),
      partition_key_end: encodePartitionBoundaryForStorage([10, 'ev-1']),
      partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
      size_bytes: 100,
      created_at: 1000,
    },
  ];
  const manager = new PartitionSplitMergeManager({
    listPartitions: async () => partitions,
    getPartitionMetrics: async () => ({sizeBytes: 100, queriesPerMinute: null}),
    tablePolicyService: {
      async getPolicyForPartition() {
        return {targetReplicaCount: 3, minReplicaCount: 3};
      },
    },
    autoExecuteCandidates: false,
  });

  try {
    const sorted = manager.sortEvaluationPartitions(partitions);
    t.same(
      sorted.map((p) => p.partition_id),
      ['events-p1', 'events-p2', 'events-p3'],
      'composite partition descriptors sort by decoded tuple order, not JSON string order',
    );
    t.same(manager.getPartitionStartKey(sorted[1]), [2, 'ev-1']);
    t.same(manager.getPartitionEndKey(sorted[1]), [10, 'ev-1']);

    const evaluation = await manager.evaluateAllPartitions();
    t.equal(evaluation.evaluated, true);
    t.equal(evaluation.partitionsEvaluated, 3);
    t.equal(evaluation.splitErrors.length, 0);
    t.equal(evaluation.mergeErrors.length, 0);
    t.equal(
      evaluation.mergeIneligible.length,
      2,
      'both adjacent composite pairs are recognized as adjacent during merge evaluation',
    );
  } finally {
    manager.shutdown();
  }
});

test('partition-transition-overlap-guard decodes persisted composite JSON bounds and splitKey by tuple order', (t) => {
  const tableRow = {
    table_id: TABLE_ID,
    table_name: TABLE_NAME,
    partition_key: COMPOSITE_PK,
    partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
    partition_transition_state: PARTITION_TRANSITION_STATE.SPLIT_MIRRORING,
    partition_transition_metadata: JSON.stringify({
      [PARTITION_TRANSITION_METADATA_FIELD.WORKFLOW_ID]: 'wf-composite-active',
      [PARTITION_TRANSITION_METADATA_FIELD.SOURCE_PARTITION_ID]: 'events-p1',
      [PARTITION_TRANSITION_METADATA_FIELD.PRIMARY_KEY_COLUMN]: COMPOSITE_PK,
      [PARTITION_TRANSITION_METADATA_FIELD.SPLIT_KEY]:
        encodePartitionBoundaryForStorage([2, 'ev-1']),
      [PARTITION_TRANSITION_METADATA_FIELD.TARGET_PARTITION_IDS]: [
        LEFT_CHILD_ID, RIGHT_CHILD_ID,
      ],
    }),
  };
  const persistedSource = {
    partition_id: 'events-p1',
    table_id: TABLE_ID,
    partition_key_start: null,
    partition_key_end: encodePartitionBoundaryForStorage([10, 'ev-1']),
    partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
  };
  const disjointCandidate = {
    partition_id: 'events-p2',
    table_id: TABLE_ID,
    partition_key_start: encodePartitionBoundaryForStorage([10, 'ev-1']),
    partition_key_end: null,
    partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
  };
  const overlappingCandidate = {
    partition_id: 'events-p-overlap',
    table_id: TABLE_ID,
    partition_key_start: encodePartitionBoundaryForStorage([3, 'ev-1']),
    partition_key_end: encodePartitionBoundaryForStorage([12, 'ev-1']),
    partition_key_type: PARTITION_BOUNDARY_KEY_TYPE.COMPOSITE,
  };
  const parseTransition = (row) => ({
    state: row.partition_transition_state,
    metadata: JSON.parse(row.partition_transition_metadata),
  });
  const baseGuard = {
    tableId: TABLE_ID,
    workflowId: 'wf-candidate',
    listTableInfos: () => [tableRow],
    parsePartitionTransition: parseTransition,
    getPartitionInfo: (id) => (id === 'events-p1' ? persistedSource : null),
  };

  t.equal(
    findPersistedTransitionOverlap({
      ...baseGuard,
      sourcePartitionIds: [disjointCandidate.partition_id],
      candidateRanges: [resolvePartitionRowKeyRange(disjointCandidate)],
    }),
    null,
    'disjoint composite range [[10,"ev-1"], null) clears [null, [10,"ev-1")) with numeric tuple ordering',
  );
  const overlap = findPersistedTransitionOverlap({
    ...baseGuard,
    sourcePartitionIds: [overlappingCandidate.partition_id],
    candidateRanges: [resolvePartitionRowKeyRange(overlappingCandidate)],
  });
  t.equal(
    overlap?.conflictingWorkflowId,
    'wf-composite-active',
    'overlapping composite range [[3,"ev-1"], [12,"ev-1")) detects conflict against [null, [10,"ev-1"))',
  );
  t.end();
});

test('tables metadata constant remains unchanged for smoke sanity', (t) => {
  t.equal(TABLES.PARTITIONS, 'partitions');
  t.end();
});
