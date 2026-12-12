// Discriminating regression tests for Track A1:
//   1. Off-thread/streaming snapshot checkpoint, verification, and install
//      (zero whole-file fs.readFileSync on payload.db, bounded event-loop lag,
//      O(1) incremental max_committed_hlc without _raft_rs_log scan, chunked
//      _raft_rs_log deletion + crash-safe restart filter).
//   2. WASM `compact_log` primitive (partial suffix, full-log empty suffix,
//      tagged refusal out-of-range, bounded WASM linear memory under repeated
//      compaction, and O(1) syncCompactedStorage without seed_storage).
//   3. `snapshot-transfer-receiver` async chunked writes with bounded
//      durability flush intervals + cancel flush + serialized per-root
//      lifecycle (zero ENOENT races under concurrent offers/complete/cancel).
//   4. `raft_ready_persist` commit-only fast path (0 synchronous pragma flips)
//      and coalesced/deduplicated LightReady `putCommitIndex`.

import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {test} from 'node:test';

import Database from 'better-sqlite3';

import {HLCTimestamp} from '../../src/hlc/hlc-timestamp.js';
import {getSharedSyncSectionRegistry} from
  '../../src/diagnostics/event-loop-gap-watchdog.js';
import {RAFT_CHURN_SYNC_SECTION} from
  '../../src/diagnostics/raft-churn-sync-sections.js';
import {LoggingService} from '../../src/logging/logging-service.js';
import {VirtualTimeSource, bindTimeSourceScheduling} from '../../src/time/time-source.js';
import {pruneCompactedStatementOutcomeEffectsIn} from
  '../../src/partition/partition-mirror-effect-retention.js';
import {
  RAFT_SNAPSHOT_CADENCE_OUTCOME,
  createPartitionSnapshotCadence,
} from '../../src/partition/partition-snapshot-cadence.js';
import {sha256Digest} from '../../src/runtime/oci-host-agent-durable-files.js';
import {RAFT_COMPACTION_OUTCOME} from '../../src/raft/compaction-policy.js';
import {RAFT_ROLE} from '../../src/raft/constants.js';
import {RaftRsDurableStore} from '../../src/raft/raft-rs-durable-store.js';
import {RAFT_RS_MESSAGE_TYPE} from '../../src/raft/raft-rs-ingress-constants.js';
import {
  compactRaftRsCommittedPrefixAsync,
} from '../../src/raft/raft-rs-snapshot-witness.js';
import {
  RaftRsPeerIdentityRegistry,
  deriveRaftRsPeerId,
} from '../../src/raft/raft-rs-peer-identity.js';
import {
  SNAPSHOT_WORKER_TASK,
  SnapshotIoWorkerHost,
  runSnapshotWorkerTask,
} from '../../src/raft/snapshot-io-worker.js';
import {computeRaftRsMaxCommittedHlc} from
  '../../src/raft/snapshot-application-content.js';
import {
  RAFT_CHECKPOINT_CREATION_OUTCOME,
  RAFT_CHECKPOINT_PAYLOAD_FILE,
  RAFT_CHECKPOINT_VALIDATION_OUTCOME,
  RAFT_RS_CHECKPOINT_REASON,
} from '../../src/raft/snapshot-checkpoint-constants.js';
import {
  createSqliteStateMachineCheckpoint,
  listCheckpointGenerations,
  readCheckpoint,
  readCheckpointAsync,
} from '../../src/raft/snapshot-checkpoint-store.js';
import {
  compactRaftRsCommittedEntriesAsync,
} from '../../src/raft/snapshot-compaction.js';
import {resolveReplicaCheckpointsRoot} from '../../src/raft/snapshot-install.js';
import {
  RAFT_SNAPSHOT_INSTALL_OUTCOME,
} from '../../src/raft/snapshot-install-constants.js';
import {pinCatchupInstallRoot} from '../../src/raft/snapshot-retention.js';
import {
  RAFT_SNAPSHOT_TRANSFER_ACCEPT_OUTCOME,
  RAFT_SNAPSHOT_TRANSFER_CHUNK_OUTCOME,
  RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND,
  RAFT_SNAPSHOT_TRANSFER_OUTCOME,
  RAFT_SNAPSHOT_TRANSFER_PROTOCOL_NAME,
  RAFT_SNAPSHOT_TRANSFER_PROTOCOL_VERSION,
  RAFT_SNAPSHOT_TRANSFER_RESUME_MODE,
} from '../../src/raft/snapshot-transfer-constants.js';
import {
  createSnapshotTransferReceiver,
  snapshotTransferChunkCount,
} from '../../src/raft/snapshot-transfer-receiver.js';
import {
  receiveSnapshotTransfer,
  serveSnapshotTransfer,
} from '../../src/raft/snapshot-transfer.js';
import {REPLICA_DB_PRAGMA} from '../../src/storage/storage-constants.js';
import {createInProcWebSocketPair} from '../../src/transport/inproc-transport.js';
import {PartitionNodeCluster} from './raft-rs-backend/partition-node-cluster.js';
import {raftRsBindingPaths} from './raft-rs-backend/raw-raft-rs-test-core.js';
import {installSealedGeneration} from './snapshot-catchup-fixture.js';

