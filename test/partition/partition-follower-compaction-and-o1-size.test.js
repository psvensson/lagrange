// Discriminating regression tests for Track A1 (partition layer):
//   1. Follower-local log compaction breaks monotonic log/WASM growth and
//      eliminates the leadership-hopping poison pill when leadership moves to
//      a follower; mirror retention barriers still pin follower compaction.
//   2. `TICK_FAILED` errors in `partition-snapshot-cadence.js` are explicitly
//      logged (zero silent catch swallowing).
//   3. `measurePartitionLogicalDataSizeBytes` isolates small dimension tables
//      from heavy internal churn AND switches to O(1) header pragmas
//      `(page_count - freelist_count) * page_size` with 0 dbstat queries once
//      a user table exceeds the small-table ceiling.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import Database from 'better-sqlite3';

import {LoggingService} from '../../src/logging/logging-service.js';
import {
  RAFT_SNAPSHOT_CADENCE_OUTCOME,
  createPartitionSnapshotCadence,
} from '../../src/partition/partition-snapshot-cadence.js';
import {
  measurePartitionLogicalDataSizeBytes,
} from '../../src/partition/partition-service-size-cadence.js';
import {
  applyMirrorRetentionCustodyCommand,
} from '../../src/partition/partition-committed-statement-outcome.js';
import {
  MIRROR_CUSTODY_FORMAT,
  PARTITION_COMMITTED_STATEMENT_OUTCOME_SQL,
} from '../../src/partition/partition-committed-statement-outcome-constants.js';
import {PARTITION_SERVICE_OPERATION} from '../../src/partition/partition-service-constants.js';
import {WORKFLOW_FAMILY} from '../../src/partition/partition-constants.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RAFT_LEADERSHIP_TRANSFER_SUCCESSOR} from '../../src/raft/raft-operation-port-constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {REPLICA_DB_PRAGMA} from '../../src/storage/storage-constants.js';
import {PartitionNodeCluster} from '../raft/raft-rs-backend/partition-node-cluster.js';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('follower-local compaction bounds follower _raft_rs_log and WASM MemStorage via compact_log and survives leadership handoff', async (t) => {
  const partitionId = 'follower-compact-p1';
  const replicaIds = [`${partitionId}-r1`, `${partitionId}-r2`, `${partitionId}-r3`];
  const cluster = new PartitionNodeCluster({
    partitionId,
    replicaIds,
    wrapDatabase: (_id, db) => {
      db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
      db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
      return db;
    },
  });
  t.after(() => {
    cluster.dispose();
  });

  assert.ok(cluster.settle(() => cluster.leaderReplicaId() !== null));
  const leaderId = cluster.leaderReplicaId();
  const followerId = replicaIds.find((id) => id !== leaderId);
  assert.ok(followerId);

  // Replicate 8 entries so all 3 replicas apply them.
  for (let i = 1; i <= 8; i += 1) {
    assert.equal(cluster.propose(leaderId, `entry-${i}`).result.outcome, 'CORE_OK');
  }
  assert.ok(cluster.settle(() =>
    replicaIds.every((id) => cluster.replica(id).appliedCommands.length === 8)));

  const followerReplica = cluster.replica(followerId);
  const followerLogBefore = followerReplica.db.prepare(
    'SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ?',
  ).get(partitionId).n;
  assert.ok(followerLogBefore >= 8, 'follower has >= 8 uncompacted log rows before cadence');

  const followerService = {
    partitionId,
    tableId: 'follower_compact',
    tableName: 'follower_compact',
    dbPath: followerReplica.db.name,
    db: followerReplica.db,
    role: RAFT_ROLE.FOLLOWER,
    isShutdown: false,
    systemTableCache: null,
  };
  const cadence = createPartitionSnapshotCadence({
    service: followerService,
    entryThreshold: 5,
  });

  // Follower ticks cadence while remaining a FOLLOWER -> checkpoints & compacts locally!
  const tickResult = await cadence.tick(Date.now());
  assert.equal(tickResult.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED,
    `follower compaction must succeed (got ${JSON.stringify(tickResult)})`);
  assert.ok(tickResult.compactedUpToIndex >= 8);
  const followerLogAfter = followerReplica.db.prepare(
    'SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ?',
  ).get(partitionId).n;
  assert.equal(followerLogAfter, 0, 'follower _raft_rs_log compacted cleanly');

  // Next Raft turn on the follower syncs WASM MemStorage via `compact_log` (never `seed_storage`).
  const opMark = cluster.coreEntries.length;
  cluster.node(followerId).tick();
  const syncOps = cluster.coreEntries.slice(opMark).map((entry) => entry.operation);
  assert.ok(syncOps.includes('compact_log'),
    `follower syncs compacted boundary into WASM MemStorage via compact_log (saw: ${syncOps.join(',')})`);
  assert.equal(syncOps.includes('seed_storage'), false,
    'follower never calls seed_storage');

  // Leadership transfer to the compacted follower succeeds and commits new writes cleanly
  // (proving no leadership-hopping poison pill).
  cluster.node(leaderId).transferLeadership({
    successor: RAFT_LEADERSHIP_TRANSFER_SUCCESSOR.NAMED,
    replicaIdentity: followerId,
  });
  assert.ok(cluster.settle(() => cluster.leaderReplicaId() === followerId, {rounds: 200}),
    'compacted follower assumes leadership cleanly');
  assert.equal(cluster.propose(followerId, 'after-follower-compaction').result.outcome, 'CORE_OK');
  assert.ok(cluster.settle(() =>
    replicaIds.every((id) =>
      cluster.replica(id).appliedCommands.includes('after-follower-compaction'))));
});

