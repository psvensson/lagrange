/**
 * Regression tests for F22 (merge-backfill-batching): the merge snapshot
 * backfill batches rows like the split path does — bounded multi-row
 * INSERT OR REPLACE tuples capped by SPLIT_SNAPSHOT_MAX_BIND_VARIABLES,
 * one descriptor-epoch assert per batch (not per row), primary-key order
 * preserved within and across batches, and the splitSnapshotBackfill
 * yield cadence still paces the copy.
 */

import {test} from '../../src/test-helpers/tap.js';
import Database from 'better-sqlite3';
import {
  PARTITION_SERVICE_ERROR_MSG,
} from '../../src/partition/partition-service-constants.js';
import {
  resolveSplitSnapshotBatchRowLimit,
} from '../../src/partition/partition-split-routing.js';
import {
  createDefaultPartitionRequestBuilder,
} from '../../src/query/query-executor-partition-request-builders.js';
import {TABLES} from '../../src/constants/tables.js';
import {
  PARTITION_TRANSITION_STATE,
  WORKFLOW_FAMILY,
} from '../../src/partition/partition-constants.js';
import {
  MERGE_ACK_STATUS,
  buildMergeSourceParticipantKey,
} from '../../src/partition/merge-ack-constants.js';
import {
  certifyMirrorFixtureSource,
  sourceReadyCheckpoint,
} from './source-mirror-reservation-fixture.js';
import {resolveSnapshotBarrierIndex} from '../../src/partition/partition-mirror-replay-cursor.js';
import {
  outcomeRows,
  withPartition,
} from './committed-statement-outcome-fixture.js';

const FIXTURE_TARGET_PARTITION_ID = 'tbl-users_p_abcd1234_merged';
const FIXTURE_SOURCE_PARTITION_ID = 'users-p1';
const FIXTURE_PEER_SOURCE_PARTITION_ID = 'users-p2';
const MERGED_TARGET_VERSION = 2;

async function loadPartitionServicePrototype() {
  const mod = await import('../../src/partition/partition-service.js');
  return mod.PartitionService.prototype;
}

function buildMetadata() {
  return {
    workflowId: 'merge-tbl-users-users-p1-users-p2-v2',
    primaryKeyColumn: 'id',
    sourcePartitionIds: [
      FIXTURE_SOURCE_PARTITION_ID,
      FIXTURE_PEER_SOURCE_PARTITION_ID,
    ],
    targetPartitionIds: [FIXTURE_TARGET_PARTITION_ID],
    targetPartitionVersion: MERGED_TARGET_VERSION,
  };
}

function buildSystemTableCache(tableDescriptor) {
  return {
    get(table, key) {
      if (table === 'tables') {
        return tableDescriptor;
      }
      if (table === 'partitions' && key === FIXTURE_TARGET_PARTITION_ID) {
        return {
          partition_id: key,
          partition_version: MERGED_TARGET_VERSION,
        };
      }
      return null;
    },
  };
}

/**
 * Build a minimal PartitionService `this` context borrowing the real
 * merge backfill prototype methods, with a recording query executor.
 * Mirrors the fixture style of merge-source-replication.test.js.
 */
