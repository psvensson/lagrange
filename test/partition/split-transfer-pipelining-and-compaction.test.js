/**
 * Discriminating witness suite for Track B (Quest
 * `organic-partition-adaptation-liveness-and-efficiency`):
 *   1. Concurrent left+right child split backfill with bounded in-flight
 *      pipelining (window = 4/child), exact row/SHA-256 conservation,
 *      composite PK range coverage, foreground write pacing, and fail-fast abort.
 *   2. Bounded detached snapshot `materialize()` chunking (row/byte/time cap)
 *      with zero multi-second event-loop stall and async `closeAsync()` cleanup.
 *   3. Eliminated duplicate wire `params` when `typedParams` is attached,
 *      single leader-side snapshot identity verification (with full tamper
 *      refusal), and 14-64 KiB SQL lex memo cache hits.
 *   4. 16 MiB default user Raft log compaction, high-churn control-plane
 *      allowlist, and off-thread bounded `incremental_vacuum(256)` disk shrink.
 *   5. `MessageGroupService` (`mg-*`) Raft log compaction keeping `_raft_rs_log`
 *      bounded, shrinking `.db` on disk, preserving restartability, and fencing
 *      lagging followers via `followerProgress`.
 *   6. Scenario B interleaved table streaming + focused adaptation benchmark
 *      helper verification.
 */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {describe, it} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import Database from 'better-sqlite3';

import {AddressManager} from '../../src/address/address-manager.js';
import {ConfigurationManager} from '../../src/config/configuration-manager.js';
import {TABLES} from '../../src/constants/tables.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {MessageGroupService} from '../../src/message-group/message-group-service.js';
import {
  MESSAGE_GROUP_COMPACTION_DEFAULT,
  MESSAGE_GROUP_COMPACTION_OUTCOME,
} from '../../src/message-group/message-group-consensus-port.js';
import {MESSAGE_GROUP_COMMAND_TYPE} from '../../src/message-group/constants.js';
import {
  PARTITION_SPLIT_MIRROR_ORIGIN,
} from '../../src/partition/partition-constants.js';
import {PartitionService} from '../../src/partition/partition-service.js';
import {
  RAFT_SNAPSHOT_CADENCE_DEFAULT,
  RAFT_SNAPSHOT_CADENCE_OUTCOME,
  createPartitionSnapshotCadence,
} from '../../src/partition/partition-snapshot-cadence.js';
import {
  SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE,
  SNAPSHOT_BATCH_MAX_BYTES,
  SNAPSHOT_FAMILY,
  SNAPSHOT_STREAM_MAX_IN_FLIGHT,
  buildSnapshotBatchEntryId,
  refuseInvalidSnapshotBatchIdentity,
  verifySnapshotBatchOnIngress,
} from '../../src/partition/partition-snapshot-backfill-retry.js';
import {
  openDetachedSplitSnapshotDatabase,
} from '../../src/partition/partition-split-snapshot-reader.js';
import {admitPartitionStatement} from '../../src/partition/partition-statement-admission.js';
import {sqliteConnectionState} from '../../src/storage/sqlite-connection-state.js';
import {
  createDefaultPartitionRequestBuilder,
} from '../../src/query/query-executor-partition-request-builders.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {RaftRsPeerIdentityRegistry} from '../../src/raft/raft-rs-peer-identity.js';
import {runSnapshotWorkerTask} from '../../src/raft/snapshot-io-worker.js';
import {REPLICA_DB_PRAGMA} from '../../src/storage/storage-constants.js';
import {SystemTableCache} from '../../src/cache/system-table-cache.js';
import {VirtualTimeSource} from '../../src/time/time-source.js';
import {MessageRouter} from '../../src/transport/message-router.js';
import {
  LARGE_PARTITION_BENCHMARK_TIER,
  collectSqliteDbstatStorageCensus,
  computeLargePartitionExpectedDigest,
  resolveLargePartitionBenchmarkProfile,
  runLargePartitionAdaptationBenchmark,
} from '../distributed/harness/large-partition-adaptation-benchmark.js';
import {
  createStreamingScenarioBV3Dataset,
  streamScenarioBProfileTables,
} from '../distributed/harness/scenario-b-dynamic-investigation-dataset.js';
import {withFoundingStamp} from './partition-founding-stamp.js';
import {resumeFixtureParticipantAdmission} from '../test-helpers/participant-transaction-fixture.js';
import {TEST_BOOT_INCARNATION} from '../test-helpers/boot-incarnation-fixture.js';

async function settleVirtualMaintenance(clock, operation) {
  let settled = false;
  const result = operation.finally(() => {
    settled = true;
  });
  const deadline = performance.now() + 2000;
  while (!settled && performance.now() < deadline) {
    clock.advance(0);
    // Let SQLite worker results complete while advancing only cooperative turns.
    await delay(1);
  }
  assert.ok(settled, 'replica maintenance settled on clock turns and local worker I/O');
  return result;
}

function hashRows(rows) {
  const hash = createHash('sha256');
  for (const row of rows) {
    hash.update(`${JSON.stringify(row)}\n`);
  }
  return hash.digest('hex');
}

function initMinimalSingletons(t, nodeId = 'track-b-node') {
  ConfigurationManager.resetInstance();
  LoggingService.resetInstance();
  AddressManager.resetInstance();
  ConfigurationManager.getInstance().initialize({node: {id: nodeId}});
  LoggingService.getInstance().initialize({level: 'error'});
  t.after(() => {
    AddressManager.resetInstance();
    LoggingService.resetInstance();
    ConfigurationManager.resetInstance();
  });
}