test('follower compaction respects active mirror retention barrier and TICK_FAILED logs explicitly', async (t) => {
  const workDir = makeTempDir(t, 'track-a1-cadence-');
  const dbPath = path.join(workDir, 'replica.db');
  const partitionId = 'barrier-p1';
  const db = new Database(dbPath);
  t.after(() => {
    if (db.open) db.close();
  });

  // 1. Verify TICK_FAILED explicitly logs via LoggingService (never silently swallowed).
  const errorLogs = [];
  const loggingService = LoggingService.getInstance();
  const origForSubsystem = loggingService.forSubsystem.bind(loggingService);
  const logMock = t.mock.method(loggingService, 'forSubsystem', (subsystem) => {
    const subLogger = origForSubsystem(subsystem);
    if (subsystem !== 'raft-snapshot-cadence') return subLogger;
    return {
      ...subLogger,
      error(msg, fields) {
        errorLogs.push({msg, fields});
      },
    };
  });
  const brokenService = {
    partitionId,
    tableName: 'barrier_rows',
    dbPath,
    db: {
      open: true,
      prepare() {
        throw new Error('simulated sqlite prepare crash');
      },
    },
    role: RAFT_ROLE.FOLLOWER,
    isShutdown: false,
  };
  const brokenCadence = createPartitionSnapshotCadence({service: brokenService});
  const failed = await brokenCadence.tick(Date.now());
  logMock.mock.restore();
  assert.equal(failed.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.TICK_FAILED);
  assert.equal(errorLogs.length, 1, 'TICK_FAILED must log explicitly via LoggingService');
  assert.match(errorLogs[0].fields.error, /simulated sqlite prepare crash/);

  // 2. Verify follower respects mirror retention barrier at index 0.
  new RaftRsDurableStore(db);
  db.exec(PARTITION_COMMITTED_STATEMENT_OUTCOME_SQL.CREATE_TABLE);
  db.exec('CREATE TABLE barrier_rows (id INTEGER PRIMARY KEY)');
  const {RaftRsPeerIdentityRegistry} = await import('../../src/raft/raft-rs-peer-identity.js');
  const p1 = new RaftRsPeerIdentityRegistry(db).registerReplica(`${partitionId}-r1`);
  const confState = {
    voters: [p1], learners: [], votersOutgoing: [], learnersNext: [], autoLeave: false,
  };
  const store = new RaftRsDurableStore(db);
  store.transaction(() => {
    store.putBootstrapAppliedState(partitionId, confState, {
      bootstrapIndex: '0', admissionIndex: '0', membershipGenerationIndex: '0',
    });
    store.appendEntries(partitionId, [1, 2, 3, 4].map((idx) => ({
      index: String(idx), term: '1', entryType: 0, data: null,
    })));
    store.putAppliedState(partitionId, '4', confState, undefined, '1');
    store.putHardState(partitionId, {term: '1', vote: p1, commit: '4'});
  });

  const followerService = {
    partitionId,
    tableName: 'barrier_rows',
    dbPath,
    db,
    role: RAFT_ROLE.FOLLOWER,
    isShutdown: false,
    replicaId: `${partitionId}-r1`,
    systemTableCache: null,
    emit() {},
    resolveCommittedWrite() {},
  };
  applyMirrorRetentionCustodyCommand(followerService, {
    index: 4,
    afterCommit() {},
    command: {
      type: PARTITION_SERVICE_OPERATION.MIRROR_RETENTION_CUSTODY,
      action: 'PIN',
      entryId: 'pin-follower-barrier',
      partitionId,
      timestamp: '1',
      proposedBy: 'peer-r2',
      proposedAt: 1,
      custody: {
        format: MIRROR_CUSTODY_FORMAT,
        barrierIndex: 0,
        workflowId: 'wf-follower-pin',
        workflowAttempt: 1,
        workflowFenceToken: 1,
        targetPartitionVersion: 2,
        family: WORKFLOW_FAMILY.SPLIT,
      },
    },
  });
  const barrierCadence = createPartitionSnapshotCadence({
    service: followerService,
    entryThreshold: 2,
  });
  const pinnedResult = await barrierCadence.tick(Date.now());
  assert.equal(pinnedResult.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.CHECKPOINTED,
    'mirror retention barrier at 0 keeps follower log uncompacted even after checkpointing');
  assert.equal(Number(RaftRsDurableStore.readSnapshotIndexIn(db, partitionId)), 0);
});