async function buildBackfillContext(options = {}) {
  const proto = await loadPartitionServicePrototype();
  const mirroredWrites = [];
  const context = {
    partitionId: FIXTURE_SOURCE_PARTITION_ID,
    tableId: 'tbl-users',
    tableName: options.tableName || 'users',
    splitSnapshotBackfillYieldEveryRows: options.yieldEveryRows ?? 0,
    mergeReplication: {phase: 'merge_backfilling'},
    systemTableCache: buildSystemTableCache(
      options.tableDescriptor || {
        table_id: 'tbl-users',
        active_partition_version: 1,
        pending_partition_version: MERGED_TARGET_VERSION,
      },
    ),
    sqlQueryEngine: {
      queryExecutor: {
        async executeOnPartition(partitionId, sql, params) {
          mirroredWrites.push({partitionId, sql, params});
          return {success: true};
        },
      },
    },
  };
  for (const methodName of [
    'normalizeMergeTransitionMetadata',
    'backfillMergeSnapshot',
    'applyMergeSnapshotBatch',
    'routeMergeMirroredWrite',
    'routeSplitMirroredWrite',
    'assertMergeRoutingDescriptorEpoch',
    'resolveMergeDescriptorEpochEvidence',
    'resolveLocalTableDescriptor',
    'yieldSplitBackfillTurn',
  ]) {
    context[methodName] = proto[methodName];
  }
  const metadata = context.normalizeMergeTransitionMetadata(buildMetadata());
  return {context, mirroredWrites, metadata};
}

function buildSnapshotDb(columns, rows) {
  return {
    prepare(sql) {
      if (sql.startsWith('PRAGMA')) {
        return {all: () => columns.map((name) => ({name}))};
      }
      return {iterate: () => rows[Symbol.iterator]()};
    },
  };
}

test('merge backfill routes ceil(N/batchSize) batched upserts in ' +
    'primary-key order', async (t) => {
  const columns = ['id', 'v'];
  const rows = [
    {id: 'a', v: 1},
    {id: 'b', v: 2},
    {id: 'c', v: 3},
    {id: 'd', v: 4},
    {id: 'e', v: 5},
  ];
  const {context, mirroredWrites, metadata} = await buildBackfillContext({
    yieldEveryRows: 2,
  });

  await context.backfillMergeSnapshot(
    buildSnapshotDb(columns, rows),
    metadata,
  );

  t.equal(
    mirroredWrites.length,
    3,
    'five rows at batch size 2 produce ceil(5/2) = 3 routed writes',
  );
  t.equal(
    mirroredWrites[0].sql,
    'INSERT OR REPLACE INTO users (id, v) VALUES (?, ?), (?, ?)',
  );
  t.equal(
    mirroredWrites[1].sql,
    'INSERT OR REPLACE INTO users (id, v) VALUES (?, ?), (?, ?)',
  );
  t.equal(
    mirroredWrites[2].sql,
    'INSERT OR REPLACE INTO users (id, v) VALUES (?, ?)',
  );
  t.same(
    mirroredWrites.flatMap((write) =>
      write.params.filter((_, index) => index % columns.length === 0)),
    ['a', 'b', 'c', 'd', 'e'],
    'rows land in primary-key order across batches',
  );
  for (const write of mirroredWrites) {
    t.equal(write.partitionId, FIXTURE_TARGET_PARTITION_ID);
  }
});

test('merge backfill batching stays within SQLite bind limits for wide ' +
    'tables', async (t) => {
  const database = new Database(':memory:');
  const columns = [
    'id',
    ...Array.from({length: 511}, (_, index) => `value_${index + 1}`),
  ];
  const rows = Array.from({length: 64}, (_, rowIndex) =>
    Object.fromEntries(
      columns.map((column, columnIndex) => [
        column,
        columnIndex === 0 ? rowIndex + 1 : columnIndex,
      ]),
    ));
  const parameterCounts = [];
  const {context, metadata} = await buildBackfillContext({
    tableName: 'wide_rows',
    // A generous cadence: the bind-variable cap, not the yield cadence,
    // must bound the batch.
    yieldEveryRows: 1_000_000,
  });
  context.sqlQueryEngine.queryExecutor.executeOnPartition =
    async (_partitionId, sql, params) => {
      parameterCounts.push(params.length);
      database.prepare(sql).run(...params);
      return {success: true};
    };

  try {
    database.exec(
      'CREATE TABLE wide_rows (' +
      columns.map((column, index) =>
        `${column} INTEGER${index === 0 ? ' PRIMARY KEY' : ''}`,
      ).join(', ') +
      ')',
    );

    await context.backfillMergeSnapshot(
      buildSnapshotDb(columns, rows),
      metadata,
    );

    t.equal(
      resolveSplitSnapshotBatchRowLimit(columns, 1_000_000),
      63,
      'bind-limited row limit for 512 columns is floor(32766/512) = 63',
    );
    // At the 128 KiB snapshot byte budget, 512-column wide rows flush every
    // 16 rows (8,192 binds) before reaching the 32,766 SQLite bind cap.
    t.same(parameterCounts, [8_192, 8_192, 8_192, 8_192]);
    t.ok(
      parameterCounts.every((count) => count <= 32_766),
      'no batch exceeds the SQLite bind-variable cap',
    );
    t.equal(
      database.prepare('SELECT COUNT(*) AS count FROM wide_rows').get().count,
      64,
    );
  } finally {
    database.close();
  }
});

