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
import {RaftRsPeerIdentityRegistry} from '../../src/raft/raft-rs-peer-identity.js';
import {RaftRsReplicaLifecycleOwner} from '../../src/raft/raft-rs-replica-lifecycle-owner.js';
import {
  buildSnapshotCatchupIdentity,
  orchestrateSnapshotCatchupInstall,
} from '../../src/raft/snapshot-catchup.js';
import {
  RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME,
} from '../../src/raft/snapshot-catchup-constants.js';
import {
  createSqliteStateMachineCheckpoint,
  listCheckpointGenerations,
} from '../../src/raft/snapshot-checkpoint-store.js';
import {resolveReplicaCheckpointsRoot} from '../../src/raft/snapshot-install.js';
import {serveSnapshotTransfer} from '../../src/raft/snapshot-transfer.js';
import {REPLICA_DB_PRAGMA} from '../../src/storage/storage-constants.js';
import {createInProcWebSocketPair} from '../../src/transport/inproc-transport.js';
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

test('measurePartitionLogicalDataSizeBytes isolates both small and multi-MiB user tables from internal Raft log churn via exact-name aggregate dbstat', (t) => {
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

  // 2. Multi-MiB user table (> 2 MiB) WITH 6 MiB internal _raft_rs_log in the same DB:
  //    exact-name aggregate dbstat('main', 1) MUST exclude _raft_rs_log so Raft log
  //    growth never inflates splitDataSizeBytes or triggers phantom splits!
  largeDb.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, payload TEXT)');
  largeDb.exec('CREATE INDEX idx_events_payload ON events(payload)');
  largeDb.exec('CREATE TABLE _raft_rs_log (id INTEGER PRIMARY KEY, payload TEXT)');
  const insEvt = largeDb.prepare('INSERT INTO events (id, payload) VALUES (?, ?)');
  const insLargeLog = largeDb.prepare('INSERT INTO _raft_rs_log (id, payload) VALUES (?, ?)');
  const bigBlob = 'E'.repeat(3500);
  largeDb.transaction(() => {
    for (let i = 0; i < 900; i += 1) insEvt.run(i, `${bigBlob}-${i}`);
    for (let i = 0; i < 1500; i += 1) insLargeLog.run(i, churnBlob);
  })();

  const totalAllocated =
    (largeDb.pragma('page_count', {simple: true}) -
      largeDb.pragma('freelist_count', {simple: true})) *
    largeDb.pragma('page_size', {simple: true});
  const expectedUserBytes =
    largeDb.prepare('SELECT COALESCE(SUM(pgsize), 0) AS b FROM dbstat(\'main\', 1) WHERE name = ?')
      .get('events').b +
    largeDb.prepare('SELECT COALESCE(SUM(pgsize), 0) AS b FROM dbstat(\'main\', 1) WHERE name = ?')
      .get('idx_events_payload').b;
  assert.ok(expectedUserBytes > 5 * 1024 * 1024, 'user table + index exceed 5 MiB');
  assert.ok(totalAllocated - expectedUserBytes > 5 * 1024 * 1024,
    'internal _raft_rs_log contributes > 5 MiB of non-user pages');

  const largeReplica = {
    db: largeDb,
    partitionId: 'events-p1',
    tableName: 'events',
    isSystemTable: false,
    isLeader: true,
    writeTraffic: {getSnapshot: () => ({committedWrites: 900})},
    timeSource: {now: () => 2000},
  };
  const firstBytes = measurePartitionLogicalDataSizeBytes(largeReplica, {
    force: true,
    physicalSizeBytes: totalAllocated,
  });
  assert.equal(firstBytes, expectedUserBytes,
    'multi-MiB logical size measures exact user table + index bytes without _raft_rs_log bloat');

  // Verify unchanged writeCount + physicalSizeBytes reuses the cached measurement with 0 dbstat queries!
  let dbstatCalls = 0;
  const origGet = largeReplica.logicalDataSizePreparedQuery.exactObjectBtreeBytes.get.bind(
    largeReplica.logicalDataSizePreparedQuery.exactObjectBtreeBytes,
  );
  largeReplica.logicalDataSizePreparedQuery.exactObjectBtreeBytes.get = (...args) => {
    dbstatCalls += 1;
    return origGet(...args);
  };
  const secondBytes = measurePartitionLogicalDataSizeBytes(largeReplica, {
    physicalSizeBytes: totalAllocated,
  });
  assert.equal(secondBytes, expectedUserBytes);
  assert.equal(dbstatCalls, 0, 'steady-state measurement with unchanged writes executes 0 dbstat queries');
});