test('measurePartitionLogicalDataSizeBytes isolates small tables from internal churn and uses O(1) header pragmas for large tables', (t) => {
  const workDir = makeTempDir(t, 'track-a1-size-');
  const smallDb = new Database(path.join(workDir, 'small.db'));
  const largeDb = new Database(path.join(workDir, 'large.db'));
  t.after(() => {
    if (smallDb.open) smallDb.close();
    if (largeDb.open) largeDb.close();
  });

  // 1. Small user table + 4 MiB internal Raft/churn table: logical size stays exact (< 128 KiB).
  smallDb.exec('CREATE TABLE accounts (id TEXT PRIMARY KEY, tier TEXT)');
  smallDb.exec('CREATE TABLE _raft_rs_log (id INTEGER PRIMARY KEY, payload TEXT)');
  const insAcc = smallDb.prepare('INSERT INTO accounts (id, tier) VALUES (?, ?)');
  const insLog = smallDb.prepare('INSERT INTO _raft_rs_log (id, payload) VALUES (?, ?)');
  const churnBlob = 'C'.repeat(4096);
  smallDb.transaction(() => {
    for (let i = 0; i < 500; i += 1) insAcc.run(`acc-${i}`, 'std');
    for (let i = 0; i < 1000; i += 1) insLog.run(i, churnBlob);
  })();

  const smallReplica = {
    db: smallDb,
    partitionId: 'accounts-p1',
    tableName: 'accounts',
    isSystemTable: false,
    isLeader: true,
    timeSource: {now: () => 1000},
  };
  const smallBytes = measurePartitionLogicalDataSizeBytes(smallReplica, {force: true});
  assert.ok(smallBytes > 0 && smallBytes < 128 * 1024,
    `small user table bytes (${smallBytes}) excludes 4 MiB _raft_rs_log churn`);
  assert.equal(smallReplica.logicalDataSizeMeasurement.useHeaderPragmas, false);

  // 2. Multi-MiB user table (> 512 pages = > 2 MiB): switches to O(1) header pragmas
  //    `(page_count - freelist_count) * page_size` with 0 dbstat queries on subsequent calls!
  largeDb.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, payload TEXT)');
  const insEvt = largeDb.prepare('INSERT INTO events (id, payload) VALUES (?, ?)');
  const bigBlob = 'E'.repeat(3500);
  largeDb.transaction(() => {
    for (let i = 0; i < 900; i += 1) insEvt.run(i, bigBlob);
  })();

  const expectedAllocated =
    (largeDb.pragma('page_count', {simple: true}) -
      largeDb.pragma('freelist_count', {simple: true})) *
    largeDb.pragma('page_size', {simple: true});
  assert.ok(expectedAllocated > 2 * 1024 * 1024, 'large table exceeds 2 MiB probe ceiling');

  const largeReplica = {
    db: largeDb,
    partitionId: 'events-p1',
    tableName: 'events',
    isSystemTable: false,
    isLeader: true,
    timeSource: {now: () => 2000},
  };
  const firstBytes = measurePartitionLogicalDataSizeBytes(largeReplica, {force: true});
  assert.equal(firstBytes, expectedAllocated);
  assert.equal(largeReplica.logicalDataSizeMeasurement.useHeaderPragmas, true,
    'large table transitions to O(1) header-pragma mode');

  // Verify subsequent forced measurements NEVER execute dbstat again!
  let dbstatCalls = 0;
  const origGet = largeReplica.logicalDataSizePreparedQuery.boundedBtreeBytes.get.bind(
    largeReplica.logicalDataSizePreparedQuery.boundedBtreeBytes,
  );
  largeReplica.logicalDataSizePreparedQuery.boundedBtreeBytes.get = (...args) => {
    dbstatCalls += 1;
    return origGet(...args);
  };
  const secondBytes = measurePartitionLogicalDataSizeBytes(largeReplica, {force: true});
  assert.equal(secondBytes, expectedAllocated);
  assert.equal(dbstatCalls, 0, 'steady-state large-table measurement executes 0 dbstat queries (pure O(1))');
});