test('merge backfill asserts the descriptor epoch once per batch, not ' +
    'per row', async (t) => {
  let assertCount = 0;
  const columns = ['id', 'v'];
  const rows = [
    {id: 'a', v: 1},
    {id: 'b', v: 2},
    {id: 'c', v: 3},
  ];
  const {context, mirroredWrites, metadata} = await buildBackfillContext({
    yieldEveryRows: 2,
  });
  const baseAssert = context.assertMergeRoutingDescriptorEpoch;
  context.assertMergeRoutingDescriptorEpoch = function(metadata) {
    assertCount += 1;
    return baseAssert.call(this, metadata);
  };

  await context.backfillMergeSnapshot(
    buildSnapshotDb(columns, rows),
    metadata,
  );

  t.equal(mirroredWrites.length, 2, 'three rows at batch size 2');
  t.equal(
    assertCount,
    mirroredWrites.length,
    'epoch assertion count equals the batch count, not the row count',
  );
});

test('merge backfill rejects a stale descriptor epoch per batch before ' +
    'dispatch', async (t) => {
  let assertCount = 0;
  const columns = ['id', 'v'];
  const rows = [
    {id: 'a', v: 1},
    {id: 'b', v: 2},
    {id: 'c', v: 3},
  ];
  const {context, mirroredWrites, metadata} = await buildBackfillContext({
    yieldEveryRows: 1,
  });
  context.assertMergeRoutingDescriptorEpoch = function() {
    assertCount += 1;
    if (assertCount === 2) {
      throw new Error(
        PARTITION_SERVICE_ERROR_MSG.MERGE_REPLICATION_ROUTING_FAILED,
      );
    }
    return null;
  };

  await t.rejects(
    context.backfillMergeSnapshot(
      buildSnapshotDb(columns, rows),
      metadata,
    ),
    {message: PARTITION_SERVICE_ERROR_MSG.MERGE_REPLICATION_ROUTING_FAILED},
  );
  t.equal(assertCount, 2, 'the assert fires once per attempted batch');
  t.equal(
    mirroredWrites.length,
    1,
    'the stale epoch rejects before dispatching the second batch',
  );
  t.same(mirroredWrites[0].params, ['a', 1]);
});

test('merge backfill preserves the yield cadence: one yield per batch ' +
    'boundary', async (t) => {
  let yieldCount = 0;
  const columns = ['id', 'v'];
  const rows = [
    {id: 'a', v: 1},
    {id: 'b', v: 2},
    {id: 'c', v: 3},
  ];
  const {context, metadata} =
    await buildBackfillContext({yieldEveryRows: 2});
  context.yieldSplitBackfillTurn = async () => {
    yieldCount += 1;
  };

  await context.backfillMergeSnapshot(
    buildSnapshotDb(columns, rows),
    metadata,
  );

  t.equal(
    yieldCount,
    1,
    'the cadence yields once per flushed full batch — the final ' +
      'partial flush pays no yield',
  );
});