const PARTITION_ID = 'track-a1-p1';
const STATE_TABLE = 'track_a1_rows';
const IDENTITY = Object.freeze({
  clusterId: 'cluster-track-a1',
  raftGroupId: PARTITION_ID,
  entity: Object.freeze({kind: 'partition', id: STATE_TABLE}),
  membershipEpoch: 1,
});

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function seedLargeReplica(db, entryCount, payloadPadBytes = 512) {
  const registry = new RaftRsPeerIdentityRegistry(db);
  const r1 = registry.registerReplica(`${PARTITION_ID}-r1`);
  const r2 = registry.registerReplica(`${PARTITION_ID}-r2`);
  const confState = {
    voters: [r1, r2],
    learners: [],
    votersOutgoing: [],
    learnersNext: [],
    autoLeave: false,
  };
  const store = new RaftRsDurableStore(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ${STATE_TABLE} (id INTEGER PRIMARY KEY, body TEXT)`);
  const insertRow = db.prepare(`INSERT INTO ${STATE_TABLE} (id, body) VALUES (?, ?)`);
  const pad = 'X'.repeat(payloadPadBytes);
  const baseMs = 1750000000000;
  let expectedMaxHlc = null;
  store.transaction(() => {
    store.putBootstrapAppliedState(PARTITION_ID, confState, {
      bootstrapIndex: '0',
      admissionIndex: '0',
      membershipGenerationIndex: '0',
    });
    const entries = [];
    for (let idx = 1; idx <= entryCount; idx += 1) {
      const hlc = new HLCTimestamp(baseMs + idx * 10, idx % 16, 'node-a1').toString();
      expectedMaxHlc = hlc;
      if (idx <= 500) {
        insertRow.run(idx, pad);
      }
      entries.push({
        index: String(idx),
        term: '3',
        entryType: 0,
        data: Buffer.from(JSON.stringify({sql: `row-${idx}`, timestamp: hlc}))
          .toString('base64'),
      });
    }
    store.appendEntries(PARTITION_ID, entries);
    store.putAppliedState(PARTITION_ID, String(entryCount), confState, undefined, '1');
    store.putHardState(PARTITION_ID, {
      term: '3',
      vote: r1,
      commit: String(entryCount),
    });
  });
  return {store, r1, r2, confState, expectedMaxHlc};
}

test('off-thread checkpoint, verification, install, O(1) max_committed_hlc, and chunked compaction perform zero whole-file readFileSync', async (t) => {
  const workDir = makeTempDir(t, 'track-a1-snap-');
  const sourceDbPath = path.join(workDir, 'source.db');
  const checkpointsRoot = path.join(workDir, 'checkpoints');
  const followerDbPath = path.join(workDir, 'follower.db');
  const followerCheckpointsRoot = path.join(workDir, 'follower-checkpoints');

  const sourceDb = new Database(sourceDbPath);
  t.after(() => {
    if (sourceDb.open) sourceDb.close();
  });

  // Seed 4,500 log rows so chunked deletion (chunk size 2,000) spans 3 chunks.
  const ENTRY_COUNT = 4500;
  const {expectedMaxHlc} = seedLargeReplica(sourceDb, ENTRY_COUNT, 4096);

  // Guard: assert ZERO whole-file fs.readFileSync calls against payload.db or follower.db.
  const origReadFileSync = fs.readFileSync;
  const wholeFileReads = [];
  t.mock.method(fs, 'readFileSync', (filePath, ...rest) => {
    const text = String(filePath);
    if (text.endsWith(RAFT_CHECKPOINT_PAYLOAD_FILE) || text.endsWith('.db')) {
      wholeFileReads.push(text);
    }
    return Reflect.apply(origReadFileSync, fs, [filePath, ...rest]);
  });

  // Track event-loop responsiveness while sealing checkpoint off-thread.
  let timerTicks = 0;
  const ticker = setInterval(() => {
    timerTicks += 1;
  }, 5);
  const created = await createSqliteStateMachineCheckpoint({
    db: sourceDb,
    identity: IDENTITY,
    checkpointsRoot,
    raftRsGroupId: PARTITION_ID,
  });
  clearInterval(ticker);

  assert.equal(created.outcome, 'created');
  assert.equal(created.descriptor.lastIncludedIndex, ENTRY_COUNT);
  assert.equal(created.descriptor.maxCommittedHlc, expectedMaxHlc,
    'incremental max_committed_hlc matches exact max without full log scan');
  assert.ok(timerTicks >= 1, 'event loop ticked during off-thread checkpoint sealing');

  // Verify O(1) computeRaftRsMaxCommittedHlc makes 0 queries against _raft_rs_log.
  const origPrepare = Database.prototype.prepare;
  let logScanStatements = 0;
  const prepMock = t.mock.method(Database.prototype, 'prepare', function(sql) {
    if (this === sourceDb && String(sql).includes('_raft_rs_log')) {
      logScanStatements += 1;
    }
    return Reflect.apply(origPrepare, this, [sql]);
  });
  assert.equal(computeRaftRsMaxCommittedHlc(sourceDb, PARTITION_ID), expectedMaxHlc);
  assert.equal(logScanStatements, 0, 'computeRaftRsMaxCommittedHlc reads O(1) applied column without querying _raft_rs_log');
  prepMock.mock.restore();

  // Verify both sync (streaming) and async (off-thread worker) readCheckpoint.
  const syncRead = readCheckpoint({
    checkpointDir: created.checkpointDir,
    expectedIdentity: IDENTITY,
  });
  assert.equal(syncRead.outcome, RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID);
  const asyncRead = await readCheckpointAsync({
    checkpointDir: created.checkpointDir,
    expectedIdentity: IDENTITY,
  });
  assert.equal(asyncRead.outcome, RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID);
  assert.equal(Object.isFrozen(asyncRead), true);

  // Verify chunked async compaction deletes all 4,500 rows across 3 chunks.
  const compacted = await compactRaftRsCommittedEntriesAsync(
    sourceDb,
    PARTITION_ID,
    {toIndex: ENTRY_COUNT, proof: {checkpointDir: created.checkpointDir}},
    pruneCompactedStatementOutcomeEffectsIn,
  );
  assert.equal(compacted.outcome, RAFT_COMPACTION_OUTCOME.COMPACTED);
  assert.equal(compacted.removedEntryCount, ENTRY_COUNT);
  assert.equal(compacted.deletedChunks, 3, '4,500 rows deleted across 3 bounded 2,000-row chunks');
  assert.equal(
    sourceDb.prepare('SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ?')
      .get(PARTITION_ID).n,
    0,
  );

  // Transfer and install onto followerDb using async transfer + off-thread install.
  const {a, b} = createInProcWebSocketPair();
  const [served, received] = await Promise.all([
    serveSnapshotTransfer({
      socket: a,
      checkpointsRoot,
      generationIndex: ENTRY_COUNT,
      transferId: 'track-a1-tx-1',
    }),
    receiveSnapshotTransfer({
      socket: b,
      checkpointsRoot: followerCheckpointsRoot,
      expectedIdentity: IDENTITY,
    }),
  ]);
  assert.equal(served.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.COMPLETED);
  assert.equal(received.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.COMPLETED);

  const installed = await installSealedGeneration({
    replicaDbPath: followerDbPath,
    checkpointsRoot: followerCheckpointsRoot,
    generationIndex: ENTRY_COUNT,
    identity: IDENTITY,
  });
  assert.equal(installed.outcome, RAFT_SNAPSHOT_INSTALL_OUTCOME.INSTALLED);
  assert.deepEqual(wholeFileReads, [],
    'zero whole-file fs.readFileSync calls against payload.db or replica.db across full pipeline');
});

test('WASM compact_log compacts partial and full MemStorage safely and keeps WASM memory bounded', () => {
  const requireBinding = createRequire(import.meta.url);
  const core = requireBinding(raftRsBindingPaths().glue);
  const handle = core.create_node({
    id: '1',
    peers: ['1'],
    learners: [],
    applied: '0',
    electionTick: 10,
    heartbeatTick: 2,
    preVote: false,
    checkQuorum: false,
  });
  try {
    core.campaign(handle);
    const drain = () => {
      while (core.has_ready(handle)) {
        core.take_ready(handle);
        core.persist_ready(handle);
        const light = core.advance_append(handle);
        if (light.commitIndex !== undefined) {
          core.persist_commit_index(handle, light.commitIndex);
        }
        core.advance_apply(handle);
      }
    };
    drain();

    // Append 10 entries.
    const payload = new Uint8Array(8192).fill(65);
    for (let i = 0; i < 10; i += 1) {
      core.propose(handle, payload);
      drain();
    }
    const before = core.export_persisted_state(handle);
    const totalLast = Number(before.lastIndex);
    assert.ok(totalLast >= 11);

    // 1. Partial compaction (leaves suffix intact).
    const mid = totalLast - 3;
    core.compact_log(handle, String(mid));
    const afterMid = core.export_persisted_state(handle);
    assert.equal(Number(afterMid.firstIndex), mid + 1);
    assert.equal(Number(afterMid.lastIndex), totalLast);
    assert.equal(afterMid.entries.length, 3);
    assert.equal(afterMid.hardState.commit, String(mid));

    // 2. Full compaction right up to last_index (empty entries suffix!).
    core.compact_log(handle, String(totalLast));
    const afterFull = core.export_persisted_state(handle);
    assert.equal(Number(afterFull.firstIndex), totalLast + 1);
    assert.equal(Number(afterFull.lastIndex), totalLast);
    assert.equal(afterFull.entries.length, 0);
    assert.equal(afterFull.hardState.commit, String(totalLast));

    // 3. Repeating compact_log at or below boundary is a safe no-op.
    core.compact_log(handle, String(totalLast));
    core.compact_log(handle, '1');

    // 4. Out-of-range compact_index returns tagged refusal (not a WASM trap).
    assert.throws(
      () => core.compact_log(handle, String(totalLast + 50)),
      (err) => err && err.kind === 'raft-rs-refusal',
      'out-of-range compact_log returns tagged raft-rs-refusal',
    );

    // 5. Subsequent proposals & repeated compactions work and keep WASM memory flat.
    const warmBytes = core.wasm_memory_bytes();
    const bigPayload = new Uint8Array(32 * 1024).fill(66);
    for (let round = 0; round < 30; round += 1) {
      for (let j = 0; j < 4; j += 1) {
        core.propose(handle, bigPayload);
        drain();
      }
      const st = core.status(handle);
      core.compact_log(handle, st.commit);
    }
    const afterRoundsBytes = core.wasm_memory_bytes();
    // 30 rounds * 4 * 32 KiB = 3.84 MiB of proposals; compacted WASM linear memory
    // must reuse freed allocations rather than growing linearly by 3.84+ MiB.
    assert.ok(
      afterRoundsBytes - warmBytes < 2 * 1024 * 1024,
      `WASM memory stayed bounded: delta=${afterRoundsBytes - warmBytes} bytes`,
    );
  } finally {
    core.free(handle);
  }
});

test('snapshot-transfer-receiver batches durability flushes and serializes concurrent lifecycle calls with zero ENOENT', async (t) => {
  const workDir = makeTempDir(t, 'track-a1-rx-');
  const sourceDbPath = path.join(workDir, 'src.db');
  const senderRoot = path.join(workDir, 'sender');
  const receiverRoot = path.join(workDir, 'receiver');
  const sourceDb = new Database(sourceDbPath);
  t.after(() => {
    if (sourceDb.open) sourceDb.close();
  });
  seedLargeReplica(sourceDb, 20, 1024);
  const created = await createSqliteStateMachineCheckpoint({
    db: sourceDb,
    identity: IDENTITY,
    checkpointsRoot: senderRoot,
    raftRsGroupId: PARTITION_ID,
  });
  assert.equal(created.outcome, 'created');
  const payloadBytes = fs.readFileSync(
    path.join(created.checkpointDir, RAFT_CHECKPOINT_PAYLOAD_FILE),
  );
  const chunkSizeBytes = 4096;
  const chunkCount = snapshotTransferChunkCount(payloadBytes.length, chunkSizeBytes);
  assert.ok(chunkCount >= 12, `need >=12 chunks to test flush batching (got ${chunkCount})`);

  // Track FileHandle.sync() calls on staging file with a 16 KiB flush interval.
  let stagingSyncs = 0;
  const origOpen = fs.promises.open;
  const openMock = t.mock.method(fs.promises, 'open', async (file, ...rest) => {
    const handle = await Reflect.apply(origOpen, fs.promises, [file, ...rest]);
    if (String(file).endsWith('transfer-payload')) {
      const origSync = handle.sync.bind(handle);
      handle.sync = async () => {
        stagingSyncs += 1;
        return origSync();
      };
    }
    return handle;
  });

  const makeOffer = (transferId) => ({
    kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER,
    protocolName: RAFT_SNAPSHOT_TRANSFER_PROTOCOL_NAME,
    protocolVersion: RAFT_SNAPSHOT_TRANSFER_PROTOCOL_VERSION,
    transferId,
    descriptor: created.descriptor,
    chunkSizeBytes,
    chunkCount,
  });

  const receiverA = createSnapshotTransferReceiver({
    checkpointsRoot: receiverRoot,
    expectedIdentity: IDENTITY,
    chunkSizeBytes,
    durabilityFlushIntervalBytes: 16 * 1024, // 4 chunks per flush
  });
  const acceptA = await receiverA.acceptOffer(makeOffer('tx-a'));
  assert.equal(acceptA.outcome, RAFT_SNAPSHOT_TRANSFER_ACCEPT_OUTCOME.ACCEPTED);

  // Send first 3 chunks (12 KiB < 16 KiB interval) — should NOT trigger extra sync yet.
  const syncsAfterOpen = stagingSyncs;
  for (let i = 0; i < 3; i += 1) {
    const slice = payloadBytes.subarray(i * chunkSizeBytes, (i + 1) * chunkSizeBytes);
    const res = await receiverA.receiveChunkFrame({
      transferId: 'tx-a',
      chunkIndex: i,
      byteLength: slice.length,
      chunkDigest: sha256Digest(slice),
    }, slice);
    assert.equal(res.outcome, RAFT_SNAPSHOT_TRANSFER_CHUNK_OUTCOME.VERIFIED);
  }
  assert.equal(stagingSyncs, syncsAfterOpen,
    'chunks below durabilityFlushIntervalBytes do not fsync per chunk');

  // Cancel flushes buffered bytes so a new receiver resumes at exact chunk 3!
  await receiverA.cancel();
  assert.equal(stagingSyncs, syncsAfterOpen + 1, 'cancel() flushes buffered staging bytes');

  // Concurrently race two new receivers accepting, writing, cancelling, and completing
  // on the same checkpointsRoot — serialized per-root queue must produce zero ENOENT!
  const receiverB = createSnapshotTransferReceiver({
    checkpointsRoot: receiverRoot,
    expectedIdentity: IDENTITY,
    chunkSizeBytes,
    durabilityFlushIntervalBytes: 16 * 1024,
  });
  const receiverC = createSnapshotTransferReceiver({
    checkpointsRoot: receiverRoot,
    expectedIdentity: IDENTITY,
    chunkSizeBytes,
    durabilityFlushIntervalBytes: 16 * 1024,
  });

  const [acceptB, acceptC] = await Promise.all([
    receiverB.acceptOffer(makeOffer('tx-b')),
    receiverC.acceptOffer(makeOffer('tx-c')),
  ]);
  assert.equal(acceptB.outcome, RAFT_SNAPSHOT_TRANSFER_ACCEPT_OUTCOME.ACCEPTED);
  assert.equal(acceptB.resumeMode, RAFT_SNAPSHOT_TRANSFER_RESUME_MODE.RESUMED_FROM_BOUNDARY);
  assert.equal(acceptB.resumeChunkCount, 3);
  assert.equal(acceptC.outcome, RAFT_SNAPSHOT_TRANSFER_ACCEPT_OUTCOME.ACCEPTED);
  assert.equal(acceptC.resumeChunkCount, 3);

  // Stale receiverB trying to write/abandon while receiverC is active must NOT touch C's staging!
  const chunk3 = payloadBytes.subarray(3 * chunkSizeBytes, 4 * chunkSizeBytes);
  const [staleWrite, staleAbandon] = await Promise.all([
    receiverB.receiveChunkFrame({
      transferId: 'tx-b',
      chunkIndex: 3,
      byteLength: chunk3.length,
      chunkDigest: sha256Digest(chunk3),
    }, chunk3),
    receiverB.abandon(),
  ]);
  assert.equal(staleWrite.outcome, RAFT_SNAPSHOT_TRANSFER_CHUNK_OUTCOME.REFUSED);
  assert.equal(staleAbandon, undefined);

  // Active receiverC completes cleanly with zero ENOENT!
  for (let i = acceptC.resumeChunkCount; i < chunkCount; i += 1) {
    const start = i * chunkSizeBytes;
    const slice = payloadBytes.subarray(
      start, Math.min(payloadBytes.length, start + chunkSizeBytes));
    const res = await receiverC.receiveChunkFrame({
      transferId: 'tx-c',
      chunkIndex: i,
      byteLength: slice.length,
      chunkDigest: sha256Digest(slice),
    }, slice);
    assert.equal(res.outcome, RAFT_SNAPSHOT_TRANSFER_CHUNK_OUTCOME.VERIFIED);
  }
  const done = await receiverC.complete();
  assert.equal(done.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.COMPLETED);
  openMock.mock.restore();
});

test('raft_ready_persist commit-only fast path avoids FULL flips and LightReady coalesces putCommitIndex into apply tx', () => {
  // 1. Direct store commit-only Ready fast path: 0 synchronous PRAGMA flips when
  //    mustSync === false and (term, vote) unchanged.
  const db = new Database(':memory:');
  db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
  db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
  const store = new RaftRsDurableStore(db);
  const pragmas = [];
  const origPragma = db.pragma.bind(db);
  db.pragma = (sql, opts) => {
    pragmas.push(sql);
    return origPragma(sql, opts);
  };
  try {
    store.persistReady(PARTITION_ID, {
      entries: [{index: '1', term: '1', entryType: 0, data: null}],
      hardState: {term: '1', vote: '1', commit: '0'},
      mustSync: true,
    });
    pragmas.length = 0;

    store.persistReady(PARTITION_ID, {
      entries: [],
      hardState: {term: '1', vote: '1', commit: '1'},
      mustSync: false,
    });
    assert.deepEqual(pragmas, [], 'commit-only Ready (mustSync === false) executes 0 PRAGMA synchronous flips');
    assert.equal(store.isCommitIndexPersisted(PARTITION_ID, '1'), true);
    assert.equal(store.readDurableProgress(PARTITION_ID).commitIndex, '1');
  } finally {
    db.close();
  }

  // 2. Single-replica cluster LightReady coalescing: LightReady with commitIndex +
  //    committedEntries + 0 messages coalesces putCommitIndex into the apply SQLite
  //    transaction (1 tx instead of 2) while keeping COMMIT_INDEX before APPLIED in
  //    writesMade() and surviving restart cleanly.
  let txCount = 0;
  let counting = false;
  const cluster = new PartitionNodeCluster({
    partitionId: 'coalesce-p1',
    replicaIds: ['coalesce-p1-r1'],
    wrapDatabase: (_id, replicaDb) => {
      replicaDb.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
      replicaDb.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
      const origTx = replicaDb.transaction.bind(replicaDb);
      replicaDb.transaction = (fn) => {
        const wrapped = origTx(fn);
        const countRun = (runner) => (...args) => {
          if (counting) txCount += 1;
          return runner(...args);
        };
        return Object.assign(countRun(wrapped), {
          deferred: countRun(wrapped.deferred),
          immediate: countRun(wrapped.immediate),
          exclusive: countRun(wrapped.exclusive),
        });
      };
      return replicaDb;
    },
  });
  try {
    assert.ok(cluster.settle(() => cluster.leaderReplicaId() === 'coalesce-p1-r1'));
    const replica = cluster.replica('coalesce-p1-r1');
    txCount = 0;
    counting = true;
    assert.equal(cluster.propose('coalesce-p1-r1', 'coalesced-cmd').result.outcome, 'CORE_OK');
    assert.ok(cluster.settle(() => replica.appliedCommands.includes('coalesced-cmd')));
    counting = false;

    // 1 tx for persistReady(entries) + 1 tx for coalesced (putCommitIndex + apply) = 2 txs!
    assert.equal(txCount, 2,
      'single-node proposal+commit+apply opens 2 SQLite transactions (persist + coalesced commit/apply), not 3');
    const storeView = new RaftRsDurableStore(replica.db);
    const progress = storeView.readDurableProgress('coalesce-p1');
    assert.equal(progress.commitIndex, progress.appliedIndex,
      'commitIndex persisted atomically with appliedIndex');

    // Also verify crash-safe restart recovery when leftover compacted log rows <= snapshot_index exist.
    const boundary = Number(progress.appliedIndex);
    const snapTerm = RaftRsDurableStore.readLogEntryTermIn(replica.db, 'coalesce-p1', boundary);
    const meta = storeView.readDurableMetadata('coalesce-p1');
    // Simulate crash right after snapshot advance while log rows <= boundary remain on disk!
    storeView.putSnapshot('coalesce-p1', {
      metadata: {
        index: String(boundary),
        term: snapTerm,
        confState: meta.confState,
        membershipGenerationIndex: meta.membershipGenerationIndex,
      },
    });
    // Restart must filter leftover compacted log rows cleanly without MemStorage::append panic.
    cluster.restart('coalesce-p1-r1');
    assert.ok(cluster.settle(() => cluster.leaderReplicaId() === 'coalesce-p1-r1'));
    assert.equal(cluster.propose('coalesce-p1-r1', 'post-crash-cmd').result.outcome, 'CORE_OK');
    assert.ok(cluster.settle(() =>
      cluster.replica('coalesce-p1-r1').appliedCommands.includes('post-crash-cmd')));

    // Verify syncCompactedStorage uses compact_log (never seed_storage).
    assert.equal(cluster.coreEntries.some((entry) => entry.operation === 'seed_storage'), false,
      'runtime owner never invokes seed_storage during normal operation or compaction');
  } finally {
    cluster.dispose();
  }
});

test('deriveRaftRsPeerId helper remains deterministic for compact_log replica identity sync', () => {
  assert.equal(deriveRaftRsPeerId('track-a1-p1-r1'), deriveRaftRsPeerId('track-a1-p1-r1'));
});

test('SnapshotIoWorkerHost isolates stale W1 exit from replacement W2 and cleans up sync DataCloneError', async (t) => {
  class FakeWorker extends EventEmitter {
    refCount = 0;
    unrefCount = 0;
    posted = [];
    throwOnPost = null;

    ref() {
      this.refCount += 1;
    }

    unref() {
      this.unrefCount += 1;
    }

    postMessage(msg) {
      if (this.throwOnPost) {
        const err = this.throwOnPost;
        this.throwOnPost = null;
        throw err;
      }
      this.posted.push(msg);
    }
  }

  // 1. Stale W1 EXIT after W1 ERROR and replacement W2 spawn must NOT reject W2's in-flight promise.
  const workers = [];
  const host = new SnapshotIoWorkerHost({
    createWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });

  const p1 = host.run('task-w1', {n: 1});
  assert.equal(workers.length, 1);
  const w1 = workers[0];
  w1.emit('error', new Error('w1 fatal crash'));
  await assert.rejects(p1, /w1 fatal crash/);

  const p2 = host.run('task-w2', {n: 2});
  assert.equal(workers.length, 2, 'spawns replacement worker W2 after W1 error');
  const w2 = workers[1];
  assert.equal(w2.posted.length, 1);
  assert.equal(w2.refCount, 1);
  assert.equal(w2.unrefCount, 0);

  // Delayed W1 EXIT must NOT reject p2 or clear active worker W2!
  w1.emit('exit', 1);
  let p2SettledEarly = false;
  p2.then(() => {
    p2SettledEarly = true;
  }, () => {
    p2SettledEarly = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(p2SettledEarly, false, 'stale W1 exit must leave W2 promise pending');

  // Completing W2's request resolves p2 cleanly and unrefs W2!
  w2.emit('message', {id: w2.posted[0].id, ok: true, value: 'w2-healthy'});
  assert.equal(await p2, 'w2-healthy');
  assert.equal(w2.unrefCount, 1, 'W2 unrefs cleanly once idle');

  // 2. Synchronous postMessage throw (DataCloneError) cleans pending map and unrefs worker.
  w2.throwOnPost = new globalThis.DOMException('Functions cannot be cloned', 'DataCloneError');
  await assert.rejects(
    host.run('task-bad', {fn: () => {}}),
    (err) => err && err.name === 'DataCloneError',
  );
  assert.equal(w2.unrefCount, 2, 'sync postMessage throw unrefs idle worker immediately');

  // Subsequent request on W2 still succeeds cleanly (no leaked pending entry).
  const p3 = host.run('task-after-clone-err', {ok: true});
  assert.equal(w2.posted.length, 2);
  w2.emit('message', {id: w2.posted[1].id, ok: true, value: 'recovered'});
  assert.equal(await p3, 'recovered');
  assert.equal(w2.unrefCount, 3);

  // 3. Real production SnapshotIoWorkerHost rejects real DataCloneError cleanly
  //    and remains healthy for a subsequent real worker task.
  await assert.rejects(
    runSnapshotWorkerTask(SNAPSHOT_WORKER_TASK.READ_CHECKPOINT, {
      checkpointDir: '/nonexistent',
      nonCloneable: () => {},
    }),
    (err) => err && err.name === 'DataCloneError',
  );
  const workDir = makeTempDir(t, 'track-a1-worker-clone-');
  const missingResult = await runSnapshotWorkerTask(
    SNAPSHOT_WORKER_TASK.READ_CHECKPOINT,
    {checkpointDir: path.join(workDir, 'absent')},
  );
  assert.equal(missingResult.outcome, RAFT_CHECKPOINT_VALIDATION_OUTCOME.PARTIAL);
});

test('snapshot-transfer-receiver cancel() closes staging handle and releases root ownership when flushDurabilityAsync throws', async (t) => {
  const workDir = makeTempDir(t, 'track-a1-cancel-err-');
  const sourceDbPath = path.join(workDir, 'src.db');
  const senderRoot = path.join(workDir, 'sender');
  const receiverRoot = path.join(workDir, 'receiver');
  const sourceDb = new Database(sourceDbPath);
  t.after(() => {
    if (sourceDb.open) sourceDb.close();
  });
  seedLargeReplica(sourceDb, 15, 512);
  const created = await createSqliteStateMachineCheckpoint({
    db: sourceDb,
    identity: IDENTITY,
    checkpointsRoot: senderRoot,
    raftRsGroupId: PARTITION_ID,
  });
  assert.equal(created.outcome, 'created');
  const payloadBytes = fs.readFileSync(
    path.join(created.checkpointDir, RAFT_CHECKPOINT_PAYLOAD_FILE),
  );
  const chunkSizeBytes = 4096;
  const chunkCount = snapshotTransferChunkCount(payloadBytes.length, chunkSizeBytes);
  assert.ok(chunkCount >= 2);

  let failNextSync = false;
  let closeCalls = 0;
  const origOpen = fs.promises.open;
  const openMock = t.mock.method(fs.promises, 'open', async (file, ...rest) => {
    const handle = await Reflect.apply(origOpen, fs.promises, [file, ...rest]);
    if (String(file).endsWith('transfer-payload')) {
      const origSync = handle.sync.bind(handle);
      const origClose = handle.close.bind(handle);
      handle.sync = async () => {
        if (failNextSync) {
          failNextSync = false;
          throw new Error('simulated cancel sync EIO');
        }
        return origSync();
      };
      handle.close = async () => {
        closeCalls += 1;
        return origClose();
      };
    }
    return handle;
  });

  const makeOffer = (transferId) => ({
    kind: RAFT_SNAPSHOT_TRANSFER_MESSAGE_KIND.OFFER,
    protocolName: RAFT_SNAPSHOT_TRANSFER_PROTOCOL_NAME,
    protocolVersion: RAFT_SNAPSHOT_TRANSFER_PROTOCOL_VERSION,
    transferId,
    descriptor: created.descriptor,
    chunkSizeBytes,
    chunkCount,
  });

  const receiverA = createSnapshotTransferReceiver({
    checkpointsRoot: receiverRoot,
    expectedIdentity: IDENTITY,
    chunkSizeBytes,
    durabilityFlushIntervalBytes: 1024 * 1024,
  });
  assert.equal(
    (await receiverA.acceptOffer(makeOffer('tx-cancel-fail'))).outcome,
    RAFT_SNAPSHOT_TRANSFER_ACCEPT_OUTCOME.ACCEPTED,
  );
  const chunk0 = payloadBytes.subarray(0, chunkSizeBytes);
  assert.equal(
    (await receiverA.receiveChunkFrame({
      transferId: 'tx-cancel-fail',
      chunkIndex: 0,
      byteLength: chunk0.length,
      chunkDigest: sha256Digest(chunk0),
    }, chunk0)).outcome,
    RAFT_SNAPSHOT_TRANSFER_CHUNK_OUTCOME.VERIFIED,
  );

  // Trigger sync failure during cancel() — must STILL close handle & release root ownership!
  failNextSync = true;
  await assert.rejects(
    () => receiverA.cancel(),
    /simulated cancel sync EIO/,
  );
  assert.equal(closeCalls, 1, 'cancel() must close staging handle in finally even when sync throws');
  openMock.mock.restore();

  // Subsequent receiver on the same checkpointsRoot acquires ownership cleanly and completes!
  const receiverB = createSnapshotTransferReceiver({
    checkpointsRoot: receiverRoot,
    expectedIdentity: IDENTITY,
    chunkSizeBytes,
    durabilityFlushIntervalBytes: 1024 * 1024,
  });
  const acceptB = await receiverB.acceptOffer(makeOffer('tx-after-cancel-fail'));
  assert.equal(acceptB.outcome, RAFT_SNAPSHOT_TRANSFER_ACCEPT_OUTCOME.ACCEPTED);
  for (let i = acceptB.resumeChunkCount; i < chunkCount; i += 1) {
    const start = i * chunkSizeBytes;
    const slice = payloadBytes.subarray(
      start, Math.min(payloadBytes.length, start + chunkSizeBytes));
    const res = await receiverB.receiveChunkFrame({
      transferId: 'tx-after-cancel-fail',
      chunkIndex: i,
      byteLength: slice.length,
      chunkDigest: sha256Digest(slice),
    }, slice);
    assert.equal(res.outcome, RAFT_SNAPSHOT_TRANSFER_CHUNK_OUTCOME.VERIFIED);
  }
  const done = await receiverB.complete();
  assert.equal(done.outcome, RAFT_SNAPSHOT_TRANSFER_OUTCOME.COMPLETED);
});

test('compactRaftRsCommittedPrefixAsync waits on the replica clock ' +
  'through a user transaction', async (t) => {
  const workDir = makeTempDir(t, 'track-a1-chunk-wait-');
  const dbPath = path.join(workDir, 'chunk-wait.db');
  const db = new Database(dbPath);
  t.after(() => {
    if (db.open) db.close();
  });
  const totalEntries = 2500;
  seedLargeReplica(db, totalEntries, 16);

  const clock = new VirtualTimeSource();
  const store = new RaftRsDurableStore(db);
  const compaction = {toIndex: totalEntries, deleteChunkSize: 500};
  await assert.rejects(compactRaftRsCommittedPrefixAsync(
    store, PARTITION_ID, compaction, pruneCompactedStatementOutcomeEffectsIn,
  ), /requires scheduling callbacks/u);
  assert.equal(store.readSnapshotIndex(PARTITION_ID), 0n,
    'a missing scheduler is rejected before recording a compacted boundary');
  let txNumber = 0;
  let userTxInjected = false;
  let userTxCommitted = false;
  const origTx = store.transaction.bind(store);
  store.transaction = (...args) => {
    const result = origTx(...args);
    txNumber += 1;
    // Immediately after chunk 1 commits, open a brief real user transaction
    // for 24 ms so chunk 2 initially sees USER_TRANSACTION_OPEN, then ADMITTED.
    if (txNumber === 1) {
      userTxInjected = true;
      db.exec('BEGIN');
      clock.setTimeout(() => {
        if (db.open && db.inTransaction) {
          db.exec('COMMIT');
          userTxCommitted = true;
        }
      }, 24);
    }
    return result;
  };

  const drain = compactRaftRsCommittedPrefixAsync(
    store,
    PARTITION_ID,
    {...compaction, scheduling: bindTimeSourceScheduling(clock)},
    pruneCompactedStatementOutcomeEffectsIn,
  );
  assert.equal(userTxInjected, true);
  assert.equal(clock.pendingTimerCount(), 2, 'only clock-owned work can admit the next chunk');
  clock.advance(0);
  await Promise.resolve();
  assert.equal(clock.pendingTimerCount(), 2, 'an occupied writer arms an owned admission poll');
  assert.equal(txNumber, 1, 'a pending user transaction prevents subsequent chunk writes');
  for (let turn = 0; turn < 8; turn += 1) {
    clock.advance(8);
    await new Promise((resolve) => setImmediate(resolve));
  }
  const result = await drain;
  assert.equal(userTxCommitted, true, 'chunk drain waited for the brief user transaction to commit');
  assert.equal(result.outcome, RAFT_COMPACTION_OUTCOME.COMPACTED);
  assert.equal(result.removedEntryCount, totalEntries, 'all 2500 compacted rows deleted across chunks');
  assert.equal(result.deletedChunks, 5, 'all 5 chunks completed cleanly');
  const remaining = db.prepare(
    'SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ?',
  ).get(PARTITION_ID).n;
  assert.equal(remaining, 0, 'zero compacted log rows stranded on disk after transient USER_TRANSACTION_OPEN');
});

test('withCoalescedCommitIndex durably flushes commit_index when coalesced apply rolls back or skips putAppliedState', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coalesced-commit-rollback-'));
  const db = new Database(path.join(dir, 'replica.db'));
  try {
    db.pragma(REPLICA_DB_PRAGMA.JOURNAL_MODE);
    db.pragma(REPLICA_DB_PRAGMA.SYNCHRONOUS);
    const store = new RaftRsDurableStore(db);
    store.persistReady(PARTITION_ID, {
      entries: [
        {index: '1', term: '1', entryType: 0, data: Buffer.from('a')},
        {index: '2', term: '1', entryType: 0, data: Buffer.from('b')},
      ],
      hardState: {term: '1', vote: '1', commit: '1'},
      mustSync: true,
    });
    // Case 1: apply returns failure without calling putAppliedState.
    const outcome = store.withCoalescedCommitIndex(PARTITION_ID, '2', () => ({outcome: 'HOST_FAILURE'}));
    assert.equal(outcome.outcome, 'HOST_FAILURE');
    assert.equal(store.readDurableProgress(PARTITION_ID).commitIndex, '2',
      'commit_index is flushed durably even when apply skips putAppliedState');

    // Case 2: apply calls putAppliedState inside a SQLite tx that then rolls back.
    store.persistReady(PARTITION_ID, {
      entries: [{index: '3', term: '1', entryType: 0, data: Buffer.from('c')}],
      hardState: null,
      mustSync: true,
    });
    assert.throws(() => store.withCoalescedCommitIndex(PARTITION_ID, '3', () => {
      store.transaction(() => {
        store.putAppliedState(PARTITION_ID, '3', {voters: ['1'], learners: []});
        throw new Error('simulated_apply_rollback');
      });
    }), /simulated_apply_rollback/u);
    assert.equal(store.readDurableProgress(PARTITION_ID).commitIndex, '3',
      'commit_index is flushed durably outside the rolled-back apply transaction');
    assert.equal(store.readDurableProgress(PARTITION_ID).appliedIndex, '0',
      'rolled-back appliedIndex stays unapplied while commitIndex remains durable');
  } finally {
    db.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

function drainRawNode(core, handle) {
  const outbound = [];
  while (core.has_ready(handle)) {
    const rd = core.take_ready(handle);
    if (rd.messages?.length) outbound.push(...rd.messages);
    if (rd.persistedMessages?.length) outbound.push(...rd.persistedMessages);
    if (rd.snapshot || rd.hardState || rd.entries?.length) {
      core.persist_ready(handle);
    }
    const lr = core.advance_append(handle);
    if (lr.messages?.length) outbound.push(...lr.messages);
    core.advance_apply(handle);
  }
  return outbound;
}

function measureUnackedAppendBurst(core, createExtraOpts = {}) {
  const h1 = core.create_node({
    id: '1', peers: ['1', '2'], learners: [], applied: '0',
    electionTick: 10, heartbeatTick: 2, preVote: false, checkQuorum: false,
    ...createExtraOpts,
  });
  const h2 = core.create_node({
    id: '2', peers: ['1', '2'], learners: [], applied: '0',
    electionTick: 10, heartbeatTick: 2, preVote: false, checkQuorum: false,
    ...createExtraOpts,
  });
  const handles = new Map([['1', h1], ['2', h2]]);
  const pump = (msgs) => {
    const queue = [...msgs];
    while (queue.length > 0) {
      const msg = queue.shift();
      const target = handles.get(msg.to);
      if (target === undefined) continue;
      core.step(target, msg);
      queue.push(...drainRawNode(core, target));
    }
  };
  try {
    core.campaign(h1);
    pump(drainRawNode(core, h1));
    assert.equal(core.status(h1).raftState, 2, 'node 1 elected leader');
    // Replicate one entry so peer 2 transitions from Probe to Replicate state.
    core.propose(h1, new Uint8Array([1]));
    pump(drainRawNode(core, h1));
    assert.equal(
      core.status(h1).progress.find((p) => p.id === '2')?.state,
      'Replicate',
      'peer 2 is in Replicate state before burst',
    );
    // Propose 20 independent entries without delivering acks from peer 2.
    let appendsToPeer2 = 0;
    const payload = new Uint8Array(1024).fill(7);
    for (let i = 0; i < 20; i += 1) {
      core.propose(h1, payload);
      const msgs = drainRawNode(core, h1);
      appendsToPeer2 += msgs.filter(
        (m) => m.to === '2' && m.msgType === RAFT_RS_MESSAGE_TYPE.APPEND,
      ).length;
    }
    return appendsToPeer2;
  } finally {
    core.free(h1);
    core.free(h2);
  }
}

test('WASM max_inflight_msgs defaults to 8, supports positive override, and refuses 0', () => {
  const requireBinding = createRequire(import.meta.url);
  const core = requireBinding(raftRsBindingPaths().glue);

  assert.equal(
    measureUnackedAppendBurst(core),
    8,
    'default max_inflight_msgs caps unacked MsgAppend burst per peer at 8',
  );
  assert.equal(
    measureUnackedAppendBurst(core, {maxInflightMsgs: 3}),
    3,
    'positive maxInflightMsgs override caps unacked MsgAppend burst at configured value',
  );
  assert.throws(
    () => core.create_node({
      id: '1', peers: ['1'], learners: [], applied: '0',
      electionTick: 10, heartbeatTick: 2, preVote: false, checkQuorum: false,
      maxInflightMsgs: 0,
    }),
    (err) => err && err.kind === 'raft-rs-refusal',
    'maxInflightMsgs: 0 is explicitly refused with no silent fallback',
  );
});

function pumpRawNodes(core, active, msgs) {
  const queue = [...msgs];
  const seen = [];
  while (queue.length > 0) {
    const msg = queue.shift();
    seen.push(msg);
    const target = active.get(msg.to);
    if (target === undefined) continue;
    core.step(target, msg);
    queue.push(...drainRawNode(core, target));
  }
  return seen;
}

function proposeAndReplicateRaw(core, active, leader, count, baseByte) {
  for (let i = 0; i < count; i += 1) {
    core.propose(leader, new Uint8Array([baseByte + i]));
    pumpRawNodes(core, active, drainRawNode(core, leader));
  }
}

function stepPeer2ProposalAck(core, h1, h2) {
  core.propose(h1, new Uint8Array([99]));
  const propMsgs = drainRawNode(core, h1).filter((m) => m.to === '2');
  for (const msg of propMsgs) {
    core.step(h2, msg);
    for (const reply of drainRawNode(core, h2).filter((m) => m.to === '1')) {
      core.step(h1, reply);
    }
  }
}

test('D1 persist_ready clamps MemStorage commit before advance_append so MsgSnapshot matches compacted boundary', () => {
  const requireBinding = createRequire(import.meta.url);
  const core = requireBinding(raftRsBindingPaths().glue);
  const baseOpts = {
    peers: ['1', '2', '3'], learners: [], applied: '0',
    electionTick: 10, heartbeatTick: 2, preVote: false, checkQuorum: false,
  };
  const h1 = core.create_node({id: '1', ...baseOpts});
  const h2 = core.create_node({id: '2', ...baseOpts});
  const h3 = core.create_node({id: '3', ...baseOpts});
  const active = new Map([['1', h1], ['2', h2], ['3', h3]]);
  try {
    core.campaign(h1);
    pumpRawNodes(core, active, drainRawNode(core, h1));
    assert.equal(core.status(h1).raftState, 2);
    proposeAndReplicateRaw(core, active, h1, 4, 1);
    active.delete('3');
    proposeAndReplicateRaw(core, active, h1, 3, 10);
    const compactAt = core.status(h1).commit;
    core.compact_log(h1, compactAt);
    assert.equal(core.export_persisted_state(h1).hardState.commit, compactAt);

    proposeAndReplicateRaw(core, active, h1, 3, 20);
    assert.ok(BigInt(core.status(h1).commit) > BigInt(compactAt));
    assert.equal(
      core.export_persisted_state(h1).hardState.commit,
      compactAt,
      'persist_ready keeps MemStorage hard_state.commit clamped to compacted_snapshot_index',
    );

    const term = core.status(h1).term;
    const p3Before = core.status(h1).progress.find((p) => p.id === '3');
    const rejectedIdx = String(BigInt(p3Before.nextIdx) - 1n);
    stepPeer2ProposalAck(core, h1, h2);
    core.step(h1, {
      msgType: RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE,
      from: '3', to: '1', term, index: rejectedIdx, reject: true, rejectHint: '1',
    });
    const emitted = pumpRawNodes(core, active, drainRawNode(core, h1));
    const snapMsg = emitted.find(
      (m) => m.to === '3' && m.msgType === RAFT_RS_MESSAGE_TYPE.SNAPSHOT,
    );
    assert.ok(snapMsg, 'leader emits MsgSnapshot to lagging peer 3');
    assert.equal(
      snapMsg.snapshot.metadata.index,
      compactAt,
      'MsgSnapshot index equals compacted snapshot boundary, never post-compaction commit',
    );
    assert.equal(core.status(h1).progress.find((p) => p.id === '3')?.state, 'Snapshot');
    core.step(h1, {
      msgType: RAFT_RS_MESSAGE_TYPE.APPEND_RESPONSE,
      from: '3', to: '1', term, index: compactAt, reject: false,
    });
    drainRawNode(core, h1);
    assert.notEqual(
      core.status(h1).progress.find((p) => p.id === '3')?.state,
      'Snapshot',
      'peer 3 exits Snapshot state on compactAt ack without livelocking',
    );
  } finally {
    core.free(h1);
    core.free(h2);
    core.free(h3);
  }
});

test('WASM take_ready and advance_append calls are attributed as event-loop sync sections', () => {
  const registry = getSharedSyncSectionRegistry();
  const takeBefore = registry.snapshot().sites[RAFT_CHURN_SYNC_SECTION.RAFT_TAKE_READY]?.count || 0;
  const advBefore =
    registry.snapshot().sites[RAFT_CHURN_SYNC_SECTION.RAFT_ADVANCE_APPEND]?.count || 0;
  const cluster = new PartitionNodeCluster({
    partitionId: 'sync-attr-p1',
    replicaIds: ['sync-attr-p1-r1'],
  });
  try {
    assert.ok(cluster.settle(() => cluster.leaderReplicaId() === 'sync-attr-p1-r1'));
    assert.equal(cluster.propose('sync-attr-p1-r1', 'attr-cmd').result.outcome, 'CORE_OK');
    assert.ok(cluster.settle(() =>
      cluster.replica('sync-attr-p1-r1').appliedCommands.includes('attr-cmd')));
    const snap = registry.snapshot().sites;
    assert.ok(
      (snap[RAFT_CHURN_SYNC_SECTION.RAFT_TAKE_READY]?.count || 0) > takeBefore,
      'raft_take_ready sync section is recorded during real Raft Ready cycles',
    );
    assert.ok(
      (snap[RAFT_CHURN_SYNC_SECTION.RAFT_ADVANCE_APPEND]?.count || 0) > advBefore,
      'raft_advance_append sync section is recorded during real Raft Ready cycles',
    );
  } finally {
    cluster.dispose();
  }
});

test('D2 interrupted chunked compaction surfaces logDrainComplete=false and cadence resumes without new writes', async (t) => {
  const workDir = makeTempDir(t, 'track-w1-d2-');
  const dbPath = path.join(workDir, 'replica.db');
  const checkpointsRoot = resolveReplicaCheckpointsRoot(dbPath);
  const db = new Database(dbPath);
  t.after(() => {
    if (db.open) db.close();
  });
  const totalEntries = 2500;
  seedLargeReplica(db, totalEntries, 16);

  // Create a valid sealed checkpoint up front so tick 1 exercises chunked compaction.
  const created = await createSqliteStateMachineCheckpoint({
    db, identity: IDENTITY, checkpointsRoot, raftRsGroupId: PARTITION_ID,
  });
  assert.equal(created.outcome, RAFT_CHECKPOINT_CREATION_OUTCOME.CREATED);

  // Intercept the first compaction commit so a user transaction stays open past
  // awaitChunkPersistenceAdmission's 80ms poll window (~150ms), forcing early exit.
  const origTx = db.transaction.bind(db);
  let holdUserTxOnFirstCompact = true;
  db.transaction = (fn) => {
    const wrapped = origTx(fn);
    const holdRun = (runner) => (...args) => {
      const res = runner(...args);
      if (holdUserTxOnFirstCompact && res && res.removedInFirstChunk !== undefined) {
        holdUserTxOnFirstCompact = false;
        db.exec('BEGIN');
      }
      return res;
    };
    return Object.assign(holdRun(wrapped), {
      deferred: holdRun(wrapped.deferred),
      immediate: holdRun(wrapped.immediate),
      exclusive: holdRun(wrapped.exclusive),
    });
  };

  LoggingService.resetInstance();
  const logger = LoggingService.getInstance();
  logger.initialize({level: 'warn'});
  const warnLogs = [];
  const origForSub = logger.forSubsystem.bind(logger);
  logger.forSubsystem = (sub) => {
    const child = origForSub(sub);
    return {
      ...child,
      warn: (msg, ctx) => warnLogs.push({sub, msg, ctx}),
      error: (msg, ctx) => warnLogs.push({sub, msg, ctx, level: 'error'}),
    };
  };
  t.after(() => LoggingService.resetInstance());

  const service = {
    partitionId: PARTITION_ID,
    tableName: STATE_TABLE,
    dbPath,
    db,
    role: RAFT_ROLE.LEADER,
    isShutdown: false,
    isShuttingDown: false,
  };
  const cadence1 = createPartitionSnapshotCadence({
    service,
    entryThreshold: 10000,
    deleteChunkSize: 500,
  });
  const tick1 = await cadence1.tick(Date.now());
  assert.equal(tick1.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
  assert.equal(tick1.logDrainComplete, false, 'interrupted drain reports logDrainComplete=false');
  assert.equal(tick1.logDeletePendingUpToIndex, totalEntries);
  assert.equal(tick1.compaction.logDrainComplete, false);
  assert.equal(tick1.compaction.removedEntryCount, 500);
  assert.ok(
    warnLogs.some((entry) => entry.ctx?.logDeletePendingUpToIndex === totalEntries),
    'emits typed warning diagnostic when compacted log drain exits early',
  );
  const countRows = db.prepare('SELECT COUNT(*) AS n FROM _raft_rs_log WHERE group_id = ?');
  const remainingAfterTick1 = countRows.get(PARTITION_ID).n;
  assert.equal(remainingAfterTick1, 2000, '2,000 compacted rows still on disk after interruption');

  // Release the user transaction and run a fresh cadence instance with ZERO new writes
  // and full 10,000-entry / 256 MiB thresholds: durable snapshot_index check resumes drain!
  db.exec('COMMIT');
  const store = new RaftRsDurableStore(db);
  await assert.rejects(store.drainCompactedLogPrefixAsync(PARTITION_ID, {
    scheduling: {yieldTurn: () => Promise.resolve()},
  }), /requires scheduling callbacks/u);
  assert.equal(countRows.get(PARTITION_ID).n, remainingAfterTick1);

  const cadence2 = createPartitionSnapshotCadence({
    service,
    entryThreshold: 10000,
    byteThresholdBytes: 256 * 1024 * 1024,
    deleteChunkSize: 500,
  });
  const tick2 = await cadence2.tick(Date.now());
  assert.equal(tick2.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.COMPACTED);
  assert.equal(tick2.logDrainComplete, true, 'subsequent tick finishes physical prefix drain');
  assert.equal(tick2.compaction.removedEntryCount, 2000);
  const remainingAfterTick2 = countRows.get(PARTITION_ID).n;
  assert.equal(remainingAfterTick2, 0, 'all stranded _raft_rs_log rows reclaimed without new writes');

  const tick3 = await cadence2.tick(Date.now());
  assert.equal(tick3.outcome, RAFT_SNAPSHOT_CADENCE_OUTCOME.BELOW_THRESHOLD);
});

function listOpenFdsReferencingDir(dirPath) {
  if (!fs.existsSync('/proc/self/fd')) {
    return [];
  }
  const resolvedDir = path.resolve(dirPath);
  const leaked = [];
  for (const entry of fs.readdirSync('/proc/self/fd')) {
    try {
      const target = fs.readlinkSync(`/proc/self/fd/${entry}`);
      if (target === resolvedDir || target.startsWith(`${resolvedDir}${path.sep}`)) {
        leaked.push(`${entry}:${target}`);
      }
    } catch {
      // Transient FD closed between readdir and readlink.
    }
  }
  return leaked;
}

test('D3 off-thread backup and SEAL_CHECKPOINT publish are fenced without leaked FDs', async (t) => {
  const workDir = makeTempDir(t, 'track-w1-d3-');
  const dbPath = path.join(workDir, 'replica.db');
  const checkpointsRoot = path.join(workDir, 'checkpoints');
  const db = new Database(dbPath);
  t.after(() => {
    if (db.open) db.close();
  });
  seedLargeReplica(db, 30, 512);

  // Case A: catchup install activates AFTER off-thread BACKUP_CHECKPOINT completes
  // -> post-backup fence aborts immediately BEFORE expensive SEAL_CHECKPOINT runs.
  let releaseCatchupPin = null;
  let sealCallsA = 0;
  const fencedCatchup = await createSqliteStateMachineCheckpoint({
    db,
    identity: IDENTITY,
    checkpointsRoot,
    raftRsGroupId: PARTITION_ID,
    runWorkerTask: async (task, payload) => {
      if (task === SNAPSHOT_WORKER_TASK.SEAL_CHECKPOINT) {
        sealCallsA += 1;
      }
      const result = await runSnapshotWorkerTask(task, payload);
      if (task === SNAPSHOT_WORKER_TASK.BACKUP_CHECKPOINT) {
        releaseCatchupPin = pinCatchupInstallRoot(checkpointsRoot);
      }
      return result;
    },
  });
  releaseCatchupPin?.();
  assert.equal(fencedCatchup.outcome, RAFT_CHECKPOINT_CREATION_OUTCOME.PUBLISH_FENCED);
  assert.deepEqual(fencedCatchup.reasons, [RAFT_RS_CHECKPOINT_REASON.CATCHUP_INSTALL_ACTIVE]);
  assert.equal(sealCallsA, 0, 'post-backup catchup fence skips expensive SEAL_CHECKPOINT');
  assert.deepEqual(listCheckpointGenerations(checkpointsRoot), []);
  assert.deepEqual(fs.readdirSync(checkpointsRoot), [], 'staging directory cleaned up when fenced');

  // Case B: replica retirement fence trips right after BACKUP_CHECKPOINT completes
  // -> aborts before SEAL_CHECKPOINT and cleans up staging.
  let retiredB = false;
  let sealCallsB = 0;
  const fencedRetireAfterBackup = await createSqliteStateMachineCheckpoint({
    db,
    identity: IDENTITY,
    checkpointsRoot,
    raftRsGroupId: PARTITION_ID,
    isPublishFenced: () => retiredB,
    runWorkerTask: async (task, payload) => {
      if (task === SNAPSHOT_WORKER_TASK.SEAL_CHECKPOINT) {
        sealCallsB += 1;
      }
      const result = await runSnapshotWorkerTask(task, payload);
      if (task === SNAPSHOT_WORKER_TASK.BACKUP_CHECKPOINT) {
        retiredB = true;
      }
      return result;
    },
  });
  assert.equal(fencedRetireAfterBackup.outcome, RAFT_CHECKPOINT_CREATION_OUTCOME.PUBLISH_FENCED);
  assert.deepEqual(fencedRetireAfterBackup.reasons, [RAFT_RS_CHECKPOINT_REASON.REPLICA_RETIRING]);
  assert.equal(sealCallsB, 0, 'post-backup retirement fence skips expensive SEAL_CHECKPOINT');
  assert.deepEqual(listCheckpointGenerations(checkpointsRoot), []);
  assert.deepEqual(fs.readdirSync(checkpointsRoot), [], 'staging directory cleaned up on retire');

  // Case C: replica retirement fence trips DURING SEAL_CHECKPOINT -> publish still fenced.
  let retiredC = false;
  let sealCallsC = 0;
  const fencedRetireAfterSeal = await createSqliteStateMachineCheckpoint({
    db,
    identity: IDENTITY,
    checkpointsRoot,
    raftRsGroupId: PARTITION_ID,
    isPublishFenced: () => retiredC,
    runWorkerTask: async (task, payload) => {
      const result = await runSnapshotWorkerTask(task, payload);
      if (task === SNAPSHOT_WORKER_TASK.SEAL_CHECKPOINT) {
        sealCallsC += 1;
        retiredC = true;
      }
      return result;
    },
  });
  assert.equal(fencedRetireAfterSeal.outcome, RAFT_CHECKPOINT_CREATION_OUTCOME.PUBLISH_FENCED);
  assert.deepEqual(fencedRetireAfterSeal.reasons, [RAFT_RS_CHECKPOINT_REASON.REPLICA_RETIRING]);
  assert.equal(sealCallsC, 1, 'Case C reaches SEAL_CHECKPOINT and fences publish afterwards');
  assert.deepEqual(listCheckpointGenerations(checkpointsRoot), []);
  assert.deepEqual(fs.readdirSync(checkpointsRoot), [], 'staging cleaned after post-seal fence');

  db.close();
  assert.deepEqual(
    listOpenFdsReferencingDir(workDir),
    [],
    'worker closes source and staging SQLite handles with zero leaked FDs',
  );
});

test('W1.5 off-thread VACUUM INTO backup keeps event loop responsive under concurrent WAL writes and preserves ACID consistency', async (t) => {
  // Pre-warm the singleton worker thread so spawn time is excluded from lag measurement.
  await runSnapshotWorkerTask(SNAPSHOT_WORKER_TASK.FILE_DIGEST, {
    filePath: path.join(os.tmpdir(), 'w15-nonexistent-warmup'),
  });

  const workDir = makeTempDir(t, 'track-w15-offthread-');
  const dbPath = path.join(workDir, 'replica.db');
  const checkpointsRoot = path.join(workDir, 'checkpoints');
  const db = new Database(dbPath);
  t.after(() => {
    if (db.open) db.close();
  });
  db.pragma('journal_mode = WAL');
  const registry = new RaftRsPeerIdentityRegistry(db);
  const r1 = registry.registerReplica(`${PARTITION_ID}-r1`);
  const confState = {
    voters: [r1], learners: [], votersOutgoing: [], learnersNext: [], autoLeave: false,
  };
  const store = new RaftRsDurableStore(db);
  db.exec(`CREATE TABLE ${STATE_TABLE} (id INTEGER PRIMARY KEY, payload TEXT)`);
  const rowPayload = 'A'.repeat(4096);
  const logPayload = Buffer.from(JSON.stringify({sql: 'INSERT'})).toString('base64');
  const INITIAL_ROWS = 5500;
  db.transaction(() => {
    const insRow = db.prepare(`INSERT INTO ${STATE_TABLE} (id, payload) VALUES (?, ?)`);
    for (let idx = 1; idx <= INITIAL_ROWS; idx += 1) {
      insRow.run(idx, rowPayload);
    }
  })();
  store.transaction(() => {
    store.putBootstrapAppliedState(PARTITION_ID, confState, {
      bootstrapIndex: '0', admissionIndex: '0', membershipGenerationIndex: '0',
    });
    store.appendEntries(PARTITION_ID, [{
      index: '1', term: '1', entryType: 0, data: logPayload,
    }]);
    store.putAppliedState(PARTITION_ID, '1', confState, undefined, '1');
    store.putHardState(PARTITION_ID, {term: '1', vote: r1, commit: '1'});
  });
  db.pragma('wal_checkpoint(TRUNCATE)');
  assert.ok(fs.statSync(dbPath).size >= 20 * 1024 * 1024,
    'anti-vacuous: witness replica DB is >= 20 MiB on disk');

  let maxLagMs = 0;
  let ticksObserved = 0;
  let lastTick = performance.now();
  let liveAppliedIndex = 1;
  const insLive = db.prepare(`INSERT INTO ${STATE_TABLE} (id, payload) VALUES (?, ?)`);
  const insLog = db.prepare(
    'INSERT INTO _raft_rs_log (group_id, log_index, term, entry_type, data) VALUES (?, ?, 1, 0, ?)',
  );
  const updApp = db.prepare(
    'UPDATE _raft_rs_applied_state SET applied_index = ? WHERE group_id = ?',
  );
  const updCom = db.prepare(
    'UPDATE _raft_rs_hard_state SET commit_index = ? WHERE group_id = ?',
  );
  const writeConcurrentCommit = db.transaction(() => {
    liveAppliedIndex += 1;
    insLive.run(INITIAL_ROWS + liveAppliedIndex, rowPayload);
    insLog.run(PARTITION_ID, liveAppliedIndex, logPayload);
    updApp.run(liveAppliedIndex, PARTITION_ID);
    updCom.run(liveAppliedIndex, PARTITION_ID);
  });

  const heartbeat = setInterval(() => {
    const now = performance.now();
    const lag = now - lastTick - 10;
    if (lag > maxLagMs) maxLagMs = lag;
    lastTick = now;
    ticksObserved += 1;
    writeConcurrentCommit();
  }, 10);

  let created;
  try {
    created = await createSqliteStateMachineCheckpoint({
      db,
      identity: IDENTITY,
      checkpointsRoot,
      raftRsGroupId: PARTITION_ID,
    });
  } finally {
    clearInterval(heartbeat);
  }

  assert.equal(created.outcome, RAFT_CHECKPOINT_CREATION_OUTCOME.CREATED);
  assert.ok(ticksObserved >= 2,
    `event loop ticked ${ticksObserved} times during off-thread checkpoint creation`);
  assert.ok(liveAppliedIndex > 1,
    `concurrent main-thread WAL writes advanced appliedIndex to ${liveAppliedIndex} without livelock`);
  assert.ok(maxLagMs < 150,
    `main-thread max event-loop lag (${maxLagMs.toFixed(1)} ms) stayed well below backup freeze threshold`);

  const sealedApplied = created.descriptor.lastIncludedIndex;
  assert.ok(sealedApplied >= 1 && sealedApplied <= liveAppliedIndex,
    `sealed appliedIndex (${sealedApplied}) is within [1, ${liveAppliedIndex}]`);
  const validation = readCheckpoint({checkpointDir: created.checkpointDir});
  assert.equal(validation.outcome, RAFT_CHECKPOINT_VALIDATION_OUTCOME.VALID);

  const sealedDb = new Database(
    path.join(created.checkpointDir, RAFT_CHECKPOINT_PAYLOAD_FILE), {readonly: true},
  );
  try {
    const rowCount = sealedDb.prepare(`SELECT COUNT(*) AS n FROM ${STATE_TABLE}`).get().n;
    const expectedRows = INITIAL_ROWS + (sealedApplied - 1);
    assert.equal(rowCount, expectedRows,
      'sealed payload reflects one exact ACID point-in-time WAL snapshot');
    const raftTables = sealedDb.prepare(
      'SELECT name FROM sqlite_master WHERE type = \'table\' AND name LIKE \'_raft_%\'',
    ).all();
    assert.deepEqual(raftTables, [], 'sealed payload contains zero _raft_* tables');
  } finally {
    sealedDb.close();
  }

  db.close();
  assert.deepEqual(
    listOpenFdsReferencingDir(workDir),
    [],
    'zero open worker FDs remain referencing replica or checkpoint files after completion',
  );
});