function seedRaftRsDbFixture(t, {
  partitionId,
  tableName = 'items',
  entryCount = 150,
  payloadBytes = 128 * 1024,
  incrementalAutoVacuum = true,
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-b-compact-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const dbPath = path.join(dir, `${partitionId}-r1.db`);
  const db = new Database(dbPath);
  t.after(() => {
    if (db.open) db.close();
  });
  if (incrementalAutoVacuum) {
    db.pragma(REPLICA_DB_PRAGMA.AUTO_VACUUM);
  }
  db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
  db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
  db.pragma(REPLICA_DB_PRAGMA.WAL_AUTOCHECKPOINT);

  const registry = new RaftRsPeerIdentityRegistry(db);
  const r1 = registry.registerReplica(`${partitionId}-r1`);
  const confState = {
    voters: [r1], learners: [], votersOutgoing: [], learnersNext: [], autoLeave: false,
  };
  const store = new RaftRsDurableStore(db);
  db.exec(`CREATE TABLE ${tableName} (id INTEGER PRIMARY KEY, val TEXT)`);
  db.prepare(`INSERT INTO ${tableName} (id, val) VALUES (1, 'seed')`).run();

  const rawPayload = Buffer.from(
    JSON.stringify({sql: 'INSERT', pad: 'P'.repeat(payloadBytes)}),
    'utf8',
  ).toString('base64');
  store.transaction(() => {
    store.putBootstrapAppliedState(partitionId, confState, {
      bootstrapIndex: '0', admissionIndex: '0', membershipGenerationIndex: '0',
    });
    const insert = db.prepare(
      'INSERT OR REPLACE INTO _raft_rs_log (group_id, log_index, term, entry_type, data) ' +
      'VALUES (?, ?, 1, 0, ?)',
    );
    for (let idx = 1; idx <= entryCount; idx += 1) {
      insert.run(partitionId, idx, rawPayload);
    }
    store.putAppliedState(partitionId, String(entryCount), confState, undefined, '1');
    store.putHardState(partitionId, {term: '1', vote: r1, commit: String(entryCount)});
  });
  // Flush initial log pages into main.db so physical .db file reflects bloated log.
  db.pragma('wal_checkpoint(TRUNCATE)');
  return {db, dbPath, dir, partitionId, tableName};
}

describe('Track B: Split transfer pipelining, wire/hash/lex efficiency, and Raft log compaction', () => {
  it('1. streams left+right split children concurrently with window<=4/child, exact SHA-256 conservation, composite PK support, and fail-fast abort', async (t) => {
    initMinimalSingletons(t, 'track-b-split');
    assert.equal(SNAPSHOT_BATCH_MAX_BYTES, 128 * 1024);
    assert.equal(SNAPSHOT_STREAM_MAX_IN_FLIGHT, 4);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-b-pipe-'));
    t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
    const sourceDbPath = path.join(tmpDir, 'source.db');
    const sourceSeedDb = new Database(sourceDbPath);
    sourceSeedDb.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
    sourceSeedDb.exec(
      'CREATE TABLE events (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)',
    );
    const rowPayload = 'E'.repeat(1600);
    const totalRows = 1200; // ~1.92 MiB -> ~15 batches (~8 per child)
    const splitKey = 601;
    const ins = sourceSeedDb.prepare('INSERT INTO events (id, payload) VALUES (?, ?)');
    sourceSeedDb.transaction(() => {
      for (let id = 1; id <= totalRows; id += 1) {
        ins.run(id, `${rowPayload}-${id}`);
      }
    })();
    const expectedLeft = sourceSeedDb
      .prepare('SELECT id, payload FROM events WHERE id < ? ORDER BY id')
      .all(splitKey);
    const expectedRight = sourceSeedDb
      .prepare('SELECT id, payload FROM events WHERE id >= ? ORDER BY id')
      .all(splitKey);
    sourceSeedDb.close();

    const schema = {
      columns: [
        {name: 'id', type: 'INTEGER', primaryKey: true},
        {name: 'payload', type: 'TEXT'},
      ],
    };
    const mkPartition = (partitionId) => new PartitionService(withFoundingStamp({
      partitionId,
      tableId: 'tbl-events',
      tableName: 'events',
      replicaId: `${partitionId}-r1`,
      replicaIds: [`${partitionId}-r1`],
      schema,
      systemTableCache: new SystemTableCache(),
      dbPath: ':memory:',
    }));
    const source = mkPartition('events-p1');
    const left = mkPartition('events-left');
    const right = mkPartition('events-right');
    const children = new Map([['events-left', left], ['events-right', right]]);
    await Promise.all([source.initialize(), left.initialize(), right.initialize()]);
    t.after(async () => {
      await Promise.all([source.shutdown(), left.shutdown(), right.shutdown()]);
    });
    for (const part of [source, left, right]) {
      await resumeFixtureParticipantAdmission(part);
    }

    const inFlightByChild = new Map([['events-left', 0], ['events-right', 0]]);
    const maxInFlightByChild = new Map([['events-left', 0], ['events-right', 0]]);
    let maxTotalInFlight = 0;
    let totalInFlight = 0;
    let bothChildrenSimultaneous = false;
    let yieldTurns = 0;

    source.sqlQueryEngine = {
      queryExecutor: {
        async executeOnPartition(
          partitionId, sql, params, _forRead, _preferLeader, _preferLocal, executionOptions,
        ) {
          const nextChild = (inFlightByChild.get(partitionId) || 0) + 1;
          inFlightByChild.set(partitionId, nextChild);
          if (nextChild > (maxInFlightByChild.get(partitionId) || 0)) {
            maxInFlightByChild.set(partitionId, nextChild);
          }
          totalInFlight += 1;
          if (totalInFlight > maxTotalInFlight) maxTotalInFlight = totalInFlight;
          if ((inFlightByChild.get('events-left') || 0) > 0 &&
              (inFlightByChild.get('events-right') || 0) > 0) {
            bothChildrenSimultaneous = true;
          }
          await new Promise((resolve) => setTimeout(resolve, 12));
          try {
            const req = createDefaultPartitionRequestBuilder({
              executionOptions,
              forRead: false,
              params,
              partitionId,
              sql,
            })();
            assert.equal(
              Object.hasOwn(req, 'params'),
              false,
              'snapshot batch request omits duplicate raw params when typedParams is attached',
            );
            assert.ok(req.typedParams, 'snapshot batch request attaches typedParams');
            return await children.get(partitionId).handleRemoteQuery(
              JSON.parse(JSON.stringify(req)),
            );
          } finally {
            inFlightByChild.set(partitionId, (inFlightByChild.get(partitionId) || 1) - 1);
            totalInFlight -= 1;
          }
        },
      },
    };
    const origYield = source.yieldSplitBackfillTurn.bind(source);
    source.yieldSplitBackfillTurn = async () => {
      yieldTurns += 1;
      await origYield();
    };

    const snapshot = openDetachedSplitSnapshotDatabase({
      dbPath: sourceDbPath,
      tableName: 'events',
    });
    const metadata = {
      workflowId: 'wf-track-b-1',
      workflowAttempt: 1,
      sourcePartitionId: 'events-p1',
      primaryKeyColumn: 'id',
      splitKey,
      targetPartitionIds: ['events-left', 'events-right'],
    };
    try {
      await snapshot.materialize({yieldTurn: () => source.yieldSplitBackfillTurn()});
      await source.backfillSplitSnapshot(snapshot, metadata);
    } finally {
      await snapshot.closeAsync();
    }

    assert.equal(bothChildrenSimultaneous, true,
      'left and right children must backfill concurrently');
    assert.ok(maxInFlightByChild.get('events-left') >= 2 &&
      maxInFlightByChild.get('events-left') <= SNAPSHOT_STREAM_MAX_IN_FLIGHT,
    `left child pipeline window bounded 2..4 (got ${maxInFlightByChild.get('events-left')})`);
    assert.ok(maxInFlightByChild.get('events-right') >= 2 &&
      maxInFlightByChild.get('events-right') <= SNAPSHOT_STREAM_MAX_IN_FLIGHT,
    `right child pipeline window bounded 2..4 (got ${maxInFlightByChild.get('events-right')})`);
    assert.ok(maxTotalInFlight >= 4 && maxTotalInFlight <= SNAPSHOT_STREAM_MAX_IN_FLIGHT * 2,
      `combined pipeline window bounded 4..8 (got ${maxTotalInFlight})`);
    assert.ok(yieldTurns >= 4, 'cooperative yields run across materialize and backfill');

    const actualLeft = left.db.prepare('SELECT id, payload FROM events ORDER BY id').all();
    const actualRight = right.db.prepare('SELECT id, payload FROM events ORDER BY id').all();
    assert.equal(actualLeft.length, expectedLeft.length);
    assert.equal(actualRight.length, expectedRight.length);
    assert.equal(hashRows(actualLeft), hashRows(expectedLeft),
      'left child SHA-256 matches source half bit-for-bit');
    assert.equal(hashRows(actualRight), hashRows(expectedRight),
      'right child SHA-256 matches source half bit-for-bit');

    // Negative control: fail-fast abort across BOTH streams when left child fails.
    const abortSnap = openDetachedSplitSnapshotDatabase({
      dbPath: sourceDbPath,
      tableName: 'events',
    });
    let dispatchedAfterFail = 0;
    source.sqlQueryEngine = {
      queryExecutor: {
        async executeOnPartition(partitionId) {
          dispatchedAfterFail += 1;
          if (partitionId === 'events-left') {
            return {success: false, error: 'permanent left failure', retryable: false};
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
          return {success: true, changes: 1};
        },
      },
    };
    try {
      await abortSnap.materialize();
      await assert.rejects(
        () => source.backfillSplitSnapshot(abortSnap, metadata),
        /permanent left failure/u,
      );
      assert.ok(dispatchedAfterFail <= 10,
        `fail-fast cross-stream abort stopped early (dispatched=${dispatchedAfterFail})`);
    } finally {
      await abortSnap.closeAsync();
    }

    // Composite PK range iteration sanity check.
    const compDbPath = path.join(tmpDir, 'composite.db');
    const compDb = new Database(compDbPath);
    compDb.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
    compDb.exec('CREATE TABLE orders (tenant TEXT, oid INTEGER, v TEXT, PRIMARY KEY (tenant, oid))');
    const insComp = compDb.prepare('INSERT INTO orders VALUES (?, ?, ?)');
    for (const tenant of ['a', 'b', 'c']) {
      for (let oid = 1; oid <= 5; oid += 1) {
        insComp.run(tenant, oid, `${tenant}-${oid}`);
      }
    }
    compDb.close();
    const compSnap = openDetachedSplitSnapshotDatabase({dbPath: compDbPath, tableName: 'orders'});
    try {
      await compSnap.materialize();
      const pair = compSnap.openSplitRangeIterators({
        primaryKeyColumn: 'tenant, oid',
        splitKey: JSON.stringify(['b', 3]),
      });
      const leftComp = [...pair.left];
      const rightComp = [...pair.right];
      assert.equal(leftComp.length, 7);
      assert.equal(rightComp.length, 8);
      assert.equal(leftComp.length + rightComp.length, 15);
    } finally {
      await compSnap.closeAsync();
    }
  });

  it('2. bounds detached snapshot materialize() chunks (row/byte/time) with zero long event-loop stall and async unlink', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-b-mat-'));
    t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
    const dbPath = path.join(tmpDir, 'big.db');
    const db = new Database(dbPath);
    db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
    db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    const body = 'B'.repeat(1024);
    const ins = db.prepare('INSERT INTO blobs (id, body) VALUES (?, ?)');
    db.transaction(() => {
      for (let i = 1; i <= 5000; i += 1) {
        ins.run(i, `${body}-${i}`);
      }
    })();

    const snapshot = openDetachedSplitSnapshotDatabase({dbPath, tableName: 'blobs'});
    let yields = 0;
    let maxLagMs = 0;
    let lastTick = performance.now();
    const heartbeat = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 5;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, 5);
    let snapPath = null;
    try {
      await snapshot.materialize({
        yieldTurn: () => new Promise((resolve) => {
          yields += 1;
          setImmediate(resolve);
        }),
      });
      snapPath = snapshot.snapshotPath;
      assert.ok(snapPath && fs.existsSync(snapPath));
      assert.ok(yields >= 15,
        `5 MiB materialize must yield >=15 times under 256 KiB / 512 row cap (got ${yields})`);
      assert.ok(maxLagMs < 250,
        `materialize event-loop lag must stay bounded (got ${maxLagMs.toFixed(1)} ms)`);
      assert.equal(snapshot.prepare('SELECT COUNT(*) AS n FROM blobs').get().n, 5000);
    } finally {
      clearInterval(heartbeat);
      await snapshot.closeAsync();
      db.close();
    }
    assert.equal(fs.existsSync(snapPath), false, 'closeAsync() removes detached snapshot file');
  });

  it('3. omits duplicate wire params, verifies snapshot identity once on leader ingress with tamper refusal, and caches 16+ KiB batch SQL lexing', async (t) => {
    initMinimalSingletons(t, 'track-b-wire');
    const sql = 'INSERT OR REPLACE INTO items (id, val, raw) VALUES (?, ?, ?)';
    const typedInput = [42n, 'hello', Buffer.from([1, 2, 3, 4])];
    const entryId = buildSnapshotBatchEntryId({
      family: SNAPSHOT_FAMILY.SPLIT,
      metadata: {workflowId: 'wf-wire-1', workflowAttempt: 1},
      sourcePartitionId: 'items-p1',
      targetPartitionId: 'items-left',
      batchSequence: 0,
      offset: 0,
      sql,
      params: typedInput,
    });
    const snapReq = createDefaultPartitionRequestBuilder({
      executionOptions: {
        entryId,
        splitMirrorOrigin: PARTITION_SPLIT_MIRROR_ORIGIN.SNAPSHOT,
      },
      forRead: false,
      params: typedInput,
      partitionId: 'items-left',
      sql,
    })();
    assert.equal(Object.hasOwn(snapReq, 'params'), false,
      'snapshot write omits duplicate params array');
    assert.ok(snapReq.typedParams, 'snapshot write carries typedParams');

    const plainParams = Array.from({length: 128}, (_, i) => `val-${i}`);
    const plainReq = createDefaultPartitionRequestBuilder({
      executionOptions: {},
      forRead: false,
      params: plainParams,
      partitionId: 'items-p1',
      sql: 'INSERT INTO items VALUES (?)',
    })();
    assert.equal(Object.hasOwn(plainReq, 'typedParams'), false,
      'plain JSON-safe write omits redundant typedParams');
    assert.deepEqual(plainReq.params, plainParams);

    // Ingress verification decodes once, returns an unforgeable receipt without
    // mutating wirePayload, and skips re-hashing on carried operation/entry while
    // still rejecting ANY tampered command or forged receipt.
    const wirePayload = JSON.parse(JSON.stringify(snapReq));
    const ingress = verifySnapshotBatchOnIngress(wirePayload, 'items-left');
    assert.equal(ingress.refusal, null);
    assert.equal(ingress.verified, true);
    assert.ok(ingress.verifiedReceipt, 'ingress returns verified snapshot receipt');
    assert.equal(Object.getOwnPropertySymbols(wirePayload).length, 0,
      'ingress verification must not mutate strict-own-data wire payload');
    assert.equal(ingress.decodedParams[0], 42n);
    assert.ok(Buffer.isBuffer(ingress.decodedParams[2]));

    const carriedOp = {
      type: 'QUERY',
      sql: wirePayload.sql,
      params: ingress.decodedParams,
      entryId: wirePayload.entryId,
      splitMirrorOrigin: wirePayload.splitMirrorOrigin,
    };
    assert.equal(
      refuseInvalidSnapshotBatchIdentity(carriedOp, 'items-left', ingress.verifiedReceipt),
      null,
    );

    // Tampered SQL invalidates receipt and fails closed.
    const tamperedOp = {...carriedOp, sql: `${sql} -- tampered`};
    const tamperedRefusal = refuseInvalidSnapshotBatchIdentity(
      tamperedOp, 'items-left', ingress.verifiedReceipt,
    );
    assert.equal(tamperedRefusal?.failureCode, SNAPSHOT_BATCH_IDENTITY_MISMATCH_CODE);

    // Real PartitionService accepts typedParams-only AND legacy params-only requests.
    const partition = new PartitionService(withFoundingStamp({
      partitionId: 'items-left',
      tableId: 'tbl-items',
      tableName: 'items',
      replicaId: 'items-left-r1',
      replicaIds: ['items-left-r1'],
      schema: {
        columns: [
          {name: 'id', type: 'INTEGER', primaryKey: true},
          {name: 'val', type: 'TEXT'},
          {name: 'raw', type: 'BLOB'},
        ],
      },
      systemTableCache: new SystemTableCache(),
      dbPath: ':memory:',
    }));
    await partition.initialize();
    t.after(() => partition.shutdown());
    await resumeFixtureParticipantAdmission(partition);

    const typedRes = await partition.handleRemoteQuery(wirePayload);
    assert.equal(typedRes.success, true, JSON.stringify(typedRes));
    const legacyRes = await partition.handleRemoteQuery({
      type: 'QUERY',
      sql: 'INSERT OR REPLACE INTO items (id, val, raw) VALUES (?, ?, ?)',
      params: [43, 'legacy-params', null],
      entryId: 'legacy-params-only-entry',
    });
    assert.equal(legacyRes.success, true, JSON.stringify(legacyRes));
    const stored = partition.db.prepare('SELECT id, val, raw FROM items ORDER BY id').all();
    assert.equal(stored.length, 2);
    assert.equal(stored[0].id, 42);
    assert.deepEqual(stored[0].raw, Buffer.from([1, 2, 3, 4]));
    assert.equal(stored[1].val, 'legacy-params');

    // 15+ KiB INSERT OR REPLACE batch SQL hits lex memo cleanly (> old 8192 byte cap).
    const tuples = Array.from({length: 1400}, () => '(?, ?, ?)').join(', ');
    const largeBatchSql = `INSERT OR REPLACE INTO items (id, val, raw) VALUES ${tuples}`;
    assert.ok(largeBatchSql.length > 14_000 && largeBatchSql.length < 65_536);
    const largeParams = Array.from({length: 1400}, (_, i) => [BigInt(100 + i), `v${i}`, null])
      .flat();
    const lexMemo = sqliteConnectionState(partition.db)
      .retainedRowMemo('partition-statement-admission-lex');
    assert.equal(lexMemo.has(largeBatchSql), false);
    const adm1 = admitPartitionStatement(partition, largeBatchSql, largeParams);
    assert.equal(adm1.admitted, true, JSON.stringify(adm1));
    assert.equal(lexMemo.has(largeBatchSql), true,
      '15+ KiB snapshot batch SQL is cached in partition-statement-admission lex memo');
    const cachedEntry = lexMemo.get(largeBatchSql);
    const adm2 = admitPartitionStatement(partition, largeBatchSql, largeParams);
    assert.equal(adm2.admitted, true, JSON.stringify(adm2));
    assert.equal(lexMemo.get(largeBatchSql), cachedEntry,
      'subsequent admission reuses cached lexed statement without re-lexing');
  });

  it('4. compacts >=16 MiB user Raft logs by default, shrinks .db via single-writer incremental_vacuum + off-thread WAL checkpoint, and compacts allowlisted control-plane tables while keeping nodes-p1/partitions-p1 refused', async (t) => {
    initMinimalSingletons(t, 'track-b-cadence');
    assert.equal(RAFT_SNAPSHOT_CADENCE_DEFAULT.BYTE_THRESHOLD_BYTES, 16 * 1024 * 1024);

    // 140 entries × ~128 KiB (~18 MiB base64 > 16 MiB, well below 2500 entry threshold).
    const fixture = seedRaftRsDbFixture(t, {
      partitionId: 'user_events-p2',
      tableName: 'items',
      entryCount: 140,
      payloadBytes: 128 * 1024,
      incrementalAutoVacuum: true,
    });
    const sizeBefore = fs.statSync(fixture.dbPath).size;
    assert.ok(sizeBefore > 16 * 1024 * 1024, `expected >16 MiB initial db (got ${sizeBefore})`);

    const service = {
      partitionId: fixture.partitionId,
      tableName: fixture.tableName,
      dbPath: fixture.dbPath,
      db: fixture.db,
      role: RAFT_ROLE.LEADER,
      isShutdown: false,
      isShuttingDown: false,
    };
    const cadence = createPartitionSnapshotCadence({service});
    const outcome = await cadence.tick(Date.now());
    assert.equal(outcome.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED,
      '18 MiB Raft log (<2500 entries, <64 MiB) compacts under 16 MiB default threshold');
    assert.equal(outcome.logDrainComplete, true);
    assert.ok(outcome.compaction.removedEntryCount >= 140);

    const remainingLogRows = fixture.db.prepare(
      'SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ?',
    ).get(fixture.partitionId).n;
    assert.equal(remainingLogRows, 0, 'all compacted _raft_rs_log rows drained');

    const sizeAfter = fs.statSync(fixture.dbPath).size;
    const walAfter = fs.existsSync(`${fixture.dbPath}-wal`) ?
      fs.statSync(`${fixture.dbPath}-wal`).size : 0;
    assert.equal(walAfter, 0, 'post-compaction WAL truncated to 0 bytes');
    assert.ok(
      sizeAfter < sizeBefore * 0.5,
      `single-writer incremental_vacuum + off-thread checkpoint shrank .db (${sizeBefore} -> ${sizeAfter})`,
    );

    // Allowlisted high-churn control-plane partition (`tables-p1`) compacts cleanly.
    const cpFixture = seedRaftRsDbFixture(t, {
      partitionId: 'tables-p1',
      tableName: 'tables',
      entryCount: 15,
      payloadBytes: 4096,
      incrementalAutoVacuum: true,
    });
    const cpTick = await createPartitionSnapshotCadence({
      service: {
        partitionId: 'tables-p1',
        tableName: 'tables',
        dbPath: cpFixture.dbPath,
        db: cpFixture.db,
        role: RAFT_ROLE.LEADER,
        isShutdown: false,
        isShuttingDown: false,
      },
      entryThreshold: 10,
    }).tick(Date.now());
    assert.equal(cpTick.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED,
      'allowlisted high-churn control-plane partition tables-p1 compacts cleanly');

    // Excluded control-plane partitions (`nodes-p1`, `partitions-p1`) preserve typed refusal.
    for (const excludedId of ['nodes-p1', 'partitions-p1']) {
      const refused = await createPartitionSnapshotCadence({
        service: {
          partitionId: excludedId,
          tableName: excludedId.replace('-p1', ''),
          dbPath: cpFixture.dbPath,
          db: cpFixture.db,
          role: RAFT_ROLE.LEADER,
          isShutdown: false,
          isShuttingDown: false,
        },
        entryThreshold: 1,
      }).tick(Date.now());
      assert.equal(refused.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.UNSUPPORTED_PARTITION,
        `${excludedId} preserves UNSUPPORTED_PARTITION contract`);
    }
  });

  it('5. compacts MessageGroupService (mg-*) Raft log past 500 entries / 4 MiB, shrinks .db, restarts cleanly, and respects lagging follower matchIndex', async (t) => {
    initMinimalSingletons(t, 'track-b-mg');
    assert.equal(MESSAGE_GROUP_COMPACTION_DEFAULT.ENTRY_THRESHOLD, 500);
    assert.equal(MESSAGE_GROUP_COMPACTION_DEFAULT.BYTE_THRESHOLD_BYTES, 4 * 1024 * 1024);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-b-mg-'));
    t.after(() => fs.rmSync(tmpDir, {recursive: true, force: true}));
    const dbPath = path.join(tmpDir, 'mg-track-b-r1.db');
    const router = new MessageRouter({
      bootIncarnation: TEST_BOOT_INCARNATION,
      nodeId: 'track-b-mg',
      nodeAddress: 'ws://track-b-mg:7100',
      startServer: false,
    });
    await router.initialize();
    t.after(() => router.shutdown());

    const clock = new VirtualTimeSource();
    const openMg = (timeSource) => new MessageGroupService({
      timeSource,
      groupId: 'mg-track-b',
      replicaId: 'mg-track-b-r1',
      nodeId: 'track-b-mg',
      replicaIds: ['mg-track-b-r1'],
      founderNodeIds: {'mg-track-b-r1': 'track-b-mg'},
      transport: router,
      dbPath,
      publishRoleMetadata: false,
      publishLeaderNodeMetadata: false,
    });

    const mg = openMg(clock);
    try {
      const initialization = mg.initialize();
      assert.equal(mg.initialize(), initialization);
      await initialization;
      const scheduledTimer = mg.raftLogCompactionTimer;
      await mg.initialize();
      assert.equal(mg.raftLogCompactionTimer, scheduledTimer);

      assert.equal(mg.db.pragma('auto_vacuum', {simple: true}), 2,
        'mg-*.db enables auto_vacuum = INCREMENTAL');
      assert.equal(mg.db.pragma('wal_autocheckpoint', {simple: true}), 0,
        'mg-*.db disables main-loop wal_autocheckpoint');

      // Seed 520 committed Raft log entries (~5.2 MiB) via durable store & advance applied.
      const pad = 'M'.repeat(8192);
      const encoded = Buffer.from(JSON.stringify({
        type: 'CDC',
        tableName: TABLES.PARTITIONS,
        operation: 'UPDATE',
        data: {partition_id: 'p1', pad},
      }), 'utf8').toString('base64');
      const status = mg.raft.readStatus();
      const baseApplied = status.appliedIndex;
      const targetIndex = baseApplied + 520;
      const store = new RaftRsDurableStore(mg.db);
      store.transaction(() => {
        const ins = mg.db.prepare(
          'INSERT OR REPLACE INTO _raft_rs_log (group_id, log_index, term, entry_type, data) ' +
          'VALUES (?, ?, ?, 0, ?)',
        );
        for (let idx = baseApplied + 1; idx <= targetIndex; idx += 1) {
          ins.run('mg-track-b', idx, status.term, encoded);
        }
        store.putAppliedState('mg-track-b', String(targetIndex), status.confState);
        store.putHardState('mg-track-b', {
          term: String(status.term),
          vote: String(status.peerId),
          commit: String(targetIndex),
        });
      });
      mg.db.pragma('wal_checkpoint(TRUNCATE)');
      const sizeBefore = fs.statSync(dbPath).size;
      assert.ok(sizeBefore > 4 * 1024 * 1024, `expected >4 MiB mg db (got ${sizeBefore})`);

      // 5a. Pre-expansion gate: default RF=3 refuses compaction on a 1-node or 2-node group
      // so a joining 3rd mg-* replica can always replay from index 1 without ErrCompacted.
      const preExpansionRefused = await mg.runRaftLogCompactionTick();
      assert.equal(preExpansionRefused.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY,
        'pre-expansion 1-replica mg-* refuses compaction while below required RF=3');

      // 5b. Un-admitted peer in services cache refuses compaction even at RF=1.
      mg.systemTableCache = {
        get: () => ({group_id: 'mg-track-b', replica_count: 1}),
        filter: () => [{
          service_id: 'mg-track-b-r2',
          service_type: 'message_group',
          group_id: 'mg-track-b',
          status: 'active',
        }],
      };
      const unadmittedRefused = await mg.runRaftLogCompactionTick();
      assert.equal(unadmittedRefused.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.PEER_LAGGING,
        'un-admitted services peer blocks mg-* compaction');
      mg.systemTableCache = null;

      // 5c. 3-replica group: lagging follower r3 blocks both leader r1 AND follower r2 from
      // compacting past r3's matchIndex (protecting r1->r2 failover catch-up without snapshots).
      const origRaft = mg.raft;
      const proposedCommands = [];
      const wrapStatus = (overrides) => ({
        ...origRaft,
        readStatus: () => ({...origRaft.readStatus(), ...overrides}),
        propose: (cmd) => {
          proposedCommands.push(cmd);
          return {settled: true, result: {outcome: 'core_ok'}};
        },
      });
      mg.raft = wrapStatus({
        peers: [{replicaIdentity: 'mg-track-b-r2'}, {replicaIdentity: 'mg-track-b-r3'}],
        followerProgress: {'mg-track-b-r2': targetIndex},
      });
      const lagUnreported = await mg.runRaftLogCompactionTick();
      assert.equal(lagUnreported.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.PEER_LAGGING,
        '3-replica leader refuses compaction when r3 progress is unreported');

      // Follower with no leader-certified COMPACT_FLOOR never compacts blindly (B1 defense).
      mg.raft = wrapStatus({
        role: RAFT_ROLE.FOLLOWER,
        peers: [{replicaIdentity: 'mg-track-b-r1'}, {replicaIdentity: 'mg-track-b-r3'}],
      });
      const followerUncertified = await mg.runRaftLogCompactionTick();
      assert.equal(followerUncertified.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY,
        'follower without leader-certified COMPACT_FLOOR never compacts blindly');

      // Once all 3 peers advance to baseApplied + 505, leader compacts to 505 and proposes
      // COMPACT_FLOOR(505) through consensus so followers learn the exact safe floor.
      mg.raft = wrapStatus({
        role: RAFT_ROLE.LEADER,
        peers: [{replicaIdentity: 'mg-track-b-r2'}, {replicaIdentity: 'mg-track-b-r3'}],
        followerProgress: {
          'mg-track-b-r2': targetIndex,
          'mg-track-b-r3': baseApplied + 505,
        },
      });
      const intervalMs = MESSAGE_GROUP_COMPACTION_DEFAULT.INTERVAL_MS;
      clock.advance(intervalMs - 1);
      assert.equal(mg.raftLogCompactionInFlight, null, 'the clock has not reached the interval');
      clock.advance(1);
      const scheduledPass = mg.raftLogCompactionInFlight;
      assert.ok(scheduledPass, 'the replica clock starts log compaction when the interval elapses');
      const boundedTick = await settleVirtualMaintenance(clock, scheduledPass);
      assert.equal(boundedTick.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.COMPACTED);
      assert.equal(boundedTick.compactedIndex, baseApplied + 505,
        '3-replica leader compacts only through min(followerProgress)');
      assert.equal(proposedCommands.length, 1, 'leader proposes COMPACT_FLOOR for followers');
      assert.deepEqual(proposedCommands[0], {
        type: MESSAGE_GROUP_COMMAND_TYPE.COMPACT_FLOOR,
        safeCompactIndex: baseApplied + 505,
      });

      // Applying the committed COMPACT_FLOOR advances certifiedCompactFloorIndex monotonically,
      // allowing a follower to compact strictly up to the certified floor and no further.
      mg.applyCommittedEntry({
        index: targetIndex,
        term: status.term,
        command: {
          type: MESSAGE_GROUP_COMMAND_TYPE.COMPACT_FLOOR,
          safeCompactIndex: baseApplied + 518,
        },
      });
      assert.equal(mg.certifiedCompactFloorIndex, baseApplied + 518);
      mg.raft = wrapStatus({
        role: RAFT_ROLE.FOLLOWER,
        peers: [{replicaIdentity: 'mg-track-b-r1'}, {replicaIdentity: 'mg-track-b-r3'}],
      });
      const maintenanceTimers = clock.pendingTimerCount();
      const followerPass = mg.runRaftLogCompactionTick({entryThreshold: 10, deleteChunkSize: 5});
      assert.equal(clock.pendingTimerCount(), maintenanceTimers + 1,
        'the service schedules its next log deletion chunk on the replica clock');
      const pendingFollowerRows = mg.db.prepare(
        'SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ? AND log_index <= ?',
      ).get('mg-track-b', baseApplied + 518).n;
      assert.equal(pendingFollowerRows, 8, 'only the first chunk commits before clock advancement');
      const followerCertified = await settleVirtualMaintenance(
        clock, followerPass,
      );
      assert.equal(followerCertified.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.COMPACTED);
      assert.equal(followerCertified.compactedIndex, baseApplied + 518,
        'follower compacts strictly to leader-certified COMPACT_FLOOR');

      // Restore lone-replica status with explicit requiredReplicaCount=1 and finish drain.
      let portClosing = false;
      let logRowsAtClose;
      const closingPort = {
        ...origRaft,
        close: () => {
          portClosing = true;
          logRowsAtClose = mg.db.prepare(
            'SELECT log_index, term, entry_type, data FROM _raft_rs_log WHERE group_id = ?',
          ).all('mg-track-b');
          return origRaft.close();
        },
      };
      mg.raft = closingPort;
      const workerStarted = Promise.withResolvers();
      const workerFinished = Promise.withResolvers();
      const lastPass = mg.runRaftLogCompactionTick({
        runWorkerTask: async (...args) => {
          workerStarted.resolve();
          await workerFinished.promise;
          return runSnapshotWorkerTask(...args);
        },
        entryThreshold: 1,
        requiredReplicaCount: 1,
      });
      let closing;
      try {
        const workerArrived = Promise.race([workerStarted.promise, lastPass.then(() => {
          throw new Error('compaction settled before the checkpoint worker ran');
        })]);
        await settleVirtualMaintenance(clock, workerArrived);
        clock.advance(intervalMs);
        assert.equal(mg.raftLogCompactionInFlight, lastPass);
        const duplicate = await mg.runRaftLogCompactionTick();
        assert.equal(duplicate.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.ALREADY_IN_FLIGHT);
        closing = mg.shutdown();
        assert.equal(mg.raftLogCompactionTimer, null);
        assert.equal(mg.raft, closingPort);
        assert.equal(portClosing, false, 'port close waits for the active compaction pass');
        assert.ok(mg.db.open, 'database stays open until compaction settles');
        const remainingRows = mg.db.prepare(
          'SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ? AND log_index <= ?',
        ).get('mg-track-b', targetIndex).n;
        assert.equal(remainingRows, 0, 'all compacted mg-* _raft_rs_log rows drained');
      } finally {
        workerFinished.resolve();
      }
      const finalTick = await lastPass;
      assert.equal(finalTick.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.COMPACTED);
      assert.equal(finalTick.compactedIndex, targetIndex);
      await closing;
      assert.equal(portClosing, true);
      assert.deepEqual(logRowsAtClose, [], 'all group log rows are drained before consensus closes');
      assert.equal(mg.db, null);
      assert.equal(mg.raft, null);
      const sizeAfter = fs.statSync(dbPath).size;
      assert.ok(sizeAfter < sizeBefore * 0.5,
        `mg-*.db physically shrank after compaction (${sizeBefore} -> ${sizeAfter})`);
    } finally {
      await settleVirtualMaintenance(clock, mg.shutdown());
    }

    // Reopen MessageGroupService from compacted database and verify it resumes cleanly.
    const restarted = openMg();
    const realIntervalMs = 10;
    restarted.raftLogCompactionIntervalMs = realIntervalMs;
    const scheduledTick = Promise.withResolvers();
    const realClock = restarted.timeSource;
    const scheduleInterval = realClock.setInterval.bind(realClock);
    let firings = 0;
    realClock.setInterval = (callback, intervalMs) => scheduleInterval(() => {
      firings += 1;
      callback();
      scheduledTick.resolve(restarted.raftLogCompactionInFlight);
    }, intervalMs);
    try {
      await restarted.initialize();
      assert.equal(restarted.raftLogCompactionTimer.handle.hasRef(), false);
      const restartedStatus = restarted.raft.readStatus();
      assert.equal(restartedStatus.role, RAFT_ROLE.LEADER);
      assert.ok(restartedStatus.appliedIndex >= 520);
      const deadline = setTimeout(() => {
        scheduledTick.reject(new Error('the real replica clock never fired its compaction timer'));
      }, 1000);
      try {
        const realTick = await scheduledTick.promise;
        assert.equal(realTick.outcome, MESSAGE_GROUP_COMPACTION_OUTCOME.NOT_READY);
      } finally {
        clearTimeout(deadline);
      }
    } finally {
      await restarted.shutdown();
    }
    const firingsAtShutdown = firings;
    assert.ok(firingsAtShutdown > 0);
    await delay(3 * realIntervalMs);
    assert.equal(firings, firingsAtShutdown, 'closing the replica cancels its real clock interval');
  });

  it('6. interleaves Scenario B table chunks round-robin with bit-for-bit identical digest and runs focused adaptation benchmark helper cleanly', async (t) => {
    const ds = createStreamingScenarioBV3Dataset({
      profileId: 'b0-lab-partitioned-v3',
      entityCount: 32,
      seed: 20261130,
    });
    const verification = ds.computeStreamingVerification({chunkRowBound: 16});
    const chunks = [...streamScenarioBProfileTables({
      profileConfig: ds.profileConfig,
      seed: 20261130,
      chunkRowBound: 16,
    })];
    const firstDimFour = chunks.slice(0, 4).map((c) => c.sqlTable);
    assert.deepEqual(
      new Set(firstDimFour),
      new Set(['accounts', 'merchants', 'devices', 'related_accounts']),
      'first 4 chunks interleave all 4 dimension tables concurrently',
    );
    const firstEventIdx = chunks.findIndex((c) => c.isEventTable);
    assert.ok(firstEventIdx >= 4);
    const firstEventFour = chunks.slice(firstEventIdx, firstEventIdx + 4).map((c) => c.sqlTable);
    assert.deepEqual(
      new Set(firstEventFour),
      new Set(['account_events', 'merchant_events', 'device_events', 'related_account_events']),
      'event chunks interleave all 4 event tables round-robin across 4 partition leaders',
    );
    assert.equal(verification.totalRows, ds.tableStats.totalRows);
    assert.equal(verification.datasetDigest.length, 64);

    // Verify large-partition-adaptation-benchmark helper end-to-end against a local SQLite DB.
    const profile50 = resolveLargePartitionBenchmarkProfile(
      LARGE_PARTITION_BENCHMARK_TIER.TIER_50MB,
    );
    assert.equal(profile50.replicationFactor, 3);
    assert.ok(profile50.targetLogicalBytes >= 50 * 1024 * 1024);

    const smallProfile = resolveLargePartitionBenchmarkProfile({
      tier: LARGE_PARTITION_BENCHMARK_TIER.TIER_50MB,
      rowCount: 300,
      payloadBytesPerRow: 256,
      splitStorageThresholdBytes: 64 * 1024,
      expectedMinPartitionsAfterSplit: 2,
    });
    const expected = computeLargePartitionExpectedDigest(smallProfile);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'track-b-bench-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const dbPath = path.join(dir, 'bench.db');
    const db = new Database(dbPath);
    t.after(() => {
      if (db.open) db.close();
    });
    db.pragma(REPLICA_DB_PRAGMA.AUTO_VACUUM);
    db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);

    const executeSql = async (sql, params = []) => {
      if (/^\s*SELECT/iu.test(sql)) {
        return {rows: db.prepare(sql).all(...params)};
      }
      if (params.length > 0) {
        db.prepare(sql).run(...params);
      } else {
        db.exec(sql);
      }
      return {rows: []};
    };

    const report = await runLargePartitionAdaptationBenchmark({
      profile: smallProfile,
      dialect: 'sqlite',
      executeSql,
      chunkRows: 64,
      pageSize: 50,
      foregroundProbeIntervalMs: 5,
      queryClusterPartitions: async () => [
        {partitionId: 'p-left', status: 'active', transitionState: 'none'},
        {partitionId: 'p-right', status: 'active', transitionState: 'none'},
      ],
      collectReplicaDbPaths: async () => [dbPath],
    });
    assert.equal(report.readback.verified, true);
    assert.equal(report.readback.observedSha256, expected.datasetSha256);
    assert.equal(report.readback.observedRowCount, 300);
    assert.equal(report.splitSettlement.settled, true);
    assert.equal(report.storageCensus.replicaCount, 1);
    assert.ok(report.storageCensus.totals.userTableBytes > 0);
    const census = collectSqliteDbstatStorageCensus([dbPath]);
    assert.equal(census.replicaCount, 1);
  });
});