test('two merge sources backfill batch 0..N sequentially and concurrently into ' +
    'the SAME real PartitionService target without entryId collision',
async (t) => {
  const usersSchema = Object.freeze({
    tableName: 'users',
    columns: [
      {name: 'id', type: 'TEXT', primaryKey: true},
      {name: 'v', type: 'INTEGER'},
    ],
  });
  const columns = ['id', 'v'];
  const buildSourceContext = async (sourcePartitionId, target, deliveries) => {
    const {context} = await buildBackfillContext({yieldEveryRows: 2});
    context.partitionId = sourcePartitionId;
    context.sqlQueryEngine.queryExecutor.executeOnPartition = async (
      partitionId,
      sql,
      params,
      _isRead,
      _preferLeader,
      _preferSameLatencyGroup,
      executionOptions = {},
    ) => {
      const payload = createDefaultPartitionRequestBuilder({
        executionOptions,
        forRead: false,
        params,
        partitionId,
        sql,
      })();
      deliveries.push({
        sourcePartitionId,
        partitionId,
        entryId: payload.entryId,
        snapshotTargetPartitionVersion: payload.snapshotTargetPartitionVersion,
        payload,
      });
      return target.handleRemoteQuery(payload);
    };
    return context;
  };

  await withPartition(FIXTURE_TARGET_PARTITION_ID, async ({dbPath, open}) => {
    const target = await open();
    target.systemTableCache.applySystemTableChange(TABLES.TABLES, 'INSERT', {
      table_id: 'tbl-users',
      table_name: 'users',
      active_partition_version: 1,
      pending_partition_version: MERGED_TARGET_VERSION,
      partition_transition_state: 'merge_backfilling',
    });

    const sequentialDeliveries = [];
    const source1 = await buildSourceContext(
      FIXTURE_SOURCE_PARTITION_ID, target, sequentialDeliveries,
    );
    const source2 = await buildSourceContext(
      FIXTURE_PEER_SOURCE_PARTITION_ID, target, sequentialDeliveries,
    );

    const attempt1Meta = source1.normalizeMergeTransitionMetadata({
      ...buildMetadata(),
      workflowAttempt: 1,
    });
    const seqRows1 = [
      {id: 'p1-a', v: 1}, {id: 'p1-b', v: 2}, {id: 'p1-c', v: 3},
      {id: 'p1-d', v: 4}, {id: 'p1-e', v: 5},
    ];
    const seqRows2 = [
      {id: 'p2-a', v: 101}, {id: 'p2-b', v: 102}, {id: 'p2-c', v: 103},
      {id: 'p2-d', v: 104}, {id: 'p2-e', v: 105},
    ];

    await source1.backfillMergeSnapshot(
      buildSnapshotDb(columns, seqRows1), attempt1Meta,
    );
    await source2.backfillMergeSnapshot(
      buildSnapshotDb(columns, seqRows2), attempt1Meta,
    );

    const seqEntryIds = sequentialDeliveries.map((d) => d.entryId);
    t.equal(seqEntryIds.length, 6, 'both sources dispatched 3 batches each sequentially');
    t.equal(new Set(seqEntryIds).size, 6,
      'two merge sources produce 6 distinct sourcePartitionId-bound entryIds');
    t.ok(
      sequentialDeliveries
        .filter((d) => d.sourcePartitionId === FIXTURE_SOURCE_PARTITION_ID)
        .every((d) => d.entryId.includes(`:${FIXTURE_SOURCE_PARTITION_ID}:${FIXTURE_TARGET_PARTITION_ID}:`)),
      'source 1 entryIds bind sourcePartitionId and targetPartitionId',
    );
    t.ok(
      sequentialDeliveries
        .filter((d) => d.sourcePartitionId === FIXTURE_PEER_SOURCE_PARTITION_ID)
        .every((d) => d.entryId.includes(`:${FIXTURE_PEER_SOURCE_PARTITION_ID}:${FIXTURE_TARGET_PARTITION_ID}:`)),
      'source 2 entryIds bind peer sourcePartitionId and targetPartitionId',
    );
    t.ok(
      sequentialDeliveries.every(
        (d) => d.snapshotTargetPartitionVersion === MERGED_TARGET_VERSION,
      ),
      'wire payloads carry snapshotTargetPartitionVersion',
    );

    // Concurrent two-source backfill under the SAME (workflowId, workflowAttempt).
    const concurrentDeliveries = [];
    const concurrentSource1 = await buildSourceContext(
      FIXTURE_SOURCE_PARTITION_ID, target, concurrentDeliveries,
    );
    const concurrentSource2 = await buildSourceContext(
      FIXTURE_PEER_SOURCE_PARTITION_ID, target, concurrentDeliveries,
    );
    const attempt2Meta = concurrentSource1.normalizeMergeTransitionMetadata({
      ...buildMetadata(),
      workflowAttempt: 2,
    });
    const concRows1 = [
      {id: 'p1-c1', v: 11}, {id: 'p1-c2', v: 12}, {id: 'p1-c3', v: 13},
      {id: 'p1-c4', v: 14}, {id: 'p1-c5', v: 15},
    ];
    const concRows2 = [
      {id: 'p2-c1', v: 21}, {id: 'p2-c2', v: 22}, {id: 'p2-c3', v: 23},
      {id: 'p2-c4', v: 24}, {id: 'p2-c5', v: 25},
    ];

    await Promise.all([
      concurrentSource1.backfillMergeSnapshot(
        buildSnapshotDb(columns, concRows1), attempt2Meta,
      ),
      concurrentSource2.backfillMergeSnapshot(
        buildSnapshotDb(columns, concRows2), attempt2Meta,
      ),
    ]);

    const concEntryIds = concurrentDeliveries.map((d) => d.entryId);
    t.equal(concEntryIds.length, 6, 'both sources dispatched 3 batches each concurrently');
    t.equal(new Set(concEntryIds).size, 6,
      'concurrent merge sources produce 6 distinct entryIds with zero collision');

    const storedRows = target.db.prepare(
      'SELECT id, v FROM users ORDER BY id',
    ).all();
    t.equal(storedRows.length, 20,
      '100% of rows from BOTH sequential and concurrent merge sources landed');
    t.same(
      storedRows.map((row) => row.id),
      [...seqRows1, ...seqRows2, ...concRows1, ...concRows2]
        .map((row) => row.id)
        .sort(),
      'every single key from both merge sources is present with zero suppression',
    );
    t.equal(outcomeRows(dbPath).length, 12,
      'all 12 distinct snapshot batches recorded in _partition_statement_outcomes');

    // Replaying exact batch 0 of source 1 settles cleanly via _partition_statement_outcomes.
    const replayAnswer = await target.handleRemoteQuery(sequentialDeliveries[0].payload);
    t.equal(replayAnswer.success, true,
      'genuine retry of source 1 batch 0 settles via _partition_statement_outcomes');
    t.equal(outcomeRows(dbPath).length, 12,
      'settled replay does not append a duplicate committed outcome row');
  }, {
    tableId: 'tbl-users',
    tableName: 'users',
    schema: usersSchema,
  });
});