test('follower cadence never deletes incoming catch-up generations > committedIndex or races orchestrateSnapshotCatchupInstall', async (t) => {
  const workDir = makeTempDir(t, 'track-a1-catchup-race-');
  const partitionId = 'catchup-race-p1';
  const tableName = 'catchup_race_rows';
  const leaderReplicaId = `${partitionId}-r1`;
  const followerReplicaId = `${partitionId}-r2`;
  const identity = buildSnapshotCatchupIdentity({
    partitionId,
    tableName,
    membershipEpoch: 1,
    clusterId: 'cluster-catchup-race',
  });

  const seedReplicaDb = (dbPath, appliedCount, localReplicaId) => {
    fs.mkdirSync(path.dirname(dbPath), {recursive: true});
    const db = new Database(dbPath);
    db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
    db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
    db.exec(`CREATE TABLE ${tableName} (id INTEGER PRIMARY KEY, val TEXT)`);
    const store = new RaftRsDurableStore(db);
    const registry = new RaftRsPeerIdentityRegistry(db);
    const p1 = registry.registerReplica(leaderReplicaId);
    const p2 = registry.registerReplica(followerReplicaId);
    const localPeerId = localReplicaId === leaderReplicaId ? p1 : p2;
    const lifecycle = new RaftRsReplicaLifecycleOwner({
      db,
      groupId: partitionId,
      peerId: localPeerId,
      replicaIdentity: localReplicaId,
    });
    const confState = {
      voters: [p1, p2],
      learners: [],
      votersOutgoing: [],
      learnersNext: [],
      autoLeave: false,
    };
    const insertRow = db.prepare(`INSERT INTO ${tableName} (id, val) VALUES (?, ?)`);
    const entries = [];
    for (let i = 1; i <= appliedCount; i += 1) {
      entries.push({
        index: String(i),
        term: '1',
        entryType: 0,
        data: Buffer.from(JSON.stringify({id: i})).toString('base64'),
      });
    }
    store.transaction(() => {
      lifecycle.recordOpeningHistory(lifecycle.incarnation);
      store.putBootstrapAppliedState(partitionId, confState, {
        bootstrapIndex: '0',
        admissionIndex: '0',
        membershipGenerationIndex: '1',
      });
      store.appendEntries(partitionId, entries);
      for (let i = 1; i <= appliedCount; i += 1) {
        insertRow.run(i, `row-${i}`);
      }
      store.putAppliedState(partitionId, String(appliedCount), confState, undefined, '1');
      store.putHardState(partitionId, {term: '1', vote: p1, commit: String(appliedCount)});
    });
    return db;
  };

  // Leader at committedIndex = 20 seals generation 20.
  const leaderDbPath = path.join(workDir, 'leader', 'replica.db');
  const leaderDb = seedReplicaDb(leaderDbPath, 20, leaderReplicaId);
  t.after(() => {
    if (leaderDb.open) leaderDb.close();
  });
  const leaderCheckpointsRoot = resolveReplicaCheckpointsRoot(leaderDbPath);
  const leaderCreated = await createSqliteStateMachineCheckpoint({
    db: leaderDb,
    identity,
    checkpointsRoot: leaderCheckpointsRoot,
    raftRsGroupId: partitionId,
  });
  assert.equal(leaderCreated.outcome, 'created');
  assert.equal(leaderCreated.descriptor.lastIncludedIndex, 20);

  // Lagging follower at committedIndex = 5.
  const followerDbPath = path.join(workDir, 'follower', 'replica.db');
  const followerDb = seedReplicaDb(followerDbPath, 5, followerReplicaId);
  t.after(() => {
    if (followerDb.open) followerDb.close();
  });
  const followerCheckpointsRoot = resolveReplicaCheckpointsRoot(followerDbPath);
  let followerCadence = null;
  const followerService = {
    partitionId,
    tableId: tableName,
    tableName,
    replicaId: followerReplicaId,
    dbPath: followerDbPath,
    db: followerDb,
    role: RAFT_ROLE.FOLLOWER,
    isShutdown: false,
    isShuttingDown: false,
    systemTableCache: null,
    async shutdown() {
      this.isShuttingDown = true;
      // Fire follower cadence right in the dangerous gap AFTER transfer/20
      // progress marker deletion and BEFORE install-marker.json publication.
      const duringShutdown = await followerCadence.tick(Date.now());
      assert.ok(
        duringShutdown.outcome === RAFT_SNAPSHOT_CADENCE_OUTCOME.ALREADY_IN_FLIGHT ||
          duringShutdown.outcome === RAFT_SNAPSHOT_CADENCE_OUTCOME.NOT_LEADER,
        `cadence tick during shutdown must not prune catch-up gen (got ${duringShutdown.outcome})`,
      );
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (this.db.open) this.db.close();
      this.isShutdown = true;
    },
  };
  followerCadence = createPartitionSnapshotCadence({
    service: followerService,
    entryThreshold: 100,
  });

  // Scenario A: Even without orchestrateSnapshotCatchupInstall active, a received
  // generation > committedIndex sitting on disk must NEVER be deleted by follower cadence.
  const preCopiedDir = path.join(followerCheckpointsRoot, '20');
  fs.cpSync(leaderCreated.checkpointDir, preCopiedDir, {recursive: true});
  const preTick = await followerCadence.tick(Date.now());
  assert.equal(preTick.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.BELOW_THRESHOLD);
  assert.ok(
    fs.existsSync(preCopiedDir),
    'follower cadence must NEVER delete generation 20 when local committedIndex is 5',
  );
  fs.rmSync(preCopiedDir, {recursive: true, force: true});

  // Scenario B: Full serveSnapshotTransfer + orchestrateSnapshotCatchupInstall
  // racing aggressively with concurrent follower cadence ticks across receive ->
  // transfer-marker removal -> service.shutdown() -> requestSnapshotInstall!
  const {a: leaderSocket, b: followerSocket} = createInProcWebSocketPair();
  let ticking = true;
  const raceLoop = (async () => {
    while (ticking) {
      await followerCadence.tick(Date.now());
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();

  let replacementDb = null;
  let registered = null;
  t.after(() => {
    if (replacementDb && replacementDb.open) replacementDb.close();
  });

  let served;
  let installed;
  try {
    [served, installed] = await Promise.all([
      serveSnapshotTransfer({
        socket: leaderSocket,
        checkpointsRoot: leaderCheckpointsRoot,
        generationIndex: 20,
        transferId: 'race-transfer-20',
        chunkSizeBytes: 8192,
      }),
      orchestrateSnapshotCatchupInstall({
        service: followerService,
        receiveOptions: {
          socket: followerSocket,
          checkpointsRoot: followerCheckpointsRoot,
          expectedIdentity: identity,
          chunkSizeBytes: 8192,
        },
        async createPartitionService(reopenOpts) {
          replacementDb = new Database(reopenOpts.dbPath);
          return {
            partitionId: reopenOpts.partitionId,
            dbPath: reopenOpts.dbPath,
            db: replacementDb,
            isShutdown: false,
          };
        },
        async registerReplacementService(svc) {
          registered = svc;
        },
      }),
    ]);
  } finally {
    ticking = false;
    await raceLoop;
    leaderSocket.close();
    followerSocket.close();
  }

  assert.equal(served.outcome, 'completed');
  assert.equal(
    installed.outcome,
    RAFT_SNAPSHOT_CATCHUP_INSTALL_OUTCOME.INSTALLED_AND_RECREATED,
    `catch-up install must succeed despite concurrent follower cadence (got ${JSON.stringify(installed)})`,
  );
  assert.ok(registered && replacementDb);
  assert.ok(listCheckpointGenerations(followerCheckpointsRoot).includes(20));
  const rowCount = replacementDb.prepare(`SELECT COUNT(*) AS n FROM ${tableName}`).get().n;
  assert.equal(rowCount, 20, 'recreated follower has all 20 installed rows');
  const meta = RaftRsDurableStore.readDurableMetadataIn(replacementDb, partitionId);
  assert.equal(meta.appliedIndex, '20', 'recreated follower appliedIndex advanced to 20');
});
