/**
 * Deterministic witnesses for Quest `call-shard-read-view-reader-pool` (W3):
 *
 *   1. Same-incarnation reader handle reuse, `sqliteConnectionState`
 *      prepared-statement caching (zero extra `.prepare()` calls on reuse),
 *      fresh WAL snapshot pinning across concurrent writes and DDL changes,
 *      and `onSnapshotStage` protocol parity.
 *   2. Idle pooled reader `wal_checkpoint(TRUNCATE)` non-blocking hygiene
 *      (`busy === 0`, `-wal === 0` bytes) vs active `QUERY_READ_VIEW` blocking
 *      (`busy === 1`), plus fail-closed `inTransaction` custody protection.
 *   3. Synchronous closure on `inspectDbPathCustody` /
 *      `removeReplicaStorageArtifacts` / `requestSnapshotInstall` /
 *      `endStorageIncarnationCustody` (including fail-closed close errors) and
 *      strict `incarnationKey` isolation across same-path reopens, bumped
 *      `checkpointGeneration`, and real `PartitionService` shutdown/reopen.
 *   4. Bounded `maxIdleReaders` LRU eviction, `idleReaderTtlMs` virtual and
 *      real unref'd timer expiry, `manager.shutdown()` full drain,
 *      `CLOSE_MODE_INVALIDATE` hard close, `customCloseReader` bypass,
 *      `ROLLBACK` failure fallthrough to hard close + `recordCloseFailure`,
 *      and `maxIdleReaders: 0`.
 *   5. Zero single-page `setInterval` reaper churn (reaper armed only when a
 *      view stays retained across turns) and deduplicated `-wal` `statSync`
 *      syscalls with 100% live `stats()` WAL byte accuracy.
 *   6. Cross-manager `CUSTODY_REGISTRY` key isolation (same incarnation and
 *      distinct `dbPath`s with `storageIncarnationId === null`), synchronous
 *      file-backed `acquireReadView` admission without microtask TOCTOU (plus
 *      mid-open `onSnapshotStage` WAL growth rejection), ticking-clock
 *      `readPage` single-timestamp exclusion, and pool/custody hardening.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';
import Database from 'better-sqlite3';

import {
  removeReplicaStorageArtifacts,
} from '../../src/node/replica-storage-artifacts.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {requestSnapshotInstall} from '../../src/raft/snapshot-install.js';
import {
  PAGED_EXECUTION_ERROR_CODE,
  createShardReadViewManager,
  executeLocalShardPageRead,
} from '../../src/service/call-shard-paged-execution.js';
import {
  CUSTODY_ERROR_CODE,
  POLICY_DOMAIN,
  endStorageIncarnationCustody,
  hasBlockingWalTruncateReaders,
  inspectDbPathCustody,
  registerRetainedReaderCustody,
  resolveStorageIncarnation,
  unregisterRetainedReaderCustody,
} from '../../src/storage/retained-read-view-custody.js';
import {
  createControllablePartitionService,
  createLoopbackTransport,
} from '../partition/partition-service-test-support.js';
import {
  createSealedSourceGeneration,
  defaultFollowerReplicaId,
  seedEstablishedFollowerReceiver,
} from '../raft/snapshot-catchup-fixture.js';

const QUEST_ID = 'call-shard-read-view-reader-pool';
const NODE_ID = 'node-w3-pool-1';
const PARTITION_ID = 'w3_pool_p0';
const TABLE_NAME = 'pool_events';
const REPLICA_ID = 'w3_pool_p0_r1';
const SELECTOR_SQL = 'SELECT id, payload FROM pool_events ORDER BY id ASC';
const KEY_COLUMNS = Object.freeze(['id']);
const CREATE_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS pool_events (' +
  'id INTEGER PRIMARY KEY, ' +
  'payload TEXT NOT NULL)';
const INSERT_EVENT_SQL =
  'INSERT INTO pool_events (id, payload) VALUES (?, ?)';
const INSERT_LOG_SQL =
  'INSERT OR REPLACE INTO _raft_rs_log ' +
  '(group_id, log_index, term, entry_type, data) VALUES (?, ?, ?, 0, NULL)';
const ALTER_ADD_TAG_SQL =
  'ALTER TABLE pool_events ADD COLUMN tag TEXT DEFAULT \'v2\'';
const WAL_PRAGMA = 'journal_mode = WAL';
const WAL_TRUNCATE_PRAGMA = 'wal_checkpoint(TRUNCATE)';
const BUSY_TIMEOUT_ZERO_PRAGMA = 'busy_timeout = 0';
const WAL_SUFFIX = '-wal';
const STAGE_AFTER_OPEN = 'after_open';
const STAGE_AFTER_PIN = 'after_pin';
const STAGE_AFTER_WATERMARK = 'after_watermark';
const ROLLBACK_SQL = 'ROLLBACK';

const DEADLINE_WINDOW_MS = 30000;
const PAGE_BYTE_BOUND = 4194304;
const PAGE_ROW_BOUND_SMALL = 2;
const PAGE_ROW_BOUND_LARGE = 64;
const INITIAL_ROW_COUNT = 6;
const BULK_WRITE_COUNT = 48;
const BULK_PAYLOAD_BYTES = 2048;
const VIRTUAL_NOW_START_MS = 5000000;
const VIRTUAL_TTL_MS = 500;
const REAL_TTL_MS = 40;
const REAL_TTL_WAIT_MS = 160;
const REAP_INTERVAL_FAST_MS = 25;
const SINGLE_PAGE_LOOP_COUNT = 5;
const TEST_CONF_STATE = Object.freeze({
  autoLeave: false,
  learners: Object.freeze([]),
  learnersNext: Object.freeze([]),
  voters: Object.freeze([REPLICA_ID]),
  votersOutgoing: Object.freeze([]),
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readActualWalBytes(dbPath) {
  const walPath = `${dbPath}${WAL_SUFFIX}`;
  const stat = fs.statSync(walPath, {throwIfNoEntry: false});
  return stat ? stat.size : 0;
}

function seedWalPartitionDb(dbPath, rowCount = INITIAL_ROW_COUNT) {
  const db = new Database(dbPath);
  db.pragma(WAL_PRAGMA);
  db.exec(CREATE_TABLE_SQL);
  const insertStmt = db.prepare(INSERT_EVENT_SQL);
  const insertBatch = db.transaction((count) => {
    for (let idx = 1; idx <= count; idx += 1) {
      insertStmt.run(idx, `row-${idx}`);
    }
  });
  insertBatch(rowCount);
  return db;
}

function writeAppliedEntry(db, partitionId, index, term, payload) {
  const store = new RaftRsDurableStore(db);
  store.transaction(() => {
    db.prepare(INSERT_EVENT_SQL).run(index, payload);
    db.prepare(INSERT_LOG_SQL).run(partitionId, BigInt(index), BigInt(term));
    store.putAppliedState(partitionId, String(index), TEST_CONF_STATE);
    store.putHardState(partitionId, {
      commit: String(index),
      term: String(term),
      vote: '1',
    });
  });
}

function createTestPartitionService(dbPath) {
  return createControllablePartitionService({
    dbPath,
    nodeId: NODE_ID,
    partitionId: PARTITION_ID,
    replicaId: REPLICA_ID,
    replicaIds: [REPLICA_ID],
    schema: {
      columns: [
        {name: 'id', primaryKey: true, type: 'INTEGER'},
        {name: 'payload', type: 'TEXT'},
      ],
    },
    systemTableCache: {
      filter: () => [],
      get: () => null,
      getAll: () => [],
    },
    tableId: TABLE_NAME,
    tableName: TABLE_NAME,
    transport: createLoopbackTransport(),
  });
}

function makeInvocation(id, deadlineMs = Date.now() + DEADLINE_WINDOW_MS) {
  return {
    callCell: {batchByteBound: PAGE_BYTE_BOUND, batchRowBound: PAGE_ROW_BOUND_LARGE},
    deadlineMs,
    id,
  };
}

function makeRoute(bindingVersionId = 'bv-w3-pool') {
  return {
    bindingVersionId,
    pageKey: KEY_COLUMNS,
    statement: SELECTOR_SQL,
  };
}

function makePagePayload({
  pageCursor = null,
  pageIndex = 0,
  pageRowBound = PAGE_ROW_BOUND_LARGE,
  readViewId = null,
  releaseOnFinalPage = true,
} = {}) {
  return {
    pageRequest: {
      attemptId: 'attempt-1',
      ...(pageCursor ? {pageCursor} : {}),
      pageIndex,
      pageKey: KEY_COLUMNS,
      pageRowBound,
      ...(readViewId ? {readViewId} : {}),
      releaseOnFinalPage,
    },
    partitionFence: {partitionVersion: 1},
    partitionId: PARTITION_ID,
  };
}

function makePartitionService(dbPath, mainDb, incarnationId, checkpointGeneration = 1) {
  const store = {
    checkpointGeneration,
    db: mainDb,
    dbPath,
    storageIncarnationId: incarnationId,
  };
  return {
    checkpointGeneration,
    db: mainDb,
    dbPath,
    initialized: true,
    partitionId: PARTITION_ID,
    storageIncarnationId: incarnationId,
    store,
  };
}

function runLocalPage(mgr, svc, id, route, payloadOpts = {}) {
  return executeLocalShardPageRead({
    boundParameters: [], handler: {nodeId: NODE_ID, readViewManager: mgr},
    invocation: makeInvocation(id), partitionService: svc,
    payload: makePagePayload(payloadOpts), route,
  });
}

function acquireTestView(mgr, svc, id, deadlineMs = Date.now() + DEADLINE_WINDOW_MS) {
  return mgr.acquireReadView({
    attemptId: `a-${id}`, boundParameters: [], deadlineMs,
    invocationId: id, keyColumns: KEY_COLUMNS, partitionId: PARTITION_ID,
    partitionService: svc, partitionVersion: 1, statement: SELECTOR_SQL,
  });
}

function readTestPage(mgr, svc, readViewId, opts = {}) {
  return mgr.readPage({
    boundParameters: [], deadlineMs: opts.deadlineMs ?? Date.now() + DEADLINE_WINDOW_MS,
    keyColumns: KEY_COLUMNS, pageByteBound: PAGE_BYTE_BOUND, pageIndex: 0,
    pageRowBound: opts.pageRowBound ?? PAGE_ROW_BOUND_SMALL, partitionService: svc,
    partitionVersion: opts.partitionVersion ?? 1, readViewId, statement: SELECTOR_SQL,
  });
}

describe(`Call-shard read-view reader pool (${QUEST_ID})`, () => {
  let tempDir;

  before(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'lagrange-w3-pool-'));
  });

  after(async () => {
    if (tempDir) {
      await fsp.rm(tempDir, {force: true, recursive: true});
    }
  });

  it('same-incarnation-reuse-statement-cache-and-snapshot-isolation: reuses open handle and compiled statements while pinning fresh WAL snapshots', async () => {
    const dbPath = path.join(tempDir, 'reuse-isolation.sqlite');
    const mainDb = seedWalPartitionDb(dbPath, 0);
    writeAppliedEntry(mainDb, PARTITION_ID, 1, 1, 'entry-1');
    writeAppliedEntry(mainDb, PARTITION_ID, 2, 1, 'entry-2');
    writeAppliedEntry(mainDb, PARTITION_ID, 3, 1, 'entry-3');

    const observedStages = [];
    const openedReaders = [];
    let injectConcurrentCommitsOnRead = false;
    const manager = createShardReadViewManager({
      onSnapshotStage: (stage, ctx) => {
        observedStages.push(stage);
        if (stage === STAGE_AFTER_OPEN) {
          openedReaders.push(ctx.readerDb);
          if (injectConcurrentCommitsOnRead) {
            writeAppliedEntry(mainDb, PARTITION_ID, 5, 3, 'entry-after-open');
          }
        }
        if (stage === STAGE_AFTER_PIN && injectConcurrentCommitsOnRead) {
          writeAppliedEntry(mainDb, PARTITION_ID, 6, 3, 'entry-after-pin');
        }
      },
    });
    const handler = {nodeId: NODE_ID, readViewManager: manager};
    const service = makePartitionService(dbPath, mainDb, 'inc-reuse-1');
    const route = makeRoute();

    try {
      // Read 1: cold open (miss), compiles statements once, returns handle to pool.
      const res1 = await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-reuse-1'),
        partitionService: service,
        payload: makePagePayload(),
        route,
      });
      assert.deepEqual(res1.rows.map((r) => r.id), [1, 2, 3]);
      assert.equal(res1.pageMeta.snapshotAppliedIndex, '3');
      assert.equal(res1.pageMeta.snapshotTerm, '1');
      assert.deepEqual(observedStages, [
        STAGE_AFTER_OPEN,
        STAGE_AFTER_PIN,
        STAGE_AFTER_WATERMARK,
      ]);
      const pooledHandle = openedReaders[0];
      assert.equal(pooledHandle.open, true);
      assert.equal(pooledHandle.inTransaction, false);
      assert.equal(manager.stats().readerPool.idleCount, 1);
      assert.equal(manager.stats().readerPool.openCount, 1);
      assert.equal(manager.stats().readerPool.hitCount, 0);

      // Spy on prepare() on the pooled handle to prove cached statements are reused.
      let prepareCallsOnReuse = 0;
      const origPrepare = pooledHandle.prepare.bind(pooledHandle);
      pooledHandle.prepare = (...args) => {
        prepareCallsOnReuse += 1;
        return origPrepare(...args);
      };

      // Commit row 4 between reads: Read 2 must reuse handle AND see row 4!
      writeAppliedEntry(mainDb, PARTITION_ID, 4, 2, 'entry-4');
      observedStages.length = 0;
      const res2 = await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-reuse-2'),
        partitionService: service,
        payload: makePagePayload(),
        route,
      });
      assert.strictEqual(openedReaders[1], pooledHandle, 'Read 2 must reuse same readerDb');
      assert.deepEqual(res2.rows.map((r) => r.id), [1, 2, 3, 4]);
      assert.equal(res2.pageMeta.snapshotAppliedIndex, '4');
      assert.equal(res2.pageMeta.snapshotTerm, '2');
      assert.equal(
        prepareCallsOnReuse,
        0,
        'Read 2 must compile zero new statements on reused readerDb',
      );
      assert.deepEqual(observedStages, [
        STAGE_AFTER_OPEN,
        STAGE_AFTER_PIN,
        STAGE_AFTER_WATERMARK,
      ]);
      assert.equal(manager.stats().readerPool.hitCount, 1);
      assert.equal(manager.stats().readerPool.openCount, 1);

      // Read 3: verify after_open write is visible while after_pin write is isolated!
      injectConcurrentCommitsOnRead = true;
      const res3 = await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-reuse-3'),
        partitionService: service,
        payload: makePagePayload(),
        route,
      });
      injectConcurrentCommitsOnRead = false;
      assert.strictEqual(openedReaders[2], pooledHandle, 'Read 3 must reuse same readerDb');
      assert.deepEqual(
        res3.rows.map((r) => r.id),
        [1, 2, 3, 4, 5],
        'reused readerDb must see after_open commit (5) and isolate after_pin commit (6)',
      );
      assert.equal(res3.pageMeta.snapshotAppliedIndex, '5');
      assert.equal(res3.pageMeta.snapshotTerm, '3');
      assert.equal(prepareCallsOnReuse, 0);

      // Read 4: schema DDL change between pooled reads advances schemaVersion cleanly.
      mainDb.exec(ALTER_ADD_TAG_SQL);
      const res4 = await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-reuse-4'),
        partitionService: service,
        payload: makePagePayload(),
        route,
      });
      assert.strictEqual(openedReaders[3], pooledHandle);
      assert.deepEqual(res4.rows.map((r) => r.id), [1, 2, 3, 4, 5, 6]);
      assert.ok(
        res4.pageMeta.schemaVersion > res3.pageMeta.schemaVersion,
        'reused readerDb must observe bumped schemaVersion after DDL',
      );
      assert.equal(prepareCallsOnReuse, 0);

      // Concurrent views on same incarnation pool up to N handles and reuse all of them.
      const v1 = await acquireTestView(manager, service, 'inv-conc-1');
      const v2 = await acquireTestView(manager, service, 'inv-conc-2');
      assert.strictEqual(v1.readerDb, pooledHandle);
      assert.notStrictEqual(v2.readerDb, pooledHandle);
      assert.equal(manager.stats().readerPool.openCount, 2);
      manager.releaseReadView(v1.readViewId);
      manager.releaseReadView(v2.readViewId);
      assert.equal(manager.stats().readerPool.idleCount, 2);

      const v3 = await acquireTestView(manager, service, 'inv-conc-3');
      const v4 = await acquireTestView(manager, service, 'inv-conc-4');
      assert.equal(manager.stats().readerPool.openCount, 2, 'concurrent reuse opens zero new handles');
      manager.releaseReadView(v3.readViewId);
      manager.releaseReadView(v4.readViewId);
    } finally {
      manager.shutdown();
      if (mainDb.open) mainDb.close();
    }
  });

  it('wal-checkpoint-truncate-idle-pooled-vs-active-view: idle pooled reader allows WAL TRUNCATE to 0 bytes while active QUERY_READ_VIEW blocks it', async () => {
    const dbPath = path.join(tempDir, 'wal-truncate.sqlite');
    const mainDb = seedWalPartitionDb(dbPath, INITIAL_ROW_COUNT);
    const bulkPayload = 'W'.repeat(BULK_PAYLOAD_BYTES);
    const insertMany = mainDb.transaction((startId) => {
      const stmt = mainDb.prepare(INSERT_EVENT_SQL);
      for (let idx = 0; idx < BULK_WRITE_COUNT; idx += 1) {
        stmt.run(startId + idx, bulkPayload);
      }
    });
    insertMany(100);
    assert.ok(readActualWalBytes(dbPath) > 0, 'setup: -wal must be non-empty');

    const observedHandles = [];
    const manager = createShardReadViewManager({
      onSnapshotStage: (stage, ctx) => {
        if (stage === STAGE_AFTER_OPEN) observedHandles.push(ctx.readerDb);
      },
    });
    const handler = {nodeId: NODE_ID, readViewManager: manager};
    const service = makePartitionService(dbPath, mainDb, 'inc-truncate-1');
    const route = makeRoute('bv-truncate');

    try {
      // Single-page read populates the idle reader pool.
      await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-trunc-1'),
        partitionService: service,
        payload: makePagePayload({pageRowBound: 128}),
        route,
      });
      const idleHandle = observedHandles[0];
      assert.equal(idleHandle.open, true);
      assert.equal(idleHandle.inTransaction, false);
      assert.equal(manager.stats().readerPool.idleCount, 1);

      // Verify idle handle is registered in custody registry and does NOT block TRUNCATE.
      const preservedCustody = inspectDbPathCustody(
        dbPath, {preserveIdleTermReaders: true});
      assert.equal(preservedCustody.activeViewIds.length, 1);
      assert.equal(hasBlockingWalTruncateReaders(dbPath), false);

      const ckptIdle = mainDb.pragma(WAL_TRUNCATE_PRAGMA);
      assert.equal(ckptIdle[0].busy, 0, 'idle pooled reader must not block WAL TRUNCATE');
      assert.equal(
        readActualWalBytes(dbPath),
        0,
        'wal_checkpoint(TRUNCATE) must truncate -wal to 0 bytes with idle pooled reader',
      );
      assert.equal(idleHandle.open, true, 'idle pooled handle remains open after TRUNCATE');

      // Reusing the same pooled handle after TRUNCATE sees newly committed writes.
      mainDb.prepare(INSERT_EVENT_SQL).run(500, 'post-truncate-row');
      const postTruncate = await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-trunc-2'),
        partitionService: service,
        payload: makePagePayload({pageRowBound: 128}),
        route,
      });
      assert.strictEqual(observedHandles[1], idleHandle);
      assert.equal(
        postTruncate.rows.some((row) => row.id === 500),
        true,
        'pooled reader reused after WAL TRUNCATE must see new writes',
      );

      // Now retain an active pinned QUERY_READ_VIEW: TRUNCATE must be blocked.
      const activePage0 = await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-trunc-active'),
        partitionService: service,
        payload: makePagePayload({pageRowBound: PAGE_ROW_BOUND_SMALL}),
        route,
      });
      assert.equal(activePage0.pageMeta.hasMore, true);
      assert.equal(hasBlockingWalTruncateReaders(dbPath), true);

      insertMany(600);
      assert.ok(readActualWalBytes(dbPath) > 0);
      mainDb.pragma(BUSY_TIMEOUT_ZERO_PRAGMA);
      const ckptActive = mainDb.pragma(WAL_TRUNCATE_PRAGMA);
      assert.equal(ckptActive[0].busy, 1, 'active QUERY_READ_VIEW must block WAL TRUNCATE');
      assert.ok(readActualWalBytes(dbPath) > 0);

      // Release active view -> handle returns to pool -> TRUNCATE reaches 0 bytes again.
      assert.equal(manager.releaseReadView(activePage0.pageMeta.readViewId), true);
      assert.equal(hasBlockingWalTruncateReaders(dbPath), false);
      const ckptAfterRelease = mainDb.pragma(WAL_TRUNCATE_PRAGMA);
      assert.equal(ckptAfterRelease[0].busy, 0);
      assert.equal(readActualWalBytes(dbPath), 0);

      // Fail-closed guard: an IDLE_POOLED_QUERY_READER whose readerDb is inTransaction blocks TRUNCATE.
      const txReader = new Database(dbPath, {readonly: true});
      const txViewId = 'test-idle-in-tx-guard';
      try {
        txReader.exec('BEGIN DEFERRED');
        registerRetainedReaderCustody({
          closeHandler: () => {
            if (txReader.open) {
              if (txReader.inTransaction) txReader.exec(ROLLBACK_SQL);
              txReader.close();
            }
            unregisterRetainedReaderCustody(txViewId);
            return true;
          },
          incarnation: resolveStorageIncarnation(service),
          policyDomain: POLICY_DOMAIN.IDLE_POOLED_QUERY_READER,
          readerDb: txReader,
          viewId: txViewId,
        });
        assert.equal(
          hasBlockingWalTruncateReaders(dbPath),
          true,
          'idle pooled reader with inTransaction=true must fail closed and block TRUNCATE',
        );
      } finally {
        unregisterRetainedReaderCustody(txViewId);
        if (txReader.open) {
          if (txReader.inTransaction) txReader.exec(ROLLBACK_SQL);
          txReader.close();
        }
      }
    } finally {
      manager.shutdown();
      if (mainDb.open) mainDb.close();
    }
  });

  it('custody-retirement-unlink-snapshot-install-and-same-path-reopen-isolation: closes idle pooled handles on unlink/install/retirement and isolates incarnations', async () => {
    // (a) removeReplicaStorageArtifacts / inspectDbPathCustody closes idle pooled reader.
    const dbPathRemove = path.join(tempDir, 'remove-idle.sqlite');
    const mainDbRemove = seedWalPartitionDb(dbPathRemove, INITIAL_ROW_COUNT);
    const handlesRemove = [];
    const mgrRemove = createShardReadViewManager({
      onSnapshotStage: (stage, ctx) => {
        if (stage === STAGE_AFTER_OPEN) handlesRemove.push(ctx.readerDb);
      },
    });
    const svcRemove = makePartitionService(dbPathRemove, mainDbRemove, 'inc-rm-1');
    try {
      await executeLocalShardPageRead({
        boundParameters: [],
        handler: {nodeId: NODE_ID, readViewManager: mgrRemove},
        invocation: makeInvocation('inv-rm-1'),
        partitionService: svcRemove,
        payload: makePagePayload(),
        route: makeRoute('bv-rm'),
      });
      assert.equal(handlesRemove[0].open, true);
      assert.equal(mgrRemove.stats().readerPool.idleCount, 1);
      mainDbRemove.close();

      const removal = await removeReplicaStorageArtifacts(fs, dbPathRemove);
      assert.equal(removal.allAbsent, true);
      assert.equal(removal.blockedByRetainedReader, undefined);
      assert.equal(handlesRemove[0].open, false, 'inspectDbPath must close idle pooled reader');
      assert.equal(mgrRemove.stats().readerPool.idleCount, 0);
    } finally {
      mgrRemove.shutdown();
      if (mainDbRemove.open) mainDbRemove.close();
    }

    // (b) requestSnapshotInstall synchronously closes idle pooled readers and installs cleanly.
    const dbPathSnap = path.join(tempDir, 'snap-idle.sqlite');
    const followerReplica = defaultFollowerReplicaId(PARTITION_ID);
    const mainDbSnap = seedWalPartitionDb(dbPathSnap, INITIAL_ROW_COUNT);
    seedEstablishedFollowerReceiver({
      partitionId: PARTITION_ID,
      replicaDbPath: dbPathSnap,
      replicaId: followerReplica,
      term: 1,
      vote: 0,
    });
    mainDbSnap.pragma(WAL_TRUNCATE_PRAGMA);
    const handlesSnap = [];
    const mgrSnap = createShardReadViewManager({
      onSnapshotStage: (stage, ctx) => {
        if (stage === STAGE_AFTER_OPEN) handlesSnap.push(ctx.readerDb);
      },
    });
    const svcSnap = makePartitionService(dbPathSnap, mainDbSnap, 'inc-snap-1');
    try {
      await executeLocalShardPageRead({
        boundParameters: [],
        handler: {nodeId: NODE_ID, readViewManager: mgrSnap},
        invocation: makeInvocation('inv-snap-1'),
        partitionService: svcSnap,
        payload: makePagePayload(),
        route: makeRoute('bv-snap'),
      });
      assert.equal(handlesSnap[0].open, true);
      mainDbSnap.close();

      const checkpointsRoot = path.join(tempDir, 'checkpoints-w3');
      const cpWorkDir = path.join(tempDir, 'cp-work-w3');
      fs.mkdirSync(cpWorkDir, {recursive: true});
      const cpIdentity = {
        clusterId: 'cluster-w3',
        entity: {id: TABLE_NAME, kind: 'partition'},
        membershipEpoch: 1,
        raftGroupId: PARTITION_ID,
      };
      const {created: cp} = await createSealedSourceGeneration({
        checkpointsRoot,
        entryCount: 1,
        followerReplicaId: followerReplica,
        identity: cpIdentity,
        partitionId: PARTITION_ID,
        stateTable: TABLE_NAME,
        term: 1,
        workDir: cpWorkDir,
      });
      assert.equal(cp.outcome, 'created');
      const installOutcome = await requestSnapshotInstall({
        checkpointsRoot,
        expectedIdentity: cpIdentity,
        expectedReplicaIdentity: followerReplica,
        generationIndex: cp.descriptor.lastIncludedIndex,
        replicaDbPath: dbPathSnap,
      });
      assert.equal(installOutcome.outcome, 'installed');
      assert.equal(
        handlesSnap[0].open,
        false,
        'snapshot install must close idle pooled reader before replacing dbPath',
      );
      assert.equal(mgrSnap.stats().readerPool.idleCount, 0);
    } finally {
      mgrSnap.shutdown();
      if (mainDbSnap.open) mainDbSnap.close();
    }

    // (c) endStorageIncarnationCustody closes idle pooled reader and fails closed on close error.
    const dbPathRetire = path.join(tempDir, 'retire-idle.sqlite');
    const mainDbRetire = seedWalPartitionDb(dbPathRetire, INITIAL_ROW_COUNT);
    const handlesRetire = [];
    const mgrRetire = createShardReadViewManager({
      onSnapshotStage: (stage, ctx) => {
        if (stage === STAGE_AFTER_OPEN) handlesRetire.push(ctx.readerDb);
      },
      reapIntervalMs: REAP_INTERVAL_FAST_MS,
    });
    const svcRetire1 = makePartitionService(dbPathRetire, mainDbRetire, 'inc-retire-1');
    const svcRetire2 = makePartitionService(dbPathRetire, mainDbRetire, 'inc-retire-2');
    try {
      await executeLocalShardPageRead({
        boundParameters: [],
        handler: {nodeId: NODE_ID, readViewManager: mgrRetire},
        invocation: makeInvocation('inv-retire-1'),
        partitionService: svcRetire1,
        payload: makePagePayload(),
        route: makeRoute('bv-retire'),
      });
      assert.equal(handlesRetire[0].open, true);
      const endOk = endStorageIncarnationCustody(svcRetire1, 'test_retire_ok');
      assert.equal(endOk.ok, true);
      assert.equal(endOk.closedViewIds.length, 1);
      assert.equal(handlesRetire[0].open, false);
      assert.equal(mgrRetire.stats().readerPool.idleCount, 0);

      // Fail-closed close error on idle pooled reader.
      await executeLocalShardPageRead({
        boundParameters: [],
        handler: {nodeId: NODE_ID, readViewManager: mgrRetire},
        invocation: makeInvocation('inv-retire-2'),
        partitionService: svcRetire2,
        payload: makePagePayload(),
        route: makeRoute('bv-retire'),
      });
      const failingHandle = handlesRetire[1];
      const realClose = failingHandle.close.bind(failingHandle);
      let failClose = true;
      failingHandle.close = () => {
        if (failClose) {
          throw new Error('injected_idle_pool_close_failure');
        }
        return realClose();
      };

      const endFailed = endStorageIncarnationCustody(svcRetire2, 'test_retire_fail');
      assert.equal(endFailed.ok, false);
      assert.equal(endFailed.outcome, CUSTODY_ERROR_CODE.CLOSE_FAILED);
      assert.equal(endFailed.unclosedViewIds.length, 1);
      assert.equal(failingHandle.open, true);
      assert.equal(hasBlockingWalTruncateReaders(dbPathRetire), true);
      assert.equal(inspectDbPathCustody(dbPathRetire).hasLiveOrUnclosedReaders, true);
      assert.equal(mgrRetire.stats().readerPool.unclosedCount, 1);
      assert.equal(mgrRetire.stats().reaperArmed, true);

      failClose = false;
      const reapOutcome = mgrRetire.reapExpiredViews();
      assert.equal(reapOutcome.failedIds.length, 0);
      assert.equal(failingHandle.open, false);
      assert.equal(mgrRetire.stats().readerPool.unclosedCount, 0);
      assert.equal(inspectDbPathCustody(dbPathRetire).hasLiveOrUnclosedReaders, false);
      assert.equal(hasBlockingWalTruncateReaders(dbPathRetire), false);
    } finally {
      mgrRetire.shutdown();
      if (mainDbRetire.open) mainDbRetire.close();
    }

    // (d) Same-path bumped checkpointGeneration, distinct incarnationId, and real PartitionService reopen NEVER reuse old handle.
    const dbPathInc = path.join(tempDir, 'same-path-inc.sqlite');
    const mainDbInc = seedWalPartitionDb(dbPathInc, INITIAL_ROW_COUNT);
    const handlesInc = [];
    const mgrInc = createShardReadViewManager({
      onSnapshotStage: (stage, ctx) => {
        if (stage === STAGE_AFTER_OPEN) handlesInc.push(ctx.readerDb);
      },
    });
    const svcV1 = makePartitionService(dbPathInc, mainDbInc, 'inc-same-1', 1);
    const svcV2 = makePartitionService(dbPathInc, mainDbInc, 'inc-same-1', 2);
    const svcV3 = makePartitionService(dbPathInc, mainDbInc, 'inc-same-2', 1);
    try {
      await runLocalPage(mgrInc, svcV1, 'inv-v1', makeRoute('bv-inc'));
      await runLocalPage(mgrInc, svcV2, 'inv-v2', makeRoute('bv-inc'));
      await runLocalPage(mgrInc, svcV3, 'inv-v3', makeRoute('bv-inc'));
      assert.notStrictEqual(handlesInc[1], handlesInc[0], 'bumped checkpointGeneration must not reuse handle');
      assert.notStrictEqual(handlesInc[2], handlesInc[0], 'new storageIncarnationId must not reuse handle');
      assert.notStrictEqual(handlesInc[2], handlesInc[1]);
      assert.equal(mgrInc.stats().readerPool.hitCount, 0);
      assert.equal(mgrInc.stats().readerPool.openCount, 3);
      assert.equal(mgrInc.stats().readerPool.idleCount, 3);

      // Real PartitionService shutdown + same-path reopen.
      const svcDbPath = path.join(tempDir, 'real-svc-reopen.sqlite');
      const ps1 = createTestPartitionService(svcDbPath);
      const ps2 = createTestPartitionService(svcDbPath);
      try {
        await ps1.initialize();
        ps1.db.prepare(INSERT_EVENT_SQL).run(1, 'ps-row-1');
        await runLocalPage(mgrInc, ps1, 'inv-ps1', makeRoute('bv-ps'));
        const ps1Handle = handlesInc[handlesInc.length - 1];
        assert.equal(ps1Handle.open, true);
        await ps1.shutdown();
        assert.equal(
          ps1Handle.open,
          false,
          'PartitionService.shutdown must synchronously close idle pooled reader',
        );

        await ps2.initialize();
        await runLocalPage(mgrInc, ps2, 'inv-ps2', makeRoute('bv-ps'));
        const ps2Handle = handlesInc[handlesInc.length - 1];
        assert.notStrictEqual(ps2Handle, ps1Handle);
        assert.equal(ps2Handle.open, true);
      } finally {
        await ps1.shutdown();
        await ps2.shutdown();
      }
    } finally {
      mgrInc.shutdown();
      if (mainDbInc.open) mainDbInc.close();
    }
  });

  it('pool-bounds-lru-ttl-shutdown-invalidate-custom-close-and-rollback-failure: enforces bounds, TTL, shutdown, invalidation, custom close, and rollback failure', async () => {
    const dbPath = path.join(tempDir, 'bounds-and-errors.sqlite');
    const mainDb = seedWalPartitionDb(dbPath, INITIAL_ROW_COUNT);
    const route = makeRoute('bv-bounds');

    try {
      // (a) maxIdleReaders LRU cap evicts oldest handles cleanly.
      const lruHandles = [];
      const lruMgr = createShardReadViewManager({
        maxIdleReaders: 2,
        onSnapshotStage: (stage, ctx) => {
          if (stage === STAGE_AFTER_OPEN) lruHandles.push(ctx.readerDb);
        },
      });
      const incA = makePartitionService(dbPath, mainDb, 'inc-lru-a');
      const incB = makePartitionService(dbPath, mainDb, 'inc-lru-b');
      const incC = makePartitionService(dbPath, mainDb, 'inc-lru-c');
      const incD = makePartitionService(dbPath, mainDb, 'inc-lru-d');
      try {
        for (const [idx, svc] of [incA, incB, incC, incD].entries()) {
          await runLocalPage(lruMgr, svc, `inv-lru-${idx}`, route);
        }
        assert.equal(lruHandles[0].open, false, 'oldest handle A must be LRU-evicted');
        assert.equal(lruHandles[1].open, false, 'second-oldest handle B must be LRU-evicted');
        assert.equal(lruHandles[2].open, true, 'newer handle C must stay pooled');
        assert.equal(lruHandles[3].open, true, 'newest handle D must stay pooled');
        assert.equal(lruMgr.stats().readerPool.idleCount, 2);
        assert.equal(lruMgr.stats().readerPool.evictionCount, 2);

        // C and D hit the pool; A misses and opens a fresh handle.
        await runLocalPage(lruMgr, incC, 'inv-lru-hit-c', route);
        assert.strictEqual(lruHandles[4], lruHandles[2]);
        await runLocalPage(lruMgr, incD, 'inv-lru-hit-d', route);
        assert.strictEqual(lruHandles[5], lruHandles[3]);
        assert.equal(lruMgr.stats().readerPool.hitCount, 2);

        // shutdown drains all remaining idle pooled handles and refuses new acquisitions.
        const shutRes = lruMgr.shutdown();
        assert.equal(shutRes.ok, true);
        assert.equal(shutRes.closedPooledReaderIds.length, 2);
        assert.equal(lruHandles[2].open, false);
        assert.equal(lruHandles[3].open, false);
        assert.equal(lruMgr.stats().readerPool.idleCount, 0);
        await assert.rejects(
          () => acquireTestView(lruMgr, incD, 'inv-after-shut'),
          (err) => err.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE,
        );
      } finally {
        lruMgr.shutdown();
      }

      // (b) Virtual-clock and real-timer idleReaderTtlMs expiration.
      let virtualNowMs = VIRTUAL_NOW_START_MS;
      const vttlHandles = [];
      const vttlMgr = createShardReadViewManager({
        idleReaderTtlMs: VIRTUAL_TTL_MS,
        nowProvider: () => virtualNowMs,
        onSnapshotStage: (stage, ctx) => {
          if (stage === STAGE_AFTER_OPEN) vttlHandles.push(ctx.readerDb);
        },
        reapIntervalMs: 0,
      });
      const vttlSvc = makePartitionService(dbPath, mainDb, 'inc-vttl');
      try {
        const v = await acquireTestView(
          vttlMgr, vttlSvc, 'inv-vttl', virtualNowMs + DEADLINE_WINDOW_MS);
        assert.equal(vttlMgr.releaseReadView(v.readViewId), true);
        assert.equal(vttlHandles[0].open, true);
        assert.equal(vttlMgr.stats().readerPool.idleCount, 1);

        virtualNowMs += VIRTUAL_TTL_MS;
        vttlMgr.reapExpiredViews(virtualNowMs);
        assert.equal(vttlHandles[0].open, false, 'expired idle reader must close on reap');
        assert.equal(vttlMgr.stats().readerPool.idleCount, 0);
        assert.equal(
          inspectDbPathCustody(dbPath, {preserveIdleTermReaders: true}).hasLiveOrUnclosedReaders,
          false,
        );
      } finally {
        vttlMgr.shutdown();
      }

      const rttlHandles = [];
      const rttlMgr = createShardReadViewManager({
        idleReaderTtlMs: REAL_TTL_MS,
        onSnapshotStage: (stage, ctx) => {
          if (stage === STAGE_AFTER_OPEN) rttlHandles.push(ctx.readerDb);
        },
        reapIntervalMs: 0,
      });
      const rttlSvc = makePartitionService(dbPath, mainDb, 'inc-rttl');
      try {
        await runLocalPage(rttlMgr, rttlSvc, 'inv-rttl', route);
        assert.equal(rttlHandles[0].open, true);
        await sleep(REAL_TTL_WAIT_MS);
        assert.equal(
          rttlHandles[0].open,
          false,
          'background unrefd TTL timer must close idle pooled reader automatically',
        );
        assert.equal(rttlMgr.stats().readerPool.idleCount, 0);
      } finally {
        rttlMgr.shutdown();
      }

      // (c) CLOSE_MODE_INVALIDATE (explicit, version mismatch, expiry) NEVER pools.
      let invNowMs = VIRTUAL_NOW_START_MS;
      const invHandles = [];
      const invMgr = createShardReadViewManager({
        maxIdleMs: 100,
        maxViewAgeMs: 200,
        nowProvider: () => invNowMs,
        onSnapshotStage: (stage, ctx) => {
          if (stage === STAGE_AFTER_OPEN) invHandles.push(ctx.readerDb);
        },
        reapIntervalMs: 0,
      });
      const invSvc = makePartitionService(dbPath, mainDb, 'inc-invalidate');
      try {
        const vExp = await acquireTestView(
          invMgr, invSvc, 'inv-inval-1', invNowMs + DEADLINE_WINDOW_MS);
        assert.equal(invMgr.invalidateReadView(vExp.readViewId, 'explicit_test'), true);
        assert.equal(invHandles[0].open, false);
        assert.equal(invMgr.stats().readerPool.idleCount, 0);

        const vVer = await acquireTestView(
          invMgr, invSvc, 'inv-inval-2', invNowMs + DEADLINE_WINDOW_MS);
        assert.throws(
          () => readTestPage(invMgr, invSvc, vVer.readViewId, {
            deadlineMs: invNowMs + DEADLINE_WINDOW_MS, partitionVersion: 2,
          }),
          (err) => err.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_LOST,
        );
        assert.equal(invHandles[1].open, false);
        assert.equal(invMgr.stats().readerPool.idleCount, 0);

        const vTimeout = await acquireTestView(
          invMgr, invSvc, 'inv-inval-3', invNowMs + DEADLINE_WINDOW_MS);
        invNowMs += 150;
        assert.throws(
          () => readTestPage(invMgr, invSvc, vTimeout.readViewId, {
            deadlineMs: invNowMs + DEADLINE_WINDOW_MS,
          }),
          (err) => err.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_EXPIRED,
        );
        assert.equal(invHandles[2].open, false, 'expired readPage must hard-close, never pool');
        assert.equal(invMgr.stats().readerPool.idleCount, 0);
      } finally {
        invMgr.shutdown();
      }

      // (d) customCloseReader !== null NEVER pools (100% error-injection fidelity).
      let customCloseCalls = 0;
      const customHandles = [];
      const customMgr = createShardReadViewManager({
        closeReader: (readerDb) => {
          customCloseCalls += 1;
          if (readerDb.open) {
            if (readerDb.inTransaction) readerDb.exec(ROLLBACK_SQL);
            readerDb.close();
          }
          return !readerDb.open;
        },
        onSnapshotStage: (stage, ctx) => {
          if (stage === STAGE_AFTER_OPEN) customHandles.push(ctx.readerDb);
        },
      });
      const customSvc = makePartitionService(dbPath, mainDb, 'inc-custom-close');
      try {
        for (let idx = 0; idx < 3; idx += 1) {
          await runLocalPage(customMgr, customSvc, `inv-custom-${idx}`, route);
        }
        assert.equal(customCloseCalls, 3);
        assert.equal(customHandles.every((h) => h.open === false), true);
        assert.equal(customMgr.stats().readerPool.idleCount, 0);
        assert.equal(customMgr.stats().readerPool.hitCount, 0);
      } finally {
        customMgr.shutdown();
      }

      // (e) ROLLBACK failure on release does not pool and falls through to recordCloseFailure.
      const rbMgr = createShardReadViewManager({reapIntervalMs: 0});
      const rbSvc = makePartitionService(dbPath, mainDb, 'inc-rb-fail');
      try {
        const rbView = await acquireTestView(rbMgr, rbSvc, 'inv-rb');
        const rbDb = rbView.readerDb;
        const origPrepare = rbDb.prepare.bind(rbDb);
        let failRollback = true;
        rbDb.prepare = (sqlText) => {
          if (failRollback && sqlText === ROLLBACK_SQL) {
            throw new Error('injected_rollback_failure');
          }
          return origPrepare(sqlText);
        };
        assert.equal(rbMgr.releaseReadView(rbView.readViewId), false);
        assert.equal(rbDb.open, true);
        assert.equal(rbMgr.stats().readerPool.idleCount, 0);
        assert.equal(rbMgr.stats().unclosedViewCount, 1);
        assert.equal(rbMgr.stats().closeFailureCount, 1);
        assert.equal(inspectDbPathCustody(dbPath).hasLiveOrUnclosedReaders, true);

        failRollback = false;
        assert.equal(rbMgr.releaseReadView(rbView.readViewId), true);
        assert.equal(rbDb.open, false);
        assert.equal(rbMgr.stats().unclosedViewCount, 0);
        assert.equal(rbMgr.stats().readerPool.idleCount, 0);
      } finally {
        rbMgr.shutdown();
      }

      // (f) maxIdleReaders: 0 cleanly disables pooling.
      const zeroHandles = [];
      const zeroMgr = createShardReadViewManager({
        maxIdleReaders: 0,
        onSnapshotStage: (stage, ctx) => {
          if (stage === STAGE_AFTER_OPEN) zeroHandles.push(ctx.readerDb);
        },
      });
      const zeroSvc = makePartitionService(dbPath, mainDb, 'inc-zero-pool');
      try {
        await runLocalPage(zeroMgr, zeroSvc, 'inv-zero', route);
        assert.equal(zeroHandles[0].open, false);
        assert.equal(zeroMgr.stats().readerPool.idleCount, 0);
      } finally {
        zeroMgr.shutdown();
      }
    } finally {
      if (mainDb.open) mainDb.close();
    }
  });

  it('single-page-reaper-deferral-and-wal-stat-deduplication: avoids single-page setInterval churn and duplicate -wal statSync calls while keeping stats live', async () => {
    const dbPath = path.join(tempDir, 'reaper-and-stat.sqlite');
    const mainDb = seedWalPartitionDb(dbPath, INITIAL_ROW_COUNT);
    const manager = createShardReadViewManager();
    const handler = {nodeId: NODE_ID, readViewManager: manager};
    const service = makePartitionService(dbPath, mainDb, 'inc-perf-1');
    const route = makeRoute('bv-perf');
    const walPath = `${dbPath}${WAL_SUFFIX}`;

    const origSetInterval = globalThis.setInterval;
    const origStatSync = fs.statSync;
    const origExistsSync = fs.existsSync;
    let setIntervalCalls = 0;
    let walStatCalls = 0;
    let walExistsCalls = 0;

    globalThis.setInterval = (...args) => {
      setIntervalCalls += 1;
      return origSetInterval(...args);
    };
    fs.statSync = (targetPath, ...rest) => {
      if (targetPath === walPath) walStatCalls += 1;
      return origStatSync(targetPath, ...rest);
    };
    fs.existsSync = (targetPath) => {
      if (targetPath === walPath) walExistsCalls += 1;
      return origExistsSync(targetPath);
    };

    try {
      for (let idx = 0; idx < SINGLE_PAGE_LOOP_COUNT; idx += 1) {
        const res = await executeLocalShardPageRead({
          boundParameters: [],
          handler,
          invocation: makeInvocation(`inv-single-${idx}`),
          partitionService: service,
          payload: makePagePayload({pageRowBound: PAGE_ROW_BOUND_LARGE}),
          route,
        });
        assert.equal(res.rows.length, INITIAL_ROW_COUNT);
        assert.equal(res.pageMeta.hasMore, false);
      }
      assert.equal(
        setIntervalCalls,
        0,
        'single-page reads released synchronously must create zero setInterval reapers',
      );
      assert.equal(manager.stats().reaperArmed, false);
      assert.equal(
        walExistsCalls,
        0,
        'readWalFileSizeBytes must not issue redundant existsSync calls before statSync',
      );
      assert.equal(
        walStatCalls,
        SINGLE_PAGE_LOOP_COUNT,
        'each single-page read must stat -wal at most once (no duplicate turn statSync)',
      );
      assert.equal(manager.stats().readerPool.openCount, 1);
      assert.equal(manager.stats().readerPool.hitCount, SINGLE_PAGE_LOOP_COUNT - 1);

      // Multi-page read (hasMore === true) MUST arm reaper until final page releases.
      const mp0 = await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-multi-1'),
        partitionService: service,
        payload: makePagePayload({pageRowBound: PAGE_ROW_BOUND_SMALL}),
        route,
      });
      assert.equal(mp0.pageMeta.hasMore, true);
      assert.equal(setIntervalCalls, 1, 'retained multi-page view must arm reaper');
      assert.equal(manager.stats().reaperArmed, true);

      // Live stats() must observe external WAL growth immediately in the same turn.
      const insertStmt = mainDb.prepare(INSERT_EVENT_SQL);
      const bulkPayload = 'S'.repeat(BULK_PAYLOAD_BYTES);
      mainDb.transaction(() => {
        for (let idx = 0; idx < BULK_WRITE_COUNT; idx += 1) {
          insertStmt.run(1000 + idx, bulkPayload);
        }
      })();
      const expectedWalBytes = origStatSync(walPath).size;
      assert.equal(
        manager.stats().totalObservedWalBytes,
        expectedWalBytes,
        'stats() must always report live -wal byte size after concurrent writes',
      );

      // Finish paging through the pinned snapshot -> reaper disarms automatically.
      let cursor = mp0.pageMeta.nextCursor;
      let pageIndex = 1;
      let hasMore = mp0.pageMeta.hasMore;
      while (hasMore) {
        const nextPage = await executeLocalShardPageRead({
          boundParameters: [],
          handler,
          invocation: makeInvocation('inv-multi-1'),
          partitionService: service,
          payload: makePagePayload({
            pageCursor: cursor,
            pageIndex,
            pageRowBound: PAGE_ROW_BOUND_SMALL,
            readViewId: mp0.pageMeta.readViewId,
          }),
          route,
        });
        cursor = nextPage.pageMeta.nextCursor;
        hasMore = nextPage.pageMeta.hasMore;
        pageIndex += 1;
      }
      assert.equal(manager.stats().activeViewCount, 0);
      assert.equal(manager.stats().reaperArmed, false);

      // Single-page read with releaseOnFinalPage: false MUST arm reaper immediately.
      const retainedSingle = await executeLocalShardPageRead({
        boundParameters: [],
        handler,
        invocation: makeInvocation('inv-retained-single'),
        partitionService: service,
        payload: makePagePayload({
          pageRowBound: PAGE_ROW_BOUND_LARGE,
          releaseOnFinalPage: false,
        }),
        route,
      });
      assert.equal(retainedSingle.pageMeta.hasMore, false);
      assert.equal(manager.stats().activeViewCount, 1);
      assert.equal(manager.stats().reaperArmed, true);
      assert.equal(manager.releaseReadView(retainedSingle.pageMeta.readViewId), true);
      assert.equal(manager.stats().reaperArmed, false);
    } finally {
      globalThis.setInterval = origSetInterval;
      fs.statSync = origStatSync;
      fs.existsSync = origExistsSync;
      manager.shutdown();
      if (mainDb.open) mainDb.close();
    }
  });

  it('cross-manager-custody-key-isolation: concurrent managers never collide in CUSTODY_REGISTRY on same incarnation or null incarnationId', async () => {
    const sharedDbPath = path.join(tempDir, 'cross-mgr-shared.sqlite');
    const nullDbPathA = path.join(tempDir, 'cross-mgr-null-a.sqlite');
    const nullDbPathB = path.join(tempDir, 'cross-mgr-null-b.sqlite');
    const sharedMain = seedWalPartitionDb(sharedDbPath, INITIAL_ROW_COUNT);
    const nullMainA = seedWalPartitionDb(nullDbPathA, INITIAL_ROW_COUNT);
    const nullMainB = seedWalPartitionDb(nullDbPathB, INITIAL_ROW_COUNT);
    const handlesA = [];
    const handlesB = [];
    const mgrA = createShardReadViewManager({
      onSnapshotStage: (stage, ctx) => {
        if (stage === STAGE_AFTER_OPEN) handlesA.push(ctx.readerDb);
      },
      reapIntervalMs: 0,
    });
    const mgrB = createShardReadViewManager({
      onSnapshotStage: (stage, ctx) => {
        if (stage === STAGE_AFTER_OPEN) handlesB.push(ctx.readerDb);
      },
      reapIntervalMs: 0,
    });
    const route = makeRoute('bv-cross');
    const sharedSvc = makePartitionService(sharedDbPath, sharedMain, 'inc-shared-cross');
    const nullSvcA = makePartitionService(nullDbPathA, nullMainA, null);
    const nullSvcB = makePartitionService(nullDbPathB, nullMainB, null);

    try {
      // (a) Same storageIncarnationId across two concurrent managers.
      await runLocalPage(mgrA, sharedSvc, 'inv-xa-1', route);
      await runLocalPage(mgrB, sharedSvc, 'inv-xb-1', route);
      const sharedCust = inspectDbPathCustody(sharedDbPath, {preserveIdleTermReaders: true});
      assert.equal(sharedCust.activeViewIds.length, 2);
      assert.equal(new Set(sharedCust.activeViewIds).size, 2);

      // Popping mgrA's handle must not unregister mgrB's pooled custody entry.
      const leasedA = await acquireTestView(mgrA, sharedSvc, 'inv-xa-pop');
      assert.strictEqual(leasedA.readerDb, handlesA[0]);
      const whileLeased = inspectDbPathCustody(sharedDbPath, {preserveIdleTermReaders: true});
      assert.equal(whileLeased.activeViewIds.length, 2);
      assert.equal(
        sharedCust.activeViewIds.some((id) => whileLeased.activeViewIds.includes(id)),
        true,
      );
      assert.equal(mgrA.releaseReadView(leasedA.readViewId), true);

      const retired = endStorageIncarnationCustody(sharedSvc, 'cross_mgr_retire');
      assert.equal(retired.ok, true);
      assert.equal(retired.closedViewIds.length, 2);
      assert.equal(handlesA[0].open, false);
      assert.equal(handlesB[0].open, false);
      assert.equal(mgrA.stats().readerPool.idleCount, 0);
      assert.equal(mgrB.stats().readerPool.idleCount, 0);

      // (b) Distinct dbPaths with storageIncarnationId === null across two managers.
      await runLocalPage(mgrA, nullSvcA, 'inv-na-1', route);
      await runLocalPage(mgrB, nullSvcB, 'inv-nb-1', route);
      const custNullA = inspectDbPathCustody(nullDbPathA, {preserveIdleTermReaders: true});
      const custNullB = inspectDbPathCustody(nullDbPathB, {preserveIdleTermReaders: true});
      assert.equal(custNullA.activeViewIds.length, 1);
      assert.equal(custNullB.activeViewIds.length, 1);
      assert.notEqual(custNullA.activeViewIds[0], custNullB.activeViewIds[0]);

      // Reusing mgrA on nullDbPathA leaves mgrB's custody entry on nullDbPathB intact.
      await runLocalPage(mgrA, nullSvcA, 'inv-na-2', route);
      assert.deepEqual(
        inspectDbPathCustody(nullDbPathB, {preserveIdleTermReaders: true}).activeViewIds,
        custNullB.activeViewIds,
      );
      assert.equal(inspectDbPathCustody(nullDbPathA).hasLiveOrUnclosedReaders, false);
      assert.equal(handlesA[handlesA.length - 1].open, false);
      assert.equal(handlesB[handlesB.length - 1].open, true);
      assert.equal(inspectDbPathCustody(nullDbPathB).hasLiveOrUnclosedReaders, false);
      assert.equal(handlesB[handlesB.length - 1].open, false);

      // Both managers pooling on the same null-incarnation dbPath close together on inspect.
      await runLocalPage(mgrA, nullSvcA, 'inv-nboth-a', route);
      await runLocalPage(mgrB, nullSvcA, 'inv-nboth-b', route);
      const custBoth = inspectDbPathCustody(nullDbPathA, {preserveIdleTermReaders: true});
      assert.equal(custBoth.activeViewIds.length, 2);
      assert.equal(inspectDbPathCustody(nullDbPathA).hasLiveOrUnclosedReaders, false);
      assert.equal(handlesA[handlesA.length - 1].open, false);
      assert.equal(handlesB[handlesB.length - 1].open, false);
    } finally {
      mgrA.shutdown();
      mgrB.shutdown();
      if (sharedMain.open) sharedMain.close();
      if (nullMainA.open) nullMainA.close();
      if (nullMainB.open) nullMainB.close();
    }
  });

  it('sync-file-acquire-no-microtask-toctou-and-mid-open-wal-growth: admits file-backed view synchronously before microtasks and rejects mid-open WAL overflow', async () => {
    const dbPath = path.join(tempDir, 'b2-sync-wal.sqlite');
    const mainDb = seedWalPartitionDb(dbPath, INITIAL_ROW_COUNT);
    const bulkPayload = 'B'.repeat(BULK_PAYLOAD_BYTES);
    const writeBulk = (startId) => {
      const stmt = mainDb.prepare(INSERT_EVENT_SQL);
      mainDb.transaction(() => {
        for (let idx = 0; idx < BULK_WRITE_COUNT; idx += 1) {
          stmt.run(startId + idx, bulkPayload);
        }
      })();
    };
    const initialWalCap = readActualWalBytes(dbPath) + 16384;
    const syncMgr = createShardReadViewManager({
      maxRetainedBytes: initialWalCap + 1048576,
      maxRetainedWalBytes: initialWalCap,
      reapIntervalMs: 0,
    });
    const syncSvc = makePartitionService(dbPath, mainDb, 'inc-b2-sync');

    try {
      // (a) File-backed acquireReadView completes open+admission synchronously before microtasks.
      let microtaskRan = false;
      let activeCountAtMicrotask = -1;
      queueMicrotask(() => {
        microtaskRan = true;
        activeCountAtMicrotask = syncMgr.stats().activeViewCount;
        writeBulk(200);
      });
      const pendingView = acquireTestView(syncMgr, syncSvc, 'inv-b2-sync');
      assert.equal(microtaskRan, false);
      assert.equal(syncMgr.stats().activeViewCount, 1);
      const admitted = await pendingView;
      assert.equal(microtaskRan, true);
      assert.equal(activeCountAtMicrotask, 1);
      assert.equal(admitted.readerDb.open, true);
      assert.equal(syncMgr.releaseReadView(admitted.readViewId), true);
      syncMgr.shutdown();

      // (b) Mid-open WAL growth via onSnapshotStage triggers live re-stat rejection + hard close.
      mainDb.pragma(WAL_TRUNCATE_PRAGMA);
      const stageWalCap = readActualWalBytes(dbPath) + 16384;
      let midOpenReader = null;
      const stageMgr = createShardReadViewManager({
        maxRetainedBytes: stageWalCap + 1048576,
        maxRetainedWalBytes: stageWalCap,
        onSnapshotStage: (stage, ctx) => {
          if (stage === STAGE_AFTER_OPEN) midOpenReader = ctx.readerDb;
          if (stage === STAGE_AFTER_PIN) writeBulk(400);
        },
        reapIntervalMs: 0,
      });
      const stageSvc = makePartitionService(dbPath, mainDb, 'inc-b2-stage');
      try {
        await assert.rejects(
          () => acquireTestView(stageMgr, stageSvc, 'inv-b2-stage'),
          (err) => err.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_UNAVAILABLE,
        );
        assert.ok(readActualWalBytes(dbPath) > stageWalCap);
        assert.ok(midOpenReader !== null);
        assert.equal(midOpenReader.open, false);
        assert.equal(stageMgr.stats().activeViewCount, 0);
        assert.equal(stageMgr.stats().readerPool.idleCount, 0);
        assert.equal(inspectDbPathCustody(dbPath).hasLiveOrUnclosedReaders, false);
      } finally {
        stageMgr.shutdown();
      }
    } finally {
      syncMgr.shutdown();
      if (mainDb.open) mainDb.close();
    }
  });

  it('ticking-clock-read-page-and-hardening-invariants: samples nowProvider once in readPage without self-reaping and enforces pool/custody bounds', async () => {
    const dbPath = path.join(tempDir, 'b3-tick-hardening.sqlite');
    const mainDb = seedWalPartitionDb(dbPath, INITIAL_ROW_COUNT);
    const route = makeRoute('bv-b3');
    const svc = makePartitionService(dbPath, mainDb, 'inc-b3-tick');

    try {
      // (a) Ticking clock across deadlineMs and maxViewAgeMs with activeViews.size === 2.
      let tickIdx = 0;
      const ticks = [
        VIRTUAL_NOW_START_MS,
        VIRTUAL_NOW_START_MS + 10,
        VIRTUAL_NOW_START_MS + 45,
        VIRTUAL_NOW_START_MS + 55,
        VIRTUAL_NOW_START_MS + 60,
        VIRTUAL_NOW_START_MS + 105,
        VIRTUAL_NOW_START_MS + 115,
      ];
      const tickMgr = createShardReadViewManager({
        maxIdleMs: 100,
        maxViewAgeMs: 100,
        nowProvider: () => {
          const val = ticks[Math.min(tickIdx, ticks.length - 1)];
          tickIdx += 1;
          return val;
        },
        reapIntervalMs: 0,
      });
      try {
        const dlShort = VIRTUAL_NOW_START_MS + 50;
        const dlLong = VIRTUAL_NOW_START_MS + DEADLINE_WINDOW_MS;
        const v1 = await acquireTestView(tickMgr, svc, 'inv-t1', dlShort);
        const v2 = await acquireTestView(tickMgr, svc, 'inv-t2', dlLong);
        assert.ok(tickMgr.getReadView(v1.readViewId) && tickMgr.getReadView(v2.readViewId));
        const p1 = readTestPage(tickMgr, svc, v1.readViewId, {deadlineMs: dlShort});
        assert.equal(tickIdx, 3);
        assert.equal(p1.rows.length, PAGE_ROW_BOUND_SMALL);
        assert.equal(v1.readerDb.open, true);
        assert.throws(
          () => readTestPage(tickMgr, svc, v1.readViewId, {deadlineMs: dlShort}),
          (err) => err.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_EXPIRED,
        );
        assert.equal(tickIdx, 4);

        const v3 = await acquireTestView(tickMgr, svc, 'inv-t3', dlLong);
        assert.ok(tickMgr.getReadView(v2.readViewId) && tickMgr.getReadView(v3.readViewId));
        const p2 = readTestPage(tickMgr, svc, v2.readViewId, {deadlineMs: dlLong});
        assert.equal(tickIdx, 6);
        assert.equal(p2.rows.length, PAGE_ROW_BOUND_SMALL);
        assert.throws(
          () => readTestPage(tickMgr, svc, v2.readViewId, {deadlineMs: dlLong}),
          (err) => err.pagedCode === PAGED_EXECUTION_ERROR_CODE.READ_VIEW_EXPIRED,
        );
        assert.equal(tickIdx, 7);
      } finally {
        tickMgr.shutdown();
      }

      // (b) Tightened pool bounds, undefined inTransaction fail-closed, openCount, stats reaper.
      const invalidOpts = [
        {maxIdleReaders: null},
        {maxIdleReaders: Number.POSITIVE_INFINITY},
        {maxIdleReaders: Number.NaN},
        {idleReaderTtlMs: null},
        {idleReaderTtlMs: Number.NaN},
        {idleReaderTtlMs: Number.NEGATIVE_INFINITY},
      ];
      for (const [idx, opts] of invalidOpts.entries()) {
        const optMgr = createShardReadViewManager({...opts, reapIntervalMs: 0});
        try {
          await runLocalPage(optMgr, svc, `inv-opt-${idx}`, route);
          assert.equal(optMgr.stats().readerPool.idleCount, 0);
        } finally {
          optMgr.shutdown();
        }
      }
      const infTtlMgr = createShardReadViewManager({
        idleReaderTtlMs: Number.POSITIVE_INFINITY, reapIntervalMs: 0,
      });
      try {
        await runLocalPage(infTtlMgr, svc, 'inv-inf-ttl', route);
        assert.equal(infTtlMgr.stats().readerPool.idleCount, 1);
      } finally {
        infTtlMgr.shutdown();
      }

      const missingTxId = 'test-idle-undefined-tx-guard';
      registerRetainedReaderCustody({
        closeHandler: () => {
          unregisterRetainedReaderCustody(missingTxId);
          return true;
        },
        incarnation: resolveStorageIncarnation(svc),
        policyDomain: POLICY_DOMAIN.IDLE_POOLED_QUERY_READER,
        readerDb: {open: true},
        viewId: missingTxId,
      });
      try {
        assert.equal(hasBlockingWalTruncateReaders(dbPath), true);
      } finally {
        unregisterRetainedReaderCustody(missingTxId);
      }

      const badMgr = createShardReadViewManager({reapIntervalMs: 0});
      const badSvc = {
        dbPath: path.join(tempDir, 'nonexistent-w3-reader.sqlite'),
        initialized: true, partitionId: PARTITION_ID, storageIncarnationId: 'inc-missing',
      };
      try {
        await assert.rejects(() => acquireTestView(badMgr, badSvc, 'inv-bad'));
        assert.equal(badMgr.stats().readerPool.missCount, 1);
        assert.equal(badMgr.stats().readerPool.openCount, 0);
      } finally {
        badMgr.shutdown();
      }

      let trackedHandle = null;
      const statsReapMgr = createShardReadViewManager({
        onSnapshotStage: (stage, ctx) => {
          if (stage === STAGE_AFTER_OPEN) trackedHandle = ctx.readerDb;
        },
        reapIntervalMs: REAP_INTERVAL_FAST_MS,
      });
      const statsReapSvc = makePartitionService(dbPath, mainDb, 'inc-stats-reap');
      try {
        await runLocalPage(statsReapMgr, statsReapSvc, 'inv-sr-1', route);
        const realClose = trackedHandle.close.bind(trackedHandle);
        let failClose = true;
        trackedHandle.close = () => {
          if (failClose) throw new Error('injected_stats_reap_fail');
          return realClose();
        };
        assert.equal(endStorageIncarnationCustody(statsReapSvc, 'sr_retire').ok, false);
        assert.equal(statsReapMgr.stats().reaperArmed, true);
        failClose = false;
        const settledStats = statsReapMgr.stats();
        assert.equal(settledStats.readerPool.unclosedCount, 0);
        assert.equal(settledStats.reaperArmed, false);
      } finally {
        statsReapMgr.shutdown();
      }
    } finally {
      if (mainDb.open) mainDb.close();
    }
  });
});