test('2-source MERGE_BACKFILLING custody owner: resumes CATCHUP_READY source in MERGE_CATCHUP, aborts SNAPSHOT_STARTED on resume and RPC, and defers without owner',
  async (t) => {
    const usersSchema = Object.freeze({
      tableName: 'users',
      columns: [
        {name: 'id', type: 'TEXT', primaryKey: true},
        {name: 'v', type: 'INTEGER'},
      ],
    });
    const sourceId = 'merge-s1';
    const peerId = 'merge-s2';
    const sourceKey = buildMergeSourceParticipantKey(sourceId);
    const peerKey = buildMergeSourceParticipantKey(peerId);

    await withPartition(sourceId, async ({open}) => {
      const source = await open();
      const custody = {
        workflowId: 'wf-merge-two-source-1',
        workflowAttempt: 1,
        workflowFenceToken: 1,
        targetPartitionVersion: 2,
        family: WORKFLOW_FAMILY.MERGE,
      };
      const {pinIndex} = await certifyMirrorFixtureSource(source, custody, WORKFLOW_FAMILY.MERGE);
      const applied = await source.executeQuery('INSERT INTO users (id, v) VALUES (?, ?)', ['a', 1],
        {entryId: 'merge-resumed-watermark'});
      t.ok(applied.success, 'the source committed a delta after its snapshot');
      const replayWatermark = resolveSnapshotBarrierIndex(source);
      t.ok(replayWatermark > pinIndex, 'replay cursor differs from the original capture watermark');

      const emittedAcks = [];
      const launchedPhases = [];
      source.emitMergeSourceAck = async (meta, status) => {
        emittedAcks.push({workflowId: meta.workflowId, status});
        return {result: 'accepted'};
      };
      source.runMergeReplicationWorkflow = async () => {
        launchedPhases.push({
          phase: source.mergeReplication?.phase,
          watermark: source.mergeReplication?.replayWatermarkIndex,
        });
      };

      const baseMeta = {
        workflowId: custody.workflowId,
        workflowAttempt: custody.workflowAttempt,
        workflowFenceToken: custody.workflowFenceToken,
        sourcePartitionIds: [sourceId, peerId],
        targetPartitionIds: [FIXTURE_TARGET_PARTITION_ID],
        targetPartitionVersion: 2,
        primaryKeyColumn: 'id',
        mirrorCustodyGrants: [{
          partitionId: sourceId,
          fence: custody.workflowFenceToken,
          release: false,
        }],
      };
      const makeMergeRow = (participants) => ({
        table_id: 'tbl-users',
        table_name: 'users',
        active_partition_version: 1,
        pending_partition_version: 2,
        partition_transition_state: PARTITION_TRANSITION_STATE.MERGE_BACKFILLING,
        partition_transition_metadata: JSON.stringify({
          ...baseMeta,
          participants,
        }),
      });

      // Row where merge-s1 already acked CATCHUP_READY (checkpoint stored ONLY under
      // participants['source-partition:merge-s1'].checkpoint; no top-level sourceCheckpoint)
      // while workflow remains in MERGE_BACKFILLING waiting for merge-s2.
      const s1CatchupReadyRow = makeMergeRow({
        [sourceKey]: {
          status: MERGE_ACK_STATUS.CATCHUP_READY,
          fenceToken: custody.workflowFenceToken,
          checkpoint: sourceReadyCheckpoint(source, custody, WORKFLOW_FAMILY.MERGE, pinIndex,
            replayWatermark),
        },
        [peerKey]: {
          status: MERGE_ACK_STATUS.SNAPSHOT_STARTED,
          fenceToken: custody.workflowFenceToken,
        },
      });
      const s1StartedRow = makeMergeRow({
        [sourceKey]: {
          status: MERGE_ACK_STATUS.SNAPSHOT_STARTED,
          fenceToken: custody.workflowFenceToken,
        },
        [peerKey]: {
          status: MERGE_ACK_STATUS.SNAPSHOT_STARTED,
          fenceToken: custody.workflowFenceToken,
        },
      });

      // 1. Missing owner defers fail-closed (never launches dirty backfill).
      source.systemTableCache.applySystemTableChange(TABLES.TABLES, 'INSERT', s1StartedRow);
      source.sqlQueryEngine = null;
      t.equal(await source.startOrResumeMergeReplicationFromDurable(), false,
        'missing managedMergeWorkflow defers fail-closed');
      t.same(launchedPhases, [], 'missing owner launches no merge backfill');
      t.same(emittedAcks, [], 'missing owner emits no false ack');

      // Wire authoritative workflow owner.
      let authoritativeRow = s1CatchupReadyRow;
      source.sqlQueryEngine = {
        managedMergeWorkflow: {
          async readAuthoritativeWorkflowRecord() {
            return authoritativeRow;
          },
          async reserveSourceMirrorCustody() {
            return true;
          },
          async confirmMergeReplicationStart() {
            return true;
          },
        },
      };

      // 2. 2-source MERGE_BACKFILLING where merge-s1 already acked CATCHUP_READY:
      //    durable resume upgrades merge-s1 to MERGE_CATCHUP past the applied PIN.
      source.systemTableCache.applySystemTableChange(TABLES.TABLES, 'UPDATE', s1CatchupReadyRow);
      t.equal(await source.startOrResumeMergeReplicationFromDurable(), true,
        'merge-s1 already CATCHUP_READY during MERGE_BACKFILLING resumes cleanly');
      t.same(launchedPhases, [
        {phase: PARTITION_TRANSITION_STATE.MERGE_CATCHUP, watermark: replayWatermark},
      ],
      'merge-s1 resumes in MERGE_CATCHUP from its participant checkpoint watermark');
      t.equal(
        emittedAcks.some((ack) => ack.status === MERGE_ACK_STATUS.BACKFILL_FAILED),
        false,
        'merge-s1 CATCHUP_READY resume emits no BACKFILL_FAILED',
      );
      await source.mergeReplicationRun;
      source.mergeReplication = null;

      // 2b. Inbound handleStartMergeReplication RPC also upgrades merge-s1 to MERGE_CATCHUP!
      launchedPhases.length = 0;
      emittedAcks.length = 0;
      const catchupRpc = await source.handleStartMergeReplication({
        tableId: 'tbl-users',
        tableName: 'users',
        transitionMetadata: baseMeta,
      });
      t.equal(catchupRpc.success, true,
        'inbound handleStartMergeReplication upgrades CATCHUP_READY source to MERGE_CATCHUP');
      t.same(launchedPhases, [
        {phase: PARTITION_TRANSITION_STATE.MERGE_CATCHUP, watermark: replayWatermark},
      ],
      'inbound RPC resumes MERGE_CATCHUP at the certified watermark');
      await source.mergeReplicationRun;
      source.mergeReplication = null;

      // 3. Authoritative MERGE_BACKFILLING + SNAPSHOT_STARTED (same fence):
      //    BOTH durable resume AND inbound handleStartMergeReplication RPC refuse & emit BACKFILL_FAILED!
      launchedPhases.length = 0;
      emittedAcks.length = 0;
      authoritativeRow = s1StartedRow;
      source.systemTableCache.applySystemTableChange(TABLES.TABLES, 'UPDATE', s1StartedRow);
      t.equal(await source.startOrResumeMergeReplicationFromDurable(), false,
        'mid-MERGE_BACKFILLING resume aborts dirty re-backfill');
      t.same(launchedPhases, [], 'mid-MERGE_BACKFILLING resume launches no backfill');
      t.same(emittedAcks, [{
        workflowId: custody.workflowId,
        status: MERGE_ACK_STATUS.BACKFILL_FAILED,
      }], 'mid-MERGE_BACKFILLING resume emits BACKFILL_FAILED');

      emittedAcks.length = 0;
      const startedRpc = await source.handleStartMergeReplication({
        tableId: 'tbl-users',
        tableName: 'users',
        transitionMetadata: baseMeta,
      });
      t.equal(startedRpc.success, false,
        'inbound handleStartMergeReplication RPC refuses same-fence dirty re-backfill');
      t.same(launchedPhases, [], 'inbound merge RPC never launches dirty backfill');
      t.same(emittedAcks, [{
        workflowId: custody.workflowId,
        status: MERGE_ACK_STATUS.BACKFILL_FAILED,
      }], 'inbound merge RPC emits BACKFILL_FAILED');
    }, {
      tableId: 'tbl-users',
      tableName: 'users',
      schema: usersSchema,
    });
  });
